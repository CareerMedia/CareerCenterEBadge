import { defineConfig } from 'vitest/config';
import { loadDotEnv } from './apps/api/src/config/load-dotenv.js';

// Explicit gated suite only — hosted synthetic migration certification against
// the authoritative staging project. Regular `npm test` never runs it.
loadDotEnv();

// Hosted certification requires verified TLS. Never inherit a local insecure
// opt-out from developer .env into this suite.
delete process.env.DATABASE_SSL_REJECT_UNAUTHORIZED;
delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;

export default defineConfig({
  test: {
    name: 'migration-staging',
    environment: 'node',
    include: ['apps/api/test/migration.staging.test.ts'],
    fileParallelism: false,
    sequence: { concurrent: false },
    testTimeout: 180_000,
    hookTimeout: 180_000
  }
});
