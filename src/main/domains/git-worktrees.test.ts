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
