#!/usr/bin/env node
/**
 * Guarded Phase 3 staff bootstrap (staging only).
 *
 * Required env:
 *   BOOTSTRAP_STAFF_EMAIL
 *   BOOTSTRAP_STAFF_PASSWORD   (min 12 chars; never logged)
 *   BOOTSTRAP_STAFF_DISPLAY_NAME
 *   BOOTSTRAP_STAFF_CONFIRM=CREATE_STAGING_STAFF
 *
 * Does not send email. Does not target production.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const runner = path.join(root, 'scripts/v2/bootstrap-staff-runner.ts');
const result = spawnSync(process.execPath, ['--import', 'tsx', runner, ...process.argv.slice(2)], {
  stdio: 'inherit',
  cwd: root,
  env: process.env
});
process.exit(result.status ?? 1);
