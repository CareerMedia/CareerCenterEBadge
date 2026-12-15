import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { AppConfig } from '../../../../../shared/src/index.js';
import { AUTHORITATIVE_SUPABASE_PROJECTS } from '../../../../../shared/src/index.js';
import { SupabaseInfraError } from './errors.js';
import type { Database } from './types.js';

export type ServiceSupabaseClient = SupabaseClient<Database>;
export type PublishableSupabaseClient = SupabaseClient<Database>;

let sharedServiceClient: ServiceSupabaseClient | null = null;

function assertServerOnly(): void {
  const browserGlobal = (globalThis as { window?: unknown }).window;
  if (typeof browserGlobal !== 'undefined') {
    throw new SupabaseInfraError(
      'browser_forbidden',
      'Privileged Supabase clients cannot be initialized in a browser context.'
    );
  }
}

function assertUrlForEnv(config: AppConfig): string {
  if (!config.SUPABASE_URL || !config.supabaseProjectRef) {
    throw new SupabaseInfraError('supabase_url_missing', 'SUPABASE_URL is required.');
  }

  const expected =
    config.APP_ENV === 'production'
      ? AUTHORITATIVE_SUPABASE_PROJECTS.production
      : AUTHORITATIVE_SUPABASE_PROJECTS.staging;

  if (config.supabaseProjectRef !== expected) {
    throw new SupabaseInfraError(
      'supabase_url_env_mismatch',
      `SUPABASE_URL project identity does not match authoritative identity for APP_ENV=${config.APP_ENV}.`
    );
  }

  if (
    config.APP_ENV !== 'production' &&
    config.supabaseProjectRef === AUTHORITATIVE_SUPABASE_PROJECTS.production
  ) {
    throw new SupabaseInfraError(
      'supabase_production_blocked',
      'Refusing to initialize a production Supabase client from a non-production APP_ENV.'
    );
  }

  return config.SUPABASE_URL;
}

/**
 * Server-only privileged client (service role). Never import into frontend bundles.
 */
export function createServiceSupabaseClient(config: AppConfig): ServiceSupabaseClient {
  assertServerOnly();
  const url = assertUrlForEnv(config);
  if (!config.SUPABASE_SECRET_KEY) {
    throw new SupabaseInfraError(
      'supabase_secret_missing',
      'SUPABASE_SECRET_KEY is required for the service-role client.'
    );
  }

  const client = createClient<Database>(url, config.SUPABASE_SECRET_KEY, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false
    },
    global: {
      headers: {
        'X-Client-Info': 'ebadges-v2-service'
      }
    }
  });

  sharedServiceClient = client;
  return client;
}

/**
 * Server-side publishable client for simulating anon/authenticated PostgREST access in tests.
 * Not a substitute for the service role. Still must not ship secret keys.
 */
export function createPublishableSupabaseClient(config: AppConfig): PublishableSupabaseClient {
  assertServerOnly();
  const url = assertUrlForEnv(config);
  if (!config.SUPABASE_PUBLISHABLE_KEY) {
    throw new SupabaseInfraError(
      'supabase_publishable_missing',
      'SUPABASE_PUBLISHABLE_KEY is required for the publishable client.'
    );
  }

  return createClient<Database>(url, config.SUPABASE_PUBLISHABLE_KEY, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false
    },
    global: {
      headers: {
        'X-Client-Info': 'ebadges-v2-publishable'
      }
    }
  });
}

export function getSharedServiceSupabaseClient(config: AppConfig): ServiceSupabaseClient | null {
  if (!config.SUPABASE_URL || !config.SUPABASE_SECRET_KEY) return null;
  if (!sharedServiceClient) return createServiceSupabaseClient(config);
  return sharedServiceClient;
}

export function resetSupabaseClientsForTests(): void {
  sharedServiceClient = null;
}

/** Intentionally public browser config — never includes secret key or DATABASE_URL. */
export function publicSupabaseBrowserConfig(config: AppConfig): {
  url: string | null;
  publishableKeyConfigured: boolean;
} {
  return {
    url: config.supabaseConfigured ? (config.SUPABASE_URL ?? null) : null,
    publishableKeyConfigured: Boolean(config.SUPABASE_PUBLISHABLE_KEY)
  };
}
