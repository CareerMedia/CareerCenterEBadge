import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { parseAppConfig } from '../../../shared/src/index.js';

const config = parseAppConfig({
  APP_ENV: 'test',
  APP_BASE_URL: 'http://127.0.0.1:8787',
  NODE_ENV: 'test',
  EMAIL_DELIVERY_ENABLED: 'false',
  ENABLE_DEV_ROUTES: 'false'
});

const ID = 'ZZP5-20261221-0001';
const RECIPIENT = '00000000-0000-4000-8000-000000000001';

const reads = [
  '/api/v1/credentials',
  `/api/v1/credentials/${ID}`,
  `/api/v1/credentials/${ID}/history`,
  `/api/v1/credentials/${ID}/artifacts`,
  `/api/v1/verification?id=${ID}`,
  '/api/v1/issuance/templates',
  '/api/v1/recipients',
  `/api/v1/recipients/${RECIPIENT}`,
  `/api/v1/recipients/${RECIPIENT}/credentials`,
  '/api/v1/credential-settings'
];

const mutations: Array<[string, string]> = [
  ['POST', '/api/v1/credentials'],
  ['POST', `/api/v1/credentials/${ID}/corrections`],
  ['POST', `/api/v1/credentials/${ID}/revoke`],
  ['POST', `/api/v1/credentials/${ID}/restore`],
  ['POST', `/api/v1/credentials/${ID}/delete`],
  ['POST', '/api/v1/recipients'],
  ['PATCH', `/api/v1/recipients/${RECIPIENT}`],
  ['PUT', '/api/v1/credential-settings'],
  ['POST', '/api/v1/credential-settings/activate-legacy']
];

describe('credential API HTTP surface', () => {
  let app: FastifyInstance;
  let csrf: string;

  beforeAll(async () => {
    app = await buildApp({ config, logger: false });
    const response = await app.inject({ method: 'GET', url: '/api/v1/auth/csrf' });
    csrf = (response.json() as { csrfToken: string }).csrfToken;
  });

  afterAll(async () => {
    await app.close();
  });

  it('requires an authenticated staff session for every read', async () => {
    for (const url of reads) {
      const response = await app.inject({ method: 'GET', url });
      expect({ url, status: response.statusCode }).toEqual({ url, status: 401 });
      expect(response.body).not.toMatch(/ZZP5-|legacy_record|stack/);
    }
  });

  it('requires CSRF before authentication on every mutation', async () => {
    for (const [method, url] of mutations) {
      const response = await app.inject({
        method: method as 'POST',
        url,
        headers: { 'content-type': 'application/json' },
        payload: {}
      });
      expect({ url, status: response.statusCode }).toEqual({ url, status: 403 });
    }
  });

  it('rejects mismatched CSRF tokens and then requires authentication', async () => {
    for (const [method, url] of mutations) {
      const mismatched = await app.inject({
        method: method as 'POST',
        url,
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': `${csrf}x`,
          cookie: `eb_csrf=${csrf}`
        },
        payload: {}
      });
      expect({ url, status: mismatched.statusCode }).toEqual({ url, status: 403 });
      const anonymous = await app.inject({
        method: method as 'POST',
        url,
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': csrf,
          cookie: `eb_csrf=${csrf}`,
          'idempotency-key': 'zzp5-route-test-key-0001'
        },
        payload: {
          templateId: 'zz-synthetic-p5-template',
          recipientName: 'Synthetic Person',
          recipientEmail: 'person@example.invalid'
        }
      });
      expect({ url, status: anonymous.statusCode }).toEqual({ url, status: 401 });
    }
  });

  it('rejects forged bearer tokens', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/credentials',
      headers: { authorization: 'Bearer eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0.' }
    });
    expect(response.statusCode).toBe(401);
  });

  it('keeps unauthenticated public issuance disabled and exposes no public credential routes', async () => {
    const issue = await app.inject({
      method: 'POST',
      url: '/api/public/issue',
      headers: { 'content-type': 'application/json' },
      payload: {}
    });
    expect(issue.statusCode).toBe(501);
    for (const url of [
      `/api/public/verify?id=${ID}`,
      `/api/public/credentials/${ID}`,
      `/api/v1/public/verification?id=${ID}`,
      `/api/v1/credentials/${ID}/artifacts/open-badge.json`
    ]) {
      const response = await app.inject({ method: 'GET', url });
      expect({ url, status: response.statusCode }).toEqual({ url, status: 404 });
    }
  });
});
