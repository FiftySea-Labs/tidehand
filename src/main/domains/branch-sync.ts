import { execFileSync } from 'node:child_process';
import { HostError } from '../../shared/host';
import { buildStaticSafeGitArgs } from './git-savepoints';

const GIT_TIMEOUT_MS = 15_000;
const MAX_REPORTED_CONFLICTS = 6;
const MAX_SAFE_REBASE_REMOTE_FILES = 200;

export interface BranchSyncPreflightResult {
  canCleanMerge: boolean;
  ahead: number;
  behind: number;
  conflictFiles: string[];
  reason?: string;
}

export interface BranchSyncResult {
  synced: boolean;
  strategy: 'fast_forward' | 'rebase' | 'up_to_date';
  previousHead: string;
  newHead: string;
  conflictFiles?: string[];
}

function runGit(cwd: string, args: string[], timeoutMs = GIT_TIMEOUT_MS): string {
  return execFileSync('git', [...buildStaticSafeGitArgs(), ...args], {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function assertRef(ref: string, field: string): string {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith('-') || !/^[a-zA-Z0-9._/@^~-]+$/.test(trimmed)) {
    throw new HostError('INVALID_FIELD', { field });
  }
  return trimmed;
}

/**
 * Zero-mutation, zero-token conflict preflight using `git merge-tree --write-tree`.
 * Fails closed if the local Git binary does not support `--write-tree` or errors out.
 */
export function preflightBranchSync(repoPath: string, localRef: string, targetRef: string): BranchSyncPreflightResult {
  const local = assertRef(localRef, 'localRef');
  const target = assertRef(targetRef, 'targetRef');

  const counts = runGit(repoPath, ['rev-list', '--left-right', '--count', `${local}...${target}`]).trim();
  const [aheadRaw, behindRaw] = counts.split(/\s+/);
  const ahead = Number(aheadRaw ?? 0) || 0;
  const behind = Number(behindRaw ?? 0) || 0;

  if (behind === 0) {
    return { canCleanMerge: true, ahead, behind, conflictFiles: [] };
  }

  try {
    runGit(repoPath, ['merge-tree', '--write-tree', '--name-only', '--no-messages', local, target]);
    return { canCleanMerge: true, ahead, behind, conflictFiles: [] };
  } catch (err) {
    const execErr = err as { status?: number; stdout?: string | Buffer; stderr?: string | Buffer };
    // Exit status 1 from `git merge-tree --write-tree` means merge conflicts exist.
    if (execErr.status === 1) {
      const stdout =
        typeof execErr.stdout === 'string'
          ? execErr.stdout
          : Buffer.isBuffer(execErr.stdout)
            ? execErr.stdout.toString('utf8')
            : '';
      const lines = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      // First line is the synthetic tree OID; subsequent lines are conflicted file paths.
      const conflicts = lines.slice(1).slice(0, MAX_REPORTED_CONFLICTS);
      return {
        canCleanMerge: false,
        ahead,
        behind,
        conflictFiles: conflicts,
        reason: 'MERGE_CONFLICT',
      };
    }
    return {
      canCleanMerge: false,
      ahead,
      behind,
      conflictFiles: [],
      reason: 'MERGE_TREE_UNAVAILABLE',
    };
  }
}

/**
 * Verifies that an automatic rebase is safe: no merge commits in `base..local`,
 * remote additions stay bounded (<= 200 paths), and no remote path collides with ignored local files.
 */
export function isSafeAutomaticRebase(repoPath: string, localRef: string, targetRef: string): boolean {
  const local = assertRef(localRef, 'localRef');
  const target = assertRef(targetRef, 'targetRef');
  const mergeBase = runGit(repoPath, ['merge-base', local, target]).trim();
  if (!mergeBase) return false;

  const mergeCommits = runGit(repoPath, ['rev-list', '--merges', `${mergeBase}..${local}`]).trim();
  if (mergeCommits.length > 0) return false;

  const addedRemote = runGit(repoPath, ['diff', '--name-only', '--diff-filter=A', `${mergeBase}..${target}`])
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (addedRemote.length > MAX_SAFE_REBASE_REMOTE_FILES) return false;

  if (addedRemote.length > 0) {
    try {
      const ignored = execFileSync('git', [...buildStaticSafeGitArgs(), 'check-ignore', '--no-index', '--stdin'], {
        cwd: repoPath,
        input: addedRemote.join('\n') + '\n',
        encoding: 'utf8',
        timeout: GIT_TIMEOUT_MS,
        stdio: ['pipe', 'pipe', 'pipe'],
      }).trim();
      if (ignored.length > 0) return false;
    } catch (err) {
      // Exit status 1 means none of the paths are ignored (safe).
      const status = (err as { status?: number }).status;
      if (status !== 1) return false;
    }
  }

  return true;
}

/**
 * Zero-token local branch synchronization supporting atomic fast-forward
 * (both checked-out and non-checked-out branches) and conflict-preflighted safe rebase.
 */
export function syncBranchZeroToken(
  repoPath: string,
  options: {
    localBranch: string;
    targetRef: string;
    strategy?: 'fast_forward' | 'rebase';
  },
): BranchSyncResult {
  const localBranch = assertRef(options.localBranch, 'localBranch');
  const targetRef = assertRef(options.targetRef, 'targetRef');
  const strategy = options.strategy ?? 'fast_forward';

  const previousHead = runGit(repoPath, ['rev-parse', `refs/heads/${localBranch}`]).trim();
  const targetHead = runGit(repoPath, ['rev-parse', targetRef]).trim();

  const preflight = preflightBranchSync(repoPath, `refs/heads/${localBranch}`, targetRef);
  if (preflight.behind === 0) {
    return { synced: true, strategy: 'up_to_date', previousHead, newHead: previousHead };
  }
  if (!preflight.canCleanMerge) {
    throw new HostError('BRANCH_SYNC_CONFLICT', {
      reason: preflight.reason ?? 'MERGE_CONFLICT',
      conflictFiles: preflight.conflictFiles,
    });
  }

  const currentBranch = runGit(repoPath, ['symbolic-ref', '--quiet', '--short', 'HEAD']).trim();
  const isCheckedOut = currentBranch === localBranch;

  if (preflight.ahead === 0) {
    if (isCheckedOut) {
      runGit(repoPath, ['merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', targetRef]);
    } else {
      // Checkout-aware atomic ref fast-forward without switching branches.
      runGit(repoPath, ['fetch', '.', `${targetHead}:refs/heads/${localBranch}`]);
    }
    const newHead = runGit(repoPath, ['rev-parse', `refs/heads/${localBranch}`]).trim();
    return { synced: true, strategy: 'fast_forward', previousHead, newHead };
  }

  if (strategy !== 'rebase') {
    throw new HostError('BRANCH_SYNC_DIVERGED', { ahead: preflight.ahead, behind: preflight.behind });
  }
  if (!isCheckedOut) {
    throw new HostError('BRANCH_SYNC_CHECKOUT_REQUIRED', { localBranch });
  }
  const dirty = runGit(repoPath, ['status', '--porcelain']).trim();
  if (dirty.length > 0) {
    throw new HostError('WORKTREE_DIRTY');
  }
  if (!isSafeAutomaticRebase(repoPath, `refs/heads/${localBranch}`, targetRef)) {
    throw new HostError('BRANCH_SYNC_REBASE_UNSAFE');
  }

  try {
    runGit(repoPath, ['rebase', targetRef]);
  } catch (err) {
    try {
      runGit(repoPath, ['rebase', '--abort']);
    } catch {
      // Best-effort abort.
    }
    throw new HostError('BRANCH_SYNC_CONFLICT', {
      message: err instanceof Error ? err.message : String(err),
    });
  }
  const newHead = runGit(repoPath, ['rev-parse', `refs/heads/${localBranch}`]).trim();
  return { synced: true, strategy: 'rebase', previousHead, newHead };
}
