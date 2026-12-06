/**
 * Static design-token guard for TideHand Desktop renderer stylesheets/TSX and
 * TideHand Mobile TS/TSX source files.
 *
 * Ensures no raw color literals (#hex, rgb(), rgba(), hsl(), hsla()) leak into
 * feature stylesheets or components outside `src/renderer/theme/tokens.css`
 * (Desktop) and `apps/mobile/src/theme/**` (Mobile).
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const COLOR_LITERAL_RE = /#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\(/g;

function walk(dir, extensions, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '__tests__') continue;
    const full = join(dir, entry);
    const info = statSync(full);
    if (info.isDirectory()) {
      walk(full, extensions, out);
    } else if (extensions.some((ext) => full.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

const violations = [];

function stripLineComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
    } else if (ch === '/' && line[i + 1] === '/') {
      return line.slice(0, i);
    }
  }
  return line;
}

function scanFile(file, displayPath) {
  const lines = readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, index) => {
    const stripped = stripLineComment(line.replace(/\/\*.*?\*\//g, ''));
    // Ignore URL hash fragments like href="#/settings" or SVG url(#id)
    const cleaned = stripped.replace(/href\s*=\s*["']#[^"']*["']/g, '').replace(/url\(\s*["']?#[^"')]*["']?\s*\)/g, '');
    const matches = cleaned.match(COLOR_LITERAL_RE);
    if (matches) {
      violations.push(`${displayPath}:${index + 1}: ${matches.join(', ')}`);
    }
  });
}

// 1. Desktop renderer stylesheets & TSX
const desktopRoot = resolve(process.cwd(), 'src/renderer');
const DESKTOP_ALLOWED = new Set(['theme/tokens.css']);
for (const file of walk(desktopRoot, ['.css', '.tsx'])) {
  const rel = relative(desktopRoot, file).replace(/\\/g, '/');
  if (DESKTOP_ALLOWED.has(rel)) continue;
  scanFile(file, `src/renderer/${rel}`);
}

// 2. Mobile app & src TypeScript/TSX (excluding authoritative theme tokens and unit tests)
const mobileRoot = resolve(process.cwd(), 'apps/mobile');
for (const sub of ['src', 'app']) {
  for (const file of walk(join(mobileRoot, sub), ['.ts', '.tsx'])) {
    const rel = relative(mobileRoot, file).replace(/\\/g, '/');
    if (rel.startsWith('src/theme/')) continue;
    if (
      rel.endsWith('.test.ts') ||
      rel.endsWith('.test.tsx') ||
      rel.endsWith('.spec.ts') ||
      rel.endsWith('.spec.tsx')
    ) {
      continue;
    }
    scanFile(file, `apps/mobile/${rel}`);
  }
}

if (violations.length > 0) {
  console.error('Raw color literals found outside theme token modules:');
  for (const item of violations) console.error(`  - ${item}`);
  process.exit(1);
}

console.log(
  'Theme token check passed (0 raw color literals outside src/renderer/theme/tokens.css and apps/mobile/src/theme/).',
);
