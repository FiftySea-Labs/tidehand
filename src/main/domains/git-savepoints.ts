import { execFileSync, spawn } from 'node:child_process';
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

export interface GitSavepointExecOptions {
  signal?: AbortSignal;
  /** Optional unique suffix appended to the savepoint ref to isolate concurrent/overlapping runs. */
  refSuffix?: string;
  /** Optional lifecycle hook invoked right before each isolated Git subcommand (primarily for TOCTOU tests). */
  beforeGitCommand?: (subcommand: string) => void | Promise<void>;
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

const INERT_HOOKS_PATH = process.platform === 'win32' ? 'NUL' : '/dev/null';

export interface StaticSafeGitArgsOptions {
  /**
   * When true, enables Git's built-in fsmonitor daemon (`core.fsmonitor=true`) for hot
   * interactive checks while still overriding any untrusted repository `core.fsmonitor`
   * hook script. Cold read-only scans keep fsmonitor disabled by default.
   */
  allowBuiltinFsmonitor?: boolean;
}

/**
 * Builds lightweight static Git `-c` isolation arguments requiring no temporary
 * files, disabling repository hooks, external diff/pager, SSH/ext protocols,
 * credential helpers, LFS filters, and (by default) filesystem monitors.
 */
export function buildStaticSafeGitArgs(options?: StaticSafeGitArgsOptions): string[] {
  const fsmonitorArgs = options?.allowBuiltinFsmonitor
    ? ['-c', 'core.fsmonitor=true']
    : ['-c', 'core.fsmonitor=false', '-c', 'core.useBuiltinFSMonitor=false'];
  return [
    '--no-pager',
    '-c',
    `core.hooksPath=${INERT_HOOKS_PATH}`,
    ...fsmonitorArgs,
    '-c',
    'core.pager=cat',
    '-c',
    'core.sshCommand=false',
    '-c',
    'protocol.ext.allow=never',
    '-c',
    'credential.helper=',
    ...STATIC_ISOLATION_DRIVER_OVERRIDES.flatMap(([key, value]) => ['-c', `${key}=${value}`]),
  ];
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

export function buildAutomatedGitEnv(extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_EDITOR: 'true',
    ...(extraEnv ?? {}),
  };
}

export interface RunGitBufferAsyncOptions {
  readonly timeoutMs?: number;
  readonly maxBuffer?: number;
  readonly extraEnv?: Record<string, string>;
  readonly signal?: AbortSignal;
  readonly stdin?: string | Buffer | Uint8Array;
  readonly drainGraceMs?: number;
  readonly executable?: string;
}

const DEFAULT_GIT_EXIT_DRAIN_GRACE_MS = 50;

/**
 * Spawns a non-interactive `git` child process (`GIT_TERMINAL_PROMPT=0`, `GIT_EDITOR=true`),
 * guards `stdin` against `EPIPE` on early process exit, and settles promptly once the main
 * `git` process emits `'exit'` (allowing at most `50ms` for stdout/stderr pipes to drain so
 * background grandchildren leaked by git hooks or fsmonitor never hang the caller).
 */
export function runGitBufferAsync(
  cwd: string,
  args: readonly string[],
  options?: RunGitBufferAsyncOptions,
): Promise<Buffer> {
  if (options?.signal?.aborted) {
    return Promise.reject(Object.assign(new Error('Git command aborted'), { code: 'ABORT_ERR' }));
  }
  const timeoutMs = options?.timeoutMs ?? GIT_TIMEOUT_MS;
  const maxBuffer = options?.maxBuffer ?? GIT_MAX_BUFFER;
  const drainGraceMs = Math.max(0, options?.drainGraceMs ?? DEFAULT_GIT_EXIT_DRAIN_GRACE_MS);
  const env = buildAutomatedGitEnv(options?.extraEnv);

  return new Promise<Buffer>((resolveOut, rejectOut) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let maxBufferExceeded = false;
    let exited = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let stdoutEnded = false;
    let stderrEnded = false;
    let drainTimer: NodeJS.Timeout | undefined;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;

    const child = spawn(options?.executable ?? 'git', [...args], {
      cwd,
      env,
      stdio: [options?.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = undefined;
      }
      options?.signal?.removeEventListener('abort', onParentAbort);
    };

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) {
        rejectOut(err);
        return;
      }
      const stdoutBuf = stdoutChunks.length === 1 ? stdoutChunks[0]! : Buffer.concat(stdoutChunks, stdoutBytes);
      if (exitCode === 0 && !exitSignal) {
        resolveOut(stdoutBuf);
        return;
      }
      const stderrText = Buffer.concat(stderrChunks, stderrBytes).toString('utf8');
      const failure = Object.assign(
        new Error(
          stderrText.trim() ||
            `Git command failed (${exitSignal ? `signal ${exitSignal}` : `exit code ${exitCode ?? 'unknown'}`})`,
        ),
        {
          code: exitCode ?? exitSignal ?? 1,
          signal: exitSignal,
          stdout: stdoutBuf,
          stderr: stderrText,
        },
      );
      rejectOut(failure);
    };

    const killChild = () => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Process already exited.
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
    };

    const onParentAbort = () => {
      if (settled) return;
      aborted = true;
      killChild();
      finish(Object.assign(new Error('Git command aborted'), { code: 'ABORT_ERR' }));
    };
    options?.signal?.addEventListener('abort', onParentAbort, { once: true });

    const timeoutTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killChild();
      finish(
        Object.assign(new Error(`Git command timed out after ${timeoutMs}ms`), {
          code: 'ETIMEDOUT',
          isTimeout: true,
        }),
      );
    }, timeoutMs);
    timeoutTimer.unref?.();

    const maybeFinishAfterExit = () => {
      if (settled || !exited || timedOut || aborted || maxBufferExceeded) return;
      if (stdoutEnded && stderrEnded) {
        finish();
      }
    };

    child.once('error', (err) => {
      finish(err);
    });

    if (child.stdin) {
      child.stdin.on('error', () => {
        // Ignore EPIPE when git exits early before reading all stdin bytes.
      });
      if (options?.stdin !== undefined) {
        try {
          child.stdin.end(Buffer.isBuffer(options.stdin) ? options.stdin : Buffer.from(options.stdin));
        } catch {
          // Ignore synchronous write-after-close errors on early child termination.
        }
      }
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdoutBytes += buf.length;
      if (stdoutBytes > maxBuffer) {
        maxBufferExceeded = true;
        killChild();
        finish(
          Object.assign(new Error('stdout maxBuffer length exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }),
        );
        return;
      }
      stdoutChunks.push(buf);
    });
    const markStdoutDone = () => {
      stdoutEnded = true;
      maybeFinishAfterExit();
    };
    child.stdout?.once('end', markStdoutDone);
    child.stdout?.once('close', markStdoutDone);

    child.stderr?.on('data', (chunk: Buffer) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stderrBytes += buf.length;
      if (stderrBytes > maxBuffer) {
        maxBufferExceeded = true;
        killChild();
        finish(
          Object.assign(new Error('stderr maxBuffer length exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }),
        );
        return;
      }
      stderrChunks.push(buf);
    });
    const markStderrDone = () => {
      stderrEnded = true;
      maybeFinishAfterExit();
    };
    child.stderr?.once('end', markStderrDone);
    child.stderr?.once('close', markStderrDone);

    child.once('exit', (code, sig) => {
      exited = true;
      exitCode = code;
      exitSignal = sig;
      if (settled || timedOut || aborted || maxBufferExceeded) return;
      if (stdoutEnded && stderrEnded) {
        finish();
        return;
      }
      drainTimer = setTimeout(() => {
        drainTimer = undefined;
        child.stdout?.destroy();
        child.stderr?.destroy();
        stdoutEnded = true;
        stderrEnded = true;
        finish();
      }, drainGraceMs);
      drainTimer.unref?.();
    });
  });
}

async function runGitRaw(
  cwd: string,
  args: readonly string[],
  options?: { extraEnv?: Record<string, string>; deadlineAtMs?: number; signal?: AbortSignal },
): Promise<Buffer> {
  if (options?.signal?.aborted) {
    throw new GitSavepointIsolationError('Git savepoint operation aborted');
  }
  const timeoutMs = remainingTimeoutMs(options?.deadlineAtMs);
  try {
    return await runGitBufferAsync(cwd, args, {
      timeoutMs,
      maxBuffer: GIT_MAX_BUFFER,
      extraEnv: options?.extraEnv,
      signal: options?.signal,
    });
  } catch (err) {
    const rec = err as { code?: unknown; isTimeout?: unknown } | undefined;
    if (rec?.isTimeout === true || rec?.code === 'ETIMEDOUT') {
      throw new GitSavepointIsolationError('Git savepoint command timed out', { cause: err });
    }
    if (options?.signal?.aborted || rec?.code === 'ABORT_ERR') {
      throw new GitSavepointIsolationError('Git savepoint operation aborted', { cause: err });
    }
    throw err;
  }
}

async function runGitText(
  cwd: string,
  args: readonly string[],
  options?: { extraEnv?: Record<string, string>; deadlineAtMs?: number; signal?: AbortSignal },
): Promise<string> {
  return (await runGitRaw(cwd, args, options)).toString('utf8');
}

function runGitRawSync(
  cwd: string,
  args: readonly string[],
  options?: { extraEnv?: Record<string, string>; deadlineAtMs?: number },
): Buffer {
  const timeout = remainingTimeoutMs(options?.deadlineAtMs);
  const env = buildAutomatedGitEnv(options?.extraEnv);
  return execFileSync('git', [...args], {
    cwd,
    timeout,
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });
}

interface IsolationScratch {
  indexPath: string;
  hooksDir: string;
  emptyAttributesFile: string;
  staticArgs: string[];
  env: Record<string, string>;
}

function createScratchDir(): { scratchDir: string; scratch: IsolationScratch } {
  const scratchDir = mkdtempSync(join(tmpdir(), 'tidehand-git-savepoint-'));
  const indexPath = join(scratchDir, 'index');
  const hooksDir = join(scratchDir, 'hooks');
  const emptyAttributesFile = join(scratchDir, 'empty.gitattributes');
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
  return { scratchDir, scratch: { indexPath, hooksDir, emptyAttributesFile, staticArgs, env } };
}

async function withIsolationScratch<T>(fn: (scratch: IsolationScratch) => Promise<T>): Promise<T> {
  const { scratchDir, scratch } = createScratchDir();
  try {
    return await fn(scratch);
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

function withIsolationScratchSync<T>(fn: (scratch: IsolationScratch) => T): T {
  const { scratchDir, scratch } = createScratchDir();
  try {
    return fn(scratch);
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

async function enumerateDriverIsolationArgs(
  repoRoot: string,
  staticArgs: readonly string[],
  deadlineAtMs?: number,
  signal?: AbortSignal,
): Promise<string[]> {
  let configKeysRaw: Buffer;
  try {
    configKeysRaw = await runGitRaw(repoRoot, [...staticArgs, 'config', '--null', '--name-only', '--list'], {
      deadlineAtMs,
      signal,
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

function enumerateDriverIsolationArgsSync(
  repoRoot: string,
  staticArgs: readonly string[],
  deadlineAtMs?: number,
): string[] {
  let configKeysRaw: Buffer;
  try {
    configKeysRaw = runGitRawSync(repoRoot, [...staticArgs, 'config', '--null', '--name-only', '--list'], {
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
 * overrides plus fresh, uncached executable driver overrides enumerated immediately before execution.
 */
async function runIsolatedGit(
  repoRoot: string,
  scratch: IsolationScratch,
  args: readonly string[],
  options?: {
    useTempIndex?: boolean;
    deadlineAtMs?: number;
    signal?: AbortSignal;
    beforeGitCommand?: (subcommand: string) => void | Promise<void>;
  },
): Promise<string> {
  const command = withDisabledExternalDiffHelpers(args);
  if (options?.beforeGitCommand && command[0]) {
    await options.beforeGitCommand(command[0]);
  }
  const driverArgs = await enumerateDriverIsolationArgs(
    repoRoot,
    scratch.staticArgs,
    options?.deadlineAtMs,
    options?.signal,
  );
  return runGitText(repoRoot, [...scratch.staticArgs, ...driverArgs, ...command], {
    extraEnv: options?.useTempIndex ? scratch.env : undefined,
    deadlineAtMs: options?.deadlineAtMs,
    signal: options?.signal,
  });
}

/**
 * Resolves the Git repository root for a workspace directory, or undefined if not a Git repository.
 */
export function detectGitRepoRoot(workspacePath: string): string | undefined {
  try {
    const out = runGitRawSync(workspacePath, [
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.useBuiltinFSMonitor=false',
      '-c',
      'core.pager=cat',
      'rev-parse',
      '--show-toplevel',
    ])
      .toString('utf8')
      .trim();
    return out ? resolve(out) : undefined;
  } catch {
    return undefined;
  }
}

async function detectGitRepoRootAsync(
  workspacePath: string,
  deadlineAtMs?: number,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const out = (
      await runGitText(
        workspacePath,
        [
          '-c',
          'core.fsmonitor=false',
          '-c',
          'core.useBuiltinFSMonitor=false',
          '-c',
          'core.pager=cat',
          'rev-parse',
          '--show-toplevel',
        ],
        { deadlineAtMs, signal },
      )
    ).trim();
    return out ? resolve(out) : undefined;
  } catch {
    return undefined;
  }
}

async function detectBlockedGitStateWithScratch(
  repoRoot: string,
  scratch: IsolationScratch,
  deadlineAtMs?: number,
  options?: GitSavepointExecOptions,
): Promise<BlockedGitStateReason | undefined> {
  for (const { marker, reason } of BLOCKED_MARKERS) {
    const resolved = (
      await runGitText(repoRoot, [...scratch.staticArgs, 'rev-parse', '--git-path', marker], {
        deadlineAtMs,
        signal: options?.signal,
      })
    ).trim();
    if (!resolved) continue;
    const fullPath = resolve(repoRoot, resolved);
    if (existsSync(fullPath)) return reason;
  }
  const status = await runIsolatedGit(
    repoRoot,
    scratch,
    ['status', '--porcelain=v1', '--untracked-files=no', '--ignore-submodules=all'],
    {
      deadlineAtMs,
      signal: options?.signal,
      beforeGitCommand: options?.beforeGitCommand,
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
 * Synchronous check for in-progress merge, rebase, cherry-pick, revert, or conflicted state
 * used by synchronous worktree creation guards. Enumerates driver isolation uncached before running Git.
 */
export function detectBlockedGitState(repoRoot: string, deadlineAtMs?: number): BlockedGitStateReason | undefined {
  try {
    return withIsolationScratchSync((scratch) => {
      for (const { marker, reason } of BLOCKED_MARKERS) {
        const resolved = runGitRawSync(repoRoot, [...scratch.staticArgs, 'rev-parse', '--git-path', marker], {
          deadlineAtMs,
        })
          .toString('utf8')
          .trim();
        if (!resolved) continue;
        const fullPath = resolve(repoRoot, resolved);
        if (existsSync(fullPath)) return reason;
      }
      const driverArgs = enumerateDriverIsolationArgsSync(repoRoot, scratch.staticArgs, deadlineAtMs);
      const status = runGitRawSync(
        repoRoot,
        [
          ...scratch.staticArgs,
          ...driverArgs,
          'status',
          '--porcelain=v1',
          '--untracked-files=no',
          '--ignore-submodules=all',
        ],
        { deadlineAtMs },
      ).toString('utf8');
      for (const line of status.split(/\r?\n/)) {
        if (line.length < 2) continue;
        const xy = line.slice(0, 2);
        if (xy.includes('U') || xy === 'AA' || xy === 'DD') return 'conflict';
      }
      return undefined;
    });
  } catch {
    return 'conflict';
  }
}

async function readRefCommit(
  repoRoot: string,
  scratch: IsolationScratch,
  refName: string,
  deadlineAtMs?: number,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const sha = (
      await runGitText(repoRoot, [...scratch.staticArgs, 'rev-parse', '--verify', '--quiet', refName], {
        deadlineAtMs,
        signal,
      })
    ).trim();
    return sha || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Captures a hidden Git tree savepoint under `refs/tidehand/savepoints/<sessionId>` using an isolated
 * temporary index file, empty hooks directory, disabled fsmonitor/attributes, and uncached per-call
 * fail-closed driver overrides. Never modifies user HEAD, branch, index, or stash.
 */
export async function createGitShadowSavepoint(
  workspacePath: string,
  sessionId: string,
  label: string,
  options?: GitSavepointExecOptions,
): Promise<{ savepoint?: GitSavepoint; blockedReason?: BlockedGitStateReason; notGit?: boolean }> {
  if (options?.signal?.aborted) return { blockedReason: 'conflict' };
  const deadlineAtMs = Date.now() + GIT_SAVEPOINT_DEADLINE_MS;
  const repoRoot = await detectGitRepoRootAsync(workspacePath, deadlineAtMs, options?.signal);
  if (!repoRoot) return { notGit: true };

  const refName = options?.refSuffix
    ? `refs/tidehand/savepoints/${sanitizeRefSegment(sessionId)}__${sanitizeRefSegment(options.refSuffix)}`
    : `refs/tidehand/savepoints/${sanitizeRefSegment(sessionId)}`;
  try {
    return await withIsolationScratch(async (scratch) => {
      const blocked = await detectBlockedGitStateWithScratch(repoRoot, scratch, deadlineAtMs, options);
      if (blocked) return { blockedReason: blocked };

      const head = await readRefCommit(repoRoot, scratch, 'HEAD', deadlineAtMs, options?.signal);
      if (head) {
        await runIsolatedGit(repoRoot, scratch, ['read-tree', head], {
          useTempIndex: true,
          deadlineAtMs,
          signal: options?.signal,
          beforeGitCommand: options?.beforeGitCommand,
        });
      }
      // Stage current working tree state into the temporary index only (respecting .gitignore).
      await runIsolatedGit(repoRoot, scratch, ['add', '-A'], {
        useTempIndex: true,
        deadlineAtMs,
        signal: options?.signal,
        beforeGitCommand: options?.beforeGitCommand,
      });
      const tree = (
        await runIsolatedGit(repoRoot, scratch, ['write-tree'], {
          useTempIndex: true,
          deadlineAtMs,
          signal: options?.signal,
          beforeGitCommand: options?.beforeGitCommand,
        })
      ).trim();
      if (!tree) return { blockedReason: 'conflict' as const };

      const parent = (await readRefCommit(repoRoot, scratch, refName, deadlineAtMs, options?.signal)) ?? head;
      const commitArgs = ['commit-tree', tree];
      if (parent) commitArgs.push('-p', parent);
      commitArgs.push('-m', `tidehand-savepoint: ${label}`);
      const commit = (
        await runIsolatedGit(repoRoot, scratch, commitArgs, {
          useTempIndex: true,
          deadlineAtMs,
          signal: options?.signal,
          beforeGitCommand: options?.beforeGitCommand,
        })
      ).trim();
      await runIsolatedGit(repoRoot, scratch, ['update-ref', refName, commit], {
        useTempIndex: true,
        deadlineAtMs,
        signal: options?.signal,
        beforeGitCommand: options?.beforeGitCommand,
      });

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
 * under full fail-closed, uncached per-call driver, hook, submodule, and textconv isolation.
 */
export async function diffGitSavepoints(
  before: GitSavepoint,
  after: GitSavepoint,
  options?: GitSavepointExecOptions,
): Promise<GitTreeDiff> {
  if (before.tree === after.tree || options?.signal?.aborted) return { unifiedDiff: '', files: [] };
  const deadlineAtMs = Date.now() + GIT_SAVEPOINT_DEADLINE_MS;
  try {
    return await withIsolationScratch(async (scratch) => {
      const nameStatusRaw = await runIsolatedGit(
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
        { deadlineAtMs, signal: options?.signal, beforeGitCommand: options?.beforeGitCommand },
      );
      const numstatRaw = await runIsolatedGit(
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
        { deadlineAtMs, signal: options?.signal, beforeGitCommand: options?.beforeGitCommand },
      );
      const unifiedDiff = await runIsolatedGit(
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
        { deadlineAtMs, signal: options?.signal, beforeGitCommand: options?.beforeGitCommand },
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
