/**
 * Capture Phase 3 UI screenshots with a synthetic staff session.
 * Does not print tokens/passwords. Run with .env loaded and API+web available.
 */
import { chromium } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const outDir = join(root, 'engineering/screenshots');
mkdirSync(outDir, { recursive: true });

const baseUrl = (process.env.APP_BASE_URL || 'http://127.0.0.1:8787').replace(/\/$/, '');
const suffix = `${Date.now()}`;
const email = `phase3.ui.${suffix}@example.invalid`;
const password = `Phase3-Ui-${suffix}-Aa1!`;

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

async function ensureSyntheticStaff() {
  const admin = createClient(requireEnv('SUPABASE_URL'), requireEnv('SUPABASE_SECRET_KEY'), {
    auth: { persistSession: false, autoRefreshToken: false }
  });
  const created = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true
  });
  if (created.error || !created.data.user) {
    throw new Error(created.error?.message || 'createUser failed');
  }
  const id = created.data.user.id;
  const profile = await admin.from('staff_profiles').upsert({
    id,
    email,
    display_name: 'Phase 3 UI Capture',
    status: 'active',
    is_active: true,
    activated_at: new Date().toISOString()
  });
  if (profile.error) throw new Error(profile.error.message);
  return { admin, id };
}

async function loginViaUi(page) {
  await page.goto(`${baseUrl}/login`);
  await page.getByLabel(/^Email$/i).fill(email);
  await page.getByLabel(/^Password$/i).fill(password);
  await page.getByRole('button', { name: /Sign in/i }).click();
  await page.waitForURL(/\/(staff|admin)/, { timeout: 30_000 });
}

async function shot(page, name) {
  const path = join(outDir, name);
  await page.screenshot({ path, fullPage: true });
  console.log('wrote', name);
}

async function main() {
  const { admin, id } = await ensureSyntheticStaff();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });

  try {
    await page.goto(`${baseUrl}/login`);
    await page.getByRole('heading', { name: /Welcome back/i }).waitFor();
    await shot(page, 'phase3-login.png');

    await page.goto(`${baseUrl}/auth/forgot-password`);
    await page.getByRole('heading', { name: /Reset your password/i }).waitFor();
    await shot(page, 'phase3-forgot-password.png');

    await page.goto(`${baseUrl}/auth/reset-password`);
    await page.waitForLoadState('domcontentloaded');
    await page.locator('body').waitFor();
    await shot(page, 'phase3-reset-password.png');

    await page.goto(`${baseUrl}/auth/accept-invite`);
    await page.waitForLoadState('domcontentloaded');
    await page.locator('body').waitFor();
    await shot(page, 'phase3-accept-invite.png');

    await loginViaUi(page);
    await page.goto(`${baseUrl}/staff`);
    await page.getByRole('heading', { name: /Welcome,/i }).waitFor({ timeout: 15_000 });
    await shot(page, 'phase3-staff-portal.png');

    await page.goto(`${baseUrl}/admin`);
    await page
      .getByRole('heading', { level: 2, name: /Admin Portal/i })
      .waitFor({ timeout: 15_000 });
    await shot(page, 'phase3-admin-portal.png');

    await page.goto(`${baseUrl}/admin/staff`);
    await page
      .getByRole('heading', { level: 2, name: /Staff accounts/i })
      .waitFor({ timeout: 15_000 });
    await page
      .getByText(/Loading staff accounts/i)
      .waitFor({ state: 'hidden', timeout: 30_000 })
      .catch(() => undefined);
    await page.waitForTimeout(500);
    await shot(page, 'phase3-staff-accounts.png');

    await page.getByRole('button', { name: /Invite staff/i }).click();
    await page.getByRole('dialog').waitFor({ timeout: 10_000 });
    await shot(page, 'phase3-invitation-dialog.png');
  } finally {
    await browser.close();
    await admin.from('staff_profiles').delete().eq('id', id);
    await admin.auth.admin.deleteUser(id);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
