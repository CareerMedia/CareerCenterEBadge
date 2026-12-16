import { z } from 'zod';
import {
  AUTHORITATIVE_SUPABASE_PROJECTS,
  extractSupabaseProjectRefFromApiUrl,
  extractSupabaseProjectRefFromDatabaseUrl,
  formatConfigError,
  loadAuthoritativeSupabaseIdentity,
  normalizeProjectRef,
  resolveExpectedProjectRefForEnv,
  type SupabaseIdentityMap
} from './supabase-identity.js';

export const APP_ENVIRONMENTS = ['local', 'test', 'staging', 'production'] as const;
export type AppEnvironment = (typeof APP_ENVIRONMENTS)[number];

const booleanFromEnv = z
  .union([z.boolean(), z.string()])
  .optional()
  .transform((value) => {
    if (typeof value === 'boolean') return value;
    if (value == null || value === '') return false;
    const normalized = String(value).trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
    if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
    throw new Error(`Invalid boolean value: ${value}`);
  });

const optionalProjectRef = z
  .string()
  .optional()
  .transform((v) => {
    if (v == null || !String(v).trim()) return undefined;
    return normalizeProjectRef(v);
  });

const envSchema = z.object({
  APP_ENV: z.enum(APP_ENVIRONMENTS),
  APP_BASE_URL: z.url(),
  PORT: z.coerce.number().int().positive().max(65535).default(8787),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  TRUSTED_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),
  BODY_LIMIT_BYTES: z.coerce.number().int().positive().default(1_048_576),
  REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  SUPABASE_URL: z
    .union([z.url(), z.literal('')])
    .optional()
    .transform((v) => v || undefined),
  SUPABASE_PUBLISHABLE_KEY: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() ? v.trim() : undefined)),
  SUPABASE_SECRET_KEY: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() ? v.trim() : undefined)),
  DATABASE_URL: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() ? v.trim() : undefined)),
  /**
   * Optional direct (non-pooler) URL used only by guarded migration tooling.
   * Must target the same authoritative project identity as DATABASE_URL / APP_ENV.
   */
  DATABASE_URL_MIGRATE: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() ? v.trim() : undefined)),
  /**
   * Optional confirmation of the version-controlled identity map.
   * When set, values MUST match AUTHORITATIVE_SUPABASE_PROJECTS.
   * Runtime env cannot silently remapped staging/production identities.
   */
  SUPABASE_PROJECT_REF_STAGING: optionalProjectRef,
  SUPABASE_PROJECT_REF_PRODUCTION: optionalProjectRef,
  EMAIL_DELIVERY_ENABLED: booleanFromEnv,
  /**
   * Staging-only: authorize live Brevo REST sends to EMAIL_TEST_INBOX_ALLOWLIST.
   * Never enables unrestricted staging delivery.
   */
  EMAIL_STAGING_LIVE_TEST: booleanFromEnv,
  /** Comma-separated recipient allowlist for authorized staging live email tests. */
  EMAIL_TEST_INBOX_ALLOWLIST: z
    .string()
    .optional()
    .transform((v) => {
      if (!v || !String(v).trim()) return [] as string[];
      return String(v)
        .split(',')
        .map((entry) => entry.trim().toLowerCase())
        .filter(Boolean);
    }),
  BREVO_API_KEY: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() ? v.trim() : undefined)),
  BREVO_SENDER_EMAIL: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() ? v.trim().toLowerCase() : undefined)),
  BREVO_SENDER_NAME: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() ? v.trim() : 'CSUN Career Center')),
  /**
   * Enables /dev/* diagnostic UI routes. Rejected in production.
   * Defaults: true for local/test, false for staging/production.
   */
  ENABLE_DEV_ROUTES: booleanFromEnv.optional(),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info')
});

export type AppConfig = z.infer<typeof envSchema> & {
  supabaseProjectRef: string | null;
  supabaseConfigured: boolean;
  supabaseIdentity: SupabaseIdentityMap;
  expectedSupabaseProjectRef: string | null;
  /**
   * Legacy alias: production + EMAIL_DELIVERY_ENABLED.
   * Prefer resolveEmailDelivery() for recipient-aware gates (staging allowlist).
   */
  emailDeliveryAllowed: boolean;
  emailTestInboxAllowlist: string[];
  enableDevRoutes: boolean;
  isProduction: boolean;
  isStaging: boolean;
  /** Phase 3: authentication + staff accounts (not full credential platform). */
  foundationScope: 'phase3-auth';
};

export type EnvSource = Record<string, string | undefined>;

export function parseAppConfig(source: EnvSource = process.env): AppConfig {
  const parsed = envSchema.safeParse({
    APP_ENV: source.APP_ENV,
    APP_BASE_URL: source.APP_BASE_URL,
    PORT: source.PORT,
    NODE_ENV: source.NODE_ENV,
    TRUSTED_PROXY_HOPS: source.TRUSTED_PROXY_HOPS,
    BODY_LIMIT_BYTES: source.BODY_LIMIT_BYTES,
    REQUEST_TIMEOUT_MS: source.REQUEST_TIMEOUT_MS,
    SUPABASE_URL: source.SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEY: source.SUPABASE_PUBLISHABLE_KEY,
    SUPABASE_SECRET_KEY: source.SUPABASE_SECRET_KEY,
    DATABASE_URL: source.DATABASE_URL,
    DATABASE_URL_MIGRATE: source.DATABASE_URL_MIGRATE,
    SUPABASE_PROJECT_REF_STAGING: source.SUPABASE_PROJECT_REF_STAGING,
    SUPABASE_PROJECT_REF_PRODUCTION: source.SUPABASE_PROJECT_REF_PRODUCTION,
    EMAIL_DELIVERY_ENABLED: source.EMAIL_DELIVERY_ENABLED,
    EMAIL_STAGING_LIVE_TEST: source.EMAIL_STAGING_LIVE_TEST,
    EMAIL_TEST_INBOX_ALLOWLIST: source.EMAIL_TEST_INBOX_ALLOWLIST,
    BREVO_API_KEY: source.BREVO_API_KEY,
    BREVO_SENDER_EMAIL: source.BREVO_SENDER_EMAIL,
    BREVO_SENDER_NAME: source.BREVO_SENDER_NAME,
    ENABLE_DEV_ROUTES: source.ENABLE_DEV_ROUTES,
    HOST: source.HOST,
    LOG_LEVEL: source.LOG_LEVEL
  });

  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'config'}: ${formatConfigError(issue.message)}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  const data = parsed.data;
  const issues: Array<{ path: string[]; message: string }> = [];
  const push = (path: string[], message: string) => issues.push({ path, message });

  if (data.EMAIL_DELIVERY_ENABLED && data.APP_ENV !== 'production') {
    push(
      ['EMAIL_DELIVERY_ENABLED'],
      'EMAIL_DELIVERY_ENABLED=true is only allowed when APP_ENV=production. Staging/local/test cannot enable unrestricted recipient email delivery.'
    );
  }

  if (data.EMAIL_STAGING_LIVE_TEST && data.APP_ENV !== 'staging') {
    push(
      ['EMAIL_STAGING_LIVE_TEST'],
      'EMAIL_STAGING_LIVE_TEST=true is only allowed when APP_ENV=staging.'
    );
  }

  if (data.EMAIL_STAGING_LIVE_TEST && data.EMAIL_TEST_INBOX_ALLOWLIST.length === 0) {
    push(
      ['EMAIL_TEST_INBOX_ALLOWLIST'],
      'EMAIL_STAGING_LIVE_TEST=true requires a non-empty EMAIL_TEST_INBOX_ALLOWLIST.'
    );
  }

  if (data.BREVO_SENDER_EMAIL && !data.BREVO_SENDER_EMAIL.includes('@')) {
    push(['BREVO_SENDER_EMAIL'], 'BREVO_SENDER_EMAIL must be a valid email address.');
  }

  if (data.APP_ENV === 'production' && data.NODE_ENV !== 'production') {
    push(['NODE_ENV'], 'APP_ENV=production requires NODE_ENV=production.');
  }

  // Authoritative map is version-controlled. Env vars may only confirm it.
  const identity = loadAuthoritativeSupabaseIdentity();

  if (data.SUPABASE_PROJECT_REF_STAGING && data.SUPABASE_PROJECT_REF_STAGING !== identity.staging) {
    push(
      ['SUPABASE_PROJECT_REF_STAGING'],
      'SUPABASE_PROJECT_REF_STAGING does not match the authoritative version-controlled staging project identity. Runtime env cannot override the mapping.'
    );
  }

  if (
    data.SUPABASE_PROJECT_REF_PRODUCTION &&
    data.SUPABASE_PROJECT_REF_PRODUCTION !== identity.production
  ) {
    push(
      ['SUPABASE_PROJECT_REF_PRODUCTION'],
      'SUPABASE_PROJECT_REF_PRODUCTION does not match the authoritative version-controlled production project identity. Runtime env cannot override the mapping.'
    );
  }

  if (
    data.SUPABASE_PROJECT_REF_STAGING &&
    data.SUPABASE_PROJECT_REF_PRODUCTION &&
    data.SUPABASE_PROJECT_REF_STAGING === data.SUPABASE_PROJECT_REF_PRODUCTION
  ) {
    push(
      ['SUPABASE_PROJECT_REF_STAGING'],
      'SUPABASE_PROJECT_REF_STAGING and SUPABASE_PROJECT_REF_PRODUCTION must be distinct opaque project identities.'
    );
  }

  const hasAnySupabase =
    Boolean(data.SUPABASE_URL) ||
    Boolean(data.SUPABASE_PUBLISHABLE_KEY) ||
    Boolean(data.SUPABASE_SECRET_KEY) ||
    Boolean(data.DATABASE_URL) ||
    Boolean(data.DATABASE_URL_MIGRATE);

  let urlRef: string | null = null;
  let dbMeta: ReturnType<typeof extractSupabaseProjectRefFromDatabaseUrl> | null = null;
  const expectedRef = resolveExpectedProjectRefForEnv(data.APP_ENV, identity);

  if (hasAnySupabase) {
    if (!data.SUPABASE_URL) {
      push(['SUPABASE_URL'], 'SUPABASE_URL is required when any Supabase variable is set.');
    } else {
      urlRef = extractSupabaseProjectRefFromApiUrl(data.SUPABASE_URL);
      if (!urlRef) {
        push(
          ['SUPABASE_URL'],
          'SUPABASE_URL must be a verifiable https://<project-ref>.supabase.co URL.'
        );
      }
    }

    if (urlRef && urlRef !== expectedRef) {
      push(
        ['SUPABASE_URL'],
        `SUPABASE_URL project identity does not match the authoritative identity for APP_ENV=${data.APP_ENV}.`
      );
    }

    // Explicit cross-environment rejection (staging ↔ production).
    if (urlRef === identity.production && data.APP_ENV !== 'production') {
      push(
        ['SUPABASE_URL'],
        `SUPABASE_URL resolves to the production project identity while APP_ENV=${data.APP_ENV}. Local/staging/test cannot target production.`
      );
    }
    if (urlRef === identity.staging && data.APP_ENV === 'production') {
      push(
        ['SUPABASE_URL'],
        'SUPABASE_URL resolves to the staging project identity while APP_ENV=production.'
      );
    }

    // Reject third-party / unknown project refs (not in the authoritative map).
    if (urlRef && urlRef !== identity.staging && urlRef !== identity.production) {
      push(
        ['SUPABASE_URL'],
        'SUPABASE_URL project identity is not part of the authoritative environment mapping.'
      );
    }

    if (data.DATABASE_URL) {
      dbMeta = extractSupabaseProjectRefFromDatabaseUrl(data.DATABASE_URL);
      if (!dbMeta.verifiable || !dbMeta.ref) {
        push(
          ['DATABASE_URL'],
          'DATABASE_URL project identity is unverifiable. Use a Supabase direct (db.<ref>.supabase.co) or pooler (postgres.<ref>@*.pooler.supabase.com) connection string.'
        );
      } else {
        if (urlRef && dbMeta.ref !== urlRef) {
          push(
            ['DATABASE_URL'],
            'DATABASE_URL project identity does not match SUPABASE_URL project identity.'
          );
        }
        if (dbMeta.ref !== expectedRef) {
          push(
            ['DATABASE_URL'],
            `DATABASE_URL project identity does not match the authoritative identity for APP_ENV=${data.APP_ENV}.`
          );
        }
        if (dbMeta.ref === identity.production && data.APP_ENV !== 'production') {
          push(
            ['DATABASE_URL'],
            `DATABASE_URL resolves to the production project identity while APP_ENV=${data.APP_ENV}. Local/staging/test cannot target production.`
          );
        }
        if (dbMeta.ref === identity.staging && data.APP_ENV === 'production') {
          push(
            ['DATABASE_URL'],
            'DATABASE_URL resolves to the staging project identity while APP_ENV=production.'
          );
        }
        if (dbMeta.ref !== identity.staging && dbMeta.ref !== identity.production) {
          push(
            ['DATABASE_URL'],
            'DATABASE_URL project identity is not part of the authoritative environment mapping.'
          );
        }
      }
    }

    if (data.DATABASE_URL_MIGRATE) {
      const migrateMeta = extractSupabaseProjectRefFromDatabaseUrl(data.DATABASE_URL_MIGRATE);
      if (!migrateMeta.verifiable || !migrateMeta.ref) {
        push(
          ['DATABASE_URL_MIGRATE'],
          'DATABASE_URL_MIGRATE project identity is unverifiable. Use a Supabase direct or pooler connection string.'
        );
      } else {
        if (urlRef && migrateMeta.ref !== urlRef) {
          push(
            ['DATABASE_URL_MIGRATE'],
            'DATABASE_URL_MIGRATE project identity does not match SUPABASE_URL project identity.'
          );
        }
        if (migrateMeta.ref !== expectedRef) {
          push(
            ['DATABASE_URL_MIGRATE'],
            `DATABASE_URL_MIGRATE project identity does not match the authoritative identity for APP_ENV=${data.APP_ENV}.`
          );
        }
        if (migrateMeta.ref === identity.production && data.APP_ENV !== 'production') {
          push(
            ['DATABASE_URL_MIGRATE'],
            `DATABASE_URL_MIGRATE resolves to the production project identity while APP_ENV=${data.APP_ENV}.`
          );
        }
      }
    }
  }

  let enableDevRoutes: boolean;
  if (data.ENABLE_DEV_ROUTES === true) {
    if (data.APP_ENV === 'production') {
      push(['ENABLE_DEV_ROUTES'], 'ENABLE_DEV_ROUTES cannot be enabled when APP_ENV=production.');
      enableDevRoutes = false;
    } else {
      enableDevRoutes = true;
    }
  } else if (data.ENABLE_DEV_ROUTES === false) {
    enableDevRoutes = false;
  } else {
    enableDevRoutes = data.APP_ENV === 'local' || data.APP_ENV === 'test';
  }

  if (process.env.V2_ALLOW_LEGACY_GITHUB_SYNC !== 'true') {
    // V1 sync is identified by GITHUB_REPO (owner/name). Do not treat generic CI
    // GITHUB_TOKEN alone as legacy sync configuration.
    const githubRepo = String(process.env.GITHUB_REPO || '').trim();
    const githubDataBranch = String(process.env.GITHUB_DATA_BRANCH || '').trim();
    if (data.APP_ENV !== 'local' && data.APP_ENV !== 'test' && (githubRepo || githubDataBranch)) {
      push(
        ['APP_ENV'],
        'GITHUB_REPO/GITHUB_DATA_BRANCH are set. V2 refuses to start with legacy GitHub sync credentials in staging/production. Remove them from the V2 service env (keep V1 production service separate).'
      );
    }
  }

  // Database TLS: staging/production must never disable certificate verification.
  // Local/test may set DATABASE_SSL_REJECT_UNAUTHORIZED=false only as an
  // uncertified escape hatch; hosted integration tests keep verification on.
  const sslReject = String(source.DATABASE_SSL_REJECT_UNAUTHORIZED ?? '')
    .trim()
    .toLowerCase();
  const sslVerificationDisabled =
    sslReject === 'false' || sslReject === '0' || sslReject === 'no' || sslReject === 'off';
  if (sslVerificationDisabled && (data.APP_ENV === 'staging' || data.APP_ENV === 'production')) {
    push(
      ['DATABASE_SSL_REJECT_UNAUTHORIZED'],
      `DATABASE_SSL_REJECT_UNAUTHORIZED=false is forbidden for APP_ENV=${data.APP_ENV}. Use the pinned Supabase Root 2021 CA with certificate verification enabled.`
    );
  }

  if (issues.length > 0) {
    const details = issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  const supabaseConfigured = Boolean(data.SUPABASE_URL);
  const emailDeliveryAllowed =
    data.APP_ENV === 'production' && data.EMAIL_DELIVERY_ENABLED === true;

  return {
    ...data,
    // Persist authoritative refs into the parsed config surface for callers that
    // inspect SUPABASE_PROJECT_REF_* (always the version-controlled values).
    SUPABASE_PROJECT_REF_STAGING: identity.staging,
    SUPABASE_PROJECT_REF_PRODUCTION: identity.production,
    ENABLE_DEV_ROUTES: enableDevRoutes,
    BREVO_SENDER_NAME: data.BREVO_SENDER_NAME || 'CSUN Career Center',
    supabaseProjectRef: urlRef,
    supabaseConfigured,
    supabaseIdentity: identity,
    expectedSupabaseProjectRef: hasAnySupabase ? expectedRef : null,
    emailDeliveryAllowed,
    emailTestInboxAllowlist: data.EMAIL_TEST_INBOX_ALLOWLIST,
    enableDevRoutes,
    isProduction: data.APP_ENV === 'production',
    isStaging: data.APP_ENV === 'staging',
    foundationScope: 'phase3-auth'
  };
}

export function redactSecrets(value: unknown): unknown {
  const secretKeyPattern =
    /(password|secret|token|api[_-]?key|authorization|database_url|private[_-]?key|cookie|action[_-]?link|hashed[_-]?token)/i;

  if (Array.isArray(value)) {
    return value.map((entry) => redactSecrets(entry));
  }

  if (value && typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (secretKeyPattern.test(key)) {
        output[key] = '[REDACTED]';
      } else {
        output[key] = redactSecrets(entry);
      }
    }
    return output;
  }

  if (typeof value === 'string') {
    if (/^(eyJ|sb_publishable_|sb_secret_|postgres(ql)?:\/\/)/i.test(value)) {
      return '[REDACTED]';
    }
    if (/postgres(ql)?:\/\/[^\s]+/i.test(value)) {
      return value.replace(/postgres(ql)?:\/\/[^\s]+/gi, '[REDACTED_DATABASE_URL]');
    }
    if (/(token_hash|access_token|refresh_token|[?&]code=)/i.test(value)) {
      return value
        .replace(
          /([?&](?:token_hash|tokenHash|token|code|access_token|refresh_token)=)[^&\s"'\\]*/gi,
          '$1[REDACTED]'
        )
        .replace(
          /\b(token_hash|tokenHash|access_token|refresh_token|code)\s*[:=]\s*[^\s,;]+/gi,
          '$1=[REDACTED]'
        )
        .replace(/https?:\/\/[^\s"'\\]*\/auth\/v1\/[^\s"'\\]*/gi, '[REDACTED_AUTH_URL]');
    }
  }

  return value;
}

/** Intentionally public metadata — no project refs, secrets, or connection details. */
export function publicConfigView(config: AppConfig) {
  return {
    appEnv: config.APP_ENV,
    appBaseUrl: config.APP_BASE_URL,
    nodeEnv: config.NODE_ENV,
    supabaseConfigured: config.supabaseConfigured,
    emailDeliveryEnabled: false,
    emailDeliveryAllowed: config.emailDeliveryAllowed,
    emailStagingLiveTest: false,
    enableDevRoutes: config.enableDevRoutes,
    phase: 3 as const,
    scope: config.foundationScope,
    platformReady: false as const
  };
}

export { AUTHORITATIVE_SUPABASE_PROJECTS };
