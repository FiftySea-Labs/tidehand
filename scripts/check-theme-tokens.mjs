/**
 * Static design-token guard for TideHand renderer stylesheets and TSX files.
 *
 * Ensures no raw color literals (#hex, rgb(), rgba(), hsl(), hsla()) leak into
 * feature stylesheets or components outside `src/renderer/theme/tokens.css`.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const root = resolve(process.cwd(), 'src/renderer');
const ALLOWED_FILES = new Set(['theme/tokens.css']);
const COLOR_LITERAL_RE = /#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\(/g;

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const info = statSync(full);
    if (info.isDirectory()) walk(full, out);
    else if (full.endsWith('.css') || full.endsWith('.tsx')) out.push(full);
  }
  return out;
}

const violations = [];

for (const file of walk(root)) {
  const rel = relative(root, file).replace(/\\/g, '/');
  if (ALLOWED_FILES.has(rel)) continue;
  const lines = readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, index) => {
    const stripped = line.replace(/\/\*.*?\*\//g, '').replace(/\/\/.*$/, '');
    // Ignore URL hash fragments like href="#/settings" or SVG url(#id)
    const cleaned = stripped
      .replace(/href\s*=\s*["']#[^"']*["']/g, '')
      .replace(/url\(\s*["']?#[^"')]*["']?\s*\)/g, '');
    const matches = cleaned.match(COLOR_LITERAL_RE);
    if (matches) {
      violations.push(`src/renderer/${rel}:${index + 1}: ${matches.join(', ')}`);
    }
  });
}

if (violations.length > 0) {
  console.error('Raw color literals found outside src/renderer/theme/tokens.css:');
  for (const item of violations) console.error(`  - ${item}`);
  process.exit(1);
}

console.log('Theme token check passed (0 raw color literals outside theme/tokens.css).');
