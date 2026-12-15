import type { FastifyServerOptions } from 'fastify';
import { redactSecrets, type AppConfig } from '../../../../shared/src/index.js';

export function buildLoggerOptions(config: AppConfig): FastifyServerOptions['logger'] {
  return {
    level: config.LOG_LEVEL,
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'body.password',
        'body.token',
        'body.apiKey',
        'body.SUPABASE_SECRET_KEY',
        'body.DATABASE_URL',
        'config.SUPABASE_SECRET_KEY',
        'config.DATABASE_URL',
        'config.SUPABASE_PUBLISHABLE_KEY'
      ],
      censor: '[REDACTED]'
    },
    serializers: {
      err(error) {
        return {
          type: error?.name ?? 'Error',
          message: error?.message ?? 'Unknown error',
          stack: config.APP_ENV === 'local' || config.APP_ENV === 'test' ? (error?.stack ?? '') : ''
        };
      },
      config(value) {
        return redactSecrets(value) as Record<string, unknown>;
      }
    }
  };
}
