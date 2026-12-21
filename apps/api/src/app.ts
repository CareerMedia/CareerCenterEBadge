import http from 'node:http';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import fs from 'node:fs';
import { AppError, toApiErrorBody, type AppConfig } from '../../../shared/src/index.js';
import { buildLoggerOptions } from './lib/logger-options.js';
import { registerAuthRoutes } from './modules/auth/routes.js';
import { registerCredentialRoutes } from './modules/credentials/routes.js';
import { registerStaffRoutes } from './modules/staff/routes.js';
import { registerErrorHandler, registerNotFoundHandler } from './plugins/error-handler.js';
import { registerHealthRoutes } from './routes/health.js';

export type BuildAppOptions = {
  config: AppConfig;
  /** Absolute path to Vite build output. Optional in pure API test mode. */
  webDistPath?: string;
  logger?: boolean;
  /** Test-only pino destination used to assert log sanitization. */
  loggerStream?: { write: (msg: string) => void };
};

function isBlockedSensitivePath(urlPath: string): boolean {
  const normalized = urlPath.split('?')[0]?.toLowerCase() || '/';
  return (
    normalized === '/.env' ||
    normalized.startsWith('/.env.') ||
    normalized.startsWith('/data/') ||
    normalized === '/data' ||
    normalized.startsWith('/private/') ||
    normalized.startsWith('/.git/') ||
    normalized.startsWith('/node_modules/')
  );
}

export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  const { config } = options;

  const trustProxy =
    config.TRUSTED_PROXY_HOPS > 0
      ? (_address: string, hop: number) => hop < config.TRUSTED_PROXY_HOPS
      : false;

  const logger =
    options.logger === false ? false : (buildLoggerOptions(config, options.loggerStream) ?? true);

  const app: FastifyInstance = Fastify({
    logger,
    requestIdHeader: 'x-request-id',
    genReqId: (req) => {
      const incoming = req.headers['x-request-id'];
      if (typeof incoming === 'string' && incoming.trim()) return incoming.trim();
      return crypto.randomUUID();
    },
    bodyLimit: config.BODY_LIMIT_BYTES,
    trustProxy,
    requestTimeout: config.REQUEST_TIMEOUT_MS,
    serverFactory: (handler) => http.createServer(handler)
  });

  await app.register(helmet, {
    global: true,
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false
  });

  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);

    const pathOnly = request.url.split('?')[0] || '/';
    if (isBlockedSensitivePath(pathOnly)) {
      return reply.status(404).send(
        toApiErrorBody(
          new AppError({
            message: 'Not found',
            statusCode: 404,
            code: 'not_found',
            expose: true
          }),
          String(request.id)
        )
      );
    }

    if (!config.enableDevRoutes && (pathOnly === '/dev' || pathOnly.startsWith('/dev/'))) {
      return reply.status(404).send(
        toApiErrorBody(
          new AppError({
            message: 'Development routes are disabled in this environment.',
            statusCode: 404,
            code: 'not_found',
            expose: true
          }),
          String(request.id)
        )
      );
    }
  });

  await app.register(cookie);
  await app.register(rateLimit, {
    global: false,
    max: 100,
    timeWindow: '1 minute'
  });

  await registerErrorHandler(app);
  await registerHealthRoutes(app, config);
  await registerAuthRoutes(app, config);
  await registerStaffRoutes(app, config);
  await registerCredentialRoutes(app, config);

  app.post('/api/public/issue', async (request, reply) => {
    return reply.status(501).send({
      ok: false,
      error: {
        code: 'not_implemented',
        message:
          'Credential issuance is not available on the V2 foundation. Use the legacy service until later-phase cutover.',
        requestId: String(request.id)
      }
    });
  });

  const resolvedWebDist =
    options.webDistPath ??
    (fs.existsSync(path.resolve(process.cwd(), 'dist/web/index.html'))
      ? path.resolve(process.cwd(), 'dist/web')
      : path.resolve(process.cwd(), 'apps/web/dist'));

  const spaAvailable =
    fs.existsSync(resolvedWebDist) && fs.existsSync(path.join(resolvedWebDist, 'index.html'));

  if (spaAvailable) {
    await app.register(fastifyStatic, {
      root: resolvedWebDist,
      prefix: '/',
      wildcard: false,
      decorateReply: true,
      // @fastify/static@11 default; keep explicit so sensitive dotfiles are never served.
      dotfiles: 'ignore'
    });
  }

  registerNotFoundHandler(app, { spa: spaAvailable });

  return app;
}
