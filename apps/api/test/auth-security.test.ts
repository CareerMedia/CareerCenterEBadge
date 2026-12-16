import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { parseAppConfig, redactSecrets } from '../../../shared/src/index.js';
import {
  cookieSecureFlag,
  hasRecoveryPendingCookie,
  RECOVERY_PENDING_COOKIE
} from '../src/modules/auth/cookies.js';
import { safeReturnPath } from '../src/modules/auth/session.js';

const baseEnv = {
  APP_ENV: 'test',
  APP_BASE_URL: 'http://127.0.0.1:8787',
  NODE_ENV: 'test',
  EMAIL_DELIVERY_ENABLED: 'false',
  ENABLE_DEV_ROUTES: 'false'
};

describe('auth security helpers', () => {
  it('rejects open redirects in returnTo', () => {
    expect(safeReturnPath('https://evil.example/phish')).toBe('/staff');
    expect(safeReturnPath('//evil.example')).toBe('/staff');
    expect(safeReturnPath('/admin/staff')).toBe('/admin/staff');
    expect(safeReturnPath('\\evil')).toBe('/staff');
  });

  it('enables Secure cookies for https origins and not for local http', () => {
    const stagingHttps = parseAppConfig({
      ...baseEnv,
      APP_ENV: 'staging',
      APP_BASE_URL: 'https://staging.example.com',
      NODE_ENV: 'production'
    });
    expect(cookieSecureFlag(stagingHttps)).toBe(true);
    const stagingLocalHttp = parseAppConfig({
      ...baseEnv,
      APP_ENV: 'staging',
      APP_BASE_URL: 'http://localhost:8787',
      NODE_ENV: 'production'
    });
    expect(cookieSecureFlag(stagingLocalHttp)).toBe(false);
    const localHttp = parseAppConfig(baseEnv);
    expect(cookieSecureFlag(localHttp)).toBe(false);
  });

  it('redacts tokens and passwords from log-shaped objects', () => {
    const redacted = redactSecrets({
      password: 'secret',
      access_token: 'eyJhbGciOi.synthetic',
      nested: { refresh_token: 'rt_synthetic', ok: true }
    }) as Record<string, unknown>;
    expect(redacted.password).toBe('[REDACTED]');
    expect(redacted.access_token).toBe('[REDACTED]');
    expect((redacted.nested as Record<string, unknown>).refresh_token).toBe('[REDACTED]');
    expect((redacted.nested as Record<string, unknown>).ok).toBe(true);
  });
});

describe('auth HTTP surface', () => {
  it('issues CSRF cookie and requires CSRF for login', async () => {
    const config = parseAppConfig(baseEnv);
    const app = await buildApp({ config, logger: false });

    const csrf = await app.inject({ method: 'GET', url: '/api/v1/auth/csrf' });
    expect(csrf.statusCode).toBe(200);
    const csrfBody = csrf.json() as { csrfToken: string };
    expect(csrfBody.csrfToken).toBeTruthy();
    expect(csrf.cookies.some((c) => c.name === 'eb_csrf')).toBe(true);

    const denied = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: { email: 'nobody@example.com', password: 'not-a-real-password' }
    });
    expect(denied.statusCode).toBe(403);

    const withCsrf = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': csrfBody.csrfToken,
        cookie: `eb_csrf=${csrfBody.csrfToken}`
      },
      payload: { email: 'nobody@example.com', password: 'not-a-real-password' }
    });
    // Without Supabase configured in test env, login may 401/503/500
    expect([401, 500, 503]).toContain(withCsrf.statusCode);

    await app.close();
  });

  it('protects staff list without session', async () => {
    const config = parseAppConfig(baseEnv);
    const app = await buildApp({ config, logger: false });
    const response = await app.inject({ method: 'GET', url: '/api/v1/staff' });
    expect(response.statusCode).toBe(401);
    await app.close();
  });

  it('does not expose privileged keys on public runtime/meta', async () => {
    const config = parseAppConfig(baseEnv);
    const app = await buildApp({ config, logger: false });
    const runtime = await app.inject({ method: 'GET', url: '/api/v1/runtime' });
    const body = JSON.stringify(runtime.json());
    expect(body).not.toMatch(/sb_secret_|DATABASE_URL|postgres:\/\/|BREVO_API_KEY|xkeysib/i);
    expect(runtime.json().phase).toBe(3);
    await app.close();
  });

  it('treats recovery-pending cookie as present for session gating', () => {
    const request = {
      cookies: { [RECOVERY_PENDING_COOKIE]: '1' }
    } as unknown as Parameters<typeof hasRecoveryPendingCookie>[0];
    expect(hasRecoveryPendingCookie(request)).toBe(true);
    expect(
      hasRecoveryPendingCookie({
        cookies: {}
      } as unknown as Parameters<typeof hasRecoveryPendingCookie>[0])
    ).toBe(false);
  });
});
