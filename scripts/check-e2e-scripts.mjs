#!/usr/bin/env node
/**
 * Anti-rot static guard for Desktop E2E, UI Audit, and historical smoke scripts.
 *
 * Ensures standalone `.mjs` E2E scripts never silently rot even when not executed on
 * every Linux PR runner:
 *  1. Syntax-checks every `.mjs` script under `tests/`, `tests/e2e/`, and `tests/ui-audit/` via `node --check`.
 *  2. Verifies all relative ES module imports resolve to existing files on disk.
 *  3. Blocks retired Electron Forge binary paths (`out/TideHand-darwin-arm64`) in favor of
 *     `tests/e2e/resolve-app.mjs` (`dist/` / `out/main/index.cjs`).
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

const TARGET_DIRS = ['tests', 'tests/e2e', 'tests/ui-audit'];
const RETIRED_FORGE_PATH = 'out/TideHand-darwin-arm64';
const RELATIVE_IMPORT_RE =
  /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.\.?\/[^'"]+)['"]|import\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)/g;

const scripts = [];
for (const dir of TARGET_DIRS) {
  const fullDir = join(repoRoot, dir);
  if (!existsSync(fullDir)) continue;
  for (const entry of readdirSync(fullDir)) {
    const full = join(fullDir, entry);
    if (statSync(full).isFile() && entry.endsWith('.mjs')) {
      scripts.push(full);
    }
  }
}
scripts.sort();

if (scripts.length === 0) {
  console.error('ERROR: No E2E/smoke .mjs scripts found under tests/.');
  process.exit(1);
}

const errors = [];

for (const scriptPath of scripts) {
  const rel = relative(repoRoot, scriptPath).replaceAll('\\', '/');
  const syntax = spawnSync(process.execPath, ['--check', scriptPath], { encoding: 'utf8' });
  if (syntax.status !== 0) {
    errors.push(`[syntax] ${rel}: ${(syntax.stderr || syntax.stdout || 'parse error').trim()}`);
  }

  const content = readFileSync(scriptPath, 'utf8');
  if (content.includes(RETIRED_FORGE_PATH)) {
    errors.push(
      `[retired-path] ${rel}: references retired path "${RETIRED_FORGE_PATH}". Use resolvePackagedAppExecutable() from tests/e2e/resolve-app.mjs instead.`,
    );
  }

  for (const match of content.matchAll(RELATIVE_IMPORT_RE)) {
    const specifier = match[1] ?? match[2];
    if (!specifier) continue;
    const base = resolve(dirname(scriptPath), specifier);
    const candidates = [
      base,
      `${base}.mjs`,
      `${base}.js`,
      `${base}.ts`,
      join(base, 'index.mjs'),
      join(base, 'index.js'),
    ];
    if (!candidates.some((c) => existsSync(c))) {
      errors.push(`[broken-import] ${rel}: relative import "${specifier}" does not resolve to an existing file.`);
    }
  }
}

if (errors.length > 0) {
  console.error(`ERROR: E2E anti-rot check failed with ${errors.length} issue(s):`);
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log(
  `OK check:e2e: ${scripts.length} E2E/smoke scripts verified (syntax, relative imports, current dist/ path).`,
);
