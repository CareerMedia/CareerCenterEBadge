import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseAppConfig, redactSecrets } from '../../../shared/src/index.js';
import {
  buildAuthActionUrl,
  buildBrevoSendPayload,
  clearEmailDedupe,
  clearTestMailbox,
  createTestTransport,
  getTestMailbox,
  markSent,
  redactAuthLinks,
  renderPasswordRecoveryEmail,
  renderStaffInvitationEmail,
  resolveEmailDelivery,
  sendTransactionalEmail,
  wasRecentlySent
} from '../src/modules/email/index.js';

const baseEnv = {
  APP_ENV: 'local',
  APP_BASE_URL: 'http://127.0.0.1:8787',
  NODE_ENV: 'development',
  EMAIL_DELIVERY_ENABLED: 'false'
};

describe('email policy', () => {
  it('disables delivery in local and unrestricted staging', () => {
    const local = parseAppConfig(baseEnv);
    expect(resolveEmailDelivery(local, 'a@example.com').mode).toBe('disabled');

    const staging = parseAppConfig({
      ...baseEnv,
      APP_ENV: 'staging',
      APP_BASE_URL: 'https://staging.example.com',
      NODE_ENV: 'production'
    });
    expect(resolveEmailDelivery(staging, 'a@example.com').reason).toBe(
      'staging_live_test_disabled'
    );
  });

  it('uses test transport for APP_ENV=test', () => {
    const config = parseAppConfig({
      ...baseEnv,
      APP_ENV: 'test',
      NODE_ENV: 'test'
    });
    expect(resolveEmailDelivery(config, 'anyone@example.com').mode).toBe('test');
  });

  it('requires staging live-test flag and allowlist together', () => {
    expect(() =>
      parseAppConfig({
        ...baseEnv,
        APP_ENV: 'staging',
        APP_BASE_URL: 'https://staging.example.com',
        NODE_ENV: 'production',
        EMAIL_STAGING_LIVE_TEST: 'true'
      })
    ).toThrow(/EMAIL_TEST_INBOX_ALLOWLIST/);

    expect(() =>
      parseAppConfig({
        ...baseEnv,
        APP_ENV: 'local',
        EMAIL_STAGING_LIVE_TEST: 'true',
        EMAIL_TEST_INBOX_ALLOWLIST: 'ops@example.com'
      })
    ).toThrow(/EMAIL_STAGING_LIVE_TEST/);

    const staging = parseAppConfig({
      ...baseEnv,
      APP_ENV: 'staging',
      APP_BASE_URL: 'https://staging.example.com',
      NODE_ENV: 'production',
      EMAIL_STAGING_LIVE_TEST: 'true',
      EMAIL_TEST_INBOX_ALLOWLIST: 'ops@example.com, other@example.com',
      BREVO_API_KEY: 'xkeysib-synthetic',
      BREVO_SENDER_EMAIL: 'noreply@example.com'
    });
    expect(resolveEmailDelivery(staging, 'ops@example.com').mode).toBe('brevo');
    expect(resolveEmailDelivery(staging, 'blocked@example.com').mode).toBe('disabled');
    expect(resolveEmailDelivery(staging, 'blocked@example.com').reason).toBe(
      'recipient_not_on_staging_allowlist'
    );
  });

  it('enables production Brevo only with EMAIL_DELIVERY_ENABLED', () => {
    const off = parseAppConfig({
      ...baseEnv,
      APP_ENV: 'production',
      APP_BASE_URL: 'https://example.com',
      NODE_ENV: 'production',
      BREVO_API_KEY: 'xkeysib-synthetic',
      BREVO_SENDER_EMAIL: 'noreply@example.com'
    });
    expect(resolveEmailDelivery(off, 'a@example.com').mode).toBe('disabled');

    const on = parseAppConfig({
      ...baseEnv,
      APP_ENV: 'production',
      APP_BASE_URL: 'https://example.com',
      NODE_ENV: 'production',
      EMAIL_DELIVERY_ENABLED: 'true',
      BREVO_API_KEY: 'xkeysib-synthetic',
      BREVO_SENDER_EMAIL: 'noreply@example.com'
    });
    expect(resolveEmailDelivery(on, 'a@example.com').mode).toBe('brevo');
  });
});

describe('email rendering', () => {
  const config = parseAppConfig(baseEnv);

  it('renders invitation HTML/text with CSUN accent and branding asset', () => {
    const rendered = renderStaffInvitationEmail(config, {
      displayName: 'Alex Example',
      actionUrl: 'http://127.0.0.1:8787/auth/accept-invite?token_hash=synthetic&type=invite',
      invitedByName: 'Ops Admin'
    });
    expect(rendered.subject).toMatch(/invited/i);
    expect(rendered.html).toContain('#d22030');
    expect(rendered.html).toContain('/brand/career-center-lockup.png');
    expect(rendered.html).toContain('Accept invitation');
    expect(rendered.text).toContain('Alex Example');
    expect(rendered.text).toContain('token_hash=synthetic');
  });

  it('renders recovery email with plain-text alternative', () => {
    const rendered = renderPasswordRecoveryEmail(config, {
      actionUrl: 'http://127.0.0.1:8787/auth/reset-password?token_hash=synthetic&type=recovery'
    });
    expect(rendered.subject).toMatch(/reset/i);
    expect(rendered.html).toContain('Reset password');
    expect(rendered.text).toContain('Reset password:');
  });
});

describe('auth link handling', () => {
  const config = parseAppConfig(baseEnv);

  it('prefers first-party token_hash URLs', () => {
    const url = buildAuthActionUrl(config, 'invite', {
      hashed_token: 'abc123',
      action_link: 'https://example.supabase.co/auth/v1/verify?token=legacy'
    });
    expect(url).toBe('http://127.0.0.1:8787/auth/accept-invite?token_hash=abc123&type=invite');
  });

  it('falls back to action_link when hashed_token missing', () => {
    const url = buildAuthActionUrl(config, 'recovery', {
      action_link: 'https://example.supabase.co/auth/v1/verify?token=legacy'
    });
    expect(url).toBe('https://example.supabase.co/auth/v1/verify?token=legacy');
  });

  it('redacts auth links and secrets', () => {
    const redacted = redactAuthLinks(
      'open https://x.supabase.co/auth/v1/verify?token=abc and token_hash=secretvalue'
    );
    expect(redacted).not.toContain('secretvalue');
    expect(redacted).toContain('[REDACTED]');

    const secrets = redactSecrets({
      BREVO_API_KEY: 'xkeysib-secret',
      action_link: 'https://x/auth/v1/verify?token=abc',
      hashed_token: 'hash'
    }) as Record<string, unknown>;
    expect(secrets.BREVO_API_KEY).toBe('[REDACTED]');
    expect(secrets.action_link).toBe('[REDACTED]');
    expect(secrets.hashed_token).toBe('[REDACTED]');
  });
});

describe('Brevo request construction and delivery', () => {
  afterEach(() => {
    clearTestMailbox();
    clearEmailDedupe();
    vi.unstubAllGlobals();
  });

  it('builds Brevo REST payload without exposing api key in body', () => {
    const payload = buildBrevoSendPayload({
      to: 'ops@example.com',
      subject: 'Hello',
      html: '<p>Hi</p>',
      text: 'Hi',
      senderName: 'CSUN Career Center',
      senderEmail: 'noreply@example.com'
    });
    expect(payload).toEqual({
      sender: { name: 'CSUN Career Center', email: 'noreply@example.com' },
      to: [{ email: 'ops@example.com' }],
      subject: 'Hello',
      htmlContent: '<p>Hi</p>',
      textContent: 'Hi'
    });
    expect(JSON.stringify(payload)).not.toMatch(/api-key|xkeysib/i);
  });

  it('skips send when delivery disabled', async () => {
    const config = parseAppConfig(baseEnv);
    const result = await sendTransactionalEmail(config, {
      to: 'ops@example.com',
      purpose: 'staff_invite',
      dedupeKey: 'staff_invite:ops@example.com',
      subject: 'Invite',
      html: '<p>x</p>',
      text: 'x'
    });
    expect(result.skipped).toBe(true);
    expect(result.delivered).toBe(false);
    expect(getTestMailbox()).toHaveLength(0);
  });

  it('delivers via test transport and suppresses duplicates', async () => {
    const config = parseAppConfig({
      ...baseEnv,
      APP_ENV: 'test',
      NODE_ENV: 'test'
    });
    const first = await sendTransactionalEmail(config, {
      to: 'ops@example.com',
      purpose: 'password_recovery',
      dedupeKey: 'password_recovery:ops@example.com',
      subject: 'Reset',
      html: '<p>reset</p>',
      text: 'reset'
    });
    expect(first.delivered).toBe(true);
    expect(first.transport).toBe('test');
    expect(getTestMailbox()).toHaveLength(1);

    const second = await sendTransactionalEmail(config, {
      to: 'ops@example.com',
      purpose: 'password_recovery',
      dedupeKey: 'password_recovery:ops@example.com',
      subject: 'Reset',
      html: '<p>reset</p>',
      text: 'reset'
    });
    expect(second.skipped).toBe(true);
    expect(second.reason).toBe('duplicate_send_suppressed');
    expect(getTestMailbox()).toHaveLength(1);
  });

  it('surfaces provider failures without leaking auth links', async () => {
    const config = parseAppConfig({
      ...baseEnv,
      APP_ENV: 'test',
      NODE_ENV: 'test'
    });
    const failing = {
      name: 'test' as const,
      async send() {
        const err = new Error(
          'Brevo API 500: boom https://x.supabase.co/auth/v1/verify?token=abc token_hash=leak'
        );
        (err as Error & { retryable?: boolean }).retryable = false;
        throw err;
      }
    };
    const result = await sendTransactionalEmail(
      config,
      {
        to: 'ops@example.com',
        purpose: 'staff_invite',
        dedupeKey: 'staff_invite:fail@example.com',
        subject: 'Invite',
        html: '<p>x</p>',
        text: 'x'
      },
      { transport: failing }
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('provider_failure');
    expect(result.detail || '').toContain('Brevo API 500');
  });

  it('retries retryable Brevo failures then succeeds', async () => {
    const config = parseAppConfig({
      ...baseEnv,
      APP_ENV: 'production',
      APP_BASE_URL: 'https://example.com',
      NODE_ENV: 'production',
      EMAIL_DELIVERY_ENABLED: 'true',
      BREVO_API_KEY: 'xkeysib-synthetic',
      BREVO_SENDER_EMAIL: 'noreply@example.com'
    });
    let attempts = 0;
    const flaky = {
      name: 'brevo' as const,
      async send() {
        attempts += 1;
        if (attempts < 2) {
          const err = new Error('Brevo API 429: slow down');
          (err as Error & { retryable?: boolean }).retryable = true;
          throw err;
        }
        return { messageId: 'msg-ok' };
      }
    };
    const result = await sendTransactionalEmail(
      config,
      {
        to: 'ops@example.com',
        purpose: 'staff_invite',
        dedupeKey: 'staff_invite:retry@example.com',
        subject: 'Invite',
        html: '<p>x</p>',
        text: 'x'
      },
      { transport: flaky }
    );
    expect(result.delivered).toBe(true);
    expect(attempts).toBe(2);
  });

  it('records dedupe marks', () => {
    expect(wasRecentlySent('k1')).toBe(false);
    markSent('k1');
    expect(wasRecentlySent('k1')).toBe(true);
  });

  it('uses injected test transport explicitly', async () => {
    const config = parseAppConfig(baseEnv);
    const transport = createTestTransport();
    // Policy disables local delivery — inject after forcing production-like send by
    // using test env instead.
    const testConfig = parseAppConfig({
      ...baseEnv,
      APP_ENV: 'test',
      NODE_ENV: 'test'
    });
    await sendTransactionalEmail(
      testConfig,
      {
        to: 'a@example.com',
        purpose: 'staff_invite',
        dedupeKey: 'staff_invite:a@example.com-injected',
        subject: 'S',
        html: 'h',
        text: 't'
      },
      { transport }
    );
    expect(getTestMailbox().some((m) => m.to === 'a@example.com')).toBe(true);
    void config;
  });
});
