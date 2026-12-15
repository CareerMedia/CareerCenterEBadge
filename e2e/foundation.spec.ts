import { expect, test } from '@playwright/test';

test.describe('Phase 1 foundation', () => {
  test('healthz is live without platform ready claims', async ({ request }) => {
    const response = await request.get('/healthz');
    expect(response.ok()).toBeTruthy();
    const body = await response.json();
    expect(body.ok).toBe(true);
    expect(body.live).toBe(true);
    expect(body.scope).toBe('phase1-foundation');
    expect(body.ready).toBeUndefined();
  });

  test('readyz reports foundation readiness only', async ({ request }) => {
    const response = await request.get('/readyz');
    expect(response.ok()).toBeTruthy();
    const body = await response.json();
    expect(body.ready).toBe(true);
    expect(body.platformReady).toBe(false);
    expect(body.checks.credentialApis.status).toBe('not_required');
  });

  test('serves foundation home and client navigation', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: /V2 application foundation/i })).toBeVisible();
    await page.getByRole('link', { name: /Dev status/i }).click();
    await expect(page.getByRole('heading', { name: /Development status/i })).toBeVisible();
  });

  test('direct deep link and unknown route handling', async ({ page }) => {
    await page.goto('/dev/status');
    await expect(page.getByRole('heading', { name: /Development status/i })).toBeVisible();
    await page.goto('/no-such-phase1-route');
    await expect(page.getByRole('heading', { name: /Page not found/i })).toBeVisible();
  });

  test('unknown API route returns JSON error', async ({ request }) => {
    const response = await request.get('/api/missing');
    expect(response.status()).toBe(404);
    const body = await response.json();
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe('not_found');
  });

  test('foundation home has an accessible main landmark and heading', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('main')).toBeVisible();
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  });

  test('sensitive paths are not served', async ({ request }) => {
    expect((await request.get('/.env')).status()).toBe(404);
    expect((await request.get('/data/badges.json')).status()).toBe(404);
  });
});
