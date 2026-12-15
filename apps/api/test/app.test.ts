import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { parseAppConfig } from '../../../shared/src/index.js';
import { buildApp } from '../src/app.js';
import { evaluateReadiness } from '../src/routes/health.js';

describe('V2 API foundation', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    const config = parseAppConfig({
      APP_ENV: 'test',
      APP_BASE_URL: 'http://127.0.0.1:8787',
      NODE_ENV: 'test',
      PORT: '8787',
      EMAIL_DELIVERY_ENABLED: 'false',
      LOG_LEVEL: 'silent'
    });
    app = await buildApp({ config, logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('serves Render-compatible /healthz liveness without claiming platform readiness', async () => {
    const response = await app.inject({ method: 'GET', url: '/healthz' });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.ok).toBe(true);
    expect(body.live).toBe(true);
    expect(body.phase).toBe(2);
    expect(body.scope).toBe('phase2-database');
    expect(body.ready).toBeUndefined();
  });

  it('serves /readyz with database foundation scope and unimplemented deps deferred', async () => {
    const response = await app.inject({ method: 'GET', url: '/readyz' });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.ready).toBe(true);
    expect(body.platformReady).toBe(false);
    expect(body.scope).toBe('phase2-database');
    expect(body.checks.database.status).toBe('not_required');
    expect(body.checks.storage.status).toBe('not_required');
    expect(body.checks.credentialApis.status).toBe('not_required');
    expect(body.public.supabaseProjectRef).toBeUndefined();
  });

  it('returns structured API 404s for unknown API routes', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/v1/does-not-exist' });
    expect(response.statusCode).toBe(404);
    const body = response.json();
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe('not_found');
    expect(body.error.requestId).toBeTruthy();
  });

  it('does not expose an open credential issuance endpoint', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/public/issue',
      payload: { awardeeName: 'Test' }
    });
    expect(response.statusCode).toBe(501);
  });

  it('blocks sensitive path probes', async () => {
    const response = await app.inject({ method: 'GET', url: '/.env' });
    expect(response.statusCode).toBe(404);
    const data = await app.inject({ method: 'GET', url: '/data/badges.json' });
    expect(data.statusCode).toBe(404);
  });
});

describe('development route restrictions', () => {
  it('allows /dev routes in test by default', async () => {
    const config = parseAppConfig({
      APP_ENV: 'test',
      APP_BASE_URL: 'http://127.0.0.1:8787',
      NODE_ENV: 'test',
      EMAIL_DELIVERY_ENABLED: 'false',
      LOG_LEVEL: 'silent'
    });
    const app = await buildApp({ config, logger: false });
    await app.ready();
    const runtime = await app.inject({ method: 'GET', url: '/api/v1/runtime' });
    expect(runtime.json().enableDevRoutes).toBe(true);
    await app.close();
  });

  it('blocks /dev routes when disabled (staging default)', async () => {
    const config = parseAppConfig({
      APP_ENV: 'staging',
      APP_BASE_URL: 'https://staging.example.com',
      NODE_ENV: 'production',
      EMAIL_DELIVERY_ENABLED: 'false',
      LOG_LEVEL: 'silent'
    });
    expect(config.enableDevRoutes).toBe(false);
    const app = await buildApp({ config, logger: false });
    await app.ready();
    const response = await app.inject({ method: 'GET', url: '/dev/status' });
    expect(response.statusCode).toBe(404);
    expect(response.json().error.message).toMatch(/disabled/i);
    const runtime = await app.inject({ method: 'GET', url: '/api/v1/runtime' });
    expect(runtime.json().enableDevRoutes).toBe(false);
    await app.close();
  });

  it('blocks /dev routes in production config', async () => {
    const config = parseAppConfig({
      APP_ENV: 'production',
      APP_BASE_URL: 'https://example.com',
      NODE_ENV: 'production',
      EMAIL_DELIVERY_ENABLED: 'false',
      LOG_LEVEL: 'silent'
    });
    expect(config.enableDevRoutes).toBe(false);
    const app = await buildApp({ config, logger: false });
    await app.ready();
    const response = await app.inject({ method: 'GET', url: '/dev/status' });
    expect(response.statusCode).toBe(404);
    await app.close();
  });
});

describe('evaluateReadiness', () => {
  it('marks foundation ready without claiming platform readiness when Supabase is unset', async () => {
    const config = parseAppConfig({
      APP_ENV: 'test',
      APP_BASE_URL: 'http://127.0.0.1:8787',
      NODE_ENV: 'test',
      EMAIL_DELIVERY_ENABLED: 'false'
    });
    const result = await evaluateReadiness(config);
    expect(result.ready).toBe(true);
    expect(result.platformReady).toBe(false);
    expect(result.scope).toBe('phase2-database');
    expect(result.checks.database?.status).toBe('not_required');
  });

  it('fails readiness when Supabase URL is configured without database connectivity secrets', async () => {
    const config = parseAppConfig({
      APP_ENV: 'local',
      APP_BASE_URL: 'http://127.0.0.1:8787',
      NODE_ENV: 'development',
      EMAIL_DELIVERY_ENABLED: 'false',
      SUPABASE_URL: 'https://jyvklvmenumhirelgszb.supabase.co'
    });
    const result = await evaluateReadiness(config);
    expect(result.ready).toBe(false);
    expect(result.checks.database?.status).toBe('fail');
  });
});
