import type { AppConfig } from '../../../../../shared/src/index.js';
import { markSent, wasRecentlySent } from './dedupe.js';
import { resolveEmailDelivery } from './policy.js';
import { createBrevoTransport, createTestTransport } from './transport.js';
import type { EmailDeliveryResult, EmailTransport, OutboundEmail } from './types.js';

const MAX_ATTEMPTS = 3;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export type SendEmailOptions = {
  /** Injected transport for unit tests. */
  transport?: EmailTransport;
};

export async function sendTransactionalEmail(
  config: AppConfig,
  message: OutboundEmail,
  options: SendEmailOptions = {}
): Promise<EmailDeliveryResult> {
  const decision = resolveEmailDelivery(config, message.to);

  if (decision.mode === 'disabled') {
    return {
      ok: true,
      skipped: true,
      delivered: false,
      transport: 'none',
      reason: decision.reason
    };
  }

  if (wasRecentlySent(message.dedupeKey)) {
    return {
      ok: true,
      skipped: true,
      delivered: false,
      transport: decision.mode === 'test' ? 'test' : 'brevo',
      reason: 'duplicate_send_suppressed'
    };
  }

  const transport =
    options.transport ||
    (decision.mode === 'test' ? createTestTransport() : createBrevoTransport(config));

  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const result = await transport.send({
        to: message.to.trim().toLowerCase(),
        subject: message.subject,
        html: message.html,
        text: message.text,
        senderName: config.BREVO_SENDER_NAME,
        senderEmail: config.BREVO_SENDER_EMAIL || 'noreply@example.invalid'
      });
      markSent(message.dedupeKey);
      return {
        ok: true,
        skipped: false,
        delivered: true,
        transport: transport.name,
        messageId: result.messageId,
        detail: decision.reason
      };
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      const retryable = Boolean((error as { retryable?: boolean }).retryable);
      if (!retryable || attempt >= MAX_ATTEMPTS) break;
      await sleep(250 * attempt);
    }
  }

  return {
    ok: false,
    skipped: false,
    delivered: false,
    transport: transport.name,
    reason: 'provider_failure',
    detail: lastError?.message?.slice(0, 240) || 'send_failed'
  };
}
