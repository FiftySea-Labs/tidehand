import { execFile, execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { HostError, type Handlers } from '../../shared/host';
import { preflightBranchSync, syncBranchZeroToken } from './branch-sync';
import { optionalText, text } from './common';
import { buildStaticSafeGitArgs, detectBlockedGitState, detectGitRepoRoot } from './git-savepoints';
import { within } from './skills';

const repoWorktreeQueues = new Map<string, Promise<unknown>>();
const WORKTREE_FAST_WAIT_MS = 3_000;

/**
 * Serializes worktree mutations per canonical physical Git repository (`realpath`)
 * to prevent concurrent `git worktree add/remove` index lock races.
 */
export async function withRepoWorktreeQueue<T>(workspacePath: string, task: () => Promise<T> | T): Promise<T> {
  const root = detectGitRepoRoot(workspacePath);
  const key = root ? realpathSync(root) : resolve(workspacePath);
  const prev = repoWorktreeQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((res) => {
    release = res;
  });
  const tail = prev.then(
    () => gate,
    () => gate,
  );
  repoWorktreeQueues.set(key, tail);
  await prev.catch(() => {});
  try {
    return await task();
  } finally {
    release();
    if (repoWorktreeQueues.get(key) === tail) {
      repoWorktreeQueues.delete(key);
    }
  }
}

export interface AsyncWorktreeProvisionResult {
  state: 'ready' | 'provisioning';
  worktree?: SessionWorktreeInfo;
  readyPromise: Promise<SessionWorktreeInfo>;
}

/**
 * Two-stage async worktree provisioning: waits up to `fastWaitMs` (default 3s)
 * before returning `{ state: 'provisioning', readyPromise }` so callers can lock
 * session queues without blocking UI or leaking prompts into the primary repo.
 */
export async function createSessionWorktreeFastPath(options: {
  workspacePath: string;
  sessionId: string;
  baseRef?: string;
  fastWaitMs?: number;
}): Promise<AsyncWorktreeProvisionResult> {
  const readyPromise = withRepoWorktreeQueue(options.workspacePath, () =>
    createSessionWorktreeAsync({
      workspacePath: options.workspacePath,
      sessionId: options.sessionId,
      baseRef: options.baseRef,
    }),
  );
  const waitMs = Math.max(50, options.fastWaitMs ?? WORKTREE_FAST_WAIT_MS);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    readyPromise.then((worktree) => ({ state: 'ready' as const, worktree, readyPromise })),
    new Promise<AsyncWorktreeProvisionResult>((res) => {
      timer = setTimeout(() => res({ state: 'provisioning', readyPromise }), waitMs);
    }),
  ]);
  if (timer) clearTimeout(timer);
  return outcome;
}
const GIT_TIMEOUT_MS = 15_000;
const GIT_COLD_PROBE_TIMEOUT_MS = 4_000;
const GIT_FSMONITOR_PROBE_TIMEOUT_MS = 500;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;
const WORKTREE_CONTAINER_DIR = '.worktree';
const DEFAULT_WORKTREE_PROBE_CONCURRENCY = 4;
const DEFAULT_MAX_CONSECUTIVE_TIMEOUTS = 2;
const DIRTY_PROBE_CIRCUIT_COOLDOWN_MS = 30_000;
const MAX_DIRTY_PROBE_CIRCUITS = 256;

interface RepoDirtyProbeCircuit {
  consecutiveTimeouts: number;
  openUntil: number;
  activeControllers: Set<AbortController>;
}

const repoDirtyProbeCircuits = new Map<string, RepoDirtyProbeCircuit>();

function getRepoDirtyProbeCircuit(realRoot: string): RepoDirtyProbeCircuit {
  const existing = repoDirtyProbeCircuits.get(realRoot);
  if (existing) {
    repoDirtyProbeCircuits.delete(realRoot);
    repoDirtyProbeCircuits.set(realRoot, existing);
    return existing;
  }
  while (repoDirtyProbeCircuits.size >= MAX_DIRTY_PROBE_CIRCUITS) {
    let evictKey: string | undefined;
    for (const [key, entry] of repoDirtyProbeCircuits) {
      if (entry.activeControllers.size === 0) {
        evictKey = key;
        break;
      }
    }
    evictKey ??= repoDirtyProbeCircuits.keys().next().value;
    if (evictKey === undefined) break;
    repoDirtyProbeCircuits.delete(evictKey);
  }
  const circuit: RepoDirtyProbeCircuit = { consecutiveTimeouts: 0, openUntil: 0, activeControllers: new Set() };
  repoDirtyProbeCircuits.set(realRoot, circuit);
  return circuit;
}

/** Returns the number of cached repo dirty-probe circuit entries (for tests/diagnostics). */
export function getWorktreeDirtyCircuitCount(): number {
  return repoDirtyProbeCircuits.size;
}

/** Resets per-repo worktree dirty-probe circuit breaker state (for tests or manual recovery). */
export function resetWorktreeDirtyCircuit(workspacePath?: string): void {
  if (!workspacePath) {
    repoDirtyProbeCircuits.clear();
    return;
  }
  const root = detectGitRepoRoot(workspacePath);
  const key = root ? realpathSync(root) : resolve(workspacePath);
  repoDirtyProbeCircuits.delete(key);
}

export interface SessionWorktreeInfo {
  path: string;
  branch?: string;
  head?: string;
  dirtyCount: number;
  dirtyState?: 'known' | 'unknown';
  locked?: boolean;
  lockReason?: string;
  managed: boolean;
}

export interface ListSessionWorktreesAsyncOptions {
  concurrency?: number;
  maxConsecutiveTimeouts?: number;
  dirtyProbeTimeoutMs?: number;
  circuitCooldownMs?: number;
  probeDirty?: (
    worktreePath: string,
    signal?: AbortSignal,
  ) => Promise<{ dirtyCount: number; timedOut?: boolean; failed?: boolean }>;
}

function runGit(
  cwd: string,
  args: string[],
  options?: { timeoutMs?: number; allowBuiltinFsmonitor?: boolean },
): string {
  return execFileSync(
    'git',
    [...buildStaticSafeGitArgs({ allowBuiltinFsmonitor: options?.allowBuiltinFsmonitor }), ...args],
    {
      cwd,
      encoding: 'utf8',
      timeout: options?.timeoutMs ?? GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    },
  );
}

/**
 * Classifies whether a Git child-process failure was caused by a timeout (explicitly
 * excluding `ERR_CHILD_PROCESS_STDIO_MAXBUFFER` buffer-overflow terminations).
 */
export function isGitTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as {
    code?: unknown;
    killed?: unknown;
    signal?: unknown;
    message?: unknown;
    isTimeout?: unknown;
  };
  if (record.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return false;
  if (typeof record.message === 'string' && /maxBuffer/i.test(record.message)) return false;
  if (record.isTimeout === true) return true;
  if (record.code === 'ETIMEDOUT' || record.code === 'ABORT_ERR') return true;
  if (record.killed === true && Boolean(record.signal)) return true;
  return typeof record.message === 'string' && /timed?\s*out/i.test(record.message);
}

/**
 * Executes a Git command asynchronously off the main thread using static isolation args,
 * supporting external `AbortSignal` cancellation without conflating `maxBuffer` overflows with timeouts.
 */
export function runGitAsync(
  cwd: string,
  args: readonly string[],
  options?: { timeoutMs?: number; allowBuiltinFsmonitor?: boolean; signal?: AbortSignal },
): Promise<string> {
  const timeoutMs = options?.timeoutMs ?? GIT_TIMEOUT_MS;
  return new Promise<string>((resolveOut, rejectOut) => {
    const controller = new AbortController();
    let timedOut = false;

    const onExternalAbort = () => controller.abort();
    if (options?.signal) {
      if (options.signal.aborted) {
        const abortErr = Object.assign(new Error('Git command aborted'), { code: 'ABORT_ERR' });
        rejectOut(abortErr);
        return;
      }
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timer.unref?.();

    execFile(
      'git',
      [...buildStaticSafeGitArgs({ allowBuiltinFsmonitor: options?.allowBuiltinFsmonitor }), ...args],
      {
        cwd,
        encoding: 'utf8',
        maxBuffer: GIT_MAX_BUFFER,
        signal: controller.signal,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      },
      (err, stdout) => {
        clearTimeout(timer);
        options?.signal?.removeEventListener('abort', onExternalAbort);
        if (err) {
          if (timedOut) {
            const timeoutErr = Object.assign(new Error(`Git command timed out after ${timeoutMs}ms`), {
              code: 'ETIMEDOUT',
              isTimeout: true,
              cause: err,
            });
            rejectOut(timeoutErr);
            return;
          }
          rejectOut(err);
          return;
        }
        resolveOut(stdout ?? '');
      },
    );
  });
}

/**
 * Probes whether Git's built-in fsmonitor daemon is already running for `cwd`
 * without starting a daemon or executing any repository `core.fsmonitor` hook script.
 */
export function probeBuiltinFsmonitorRunning(cwd: string): boolean {
  try {
    runGit(cwd, ['fsmonitor--daemon', 'status'], { timeoutMs: GIT_FSMONITOR_PROBE_TIMEOUT_MS });
    return true;
  } catch {
    // Built-in fsmonitor daemon is not running or unsupported by this Git version.
    return false;
  }
}

async function probeBuiltinFsmonitorRunningAsync(cwd: string): Promise<boolean> {
  try {
    await runGitAsync(cwd, ['fsmonitor--daemon', 'status'], { timeoutMs: GIT_FSMONITOR_PROBE_TIMEOUT_MS });
    return true;
  } catch {
    return false;
  }
}

function resolveGitDirSync(cwd: string, flag: '--git-dir' | '--git-common-dir'): string | undefined {
  try {
    const raw = runGit(cwd, ['rev-parse', flag], { timeoutMs: 2_000 }).trim();
    return raw ? resolve(cwd, raw) : undefined;
  } catch {
    // Directory may not exist or may not be a valid Git worktree.
    return undefined;
  }
}

async function resolveGitDirAsync(cwd: string, flag: '--git-dir' | '--git-common-dir'): Promise<string | undefined> {
  try {
    const raw = (await runGitAsync(cwd, ['rev-parse', flag], { timeoutMs: 2_000 })).trim();
    return raw ? resolve(cwd, raw) : undefined;
  } catch {
    return undefined;
  }
}

function extractErrorText(error: unknown): string {
  if (!error) return '';
  if (typeof error === 'string') return error;
  if (typeof error === 'object') {
    const rec = error as { stderr?: unknown; stdout?: unknown; message?: unknown };
    const parts: string[] = [];
    if (typeof rec.stderr === 'string') parts.push(rec.stderr);
    else if (Buffer.isBuffer(rec.stderr)) parts.push(rec.stderr.toString('utf8'));
    if (typeof rec.message === 'string') parts.push(rec.message);
    return parts.join('\n');
  }
  return String(error);
}

/**
 * Inspects worktree lock markers (`locked`) and Git repository lock files (`index.lock`, `HEAD.lock`),
 * as well as Git command stderr, returning a structured `HostError` when a lock blocks the operation.
 */
export function detectGitLockError(
  repoRoot: string,
  options?: { worktreePath?: string; checkWorktreeLock?: boolean; rawError?: unknown },
): HostError | undefined {
  const dirsToCheck = new Set<string>();
  const commonDir = resolveGitDirSync(repoRoot, '--git-common-dir');
  if (commonDir) dirsToCheck.add(commonDir);
  const rootGitDir = resolveGitDirSync(repoRoot, '--git-dir');
  if (rootGitDir) dirsToCheck.add(rootGitDir);

  let wtGitDir: string | undefined;
  if (options?.worktreePath && existsSync(options.worktreePath)) {
    wtGitDir = resolveGitDirSync(options.worktreePath, '--git-dir');
    if (wtGitDir) dirsToCheck.add(wtGitDir);
  }

  if (options?.checkWorktreeLock && wtGitDir) {
    const wtLockFile = join(wtGitDir, 'locked');
    if (existsSync(wtLockFile)) {
      let reason = '';
      try {
        reason = readFileSync(wtLockFile, 'utf8').trim();
      } catch {
        // Best-effort lock reason read.
      }
      return new HostError('WORKTREE_LOCKED', {
        path: options.worktreePath,
        lockPath: wtLockFile,
        ...(reason ? { reason } : {}),
      });
    }
  }

  for (const gitDir of dirsToCheck) {
    const indexLock = join(gitDir, 'index.lock');
    if (existsSync(indexLock)) {
      return new HostError('GIT_INDEX_LOCKED', { path: options?.worktreePath ?? repoRoot, lockPath: indexLock });
    }
    const headLock = join(gitDir, 'HEAD.lock');
    if (existsSync(headLock)) {
      return new HostError('GIT_HEAD_LOCKED', { path: options?.worktreePath ?? repoRoot, lockPath: headLock });
    }
  }

  const errText = extractErrorText(options?.rawError);
  if (errText) {
    if (/cannot remove a locked working tree|working tree is locked|is locked/i.test(errText)) {
      return new HostError('WORKTREE_LOCKED', { path: options?.worktreePath ?? repoRoot, message: errText.trim() });
    }
    if (/index\.lock/i.test(errText)) {
      return new HostError('GIT_INDEX_LOCKED', { path: options?.worktreePath ?? repoRoot, message: errText.trim() });
    }
    if (/HEAD\.lock/i.test(errText)) {
      return new HostError('GIT_HEAD_LOCKED', { path: options?.worktreePath ?? repoRoot, message: errText.trim() });
    }
  }
  return undefined;
}

async function detectGitLockErrorAsync(
  repoRoot: string,
  options?: { worktreePath?: string; checkWorktreeLock?: boolean; rawError?: unknown },
): Promise<HostError | undefined> {
  const dirsToCheck = new Set<string>();
  const [commonDir, rootGitDir, wtGitDir] = await Promise.all([
    resolveGitDirAsync(repoRoot, '--git-common-dir'),
    resolveGitDirAsync(repoRoot, '--git-dir'),
    options?.worktreePath && existsSync(options.worktreePath)
      ? resolveGitDirAsync(options.worktreePath, '--git-dir')
      : Promise.resolve(undefined),
  ]);
  if (commonDir) dirsToCheck.add(commonDir);
  if (rootGitDir) dirsToCheck.add(rootGitDir);
  if (wtGitDir) dirsToCheck.add(wtGitDir);

  if (options?.checkWorktreeLock && wtGitDir) {
    const wtLockFile = join(wtGitDir, 'locked');
    if (existsSync(wtLockFile)) {
      let reason = '';
      try {
        reason = (await readFile(wtLockFile, 'utf8')).trim();
      } catch {
        // Best-effort lock reason read.
      }
      return new HostError('WORKTREE_LOCKED', {
        path: options.worktreePath,
        lockPath: wtLockFile,
        ...(reason ? { reason } : {}),
      });
    }
  }

  for (const gitDir of dirsToCheck) {
    const indexLock = join(gitDir, 'index.lock');
    if (existsSync(indexLock)) {
      return new HostError('GIT_INDEX_LOCKED', { path: options?.worktreePath ?? repoRoot, lockPath: indexLock });
    }
    const headLock = join(gitDir, 'HEAD.lock');
    if (existsSync(headLock)) {
      return new HostError('GIT_HEAD_LOCKED', { path: options?.worktreePath ?? repoRoot, lockPath: headLock });
    }
  }

  const errText = extractErrorText(options?.rawError);
  if (errText) {
    if (/cannot remove a locked working tree|working tree is locked|is locked/i.test(errText)) {
      return new HostError('WORKTREE_LOCKED', { path: options?.worktreePath ?? repoRoot, message: errText.trim() });
    }
    if (/index\.lock/i.test(errText)) {
      return new HostError('GIT_INDEX_LOCKED', { path: options?.worktreePath ?? repoRoot, message: errText.trim() });
    }
    if (/HEAD\.lock/i.test(errText)) {
      return new HostError('GIT_HEAD_LOCKED', { path: options?.worktreePath ?? repoRoot, message: errText.trim() });
    }
  }
  return undefined;
}

function sanitizeWorktreeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (!cleaned) throw new HostError('INVALID_FIELD', { field: 'sessionId' });
  return cleaned;
}

/**
 * Ensures `.worktree/` is ignored locally via `.git/info/exclude` without dirtying tracked `.gitignore`.
 */
function ensureLocalWorktreeExclude(repoRoot: string): void {
  try {
    const excludeRel = runGit(repoRoot, ['rev-parse', '--git-path', 'info/exclude']).trim();
    if (!excludeRel) return;
    const excludePath = resolve(repoRoot, excludeRel);
    mkdirSync(resolve(excludePath, '..'), { recursive: true });
    const existing = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : '';
    const lines = existing.split(/\r?\n/).map((line) => line.trim());
    if (!lines.includes('.worktree/') && !lines.includes('.worktree')) {
      const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
      appendFileSync(excludePath, `${prefix}.worktree/\n`, 'utf8');
    }
  } catch {
    // Non-fatal; repository may already ignore `.worktree/` in `.gitignore`.
  }
}

async function ensureLocalWorktreeExcludeAsync(repoRoot: string): Promise<void> {
  try {
    const excludeRel = (await runGitAsync(repoRoot, ['rev-parse', '--git-path', 'info/exclude'])).trim();
    if (!excludeRel) return;
    const excludePath = resolve(repoRoot, excludeRel);
    await mkdir(resolve(excludePath, '..'), { recursive: true });
    const existing = existsSync(excludePath) ? await readFile(excludePath, 'utf8') : '';
    const lines = existing.split(/\r?\n/).map((line) => line.trim());
    if (!lines.includes('.worktree/') && !lines.includes('.worktree')) {
      const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
      await appendFile(excludePath, `${prefix}.worktree/\n`, 'utf8');
    }
  } catch {
    // Non-fatal; repository may already ignore `.worktree/` in `.gitignore`.
  }
}

function countDirtyFiles(
  worktreePath: string,
  options?: { hot?: boolean; failClosed?: boolean; repoRoot?: string },
): { dirtyCount: number; dirtyState: 'known' | 'unknown' } {
  try {
    const allowBuiltinFsmonitor = options?.hot === true ? probeBuiltinFsmonitorRunning(worktreePath) : false;
    const out = runGit(worktreePath, ['status', '--porcelain=v1'], {
      timeoutMs: options?.hot === true ? GIT_TIMEOUT_MS : GIT_COLD_PROBE_TIMEOUT_MS,
      allowBuiltinFsmonitor,
    });
    return {
      dirtyCount: out.split(/\r?\n/).filter((line) => line.trim().length > 0).length,
      dirtyState: 'known',
    };
  } catch (error) {
    if (options?.failClosed) {
      const lockErr = options.repoRoot
        ? detectGitLockError(options.repoRoot, { worktreePath, checkWorktreeLock: true, rawError: error })
        : undefined;
      if (lockErr) throw lockErr;
      throw new HostError('WORKTREE_DIRTY', {
        statusUnknown: true,
        reason: 'Unable to verify worktree cleanliness; pass force=true to remove anyway.',
        message: error instanceof Error ? error.message : String(error),
      });
    }
    return { dirtyCount: 0, dirtyState: 'unknown' };
  }
}

async function countDirtyFilesAsync(
  worktreePath: string,
  timeoutMs: number,
  options?: { hot?: boolean; signal?: AbortSignal },
): Promise<{ dirtyCount: number; timedOut?: boolean; failed?: boolean; error?: unknown }> {
  try {
    const allowBuiltinFsmonitor = options?.hot === true ? await probeBuiltinFsmonitorRunningAsync(worktreePath) : false;
    const out = await runGitAsync(worktreePath, ['status', '--porcelain=v1'], {
      timeoutMs,
      allowBuiltinFsmonitor,
      signal: options?.signal,
    });
    return { dirtyCount: out.split(/\r?\n/).filter((line) => line.trim().length > 0).length };
  } catch (error) {
    if (isGitTimeoutError(error)) {
      return { dirtyCount: 0, timedOut: true, error };
    }
    return { dirtyCount: 0, failed: true, error };
  }
}

interface ParsedWorktreeEntry {
  path: string;
  head?: string;
  branch?: string;
  locked?: boolean;
  lockReason?: string;
}

function parsePorcelainWorktreeEntries(raw: string, containerDir: string): ParsedWorktreeEntry[] {
  const entries: ParsedWorktreeEntry[] = [];
  let current: { path?: string; head?: string; branch?: string; locked?: boolean; lockReason?: string } = {};

  const flush = () => {
    if (!current.path) return;
    let normalizedPath = resolve(current.path);
    try {
      normalizedPath = realpathSync(normalizedPath);
    } catch {
      // Directory may have been removed externally before pruning.
    }
    const managed = within(containerDir, normalizedPath) && normalizedPath !== containerDir;
    if (managed) {
      entries.push({
        path: normalizedPath,
        head: current.head,
        branch: current.branch,
        ...(current.locked ? { locked: true, ...(current.lockReason ? { lockReason: current.lockReason } : {}) } : {}),
      });
    }
    current = {};
  };

  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) {
      flush();
      continue;
    }
    if (line.startsWith('worktree ')) current.path = line.slice('worktree '.length).trim();
    else if (line.startsWith('HEAD ')) current.head = line.slice('HEAD '.length).trim();
    else if (line.startsWith('branch '))
      current.branch = line
        .slice('branch '.length)
        .trim()
        .replace(/^refs\/heads\//, '');
    else if (line === 'locked' || line.startsWith('locked ')) {
      current.locked = true;
      const reason = line.slice('locked'.length).trim();
      if (reason) current.lockReason = reason;
    }
  }
  flush();
  return entries;
}

/**
 * Asynchronously lists TideHand-managed session worktrees under `<repoRoot>/.worktree/`
 * with bounded dirty-probe concurrency and a consecutive-timeout circuit breaker.
 */
export async function listSessionWorktreesAsync(
  workspacePath: string,
  options?: ListSessionWorktreesAsyncOptions,
): Promise<SessionWorktreeInfo[]> {
  const repoRoot = detectGitRepoRoot(workspacePath);
  if (!repoRoot) throw new HostError('NOT_A_GIT_REPO');

  const realRoot = realpathSync(repoRoot);
  const containerDir = join(realRoot, WORKTREE_CONTAINER_DIR);
  const raw = await runGitAsync(realRoot, ['worktree', 'list', '--porcelain'], {
    timeoutMs: GIT_TIMEOUT_MS,
    allowBuiltinFsmonitor: false,
  });

  const entries = parsePorcelainWorktreeEntries(raw, containerDir);
  if (entries.length === 0) return [];

  const concurrency = Math.max(1, Math.min(8, Math.floor(options?.concurrency ?? DEFAULT_WORKTREE_PROBE_CONCURRENCY)));
  const maxConsecutiveTimeouts = Math.max(
    1,
    Math.floor(options?.maxConsecutiveTimeouts ?? DEFAULT_MAX_CONSECUTIVE_TIMEOUTS),
  );
  const dirtyProbeTimeoutMs = Math.max(100, options?.dirtyProbeTimeoutMs ?? GIT_COLD_PROBE_TIMEOUT_MS);
  const circuitCooldownMs = Math.max(100, options?.circuitCooldownMs ?? DIRTY_PROBE_CIRCUIT_COOLDOWN_MS);
  const probeDirty =
    options?.probeDirty ??
    ((wtPath: string, signal?: AbortSignal) => countDirtyFilesAsync(wtPath, dirtyProbeTimeoutMs, { signal }));

  const circuit = getRepoDirtyProbeCircuit(realRoot);
  if (circuit.openUntil > 0 && Date.now() >= circuit.openUntil) {
    // Cooldown expired: allow fresh probing.
    circuit.openUntil = 0;
    circuit.consecutiveTimeouts = 0;
  }

  const results = new Array<SessionWorktreeInfo>(entries.length);
  let nextIndex = 0;

  const isCircuitOpen = () => circuit.openUntil > Date.now();
  const tripCircuit = () => {
    circuit.openUntil = Date.now() + circuitCooldownMs;
    for (const ctrl of circuit.activeControllers) {
      ctrl.abort();
    }
    circuit.activeControllers.clear();
  };

  const worker = async () => {
    while (nextIndex < entries.length) {
      const idx = nextIndex;
      nextIndex += 1;
      const entry = entries[idx];
      if (!entry) continue;

      if (!existsSync(entry.path)) {
        results[idx] = { ...entry, dirtyCount: 0, dirtyState: 'known', managed: true };
        continue;
      }

      if (isCircuitOpen()) {
        results[idx] = { ...entry, dirtyCount: 0, dirtyState: 'unknown', managed: true };
        continue;
      }

      const probeController = new AbortController();
      circuit.activeControllers.add(probeController);
      let probe: { dirtyCount: number; timedOut?: boolean; failed?: boolean };
      try {
        probe = await probeDirty(entry.path, probeController.signal);
      } finally {
        circuit.activeControllers.delete(probeController);
      }

      if (probe.timedOut || probeController.signal.aborted) {
        if (!probeController.signal.aborted) {
          circuit.consecutiveTimeouts += 1;
          if (circuit.consecutiveTimeouts >= maxConsecutiveTimeouts) {
            tripCircuit();
          }
        }
        results[idx] = { ...entry, dirtyCount: 0, dirtyState: 'unknown', managed: true };
      } else if (probe.failed) {
        results[idx] = { ...entry, dirtyCount: 0, dirtyState: 'unknown', managed: true };
      } else {
        circuit.consecutiveTimeouts = 0;
        results[idx] = { ...entry, dirtyCount: probe.dirtyCount, dirtyState: 'known', managed: true };
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, entries.length) }, () => worker()));
  return results;
}

/**
 * Lists TideHand-managed session worktrees under `<repoRoot>/.worktree/`.
 */
export function listSessionWorktrees(workspacePath: string): SessionWorktreeInfo[] {
  const repoRoot = detectGitRepoRoot(workspacePath);
  if (!repoRoot) throw new HostError('NOT_A_GIT_REPO');

  const realRoot = realpathSync(repoRoot);
  const containerDir = join(realRoot, WORKTREE_CONTAINER_DIR);
  const raw = runGit(realRoot, ['worktree', 'list', '--porcelain']);
  const entries = parsePorcelainWorktreeEntries(raw, containerDir);
  return entries.map((entry) => {
    const dirty = existsSync(entry.path)
      ? countDirtyFiles(entry.path, { hot: false })
      : { dirtyCount: 0, dirtyState: 'known' as const };
    return {
      ...entry,
      dirtyCount: dirty.dirtyCount,
      dirtyState: dirty.dirtyState,
      managed: true,
    };
  });
}

/**
 * Asynchronously creates an isolated Git worktree under `<repoRoot>/.worktree/session-<slug>`
 * on branch `tidehand/session-<slug>` without blocking the main thread.
 */
export async function createSessionWorktreeAsync(options: {
  workspacePath: string;
  sessionId: string;
  baseRef?: string;
}): Promise<SessionWorktreeInfo> {
  const repoRoot = detectGitRepoRoot(options.workspacePath);
  if (!repoRoot) throw new HostError('NOT_A_GIT_REPO');

  const realRoot = realpathSync(repoRoot);
  const preLockError = await detectGitLockErrorAsync(realRoot);
  if (preLockError) throw preLockError;

  const blocked = detectBlockedGitState(realRoot);
  if (blocked) throw new HostError('GIT_STATE_BLOCKED', { reason: blocked });

  const slug = sanitizeWorktreeSlug(options.sessionId);
  const containerDir = join(realRoot, WORKTREE_CONTAINER_DIR);
  await mkdir(containerDir, { recursive: true });
  await ensureLocalWorktreeExcludeAsync(realRoot);

  const worktreePath = join(containerDir, `session-${slug}`);
  if (!within(containerDir, worktreePath)) {
    throw new HostError('RESOURCE_OUT_OF_SCOPE');
  }

  const branchName = `tidehand/session-${slug}`;
  if (existsSync(worktreePath)) {
    const existingList = await listSessionWorktreesAsync(realRoot);
    const existing = existingList.find((item) => item.path === realpathSync(worktreePath));
    if (existing) return existing;
    throw new HostError('WORKTREE_ALREADY_EXISTS', { path: worktreePath });
  }

  const baseRef = options.baseRef?.trim() || 'HEAD';
  if (!/^[a-zA-Z0-9._/@^~-]+$/.test(baseRef) || baseRef.startsWith('-')) {
    throw new HostError('INVALID_FIELD', { field: 'baseRef' });
  }

  let branchExists = false;
  try {
    await runGitAsync(realRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${branchName}`]);
    branchExists = true;
  } catch {
    branchExists = false;
  }

  try {
    if (branchExists) {
      await runGitAsync(realRoot, ['worktree', 'add', worktreePath, branchName]);
    } else {
      await runGitAsync(realRoot, ['worktree', 'add', '-b', branchName, worktreePath, baseRef]);
    }
  } catch (error) {
    const lockError = await detectGitLockErrorAsync(realRoot, { worktreePath, rawError: error });
    if (lockError) throw lockError;
    throw new HostError('WORKTREE_CREATE_FAILED', {
      message: error instanceof Error ? error.message : String(error),
    });
  }

  const head = (await runGitAsync(worktreePath, ['rev-parse', 'HEAD'])).trim();
  return {
    path: realpathSync(worktreePath),
    branch: branchName,
    head,
    dirtyCount: 0,
    dirtyState: 'known',
    managed: true,
  };
}

/**
 * Creates an isolated Git worktree under `<repoRoot>/.worktree/session-<slug>` on branch
 * `tidehand/session-<slug>` for concurrent BOT/Flow execution without colliding with the primary working copy.
 */
export function createSessionWorktree(options: {
  workspacePath: string;
  sessionId: string;
  baseRef?: string;
}): SessionWorktreeInfo {
  const repoRoot = detectGitRepoRoot(options.workspacePath);
  if (!repoRoot) throw new HostError('NOT_A_GIT_REPO');

  const realRoot = realpathSync(repoRoot);
  const preLockError = detectGitLockError(realRoot);
  if (preLockError) throw preLockError;

  const blocked = detectBlockedGitState(realRoot);
  if (blocked) throw new HostError('GIT_STATE_BLOCKED', { reason: blocked });

  const slug = sanitizeWorktreeSlug(options.sessionId);
  const containerDir = join(realRoot, WORKTREE_CONTAINER_DIR);
  mkdirSync(containerDir, { recursive: true });
  ensureLocalWorktreeExclude(realRoot);

  const worktreePath = join(containerDir, `session-${slug}`);
  if (!within(containerDir, worktreePath)) {
    throw new HostError('RESOURCE_OUT_OF_SCOPE');
  }

  const branchName = `tidehand/session-${slug}`;
  if (existsSync(worktreePath)) {
    const existing = listSessionWorktrees(realRoot).find((item) => item.path === realpathSync(worktreePath));
    if (existing) return existing;
    throw new HostError('WORKTREE_ALREADY_EXISTS', { path: worktreePath });
  }

  const baseRef = options.baseRef?.trim() || 'HEAD';
  if (!/^[a-zA-Z0-9._/@^~-]+$/.test(baseRef) || baseRef.startsWith('-')) {
    throw new HostError('INVALID_FIELD', { field: 'baseRef' });
  }

  // Reuse branch if it already exists without a worktree, otherwise create fresh from baseRef.
  let branchExists = false;
  try {
    runGit(realRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${branchName}`]);
    branchExists = true;
  } catch {
    branchExists = false;
  }

  try {
    if (branchExists) {
      runGit(realRoot, ['worktree', 'add', worktreePath, branchName]);
    } else {
      runGit(realRoot, ['worktree', 'add', '-b', branchName, worktreePath, baseRef]);
    }
  } catch (error) {
    const lockError = detectGitLockError(realRoot, { worktreePath, rawError: error });
    if (lockError) throw lockError;
    throw new HostError('WORKTREE_CREATE_FAILED', {
      message: error instanceof Error ? error.message : String(error),
    });
  }

  const head = runGit(worktreePath, ['rev-parse', 'HEAD']).trim();
  return {
    path: realpathSync(worktreePath),
    branch: branchName,
    head,
    dirtyCount: 0,
    dirtyState: 'known',
    managed: true,
  };
}

/**
 * Safely removes a TideHand-managed session worktree inside `<repoRoot>/.worktree/`.
 * Refuses removal when uncommitted changes exist or the worktree is locked unless `force: true` is passed.
 */
export function removeSessionWorktree(options: {
  workspacePath: string;
  worktreePath: string;
  force?: boolean;
  deleteBranch?: boolean;
}): { removed: boolean; branchDeleted: boolean } {
  const repoRoot = detectGitRepoRoot(options.workspacePath);
  if (!repoRoot) throw new HostError('NOT_A_GIT_REPO');

  const realRoot = realpathSync(repoRoot);
  const containerDir = join(realRoot, WORKTREE_CONTAINER_DIR);
  const resolvedTarget = existsSync(options.worktreePath)
    ? realpathSync(options.worktreePath)
    : resolve(options.worktreePath);

  if (!within(containerDir, resolvedTarget) || resolvedTarget === containerDir) {
    throw new HostError('RESOURCE_OUT_OF_SCOPE');
  }

  const preLockError = detectGitLockError(realRoot, {
    worktreePath: resolvedTarget,
    checkWorktreeLock: options.force !== true,
  });
  if (preLockError) throw preLockError;

  const listedRaw = runGit(realRoot, ['worktree', 'list', '--porcelain']);
  const listed = parsePorcelainWorktreeEntries(listedRaw, containerDir).find((item) => item.path === resolvedTarget);
  if (!listed) {
    throw new HostError('WORKTREE_NOT_FOUND');
  }

  if (listed.locked && options.force !== true) {
    throw new HostError('WORKTREE_LOCKED', {
      path: resolvedTarget,
      ...(listed.lockReason ? { reason: listed.lockReason } : {}),
    });
  }

  if (options.force !== true && existsSync(resolvedTarget)) {
    const dirty = countDirtyFiles(resolvedTarget, { hot: true, failClosed: true, repoRoot: realRoot });
    if (dirty.dirtyCount > 0) {
      throw new HostError('WORKTREE_DIRTY', { dirtyCount: dirty.dirtyCount });
    }
  }

  const removeArgs = ['worktree', 'remove'];
  if (options.force) {
    removeArgs.push('--force');
    if (listed.locked) removeArgs.push('--force');
  }
  removeArgs.push(resolvedTarget);
  try {
    runGit(realRoot, removeArgs);
  } catch (error) {
    const lockError = detectGitLockError(realRoot, {
      worktreePath: resolvedTarget,
      checkWorktreeLock: true,
      rawError: error,
    });
    if (lockError) throw lockError;
    throw error;
  }

  let branchDeleted = false;
  if (options.deleteBranch !== false && listed.branch?.startsWith('tidehand/session-')) {
    try {
      runGit(realRoot, ['branch', options.force ? '-D' : '-d', listed.branch]);
      branchDeleted = true;
    } catch {
      // Keep branch if it holds unmerged commits and force was not requested.
    }
  }

  return { removed: true, branchDeleted };
}

/**
 * Asynchronously removes a TideHand-managed session worktree inside `<repoRoot>/.worktree/`.
 * Fails closed when `git status` errors or uncommitted changes exist unless `force: true` is passed.
 */
export async function removeSessionWorktreeAsync(options: {
  workspacePath: string;
  worktreePath: string;
  force?: boolean;
  deleteBranch?: boolean;
  probeDirty?: (
    worktreePath: string,
  ) => Promise<{ dirtyCount: number; timedOut?: boolean; failed?: boolean; error?: unknown }>;
}): Promise<{ removed: boolean; branchDeleted: boolean }> {
  const repoRoot = detectGitRepoRoot(options.workspacePath);
  if (!repoRoot) throw new HostError('NOT_A_GIT_REPO');

  const realRoot = realpathSync(repoRoot);
  const containerDir = join(realRoot, WORKTREE_CONTAINER_DIR);
  const resolvedTarget = existsSync(options.worktreePath)
    ? realpathSync(options.worktreePath)
    : resolve(options.worktreePath);

  if (!within(containerDir, resolvedTarget) || resolvedTarget === containerDir) {
    throw new HostError('RESOURCE_OUT_OF_SCOPE');
  }

  const preLockError = await detectGitLockErrorAsync(realRoot, {
    worktreePath: resolvedTarget,
    checkWorktreeLock: options.force !== true,
  });
  if (preLockError) throw preLockError;

  const listedRaw = await runGitAsync(realRoot, ['worktree', 'list', '--porcelain']);
  const listed = parsePorcelainWorktreeEntries(listedRaw, containerDir).find((item) => item.path === resolvedTarget);
  if (!listed) {
    throw new HostError('WORKTREE_NOT_FOUND');
  }

  if (listed.locked && options.force !== true) {
    throw new HostError('WORKTREE_LOCKED', {
      path: resolvedTarget,
      ...(listed.lockReason ? { reason: listed.lockReason } : {}),
    });
  }

  if (options.force !== true && existsSync(resolvedTarget)) {
    const probe = options.probeDirty
      ? await options.probeDirty(resolvedTarget)
      : await countDirtyFilesAsync(resolvedTarget, GIT_TIMEOUT_MS, { hot: true });
    if (probe.timedOut || probe.failed) {
      const lockError = await detectGitLockErrorAsync(realRoot, {
        worktreePath: resolvedTarget,
        checkWorktreeLock: true,
        rawError: probe.error,
      });
      if (lockError) throw lockError;
      throw new HostError('WORKTREE_DIRTY', {
        statusUnknown: true,
        reason: 'Unable to verify worktree cleanliness; pass force=true to remove anyway.',
      });
    }
    if (probe.dirtyCount > 0) {
      throw new HostError('WORKTREE_DIRTY', { dirtyCount: probe.dirtyCount });
    }
  }

  const removeArgs = ['worktree', 'remove'];
  if (options.force) {
    removeArgs.push('--force');
    if (listed.locked) removeArgs.push('--force');
  }
  removeArgs.push(resolvedTarget);
  try {
    await runGitAsync(realRoot, removeArgs);
  } catch (error) {
    const lockError = await detectGitLockErrorAsync(realRoot, {
      worktreePath: resolvedTarget,
      checkWorktreeLock: true,
      rawError: error,
    });
    if (lockError) throw lockError;
    throw error;
  }

  let branchDeleted = false;
  if (options.deleteBranch !== false && listed.branch?.startsWith('tidehand/session-')) {
    try {
      await runGitAsync(realRoot, ['branch', options.force ? '-D' : '-d', listed.branch]);
      branchDeleted = true;
    } catch {
      // Keep branch if it holds unmerged commits and force was not requested.
    }
  }

  return { removed: true, branchDeleted };
}

export function createGitWorktreeHandlers(): Handlers {
  return {
    'worktrees.list': (input) => {
      const workspacePath = text(input.workspacePath ?? input.cwd, 'workspacePath', 4096);
      return listSessionWorktreesAsync(workspacePath);
    },
    'worktrees.create': (input) => {
      const workspacePath = text(input.workspacePath ?? input.cwd, 'workspacePath', 4096);
      const sessionId = text(input.sessionId, 'sessionId', 200);
      const baseRef = optionalText(input.baseRef, 'baseRef', 200);
      return withRepoWorktreeQueue(workspacePath, () =>
        createSessionWorktreeAsync({ workspacePath, sessionId, baseRef }),
      );
    },
    'worktrees.preflightSync': (input) => {
      const workspacePath = text(input.workspacePath ?? input.cwd, 'workspacePath', 4096);
      const localRef = text(input.localRef ?? input.localBranch, 'localRef', 200);
      const targetRef = text(input.targetRef, 'targetRef', 200);
      return preflightBranchSync(workspacePath, localRef, targetRef);
    },
    'worktrees.syncBranch': (input) => {
      const workspacePath = text(input.workspacePath ?? input.cwd, 'workspacePath', 4096);
      const localBranch = text(input.localBranch, 'localBranch', 200);
      const targetRef = text(input.targetRef, 'targetRef', 200);
      const strategy = input.strategy === 'rebase' ? 'rebase' : 'fast_forward';
      return withRepoWorktreeQueue(workspacePath, () =>
        syncBranchZeroToken(workspacePath, { localBranch, targetRef, strategy }),
      );
    },
    'worktrees.remove': (input) => {
      const workspacePath = text(input.workspacePath ?? input.cwd, 'workspacePath', 4096);
      const worktreePath = text(input.worktreePath ?? input.path, 'worktreePath', 4096);
      return withRepoWorktreeQueue(workspacePath, () =>
        removeSessionWorktreeAsync({
          workspacePath,
          worktreePath,
          force: input.force === true,
          deleteBranch: input.deleteBranch !== false,
        }),
      );
    },
  };
}
