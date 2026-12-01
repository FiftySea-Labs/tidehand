import { existsSync, mkdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { HostError } from '../../shared/host';

const BOT_WORKSPACES_DIR = 'bots';
const SAFE_SEGMENT = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/u;

/**
 * Returns the default root directory holding per-BOT default workspaces (`<dataRoot>/bots`).
 */
export function defaultBotWorkspacesRoot(dataRoot: string): string {
  return join(dataRoot, BOT_WORKSPACES_DIR);
}

/**
 * Validates that a BOT ID is safe to use as a single path segment without traversal.
 */
export function sanitizeBotWorkspaceSegment(botId: string): string {
  const trimmed = botId.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' || !SAFE_SEGMENT.test(trimmed)) {
    throw new HostError('INVALID_FIELD', { field: 'botId' });
  }
  return trimmed;
}

/**
 * Computes the default workspace path `<dataRoot>/bots/<botId>` for a BOT.
 */
export function defaultBotWorkspacePath(dataRoot: string, botId: string): string {
  return join(defaultBotWorkspacesRoot(dataRoot), sanitizeBotWorkspaceSegment(botId));
}

/**
 * Ensures `<dataRoot>/bots/<botId>` exists on disk and returns its canonical realpath.
 * Reports `created: true` only when this call created the leaf directory itself.
 */
export function ensureDefaultBotWorkspace(dataRoot: string, botId: string): { path: string; created: boolean } {
  const rootDir = defaultBotWorkspacesRoot(dataRoot);
  mkdirSync(rootDir, { recursive: true, mode: 0o700 });
  const target = defaultBotWorkspacePath(dataRoot, botId);
  const existed = existsSync(target);
  if (existed) {
    const resolved = realpathSync(target);
    if (!statSync(resolved).isDirectory()) throw new HostError('INVALID_DIRECTORY');
    return { path: resolved, created: false };
  }
  mkdirSync(target, { recursive: true, mode: 0o700 });
  return { path: realpathSync(target), created: true };
}

/**
 * Best-effort cleanup of a newly provisioned empty default directory if DB persistence fails.
 */
export function rollbackCreatedBotWorkspace(dirPath: string): void {
  try {
    rmSync(dirPath, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors during rollback.
  }
}

/**
 * Checks whether `candidatePath` points to this BOT's default workspace path.
 */
export function isDefaultBotWorkspace(dataRoot: string, botId: string, candidatePath?: string): boolean {
  if (!candidatePath) return false;
  try {
    const expectedRaw = defaultBotWorkspacePath(dataRoot, botId);
    const normalize = (p: string) => {
      try {
        return realpathSync(p);
      } catch {
        try {
          return join(realpathSync(dirname(p)), basename(p));
        } catch {
          return resolve(p);
        }
      }
    };
    return normalize(expectedRaw) === normalize(candidatePath);
  } catch {
    return false;
  }
}
