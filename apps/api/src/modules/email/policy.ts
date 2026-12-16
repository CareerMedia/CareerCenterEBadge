import type { AppConfig } from '../../../../../shared/src/index.js';
import type { EmailDeliveryDecision } from './types.js';

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function isTestInboxAllowed(config: AppConfig, recipient: string): boolean {
  const normalized = normalizeEmail(recipient);
  return config.emailTestInboxAllowlist.some((entry) => entry === normalized);
}

/**
 * Environment-aware delivery gate.
 * Staging never gets unrestricted delivery — only explicit live-test + allowlist.
 */
export function resolveEmailDelivery(config: AppConfig, recipient: string): EmailDeliveryDecision {
  const to = normalizeEmail(recipient);

  if (config.APP_ENV === 'test') {
    return { mode: 'test', reason: 'app_env_test_transport' };
  }

  if (config.APP_ENV === 'local') {
    return { mode: 'disabled', reason: 'local_delivery_disabled' };
  }

  if (config.APP_ENV === 'staging') {
    if (!config.EMAIL_STAGING_LIVE_TEST) {
      return { mode: 'disabled', reason: 'staging_live_test_disabled' };
    }
    if (!isTestInboxAllowed(config, to)) {
      return { mode: 'disabled', reason: 'recipient_not_on_staging_allowlist' };
    }
    if (!config.BREVO_API_KEY || !config.BREVO_SENDER_EMAIL) {
      return { mode: 'disabled', reason: 'brevo_not_configured' };
    }
    return { mode: 'brevo', reason: 'staging_allowlisted_live_test' };
  }

  // production
  if (!config.EMAIL_DELIVERY_ENABLED) {
    return { mode: 'disabled', reason: 'production_delivery_flag_off' };
  }
  if (!config.BREVO_API_KEY || !config.BREVO_SENDER_EMAIL) {
    return { mode: 'disabled', reason: 'brevo_not_configured' };
  }
  return { mode: 'brevo', reason: 'production_delivery_enabled' };
}

/** True when Brevo (or test transport) will attempt a send for this recipient. */
export function willAttemptEmailDelivery(config: AppConfig, recipient: string): boolean {
  const decision = resolveEmailDelivery(config, recipient);
  return decision.mode !== 'disabled';
}
