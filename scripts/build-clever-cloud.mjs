/**
 * Compiles the Clever Cloud sebuf gateway entry point into a single ESM bundle.
 *
 * Entry:  server/clever-cloud-entry.ts
 * Output: dist-server/sebuf-gateway.mjs
 *
 * Run: node scripts/build-clever-cloud.mjs
 * Or:  npm run build:clever-cloud (after Vite frontend build)
 */

import { build } from 'esbuild';
import { stat, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');

const entryPoint = path.join(projectRoot, 'server', 'clever-cloud-entry.ts');
const outDir = path.join(projectRoot, 'dist-server');
const outfile = path.join(outDir, 'sebuf-gateway.mjs');

try {
  await mkdir(outDir, { recursive: true });

  await build({
    entryPoints: [entryPoint],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    treeShaking: true,
    // ioredis is installed in node_modules and loaded at runtime
    external: ['ioredis'],
  });

  const { size } = await stat(outfile);
  const sizeKB = (size / 1024).toFixed(1);
  console.log(`build:clever-cloud  dist-server/sebuf-gateway.mjs  ${sizeKB} KB`);
} catch (err) {
  console.error('build:clever-cloud failed:', err.message);
  process.exit(1);
}
