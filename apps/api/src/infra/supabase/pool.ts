import pg from 'pg';
import type { AppConfig } from '../../../../../shared/src/index.js';
import {
  AUTHORITATIVE_SUPABASE_PROJECTS,
  extractSupabaseProjectRefFromDatabaseUrl
} from '../../../../../shared/src/index.js';
import { sanitizeDbError, SupabaseInfraError } from './errors.js';
import { resolveDatabaseSslOptions } from './ssl.js';

const { Pool } = pg;

export type PgPool = pg.Pool;

let sharedPool: PgPool | null = null;
let sharedPoolKey: string | null = null;

function assertDatabaseUrlForConfig(config: AppConfig, databaseUrl: string): string {
  const meta = extractSupabaseProjectRefFromDatabaseUrl(databaseUrl);
  if (!meta.verifiable || !meta.ref) {
    throw new SupabaseInfraError(
      'db_url_unverifiable',
      'DATABASE_URL project identity is unverifiable for pool initialization.'
    );
  }

  const expected =
    config.APP_ENV === 'production'
      ? AUTHORITATIVE_SUPABASE_PROJECTS.production
      : AUTHORITATIVE_SUPABASE_PROJECTS.staging;

  if (meta.ref !== expected) {
    throw new SupabaseInfraError(
      'db_url_env_mismatch',
      `DATABASE_URL project identity does not match authoritative identity for APP_ENV=${config.APP_ENV}.`
    );
  }

  if (config.APP_ENV !== 'production' && meta.ref === AUTHORITATIVE_SUPABASE_PROJECTS.production) {
    throw new SupabaseInfraError(
      'db_url_production_blocked',
      'Refusing to open a production database connection from a non-production APP_ENV.'
    );
  }

  return databaseUrl;
}

export type CreatePoolOptions = {
  config: AppConfig;
  /** Override URL (e.g. migration direct connection). Must still pass identity checks. */
  connectionString?: string;
  max?: number;
  idleTimeoutMillis?: number;
  connectionTimeoutMillis?: number;
  /** When true, do not reuse/replace the process-wide shared pool. */
  ephemeral?: boolean;
};

export function createPgPool(options: CreatePoolOptions): PgPool {
  const connectionString = options.connectionString ?? options.config.DATABASE_URL;
  if (!connectionString) {
    throw new SupabaseInfraError(
      'db_url_missing',
      'DATABASE_URL is required to create a PostgreSQL pool.'
    );
  }

  assertDatabaseUrlForConfig(options.config, connectionString);

  const sslOptions = resolveDatabaseSslOptions(options.config);

  const pool = new Pool({
    connectionString,
    max: options.max ?? 3,
    idleTimeoutMillis: options.idleTimeoutMillis ?? 10_000,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 5_000,
    ssl: sslOptions.ssl
  });

  pool.on('error', (err) => {
    // Avoid leaking connection strings; log sanitized message only at call sites.
    void sanitizeDbError(err);
  });

  if (!options.ephemeral) {
    if (sharedPool && sharedPoolKey !== connectionString) {
      void sharedPool.end().catch(() => undefined);
    }
    sharedPool = pool;
    sharedPoolKey = connectionString;
  }

  return pool;
}

export function getSharedPgPool(config: AppConfig): PgPool | null {
  if (!config.DATABASE_URL) return null;
  if (!sharedPool) {
    return createPgPool({ config });
  }
  return sharedPool;
}

/** The process-wide, identity-guarded pool; short queries share it instead of opening per-request connections. */
export function requireSharedPgPool(config: AppConfig): PgPool {
  const pool = getSharedPgPool(config);
  if (!pool) {
    throw new SupabaseInfraError(
      'db_url_missing',
      'DATABASE_URL is required to create a PostgreSQL pool.'
    );
  }
  return pool;
}

export async function withTransaction<T>(
  pool: PgPool,
  fn: (client: pg.PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const result = await fn(client);
    await client.query('commit');
    return result;
  } catch (error) {
    try {
      await client.query('rollback');
    } catch {
      // ignore rollback failures
    }
    throw new SupabaseInfraError('db_transaction_failed', sanitizeDbError(error));
  } finally {
    client.release();
  }
}

export async function closeSharedPgPool(): Promise<void> {
  if (sharedPool) {
    const pool = sharedPool;
    sharedPool = null;
    sharedPoolKey = null;
    await pool.end();
  }
}
