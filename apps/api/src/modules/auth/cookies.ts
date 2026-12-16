import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AppConfig } from '../../../../../shared/src/index.js';

export const ACCESS_COOKIE = 'eb_access_token';
export const REFRESH_COOKIE = 'eb_refresh_token';
export const CSRF_COOKIE = 'eb_csrf';
/** Marks a recovery session that must not grant ordinary staff access. */
export const RECOVERY_PENDING_COOKIE = 'eb_recovery_pending';

const ACCESS_MAX_AGE_SEC = 60 * 60; // 1 hour upper bound; JWT expiry still enforced
const REFRESH_MAX_AGE_SEC = 60 * 60 * 24 * 14; // 14 days
const CSRF_MAX_AGE_SEC = REFRESH_MAX_AGE_SEC;
const RECOVERY_PENDING_MAX_AGE_SEC = 60 * 60; // 1 hour

export function cookieSecureFlag(config: AppConfig): boolean {
  // Follow the public origin. Staging/production on HTTPS get Secure cookies;
  // local certification against staging identity over http://localhost must not.
  try {
    return new URL(config.APP_BASE_URL).protocol === 'https:';
  } catch {
    return config.APP_ENV === 'production' || config.APP_ENV === 'staging';
  }
}

function baseCookieOptions(config: AppConfig) {
  return {
    path: '/',
    sameSite: 'lax' as const,
    secure: cookieSecureFlag(config),
    httpOnly: true
  };
}

export function setSessionCookies(
  reply: FastifyReply,
  config: AppConfig,
  tokens: { accessToken: string; refreshToken: string; expiresIn?: number }
): void {
  const accessMaxAge =
    typeof tokens.expiresIn === 'number' && tokens.expiresIn > 0
      ? Math.min(tokens.expiresIn, ACCESS_MAX_AGE_SEC)
      : ACCESS_MAX_AGE_SEC;

  reply.setCookie(ACCESS_COOKIE, tokens.accessToken, {
    ...baseCookieOptions(config),
    maxAge: accessMaxAge
  });
  reply.setCookie(REFRESH_COOKIE, tokens.refreshToken, {
    ...baseCookieOptions(config),
    maxAge: REFRESH_MAX_AGE_SEC
  });
}

export function clearSessionCookies(reply: FastifyReply, config: AppConfig): void {
  const base = baseCookieOptions(config);
  reply.clearCookie(ACCESS_COOKIE, base);
  reply.clearCookie(REFRESH_COOKIE, base);
  clearRecoveryPendingCookie(reply, config);
}

export function setRecoveryPendingCookie(reply: FastifyReply, config: AppConfig): void {
  reply.setCookie(RECOVERY_PENDING_COOKIE, '1', {
    ...baseCookieOptions(config),
    maxAge: RECOVERY_PENDING_MAX_AGE_SEC
  });
}

export function clearRecoveryPendingCookie(reply: FastifyReply, config: AppConfig): void {
  reply.clearCookie(RECOVERY_PENDING_COOKIE, baseCookieOptions(config));
}

export function hasRecoveryPendingCookie(request: FastifyRequest): boolean {
  const value = request.cookies?.[RECOVERY_PENDING_COOKIE];
  return typeof value === 'string' && value.trim() === '1';
}

export function setCsrfCookie(reply: FastifyReply, config: AppConfig, token: string): void {
  reply.setCookie(CSRF_COOKIE, token, {
    path: '/',
    sameSite: 'lax',
    secure: cookieSecureFlag(config),
    httpOnly: false,
    maxAge: CSRF_MAX_AGE_SEC
  });
}

export function clearCsrfCookie(reply: FastifyReply, config: AppConfig): void {
  reply.clearCookie(CSRF_COOKIE, {
    path: '/',
    sameSite: 'lax',
    secure: cookieSecureFlag(config)
  });
}

export function readSessionCookies(request: FastifyRequest): {
  accessToken: string | null;
  refreshToken: string | null;
} {
  const accessToken =
    typeof request.cookies?.[ACCESS_COOKIE] === 'string' ? request.cookies[ACCESS_COOKIE] : null;
  const refreshToken =
    typeof request.cookies?.[REFRESH_COOKIE] === 'string' ? request.cookies[REFRESH_COOKIE] : null;
  return {
    accessToken: accessToken?.trim() || null,
    refreshToken: refreshToken?.trim() || null
  };
}

export function readCsrfCookie(request: FastifyRequest): string | null {
  const value = request.cookies?.[CSRF_COOKIE];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}
