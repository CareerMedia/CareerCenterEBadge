import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { AppError, type AppConfig } from '../../../../../shared/src/index.js';
import { clearCsrfCookie, readCsrfCookie, setCsrfCookie } from './cookies.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function issueCsrfToken(reply: FastifyReply, config: AppConfig): string {
  const token = randomBytes(32).toString('base64url');
  setCsrfCookie(reply, config, token);
  return token;
}

export function clearCsrf(reply: FastifyReply, config: AppConfig): void {
  clearCsrfCookie(reply, config);
}

function tokensEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

/**
 * Double-submit CSRF: cookie value must match x-csrf-token header.
 * Required for authenticated state-changing requests.
 */
export function assertCsrf(request: FastifyRequest): void {
  if (SAFE_METHODS.has(request.method.toUpperCase())) return;

  const cookieToken = readCsrfCookie(request);
  const headerRaw = request.headers['x-csrf-token'];
  const headerToken = typeof headerRaw === 'string' ? headerRaw.trim() : '';

  if (!cookieToken || !headerToken || !tokensEqual(cookieToken, headerToken)) {
    throw new AppError({
      message: 'CSRF validation failed.',
      statusCode: 403,
      code: 'forbidden',
      expose: true
    });
  }
}
