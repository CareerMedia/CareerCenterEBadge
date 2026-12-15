import { defineConfig } from 'vitest/config';
import { loadDotEnv } from './apps/api/src/config/load-dotenv.js';

// Explicit gated suite only — loads local .env for hosted staging credentials.
// Regular `npm test` does not use this config and never inherits .env silently.
loadDotEnv();

// Hosted certification requires verified TLS. Never inherit a local insecure
// opt-out from developer .env into this suite.
delete process.env.DATABASE_SSL_REJECT_UNAUTHORIZED;
delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;

export default defineConfig({
  test: {
    name: 'staging-integration',
    environment: 'node',
    include: ['apps/api/test/staging.integration.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000
  }
});
