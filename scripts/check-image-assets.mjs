#!/usr/bin/env node
/**
 * Guardrail preventing stray image or icon files from being committed outside
 * TideHand's sanctioned design and platform asset directories.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const ALLOWED_DIRECTORIES = [
  'design/',
  'build/icons/',
  'build/dmg-background',
  'public/',
  'src/renderer/assets/',
  'apps/mobile/assets/',
  'apps/mobile/ios/TideHand/Images.xcassets/',
  'apps/site/public/',
  'apps/site/src/assets/',
];

const IMAGE_FILE = /\.(avif|bmp|gif|heic|icns|ico|jpe?g|mov|mp4|png|svg|tiff?|webm|webp)$/i;

const result = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
  cwd: repoRoot,
  encoding: 'utf8',
});
if (result.status !== 0) {
  console.error(`git ls-files failed: ${result.stderr}`);
  process.exit(1);
}

const candidates = Array.from(new Set(result.stdout.split('\0').filter(Boolean))).filter((filePath) =>
  fs.existsSync(path.join(repoRoot, filePath)),
);
const misplaced = candidates
  .filter((filePath) => IMAGE_FILE.test(filePath))
  .filter((filePath) => !ALLOWED_DIRECTORIES.some((prefix) => filePath.startsWith(prefix)));

if (misplaced.length > 0) {
  console.error(
    [
      'Found image/icon files outside the sanctioned TideHand asset directories:',
      ...misplaced.map((p) => `  - ${p}`),
      'Place design masters under `design/` and run `pnpm sync:assets`, or update `scripts/check-image-assets.mjs`.',
    ].join('\n'),
  );
  process.exit(1);
}

console.log(`OK image asset paths: all tracked media files reside in sanctioned directories.`);
