#!/usr/bin/env node
/**
 * Guarded Phase 2 migration runner for the authoritative staging project only.
 * Never targets production. Does not print connection strings or secrets.
 *
 * Usage:
 *   npm run db:migrate:staging
 *   npm run db:migrate:staging:dry-run
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const runner = path.join(root, 'scripts/v2/migrate-staging-runner.ts');
const tsxCli = path.join(root, 'node_modules/tsx/dist/cli.mjs');

if (!fs.existsSync(tsxCli)) {
  console.error('Blocked: tsx is required to run the guarded migration runner.');
  process.exit(2);
}

const result = spawnSync(process.execPath, [tsxCli, runner, ...process.argv.slice(2)], {
  cwd: root,
  stdio: 'inherit',
  env: process.env
});

process.exit(result.status ?? 1);
