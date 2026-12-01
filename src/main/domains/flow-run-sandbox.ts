/**
 * Isolated per-run output directory helpers for Flows without an explicit
 * writable `workspacePath`. Files written here can be attached via `attach_file`
 * and are cleaned up once `flows.settle` persists staged deliverables.
 */

import { mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { within } from './skills';

const SAFE_RUN_ID_RE = /^[A-Za-z0-9._-]+$/;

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
