import type { AppConfig } from '../../../../../shared/src/index.js';
import { createServiceSupabaseClient } from './clients.js';
import { sanitizeDbError } from './errors.js';
import { createPgPool } from './pool.js';
import { probeStorageBuckets } from './storage.js';
import { EXPECTED_SCHEMA_PHASE, EXPECTED_SCHEMA_VERSION } from './types.js';

export type DependencyCheck = {
  status: 'pass' | 'fail' | 'not_required';
  detail: string;
};

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function checkDatabaseReadiness(
  config: AppConfig,
  timeoutMs = 4_000
): Promise<DependencyCheck> {
  if (!config.supabaseConfigured || !config.DATABASE_URL || !config.SUPABASE_SECRET_KEY) {
    if (config.supabaseConfigured) {
      return {
        status: 'fail',
        detail: 'Supabase is configured but DATABASE_URL or SUPABASE_SECRET_KEY is incomplete.'
      };
    }
    return { status: 'not_required', detail: 'Supabase is not configured for this process.' };
  }

  let pool: ReturnType<typeof createPgPool> | null = null;
  try {
    pool = createPgPool({ config, ephemeral: true, max: 1, connectionTimeoutMillis: timeoutMs });
    const result = await withTimeout(
      pool.query<{ phase: number; schema_version: string }>(
        'select phase, schema_version from public.app_schema_meta where singleton = true'
      ),
      timeoutMs,
      'database readiness'
    );

    const row = result.rows[0];
    if (!row) {
      return {
        status: 'fail',
        detail:
          'Database reachable but required schema metadata is missing (migrations not applied).'
      };
    }
    if (row.phase < EXPECTED_SCHEMA_PHASE || row.schema_version !== EXPECTED_SCHEMA_VERSION) {
      return {
        status: 'fail',
        detail: 'Database schema version does not match the required Phase 2 migration set.'
      };
    }
    return { status: 'pass', detail: 'Database connectivity and schema metadata verified.' };
  } catch (error) {
    return { status: 'fail', detail: sanitizeDbError(error) };
  } finally {
    if (pool) {
      await pool.end().catch(() => undefined);
    }
  }
}

export async function checkStorageReadiness(
  config: AppConfig,
  timeoutMs = 4_000
): Promise<DependencyCheck> {
  if (!config.supabaseConfigured || !config.SUPABASE_SECRET_KEY) {
    if (config.supabaseConfigured) {
      return {
        status: 'fail',
        detail: 'Supabase is configured but SUPABASE_SECRET_KEY is incomplete for storage checks.'
      };
    }
    return { status: 'not_required', detail: 'Supabase is not configured for this process.' };
  }

  try {
    // Touch service client construction (identity checks) before probe.
    createServiceSupabaseClient(config);
    const probe = await withTimeout(probeStorageBuckets(config), timeoutMs, 'storage readiness');
    return probe.ok
      ? { status: 'pass', detail: probe.detail }
      : { status: 'fail', detail: probe.detail };
  } catch (error) {
    return { status: 'fail', detail: sanitizeDbError(error) };
  }
}
