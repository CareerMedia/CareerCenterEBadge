import type { FastifyInstance } from 'fastify';
import { publicConfigView, type AppConfig } from '../../../../shared/src/index.js';

export type ReadinessCheckResult = {
  status: 'pass' | 'fail' | 'not_required' | 'deferred';
  detail: string;
};

export type ReadinessChecks = Record<string, ReadinessCheckResult>;

/**
 * Phase 1.1 readiness: only foundation-required checks affect `ready`.
 * Future phases register dependency checks here (e.g. Supabase connectivity).
 */
export function evaluateReadiness(config: AppConfig): {
  ready: boolean;
  checks: ReadinessChecks;
  scope: 'phase1-foundation';
  platformReady: false;
} {
  const checks: ReadinessChecks = {
    config: {
      status: 'pass',
      detail: 'Environment configuration validated.'
    },
    supabase: config.supabaseConfigured
      ? {
          status: 'deferred',
          detail:
            'Supabase credentials are present and identity-validated, but connectivity is not required until Phase 2.'
        }
      : {
          status: 'not_required',
          detail: 'Supabase is not configured for this process.'
        },
    emailDelivery: {
      status: config.emailDeliveryAllowed ? 'deferred' : 'not_required',
      detail: config.emailDeliveryAllowed
        ? 'Recipient email delivery is allowed by config but not implemented in Phase 1.'
        : 'Recipient email delivery is disabled.'
    },
    legacyGithubSync: {
      status: 'not_required',
      detail: 'Legacy GitHub data-branch sync is disabled in V2.'
    },
    credentialApis: {
      status: 'not_required',
      detail: 'Credential platform APIs are not implemented in Phase 1.'
    }
  };

  const ready = Object.values(checks).every(
    (check) =>
      check.status === 'pass' || check.status === 'not_required' || check.status === 'deferred'
  );

  return {
    ready,
    checks,
    scope: 'phase1-foundation',
    platformReady: false
  };
}

export async function registerHealthRoutes(app: FastifyInstance, config: AppConfig): Promise<void> {
  const startedAt = new Date().toISOString();

  // Liveness for Render: process is up. Does not claim credential-platform readiness.
  app.get('/healthz', async () => ({
    ok: true,
    live: true,
    phase: 1,
    scope: 'phase1-foundation',
    startedAt
  }));

  app.get('/readyz', async (_request, reply) => {
    const evaluation = evaluateReadiness(config);
    return reply.status(evaluation.ready ? 200 : 503).send({
      ok: evaluation.ready,
      ready: evaluation.ready,
      phase: 1,
      scope: evaluation.scope,
      platformReady: evaluation.platformReady,
      checks: evaluation.checks,
      public: publicConfigView(config)
    });
  });

  app.get('/api/v1/meta', async () => ({
    ok: true,
    service: 'csun-career-center-ebadges',
    phase: 1,
    public: publicConfigView(config)
  }));

  app.get('/api/v1/runtime', async () => ({
    ok: true,
    appEnv: config.APP_ENV,
    enableDevRoutes: config.enableDevRoutes,
    phase: 1,
    scope: config.foundationScope,
    platformReady: false
  }));
}
