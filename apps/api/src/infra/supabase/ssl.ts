import fs from 'node:fs';
import { X509Certificate } from 'node:crypto';
import path from 'node:path';
import type { AppConfig, AppEnvironment } from '../../../../../shared/src/index.js';
import { sanitizeDbError, SupabaseInfraError } from './errors.js';
import {
  SUPABASE_ROOT_CA_2021_FINGERPRINT_SHA256,
  SUPABASE_ROOT_CA_2021_PEM
} from './supabase-root-ca.js';

export type DatabaseSslMode = 'verified' | 'insecure_uncertified_local_only';

export type DatabaseSslOptions = {
  /** node-pg ssl option object. Never logs certificate bodies. */
  ssl: { rejectUnauthorized: true; ca: string } | { rejectUnauthorized: false };
  mode: DatabaseSslMode;
  caFingerprintSha256: string | null;
  caSource: 'embedded' | 'file' | 'none';
};

function parseDisableFlag(value: string | undefined): boolean {
  if (value == null || value === '') return false;
  const normalized = value.trim().toLowerCase();
  return (
    normalized === 'false' || normalized === '0' || normalized === 'no' || normalized === 'off'
  );
}

/**
 * Staging/production must never disable database TLS verification.
 * Local/test may set DATABASE_SSL_REJECT_UNAUTHORIZED=false only as an
 * explicitly uncertified escape hatch (not used by hosted integration tests).
 */
export function assertDatabaseSslPolicy(
  appEnv: AppEnvironment,
  env: Record<string, string | undefined> = process.env
): void {
  const disableVerification = parseDisableFlag(env.DATABASE_SSL_REJECT_UNAUTHORIZED);
  if (!disableVerification) return;

  if (appEnv === 'staging' || appEnv === 'production') {
    throw new SupabaseInfraError(
      'db_ssl_insecure_forbidden',
      `DATABASE_SSL_REJECT_UNAUTHORIZED=false is forbidden for APP_ENV=${appEnv}. Database TLS certificate verification is required for staging and production.`
    );
  }
}

function loadCaPem(env: Record<string, string | undefined>): {
  pem: string;
  source: 'embedded' | 'file';
  fingerprintSha256: string;
} {
  const overridePath = env.DATABASE_SSL_CA_FILE?.trim();
  const pem = overridePath
    ? fs.readFileSync(path.resolve(overridePath), 'utf8')
    : SUPABASE_ROOT_CA_2021_PEM;

  let cert: X509Certificate;
  try {
    cert = new X509Certificate(pem);
  } catch (error) {
    throw new SupabaseInfraError(
      'db_ssl_ca_invalid',
      `Database SSL CA certificate could not be parsed: ${sanitizeDbError(error)}`
    );
  }

  if (cert.fingerprint256 !== SUPABASE_ROOT_CA_2021_FINGERPRINT_SHA256) {
    throw new SupabaseInfraError(
      'db_ssl_ca_fingerprint_mismatch',
      'Database SSL CA certificate fingerprint does not match the pinned Supabase Root 2021 CA.'
    );
  }

  return {
    pem,
    source: overridePath ? 'file' : 'embedded',
    fingerprintSha256: cert.fingerprint256
  };
}

/**
 * Resolve TLS options for Supabase Postgres connections.
 * Default: verify certificates using the pinned Supabase Root 2021 CA.
 */
export function resolveDatabaseSslOptions(
  config: Pick<AppConfig, 'APP_ENV'>,
  env: Record<string, string | undefined> = process.env
): DatabaseSslOptions {
  assertDatabaseSslPolicy(config.APP_ENV, env);

  const disableVerification = parseDisableFlag(env.DATABASE_SSL_REJECT_UNAUTHORIZED);
  if (disableVerification) {
    // Uncertified local/test-only path. Staging/production already rejected above.
    return {
      ssl: { rejectUnauthorized: false },
      mode: 'insecure_uncertified_local_only',
      caFingerprintSha256: null,
      caSource: 'none'
    };
  }

  const ca = loadCaPem(env);
  return {
    ssl: { rejectUnauthorized: true, ca: ca.pem },
    mode: 'verified',
    caFingerprintSha256: ca.fingerprintSha256,
    caSource: ca.source
  };
}

/** Public metadata suitable for readiness / diagnostics (no PEM contents). */
export function describeDatabaseSsl(options: DatabaseSslOptions): {
  mode: DatabaseSslMode;
  rejectUnauthorized: boolean;
  caSource: DatabaseSslOptions['caSource'];
  caFingerprintSha256: string | null;
} {
  return {
    mode: options.mode,
    rejectUnauthorized: options.ssl.rejectUnauthorized,
    caSource: options.caSource,
    caFingerprintSha256: options.caFingerprintSha256
  };
}
