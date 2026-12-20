#!/usr/bin/env node
/**
 * Static validator for TideHand Mobile Maestro E2E & visual regression flows (P2-4).
 * Ensures every YAML flow has an appId header, valid separator, non-empty commands,
 * and every referenced `id: "..."` maps to a real `testID` in `apps/mobile/{app,src}`.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const mobileRoot = resolve(__dirname, '..');
const maestroDir = join(mobileRoot, 'e2e', 'maestro');

function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walkFiles(full, out);
    else if (/\.(tsx?|jsx?)$/.test(entry)) out.push(full);
  }
  return out;
}

const sourceFiles = [...walkFiles(join(mobileRoot, 'app')), ...walkFiles(join(mobileRoot, 'src'))];
const staticTestIds = new Set();
const staticTestIdPrefixes = new Set();
const dynamicPrefixes = [];
const dynamicSuffixes = new Set();

for (const file of sourceFiles) {
  const src = readFileSync(file, 'utf8');
  for (const m of src.matchAll(/testID="([^"]+)"/g)) {
    staticTestIds.add(m[1]);
  }
  for (const m of src.matchAll(/\btestID:\s*['"]([^'"]+)['"]/g)) {
    staticTestIds.add(m[1]);
  }
  for (const m of src.matchAll(/testIDPrefix="([^"]+)"/g)) {
    staticTestIdPrefixes.add(m[1]);
  }
  for (const m of src.matchAll(/testID=\{`([^`$]+)\$\{[^}]+\}`\}/g)) {
    dynamicPrefixes.push(m[1]);
  }
  for (const m of src.matchAll(/testID=\{[^}]*`\$\{[^}]+\}(\.[A-Za-z0-9_.-]+)`/g)) {
    dynamicSuffixes.add(m[1]);
  }
}

function isKnownTestId(id) {
  if (staticTestIds.has(id)) return true;
  if (dynamicPrefixes.some((prefix) => id.startsWith(prefix))) return true;
  for (const suffix of dynamicSuffixes) {
    if (!id.endsWith(suffix)) continue;
    const base = id.slice(0, -suffix.length);
    if (staticTestIds.has(base) || staticTestIdPrefixes.has(base)) {
      return true;
    }
  }
  return false;
}

const yamlFiles = readdirSync(maestroDir)
  .filter((f) => f.endsWith('.yaml') || f.endsWith('.yml'))
  .sort();

if (yamlFiles.length === 0) {
  console.error('ERROR: No Maestro flow files found in e2e/maestro/');
  process.exit(1);
}

let errors = 0;
let checkedIds = 0;

for (const file of yamlFiles) {
  const full = join(maestroDir, file);
  const content = readFileSync(full, 'utf8');
  if (!/^appId:\s+\S+/m.test(content)) {
    console.error(`ERROR [${file}]: missing appId header`);
    errors += 1;
  }
  if (!/\n---\n/.test(content)) {
    console.error(`ERROR [${file}]: missing YAML document separator (---)`);
    errors += 1;
  }
  const ids = [...content.matchAll(/^\s*id:\s*"([^"]+)"/gm)].map((m) => m[1]);
  if (ids.length === 0) {
    console.error(`ERROR [${file}]: flow references no element IDs`);
    errors += 1;
  }
  for (const id of ids) {
    checkedIds += 1;
    if (!isKnownTestId(id)) {
      console.error(`ERROR [${file}]: referenced testID "${id}" not found in apps/mobile/{app,src}`);
      errors += 1;
    }
  }
}

if (errors > 0) {
  process.exit(1);
}

console.log(`OK maestro flows: ${yamlFiles.length} flows validated, ${checkedIds} testID references verified.`);
