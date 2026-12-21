import { redactSecrets } from '../../../../../shared/src/index.js';

/** Errors raised by the migration engine. Messages never contain source record values. */
export class MigrationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'MigrationError';
    this.code = code;
  }
}

/** Test-only fault injection used to prove interruption recovery. */
export class InjectedInterruption extends Error {
  readonly code = 'injected_interruption';

  constructor(stage: string) {
    super(`Injected interruption during stage ${stage}.`);
    this.name = 'InjectedInterruption';
  }
}

const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const TOKEN_PATTERNS = [
  /xkeysib-[A-Za-z0-9-]+/g,
  /xsmtpsib-[A-Za-z0-9-]+/g,
  /\b(?:sb_secret|sb_publishable)_[A-Za-z0-9_-]+/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g
];

export function sanitizeMigrationMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? 'Unknown error');
  let redacted = String(redactSecrets(raw));
  for (const pattern of TOKEN_PATTERNS) redacted = redacted.replace(pattern, '[REDACTED_TOKEN]');
  return redacted.replace(EMAIL_PATTERN, '[REDACTED_EMAIL]').slice(0, 500);
}

export function errorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code: unknown }).code;
    if (typeof code === 'string' && /^[a-z0-9_]{1,64}$/i.test(code)) return code;
  }
  return 'unexpected_error';
}
