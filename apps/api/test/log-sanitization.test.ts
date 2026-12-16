import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { parseAppConfig, redactSecrets } from '../../../shared/src/index.js';
import { buildApp } from '../src/app.js';
import { sanitizeLoggedUrl, sanitizeLogText } from '../src/lib/sanitize-log.js';

const SYNTHETIC_HASH = 'synthTokenHashDoNotLog_abc123XYZ';
const SYNTHETIC_CODE = 'synthAuthCodeDoNotLog_def456';

describe('log sanitization helpers', () => {
  it('strips query strings from logged URLs', () => {
    expect(sanitizeLoggedUrl(`/auth/accept-invite?token_hash=${SYNTHETIC_HASH}&type=invite`)).toBe(
      '/auth/accept-invite'
    );
    expect(sanitizeLoggedUrl(`/auth/reset-password?code=${SYNTHETIC_CODE}`)).toBe(
      '/auth/reset-password'
    );
  });

  it('redacts token hashes, codes, and JWTs from free-form text', () => {
    const text = sanitizeLogText(
      `failed https://example.supabase.co/auth/v1/verify?token=abc token_hash=${SYNTHETIC_HASH} code=${SYNTHETIC_CODE} eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload`
    );
    expect(text).not.toContain(SYNTHETIC_HASH);
    expect(text).not.toContain(SYNTHETIC_CODE);
    expect(text).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
    expect(text).toMatch(/REDACTED/);
  });

  it('redacts auth query material via redactSecrets', () => {
    const redacted = redactSecrets({
      url: `/auth/accept-invite?token_hash=${SYNTHETIC_HASH}&type=invite`,
      nested: { action_link: 'https://x.supabase.co/auth/v1/verify?token=abc' }
    }) as Record<string, unknown>;
    expect(String(redacted.url)).not.toContain(SYNTHETIC_HASH);
    expect((redacted.nested as Record<string, unknown>).action_link).toBe('[REDACTED]');
  });
});

describe('request and error log sanitization', () => {
  let app: FastifyInstance | undefined;
  const lines: string[] = [];

  afterEach(async () => {
    if (app) await app.close();
    app = undefined;
    lines.length = 0;
  });

  it('does not log synthetic invitation or recovery secrets from request URLs', async () => {
    const config = parseAppConfig({
      APP_ENV: 'test',
      APP_BASE_URL: 'http://127.0.0.1:8787',
      NODE_ENV: 'test',
      EMAIL_DELIVERY_ENABLED: 'false',
      LOG_LEVEL: 'info'
    });
    app = await buildApp({
      config,
      logger: true,
      loggerStream: {
        write(msg: string) {
          lines.push(msg);
        }
      }
    });

    await app.inject({
      method: 'GET',
      url: `/auth/accept-invite?token_hash=${SYNTHETIC_HASH}&type=invite`
    });
    await app.inject({
      method: 'GET',
      url: `/auth/reset-password?token_hash=${SYNTHETIC_HASH}&type=recovery&code=${SYNTHETIC_CODE}`
    });
    await app.inject({
      method: 'GET',
      url: `/api/missing?token_hash=${SYNTHETIC_HASH}&code=${SYNTHETIC_CODE}`
    });

    const joined = lines.join('\n');
    expect(joined.length).toBeGreaterThan(0);
    expect(joined).not.toContain(SYNTHETIC_HASH);
    expect(joined).not.toContain(SYNTHETIC_CODE);
    expect(joined).toContain('/auth/accept-invite');
    expect(joined).toContain('/api/missing');
  });
});
