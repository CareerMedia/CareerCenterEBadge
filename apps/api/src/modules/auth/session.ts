import { createClient, type Session, type User } from '@supabase/supabase-js';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { AppError, type AppConfig } from '../../../../../shared/src/index.js';
import {
  createPublishableSupabaseClient,
  createServiceSupabaseClient
} from '../../infra/supabase/clients.js';
import { clearSessionCookies, readSessionCookies, setSessionCookies } from './cookies.js';
import { clearPasswordRecoveryRequired, userRequiresPasswordRecovery } from './recovery-gate.js';
import {
  assertActiveStaff,
  loadStaffProfileById,
  type StaffActor,
  touchLastSignIn
} from './staff.js';

/** In-process mutex keyed by refresh token hash prefix to serialize concurrent refreshes. */
const refreshLocks = new Map<string, Promise<Session | null>>();

export type RequestAuth = {
  user: User;
  staff: StaffActor;
  accessToken: string;
};

declare module 'fastify' {
  interface FastifyRequest {
    auth?: RequestAuth | null;
  }
}

function createUserScopedClient(config: AppConfig, accessToken: string) {
  if (!config.SUPABASE_URL || !config.SUPABASE_PUBLISHABLE_KEY) {
    throw new AppError({
      message: 'Authentication is not configured.',
      statusCode: 503,
      code: 'dependency_unavailable',
      expose: true
    });
  }
  return createClient(config.SUPABASE_URL, config.SUPABASE_PUBLISHABLE_KEY, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false
    },
    global: {
      headers: {
        Authorization: `Bearer ${accessToken}`
      }
    }
  });
}

async function refreshSession(config: AppConfig, refreshToken: string): Promise<Session | null> {
  const lockKey = refreshToken.slice(0, 24);
  const existing = refreshLocks.get(lockKey);
  if (existing) return existing;

  const task = (async () => {
    const client = createPublishableSupabaseClient(config);
    const { data, error } = await client.auth.refreshSession({ refresh_token: refreshToken });
    if (error || !data.session) return null;
    return data.session;
  })().finally(() => {
    refreshLocks.delete(lockKey);
  });

  refreshLocks.set(lockKey, task);
  return task;
}

async function verifyAccessToken(config: AppConfig, accessToken: string): Promise<User | null> {
  const client = createUserScopedClient(config, accessToken);
  const { data, error } = await client.auth.getUser(accessToken);
  if (error || !data.user) return null;
  return data.user;
}

export async function establishSessionFromPassword(
  config: AppConfig,
  email: string,
  password: string
): Promise<{ session: Session; staff: StaffActor; user: User }> {
  const client = createPublishableSupabaseClient(config);
  const { data, error } = await client.auth.signInWithPassword({
    email: email.trim().toLowerCase(),
    password
  });

  // Non-enumerating: same message for invalid credentials / unconfirmed / missing
  if (error || !data.session || !data.user) {
    throw new AppError({
      message: 'Invalid email or password.',
      statusCode: 401,
      code: 'unauthorized',
      expose: true
    });
  }

  const profile = await loadStaffProfileById(config, data.user.id);
  const staff = assertActiveStaff(profile);
  // Successful password authentication ends any recovery lockout.
  await clearPasswordRecoveryRequired(config, data.user.id).catch(() => undefined);
  await touchLastSignIn(config, staff.id).catch(() => undefined);

  return { session: data.session, staff, user: data.user };
}

export async function revokeSession(config: AppConfig, accessToken: string | null): Promise<void> {
  if (!accessToken) return;
  // Service-role global signOut invalidates the refresh session so reused cookies fail.
  // Publishable-client local signOut alone does not revoke server-side sessions.
  const admin = createServiceSupabaseClient(config);
  const { error } = await admin.auth.admin.signOut(accessToken, 'global');
  if (error) {
    const client = createUserScopedClient(config, accessToken);
    await client.auth.signOut({ scope: 'local' }).catch(() => undefined);
  }
}

export type VerifiedAuthUser = {
  user: User;
  accessToken: string;
};

/**
 * Verify Supabase identity from cookies (getUser), refreshing when needed.
 * Does not grant application access — callers must check staff_profiles separately.
 */
export async function resolveVerifiedAuthUser(
  config: AppConfig,
  request: FastifyRequest,
  reply: FastifyReply,
  options?: { touchCookies?: boolean; clearOnFailure?: boolean }
): Promise<VerifiedAuthUser | null> {
  const { accessToken, refreshToken } = readSessionCookies(request);
  if (!accessToken && !refreshToken) return null;

  let currentAccess = accessToken;
  let user: User | null = currentAccess ? await verifyAccessToken(config, currentAccess) : null;

  if (!user && refreshToken) {
    const session = await refreshSession(config, refreshToken);
    if (!session?.access_token) {
      if (options?.clearOnFailure !== false) clearSessionCookies(reply, config);
      return null;
    }
    currentAccess = session.access_token;
    user = await verifyAccessToken(config, currentAccess);
    if (user && options?.touchCookies !== false) {
      setSessionCookies(reply, config, {
        accessToken: session.access_token,
        refreshToken: session.refresh_token,
        expiresIn: session.expires_in
      });
    }
  }

  if (!user || !currentAccess) {
    if (options?.clearOnFailure !== false) clearSessionCookies(reply, config);
    return null;
  }

  return { user, accessToken: currentAccess };
}

/**
 * Resolve authenticated active staff from cookies.
 * Refreshes access token when needed; updates cookies on reply when refreshed.
 * Does not treat decoded-but-unverified JWTs as identity — always uses getUser().
 */
export async function resolveRequestAuth(
  config: AppConfig,
  request: FastifyRequest,
  reply: FastifyReply,
  options?: { touchCookies?: boolean }
): Promise<RequestAuth | null> {
  const verified = await resolveVerifiedAuthUser(config, request, reply, options);
  if (!verified) return null;

  // Recovery lock is enforced via Auth app_metadata (server-side), not the UX cookie alone.
  // Deleting/modifying eb_recovery_pending must not restore staff access mid-recovery.
  if (userRequiresPasswordRecovery(verified.user)) {
    return null;
  }

  const profile = await loadStaffProfileById(config, verified.user.id);
  if (!profile || profile.status !== 'active' || !profile.is_active) {
    // Authenticated but not authorized — clear cookies so disabled accounts cannot linger.
    // Invited users keep cookies only on dedicated invite endpoints (resolveVerifiedAuthUser).
    clearSessionCookies(reply, config);
    return null;
  }

  return {
    user: verified.user,
    staff: assertActiveStaff(profile),
    accessToken: verified.accessToken
  };
}

export async function requireStaff(
  config: AppConfig,
  request: FastifyRequest,
  reply: FastifyReply
): Promise<RequestAuth> {
  const auth = await resolveRequestAuth(config, request, reply);
  if (!auth) {
    throw new AppError({
      message: 'Authentication required.',
      statusCode: 401,
      code: 'unauthorized',
      expose: true
    });
  }
  request.auth = auth;
  return auth;
}

export function safeReturnPath(raw: unknown, fallback = '/staff'): string {
  if (typeof raw !== 'string') return fallback;
  const value = raw.trim();
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return fallback;
  if (value.includes('://')) return fallback;
  // Block protocol-relative and external
  try {
    const url = new URL(value, 'http://localhost');
    if (url.hostname !== 'localhost') return fallback;
    return `${url.pathname}${url.search}` || fallback;
  } catch {
    return fallback;
  }
}
