import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export type BlockedGitStateReason = 'merge' | 'rebase' | 'cherry-pick' | 'revert' | 'conflict';

export interface GitSavepoint {
  repoRoot: string;
  refName: string;
  commit: string;
  tree: string;
  createdAt: number;
}

export interface GitTreeDiff {
  unifiedDiff: string;
  files: Array<{ path: string; status: 'added' | 'modified' | 'deleted'; additions: number; deletions: number }>;
}

const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;
const BLOCKED_MARKERS: ReadonlyArray<{ marker: string; reason: BlockedGitStateReason }> = [
  { marker: 'MERGE_HEAD', reason: 'merge' },
  { marker: 'REBASE_HEAD', reason: 'rebase' },
  { marker: 'rebase-merge', reason: 'rebase' },
  { marker: 'rebase-apply', reason: 'rebase' },
  { marker: 'CHERRY_PICK_HEAD', reason: 'cherry-pick' },
  { marker: 'REVERT_HEAD', reason: 'revert' },
];

function sanitizeRefSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'default';
}

function runGit(
  cwd: string,
  args: string[],
  extraEnv?: Record<string, string>,
): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
  });
}

/**
 * Resolves the Git repository root for a workspace directory, or undefined if not a Git repository.
 */
export function detectGitRepoRoot(workspacePath: string): string | undefined {
  try {
    const out = runGit(workspacePath, ['rev-parse', '--show-toplevel']).trim();
    return out ? resolve(out) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Checks whether the Git repository is in an in-progress merge, rebase, cherry-pick, revert, or conflicted state.
 * Automatic shadow savepoints must never run while these states are active.
 */
export function detectBlockedGitState(repoRoot: string): BlockedGitStateReason | undefined {
  try {
    for (const { marker, reason } of BLOCKED_MARKERS) {
      const resolved = runGit(repoRoot, ['rev-parse', '--git-path', marker]).trim();
      if (!resolved) continue;
      const fullPath = resolve(repoRoot, resolved);
      if (existsSync(fullPath)) return reason;
    }
    const status = runGit(repoRoot, ['status', '--porcelain=v1', '--untracked-files=no']);
    for (const line of status.split(/\r?\n/)) {
      if (line.length < 2) continue;
      const xy = line.slice(0, 2);
      if (xy.includes('U') || xy === 'AA' || xy === 'DD') return 'conflict';
    }
  } catch {
    return 'conflict';
  }
  return undefined;
}

function withIsolatedGitEnv<T>(
  repoRoot: string,
  fn: (env: Record<string, string>, hooksDir: string) => T,
): T {
  const scratch = mkdtempSync(join(tmpdir(), 'tidehand-git-savepoint-'));
  const indexPath = join(scratch, 'index');
  const hooksDir = join(scratch, 'hooks');
  try {
    const env: Record<string, string> = {
      GIT_INDEX_FILE: indexPath,
      GIT_AUTHOR_NAME: 'TideHand Savepoint',
      GIT_AUTHOR_EMAIL: 'savepoint@tidehand.local',
      GIT_COMMITTER_NAME: 'TideHand Savepoint',
      GIT_COMMITTER_EMAIL: 'savepoint@tidehand.local',
    };
    return fn(env, hooksDir);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function readRefCommit(repoRoot: string, refName: string): string | undefined {
  try {
    const sha = runGit(repoRoot, ['rev-parse', '--verify', '--quiet', refName]).trim();
    return sha || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Captures a hidden Git tree savepoint under `refs/tidehand/savepoints/<sessionId>` using an isolated
 * temporary index file and an empty hooks directory. Never modifies user HEAD, branch, index, or stash.
 */
export function createGitShadowSavepoint(
  workspacePath: string,
  sessionId: string,
  label: string,
): { savepoint?: GitSavepoint; blockedReason?: BlockedGitStateReason; notGit?: boolean } {
  const repoRoot = detectGitRepoRoot(workspacePath);
  if (!repoRoot) return { notGit: true };
  const blocked = detectBlockedGitState(repoRoot);
  if (blocked) return { blockedReason: blocked };

  const refName = `refs/tidehand/savepoints/${sanitizeRefSegment(sessionId)}`;
  try {
    return withIsolatedGitEnv(repoRoot, (env, hooksDir) => {
      const head = readRefCommit(repoRoot, 'HEAD');
      if (head) {
        runGit(repoRoot, ['-c', `core.hooksPath=${hooksDir}`, 'read-tree', head], env);
      }
      // Stage current working tree state into the temporary index only (respecting .gitignore).
      runGit(repoRoot, ['-c', `core.hooksPath=${hooksDir}`, 'add', '-A'], env);
      const tree = runGit(repoRoot, ['-c', `core.hooksPath=${hooksDir}`, 'write-tree'], env).trim();
      if (!tree) return { blockedReason: 'conflict' as const };

      const parent = readRefCommit(repoRoot, refName) ?? head;
      const commitArgs = ['-c', `core.hooksPath=${hooksDir}`, 'commit-tree', tree];
      if (parent) commitArgs.push('-p', parent);
      commitArgs.push('-m', `tidehand-savepoint: ${label}`);
      const commit = runGit(repoRoot, commitArgs, env).trim();
      runGit(repoRoot, ['-c', `core.hooksPath=${hooksDir}`, 'update-ref', refName, commit], env);

      return {
        savepoint: {
          repoRoot,
          refName,
          commit,
          tree,
          createdAt: Date.now(),
        },
      };
    });
  } catch {
    return { blockedReason: 'conflict' };
  }
}

/**
 * Computes a unified diff and per-file stats between two captured Git savepoint trees.
 */
export function diffGitSavepoints(before: GitSavepoint, after: GitSavepoint): GitTreeDiff {
  if (before.tree === after.tree) return { unifiedDiff: '', files: [] };
  const nameStatusRaw = runGit(before.repoRoot, ['diff', '--name-status', '--no-renames', before.tree, after.tree]);
  const numstatRaw = runGit(before.repoRoot, ['diff', '--numstat', '--no-renames', before.tree, after.tree]);
  const unifiedDiff = runGit(before.repoRoot, ['diff', '--unified=3', '--no-renames', before.tree, after.tree]);

  const statsByPath = new Map<string, { additions: number; deletions: number }>();
  for (const line of numstatRaw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [addRaw, delRaw, ...rest] = line.split('\t');
    const filePath = rest.join('\t');
    if (!filePath) continue;
    const additions = addRaw === '-' ? 0 : Number.parseInt(addRaw ?? '0', 10) || 0;
    const deletions = delRaw === '-' ? 0 : Number.parseInt(delRaw ?? '0', 10) || 0;
    statsByPath.set(filePath, { additions, deletions });
  }

  const files: GitTreeDiff['files'] = [];
  for (const line of nameStatusRaw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [code, ...rest] = line.split('\t');
    const filePath = rest.join('\t');
    if (!filePath) continue;
    const status: 'added' | 'modified' | 'deleted' =
      code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified';
    const stat = statsByPath.get(filePath) ?? { additions: 0, deletions: 0 };
    files.push({ path: filePath, status, additions: stat.additions, deletions: stat.deletions });
  }
  return { unifiedDiff, files };
}
