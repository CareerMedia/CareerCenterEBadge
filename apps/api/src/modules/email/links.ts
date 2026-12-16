import type { AppConfig } from '../../../../../shared/src/index.js';

export type AuthLinkKind = 'invite' | 'recovery';

type GenerateLinkProperties = {
  action_link?: string | null;
  hashed_token?: string | null;
  redirect_to?: string | null;
  verification_type?: string | null;
};

/**
 * Prefer first-party app URLs with Supabase token_hash so redirects stay on APP_BASE_URL.
 * Fall back to Supabase action_link only when hashed_token is unavailable.
 * Never log or return the raw URL from API handlers.
 */
export function buildAuthActionUrl(
  config: AppConfig,
  kind: AuthLinkKind,
  properties: GenerateLinkProperties | null | undefined
): string | null {
  const base = config.APP_BASE_URL.replace(/\/$/, '');
  const path = kind === 'invite' ? '/auth/accept-invite' : '/auth/reset-password';
  const hashed = properties?.hashed_token?.trim();
  if (hashed) {
    const type = kind === 'invite' ? 'invite' : 'recovery';
    return `${base}${path}?token_hash=${encodeURIComponent(hashed)}&type=${type}`;
  }
  const action = properties?.action_link?.trim();
  if (action && /^https?:\/\//i.test(action)) {
    return action;
  }
  return null;
}

/** Redact auth link material from strings destined for logs or errors. */
export function redactAuthLinks(value: string): string {
  return value
    .replace(/token_hash=[^&\s"']+/gi, 'token_hash=[REDACTED]')
    .replace(/[?&]code=[^&\s"']+/gi, (m) => m.replace(/=.*/, '=[REDACTED]'))
    .replace(/https?:\/\/[^\s"'\\]*\/auth\/v1\/[^\s"'\\]*/gi, '[REDACTED_AUTH_URL]')
    .replace(/https?:\/\/[^\s"'\\]*token_hash=[^\s"'\\]*/gi, '[REDACTED_AUTH_URL]');
}
