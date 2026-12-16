import type { AppConfig } from '../../../../../shared/src/index.js';
import type { EmailTransport } from './types.js';

const BREVO_SEND_URL = 'https://api.brevo.com/v3/smtp/email';
const DEFAULT_TIMEOUT_MS = 20_000;

export type TestMailboxMessage = {
  to: string;
  subject: string;
  html: string;
  text: string;
  senderName: string;
  senderEmail: string;
  at: string;
};

/** In-memory transport for APP_ENV=test and unit tests. Never contacts Brevo. */
const testMailbox: TestMailboxMessage[] = [];

export function getTestMailbox(): readonly TestMailboxMessage[] {
  return testMailbox;
}

export function clearTestMailbox(): void {
  testMailbox.length = 0;
}

export function createTestTransport(): EmailTransport {
  return {
    name: 'test',
    async send(message) {
      testMailbox.push({ ...message, at: new Date().toISOString() });
      return { messageId: `test-${testMailbox.length}` };
    }
  };
}

function sanitizeBrevoErrorBody(raw: string): string {
  return raw
    .replace(/https?:\/\/[^\s"'\\]+/gi, '[REDACTED_URL]')
    .replace(/token_hash=[^&\s"']+/gi, 'token_hash=[REDACTED]')
    .replace(/["']?api[-_]?key["']?\s*[:=]\s*["']?[^"',\s}]+/gi, 'api-key=[REDACTED]')
    .slice(0, 400);
}

export function createBrevoTransport(config: AppConfig): EmailTransport {
  const apiKey = config.BREVO_API_KEY;
  if (!apiKey) {
    throw new Error('BREVO_API_KEY is not configured.');
  }

  return {
    name: 'brevo',
    async send(message) {
      const response = await fetch(BREVO_SEND_URL, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'api-key': apiKey
        },
        body: JSON.stringify({
          sender: {
            name: message.senderName,
            email: message.senderEmail
          },
          to: [{ email: message.to }],
          subject: message.subject,
          htmlContent: message.html,
          textContent: message.text
        }),
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
      });

      const raw = await response.text();
      let parsed: { messageId?: string; message?: string } | null = null;
      try {
        parsed = raw ? (JSON.parse(raw) as { messageId?: string; message?: string }) : null;
      } catch {
        parsed = null;
      }

      if (!response.ok) {
        const detail = sanitizeBrevoErrorBody(
          (parsed && parsed.message) || raw || response.statusText || 'unknown'
        );
        const error = new Error(`Brevo API ${response.status}: ${detail}`);
        (error as Error & { httpStatus?: number; retryable?: boolean }).httpStatus =
          response.status;
        (error as Error & { retryable?: boolean }).retryable =
          response.status === 429 || response.status >= 500;
        throw error;
      }

      return { messageId: parsed?.messageId };
    }
  };
}

/** Build Brevo REST JSON body for tests (no network). */
export function buildBrevoSendPayload(input: {
  to: string;
  subject: string;
  html: string;
  text: string;
  senderName: string;
  senderEmail: string;
}): Record<string, unknown> {
  return {
    sender: { name: input.senderName, email: input.senderEmail },
    to: [{ email: input.to }],
    subject: input.subject,
    htmlContent: input.html,
    textContent: input.text
  };
}
