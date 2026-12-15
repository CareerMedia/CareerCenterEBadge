#!/usr/bin/env node
/**
 * Isolated V1 regression smoke for Phase 1.1.
 * Copies the working tree into a temp workspace with synthetic passwords.
 * Never uses production credentials or the badge-data branch.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PORT = 18787;
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN_PASSWORD = 'v1-regression-admin';
const PUBLIC_PASSWORD = 'v1-regression-public';

function copyEssential(srcRoot, destRoot) {
  const entries = [
    'package.json',
    'package-lock.json',
    '.node-version',
    'server.js',
    'build-site.js',
    'lib',
    'admin',
    'docs',
    'data',
    'scripts'
  ];
  for (const entry of entries) {
    const from = path.join(srcRoot, entry);
    const to = path.join(destRoot, entry);
    if (!fs.existsSync(from)) continue;
    fs.cpSync(from, to, { recursive: true });
  }
}

async function waitForHealth(timeoutMs = 60000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const response = await fetch(`${BASE}/healthz`);
      if (response.ok) return response.json();
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('Timed out waiting for V1 /healthz');
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ebadge-v1-regression-'));
  console.log(`V1 regression workspace: ${tmp}`);
  copyEssential(root, tmp);

  // Ensure seed-like empty badges; do not touch the original repo data after copy.
  fs.writeFileSync(path.join(tmp, 'data', 'badges.json'), '[]\n');

  await new Promise((resolve, reject) => {
    const install = spawn('npm', ['ci', '--ignore-scripts'], {
      cwd: tmp,
      stdio: 'inherit',
      env: process.env
    });
    install.on('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`npm ci failed: ${code}`))
    );
  });

  const child = spawn(process.execPath, ['--max-old-space-size=384', 'server.js'], {
    cwd: tmp,
    env: {
      ...process.env,
      PORT: String(PORT),
      ADMIN_PASSWORD,
      PUBLIC_PASSWORD,
      // Ensure no sync/email side effects
      GITHUB_TOKEN: '',
      GITHUB_REPO: '',
      BREVO_API_KEY: '',
      SENDINBLUE_API_KEY: ''
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    output += chunk.toString();
  });

  const failures = [];
  try {
    const health = await waitForHealth();
    if (!health.ok) failures.push('healthz ok=false');
    console.log('PASS  V1 /healthz');

    const access = await fetch(`${BASE}/access`);
    const accessHtml = await access.text();
    if (!access.ok || !/Protected access|password/i.test(accessHtml)) {
      failures.push('public access gate page unexpected');
    } else {
      console.log('PASS  V1 /access password gate');
    }

    const login = await fetch(`${BASE}/admin/login`);
    const loginHtml = await login.text();
    if (!login.ok || !/Admin login|password/i.test(loginHtml)) {
      failures.push('admin login page unexpected');
    } else {
      console.log('PASS  V1 /admin/login');
    }

    const css = await fetch(`${BASE}/admin-static/admin.css`);
    if (!css.ok) failures.push('admin.css missing');
    else console.log('PASS  V1 admin static asset');

    const publicCss = await fetch(`${BASE}/assets/public.css`);
    if (!publicCss.ok) failures.push('public.css missing');
    else console.log('PASS  V1 public static asset');

    // Confirm package start script still points at V1
    const pkg = JSON.parse(fs.readFileSync(path.join(tmp, 'package.json'), 'utf8'));
    if (pkg.scripts?.start !== 'node --max-old-space-size=384 server.js') {
      failures.push(`npm start script unexpected: ${pkg.scripts?.start}`);
    } else {
      console.log('PASS  npm start contract is V1 server.js');
    }
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 1000));
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // Repo-side static check: V2 must not import legacy sync/mail modules.
  const v2Sources = [
    path.join(root, 'apps/api/src'),
    path.join(root, 'shared/src'),
    path.join(root, 'apps/web/src')
  ];
  for (const dir of v2Sources) {
    const files = fs
      .readdirSync(dir, { recursive: true })
      .filter((f) => /\.(ts|tsx|js)$/.test(String(f)));
    for (const file of files) {
      const content = fs.readFileSync(path.join(dir, String(file)), 'utf8');
      if (
        content.includes('lib/github-sync') ||
        content.includes('lib/brevo-mailer') ||
        content.includes("from '../../../server") ||
        content.includes('require("./server')
      ) {
        failures.push(`V2 imports legacy module via ${dir}/${file}`);
      }
    }
  }
  console.log('PASS  V2 sources do not import legacy sync/email/server');

  if (failures.length) {
    console.error('V1 regression failures:\n' + failures.map((f) => `- ${f}`).join('\n'));
    console.error('Server output (truncated):\n' + output.slice(-4000));
    process.exit(1);
  }

  console.log('V1 regression smoke completed successfully.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
