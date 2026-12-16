import { afterEach, describe, expect, it } from 'vitest';
import {
  AUTHORITATIVE_SUPABASE_API_URLS,
  AUTHORITATIVE_SUPABASE_PROJECTS,
  assertAuthoritativeIdentityDistinct,
  extractSupabaseProjectRefFromApiUrl,
  extractSupabaseProjectRefFromDatabaseUrl,
  parseAppConfig,
  redactSecrets,
  resolveExpectedProjectRefForEnv
} from './index.js';

const STAGING_REF = AUTHORITATIVE_SUPABASE_PROJECTS.staging;
const PRODUCTION_REF = AUTHORITATIVE_SUPABASE_PROJECTS.production;
const SYNTHETIC_REF = 'aaaaaaaaaaaaaaaaaaaa';
const SYNTHETIC_OTHER_REF = 'bbbbbbbbbbbbbbbbbbbb';

const base = {
  APP_ENV: 'local',
  APP_BASE_URL: 'http://127.0.0.1:8787',
  NODE_ENV: 'development',
  EMAIL_DELIVERY_ENABLED: 'false'
};

describe('authoritative Supabase identity map', () => {
  it('keeps staging and production project references distinct', () => {
    expect(STAGING_REF).toBe('jyvklvmenumhirelgszb');
    expect(PRODUCTION_REF).toBe('zgyvplvtiqzaqvqckecu');
    expect(STAGING_REF).not.toBe(PRODUCTION_REF);
    expect(() => assertAuthoritativeIdentityDistinct()).not.toThrow();
  });

  it('exposes matching authoritative API URLs', () => {
    expect(AUTHORITATIVE_SUPABASE_API_URLS.staging).toBe(`https://${STAGING_REF}.supabase.co`);
    expect(AUTHORITATIVE_SUPABASE_API_URLS.production).toBe(
      `https://${PRODUCTION_REF}.supabase.co`
    );
  });

  it('resolves expected refs from the authoritative map by APP_ENV', () => {
    expect(resolveExpectedProjectRefForEnv('staging')).toBe(STAGING_REF);
    expect(resolveExpectedProjectRefForEnv('production')).toBe(PRODUCTION_REF);
    expect(resolveExpectedProjectRefForEnv('local')).toBe(STAGING_REF);
    expect(resolveExpectedProjectRefForEnv('test')).toBe(STAGING_REF);
  });
});

describe('parseAppConfig foundation', () => {
  const originalGithubToken = process.env.GITHUB_TOKEN;
  const originalGithubRepo = process.env.GITHUB_REPO;

  afterEach(() => {
    if (originalGithubToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = originalGithubToken;
    if (originalGithubRepo === undefined) delete process.env.GITHUB_REPO;
    else process.env.GITHUB_REPO = originalGithubRepo;
    delete process.env.V2_ALLOW_LEGACY_GITHUB_SYNC;
  });

  it('accepts a valid local foundation config without Supabase', () => {
    const config = parseAppConfig(base);
    expect(config.APP_ENV).toBe('local');
    expect(config.supabaseConfigured).toBe(false);
    expect(config.enableDevRoutes).toBe(true);
    expect(config.foundationScope).toBe('phase3-auth');
    expect(config.supabaseIdentity.staging).toBe(STAGING_REF);
    expect(config.supabaseIdentity.production).toBe(PRODUCTION_REF);
    expect(config.expectedSupabaseProjectRef).toBeNull();
  });

  it('rejects EMAIL_DELIVERY_ENABLED outside production', () => {
    expect(() =>
      parseAppConfig({
        ...base,
        APP_ENV: 'staging',
        EMAIL_DELIVERY_ENABLED: 'true'
      })
    ).toThrow(/EMAIL_DELIVERY_ENABLED/);
  });

  it('rejects EMAIL_STAGING_LIVE_TEST outside staging or without allowlist', () => {
    expect(() =>
      parseAppConfig({
        ...base,
        EMAIL_STAGING_LIVE_TEST: 'true',
        EMAIL_TEST_INBOX_ALLOWLIST: 'ops@example.com'
      })
    ).toThrow(/EMAIL_STAGING_LIVE_TEST/);

    expect(() =>
      parseAppConfig({
        ...base,
        APP_ENV: 'staging',
        APP_BASE_URL: 'https://staging.example.com',
        NODE_ENV: 'production',
        EMAIL_STAGING_LIVE_TEST: 'true'
      })
    ).toThrow(/EMAIL_TEST_INBOX_ALLOWLIST/);
  });

  it('rejects ENABLE_DEV_ROUTES in production', () => {
    expect(() =>
      parseAppConfig({
        ...base,
        APP_ENV: 'production',
        NODE_ENV: 'production',
        APP_BASE_URL: 'https://example.com',
        ENABLE_DEV_ROUTES: 'true'
      })
    ).toThrow(/ENABLE_DEV_ROUTES/);
  });

  it('defaults enableDevRoutes false for staging', () => {
    const config = parseAppConfig({
      ...base,
      APP_ENV: 'staging',
      APP_BASE_URL: 'https://staging.example.com',
      NODE_ENV: 'production'
    });
    expect(config.enableDevRoutes).toBe(false);
  });

  it('rejects staging/production V2 process with legacy GitHub sync credentials', () => {
    process.env.GITHUB_REPO = 'owner/repo';
    expect(() =>
      parseAppConfig({
        ...base,
        APP_ENV: 'staging',
        APP_BASE_URL: 'https://staging.example.com'
      })
    ).toThrow(/GITHUB_REPO\/GITHUB_DATA_BRANCH/);
  });

  it('does not treat CI GITHUB_TOKEN alone as legacy sync configuration', () => {
    process.env.GITHUB_TOKEN = 'ghs_synthetic_ci_token';
    delete process.env.GITHUB_REPO;
    delete process.env.GITHUB_DATA_BRANCH;
    const config = parseAppConfig({
      ...base,
      APP_ENV: 'staging',
      APP_BASE_URL: 'https://staging.example.com',
      NODE_ENV: 'production'
    });
    expect(config.APP_ENV).toBe('staging');
  });

  it('rejects DATABASE_SSL_REJECT_UNAUTHORIZED=false for staging and production', () => {
    expect(() =>
      parseAppConfig({
        ...base,
        APP_ENV: 'staging',
        APP_BASE_URL: 'https://staging.example.com',
        NODE_ENV: 'production',
        DATABASE_SSL_REJECT_UNAUTHORIZED: 'false'
      })
    ).toThrow(/DATABASE_SSL_REJECT_UNAUTHORIZED/);

    expect(() =>
      parseAppConfig({
        ...base,
        APP_ENV: 'production',
        APP_BASE_URL: 'https://example.com',
        NODE_ENV: 'production',
        DATABASE_SSL_REJECT_UNAUTHORIZED: 'false'
      })
    ).toThrow(/DATABASE_SSL_REJECT_UNAUTHORIZED/);
  });

  it('allows local config to parse with uncertified TLS opt-out flag present', () => {
    const config = parseAppConfig({
      ...base,
      DATABASE_SSL_REJECT_UNAUTHORIZED: 'false'
    });
    expect(config.APP_ENV).toBe('local');
  });
});

describe('Supabase environment identity isolation', () => {
  it('accepts valid staging configuration with direct DB URL using authoritative ref', () => {
    const config = parseAppConfig({
      ...base,
      APP_ENV: 'staging',
      APP_BASE_URL: 'https://staging.example.com',
      NODE_ENV: 'production',
      SUPABASE_URL: AUTHORITATIVE_SUPABASE_API_URLS.staging,
      DATABASE_URL: `postgresql://postgres:synth-password@db.${STAGING_REF}.supabase.co:5432/postgres`
    });
    expect(config.supabaseConfigured).toBe(true);
    expect(config.expectedSupabaseProjectRef).toBe(STAGING_REF);
    expect(config.supabaseProjectRef).toBe(STAGING_REF);
  });

  it('accepts valid production configuration with pooler DB URL using authoritative ref', () => {
    const config = parseAppConfig({
      ...base,
      APP_ENV: 'production',
      APP_BASE_URL: 'https://example.com',
      NODE_ENV: 'production',
      SUPABASE_URL: AUTHORITATIVE_SUPABASE_API_URLS.production,
      DATABASE_URL: `postgresql://postgres.${PRODUCTION_REF}:synth-password@aws-0-us-west-1.pooler.supabase.com:6543/postgres`
    });
    expect(config.supabaseConfigured).toBe(true);
    expect(config.expectedSupabaseProjectRef).toBe(PRODUCTION_REF);
  });

  it('accepts matching optional confirmation env vars without treating them as the source of truth', () => {
    const config = parseAppConfig({
      ...base,
      APP_ENV: 'staging',
      APP_BASE_URL: 'https://staging.example.com',
      NODE_ENV: 'production',
      SUPABASE_PROJECT_REF_STAGING: STAGING_REF,
      SUPABASE_PROJECT_REF_PRODUCTION: PRODUCTION_REF,
      SUPABASE_URL: AUTHORITATIVE_SUPABASE_API_URLS.staging
    });
    expect(config.supabaseIdentity.staging).toBe(STAGING_REF);
    expect(config.SUPABASE_PROJECT_REF_STAGING).toBe(STAGING_REF);
  });

  it('rejects runtime env that tries to override the authoritative staging identity', () => {
    expect(() =>
      parseAppConfig({
        ...base,
        APP_ENV: 'staging',
        APP_BASE_URL: 'https://staging.example.com',
        NODE_ENV: 'production',
        SUPABASE_PROJECT_REF_STAGING: SYNTHETIC_REF,
        SUPABASE_URL: AUTHORITATIVE_SUPABASE_API_URLS.staging
      })
    ).toThrow(/cannot override the mapping/i);
  });

  it('rejects runtime env that tries to override the authoritative production identity', () => {
    expect(() =>
      parseAppConfig({
        ...base,
        APP_ENV: 'production',
        APP_BASE_URL: 'https://example.com',
        NODE_ENV: 'production',
        SUPABASE_PROJECT_REF_PRODUCTION: SYNTHETIC_OTHER_REF,
        SUPABASE_URL: AUTHORITATIVE_SUPABASE_API_URLS.production
      })
    ).toThrow(/cannot override the mapping/i);
  });

  it('rejects identical confirmation mappings that contradict distinct authoritative refs', () => {
    expect(() =>
      parseAppConfig({
        ...base,
        APP_ENV: 'staging',
        APP_BASE_URL: 'https://staging.example.com',
        NODE_ENV: 'production',
        SUPABASE_PROJECT_REF_STAGING: STAGING_REF,
        SUPABASE_PROJECT_REF_PRODUCTION: STAGING_REF,
        SUPABASE_URL: AUTHORITATIVE_SUPABASE_API_URLS.staging
      })
    ).toThrow(/must be distinct|cannot override/i);
  });

  it('rejects staging configured with production project identity in the URL', () => {
    expect(() =>
      parseAppConfig({
        ...base,
        APP_ENV: 'staging',
        APP_BASE_URL: 'https://staging.example.com',
        NODE_ENV: 'production',
        SUPABASE_URL: AUTHORITATIVE_SUPABASE_API_URLS.production
      })
    ).toThrow(/production project identity/i);
  });

  it('rejects production configured with staging project identity in the URL', () => {
    expect(() =>
      parseAppConfig({
        ...base,
        APP_ENV: 'production',
        APP_BASE_URL: 'https://example.com',
        NODE_ENV: 'production',
        SUPABASE_URL: AUTHORITATIVE_SUPABASE_API_URLS.staging
      })
    ).toThrow(/staging project identity/i);
  });

  it('rejects local development accidentally targeting production', () => {
    expect(() =>
      parseAppConfig({
        ...base,
        APP_ENV: 'local',
        SUPABASE_URL: AUTHORITATIVE_SUPABASE_API_URLS.production
      })
    ).toThrow(/production project identity/i);
  });

  it('rejects test configuration targeting production', () => {
    expect(() =>
      parseAppConfig({
        ...base,
        APP_ENV: 'test',
        NODE_ENV: 'test',
        SUPABASE_URL: AUTHORITATIVE_SUPABASE_API_URLS.production
      })
    ).toThrow(/production project identity/i);
  });

  it('rejects internally consistent connections targeting the wrong environment', () => {
    expect(() =>
      parseAppConfig({
        ...base,
        APP_ENV: 'staging',
        APP_BASE_URL: 'https://staging.example.com',
        NODE_ENV: 'production',
        SUPABASE_URL: AUTHORITATIVE_SUPABASE_API_URLS.production,
        DATABASE_URL: `postgresql://postgres:synth@db.${PRODUCTION_REF}.supabase.co:5432/postgres`
      })
    ).toThrow(/production project identity/i);
  });

  it('rejects synthetic third-party project refs not in the authoritative map', () => {
    expect(() =>
      parseAppConfig({
        ...base,
        APP_ENV: 'staging',
        APP_BASE_URL: 'https://staging.example.com',
        NODE_ENV: 'production',
        SUPABASE_URL: `https://${SYNTHETIC_REF}.supabase.co`
      })
    ).toThrow(
      /not part of the authoritative environment mapping|does not match the authoritative identity/i
    );
  });

  it('rejects malformed Supabase URLs', () => {
    expect(() =>
      parseAppConfig({
        ...base,
        SUPABASE_URL: 'https://example.com/not-supabase'
      })
    ).toThrow(/verifiable/i);
  });

  it('rejects malformed / unverifiable database connection strings', () => {
    expect(() =>
      parseAppConfig({
        ...base,
        APP_ENV: 'staging',
        APP_BASE_URL: 'https://staging.example.com',
        NODE_ENV: 'production',
        SUPABASE_URL: AUTHORITATIVE_SUPABASE_API_URLS.staging,
        DATABASE_URL: 'postgresql://postgres:synth@localhost:5432/postgres'
      })
    ).toThrow(/unverifiable/i);
  });

  it('rejects mismatched URL and database project identities', () => {
    expect(() =>
      parseAppConfig({
        ...base,
        APP_ENV: 'staging',
        APP_BASE_URL: 'https://staging.example.com',
        NODE_ENV: 'production',
        SUPABASE_URL: AUTHORITATIVE_SUPABASE_API_URLS.staging,
        DATABASE_URL: `postgresql://postgres:synth@db.${PRODUCTION_REF}.supabase.co:5432/postgres`
      })
    ).toThrow(/does not match/i);
  });

  it('accepts direct connection formats (synthetic extractor coverage)', () => {
    const meta = extractSupabaseProjectRefFromDatabaseUrl(
      `postgresql://postgres:synth@db.${SYNTHETIC_REF}.supabase.co:5432/postgres`
    );
    expect(meta).toEqual({ ref: SYNTHETIC_REF, verifiable: true, format: 'direct' });
  });

  it('accepts pooler connection formats (synthetic extractor coverage)', () => {
    const meta = extractSupabaseProjectRefFromDatabaseUrl(
      `postgresql://postgres.${SYNTHETIC_REF}:synth@aws-0-us-east-1.pooler.supabase.com:6543/postgres`
    );
    expect(meta).toEqual({ ref: SYNTHETIC_REF, verifiable: true, format: 'pooler' });
  });

  it('parses authoritative API URLs without treating refs as credentials', () => {
    expect(extractSupabaseProjectRefFromApiUrl(AUTHORITATIVE_SUPABASE_API_URLS.staging)).toBe(
      STAGING_REF
    );
    expect(extractSupabaseProjectRefFromApiUrl(AUTHORITATIVE_SUPABASE_API_URLS.production)).toBe(
      PRODUCTION_REF
    );
  });

  it('rejects missing SUPABASE_URL when other Supabase variables are set', () => {
    expect(() =>
      parseAppConfig({
        ...base,
        APP_ENV: 'staging',
        APP_BASE_URL: 'https://staging.example.com',
        NODE_ENV: 'production',
        SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_synthetic'
      })
    ).toThrow(/SUPABASE_URL is required/i);
  });

  it('redacts database URLs in configuration failure messages', () => {
    try {
      parseAppConfig({
        ...base,
        SUPABASE_URL: AUTHORITATIVE_SUPABASE_API_URLS.staging,
        DATABASE_URL: 'postgresql://postgres:super-secret-pass@localhost:5432/postgres'
      });
      expect.unreachable('expected throw');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      expect(message).not.toContain('super-secret-pass');
      expect(message).not.toMatch(/postgresql:\/\/postgres:super-secret-pass@/i);
      expect(message).toMatch(/REDACTED_DATABASE_URL|unverifiable/i);
    }
  });

  it('does not treat naming substrings as a security boundary', () => {
    // Opaque synthetic refs may contain any letters; extractors ignore "prod" substrings.
    const stagingLooking = 'prodlikeopaqueid0001';
    const productionLooking = 'stagelikeopaqueid0002';
    expect(extractSupabaseProjectRefFromApiUrl(`https://${stagingLooking}.supabase.co`)).toBe(
      stagingLooking
    );
    expect(
      extractSupabaseProjectRefFromDatabaseUrl(
        `postgresql://postgres.${productionLooking}:x@aws-0-us-west-1.pooler.supabase.com:6543/postgres`
      ).ref
    ).toBe(productionLooking);
  });
});

describe('redactSecrets', () => {
  it('redacts secret-like keys and credential-shaped strings', () => {
    const redacted = redactSecrets({
      password: 'secret',
      nested: { SUPABASE_SECRET_KEY: 'abc', ok: true },
      tokenValue: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc',
      database_url: 'postgresql://postgres:x@db.x.supabase.co:5432/postgres',
      safe: 'hello'
    }) as Record<string, unknown>;

    expect(redacted.password).toBe('[REDACTED]');
    expect((redacted.nested as Record<string, unknown>).SUPABASE_SECRET_KEY).toBe('[REDACTED]');
    expect(redacted.tokenValue).toBe('[REDACTED]');
    expect(redacted.database_url).toBe('[REDACTED]');
    expect(redacted.safe).toBe('hello');
  });
});
