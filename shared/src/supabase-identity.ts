/**
 * Supabase project-ref extraction and environment identity helpers.
 * Project refs are opaque; never validate by name substrings.
 */

import {
  AUTHORITATIVE_SUPABASE_PROJECTS,
  assertAuthoritativeIdentityDistinct,
  getAuthoritativeSupabaseIdentity,
  type AuthoritativeSupabaseIdentityMap
} from './supabase-projects.js';

export type SupabaseIdentityMap = {
  staging: string;
  production: string;
};

export type { AuthoritativeSupabaseIdentityMap };

const PROJECT_REF_PATTERN = /^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$/i;

export function normalizeProjectRef(value: string | undefined): string | undefined {
  const trimmed = String(value || '')
    .trim()
    .toLowerCase();
  if (!trimmed) return undefined;
  if (!PROJECT_REF_PATTERN.test(trimmed)) {
    throw new Error('Invalid Supabase project reference format.');
  }
  return trimmed;
}

export function extractSupabaseProjectRefFromApiUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();
    const match = /^([a-z0-9-]+)\.supabase\.co$/i.exec(host);
    return match?.[1]?.toLowerCase() ?? null;
  } catch {
    return null;
  }
}

/**
 * Supports:
 * - Direct: db.<ref>.supabase.co
 * - Pooler username: postgres.<ref>@*.pooler.supabase.com
 * - Some pooler hosts that still embed db.<ref>.supabase.co
 */
export function extractSupabaseProjectRefFromDatabaseUrl(databaseUrl: string): {
  ref: string | null;
  verifiable: boolean;
  format: 'direct' | 'pooler' | 'unknown';
} {
  try {
    const parsed = new URL(databaseUrl);
    if (!/^postgres(ql)?:$/i.test(parsed.protocol)) {
      return { ref: null, verifiable: false, format: 'unknown' };
    }

    const host = parsed.hostname.toLowerCase();
    const username = decodeURIComponent(parsed.username || '').toLowerCase();

    const direct = /^db\.([a-z0-9-]+)\.supabase\.co$/i.exec(host);
    if (direct?.[1]) {
      return { ref: direct[1].toLowerCase(), verifiable: true, format: 'direct' };
    }

    const userRef =
      /^postgres\.([a-z0-9-]+)$/i.exec(username) || /^([a-z0-9-]+)\.postgres$/i.exec(username);
    if (userRef?.[1] && /(\.pooler\.supabase\.com)$/i.test(host)) {
      return { ref: userRef[1].toLowerCase(), verifiable: true, format: 'pooler' };
    }

    // Unrecognized postgres URL shape — cannot verify project identity.
    return { ref: null, verifiable: false, format: 'unknown' };
  } catch {
    return { ref: null, verifiable: false, format: 'unknown' };
  }
}

/**
 * Expected project identity for APP_ENV comes from the authoritative map only.
 * local/test may target the staging project when developing against staging data;
 * they must never target production.
 */
export function resolveExpectedProjectRefForEnv(
  appEnv: 'local' | 'test' | 'staging' | 'production',
  identity: Pick<SupabaseIdentityMap, 'staging' | 'production'> = AUTHORITATIVE_SUPABASE_PROJECTS
): string {
  if (appEnv === 'production') return identity.production;
  return identity.staging;
}

export function loadAuthoritativeSupabaseIdentity(): SupabaseIdentityMap {
  assertAuthoritativeIdentityDistinct();
  return getAuthoritativeSupabaseIdentity();
}

export function formatConfigError(message: string): string {
  // Never include raw connection strings; callers must not interpolate secrets.
  return message.replace(/postgres(ql)?:\/\/[^\s]+/gi, '[REDACTED_DATABASE_URL]');
}

export {
  AUTHORITATIVE_SUPABASE_PROJECTS,
  AUTHORITATIVE_SUPABASE_API_URLS,
  assertAuthoritativeIdentityDistinct,
  getAuthoritativeSupabaseIdentity
} from './supabase-projects.js';
