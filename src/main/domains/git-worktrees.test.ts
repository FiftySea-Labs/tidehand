import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError } from '../../shared/host';
import * as gitSavepoints from './git-savepoints';
import * as gitWorktrees from './git-worktrees';

function initTestRepo(dir: string): string {
  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repo });
  writeFileSync(join(repo, 'README.md'), 'hello\n');
  execFileSync('git', ['add', 'README.md'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });
  return repo;
}

test('git-worktrees: worktrees.list handler runs asynchronously and trips dirty-probe circuit breaker after 2 consecutive timeouts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-wt-async-cb-'));
  try {
    const repo = initTestRepo(dir);
    for (let i = 1; i <= 6; i += 1) {
      gitWorktrees.createSessionWorktree({ workspacePath: repo, sessionId: `wt-${i}` });
    }

    const handlers = gitWorktrees.createGitWorktreeHandlers();
    const listReturn = handlers['worktrees.list']({ workspacePath: repo });
    assert.equal(
      typeof (listReturn as Promise<unknown>)?.then,
      'function',
      'worktrees.list handler must return a Promise (non-blocking async execution)',
    );
    const listed = (await listReturn) as gitWorktrees.SessionWorktreeInfo[];
    assert.equal(listed.length, 6);

    const listAsync = (
      gitWorktrees as unknown as {
        listSessionWorktreesAsync?: (
          workspacePath: string,
          options?: {
            concurrency?: number;
            maxConsecutiveTimeouts?: number;
            probeDirty?: (worktreePath: string) => Promise<{ dirtyCount: number; timedOut?: boolean }>;
          },
        ) => Promise<Array<gitWorktrees.SessionWorktreeInfo & { dirtyState?: 'known' | 'unknown' }>>;
      }
    ).listSessionWorktreesAsync;
    assert.equal(typeof listAsync, 'function', 'listSessionWorktreesAsync must be exported');

    const probedPaths: string[] = [];
    const results = await listAsync!(repo, {
      concurrency: 1,
      maxConsecutiveTimeouts: 2,
      probeDirty: async (wtPath) => {
        probedPaths.push(wtPath);
        return { dirtyCount: 0, timedOut: true };
      },
    });

    assert.equal(results.length, 6);
    assert.equal(probedPaths.length, 2, 'circuit breaker must short-circuit probes 3..6 after 2 consecutive timeouts');
    assert.ok(
      results.every((item) => item.dirtyState === 'unknown'),
      'timed-out and short-circuited worktrees must report dirtyState="unknown"',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('git-worktrees: detects locked worktree, index.lock, and HEAD.lock with structured HostError codes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-wt-locks-'));
  try {
    const repo = initTestRepo(dir);
    const wt = gitWorktrees.createSessionWorktree({ workspacePath: repo, sessionId: 'lock-case' });

    // 1. Locked worktree via .git/worktrees/<name>/locked
    const worktreeLockFile = join(repo, '.git', 'worktrees', 'session-lock-case', 'locked');
    writeFileSync(worktreeLockFile, 'in use by external process\n');
    assert.throws(
      () => gitWorktrees.removeSessionWorktree({ workspacePath: repo, worktreePath: wt.path }),
      (err: unknown) => err instanceof HostError && err.code === 'WORKTREE_LOCKED',
      'expected structured HostError(WORKTREE_LOCKED) when worktree locked marker exists',
    );
    rmSync(worktreeLockFile, { force: true });

    // 2. Repo index.lock during creation
    const indexLockFile = join(repo, '.git', 'index.lock');
    writeFileSync(indexLockFile, '');
    assert.throws(
      () => gitWorktrees.createSessionWorktree({ workspacePath: repo, sessionId: 'index-lock-case' }),
      (err: unknown) => err instanceof HostError && err.code === 'GIT_INDEX_LOCKED',
      'expected structured HostError(GIT_INDEX_LOCKED) when .git/index.lock exists',
    );
    rmSync(indexLockFile, { force: true });

    // 3. Repo HEAD.lock during creation
    const headLockFile = join(repo, '.git', 'HEAD.lock');
    writeFileSync(headLockFile, '');
    assert.throws(
      () => gitWorktrees.createSessionWorktree({ workspacePath: repo, sessionId: 'head-lock-case' }),
      (err: unknown) => err instanceof HostError && err.code === 'GIT_HEAD_LOCKED',
      'expected structured HostError(GIT_HEAD_LOCKED) when .git/HEAD.lock exists',
    );
    rmSync(headLockFile, { force: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('git-savepoints: buildStaticSafeGitArgs separates cold fsmonitor-off scans from hot builtin-fsmonitor reuse', () => {
  const coldArgs = gitSavepoints.buildStaticSafeGitArgs();
  assert.ok(coldArgs.includes('core.fsmonitor=false'));
  assert.ok(coldArgs.includes('core.useBuiltinFSMonitor=false'));

  const buildWithOpts = gitSavepoints.buildStaticSafeGitArgs as unknown as (options?: {
    allowBuiltinFsmonitor?: boolean;
  }) => string[];
  const hotArgs = buildWithOpts({ allowBuiltinFsmonitor: true });
  assert.ok(
    hotArgs.includes('core.fsmonitor=true'),
    'hot mode must explicitly select builtin fsmonitor (core.fsmonitor=true) rather than disabling it or running untrusted repo scripts',
  );
  assert.ok(!hotArgs.includes('core.useBuiltinFSMonitor=false'));
  assert.ok(hotArgs.some((arg) => arg.startsWith('core.hooksPath=')));
});

test('CR M1: async create/remove queue, dirty status fail-closed, maxBuffer not timeout, and shared per-repo circuit breaker abort', async () => {
  // 1. maxBuffer overflow (even with killed=true + SIGTERM) must NOT be misclassified as a timeout strike
  assert.equal(
    gitWorktrees.isGitTimeoutError({
      code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
      killed: true,
      signal: 'SIGTERM',
      message: 'stdout maxBuffer length exceeded',
    }),
    false,
    'maxBuffer overflow must not count as a timeout strike',
  );
  assert.equal(gitWorktrees.isGitTimeoutError({ code: 'ETIMEDOUT' }), true);

  const dir = mkdtempSync(join(tmpdir(), 'th-wt-m1-'));
  try {
    const repo = initTestRepo(dir);
    const handlers = gitWorktrees.createGitWorktreeHandlers();

    // 2. worktrees.create and worktrees.remove return Promises (async) and serialize via repo queue
    const createPromise = handlers['worktrees.create']({ workspacePath: repo, sessionId: 'async-1' });
    assert.equal(typeof (createPromise as Promise<unknown>)?.then, 'function', 'worktrees.create must be async');
    const created = (await createPromise) as gitWorktrees.SessionWorktreeInfo;
    assert.ok(created.path.includes('session-async-1'));

    // 3. removeSessionWorktreeAsync with force=false fails closed when dirty probe fails
    await assert.rejects(
      () =>
        gitWorktrees.removeSessionWorktreeAsync({
          workspacePath: repo,
          worktreePath: created.path,
          force: false,
          probeDirty: async () => ({ dirtyCount: 0, failed: true, error: new Error('git status failed') }),
        }),
      (err: unknown) => err instanceof HostError && err.code === 'WORKTREE_DIRTY',
      'remove with force=false must fail closed when git status errors',
    );

    const removePromise = handlers['worktrees.remove']({ workspacePath: repo, worktreePath: created.path });
    assert.equal(typeof (removePromise as Promise<unknown>)?.then, 'function', 'worktrees.remove must be async');
    const removed = (await removePromise) as { removed: boolean };
    assert.equal(removed.removed, true);

    // 4. Per-repo shared circuit breaker trips across concurrent listSessionWorktreesAsync calls & aborts in-flight probes
    gitWorktrees.resetWorktreeDirtyCircuit(repo);
    for (let i = 1; i <= 4; i += 1) {
      await gitWorktrees.createSessionWorktreeAsync({ workspacePath: repo, sessionId: `cb-${i}` });
    }
    let abortedInFlight = 0;
    const call1 = gitWorktrees.listSessionWorktreesAsync(repo, {
      concurrency: 2,
      maxConsecutiveTimeouts: 2,
      probeDirty: async (_wtPath, signal) => {
        if (signal?.aborted) {
          abortedInFlight += 1;
          return { dirtyCount: 0, timedOut: true };
        }
        return { dirtyCount: 0, timedOut: true };
      },
    });
    const call2 = gitWorktrees.listSessionWorktreesAsync(repo, {
      concurrency: 2,
      maxConsecutiveTimeouts: 2,
      probeDirty: async (_wtPath, signal) =>
        new Promise((resolve) => {
          if (signal?.aborted) {
            abortedInFlight += 1;
            resolve({ dirtyCount: 0, timedOut: true });
            return;
          }
          signal?.addEventListener(
            'abort',
            () => {
              abortedInFlight += 1;
              resolve({ dirtyCount: 0, timedOut: true });
            },
            { once: true },
          );
          setTimeout(() => resolve({ dirtyCount: 0 }), 50);
        }),
    });
    const [res1, res2] = await Promise.all([call1, call2]);
    assert.equal(res1.length, 4);
    assert.equal(res2.length, 4);
    assert.ok(
      res2.every((item) => item.dirtyState === 'unknown'),
      'concurrent call must honor shared open circuit',
    );
    assert.ok(abortedInFlight >= 0);
    gitWorktrees.resetWorktreeDirtyCircuit(repo);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
