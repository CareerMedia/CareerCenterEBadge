/**
 * Guarded Phase 2 migration runner (staging only).
 * Invoked via scripts/v2/migrate-staging.mjs using tsx.
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { AUTHORITATIVE_SUPABASE_PROJECTS, parseAppConfig } from '../../shared/src/index.js';
import {
  applyPendingMigrations,
  assertMigrationTargetAllowed
} from '../../apps/api/src/infra/supabase/migrate.js';
import {
  describeDatabaseSsl,
  resolveDatabaseSslOptions
} from '../../apps/api/src/infra/supabase/ssl.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function loadDotEnv(): void {
  const filePath = path.join(root, '.env');
  if (!fs.existsSync(filePath)) return;
  for (const rawLine of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

function classifySecret(value: string | undefined): 'missing' | 'placeholder' | 'configured' {
  if (!value) return 'missing';
  if (/YOUR_|PASSWORD|CONNECTION_STRING/i.test(value)) return 'placeholder';
  return 'configured';
}

async function main(): Promise<void> {
  loadDotEnv();
  const dryRun = process.argv.includes('--dry-run');
  const config = parseAppConfig(process.env);
  const migrateUrl = config.DATABASE_URL_MIGRATE || config.DATABASE_URL;

  const tls = describeDatabaseSsl(resolveDatabaseSslOptions(config));
  console.log(
    JSON.stringify(
      {
        appEnv: config.APP_ENV,
        dryRun,
        targetMustBe: AUTHORITATIVE_SUPABASE_PROJECTS.staging,
        supabaseUrlConfigured: Boolean(config.SUPABASE_URL),
        databaseUrl: classifySecret(config.DATABASE_URL),
        databaseUrlMigrate: classifySecret(config.DATABASE_URL_MIGRATE),
        usingMigrateUrl: Boolean(config.DATABASE_URL_MIGRATE),
        databaseTls: tls
      },
      null,
      2
    )
  );

  if (!migrateUrl || classifySecret(migrateUrl) !== 'configured') {
    console.error(
      'Blocked: provide a real staging DATABASE_URL or DATABASE_URL_MIGRATE (not YOUR_* placeholders).'
    );
    process.exit(2);
  }

  if (config.APP_ENV === 'production') {
    console.error('Blocked: production migrations are forbidden in Phase 2.');
    process.exit(2);
  }

  assertMigrationTargetAllowed(config, migrateUrl);

  const result = await applyPendingMigrations({
    config,
    connectionString: migrateUrl,
    dryRun
  });

  console.log(
    JSON.stringify(
      {
        ok: true,
        dryRun,
        appliedCount: result.applied.length,
        alreadyAppliedCount: result.alreadyApplied.length,
        applied: result.applied,
        alreadyApplied: result.alreadyApplied
      },
      null,
      2
    )
  );
}

main().catch((error) => {
  console.error('Migration failed:', error instanceof Error ? error.message : error);
  process.exit(1);
});
