import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const IMPORT_RE = /^@import\s+['"](\.[^'"]+)['"];\s*$/gm;

/**
 * Recursively expands relative `@import "./..."` directives in a renderer CSS
 * entry file so CSS contract tests stay resilient across modular stylesheet splits.
 */
export function readCssBundle(entryPath: string, seen = new Set<string>()): string {
  const abs = resolve(entryPath);
  if (seen.has(abs)) return '';
  seen.add(abs);
  const raw = readFileSync(abs, 'utf8');
  return raw.replace(IMPORT_RE, (_match, rel: string) => {
    const childPath = resolve(dirname(abs), rel);
    return readCssBundle(childPath, seen);
  });
}
