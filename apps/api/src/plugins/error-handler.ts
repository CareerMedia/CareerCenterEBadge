import type { FastifyInstance } from 'fastify';
import { AppError, toApiErrorBody } from '../../../../shared/src/index.js';
import { sanitizeLoggedUrl, sanitizeLogText } from '../lib/sanitize-log.js';

export async function registerErrorHandler(app: FastifyInstance): Promise<void> {
  app.setErrorHandler((error, request, reply) => {
    const requestId = request.id;

    if (error instanceof AppError) {
      if (!error.expose || error.statusCode >= 500) {
        request.log.error({ err: error, requestId }, 'Application error');
      } else {
        request.log.warn({ err: error, requestId }, 'Handled application error');
      }
      return reply.status(error.statusCode).send(toApiErrorBody(error, String(requestId)));
    }

    const statusCode =
      typeof error === 'object' &&
      error &&
      'statusCode' in error &&
      typeof (error as { statusCode?: unknown }).statusCode === 'number'
        ? (error as { statusCode: number }).statusCode
        : 500;

    if (statusCode >= 500) {
      request.log.error({ err: error, requestId }, 'Unhandled error');
      return reply.status(500).send(
        toApiErrorBody(
          new AppError({
            message: 'An unexpected error occurred.',
            statusCode: 500,
            code: 'internal_error',
            expose: false
          }),
          String(requestId)
        )
      );
    }

    const message =
      typeof error === 'object' &&
      error &&
      'message' in error &&
      typeof (error as { message?: unknown }).message === 'string'
        ? sanitizeLogText((error as { message: string }).message)
        : 'Bad request';

    return reply.status(statusCode).send(
      toApiErrorBody(
        new AppError({
          message,
          statusCode,
          code: statusCode === 404 ? 'not_found' : 'bad_request',
          expose: true
        }),
        String(requestId)
      )
    );
  });
}

export function registerNotFoundHandler(app: FastifyInstance, options: { spa: boolean }): void {
  app.setNotFoundHandler((request, reply) => {
    const pathOnly = sanitizeLoggedUrl(request.url);
    const isApi =
      pathOnly.startsWith('/api/') ||
      pathOnly.startsWith('/healthz') ||
      pathOnly.startsWith('/readyz');

    if (isApi || !options.spa || (request.method !== 'GET' && request.method !== 'HEAD')) {
      return reply.status(404).send(
        toApiErrorBody(
          new AppError({
            message: isApi ? `API route not found: ${request.method} ${pathOnly}` : 'Not found',
            statusCode: 404,
            code: 'not_found',
            expose: true
          }),
          String(request.id)
        )
      );
    }

    return reply.sendFile('index.html');
  });
}
