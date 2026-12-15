import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../../../../../shared/src/index.js';
import {
  AUTHORITATIVE_SUPABASE_PROJECTS,
  extractSupabaseProjectRefFromDatabaseUrl
} from '../../../../../shared/src/index.js';
import { sanitizeDbError, SupabaseInfraError } from './errors.js';
import { createPgPool } from './pool.js';

export type MigrationFile = {
  version: string;
  filename: string;
  absolutePath: string;
  sql: string;
};

export function resolveMigrationsDir(cwd = process.cwd()): string {
  return path.resolve(cwd, 'supabase/migrations');
}

export function listMigrationFiles(migrationsDir = resolveMigrationsDir()): MigrationFile[] {
  if (!fs.existsSync(migrationsDir)) {
    throw new SupabaseInfraError('migrations_missing', 'supabase/migrations directory is missing.');
  }

  return fs
    .readdirSync(migrationsDir)
    .filter((name) => /^\d+_.*\.sql$/i.test(name))
    .sort()
    .map((filename) => {
      const absolutePath = path.join(migrationsDir, filename);
      const version = filename.replace(/\.sql$/i, '');
      return {
        version,
        filename,
        absolutePath,
        sql: fs.readFileSync(absolutePath, 'utf8')
      };
    });
}

export function assertMigrationTargetAllowed(config: AppConfig, connectionString: string): void {
  if (config.APP_ENV === 'production') {
    throw new SupabaseInfraError(
      'migrate_production_forbidden',
      'Production migration execution is prohibited until a separately authorized cutover.'
    );
  }

  const meta = extractSupabaseProjectRefFromDatabaseUrl(connectionString);
  if (!meta.verifiable || !meta.ref) {
    throw new SupabaseInfraError(
      'migrate_url_unverifiable',
      'Migration connection string project identity is unverifiable.'
    );
  }

  if (meta.ref === AUTHORITATIVE_SUPABASE_PROJECTS.production) {
    throw new SupabaseInfraError(
      'migrate_production_forbidden',
      'Refusing migration against the production Supabase project.'
    );
  }

  if (meta.ref !== AUTHORITATIVE_SUPABASE_PROJECTS.staging) {
    throw new SupabaseInfraError(
      'migrate_unexpected_project',
      'Migration connection does not target the authoritative staging project.'
    );
  }
}

/**
 * Applies pending SQL migrations using a guarded connection.
 * Tracks applied versions in public.app_migration_history (created if needed).
 * Never targets production.
 */
export async function applyPendingMigrations(options: {
  config: AppConfig;
  connectionString: string;
  dryRun?: boolean;
}): Promise<{ applied: string[]; alreadyApplied: string[] }> {
  assertMigrationTargetAllowed(options.config, options.connectionString);

  const migrations = listMigrationFiles();
  const pool = createPgPool({
    config: options.config,
    connectionString: options.connectionString,
    ephemeral: true,
    max: 1
  });

  const applied: string[] = [];
  const alreadyApplied: string[] = [];

  try {
    await pool.query(`
      create table if not exists public.app_migration_history (
        version text primary key,
        filename text not null,
        applied_at timestamptz not null default now()
      );
    `);

    const existing = await pool.query<{ version: string }>(
      'select version from public.app_migration_history order by version asc'
    );
    const appliedSet = new Set(existing.rows.map((row) => row.version));

    for (const migration of migrations) {
      if (appliedSet.has(migration.version)) {
        alreadyApplied.push(migration.version);
        continue;
      }

      if (options.dryRun) {
        applied.push(migration.version);
        continue;
      }

      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query(migration.sql);
        await client.query(
          'insert into public.app_migration_history (version, filename) values ($1, $2)',
          [migration.version, migration.filename]
        );
        await client.query('commit');
        applied.push(migration.version);
      } catch (error) {
        await client.query('rollback').catch(() => undefined);
        throw new SupabaseInfraError(
          'migrate_failed',
          `Migration ${migration.filename} failed: ${sanitizeDbError(error)}`
        );
      } finally {
        client.release();
      }
    }

    return { applied, alreadyApplied };
  } finally {
    await pool.end().catch(() => undefined);
  }
}
