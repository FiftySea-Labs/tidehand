import { execFile } from 'node:child_process';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { appendFile, copyFile, lstat, mkdir, readFile, realpath, rm, stat, symlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { HostError } from '../../../shared/host';
import type {
  RunStepSubagentMeta,
  SubagentIsolationMode,
  SubagentWorktreeFileStat,
  SubagentWorktreeMeta,
} from '../../../shared/subagents';
import { redactOutboundText } from '../../diagnostics/redact';
import { preflightBranchSync } from '../branch-sync';
import { createGitShadowSavepoint, detectBlockedGitState, detectGitRepoRoot } from '../git-savepoints';
import { runGitAsync, withRepoWorktreeQueue } from '../git-worktrees';
import { within } from '../skills';

const WORKTREE_CONTAINER_DIR = '.worktree';
const WORKTREE_INCLUDE_FILE = '.worktreeinclude';
const MAX_WORKTREE_INCLUDE_ENTRIES = 64;
const MAX_WORKTREE_INCLUDE_FILE_BYTES = 5 * 1024 * 1024;
const MAX_DIFF_CHARS = 48_000;
const COW_HYDRATE_TIMEOUT_MS = 5_000;
const GIT_REF_RE = /^[a-zA-Z0-9._/@^~-]+$/;

/**
 * Relative path segments strictly barred from `.worktreeinclude` copying so a repository
 * cannot trick TideHand into duplicating Git internals or system/user credential directories.
 */
const FORBIDDEN_INCLUDE_SEGMENTS = new Set(['.git', '.ssh', '.gnupg', '.aws', '.kube', '.worktree']);
const FORBIDDEN_INCLUDE_BASENAME_RE = /^(id_rsa|id_ed25519|id_ecdsa|.*\.pem|.*\.key|.*\.p12|.*\.pfx)$/i;

export interface SubagentWorktreeDecisionInput {
  readonly workspacePath?: string;
  readonly isolation?: SubagentIsolationMode;
  readonly readOnly: boolean;
  readonly concurrentWriteCount: number;
}

export interface SubagentWorktreeDiffPayload {
  readonly worktree: SubagentWorktreeMeta;
  readonly files: SubagentWorktreeFileStat[];
  readonly diff: string;
  readonly diffTruncated: boolean;
}

export interface SubagentWorktreeMergeResult {
  readonly worktree: SubagentWorktreeMeta;
  readonly strategy: 'squash' | 'merge';
  readonly savepointRef?: string;
  readonly mergedCommit?: string;
}

function sanitizeSubagentSlug(subagentId: string): string {
  const cleaned = subagentId
    .trim()
    .toLowerCase()
    .replace(/^sub[-_]+/, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || 'worker';
}

function validateGitRef(ref: string, field: string): string {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith('-') || trimmed.includes('..') || !GIT_REF_RE.test(trimmed)) {
    throw new HostError('INVALID_FIELD', { field });
  }
  return trimmed;
}

async function ensureLocalWorktreeExclude(repoRoot: string): Promise<void> {
  try {
    const commonDirRaw = (await runGitAsync(repoRoot, ['rev-parse', '--git-common-dir'], { timeoutMs: 2_000 })).trim();
    const commonDir = commonDirRaw ? resolve(repoRoot, commonDirRaw) : join(repoRoot, '.git');
    const excludeFile = join(commonDir, 'info', 'exclude');
    await mkdir(dirname(excludeFile), { recursive: true });
    let existing = '';
    try {
      existing = await readFile(excludeFile, 'utf8');
    } catch {
      existing = '';
    }
    const lines = existing.split(/\r?\n/).map((line) => line.trim());
    if (!lines.includes('.worktree/') && !lines.includes('.worktree')) {
      const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
      await appendFile(excludeFile, `${prefix}.worktree/\n`, 'utf8');
    }
  } catch {
    // Best-effort local exclude; never mutate the repository's tracked `.gitignore`.
  }
}

/**
 * Resolves whether a subagent should receive an isolated `.worktree/sub-<id>` workspace.
 * - Read-only tasks and `inherit` always share the primary workspace.
 * - `auto` isolates only when `>= 2` concurrent write subagents operate on a Git repo.
 * - `worktree` forces isolation on Git repos and fails closed with `NOT_A_GIT_REPO` on non-Git folders.
 */
export function decideSubagentWorktreeIsolation(input: SubagentWorktreeDecisionInput): boolean {
  if (input.readOnly || !input.workspacePath) return false;
  const mode: SubagentIsolationMode = input.isolation ?? 'auto';
  if (mode === 'inherit') return false;
  const repoRoot = detectGitRepoRoot(input.workspacePath);
  if (!repoRoot) {
    if (mode === 'worktree') {
      throw new HostError('NOT_A_GIT_REPO', { workspacePath: input.workspacePath });
    }
    return false;
  }
  if (mode === 'worktree') return true;
  return input.concurrentWriteCount >= 2;
}

/**
 * Verifies that a candidate worktree path is a canonical directory strictly nested inside
 * `<primaryRepoRoot>/.worktree/sub-*`.
 */
export function resolveVerifiedSubagentWorktreePath(
  primaryWorkspacePath: string,
  candidateWorktreePath: string,
): string | undefined {
  const repoRoot = detectGitRepoRoot(primaryWorkspacePath);
  if (!repoRoot) return undefined;
  try {
    const realRoot = realpathSync(repoRoot);
    const container = join(realRoot, WORKTREE_CONTAINER_DIR);
    if (!existsSync(candidateWorktreePath)) return undefined;
    const realCandidate = realpathSync(candidateWorktreePath);
    const rel = relative(container, realCandidate);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined;
    const firstSeg = rel.split(sep)[0] ?? '';
    if (!firstSeg.startsWith('sub-')) return undefined;
    return realCandidate;
  } catch {
    return undefined;
  }
}

const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';

function normalizeFsComparePath(relPath: string): string {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  return CASE_INSENSITIVE_FS ? normalized.toLowerCase() : normalized;
}

function isSafeIncludeRelPath(rawLine: string): string | undefined {
  const trimmed = rawLine.trim();
  if (!trimmed || trimmed.startsWith('#')) return undefined;
  if (isAbsolute(trimmed) || trimmed.includes('\0') || trimmed.includes('*') || trimmed.includes('?')) {
    return undefined;
  }
  const normalized = normalize(trimmed)
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (!normalized || normalized === '.' || normalized === '..') return undefined;
  const parts = normalized.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..' || FORBIDDEN_INCLUDE_SEGMENTS.has(p.toLowerCase()))) {
    return undefined;
  }
  const base = parts[parts.length - 1] ?? '';
  if (FORBIDDEN_INCLUDE_BASENAME_RE.test(base)) return undefined;
  return normalized;
}

async function isGitIgnoredRelPath(realRoot: string, relPath: string): Promise<boolean> {
  try {
    await runGitAsync(realRoot, ['check-ignore', '-q', '--', relPath], { timeoutMs: 2_000 });
    return true;
  } catch {
    return false;
  }
}

async function copyWorktreeIncludeFiles(realRoot: string, worktreePath: string): Promise<string[]> {
  const includeFile = join(realRoot, WORKTREE_INCLUDE_FILE);
  if (!existsSync(includeFile)) return [];
  let content = '';
  try {
    content = await readFile(includeFile, 'utf8');
  } catch {
    return [];
  }
  const entries = content
    .split(/\r?\n/)
    .map(isSafeIncludeRelPath)
    .filter((entry): entry is string => Boolean(entry))
    .slice(0, MAX_WORKTREE_INCLUDE_ENTRIES);

  const copiedFiles: string[] = [];
  for (const relPath of entries) {
    const srcPath = join(realRoot, relPath);
    const dstPath = join(worktreePath, relPath);
    if (!within(realRoot, srcPath) || !within(worktreePath, dstPath)) continue;
    try {
      // Only hydrate files already ignored by Git so secrets/local configs never risk being committed.
      if (!(await isGitIgnoredRelPath(realRoot, relPath))) continue;
      const srcLstat = await lstat(srcPath);
      if (srcLstat.isSymbolicLink() || !srcLstat.isFile()) continue;
      if (srcLstat.size > MAX_WORKTREE_INCLUDE_FILE_BYTES) continue;
      const realSrc = await realpath(srcPath);
      if (!within(realRoot, realSrc)) continue;
      if (existsSync(dstPath)) continue;
      await mkdir(dirname(dstPath), { recursive: true });
      await copyFile(realSrc, dstPath);
      copiedFiles.push(relPath);
    } catch {
      // Best-effort copy; never fail worktree creation on an optional include miss.
    }
  }
  return copiedFiles;
}

async function tryApfsCowCopyDir(srcDir: string, dstDir: string): Promise<boolean> {
  if (process.platform !== 'darwin') return false;
  return new Promise<boolean>((resolveOk) => {
    const child = execFile('cp', ['-cR', srcDir, dstDir], { timeout: COW_HYDRATE_TIMEOUT_MS }, (err) => {
      resolveOk(!err);
    });
    child.on('error', () => resolveOk(false));
  });
}

async function hydrateNodeModules(realRoot: string, worktreePath: string): Promise<'cow' | 'symlink' | 'none'> {
  const srcNodeModules = join(realRoot, 'node_modules');
  const dstNodeModules = join(worktreePath, 'node_modules');
  if (!existsSync(srcNodeModules) || existsSync(dstNodeModules)) return 'none';
  try {
    const st = await stat(srcNodeModules);
    if (!st.isDirectory()) return 'none';
  } catch {
    return 'none';
  }
  const cowOk = await tryApfsCowCopyDir(srcNodeModules, dstNodeModules);
  if (cowOk) return 'cow';
  try {
    await rm(dstNodeModules, { recursive: true, force: true });
  } catch {
    // Ignore partial CoW cleanup failure before symlink fallback.
  }
  try {
    await symlink(srcNodeModules, dstNodeModules, process.platform === 'win32' ? 'junction' : 'dir');
    return 'symlink';
  } catch {
    return 'none';
  }
}

/**
 * Provisions an isolated Git worktree under `<repoRoot>/.worktree/sub-<slug>` on branch
 * `tidehand/sub-<slug>`, hydrated with safe `.worktreeinclude` files and `node_modules`.
 */
export async function provisionSubagentWorktree(options: {
  readonly workspacePath: string;
  readonly subagentId: string;
  readonly baseRef?: string;
}): Promise<SubagentWorktreeMeta> {
  const repoRoot = detectGitRepoRoot(options.workspacePath);
  if (!repoRoot) throw new HostError('NOT_A_GIT_REPO', { workspacePath: options.workspacePath });

  return withRepoWorktreeQueue(repoRoot, async () => {
    const realRoot = realpathSync(repoRoot);
    const blocked = detectBlockedGitState(realRoot);
    if (blocked) throw new HostError('GIT_STATE_BLOCKED', { reason: blocked });

    const baseRef = validateGitRef(options.baseRef?.trim() || 'HEAD', 'baseRef');
    const baseHead = (await runGitAsync(realRoot, ['rev-parse', '--verify', `${baseRef}^{commit}`])).trim();
    const slug = sanitizeSubagentSlug(options.subagentId);
    const containerDir = join(realRoot, WORKTREE_CONTAINER_DIR);
    await mkdir(containerDir, { recursive: true });
    await ensureLocalWorktreeExclude(realRoot);

    const worktreePath = join(containerDir, `sub-${slug}`);
    if (!within(containerDir, worktreePath)) {
      throw new HostError('RESOURCE_OUT_OF_SCOPE', { path: worktreePath });
    }
    const branch = `tidehand/sub-${slug}`;

    if (existsSync(worktreePath)) {
      try {
        await runGitAsync(realRoot, ['worktree', 'remove', '--force', worktreePath]);
      } catch {
        await rm(worktreePath, { recursive: true, force: true });
      }
    }

    let branchExists = false;
    try {
      await runGitAsync(realRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
      branchExists = true;
    } catch {
      branchExists = false;
    }
    if (branchExists) {
      await runGitAsync(realRoot, ['branch', '-D', branch]);
    }

    try {
      await runGitAsync(realRoot, ['worktree', 'add', '-b', branch, worktreePath, baseHead]);
    } catch (error) {
      throw new HostError('WORKTREE_CREATE_FAILED', {
        message: error instanceof Error ? error.message : String(error),
      });
    }

    const realWorktreePath = realpathSync(worktreePath);
    const hydratedIncludeFiles = await copyWorktreeIncludeFiles(realRoot, realWorktreePath);
    const dependencyMode = await hydrateNodeModules(realRoot, realWorktreePath);

    return {
      path: realWorktreePath,
      branch,
      baseRef,
      baseHead,
      state: 'active',
      dependencyMode,
      ...(hydratedIncludeFiles.length > 0 ? { hydratedIncludeFiles } : {}),
      filesChanged: 0,
      insertions: 0,
      deletions: 0,
    };
  });
}

function parseFileStats(
  numstatRaw: string,
  nameStatusRaw: string,
): {
  files: SubagentWorktreeFileStat[];
  insertions: number;
  deletions: number;
} {
  const statusByPath = new Map<string, SubagentWorktreeFileStat['status']>();
  for (const line of nameStatusRaw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    const code = (parts[0] ?? '').trim();
    const targetPath = (code.startsWith('R') ? parts[2] : parts[1])?.trim();
    if (!targetPath) continue;
    const mapped: SubagentWorktreeFileStat['status'] = code.startsWith('A')
      ? 'added'
      : code.startsWith('D')
        ? 'deleted'
        : code.startsWith('R')
          ? 'renamed'
          : 'modified';
    statusByPath.set(targetPath, mapped);
  }

  const files: SubagentWorktreeFileStat[] = [];
  let totalIns = 0;
  let totalDel = 0;
  for (const line of numstatRaw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const ins = parts[0] === '-' ? 0 : Number(parts[0]) || 0;
    const del = parts[1] === '-' ? 0 : Number(parts[1]) || 0;
    const filePath = parts[parts.length - 1]?.trim();
    if (!filePath) continue;
    totalIns += ins;
    totalDel += del;
    files.push({
      path: filePath,
      status: statusByPath.get(filePath) ?? 'modified',
      insertions: ins,
      deletions: del,
    });
  }
  return { files, insertions: totalIns, deletions: totalDel };
}

async function removeWorktreeAndOptionalBranch(
  realRoot: string,
  worktreePath: string,
  branch: string,
  deleteBranch: boolean,
): Promise<void> {
  if (existsSync(worktreePath)) {
    // Remove hydrated symlink before git worktree remove so symlinked node_modules are never traversed.
    const nmPath = join(worktreePath, 'node_modules');
    try {
      if (lstatSync(nmPath).isSymbolicLink()) {
        await rm(nmPath, { force: true });
      }
    } catch {
      // Ignore if absent.
    }
    try {
      await runGitAsync(realRoot, ['worktree', 'remove', '--force', worktreePath]);
    } catch {
      await rm(worktreePath, { recursive: true, force: true });
      await runGitAsync(realRoot, ['worktree', 'prune']).catch(() => {});
    }
  } else {
    await runGitAsync(realRoot, ['worktree', 'prune']).catch(() => {});
  }
  if (deleteBranch) {
    await runGitAsync(realRoot, ['branch', '-D', branch]).catch(() => {});
  }
}

async function computeBranchStats(realRoot: string, baseHead: string, branch: string) {
  const [numstatRaw, nameStatusRaw] = await Promise.all([
    runGitAsync(realRoot, ['diff', '--no-ext-diff', '--numstat', `${baseHead}..${branch}`]),
    runGitAsync(realRoot, ['diff', '--no-ext-diff', '--name-status', `${baseHead}..${branch}`]),
  ]);
  return parseFileStats(numstatRaw, nameStatusRaw);
}

function parsePorcelainZPaths(raw: string): string[] {
  const tokens = raw.split('\0');
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const firstPath = entry.slice(3);
    if (firstPath) out.push(firstPath);
    if (xy.includes('R') || xy.includes('C')) {
      const origPath = tokens[i + 1];
      if (origPath) out.push(origPath);
      i += 1;
    }
  }
  return out.filter(Boolean);
}

async function readUncommittedStatusExcludingHydrated(
  worktreePath: string,
  hydratedIncludeFiles: readonly string[] = [],
): Promise<string[]> {
  const excluded = new Set(hydratedIncludeFiles.map(normalizeFsComparePath));
  const raw = await runGitAsync(worktreePath, ['status', '--porcelain', '-z', '--untracked-files=all']);
  return parsePorcelainZPaths(raw).filter((rel) => {
    const norm = normalizeFsComparePath(rel);
    if (norm === 'node_modules' || norm.startsWith('node_modules/')) return false;
    return !excluded.has(norm);
  });
}

/**
 * Finalizes a subagent worktree when the child run settles:
 * - Removes empty worktrees & temporary branches automatically (`cleaned_empty`).
 * - Snapshots uncommitted changes safely (`--no-verify`), computes file/line stats,
 *   and runs zero-token `preflightBranchSync` against the primary repo's `HEAD`.
 */
export async function finalizeSubagentWorktreeOnSettle(options: {
  readonly primaryWorkspacePath: string;
  readonly worktree: SubagentWorktreeMeta;
  readonly role: string;
  readonly subagentId: string;
}): Promise<SubagentWorktreeMeta> {
  const repoRoot = detectGitRepoRoot(options.primaryWorkspacePath);
  if (!repoRoot) return { ...options.worktree, state: 'failed' };

  return withRepoWorktreeQueue(repoRoot, async () => {
    const realRoot = realpathSync(repoRoot);
    const { worktree } = options;
    if (!existsSync(worktree.path)) {
      return { ...worktree, state: 'failed' };
    }

    // Never commit hydrated symlinked `node_modules` into the subagent snapshot branch.
    const nmPath = join(worktree.path, 'node_modules');
    let restoredSymlinkTarget: string | undefined;
    try {
      if (lstatSync(nmPath).isSymbolicLink()) {
        restoredSymlinkTarget = realpathSync(nmPath);
        await rm(nmPath, { force: true });
      }
    } catch {
      // Ignore if absent.
    }

    try {
      const hydrated = worktree.hydratedIncludeFiles ?? [];
      const dirtyLines = await readUncommittedStatusExcludingHydrated(worktree.path, hydrated);
      if (dirtyLines.length > 0) {
        const excludePathspecs = [':!node_modules', ...hydrated.map((rel) => `:!${rel}`)];
        await runGitAsync(worktree.path, ['add', '-A', '--', '.', ...excludePathspecs]);
        const stagedDiff = (await runGitAsync(worktree.path, ['diff', '--cached', '--name-only', '-z'])).trim();
        if (stagedDiff.length > 0) {
          const safeRole =
            options.role
              .replace(/[\r\n]+/g, ' ')
              .trim()
              .slice(0, 80) || options.subagentId;
          await runGitAsync(worktree.path, [
            '-c',
            'user.name=TideHand Subagent',
            '-c',
            'user.email=subagent@tidehand.local',
            'commit',
            '--no-verify',
            '-m',
            `tidehand(subagent): ${safeRole}`,
          ]);
        }
      }

      const commitsAhead = Number(
        (await runGitAsync(realRoot, ['rev-list', '--count', `${worktree.baseHead}..${worktree.branch}`])).trim(),
      );
      const stats = await computeBranchStats(realRoot, worktree.baseHead, worktree.branch);
      if (commitsAhead <= 0 || stats.files.length === 0) {
        await removeWorktreeAndOptionalBranch(realRoot, worktree.path, worktree.branch, true);
        return {
          ...worktree,
          state: 'cleaned_empty',
          filesChanged: 0,
          insertions: 0,
          deletions: 0,
          canCleanMerge: true,
          conflictFiles: [],
          files: [],
        };
      }

      const preflight = preflightBranchSync(realRoot, 'HEAD', worktree.branch);
      return {
        ...worktree,
        state: preflight.canCleanMerge ? 'ready_to_merge' : 'conflict',
        filesChanged: stats.files.length,
        insertions: stats.insertions,
        deletions: stats.deletions,
        canCleanMerge: preflight.canCleanMerge,
        conflictFiles: preflight.conflictFiles,
        files: stats.files,
      };
    } finally {
      if (restoredSymlinkTarget && existsSync(worktree.path) && !existsSync(nmPath)) {
        await symlink(restoredSymlinkTarget, nmPath, process.platform === 'win32' ? 'junction' : 'dir').catch(() => {});
      }
    }
  });
}

/**
 * Re-runs zero-token conflict preflight for a sibling worktree after another branch merges into `HEAD`.
 */
export function rePreflightSubagentWorktree(
  primaryWorkspacePath: string,
  worktree: SubagentWorktreeMeta,
): SubagentWorktreeMeta {
  if (worktree.state !== 'ready_to_merge' && worktree.state !== 'conflict' && worktree.state !== 'retained') {
    return worktree;
  }
  const repoRoot = detectGitRepoRoot(primaryWorkspacePath);
  if (!repoRoot) return worktree;
  try {
    const realRoot = realpathSync(repoRoot);
    const preflight = preflightBranchSync(realRoot, 'HEAD', worktree.branch);
    const nextState =
      worktree.state === 'retained' ? 'retained' : preflight.canCleanMerge ? 'ready_to_merge' : 'conflict';
    return {
      ...worktree,
      state: nextState,
      canCleanMerge: preflight.canCleanMerge,
      conflictFiles: preflight.conflictFiles,
    };
  } catch {
    return worktree;
  }
}

/**
 * Computes a redacted, size-bounded unified diff and fresh conflict preflight for `subagents.diff`.
 */
export async function inspectSubagentWorktreeDiff(options: {
  readonly primaryWorkspacePath: string;
  readonly worktree: SubagentWorktreeMeta;
  readonly maxChars?: number;
}): Promise<SubagentWorktreeDiffPayload> {
  const repoRoot = detectGitRepoRoot(options.primaryWorkspacePath);
  if (!repoRoot) throw new HostError('NOT_A_GIT_REPO');
  const realRoot = realpathSync(repoRoot);
  const { worktree } = options;

  let branchExists = false;
  try {
    await runGitAsync(realRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${worktree.branch}`]);
    branchExists = true;
  } catch {
    branchExists = false;
  }
  if (!branchExists) {
    return {
      worktree,
      files: worktree.files ?? [],
      diff: '',
      diffTruncated: false,
    };
  }

  const refreshed = rePreflightSubagentWorktree(realRoot, worktree);
  const stats = await computeBranchStats(realRoot, worktree.baseHead, worktree.branch);
  const rawDiff = await runGitAsync(realRoot, ['diff', '--no-ext-diff', `${worktree.baseHead}..${worktree.branch}`]);
  const redacted = redactOutboundText(rawDiff);
  const limit = Math.max(4_000, Math.min(MAX_DIFF_CHARS, options.maxChars ?? MAX_DIFF_CHARS));
  const diffTruncated = redacted.length > limit;
  const diff = diffTruncated ? `${redacted.slice(0, limit)}\n… (diff truncated)` : redacted;

  return {
    worktree: {
      ...refreshed,
      filesChanged: stats.files.length,
      insertions: stats.insertions,
      deletions: stats.deletions,
      files: stats.files,
    },
    files: stats.files,
    diff,
    diffTruncated,
  };
}

/**
 * Safely merges a settled subagent branch into the primary workspace's current branch:
 * 1. Serialized via `withRepoWorktreeQueue` with fresh post-lock state re-validation.
 * 2. Rejects blocked Git states, non-empty primary staged index, and primary dirty/untracked
 *    path collisions (`PRIMARY_WORKTREE_DIRTY`, using NUL-delimited `-z` paths).
 * 3. Verifies zero-token `preflightBranchSync` (`WORKTREE_MERGE_CONFLICT` on conflict).
 * 4. Requires a verified Git shadow savepoint before mutating `HEAD` (`WORKTREE_SAVEPOINT_FAILED`).
 * 5. Executes Squash (default) or `--no-ff` merge and removes the temporary worktree & branch.
 */
export async function mergeSubagentWorktree(options: {
  readonly primaryWorkspacePath: string;
  readonly worktree: SubagentWorktreeMeta;
  readonly resolveLatestWorktree?: () => SubagentWorktreeMeta | undefined;
  readonly strategy?: 'squash' | 'merge';
  readonly role: string;
  readonly subagentId: string;
}): Promise<SubagentWorktreeMergeResult> {
  const repoRoot = detectGitRepoRoot(options.primaryWorkspacePath);
  if (!repoRoot) throw new HostError('NOT_A_GIT_REPO');

  return withRepoWorktreeQueue(repoRoot, async () => {
    const realRoot = realpathSync(repoRoot);
    const worktree = options.resolveLatestWorktree ? options.resolveLatestWorktree() : options.worktree;
    if (!worktree) {
      throw new HostError('WORKTREE_NOT_FOUND', { subagentId: options.subagentId });
    }
    const strategy: 'squash' | 'merge' = options.strategy === 'merge' ? 'merge' : 'squash';

    if (worktree.state === 'merged' || worktree.state === 'discarded' || worktree.state === 'cleaned_empty') {
      throw new HostError('WORKTREE_INVALID_STATE', { state: worktree.state });
    }
    const blocked = detectBlockedGitState(realRoot);
    if (blocked) throw new HostError('GIT_STATE_BLOCKED', { reason: blocked });

    const stagedRaw = await runGitAsync(realRoot, ['diff', '--cached', '--name-only', '-z']);
    const stagedFiles = stagedRaw.split('\0').filter(Boolean);
    if (stagedFiles.length > 0) {
      throw new HostError('PRIMARY_WORKTREE_DIRTY', {
        stagedFiles: stagedFiles.slice(0, 12),
        reason: 'STAGED_INDEX_NON_EMPTY',
      });
    }

    const branchChangedRaw = await runGitAsync(realRoot, [
      'diff',
      '--no-ext-diff',
      '--name-only',
      '-z',
      `${worktree.baseHead}..${worktree.branch}`,
    ]);
    const branchChangedNormalized = new Set(branchChangedRaw.split('\0').filter(Boolean).map(normalizeFsComparePath));
    const primaryDirtyRaw = await runGitAsync(realRoot, ['status', '--porcelain', '-z', '--untracked-files=all']);
    const primaryDirtyPaths = parsePorcelainZPaths(primaryDirtyRaw);
    const collidingFiles = primaryDirtyPaths.filter((p) => branchChangedNormalized.has(normalizeFsComparePath(p)));
    if (collidingFiles.length > 0) {
      throw new HostError('PRIMARY_WORKTREE_DIRTY', {
        collidingFiles: collidingFiles.slice(0, 12),
      });
    }

    const preflight = preflightBranchSync(realRoot, 'HEAD', worktree.branch);
    if (!preflight.canCleanMerge) {
      throw new HostError('WORKTREE_MERGE_CONFLICT', {
        conflictFiles: preflight.conflictFiles,
        reason: preflight.reason ?? 'MERGE_CONFLICT',
      });
    }

    const safeRole =
      options.role
        .replace(/[\r\n]+/g, ' ')
        .trim()
        .slice(0, 80) || options.subagentId;
    const savepointRes = await createGitShadowSavepoint(realRoot, 'subagent-merge', `pre-merge:${safeRole}`, {
      refSuffix: sanitizeSubagentSlug(options.subagentId),
    });
    const savepointRef = savepointRes.savepoint?.refName;
    if (!savepointRef) {
      throw new HostError('WORKTREE_SAVEPOINT_FAILED', {
        ...(savepointRes.blockedReason ? { blockedReason: savepointRes.blockedReason } : {}),
      });
    }

    const commitMsg = `subagent(${sanitizeSubagentSlug(options.subagentId)}): ${safeRole}`;
    let userName = '';
    let userEmail = '';
    try {
      userName = (await runGitAsync(realRoot, ['config', 'user.name'], { timeoutMs: 2_000 })).trim();
      userEmail = (await runGitAsync(realRoot, ['config', 'user.email'], { timeoutMs: 2_000 })).trim();
    } catch {
      // Fall back to safe TideHand identity if repo has no configured author yet.
    }
    const authorArgs = [
      '-c',
      `user.name=${userName || 'TideHand'}`,
      '-c',
      `user.email=${userEmail || 'noreply@tidehand.app'}`,
    ];

    try {
      if (strategy === 'merge') {
        await runGitAsync(realRoot, [...authorArgs, 'merge', '--no-ff', '--no-edit', '-m', commitMsg, worktree.branch]);
      } else {
        await runGitAsync(realRoot, ['merge', '--squash', worktree.branch]);
        await runGitAsync(realRoot, [...authorArgs, 'commit', '--no-verify', '-m', commitMsg]);
      }
    } catch (error) {
      await runGitAsync(realRoot, ['merge', '--abort']).catch(() => {});
      await runGitAsync(realRoot, ['reset', '--merge']).catch(() => {});
      try {
        const gitDirRaw = (await runGitAsync(realRoot, ['rev-parse', '--git-dir'], { timeoutMs: 2_000 })).trim();
        if (gitDirRaw) {
          await rm(join(resolve(realRoot, gitDirRaw), 'SQUASH_MSG'), { force: true });
        }
      } catch {
        // Best-effort SQUASH_MSG cleanup.
      }
      throw new HostError('WORKTREE_MERGE_CONFLICT', {
        message: error instanceof Error ? error.message : String(error),
      });
    }

    const mergedCommit = (await runGitAsync(realRoot, ['rev-parse', 'HEAD'])).trim();
    await removeWorktreeAndOptionalBranch(realRoot, worktree.path, worktree.branch, true);

    return {
      worktree: {
        ...worktree,
        state: 'merged',
        canCleanMerge: true,
        conflictFiles: [],
        mergedAt: Date.now(),
        mergeStrategy: strategy,
        savepointRef,
      },
      strategy,
      savepointRef,
      mergedCommit,
    };
  });
}

/**
 * Cleans up a subagent worktree directory:
 * - `mode: 'retain_branch'` removes `.worktree/sub-<id>` while keeping `tidehand/sub-<id>`.
 * - `mode: 'discard'` removes both directory and branch, refusing unmerged work unless `force: true`.
 */
export async function cleanupSubagentWorktree(options: {
  readonly primaryWorkspacePath: string;
  readonly worktree: SubagentWorktreeMeta;
  readonly resolveLatestWorktree?: () => SubagentWorktreeMeta | undefined;
  readonly mode: 'retain_branch' | 'discard';
  readonly force?: boolean;
}): Promise<SubagentWorktreeMeta> {
  const repoRoot = detectGitRepoRoot(options.primaryWorkspacePath);
  if (!repoRoot) throw new HostError('NOT_A_GIT_REPO');

  return withRepoWorktreeQueue(repoRoot, async () => {
    const realRoot = realpathSync(repoRoot);
    const worktree = options.resolveLatestWorktree ? options.resolveLatestWorktree() : options.worktree;
    if (!worktree) {
      throw new HostError('WORKTREE_NOT_FOUND');
    }
    const { mode, force } = options;

    if (worktree.state === 'merged' || worktree.state === 'discarded' || worktree.state === 'cleaned_empty') {
      throw new HostError('WORKTREE_INVALID_STATE', { state: worktree.state });
    }

    if (mode === 'discard') {
      const isUnmerged =
        worktree.state === 'ready_to_merge' ||
        worktree.state === 'conflict' ||
        worktree.state === 'active' ||
        worktree.state === 'retained';
      if (isUnmerged && force !== true) {
        throw new HostError('WORKTREE_UNMERGED_PROTECTED', {
          branch: worktree.branch,
          filesChanged: worktree.filesChanged,
        });
      }
      await removeWorktreeAndOptionalBranch(realRoot, worktree.path, worktree.branch, true);
      return {
        ...worktree,
        state: 'discarded',
      };
    }

    await removeWorktreeAndOptionalBranch(realRoot, worktree.path, worktree.branch, false);
    return {
      ...worktree,
      state: 'retained',
    };
  });
}

/**
 * Projects a `SubagentWorktreeMeta` record into compact step-level summary fields for
 * Desktop/Mobile L1 rails and remote protocol overlays.
 */
export function buildSubagentWorktreeStepFields(
  worktree: SubagentWorktreeMeta | undefined,
): Partial<RunStepSubagentMeta> {
  if (!worktree || worktree.state === 'cleaned_empty') return {};
  const conflictFiles = worktree.conflictFiles?.filter(Boolean).slice(0, 8);
  return {
    worktreeBranch: worktree.branch,
    worktreeState: worktree.state,
    worktreeFilesChanged: worktree.filesChanged,
    worktreeInsertions: worktree.insertions,
    worktreeDeletions: worktree.deletions,
    ...(typeof worktree.canCleanMerge === 'boolean' ? { worktreeCanCleanMerge: worktree.canCleanMerge } : {}),
    ...(conflictFiles && conflictFiles.length > 0
      ? { worktreeConflictCount: worktree.conflictFiles!.length, worktreeConflictFiles: conflictFiles }
      : {}),
  };
}
