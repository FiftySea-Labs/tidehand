import { existsSync, mkdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { HostError } from '../../shared/host';
import {
  defaultBotWorkspacePath,
  defaultBotWorkspacesRoot,
  isDefaultBotWorkspace,
  sanitizeBotWorkspaceSegment,
} from '../policy/workspace-scope';

export { defaultBotWorkspacePath, defaultBotWorkspacesRoot, isDefaultBotWorkspace, sanitizeBotWorkspaceSegment };

/**
 * Ensures the BOT's default managed workspace (`<userAssetsRoot>/bots/<botId>`) exists on disk
 * and returns its canonical realpath. Reports `created: true` only when this call created the leaf directory itself.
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
