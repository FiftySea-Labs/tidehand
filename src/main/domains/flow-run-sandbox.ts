/**
 * Isolated per-run output directory helpers for Flows without an explicit
 * writable `workspacePath`. Files written here can be attached via `attach_file`
 * and are cleaned up once `flows.settle` persists staged deliverables.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, extname, join, relative, resolve } from 'node:path';
import { within } from './skills';
import { isSensitiveWorkspacePath } from './turn-changes';

const SAFE_RUN_ID_RE = /^[A-Za-z0-9._-]+$/;
const FALLBACK_MAX_FILES = 5;
const FALLBACK_MAX_BYTES = 25 * 1024 * 1024;
const FALLBACK_MAX_DEPTH = 3;
const FALLBACK_IGNORED_EXTS = new Set(['.tmp', '.temp', '.log', '.lock', '.bak', '.swp', '.part']);
const FALLBACK_IGNORED_DIRS = new Set(['node_modules', '.git', '__pycache__', 'tmp', 'temp', '.preview', '.previews']);

export interface CollectedFlowOutputFile {
  name: string;
  bytes: Buffer;
  sha256: string;
}

/**
 * Collects unattached deliverable files written into `<dataRoot>/flow-runs/<runId>/output`
 * before the sandbox is torn down on settle. Enforces strict confinement, sensitive-path
 * blocking, size/count caps, and SHA-256 deduplication against already-staged attachments.
 */
export function collectFallbackFlowRunOutputs(
  outputDir: string | undefined,
  existingSha256s: ReadonlySet<string>,
  maxFiles = FALLBACK_MAX_FILES,
): CollectedFlowOutputFile[] {
  if (!outputDir || !existsSync(outputDir) || maxFiles <= 0) return [];
  let realRoot: string;
  try {
    realRoot = realpathSync(outputDir);
    if (!statSync(realRoot).isDirectory()) return [];
  } catch {
    return [];
  }

  const collected: CollectedFlowOutputFile[] = [];
  const seenHashes = new Set<string>(existingSha256s);

  const walk = (dir: string, depth: number) => {
    if (depth > FALLBACK_MAX_DEPTH || collected.length >= maxFiles) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (collected.length >= maxFiles) break;
      if (!entry.name || entry.name.startsWith('.')) continue;
      const candidate = join(dir, entry.name);
      let real: string;
      let info;
      try {
        real = realpathSync(candidate);
        if (!within(realRoot, real)) continue;
        info = statSync(real);
      } catch {
        continue;
      }
      const rel = relative(realRoot, real).replace(/\\/g, '/');
      if (!rel || rel.startsWith('..') || isSensitiveWorkspacePath(rel)) continue;
      const segments = rel.split('/');
      if (segments.some((seg) => !seg || seg.startsWith('.') || FALLBACK_IGNORED_DIRS.has(seg.toLowerCase()))) {
        continue;
      }
      if (info.isDirectory()) {
        if (!FALLBACK_IGNORED_DIRS.has(entry.name.toLowerCase())) {
          walk(real, depth + 1);
        }
        continue;
      }
      if (!info.isFile()) continue;
      if (info.size <= 0 || info.size > FALLBACK_MAX_BYTES) continue;
      const realName = basename(real);
      const ext = extname(realName).toLowerCase();
      if (FALLBACK_IGNORED_EXTS.has(ext) || FALLBACK_IGNORED_EXTS.has(extname(entry.name).toLowerCase())) continue;
      try {
        const bytes = readFileSync(real);
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        if (seenHashes.has(sha256)) continue;
        seenHashes.add(sha256);
        collected.push({ name: realName, bytes, sha256 });
      } catch {
        // Skip unreadable transient files.
      }
    }
  };

  walk(realRoot, 0);
  return collected;
}

/**
 * Allocates an isolated per-run output directory `<dataRoot>/flow-runs/<runId>/output`.
 */
export function allocateFlowRunOutputDir(dataRoot: string | undefined, runId: string): string | undefined {
  if (!dataRoot || !SAFE_RUN_ID_RE.test(runId)) return undefined;
  const base = join(dataRoot, 'flow-runs');
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const realBase = realpathSync(base);
  const runRoot = resolve(realBase, runId);
  if (!within(realBase, runRoot) || runRoot === realBase) return undefined;
  const outputDir = join(runRoot, 'output');
  mkdirSync(outputDir, { recursive: true, mode: 0o700 });
  return realpathSync(outputDir);
}

/**
 * Best-effort removal of `<dataRoot>/flow-runs/<runId>` after deliverables are persisted.
 */
export function cleanupFlowRunOutputDir(dataRoot: string | undefined, runId: string): void {
  if (!dataRoot || !SAFE_RUN_ID_RE.test(runId)) return;
  try {
    const base = realpathSync(join(dataRoot, 'flow-runs'));
    const runRoot = resolve(base, runId);
    if (!within(base, runRoot) || runRoot === base) return;
    rmSync(runRoot, { recursive: true, force: true });
  } catch {
    // Ignore missing or already cleaned directories.
  }
}
