import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const shimSourceCache = new Map<string, string>();

/**
 * Loads a standalone `.mjs` runtime shim asset for spawning isolated external
 * Node subprocesses (Claude Agent SDK worker, stdio MCP fallback bridge).
 * Works identically under `tsx` (reading from `src/main/models/shims/`) and
 * bundled Electron CJS builds (reading from `out/main/shims/`).
 */
export function loadModelShim(filename: string): string {
  const cached = shimSourceCache.get(filename);
  if (cached !== undefined) return cached;

  const baseDir = typeof __dirname === 'string' && __dirname ? __dirname : undefined;
  const candidates = [
    ...(baseDir
      ? [join(baseDir, filename), join(baseDir, 'shims', filename), join(baseDir, '..', 'shims', filename)]
      : []),
    resolve(process.cwd(), 'src/main/models/shims', filename),
    resolve(process.cwd(), 'out/main/shims', filename),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      const source = readFileSync(candidate, 'utf8');
      shimSourceCache.set(filename, source);
      return source;
    }
  }
  throw new Error(`Missing model runtime shim: ${filename}`);
}
