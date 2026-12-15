import type { FastifyInstance } from 'fastify';
import { publicConfigView, type AppConfig } from '../../../../shared/src/index.js';
import { checkDatabaseReadiness, checkStorageReadiness } from '../infra/supabase/readiness.js';

export type ReadinessCheckResult = {
  status: 'pass' | 'fail' | 'not_required' | 'deferred';
  detail: string;
};

export type ReadinessChecks = Record<string, ReadinessCheckResult>;

/**
 * Phase 2 readiness: when Supabase is configured, database + storage must pass.
 * Platform credential APIs remain unimplemented (platformReady stays false).
 */
export async function evaluateReadiness(config: AppConfig): Promise<{
  ready: boolean;
  checks: ReadinessChecks;
  scope: 'phase2-database';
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
    emailDelivery: {
      status: config.emailDeliveryAllowed ? 'deferred' : 'not_required',
      detail: config.emailDeliveryAllowed
        ? 'Recipient email delivery is allowed by config but not implemented in Phase 2.'
        : 'Recipient email delivery is disabled.'
    },
    legacyGithubSync: {
      status: 'not_required',
      detail: 'Legacy GitHub data-branch sync is disabled in V2.'
    },
    credentialApis: {
      status: 'not_required',
      detail: 'Credential platform APIs are not implemented in Phase 2.'
    }
  };

  const ready = Object.values(checks).every(
    (check) =>
      check.status === 'pass' || check.status === 'not_required' || check.status === 'deferred'
  );

  return {
    ready,
    checks,
    scope: 'phase2-database',
    platformReady: false
  };
}

export async function registerHealthRoutes(app: FastifyInstance, config: AppConfig): Promise<void> {
  const startedAt = new Date().toISOString();

  // Liveness for Render: process is up. Does not claim credential-platform readiness.
  app.get('/healthz', async () => ({
    ok: true,
    live: true,
    phase: 2,
    scope: 'phase2-database',
    startedAt
  }));

  app.get('/readyz', async (_request, reply) => {
    const evaluation = await evaluateReadiness(config);
    return reply.status(evaluation.ready ? 200 : 503).send({
      ok: evaluation.ready,
      ready: evaluation.ready,
      phase: 2,
      scope: evaluation.scope,
      platformReady: evaluation.platformReady,
      checks: evaluation.checks,
      public: publicConfigView(config)
    });
  });

  app.get('/api/v1/meta', async () => ({
    ok: true,
    service: 'csun-career-center-ebadges',
    phase: 2,
    public: publicConfigView(config)
  }));

  app.get('/api/v1/runtime', async () => ({
    ok: true,
    appEnv: config.APP_ENV,
    enableDevRoutes: config.enableDevRoutes,
    phase: 2,
    scope: config.foundationScope,
    platformReady: false
  }));
}
