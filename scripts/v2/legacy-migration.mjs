#!/usr/bin/env node
/**
 * Phase 4 legacy V1 → V2 migration CLI (staging/synthetic only in Phase 4).
 *
 * Usage:
 *   npm run migrate:legacy -- help
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const runner = path.join(root, 'scripts/v2/legacy-migration-runner.ts');
const tsxCli = path.join(root, 'node_modules/tsx/dist/cli.mjs');

if (!fs.existsSync(tsxCli)) {
  console.error('Blocked: tsx is required to run the legacy migration runner.');
  process.exit(2);
}

const result = spawnSync(process.execPath, [tsxCli, runner, ...process.argv.slice(2)], {
  cwd: root,
  stdio: 'inherit',
  env: process.env
});

process.exit(result.status ?? 1);
