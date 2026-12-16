import type { FastifyServerOptions } from 'fastify';
import { redactSecrets, type AppConfig } from '../../../../shared/src/index.js';
import { sanitizeLoggedUrl, sanitizeLogText } from './sanitize-log.js';

type LogStream = { write: (msg: string) => void };

export function buildLoggerOptions(
  config: AppConfig,
  stream?: LogStream
): FastifyServerOptions['logger'] {
  return {
    level: config.LOG_LEVEL,
    ...(stream ? { stream } : {}),
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["x-csrf-token"]',
        'body.password',
        'body.token',
        'body.tokenHash',
        'body.token_hash',
        'body.code',
        'body.apiKey',
        'body.SUPABASE_SECRET_KEY',
        'body.DATABASE_URL',
        'config.SUPABASE_SECRET_KEY',
        'config.DATABASE_URL',
        'config.SUPABASE_PUBLISHABLE_KEY',
        'config.BREVO_API_KEY'
      ],
      censor: '[REDACTED]'
    },
    serializers: {
      req(request) {
        return {
          method: request.method,
          url: sanitizeLoggedUrl(request.url),
          host: request.hostname,
          remoteAddress: request.ip,
          remotePort: request.socket?.remotePort
        };
      },
      err(error) {
        const message = sanitizeLogText(error?.message ?? 'Unknown error');
        const stackRaw = error?.stack ?? '';
        return {
          type: error?.name ?? 'Error',
          message,
          stack:
            config.APP_ENV === 'local' || config.APP_ENV === 'test' ? sanitizeLogText(stackRaw) : ''
        };
      },
      config(value) {
        return redactSecrets(value) as Record<string, unknown>;
      }
    }
  };
}
