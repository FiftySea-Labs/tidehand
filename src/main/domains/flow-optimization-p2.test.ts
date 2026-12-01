import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data, Models, TurnChangeSetDetail, TurnChangeSetSummary } from '../../shared/host';
import { evaluateRunNotification } from '../desktop/notification-policy';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';
import { normalizePreRunGuard } from './flow-guard';

function createTempDir(prefix: string) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function initGitRepo(dir: string) {
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@tidehand.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'TideHand Test'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), '# Repo\nLine 1\nLine 2\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

function setupHarness(replyFn: (execution: Parameters<Models['execute']>[0]) => Promise<Data>) {
  const root = createTempDir('tidehand-task-p2-host-');
  const store = openWorkspace(root);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, root);
  runtime.configure(domains, { handlers: {}, execute: replyFn });
  runtime.resume();

  const invoke = async <T = unknown>(action: string, input: Data = {}): Promise<T> => {
    const handler = runtime.handlers[action] ?? domains.handlers[action];
    assert.ok(handler, `missing handler for ${action}`);
    return (await handler(input)) as T;
  };

  const cleanup = async () => {
    await runtime.shutdown();
    await domains.close();
    store.close();
  };

  return { root, store, runtime, domains, invoke, cleanup };
}

test('P2-1 Task controlled workspace write, F10 bounds, L1+L2 Diff capture, conflict-safe Undo/Reapply, and cross-Task isolation', async () => {
  const workspace = createTempDir('tidehand-task-p2-git-');
  const outside = createTempDir('tidehand-task-p2-outside-');
  initGitRepo(workspace);
  writeFileSync(join(outside, 'outside.txt'), 'secret', 'utf8');
  symlinkSync(outside, join(workspace, 'escape-dir'));

  let mode: 'check_absent' | 'write_files' | 'test_bounds' = 'check_absent';
  let sawWriteTool = false;
  const blockedErrors: string[] = [];

  const { cleanup, invoke, runtime } = setupHarness(async (execution) => {
    const attemptId = execution.attempt({ kind: 'fake' });
    execution.phase(attemptId, 'accepted');
    sawWriteTool = execution.prepared.tools?.some((t) => t.name === 'write_file') ?? false;

    if (mode === 'write_files') {
      await execution.callTool(attemptId, 'c-edit', 'edit_file', {
        path: 'README.md',
        oldText: 'Line 2',
        newText: 'Line 2 updated by Task',
      });
      await execution.callTool(attemptId, 'c-write', 'write_file', {
        path: 'reports/summary.md',
        content: '# Generated Summary\nAll green.\n',
      });
    } else if (mode === 'test_bounds') {
      for (const badPath of ['.env', '.git/config', 'escape-dir/pwn.txt', '../outside.txt']) {
        try {
          await execution.callTool(attemptId, `bad-${badPath}`, 'write_file', { path: badPath, content: 'x' });
        } catch (err) {
          blockedErrors.push((err as Error).message);
        }
      }
    }
    return { text: 'Workspace update complete.' };
  });

  try {
    // 1. Default allowWorkspaceWrite=false must NOT expose write_file even under workspace_auto.
    const taskA = await invoke<{ id: string; version: number; allowWorkspaceWrite?: boolean }>('flows.save', {
      name: 'Docs Maintainer',
      goal: 'Keep docs in sync',
      steps: ['Update docs'],
      inputFields: [],
      output: 'Summary',
      workspacePath: workspace,
      permissionPolicy: 'workspace_auto',
    });
    assert.equal(taskA.allowWorkspaceWrite, false);

    mode = 'check_absent';
    const r0 = await invoke<{ runId: string }>('flows.start', { flowId: taskA.id, requestId: 'p2-w0', input: {} });
    await runtime.runs.wait(r0.runId);
    assert.equal(sawWriteTool, false);

    // 2. Opt in to allowWorkspaceWrite=true -> write_file & edit_file execute, capture Diff, and record changeSetId.
    const taskAV2 = await invoke<{ id: string; version: number; allowWorkspaceWrite?: boolean }>('flows.save', {
      id: taskA.id,
      expectedVersion: taskA.version,
      name: 'Docs Maintainer',
      goal: 'Keep docs in sync',
      steps: ['Update docs'],
      inputFields: [],
      output: 'Summary',
      allowWorkspaceWrite: true,
    });
    assert.equal(taskAV2.allowWorkspaceWrite, true);

    mode = 'write_files';
    const r1 = await invoke<{ runId: string }>('flows.start', { flowId: taskA.id, requestId: 'p2-w1', input: {} });
    const run1 = await runtime.runs.wait(r1.runId);
    assert.equal(run1.status, 'succeeded');
    assert.equal(sawWriteTool, true);
    assert.ok(typeof run1.result?.changeSetId === 'string');
    assert.equal(readFileSync(join(workspace, 'README.md'), 'utf8'), '# Repo\nLine 1\nLine 2 updated by Task\n');
    assert.equal(readFileSync(join(workspace, 'reports/summary.md'), 'utf8'), '# Generated Summary\nAll green.\n');

    // Inspect recorded change set via task-scoped turnChanges handlers
    const changes = await invoke<TurnChangeSetSummary[]>('turnChanges.list', { flowId: taskA.id, runId: run1.id });
    assert.equal(changes.length, 1);
    const cs = changes[0]!;
    assert.equal(cs.fileCount, 2);
    assert.equal(cs.isReversible, true);
    assert.equal(cs.workspaceState, 'applied');

    const detail = await invoke<TurnChangeSetDetail>('turnChanges.get', { flowId: taskA.id, changeSetId: cs.id });
    assert.equal(detail.diffs.length, 2);
    assert.ok(detail.diffs.some((d) => d.path === 'README.md' && d.hunks.length > 0));
    assert.ok(detail.diffs.some((d) => d.path === 'reports/summary.md' && d.status === 'added'));

    // Cross-Task isolation: Task B cannot access or undo Task A's change set
    const taskB = await invoke<{ id: string }>('flows.save', {
      name: 'Other Task',
      goal: 'Other',
      steps: ['Do'],
      inputFields: [],
      output: 'Out',
    });
    await assert.rejects(
      () => invoke('turnChanges.get', { flowId: taskB.id, changeSetId: cs.id }),
      /TURN_CHANGE_NOT_FOUND/,
    );
    await assert.rejects(
      () => invoke('turnChanges.applyAction', { flowId: taskB.id, changeSetId: cs.id, action: 'undo' }),
      /TURN_CHANGE_NOT_FOUND/,
    );

    // Undo reverts both files cleanly; Reapply brings them back
    const undone = await invoke<{ changed: boolean; summary: TurnChangeSetSummary }>('turnChanges.applyAction', {
      flowId: taskA.id,
      changeSetId: cs.id,
      action: 'undo',
    });
    assert.equal(undone.changed, true);
    assert.equal(undone.summary.workspaceState, 'undone');
    assert.equal(readFileSync(join(workspace, 'README.md'), 'utf8'), '# Repo\nLine 1\nLine 2\n');
    assert.equal(existsSync(join(workspace, 'reports/summary.md')), false);

    const reapplied = await invoke<{ changed: boolean; summary: TurnChangeSetSummary }>('turnChanges.applyAction', {
      flowId: taskA.id,
      changeSetId: cs.id,
      action: 'reapply',
    });
    assert.equal(reapplied.changed, true);
    assert.equal(reapplied.summary.workspaceState, 'applied');
    assert.equal(readFileSync(join(workspace, 'README.md'), 'utf8'), '# Repo\nLine 1\nLine 2 updated by Task\n');

    // External user edit triggers conflict protection without overwriting disk
    writeFileSync(join(workspace, 'README.md'), '# Repo\nManually edited by user\n', 'utf8');
    await assert.rejects(
      () => invoke('turnChanges.applyAction', { flowId: taskA.id, changeSetId: cs.id, action: 'undo' }),
      /TURN_CHANGE_CONFLICT/,
    );
    assert.equal(readFileSync(join(workspace, 'README.md'), 'utf8'), '# Repo\nManually edited by user\n');

    // 3. F10 security bounds block sensitive files & symlink escapes
    mode = 'test_bounds';
    const r2 = await invoke<{ runId: string }>('flows.start', { flowId: taskA.id, requestId: 'p2-w2', input: {} });
    await runtime.runs.wait(r2.runId);
    assert.equal(blockedErrors.length, 4);
    assert.ok(blockedErrors.includes('SENSITIVE_PATH_BLOCKED'));
    assert.ok(blockedErrors.includes('RESOURCE_OUT_OF_SCOPE'));
  } finally {
    await cleanup();
  }
});

test('P2-4 Zero-token Pre-run Guard skips model execution cleanly for workspace_changed, git_dirty, and file_exists', async () => {
  // Guard validation security tests
  assert.throws(() => normalizePreRunGuard({ mode: 'file_exists', path: '../secret' }), /INVALID_FIELD/);
  assert.throws(() => normalizePreRunGuard({ mode: 'file_exists', path: '/etc/passwd' }), /INVALID_FIELD/);
  assert.throws(() => normalizePreRunGuard({ mode: 'file_exists', path: '.env' }), /SENSITIVE_PATH_BLOCKED/);
  assert.throws(() => normalizePreRunGuard({ mode: 'file_exists', path: '.git/HEAD' }), /SENSITIVE_PATH_BLOCKED/);

  const workspace = createTempDir('tidehand-task-p2-guard-');
  const outside = createTempDir('tidehand-task-p2-guard-out-');
  initGitRepo(workspace);
  writeFileSync(join(outside, 'flag.txt'), 'ok', 'utf8');
  symlinkSync(join(outside, 'flag.txt'), join(workspace, 'symlink-flag.txt'));

  let modelCalls = 0;
  const { cleanup, invoke, runtime } = setupHarness(async (execution) => {
    modelCalls++;
    const attemptId = execution.attempt({ kind: 'fake' });
    execution.phase(attemptId, 'accepted');
    return { text: `Executed model call #${modelCalls}` };
  });

  try {
    // 1. workspace_changed with applyOnManual=true
    const task = await invoke<{ id: string; version: number }>('flows.save', {
      name: 'Change Watcher',
      goal: 'Run only when workspace changed',
      steps: ['Inspect'],
      inputFields: [],
      output: 'Digest',
      workspacePath: workspace,
      preRunGuard: { mode: 'workspace_changed', applyOnManual: true },
    });

    // First run has no prior baseline -> invokes model (call #1) and persists baseline
    const r1 = await invoke<{ runId: string }>('flows.start', { flowId: task.id, requestId: 'g-1', input: {} });
    const run1 = await runtime.runs.wait(r1.runId);
    assert.equal(run1.status, 'succeeded');
    assert.equal(modelCalls, 1);
    assert.equal(run1.result?.preRunSkipped, undefined);

    // Second run with NO workspace changes -> 0 model calls, preRunSkipped=true, noUpdate=true, quiet notification!
    const r2 = await invoke<{ runId: string }>('flows.start', { flowId: task.id, requestId: 'g-2', input: {} });
    const run2 = await runtime.runs.wait(r2.runId);
    assert.equal(run2.status, 'succeeded');
    assert.equal(modelCalls, 1, 'Model MUST NOT be called when pre-run guard skips');
    assert.equal(run2.result?.preRunSkipped, true);
    assert.equal(run2.result?.noUpdate, true);
    assert.deepEqual(evaluateRunNotification(run2, 'always'), { deliver: false, reason: 'no_update' });

    // Edit workspace file -> third run invokes model (call #2)
    writeFileSync(join(workspace, 'README.md'), '# Repo\nChanged!\n', 'utf8');
    const r3 = await invoke<{ runId: string }>('flows.start', { flowId: task.id, requestId: 'g-3', input: {} });
    const run3 = await runtime.runs.wait(r3.runId);
    assert.equal(run3.status, 'succeeded');
    assert.equal(modelCalls, 2);
    assert.equal(run3.result?.preRunSkipped, undefined);

    // 2. git_dirty guard: dirty workspace runs (#3); after commit (clean) skips with 0 model calls!
    const taskDirty = await invoke<{ id: string }>('flows.save', {
      name: 'Git Dirty Guard',
      goal: 'Review dirty changes',
      steps: ['Review'],
      inputFields: [],
      output: 'Review',
      workspacePath: workspace,
      preRunGuard: { mode: 'git_dirty', applyOnManual: true },
    });
    const rd1 = await invoke<{ runId: string }>('flows.start', { flowId: taskDirty.id, requestId: 'gd-1', input: {} });
    await runtime.runs.wait(rd1.runId);
    assert.equal(modelCalls, 3);

    execFileSync('git', ['add', '.'], { cwd: workspace, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'clean'], { cwd: workspace, stdio: 'ignore' });
    const rd2 = await invoke<{ runId: string }>('flows.start', { flowId: taskDirty.id, requestId: 'gd-2', input: {} });
    const runDirtyClean = await runtime.runs.wait(rd2.runId);
    assert.equal(modelCalls, 3, 'Clean git repo must skip with 0 model calls');
    assert.equal(runDirtyClean.result?.preRunSkipped, true);

    // 3. file_exists guard: missing file & symlink escape skip (0 calls); real file runs (#4)
    const taskFile = await invoke<{ id: string; version: number }>('flows.save', {
      name: 'File Exists Guard',
      goal: 'Process incoming report',
      steps: ['Process'],
      inputFields: [],
      output: 'Summary',
      workspacePath: workspace,
      preRunGuard: { mode: 'file_exists', path: 'symlink-flag.txt', applyOnManual: true },
    });
    const rfSym = await invoke<{ runId: string }>('flows.start', {
      flowId: taskFile.id,
      requestId: 'gf-sym',
      input: {},
    });
    const runSym = await runtime.runs.wait(rfSym.runId);
    assert.equal(modelCalls, 3, 'Symlink escaping workspace must skip safely');
    assert.equal(runSym.result?.preRunSkipped, true);

    await invoke('flows.save', {
      id: taskFile.id,
      expectedVersion: taskFile.version,
      name: 'File Exists Guard',
      goal: 'Process incoming report',
      steps: ['Process'],
      inputFields: [],
      output: 'Summary',
      preRunGuard: { mode: 'file_exists', path: 'trigger.csv', applyOnManual: true },
    });
    const rfMiss = await invoke<{ runId: string }>('flows.start', {
      flowId: taskFile.id,
      requestId: 'gf-miss',
      input: {},
    });
    const runMiss = await runtime.runs.wait(rfMiss.runId);
    assert.equal(modelCalls, 3);
    assert.equal(runMiss.result?.preRunSkipped, true);

    writeFileSync(join(workspace, 'trigger.csv'), 'a,b\n1,2\n', 'utf8');
    const rfHit = await invoke<{ runId: string }>('flows.start', {
      flowId: taskFile.id,
      requestId: 'gf-hit',
      input: {},
    });
    const runHit = await runtime.runs.wait(rfHit.runId);
    assert.equal(modelCalls, 4);
    assert.equal(runHit.result?.preRunSkipped, undefined);
  } finally {
    await cleanup();
  }
});
