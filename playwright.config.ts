import { defineConfig, devices } from '@playwright/test';

const PORT = Number(process.env.E2E_PORT || 8791);
const BASE = `http://127.0.0.1:${PORT}`;

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: BASE,
    trace: 'on-first-retry'
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] }
    }
  ],
  webServer: {
    command: `npm run build && env -u SUPABASE_URL -u SUPABASE_PUBLISHABLE_KEY -u SUPABASE_SECRET_KEY -u DATABASE_URL -u DATABASE_URL_MIGRATE APP_ENV=test APP_BASE_URL=${BASE} NODE_ENV=test PORT=${PORT} EMAIL_DELIVERY_ENABLED=false LOG_LEVEL=error npm run start:v2`,
    url: `${BASE}/healthz`,
    reuseExistingServer: !process.env.CI,
    timeout: 180_000
  }
});
