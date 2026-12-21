import { defineConfig } from 'vitest/config';
import { loadDotEnv } from './apps/api/src/config/load-dotenv.js';

loadDotEnv();
delete process.env.DATABASE_SSL_REJECT_UNAUTHORIZED;
delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;

export default defineConfig({
  test: {
    name: 'credentials-staging-integration',
    environment: 'node',
    include: ['apps/api/test/credentials.staging.test.ts'],
    fileParallelism: false,
    testTimeout: 180_000,
    hookTimeout: 240_000
  }
});
