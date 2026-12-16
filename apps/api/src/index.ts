import fs from 'node:fs';
import path from 'node:path';
import closeWithGrace from 'close-with-grace';
import { parseAppConfig } from '../../../shared/src/index.js';
import { loadDotEnv } from './config/load-dotenv.js';
import { closeSharedPgPool } from './infra/supabase/pool.js';
import { buildApp } from './app.js';
import { sanitizeLogText } from './lib/sanitize-log.js';

function fsExists(candidate: string): boolean {
  return fs.existsSync(path.join(candidate, 'index.html'));
}

async function main(): Promise<void> {
  loadDotEnv();

  const config = parseAppConfig(process.env);
  const webDistCandidates = [
    path.resolve(process.cwd(), 'dist/web'),
    path.resolve(process.cwd(), 'apps/web/dist')
  ];
  const webDistPath =
    webDistCandidates.find((candidate) => fsExists(candidate)) ?? webDistCandidates[0]!;

  const app = await buildApp({ config, webDistPath });

  await app.listen({ port: config.PORT, host: config.HOST });
  app.log.info(
    {
      appEnv: config.APP_ENV,
      port: config.PORT,
      phase: 3,
      supabaseConfigured: config.supabaseConfigured,
      emailDeliveryAllowed: config.emailDeliveryAllowed
    },
    'V2 foundation listening'
  );

  closeWithGrace({ delay: 10_000 }, async ({ err, signal }) => {
    if (err) {
      app.log.error({ err }, 'Server closing due to error');
    } else {
      app.log.info({ signal }, 'Graceful shutdown started');
    }
    await app.close();
    await closeSharedPgPool().catch(() => undefined);
  });
}

main().catch((error) => {
  console.error(
    'Fatal startup error:',
    sanitizeLogText(error instanceof Error ? error.message : String(error))
  );
  process.exit(1);
});
