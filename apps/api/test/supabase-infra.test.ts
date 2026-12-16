import { X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AUTHORITATIVE_SUPABASE_PROJECTS, parseAppConfig } from '../../../shared/src/index.js';
import {
  assertAllowedUpload,
  assertDatabaseSslPolicy,
  assertMigrationTargetAllowed,
  assertSafeObjectPath,
  describeDatabaseSsl,
  EXPECTED_SCHEMA_VERSION,
  listMigrationFiles,
  publicSupabaseBrowserConfig,
  resolveDatabaseSslOptions,
  resolveMigrationsDir,
  SUPABASE_ROOT_CA_2021_FINGERPRINT_SHA256,
  SUPABASE_ROOT_CA_2021_PEM,
  SupabaseInfraError
} from '../src/infra/supabase/index.js';

const STAGING = AUTHORITATIVE_SUPABASE_PROJECTS.staging;
const PRODUCTION = AUTHORITATIVE_SUPABASE_PROJECTS.production;

describe('Phase 2 migration inventory', () => {
  it('lists deterministic ordered SQL migrations', () => {
    const files = listMigrationFiles(resolveMigrationsDir());
    expect(files.length).toBeGreaterThanOrEqual(5);
    expect(files.some((file) => file.filename.includes('phase3_staff_auth'))).toBe(true);
    const names = files.map((file) => file.filename);
    expect(names).toEqual([...names].sort());
    expect(names.some((name) => name.includes('core_schema'))).toBe(true);
    expect(names.some((name) => name.includes('rls'))).toBe(true);
    expect(names.some((name) => name.includes('storage'))).toBe(true);
  });

  it('core schema defines required tables and credential id format', () => {
    const core = fs.readFileSync(
      path.join(resolveMigrationsDir(), '20261215120100_phase2_core_schema.sql'),
      'utf8'
    );
    for (const table of [
      'staff_profiles',
      'recipients',
      'credentials',
      'badge_templates',
      'badge_template_versions',
      'certificate_layouts',
      'assets',
      'credential_artifacts',
      'app_settings',
      'audit_logs'
    ]) {
      expect(core).toContain(`create table public.${table}`);
    }
    expect(core).toMatch(/credentials_id_format/);
    expect(core).toContain('^[A-Z][A-Z0-9]*-[0-9]{8}-[0-9]{4}$');
    expect(core).toContain('Published badge_template_versions rows are immutable');
    expect(core).toContain(
      'certificate_layouts referenced by published template versions are immutable'
    );
    expect(core).toContain('never_expires');
    expect(core).toContain('issuance_source');
    expect(core).toContain('Email is not a unique identity key');
  });

  it('RLS migration enables force RLS and staff gate without anon grants', () => {
    const rls = fs.readFileSync(
      path.join(resolveMigrationsDir(), '20261215120200_phase2_rls_grants.sql'),
      'utf8'
    );
    expect(rls).toContain('create or replace function public.is_staff()');
    expect(rls).toContain('force row level security');
    expect(rls).toContain('revoke all on table public.recipients from anon, authenticated');
    expect(rls).toContain('using (public.is_staff())');
    expect(rls).not.toMatch(/create policy[\s\S]*to anon[\s\S]*on public\.recipients/i);
  });

  it('storage migration defines public and private buckets with MIME limits', () => {
    const storage = fs.readFileSync(
      path.join(resolveMigrationsDir(), '20261215120300_phase2_storage.sql'),
      'utf8'
    );
    expect(storage).toContain("'public-assets'");
    expect(storage).toContain("'private-assets'");
    expect(storage).toContain('public_assets_anon_read');
    expect(storage).toContain('private_assets_staff_read');
    expect(storage).toContain('image/png');
  });

  it('exposes the expected schema version constant', () => {
    expect(EXPECTED_SCHEMA_VERSION).toBe('phase2-20261215');
  });
});

describe('migration target guards', () => {
  const base = {
    APP_ENV: 'local',
    APP_BASE_URL: 'http://127.0.0.1:8787',
    NODE_ENV: 'development',
    EMAIL_DELIVERY_ENABLED: 'false',
    SUPABASE_URL: `https://${STAGING}.supabase.co`,
    DATABASE_URL:
      `postgresql://postgres.x:synth@aws-0-us-west-1.pooler.supabase.com:6543/postgres`.replace(
        'postgres.x',
        `postgres.${STAGING}`
      )
  };

  it('allows staging migration targets for local/staging APP_ENV', () => {
    const config = parseAppConfig(base);
    expect(() =>
      assertMigrationTargetAllowed(
        config,
        `postgresql://postgres:synth@db.${STAGING}.supabase.co:5432/postgres`
      )
    ).not.toThrow();
  });

  it('rejects production migration targets', () => {
    const config = parseAppConfig(base);
    expect(() =>
      assertMigrationTargetAllowed(
        config,
        `postgresql://postgres:synth@db.${PRODUCTION}.supabase.co:5432/postgres`
      )
    ).toThrow(/production/i);
  });

  it('rejects production APP_ENV migrations entirely', () => {
    const config = parseAppConfig({
      ...base,
      APP_ENV: 'production',
      NODE_ENV: 'production',
      APP_BASE_URL: 'https://example.com',
      SUPABASE_URL: `https://${PRODUCTION}.supabase.co`,
      DATABASE_URL: `postgresql://postgres:synth@db.${PRODUCTION}.supabase.co:5432/postgres`
    });
    expect(() =>
      assertMigrationTargetAllowed(
        config,
        `postgresql://postgres:synth@db.${PRODUCTION}.supabase.co:5432/postgres`
      )
    ).toThrow(/prohibited|production/i);
  });
});

describe('storage path and MIME guards', () => {
  it('rejects path traversal and disallowed MIME/size', () => {
    expect(() => assertSafeObjectPath('../secret')).toThrow(SupabaseInfraError);
    expect(() =>
      assertAllowedUpload({
        bucket: 'public-assets',
        mimeType: 'application/pdf',
        byteSize: 10
      })
    ).toThrow(/MIME/i);
    expect(() =>
      assertAllowedUpload({
        bucket: 'public-assets',
        mimeType: 'image/png',
        byteSize: 9_000_000
      })
    ).toThrow(/size/i);
  });

  it('accepts valid synthetic public asset uploads metadata', () => {
    expect(() =>
      assertAllowedUpload({
        bucket: 'public-assets',
        mimeType: 'image/png',
        byteSize: 128
      })
    ).not.toThrow();
    expect(() => assertSafeObjectPath('phase2/synthetic/test.png')).not.toThrow();
  });
});

describe('browser-safe supabase config', () => {
  it('never includes secret key or database URL', () => {
    const config = parseAppConfig({
      APP_ENV: 'local',
      APP_BASE_URL: 'http://127.0.0.1:8787',
      NODE_ENV: 'development',
      EMAIL_DELIVERY_ENABLED: 'false',
      SUPABASE_URL: `https://${STAGING}.supabase.co`,
      SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_synthetic',
      SUPABASE_SECRET_KEY: 'sb_secret_synthetic',
      DATABASE_URL: `postgresql://postgres.${STAGING}:synth@aws-0-us-west-1.pooler.supabase.com:6543/postgres`
    });
    const pub = publicSupabaseBrowserConfig(config);
    expect(pub.url).toContain(STAGING);
    expect(pub.publishableKeyConfigured).toBe(true);
    expect(JSON.stringify(pub)).not.toMatch(/sb_secret_|DATABASE_URL|postgres:\/\//i);
  });
});

describe('database TLS certificate verification', () => {
  const localConfig = () =>
    parseAppConfig({
      APP_ENV: 'local',
      APP_BASE_URL: 'http://127.0.0.1:8787',
      NODE_ENV: 'development',
      EMAIL_DELIVERY_ENABLED: 'false',
      SUPABASE_URL: `https://${STAGING}.supabase.co`,
      DATABASE_URL: `postgresql://postgres.${STAGING}:synth@aws-0-us-west-1.pooler.supabase.com:6543/postgres`
    });

  it('pins the official Supabase Root 2021 CA fingerprint', () => {
    const cert = new X509Certificate(SUPABASE_ROOT_CA_2021_PEM);
    expect(cert.fingerprint256).toBe(SUPABASE_ROOT_CA_2021_FINGERPRINT_SHA256);
    expect(cert.subject).toContain('Supabase Root 2021 CA');
    const onDisk = fs.readFileSync(
      path.resolve(process.cwd(), 'certs/supabase-prod-ca-2021.crt'),
      'utf8'
    );
    expect(new X509Certificate(onDisk).fingerprint256).toBe(
      SUPABASE_ROOT_CA_2021_FINGERPRINT_SHA256
    );
  });

  it('defaults to verified TLS with embedded CA', () => {
    const ssl = resolveDatabaseSslOptions(localConfig(), {});
    expect(describeDatabaseSsl(ssl)).toEqual({
      mode: 'verified',
      rejectUnauthorized: true,
      caSource: 'embedded',
      caFingerprintSha256: SUPABASE_ROOT_CA_2021_FINGERPRINT_SHA256
    });
    expect(JSON.stringify(describeDatabaseSsl(ssl))).not.toMatch(/BEGIN CERTIFICATE/);
  });

  it('rejects disabling TLS verification for staging and production APP_ENV', () => {
    expect(() =>
      assertDatabaseSslPolicy('staging', { DATABASE_SSL_REJECT_UNAUTHORIZED: 'false' })
    ).toThrow(/forbidden/i);
    expect(() =>
      assertDatabaseSslPolicy('production', { DATABASE_SSL_REJECT_UNAUTHORIZED: 'false' })
    ).toThrow(/forbidden/i);
    expect(() =>
      resolveDatabaseSslOptions(
        { APP_ENV: 'staging' },
        { DATABASE_SSL_REJECT_UNAUTHORIZED: 'false' }
      )
    ).toThrow(SupabaseInfraError);
  });

  it('marks local insecure opt-out as uncertified without disabling globally', () => {
    const ssl = resolveDatabaseSslOptions(localConfig(), {
      DATABASE_SSL_REJECT_UNAUTHORIZED: 'false'
    });
    expect(ssl.mode).toBe('insecure_uncertified_local_only');
    expect(ssl.ssl.rejectUnauthorized).toBe(false);
    expect(ssl.caSource).toBe('none');
  });
});
