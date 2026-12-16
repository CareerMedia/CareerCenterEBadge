import { defineConfig } from 'vitest/config';
import { loadDotEnv } from './apps/api/src/config/load-dotenv.js';

loadDotEnv();
delete process.env.DATABASE_SSL_REJECT_UNAUTHORIZED;
delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;

export default defineConfig({
  test: {
    name: 'auth-staging-integration',
    environment: 'node',
    include: ['apps/api/test/auth.staging.test.ts', 'apps/api/test/auth.ops.staging.test.ts'],
    testTimeout: 120_000,
    hookTimeout: 120_000
  }
});
