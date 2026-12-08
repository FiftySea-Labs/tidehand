import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

export class GitSavepointIsolationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = 'GitSavepointIsolationError';
    if (options?.cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = options.cause;
    }
  }
}

const GIT_TIMEOUT_MS = 10_000;
const GIT_SAVEPOINT_DEADLINE_MS = 20_000;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;
const BLOCKED_MARKERS: ReadonlyArray<{ marker: string; reason: BlockedGitStateReason }> = [
  { marker: 'MERGE_HEAD', reason: 'merge' },
  { marker: 'REBASE_HEAD', reason: 'rebase' },
  { marker: 'rebase-merge', reason: 'rebase' },
  { marker: 'rebase-apply', reason: 'rebase' },
  { marker: 'CHERRY_PICK_HEAD', reason: 'cherry-pick' },
  { marker: 'REVERT_HEAD', reason: 'revert' },
];

const STATIC_ISOLATION_DRIVER_OVERRIDES: readonly (readonly [string, string])[] = [
  ['filter.lfs.clean', ''],
  ['filter.lfs.smudge', ''],
  ['filter.lfs.process', ''],
  ['filter.lfs.required', 'false'],
  ['diff.external', ''],
];

const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
const LOSSY_UTF8_DECODER = new TextDecoder('utf-8', { fatal: false });

function sanitizeRefSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'default';
}

function toGitConfigPath(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}

/**
 * Canonicalizes a Git config key by lowercasing section and variable segments
 * while preserving the case-sensitive subsection segment intact.
 */
export function canonicalGitConfigKey(key: string): string {
  const firstDot = key.indexOf('.');
  if (firstDot === -1) return key.toLowerCase();
  const lastDot = key.lastIndexOf('.');
  if (firstDot === lastDot) return key.toLowerCase();
  return `${key.slice(0, firstDot).toLowerCase()}.${key.slice(firstDot + 1, lastDot)}.${key.slice(lastDot + 1).toLowerCase()}`;
}

const STATIC_ISOLATION_DRIVER_KEYS: ReadonlySet<string> = new Set(
  STATIC_ISOLATION_DRIVER_OVERRIDES.map(([key]) => canonicalGitConfigKey(key)),
);

function isExecutableDriverKey(key: string): boolean {
  return (
    /^diff\.external$/i.test(key) ||
    /^filter\..*\.(?:clean|smudge|process|required)$/is.test(key) ||
    /^diff\..*\.(?:textconv|command)$/is.test(key) ||
    /^merge\..*\.driver$/is.test(key)
  );
}

function driverOverrideValue(key: string): string {
  return /\.required$/i.test(key) ? 'false' : '';
}

/**
 * Builds static Git `-c` isolation arguments that disable repository hooks,
 * filesystem monitors, external attributes/diff/pager/SSH/credential helpers,
 * submodule recursion, and LFS filters.
 */
export function buildSafeGitArgs(hooksDir: string, emptyAttributesFile: string): string[] {
  return [
    '--no-pager',
    '-c',
    `core.hooksPath=${toGitConfigPath(hooksDir)}`,
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.useBuiltinFSMonitor=false',
    '-c',
    `core.attributesFile=${toGitConfigPath(emptyAttributesFile)}`,
    '-c',
    'core.pager=cat',
    '-c',
    'core.sshCommand=false',
    '-c',
    'protocol.ext.allow=never',
    '-c',
    'diff.submodule=short',
    '-c',
    'diff.ignoreSubmodules=all',
    '-c',
    'status.submoduleSummary=false',
    '-c',
    'credential.helper=',
    ...STATIC_ISOLATION_DRIVER_OVERRIDES.flatMap(([key, value]) => ['-c', `${key}=${value}`]),
  ];
}

function splitNulKeyBuffers(raw: Buffer): Buffer[] {
  const chunks: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === 0) {
      if (i > start) chunks.push(raw.subarray(start, i));
      start = i + 1;
    }
  }
  if (start < raw.length) chunks.push(raw.subarray(start));
  return chunks;
}

/**
 * Converts a NUL-separated `git config --null --name-only --list` output (UTF-8 string or raw Buffer)
 * into fail-closed `-c <key>=<inert>` overrides for every executable filter, diff, and merge driver.
 *
 * Fails closed when any executable driver key contains `=`, line breaks, or invalid/non-UTF-8 bytes,
 * because Git's `-c key=value` parser splits at the first `=` and matches subsection names byte-for-byte.
 */
export function gitDriverIsolationArgs(configKeysOutput: string | Buffer): string[] {
  const overrides = new Map<string, string>();
  const rawKeys: Array<{ lossy: string; rawBytes?: Buffer }> = Buffer.isBuffer(configKeysOutput)
    ? splitNulKeyBuffers(configKeysOutput).map((buf) => ({
        lossy: LOSSY_UTF8_DECODER.decode(buf),
        rawBytes: buf,
      }))
    : configKeysOutput
        .split('\0')
        .filter(Boolean)
        .map((lossy) => ({ lossy }));

  for (const { lossy, rawBytes } of rawKeys) {
    if (!lossy || !isExecutableDriverKey(lossy)) continue;
    let decoded = lossy;
    if (rawBytes) {
      try {
        decoded = STRICT_UTF8_DECODER.decode(rawBytes);
      } catch (cause) {
        throw new GitSavepointIsolationError(
          'Git savepoint isolation cannot safely override an executable driver key with non-UTF-8 bytes',
          { cause },
        );
      }
    }
    const canonical = canonicalGitConfigKey(decoded);
    if (/[=\r\n\uFFFD]/.test(canonical)) {
      throw new GitSavepointIsolationError(
        'Git savepoint isolation cannot safely override an executable driver key containing "=", line breaks, or invalid UTF-8 bytes',
      );
    }
    if (STATIC_ISOLATION_DRIVER_KEYS.has(canonical)) continue;
    overrides.set(canonical, driverOverrideValue(canonical));
  }

  const args: string[] = [];
  for (const [key, value] of overrides) {
    args.push('-c', `${key}=${value}`);
  }
  return args;
}

function withDisabledExternalDiffHelpers(args: readonly string[]): string[] {
  if (args[0] !== 'diff') return [...args];
  const extra: string[] = [];
  if (!args.includes('--no-ext-diff')) extra.push('--no-ext-diff');
  if (!args.includes('--no-textconv')) extra.push('--no-textconv');
  if (!args.some((arg) => arg === '--submodule' || arg.startsWith('--submodule='))) extra.push('--submodule=short');
  if (extra.length === 0) return [...args];
  return ['diff', ...extra, ...args.slice(1)];
}

function remainingTimeoutMs(deadlineAtMs?: number): number {
  if (deadlineAtMs === undefined) return GIT_TIMEOUT_MS;
  const remaining = deadlineAtMs - Date.now();
  if (remaining <= 0) {
    throw new GitSavepointIsolationError('Git savepoint operation exceeded deadline budget');
  }
  return Math.max(1, Math.min(GIT_TIMEOUT_MS, remaining));
}

function runGitRaw(
  cwd: string,
  args: readonly string[],
  options?: { extraEnv?: Record<string, string>; deadlineAtMs?: number },
): Buffer {
  const timeout = remainingTimeoutMs(options?.deadlineAtMs);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    ...(options?.extraEnv ?? {}),
  };
  return execFileSync('git', [...args], {
    cwd,
    timeout,
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });
}

function runGitText(
  cwd: string,
  args: readonly string[],
  options?: { extraEnv?: Record<string, string>; deadlineAtMs?: number },
): string {
  return runGitRaw(cwd, args, options).toString('utf8');
}

interface IsolationScratch {
  indexPath: string;
  hooksDir: string;
  emptyAttributesFile: string;
  staticArgs: string[];
  driverArgs?: string[];
  env: Record<string, string>;
}

function withIsolationScratch<T>(fn: (scratch: IsolationScratch) => T): T {
  const scratchDir = mkdtempSync(join(tmpdir(), 'tidehand-git-savepoint-'));
  const indexPath = join(scratchDir, 'index');
  const hooksDir = join(scratchDir, 'hooks');
  const emptyAttributesFile = join(scratchDir, 'empty.gitattributes');
  try {
    mkdirSync(hooksDir, { recursive: true });
    writeFileSync(emptyAttributesFile, '');
    const staticArgs = buildSafeGitArgs(hooksDir, emptyAttributesFile);
    const env: Record<string, string> = {
      GIT_INDEX_FILE: indexPath,
      GIT_AUTHOR_NAME: 'TideHand Savepoint',
      GIT_AUTHOR_EMAIL: 'savepoint@tidehand.local',
      GIT_COMMITTER_NAME: 'TideHand Savepoint',
      GIT_COMMITTER_EMAIL: 'savepoint@tidehand.local',
    };
    return fn({ indexPath, hooksDir, emptyAttributesFile, staticArgs, env });
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

function enumerateDriverIsolationArgs(
  repoRoot: string,
  staticArgs: readonly string[],
  deadlineAtMs?: number,
): string[] {
  let configKeysRaw: Buffer;
  try {
    configKeysRaw = runGitRaw(repoRoot, [...staticArgs, 'config', '--null', '--name-only', '--list'], {
      deadlineAtMs,
    });
  } catch (cause) {
    if (cause instanceof GitSavepointIsolationError) throw cause;
    throw new GitSavepointIsolationError(
      'Git savepoint isolation failed to enumerate repository config; aborting fail-closed',
      { cause },
    );
  }
  return gitDriverIsolationArgs(configKeysRaw);
}

/**
 * Executes a Git command with full fail-closed isolation: static hook/fsmonitor/attributes/submodule/LFS
 * overrides plus executable driver overrides cached once per isolation scratch session.
 */
function runIsolatedGit(
  repoRoot: string,
  scratch: IsolationScratch,
  args: readonly string[],
  options?: { useTempIndex?: boolean; deadlineAtMs?: number },
): string {
  const command = withDisabledExternalDiffHelpers(args);
  if (scratch.driverArgs === undefined) {
    scratch.driverArgs = enumerateDriverIsolationArgs(repoRoot, scratch.staticArgs, options?.deadlineAtMs);
  }
  return runGitText(repoRoot, [...scratch.staticArgs, ...scratch.driverArgs, ...command], {
    extraEnv: options?.useTempIndex ? scratch.env : undefined,
    deadlineAtMs: options?.deadlineAtMs,
  });
}

/**
 * Resolves the Git repository root for a workspace directory, or undefined if not a Git repository.
 */
export function detectGitRepoRoot(workspacePath: string): string | undefined {
  try {
    const out = runGitText(workspacePath, [
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.useBuiltinFSMonitor=false',
      '-c',
      'core.pager=cat',
      'rev-parse',
      '--show-toplevel',
    ]).trim();
    return out ? resolve(out) : undefined;
  } catch {
    return undefined;
  }
}

function detectBlockedGitStateWithScratch(
  repoRoot: string,
  scratch: IsolationScratch,
  deadlineAtMs?: number,
): BlockedGitStateReason | undefined {
  for (const { marker, reason } of BLOCKED_MARKERS) {
    const resolved = runGitText(repoRoot, [...scratch.staticArgs, 'rev-parse', '--git-path', marker], {
      deadlineAtMs,
    }).trim();
    if (!resolved) continue;
    const fullPath = resolve(repoRoot, resolved);
    if (existsSync(fullPath)) return reason;
  }
  const status = runIsolatedGit(
    repoRoot,
    scratch,
    ['status', '--porcelain=v1', '--untracked-files=no', '--ignore-submodules=all'],
    {
      deadlineAtMs,
    },
  );
  for (const line of status.split(/\r?\n/)) {
    if (line.length < 2) continue;
    const xy = line.slice(0, 2);
    if (xy.includes('U') || xy === 'AA' || xy === 'DD') return 'conflict';
  }
  return undefined;
}

/**
 * Checks whether the Git repository is in an in-progress merge, rebase, cherry-pick, revert, or conflicted state.
 * Automatic shadow savepoints must never run while these states are active.
 */
export function detectBlockedGitState(repoRoot: string, deadlineAtMs?: number): BlockedGitStateReason | undefined {
  try {
    return withIsolationScratch((scratch) => detectBlockedGitStateWithScratch(repoRoot, scratch, deadlineAtMs));
  } catch {
    return 'conflict';
  }
}

function readRefCommit(
  repoRoot: string,
  scratch: IsolationScratch,
  refName: string,
  deadlineAtMs?: number,
): string | undefined {
  try {
    const sha = runGitText(repoRoot, [...scratch.staticArgs, 'rev-parse', '--verify', '--quiet', refName], {
      deadlineAtMs,
    }).trim();
    return sha || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Captures a hidden Git tree savepoint under `refs/tidehand/savepoints/<sessionId>` using an isolated
 * temporary index file, empty hooks directory, disabled fsmonitor/attributes, and fail-closed driver
 * overrides. Never modifies user HEAD, branch, index, or stash.
 */
export function createGitShadowSavepoint(
  workspacePath: string,
  sessionId: string,
  label: string,
): { savepoint?: GitSavepoint; blockedReason?: BlockedGitStateReason; notGit?: boolean } {
  const deadlineAtMs = Date.now() + GIT_SAVEPOINT_DEADLINE_MS;
  const repoRoot = detectGitRepoRoot(workspacePath);
  if (!repoRoot) return { notGit: true };

  const refName = `refs/tidehand/savepoints/${sanitizeRefSegment(sessionId)}`;
  try {
    return withIsolationScratch((scratch) => {
      const blocked = detectBlockedGitStateWithScratch(repoRoot, scratch, deadlineAtMs);
      if (blocked) return { blockedReason: blocked };

      const head = readRefCommit(repoRoot, scratch, 'HEAD', deadlineAtMs);
      if (head) {
        runIsolatedGit(repoRoot, scratch, ['read-tree', head], { useTempIndex: true, deadlineAtMs });
      }
      // Stage current working tree state into the temporary index only (respecting .gitignore).
      runIsolatedGit(repoRoot, scratch, ['add', '-A'], { useTempIndex: true, deadlineAtMs });
      const tree = runIsolatedGit(repoRoot, scratch, ['write-tree'], { useTempIndex: true, deadlineAtMs }).trim();
      if (!tree) return { blockedReason: 'conflict' as const };

      const parent = readRefCommit(repoRoot, scratch, refName, deadlineAtMs) ?? head;
      const commitArgs = ['commit-tree', tree];
      if (parent) commitArgs.push('-p', parent);
      commitArgs.push('-m', `tidehand-savepoint: ${label}`);
      const commit = runIsolatedGit(repoRoot, scratch, commitArgs, { useTempIndex: true, deadlineAtMs }).trim();
      runIsolatedGit(repoRoot, scratch, ['update-ref', refName, commit], { useTempIndex: true, deadlineAtMs });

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
 * Computes a unified diff and per-file stats between two captured Git savepoint trees
 * under full fail-closed driver, hook, submodule, and textconv isolation.
 */
export function diffGitSavepoints(before: GitSavepoint, after: GitSavepoint): GitTreeDiff {
  if (before.tree === after.tree) return { unifiedDiff: '', files: [] };
  const deadlineAtMs = Date.now() + GIT_SAVEPOINT_DEADLINE_MS;
  try {
    return withIsolationScratch((scratch) => {
      const nameStatusRaw = runIsolatedGit(
        before.repoRoot,
        scratch,
        [
          'diff',
          '--no-ext-diff',
          '--no-textconv',
          '--submodule=short',
          '--name-status',
          '--no-renames',
          before.tree,
          after.tree,
        ],
        { deadlineAtMs },
      );
      const numstatRaw = runIsolatedGit(
        before.repoRoot,
        scratch,
        [
          'diff',
          '--no-ext-diff',
          '--no-textconv',
          '--submodule=short',
          '--numstat',
          '--no-renames',
          before.tree,
          after.tree,
        ],
        { deadlineAtMs },
      );
      const unifiedDiff = runIsolatedGit(
        before.repoRoot,
        scratch,
        [
          'diff',
          '--no-ext-diff',
          '--no-textconv',
          '--submodule=short',
          '--unified=3',
          '--no-renames',
          before.tree,
          after.tree,
        ],
        { deadlineAtMs },
      );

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
        const status: 'added' | 'modified' | 'deleted' = code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified';
        const stat = statsByPath.get(filePath) ?? { additions: 0, deletions: 0 };
        files.push({ path: filePath, status, additions: stat.additions, deletions: stat.deletions });
      }
      return { unifiedDiff, files };
    });
  } catch {
    return { unifiedDiff: '', files: [] };
  }
}
