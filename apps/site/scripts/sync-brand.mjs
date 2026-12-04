#!/usr/bin/env node
/**
 * Copies authoritative TideHand brand masters from `design/` into `apps/site/public/brand/`
 * so the landing page never drifts from the single source of truth.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const siteDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(siteDir, '../..');
const outDir = path.join(siteDir, 'public/brand');

fs.mkdirSync(outDir, { recursive: true });

const copies = [
  ['design/brand/tidehand-mark-light.svg', 'mark-light.svg'],
  ['design/brand/tidehand-mark-dark.svg', 'mark-dark.svg'],
  ['design/brand/tidehand-icon-master.svg', 'icon-classic.svg'],
  ['design/brand/icons/porcelain.svg', 'icon-porcelain.svg'],
  ['design/brand/icons/abyssal.svg', 'icon-abyssal.svg'],
  ['design/brand/icons/coral.svg', 'icon-coral.svg'],
  ['design/brand/icons/copper.svg', 'icon-copper.svg'],
  ['design/brand/icons/glass.svg', 'icon-glass.svg'],
  ['design/brand/icons/blueprint.svg', 'icon-blueprint.svg'],
  ['design/store/social-preview.png', 'social-preview.png'],
  ['public/favicon.svg', 'favicon.svg'],
];

for (const [srcRel, destName] of copies) {
  const srcPath = path.join(repoRoot, srcRel);
  const destPath = path.join(outDir, destName);
  if (!fs.existsSync(srcPath)) {
    throw new Error(`Missing brand master asset: ${srcRel}`);
  }
  fs.copyFileSync(srcPath, destPath);
}

console.log(`Synced ${copies.length} TideHand brand assets into apps/site/public/brand/.`);
