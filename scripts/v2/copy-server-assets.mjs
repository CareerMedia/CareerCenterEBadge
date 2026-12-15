import fs from 'node:fs';
import path from 'node:path';

/**
 * After tsc emits to dist/, ensure the Vite web build is available at a stable
 * path that the compiled server can serve in production.
 */
const root = path.resolve(import.meta.dirname, '../..');
const webDist = path.join(root, 'apps/web/dist');
const target = path.join(root, 'dist/web');

if (!fs.existsSync(webDist)) {
  console.error('Missing apps/web/dist. Run build:web before build:api.');
  process.exit(1);
}

fs.rmSync(target, { recursive: true, force: true });
fs.mkdirSync(path.dirname(target), { recursive: true });
fs.cpSync(webDist, target, { recursive: true });
console.log(`Copied web assets to ${path.relative(root, target)}`);
