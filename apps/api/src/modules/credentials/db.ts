import type pg from 'pg';
import { AppError, type AppConfig } from '../../../../../shared/src/index.js';
import { sanitizeDbError } from '../../infra/supabase/errors.js';
import { getSharedPgPool, type PgPool } from '../../infra/supabase/pool.js';

/** Minimal query surface; every engine function accepts a transaction client. */
export type Q = Pick<pg.PoolClient, 'query'>;

export function requirePool(config: AppConfig): PgPool {
  const pool = getSharedPgPool(config);
  if (!pool) {
    throw new AppError({
      message: 'Credential storage is not configured.',
      statusCode: 503,
      code: 'dependency_unavailable',
      expose: true
    });
  }
  return pool;
}

export function conflict(reason: string, message: string, extra: Record<string, unknown> = {}) {
  return new AppError({
    message,
    statusCode: 409,
    code: 'conflict',
    expose: true,
    details: { reason, ...extra }
  });
}

export function notFound(message = 'Not found.') {
  return new AppError({ message, statusCode: 404, code: 'not_found', expose: true });
}

export function invalid(reason: string, message: string, extra: Record<string, unknown> = {}) {
  return new AppError({
    message,
    statusCode: 400,
    code: 'validation_error',
    expose: true,
    details: { reason, ...extra }
  });
}

/**
 * Pool exhaustion (pg's connect timeout), refused/terminated connections,
 * connection-class SQLSTATEs (08xxx), too_many_connections, and shutdowns.
 */
function isUnavailable(error: unknown): boolean {
  const e = error as { code?: unknown; message?: unknown };
  const code = typeof e?.code === 'string' ? e.code : '';
  if (code.startsWith('08') || ['53300', '57P01', '57P02', '57P03'].includes(code)) return true;
  if (['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND'].includes(code)) return true;
  const message = typeof e?.message === 'string' ? e.message : '';
  return /timeout exceeded when trying to connect|Connection terminated/i.test(message);
}

/**
 * Maps database errors raised by constraints and lifecycle triggers to safe API
 * errors. Messages never include SQL, connection details, or row contents.
 */
export function mapDbError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  const code = (error as { code?: string })?.code;
  if (code === '23505')
    return conflict('unique_violation', 'The change conflicts with an existing record.');
  if (code === '42501' || code === '23514' || code === '23503' || code === '23502') {
    return conflict('integrity_rule', 'The change violates a credential integrity rule.');
  }
  if (code === '40001' || code === '40P01' || code === '55P03' || code === '57014') {
    return conflict('concurrent_update', 'The record is busy. Retry the request.', {
      retryable: true
    });
  }
  if (isUnavailable(error)) {
    return new AppError({
      message: 'Credential storage is temporarily unavailable. Retry the request.',
      statusCode: 503,
      code: 'dependency_unavailable',
      expose: true,
      details: { reason: 'database_unavailable', retryable: true }
    });
  }
  return new AppError({
    message: 'Credential storage operation failed.',
    statusCode: 500,
    code: 'internal_error',
    expose: false,
    cause: new Error(sanitizeDbError(error))
  });
}

/** Per-transaction limits; `set local` never leaks to the next pool user. */
export const WRITE_LOCK_TIMEOUT = '5s';
export const WRITE_STATEMENT_TIMEOUT = '20s';
export const READ_STATEMENT_TIMEOUT = '15s';

async function runTransaction<T>(
  pool: PgPool,
  setup: string[],
  fn: (client: pg.PoolClient) => Promise<T>
): Promise<T> {
  let client: pg.PoolClient;
  try {
    client = await pool.connect();
  } catch (error) {
    throw mapDbError(error);
  }
  // A client whose rollback failed is destroyed instead of returned to the pool.
  let broken = false;
  try {
    for (const sql of setup) await client.query(sql);
    const result = await fn(client);
    await client.query('commit');
    return result;
  } catch (error) {
    await client.query('rollback').catch(() => {
      broken = true;
    });
    throw mapDbError(error);
  } finally {
    client.release(broken || undefined);
  }
}

/** Runs `fn` in one transaction with bounded lock and statement time. */
export function inTransaction<T>(pool: PgPool, fn: (client: pg.PoolClient) => Promise<T>) {
  return runTransaction(
    pool,
    [
      'begin',
      `set local lock_timeout = '${WRITE_LOCK_TIMEOUT}'`,
      `set local statement_timeout = '${WRITE_STATEMENT_TIMEOUT}'`
    ],
    fn
  );
}

/** Read-only transaction (consistent snapshot for multi-query reads). */
export function inReadTransaction<T>(pool: PgPool, fn: (client: pg.PoolClient) => Promise<T>) {
  return runTransaction(
    pool,
    ['begin transaction read only', `set local statement_timeout = '${READ_STATEMENT_TIMEOUT}'`],
    fn
  );
}

/** Signed 64-bit advisory lock key for a namespaced string. */
export async function advisoryXactLock(q: Q, namespace: string, value: string) {
  await q.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`${namespace}:${value}`]);
}
