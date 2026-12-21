import {
  AUTHORITATIVE_SUPABASE_PROJECTS,
  extractSupabaseProjectRefFromDatabaseUrl,
  parseAppConfig,
  type AppConfig
} from '../../../../../shared/src/index.js';
import { describeDatabaseSsl, resolveDatabaseSslOptions } from '../../infra/supabase/ssl.js';
import { PgStorageDestination } from './destination-pg.js';
import { MigrationError } from './errors.js';
import type { SourceLabel } from './types.js';

/**
 * Phase 4 authorizes synthetic migration into staging only. Applying an
 * authorized (real) snapshot requires a separate owner authorization and a
 * reviewed code change to this constant; it is not a runtime flag.
 */
export const PHASE4_AUTHORIZED_SNAPSHOT_APPLY_ENABLED = false;

export type DestinationIntent = 'read' | 'write';

export type VerifiedTarget = {
  config: AppConfig;
  connectionString: string;
  projectRef: string;
  tls: ReturnType<typeof describeDatabaseSsl>;
};

/**
 * Verifies the destination before any connection is opened:
 * - APP_ENV is not production;
 * - SUPABASE_URL and the database URL both resolve to the authoritative
 *   staging project (production and unknown projects are refused);
 * - the operator re-typed the staging project ref (`--confirm-target`);
 * - database TLS verification is enabled with the pinned Supabase CA;
 * - real-snapshot writes stay disabled during Phase 4.
 */
export function verifyMigrationTarget(options: {
  env: Record<string, string | undefined>;
  confirmTarget: string | undefined;
  intent: DestinationIntent;
  sourceLabel: SourceLabel;
}): VerifiedTarget {
  const { env } = options;
  const insecure = String(env.DATABASE_SSL_REJECT_UNAUTHORIZED ?? '')
    .trim()
    .toLowerCase();
  if (['false', '0', 'no', 'off'].includes(insecure) || env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new MigrationError(
      'migration_tls_unverified',
      'Migration requires verified database TLS; remove DATABASE_SSL_REJECT_UNAUTHORIZED/NODE_TLS_REJECT_UNAUTHORIZED overrides.'
    );
  }

  let config: AppConfig;
  try {
    config = parseAppConfig(env);
  } catch {
    throw new MigrationError(
      'migration_config_invalid',
      'Environment configuration is invalid for migration.'
    );
  }
  if (config.APP_ENV === 'production') {
    throw new MigrationError(
      'migration_production_forbidden',
      'Migration against APP_ENV=production is forbidden in Phase 4.'
    );
  }

  const staging = AUTHORITATIVE_SUPABASE_PROJECTS.staging;
  const production = AUTHORITATIVE_SUPABASE_PROJECTS.production;
  if (config.supabaseProjectRef === production) {
    throw new MigrationError(
      'migration_production_forbidden',
      'Refusing to target the production Supabase project.'
    );
  }
  if (config.supabaseProjectRef !== staging) {
    throw new MigrationError(
      'migration_wrong_project',
      'SUPABASE_URL does not resolve to the authoritative staging project.'
    );
  }

  const connectionString = config.DATABASE_URL_MIGRATE || config.DATABASE_URL;
  if (!connectionString || !config.SUPABASE_SECRET_KEY) {
    throw new MigrationError(
      'migration_credentials_missing',
      'DATABASE_URL and SUPABASE_SECRET_KEY are required.'
    );
  }
  const dbMeta = extractSupabaseProjectRefFromDatabaseUrl(connectionString);
  if (!dbMeta.verifiable || !dbMeta.ref) {
    throw new MigrationError(
      'migration_wrong_project',
      'Database URL project identity is unverifiable.'
    );
  }
  if (dbMeta.ref === production) {
    throw new MigrationError(
      'migration_production_forbidden',
      'Refusing to connect to the production database.'
    );
  }
  if (dbMeta.ref !== staging) {
    throw new MigrationError(
      'migration_wrong_project',
      'Database URL does not resolve to the authoritative staging project.'
    );
  }

  if (options.confirmTarget !== staging) {
    throw new MigrationError(
      'migration_target_unconfirmed',
      'Pass --confirm-target with the staging project ref to confirm the destination.'
    );
  }

  if (
    options.intent === 'write' &&
    options.sourceLabel === 'authorized_snapshot' &&
    !PHASE4_AUTHORIZED_SNAPSHOT_APPLY_ENABLED
  ) {
    throw new MigrationError(
      'migration_real_data_not_authorized',
      'Applying a real (authorized) snapshot is not authorized in Phase 4. Only synthetic fixtures may be written to staging.'
    );
  }

  const ssl = resolveDatabaseSslOptions(config, env);
  const tls = describeDatabaseSsl(ssl);
  if (tls.mode !== 'verified' || !tls.rejectUnauthorized) {
    throw new MigrationError(
      'migration_tls_unverified',
      'Database TLS verification is not active.'
    );
  }

  return { config, connectionString, projectRef: staging, tls };
}

export function openVerifiedDestination(target: VerifiedTarget): PgStorageDestination {
  return new PgStorageDestination(target.config, target.connectionString);
}
