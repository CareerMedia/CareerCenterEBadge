/**
 * Explicit hosted staging integration tests.
 *
 * Never inherited silently from a developer .env during `npm test`.
 * Run only via: `npm run test:staging-integration`
 * which sets V2_STAGING_INTEGRATION=1 and requires real staging credentials.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AUTHORITATIVE_SUPABASE_PROJECTS, parseAppConfig } from '../../../shared/src/index.js';
import {
  applyPendingMigrations,
  createPublishableSupabaseClient,
  createPgPool,
  describeDatabaseSsl,
  resolveDatabaseSslOptions,
  removeAssetViaServiceRole,
  SUPABASE_ROOT_CA_2021_FINGERPRINT_SHA256,
  uploadAssetViaServiceRole
} from '../src/infra/supabase/index.js';
import { evaluateReadiness } from '../src/routes/health.js';

if (process.env.V2_STAGING_INTEGRATION !== '1') {
  throw new Error(
    'staging.integration.test.ts must be run via npm run test:staging-integration (V2_STAGING_INTEGRATION=1).'
  );
}

const STAGING = AUTHORITATIVE_SUPABASE_PROJECTS.staging;

function requireStagingConfig() {
  // Certified hosted runs always verify TLS — never inherit insecure local flags.
  delete process.env.DATABASE_SSL_REJECT_UNAUTHORIZED;
  delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;

  const config = parseAppConfig(process.env);
  if (config.APP_ENV === 'production') {
    throw new Error('Staging integration refused: APP_ENV=production.');
  }
  if (config.supabaseProjectRef !== STAGING) {
    throw new Error(
      'Staging integration refused: SUPABASE_URL is not the authoritative staging project.'
    );
  }
  if (!config.DATABASE_URL || !config.SUPABASE_SECRET_KEY || !config.SUPABASE_PUBLISHABLE_KEY) {
    throw new Error(
      'Staging integration requires DATABASE_URL, SUPABASE_SECRET_KEY, and SUPABASE_PUBLISHABLE_KEY.'
    );
  }
  return config;
}

describe('Hosted staging Supabase integration', () => {
  const syntheticPath = `phase2-cert/${Date.now()}-synthetic.txt`;
  let config: ReturnType<typeof requireStagingConfig>;

  beforeAll(() => {
    config = requireStagingConfig();
  });

  it('verifies staging project identity before connecting', () => {
    expect(config.supabaseProjectRef).toBe(STAGING);
  });

  it('connects with verified database TLS using the pinned Supabase CA', async () => {
    const ssl = resolveDatabaseSslOptions(config);
    expect(describeDatabaseSsl(ssl)).toEqual({
      mode: 'verified',
      rejectUnauthorized: true,
      caSource: 'embedded',
      caFingerprintSha256: SUPABASE_ROOT_CA_2021_FINGERPRINT_SHA256
    });

    const pool = createPgPool({ config, ephemeral: true, max: 1 });
    try {
      const result = await pool.query<{ ok: number }>('select 1::int as ok');
      expect(result.rows[0]?.ok).toBe(1);
    } finally {
      await pool.end();
    }
  });

  it('applies pending migrations idempotently against staging', async () => {
    const migrateUrl = config.DATABASE_URL_MIGRATE || config.DATABASE_URL!;
    const first = await applyPendingMigrations({
      config,
      connectionString: migrateUrl
    });
    const second = await applyPendingMigrations({
      config,
      connectionString: migrateUrl
    });
    expect(second.applied).toEqual([]);
    expect(second.alreadyApplied.length).toBeGreaterThan(0);
    expect(first.alreadyApplied.length + first.applied.length).toBe(second.alreadyApplied.length);
  });

  it('denies anonymous reads of private tables via publishable key', async () => {
    const anon = createPublishableSupabaseClient(config);
    const { data, error } = await anon.from('recipients').select('id').limit(1);
    expect(data === null || data.length === 0).toBe(true);
    expect(error).toBeTruthy();
  });

  it('denies anonymous writes to private storage', async () => {
    const anon = createPublishableSupabaseClient(config);
    const { error } = await anon.storage
      .from('private-assets')
      .upload(syntheticPath, Buffer.from('should-fail'), {
        contentType: 'text/plain',
        upsert: false
      });
    expect(error).toBeTruthy();
  });

  it('allows service-role synthetic private asset upload and cleanup', async () => {
    const uploaded = await uploadAssetViaServiceRole({
      config,
      bucket: 'private-assets',
      objectPath: syntheticPath,
      mimeType: 'text/plain',
      bytes: Buffer.from('phase2-synthetic')
    });
    expect(uploaded.contentHash).toMatch(/^[a-f0-9]{64}$/);
    await removeAssetViaServiceRole({
      config,
      bucket: 'private-assets',
      objectPath: syntheticPath
    });
  });

  it('reports readiness pass for configured staging dependencies', async () => {
    const readiness = await evaluateReadiness(config);
    expect(readiness.checks.database?.status).toBe('pass');
    expect(readiness.checks.storage?.status).toBe('pass');
    expect(readiness.platformReady).toBe(false);
    expect(JSON.stringify(readiness)).not.toMatch(/postgres(ql)?:\/\//i);
    expect(JSON.stringify(readiness)).not.toMatch(/sb_secret_/i);
  });

  afterAll(async () => {
    try {
      await removeAssetViaServiceRole({
        config,
        bucket: 'private-assets',
        objectPath: syntheticPath
      });
    } catch {
      // best-effort cleanup
    }
  });
});
