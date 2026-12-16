const SENSITIVE_QUERY_KEYS = new Set([
  'token',
  'token_hash',
  'tokenhash',
  'code',
  'access_token',
  'refresh_token',
  'authorization',
  'invite_token',
  'recovery_token'
]);

/**
 * Log route paths without query strings. Authentication callbacks put token
 * hashes and authorization codes in the query; those must never be logged.
 */
export function sanitizeLoggedUrl(rawUrl: string | undefined): string {
  if (!rawUrl) return '/';
  const pathOnly = rawUrl.split('?')[0] || '/';
  return pathOnly.startsWith('/') ? pathOnly : `/${pathOnly}`;
}

/** Redact auth secrets that may appear in free-form log or error text. */
export function sanitizeLogText(value: string): string {
  return value
    .replace(
      /([?&](?:token_hash|tokenHash|token|code|access_token|refresh_token)=)[^&\s"'\\]*/gi,
      '$1[REDACTED]'
    )
    .replace(
      /\b(token_hash|tokenHash|access_token|refresh_token|authorization_code|code)\s*[:=]\s*[^\s,;]+/gi,
      '$1=[REDACTED]'
    )
    .replace(/https?:\/\/[^\s"'\\]*\/auth\/v1\/[^\s"'\\]*/gi, '[REDACTED_AUTH_URL]')
    .replace(/\/auth\/(?:accept-invite|reset-password)\?[^\s"'\\]*/gi, (match) => {
      const pathOnly = match.split('?')[0] || match;
      return `${pathOnly}?[REDACTED]`;
    })
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9._-]+/g, '[REDACTED_JWT]');
}

export function isSensitiveQueryKey(key: string): boolean {
  return SENSITIVE_QUERY_KEYS.has(key.trim().toLowerCase());
}
