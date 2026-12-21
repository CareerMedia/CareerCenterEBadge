import type { FastifyInstance } from 'fastify';
import { publicConfigView, type AppConfig } from '../../../../shared/src/index.js';
import { checkDatabaseReadiness, checkStorageReadiness } from '../infra/supabase/readiness.js';

export type ReadinessCheckResult = {
  status: 'pass' | 'fail' | 'not_required' | 'deferred';
  detail: string;
};

export type ReadinessChecks = Record<string, ReadinessCheckResult>;

/**
 * Phase 3 readiness: when Supabase is configured, database + storage must pass.
 * Phase 5 staff credential APIs exist but the platform is not cut over (platformReady stays false).
 */
export async function evaluateReadiness(config: AppConfig): Promise<{
  ready: boolean;
  checks: ReadinessChecks;
  scope: 'phase3-auth';
  platformReady: false;
}> {
  const database = await checkDatabaseReadiness(config);
  const storage = await checkStorageReadiness(config);

  const checks: ReadinessChecks = {
    config: {
      status: 'pass',
      detail: 'Environment configuration validated.'
    },
    database: {
      status: database.status,
      detail: database.detail
    },
    storage: {
      status: storage.status,
      detail: storage.detail
    },
    auth: {
      status: config.supabaseConfigured ? 'pass' : 'not_required',
      detail: config.supabaseConfigured
        ? 'Staff authentication routes are registered (Supabase Auth + staff_profiles).'
        : 'Supabase Auth is not configured for this process.'
    },
    emailDelivery: {
      status: config.emailDeliveryAllowed
        ? 'deferred'
        : config.EMAIL_STAGING_LIVE_TEST
          ? 'deferred'
          : 'not_required',
      detail: config.emailDeliveryAllowed
        ? 'Production Brevo REST auth email delivery is enabled. Award emails remain Phase 13.'
        : config.EMAIL_STAGING_LIVE_TEST
          ? 'Staging live email test mode is armed for EMAIL_TEST_INBOX_ALLOWLIST only (Brevo REST).'
          : 'External auth email delivery is disabled for this environment (generateLink only; Brevo REST not sending).'
    },
    legacyGithubSync: {
      status: 'not_required',
      detail: 'Legacy GitHub data-branch sync is disabled in V2.'
    },
    credentialApis: {
      status: 'not_required',
      detail:
        'Phase 5 staff-only credential engine APIs (/api/v1/credentials, recipients, verification) are registered behind active-staff auth and CSRF. Public issuance, verification, and artifact routes are not available. Readiness does not depend on them.'
    }
  };

  const ready = Object.values(checks).every(
    (check) =>
      check.status === 'pass' || check.status === 'not_required' || check.status === 'deferred'
  );

  return {
    ready,
    checks,
    scope: 'phase3-auth',
    platformReady: false
  };
}

export async function registerHealthRoutes(app: FastifyInstance, config: AppConfig): Promise<void> {
  const startedAt = new Date().toISOString();

  // Liveness for Render: process is up. Does not claim credential-platform readiness.
  app.get('/healthz', async () => ({
    ok: true,
    live: true,
    phase: 3,
    scope: 'phase3-auth',
    startedAt
  }));

  app.get('/readyz', async (_request, reply) => {
    const evaluation = await evaluateReadiness(config);
    return reply.status(evaluation.ready ? 200 : 503).send({
      ok: evaluation.ready,
      ready: evaluation.ready,
      phase: 3,
      scope: evaluation.scope,
      platformReady: evaluation.platformReady,
      checks: evaluation.checks,
      public: publicConfigView(config)
    });
  });

  app.get('/api/v1/meta', async () => ({
    ok: true,
    service: 'csun-career-center-ebadges',
    phase: 3,
    public: publicConfigView(config)
  }));

  app.get('/api/v1/runtime', async () => ({
    ok: true,
    appEnv: config.APP_ENV,
    enableDevRoutes: config.enableDevRoutes,
    phase: 3,
    scope: config.foundationScope,
    platformReady: false
  }));
}
