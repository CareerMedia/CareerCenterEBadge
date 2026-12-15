import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const outfile = path.join(root, 'dist/v2-server.cjs');
const webDist = path.join(root, 'apps/web/dist');
const webTarget = path.join(root, 'dist/web');

if (!fs.existsSync(path.join(webDist, 'index.html'))) {
  console.error('Missing apps/web/dist. Run build:web before build:api.');
  process.exit(1);
}

await esbuild.build({
  absWorkingDir: root,
  entryPoints: [path.join(root, 'apps/api/src/index.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  sourcemap: true,
  packages: 'external',
  logLevel: 'info'
});

fs.rmSync(webTarget, { recursive: true, force: true });
fs.mkdirSync(path.dirname(webTarget), { recursive: true });
fs.cpSync(webDist, webTarget, { recursive: true });
console.log(`Bundled API → ${path.relative(root, outfile)}`);
console.log(`Copied web assets → ${path.relative(root, webTarget)}`);
