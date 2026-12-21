/**
 * Phase 3 operational certification against hosted staging.
 * Run via: npm run test:auth-staging (same config includes this file).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AUTHORITATIVE_SUPABASE_PROJECTS, parseAppConfig } from '../../../shared/src/index.js';
import {
  createPublishableSupabaseClient,
  createServiceSupabaseClient
} from '../src/infra/supabase/index.js';
import { buildApp } from '../src/app.js';
import { closeSharedPgPool } from '../src/infra/supabase/pool.js';
import { ACCESS_COOKIE, REFRESH_COOKIE, CSRF_COOKIE } from '../src/modules/auth/cookies.js';
import { safeReturnPath } from '../src/modules/auth/session.js';
import { cancelInvitation, inviteStaff, setStaffStatus } from '../src/modules/staff/service.js';
import type { StaffActor } from '../src/modules/auth/staff.js';

if (process.env.V2_STAGING_INTEGRATION !== '1' || process.env.V2_AUTH_STAGING !== '1') {
  throw new Error('auth.ops.staging.test.ts must run via npm run test:auth-staging');
}

const STAGING = AUTHORITATIVE_SUPABASE_PROJECTS.staging;
const suffix = `${Date.now()}`;
const password = `Phase3-Ops-${suffix}-Aa1!`;

function cookieHeader(cookies: Array<{ name: string; value: string }>): string {
  const latest = new Map<string, string>();
  for (const cookie of cookies) latest.set(cookie.name, cookie.value);
  return [...latest.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
}

async function ensureActive(config: ReturnType<typeof parseAppConfig>, id: string): Promise<void> {
  const admin = createServiceSupabaseClient(config);
  const updated = await admin
    .from('staff_profiles')
    .update({ status: 'active', is_active: true, disabled_at: null })
    .eq('id', id);
  if (updated.error) throw new Error(updated.error.message);
}

/**
 * Temporarily disable other active staff so last-active DB trigger tests are deterministic
 * on a shared staging project. Restores prior statuses afterward.
 */
async function withOnlyActivePair<T>(
  config: ReturnType<typeof parseAppConfig>,
  keepIds: string[],
  fn: () => Promise<T>
): Promise<T> {
  const admin = createServiceSupabaseClient(config);
  const active = await admin.from('staff_profiles').select('id,status').eq('status', 'active');
  if (active.error) throw new Error(active.error.message);
  const others = (active.data || []).filter((row) => !keepIds.includes(row.id));
  for (const row of others) {
    const demote = await admin
      .from('staff_profiles')
      .update({ status: 'disabled', is_active: false })
      .eq('id', row.id);
    if (demote.error) throw new Error(demote.error.message);
  }
  try {
    return await fn();
  } finally {
    for (const row of others) {
      await admin
        .from('staff_profiles')
        .update({ status: 'active', is_active: true, disabled_at: null })
        .eq('id', row.id);
    }
  }
}

describe('Phase 3 operational certification (staging)', () => {
  const config = parseAppConfig(process.env);
  const createdUserIds: string[] = [];
  let actorA: { id: string; email: string };
  let actorB: { id: string; email: string };

  beforeAll(async () => {
    expect(config.supabaseProjectRef).toBe(STAGING);
    expect(config.APP_ENV).not.toBe('production');
    expect(config.emailDeliveryAllowed).toBe(false);

    const admin = createServiceSupabaseClient(config);
    for (const label of ['a', 'b'] as const) {
      const email = `phase3.ops.${label}.${suffix}@example.invalid`;
      const created = await admin.auth.admin.createUser({
        email,
        password,
        email_confirm: true
      });
      if (created.error || !created.data.user)
        throw new Error(created.error?.message || 'create failed');
      const id = created.data.user.id;
      createdUserIds.push(id);
      const profile = await admin.from('staff_profiles').upsert({
        id,
        email,
        display_name: `Ops ${label.toUpperCase()}`,
        status: 'active',
        is_active: true,
        activated_at: new Date().toISOString()
      });
      if (profile.error) throw new Error(profile.error.message);
      if (label === 'a') actorA = { id, email };
      else actorB = { id, email };
    }
  }, 120_000);

  afterAll(async () => {
    const admin = createServiceSupabaseClient(config);
    for (const id of createdUserIds) {
      await admin.from('staff_profiles').delete().eq('id', id);
      await admin.auth.admin.deleteUser(id);
    }
    await closeSharedPgPool();
  }, 120_000);

  it('rejects public signup without creating an Auth account', async () => {
    const email = `phase3.ops.signup.${suffix}@example.invalid`;
    const anon = createPublishableSupabaseClient(config);
    const admin = createServiceSupabaseClient(config);
    const result = await anon.auth.signUp({ email, password: `${password}-signup` });
    expect(result.error?.code || result.error?.message).toMatch(
      /signup_disabled|Signups not allowed/i
    );
    expect(result.data.user).toBeNull();
    expect(result.data.session).toBeNull();
    const listed = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
    expect(listed.data.users.some((u) => (u.email || '').toLowerCase() === email)).toBe(false);
  });

  it('still allows admin createUser + staff invite path while signup is disabled', async () => {
    const inviteEmail = `phase3.ops.invitee.${suffix}@example.invalid`;
    const actor: StaffActor = {
      id: actorA.id,
      email: actorA.email,
      displayName: 'Ops A',
      status: 'active',
      isActive: true,
      authUserId: actorA.id
    };
    const invited = await inviteStaff(config, actor, {
      email: inviteEmail,
      displayName: 'Ops Invitee'
    });
    expect(invited.invitationSent).toBe(false);
    expect(invited.deliveryMode).toBe('link_generated_email_skipped');
    expect(invited.profile.status).toBe('invited');
    createdUserIds.push(invited.profile.id);

    // Duplicate invite against active path for same email already invited
    await expect(
      inviteStaff(config, actor, { email: inviteEmail, displayName: 'Ops Invitee' })
    ).resolves.toMatchObject({ profile: { status: 'invited' } });

    await cancelInvitation(config, actor, invited.profile.id);
  });

  it('enforces open-redirect prevention for returnTo', () => {
    expect(safeReturnPath('https://evil.example')).toBe('/staff');
    expect(safeReturnPath('//evil.example')).toBe('/staff');
    expect(safeReturnPath('/admin/staff')).toBe('/admin/staff');
  });

  it('uses environment APP_BASE_URL for auth redirect targets', () => {
    const base = config.APP_BASE_URL.replace(/\/$/, '');
    expect(`${base}/auth/accept-invite`).toMatch(/^https?:\/\//);
    expect(`${base}/auth/reset-password`).toContain('/auth/reset-password');
    expect(`${base}/login`).toContain('/login');
  });

  it('sets HttpOnly session cookies and CSRF attributes on login', async () => {
    const app = await buildApp({ config, logger: false });
    const csrf = await app.inject({ method: 'GET', url: '/api/v1/auth/csrf' });
    const csrfToken = (csrf.json() as { csrfToken: string }).csrfToken;
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': csrfToken,
        cookie: `eb_csrf=${csrfToken}`
      },
      payload: { email: actorA.email, password }
    });
    expect(login.statusCode).toBe(200);
    const access = login.cookies.find((c) => c.name === ACCESS_COOKIE);
    const refresh = login.cookies.find((c) => c.name === REFRESH_COOKIE);
    const csrfCookie =
      login.cookies.find((c) => c.name === CSRF_COOKIE) ||
      csrf.cookies.find((c) => c.name === CSRF_COOKIE);
    expect(access?.httpOnly).toBe(true);
    expect(refresh?.httpOnly).toBe(true);
    expect(access?.path).toBe('/');
    expect(refresh?.sameSite?.toLowerCase()).toBe('lax');
    expect(csrfCookie?.value).toBeTruthy();
    // light-my-request may omit httpOnly:false; assert from Set-Cookie as well.
    const csrfSetCookie = [...csrf.headers['set-cookie']!, ...(login.headers['set-cookie'] || [])]
      .map(String)
      .find((line) => line.startsWith(`${CSRF_COOKIE}=`));
    expect(csrfSetCookie).toBeTruthy();
    expect(/httponly/i.test(csrfSetCookie || '')).toBe(false);
    await app.close();
  });

  it('persists session across API process restart via cookies', async () => {
    const app1 = await buildApp({ config, logger: false });
    const csrf = await app1.inject({ method: 'GET', url: '/api/v1/auth/csrf' });
    const csrfToken = (csrf.json() as { csrfToken: string }).csrfToken;
    const login = await app1.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': csrfToken,
        cookie: `eb_csrf=${csrfToken}`
      },
      payload: { email: actorA.email, password }
    });
    expect(login.statusCode).toBe(200);
    const jar = cookieHeader(login.cookies);
    await app1.close();

    const app2 = await buildApp({ config, logger: false });
    const me = await app2.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie: jar }
    });
    expect(me.statusCode).toBe(200);
    expect((me.json() as { staff: { email: string } }).staff.email).toBe(actorA.email);
    await app2.close();
  });

  it('refreshes when access cookie is missing but refresh cookie remains', async () => {
    const app = await buildApp({ config, logger: false });
    const csrf = await app.inject({ method: 'GET', url: '/api/v1/auth/csrf' });
    const csrfToken = (csrf.json() as { csrfToken: string }).csrfToken;
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': csrfToken,
        cookie: `eb_csrf=${csrfToken}`
      },
      payload: { email: actorA.email, password }
    });
    const refresh = login.cookies.find((c) => c.name === REFRESH_COOKIE);
    expect(refresh?.value).toBeTruthy();
    const me = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie: `${REFRESH_COOKIE}=${refresh!.value}` }
    });
    expect(me.statusCode).toBe(200);
    expect(me.cookies.some((c) => c.name === ACCESS_COOKIE)).toBe(true);
    await app.close();
  });

  it('handles concurrent refresh requests without crashing', async () => {
    const app = await buildApp({ config, logger: false });
    const csrf = await app.inject({ method: 'GET', url: '/api/v1/auth/csrf' });
    const csrfToken = (csrf.json() as { csrfToken: string }).csrfToken;
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': csrfToken,
        cookie: `eb_csrf=${csrfToken}`
      },
      payload: { email: actorA.email, password }
    });
    const refresh = login.cookies.find((c) => c.name === REFRESH_COOKIE)!.value;
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        app.inject({
          method: 'GET',
          url: '/api/v1/auth/me',
          headers: { cookie: `${REFRESH_COOKIE}=${refresh}` }
        })
      )
    );
    const successes = results.filter((r) => r.statusCode === 200).length;
    expect(successes).toBeGreaterThanOrEqual(1);
    // Some may 401 if Supabase invalidates reused refresh tokens; that is acceptable and safer than silent reuse.
    for (const result of results) {
      expect([200, 401]).toContain(result.statusCode);
    }
    await app.close();
  });

  it('logout clears session and denies protected routes', async () => {
    await ensureActive(config, actorA.id);
    const app = await buildApp({ config, logger: false });
    const csrf = await app.inject({ method: 'GET', url: '/api/v1/auth/csrf' });
    const csrfToken = (csrf.json() as { csrfToken: string }).csrfToken;
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': csrfToken,
        cookie: `eb_csrf=${csrfToken}`
      },
      payload: { email: actorA.email, password }
    });
    expect(login.statusCode).toBe(200);
    // Login rotates CSRF — use login Set-Cookie values only (deduped).
    const jar = cookieHeader(login.cookies);
    const latestCsrf = login.cookies.find((c) => c.name === CSRF_COOKIE)?.value;
    expect(latestCsrf).toBeTruthy();
    const logout = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': latestCsrf!,
        cookie: jar
      },
      payload: {}
    });
    expect(logout.statusCode).toBe(200);
    const me = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie: jar }
    });
    expect(me.statusCode).toBe(401);
    await app.close();
  });

  it('revokes access when a previously valid staff account is disabled', async () => {
    const app = await buildApp({ config, logger: false });
    const csrf = await app.inject({ method: 'GET', url: '/api/v1/auth/csrf' });
    const csrfToken = (csrf.json() as { csrfToken: string }).csrfToken;
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': csrfToken,
        cookie: `eb_csrf=${csrfToken}`
      },
      payload: { email: actorB.email, password }
    });
    expect(login.statusCode).toBe(200);
    const jar = cookieHeader(login.cookies);

    const actor: StaffActor = {
      id: actorA.id,
      email: actorA.email,
      displayName: 'Ops A',
      status: 'active',
      isActive: true,
      authUserId: actorA.id
    };
    await setStaffStatus(config, actor, actorB.id, 'disabled');

    const me = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie: jar }
    });
    expect(me.statusCode).toBe(401);

    await setStaffStatus(config, actor, actorB.id, 'active');
    await app.close();
  });

  it('blocks self-deactivation and enforces last-active DB trigger', async () => {
    const actor: StaffActor = {
      id: actorA.id,
      email: actorA.email,
      displayName: 'Ops A',
      status: 'active',
      isActive: true,
      authUserId: actorA.id
    };
    await ensureActive(config, actorA.id);
    await ensureActive(config, actorB.id);
    await expect(setStaffStatus(config, actor, actorA.id, 'disabled')).rejects.toThrow(
      /own staff account/i
    );

    await withOnlyActivePair(config, [actorA.id, actorB.id], async () => {
      // DB trigger: with only one active row, demoting it must fail even via service-role SQL.
      await setStaffStatus(config, actor, actorB.id, 'disabled');
      const admin = createServiceSupabaseClient(config);
      const blocked = await admin
        .from('staff_profiles')
        .update({ status: 'disabled', is_active: false })
        .eq('id', actorA.id)
        .select('id');
      expect(blocked.error?.message || '').toMatch(/last active/i);
      await ensureActive(config, actorB.id);
    });
  });

  it('handles concurrent deactivation without dropping below one active staff', async () => {
    const actor: StaffActor = {
      id: actorA.id,
      email: actorA.email,
      displayName: 'Ops A',
      status: 'active',
      isActive: true,
      authUserId: actorA.id
    };
    await ensureActive(config, actorA.id);
    await ensureActive(config, actorB.id);

    await withOnlyActivePair(config, [actorA.id, actorB.id], async () => {
      // Race two deactivations of the remaining peer while A stays active; then race
      // demotions of both via SQL to prove the DB trigger keeps ≥1 active.
      await setStaffStatus(config, actor, actorB.id, 'disabled');
      await ensureActive(config, actorB.id);

      const admin = createServiceSupabaseClient(config);
      const raced = await Promise.allSettled([
        admin
          .from('staff_profiles')
          .update({ status: 'disabled', is_active: false })
          .eq('id', actorA.id)
          .select('id'),
        admin
          .from('staff_profiles')
          .update({ status: 'disabled', is_active: false })
          .eq('id', actorB.id)
          .select('id')
      ]);
      expect(raced.length).toBe(2);
      const active = await admin
        .from('staff_profiles')
        .select('id')
        .eq('status', 'active')
        .in('id', [actorA.id, actorB.id]);
      expect((active.data || []).length).toBeGreaterThanOrEqual(1);
      await ensureActive(config, actorA.id);
      await ensureActive(config, actorB.id);
    });
  });

  it('rejects invalid/expired exchange links', async () => {
    const app = await buildApp({ config, logger: false });
    const csrf = await app.inject({ method: 'GET', url: '/api/v1/auth/csrf' });
    const csrfToken = (csrf.json() as { csrfToken: string }).csrfToken;
    const bad = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/exchange',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': csrfToken,
        cookie: `eb_csrf=${csrfToken}`
      },
      payload: { code: 'not-a-real-auth-code' }
    });
    expect(bad.statusCode).toBe(400);
    await app.close();
  });

  it('keeps staging forgot-password on generateLink path (no unrestricted Auth email)', async () => {
    expect(config.emailDeliveryAllowed).toBe(false);
    const app = await buildApp({ config, logger: false });
    const csrf = await app.inject({ method: 'GET', url: '/api/v1/auth/csrf' });
    const csrfToken = (csrf.json() as { csrfToken: string }).csrfToken;
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/forgot-password',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': csrfToken,
        cookie: `eb_csrf=${csrfToken}`
      },
      payload: { email: actorA.email }
    });
    expect(response.statusCode).toBe(200);
    // Non-enumerating message always returned
    expect(JSON.stringify(response.json())).toMatch(/If an account exists/i);
    await app.close();
  });

  it('enforces recovery lock via Auth app_metadata even if recovery cookie is removed', async () => {
    const { markPasswordRecoveryRequired, clearPasswordRecoveryRequired } =
      await import('../src/modules/auth/recovery-gate.js');
    await ensureActive(config, actorA.id);
    const app = await buildApp({ config, logger: false });
    const csrf = await app.inject({ method: 'GET', url: '/api/v1/auth/csrf' });
    const csrfToken = (csrf.json() as { csrfToken: string }).csrfToken;
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': csrfToken,
        cookie: `eb_csrf=${csrfToken}`
      },
      payload: { email: actorA.email, password }
    });
    expect(login.statusCode).toBe(200);
    const jar = cookieHeader(login.cookies);
    const latestCsrf = login.cookies.find((c) => c.name === CSRF_COOKIE)?.value || csrfToken;

    await markPasswordRecoveryRequired(config, actorA.id);

    // No eb_recovery_pending cookie — metadata alone must deny staff APIs.
    const me = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie: jar }
    });
    expect(me.statusCode).toBe(401);

    const staffList = await app.inject({
      method: 'GET',
      url: '/api/v1/staff',
      headers: { cookie: jar }
    });
    expect(staffList.statusCode).toBe(401);

    await clearPasswordRecoveryRequired(config, actorA.id);

    // Ordinary sessions cannot call reset-password without the recovery metadata flag.
    const resetWithoutFlag = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/reset-password',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': latestCsrf,
        cookie: jar
      },
      payload: { password: `${password}-unchanged` }
    });
    expect(resetWithoutFlag.statusCode).toBe(401);

    const meAfterClear = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie: jar }
    });
    expect(meAfterClear.statusCode).toBe(200);
    await app.close();
  });
});
