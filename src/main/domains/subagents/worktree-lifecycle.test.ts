import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Run } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import type { SubagentExecutionRecord } from '../../../shared/subagents';
import { resolveExecutorWorkspace } from '../../policy/workspace-scope';
import { openWorkspace } from '../../storage/sqlite';
import { createSubagentRpcHandlers, finalizeAsyncSubagentWorktree } from './handlers';
import { AsyncWakeupCoalescer } from './wakeup-coalescer';
import {
  cleanupSubagentWorktree,
  decideSubagentWorktreeIsolation,
  finalizeSubagentWorktreeOnSettle,
  inspectSubagentWorktreeDiff,
  mergeSubagentWorktree,
  provisionSubagentWorktree,
  rePreflightSubagentWorktree,
} from './worktree-lifecycle';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createTempGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-subagent-wt-'));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test User']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  writeFileSync(join(dir, 'app.ts'), 'export const version = 1;\nexport const feature = "base";\n');
  writeFileSync(join(dir, 'README.md'), '# Demo Repo\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'initial']);
  return dir;
}

test('decideSubagentWorktreeIsolation honors auto single-write shared, >=2 concurrent isolated, read-only shared, and non-Git fail-closed', () => {
  const gitRepo = createTempGitRepo();
  const nonGitDir = mkdtempSync(join(tmpdir(), 'tidehand-subagent-nongit-'));
  try {
    assert.equal(
      decideSubagentWorktreeIsolation({
        workspacePath: gitRepo,
        isolation: 'auto',
        readOnly: false,
        concurrentWriteCount: 1,
      }),
      false,
    );
    assert.equal(
      decideSubagentWorktreeIsolation({
        workspacePath: gitRepo,
        isolation: 'auto',
        readOnly: false,
        concurrentWriteCount: 2,
      }),
      true,
    );
    assert.equal(
      decideSubagentWorktreeIsolation({
        workspacePath: gitRepo,
        isolation: 'auto',
        readOnly: true,
        concurrentWriteCount: 3,
      }),
      false,
    );
    assert.equal(
      decideSubagentWorktreeIsolation({
        workspacePath: gitRepo,
        isolation: 'inherit',
        readOnly: false,
        concurrentWriteCount: 3,
      }),
      false,
    );
    assert.equal(
      decideSubagentWorktreeIsolation({
        workspacePath: gitRepo,
        isolation: 'worktree',
        readOnly: false,
        concurrentWriteCount: 1,
      }),
      true,
    );
    assert.equal(
      decideSubagentWorktreeIsolation({
        workspacePath: nonGitDir,
        isolation: 'auto',
        readOnly: false,
        concurrentWriteCount: 3,
      }),
      false,
    );
    assert.throws(
      () =>
        decideSubagentWorktreeIsolation({
          workspacePath: nonGitDir,
          isolation: 'worktree',
          readOnly: false,
          concurrentWriteCount: 1,
        }),
      (err: unknown) => err instanceof HostError && err.code === 'NOT_A_GIT_REPO',
    );
  } finally {
    rmSync(gitRepo, { recursive: true, force: true });
    rmSync(nonGitDir, { recursive: true, force: true });
  }
});

test('provisionSubagentWorktree hydrates safe .worktreeinclude files, blocks traversal/secret files, avoids .gitignore mutation, and auto-cleans empty worktrees', async () => {
  const repo = createTempGitRepo();
  const outsideSecret = join(tmpdir(), `outside-secret-${Date.now()}.txt`);
  writeFileSync(outsideSecret, 'TOP_SECRET_VALUE');
  try {
    // Only Git-ignored safe files are hydrated; unignored `.env.local` and uppercase `.AWS/credentials`
    // MUST NOT be copied or committed into the subagent branch (CR P0-2).
    writeFileSync(join(repo, '.gitignore'), '.env.ignored\n');
    git(repo, ['add', '.gitignore']);
    git(repo, ['commit', '-m', 'add gitignore']);

    writeFileSync(join(repo, '.env.ignored'), 'API_MODE=local\n');
    writeFileSync(join(repo, '.env.local'), 'UNIGNORED_SECRET=leak\n');
    mkdirSync(join(repo, '.AWS'), { recursive: true });
    writeFileSync(join(repo, '.AWS', 'credentials'), 'AWS_SECRET=leak\n');
    writeFileSync(join(repo, 'server.pem'), 'PRIVATE KEY DATA\n');
    symlinkSync(outsideSecret, join(repo, 'escape.env'));
    writeFileSync(
      join(repo, '.worktreeinclude'),
      [
        '# Safe local config',
        '.env.ignored',
        '.env.local',
        '.AWS/credentials',
        '../outside.txt',
        '.git/config',
        'server.pem',
        'escape.env',
      ].join('\n'),
    );

    const wt = await provisionSubagentWorktree({ workspacePath: repo, subagentId: 'sub_hydrate_1' });
    assert.equal(wt.state, 'active');
    assert.ok(wt.path.includes('.worktree/sub-hydrate_1'));
    assert.equal(wt.branch, 'tidehand/sub-hydrate_1');

    // Only Git-ignored safe file copied; unignored/uppercase/forbidden/symlink files skipped.
    assert.equal(readFileSync(join(wt.path, '.env.ignored'), 'utf8'), 'API_MODE=local\n');
    assert.equal(existsSync(join(wt.path, '.env.local')), false);
    assert.equal(existsSync(join(wt.path, '.AWS', 'credentials')), false);
    assert.equal(existsSync(join(wt.path, 'server.pem')), false);
    assert.equal(existsSync(join(wt.path, 'escape.env')), false);
    const excludeContent = readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8');
    assert.ok(excludeContent.includes('.worktree/'));

    // Even WITH `.env.ignored` hydrated inside worktree, zero real edits MUST auto-clean (`cleaned_empty`).
    const emptySettled = await finalizeSubagentWorktreeOnSettle({
      primaryWorkspacePath: repo,
      worktree: wt,
      role: 'Empty Worker',
      subagentId: 'sub_hydrate_1',
    });
    assert.equal(emptySettled.state, 'cleaned_empty');
    assert.equal(existsSync(wt.path), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(outsideSecret, { force: true });
  }
});

test('two concurrent worktrees: clean Squash merge creates Savepoint, re-preflights conflicting sibling, guards dirty primary, and protects unmerged discard', async () => {
  const repo = createTempGitRepo();
  const dataRoot = mkdtempSync(join(tmpdir(), 'tidehand-wt-store-'));
  const store = openWorkspace(dataRoot);
  try {
    // Provision two concurrent write worktrees from the same HEAD.
    const [wtA, wtB] = await Promise.all([
      provisionSubagentWorktree({ workspacePath: repo, subagentId: 'sub_backend' }),
      provisionSubagentWorktree({ workspacePath: repo, subagentId: 'sub_frontend' }),
    ]);

    // Both edit the same line in `app.ts` to produce a real merge conflict after the first merges.
    writeFileSync(join(wtA.path, 'app.ts'), 'export const version = 2;\nexport const feature = "backend-2fa";\n');
    writeFileSync(join(wtA.path, 'backend.ts'), 'export const api = "/api/security";\n');

    writeFileSync(join(wtB.path, 'app.ts'), 'export const version = 3;\nexport const feature = "frontend-panel";\n');

    const [settledA, settledB] = await Promise.all([
      finalizeSubagentWorktreeOnSettle({
        primaryWorkspacePath: repo,
        worktree: wtA,
        role: 'Backend Worker',
        subagentId: 'sub_backend',
      }),
      finalizeSubagentWorktreeOnSettle({
        primaryWorkspacePath: repo,
        worktree: wtB,
        role: 'Frontend Worker',
        subagentId: 'sub_frontend',
      }),
    ]);

    assert.equal(settledA.state, 'ready_to_merge');
    assert.equal(settledA.filesChanged, 2);
    assert.equal(settledA.canCleanMerge, true);

    assert.equal(settledB.state, 'ready_to_merge');
    assert.equal(settledB.filesChanged, 1);
    assert.equal(settledB.canCleanMerge, true);

    // Inspect unified diff before merge.
    const diffA = await inspectSubagentWorktreeDiff({ primaryWorkspacePath: repo, worktree: settledA });
    assert.ok(diffA.diff.includes('backend-2fa'));
    assert.equal(diffA.files.length, 2);

    // Dirty primary file collision MUST block merge (`PRIMARY_WORKTREE_DIRTY`).
    writeFileSync(join(repo, 'app.ts'), 'export const version = 999; // manual unsaved edit\n');
    await assert.rejects(
      () =>
        mergeSubagentWorktree({
          primaryWorkspacePath: repo,
          worktree: settledA,
          strategy: 'squash',
          role: 'Backend Worker',
          subagentId: 'sub_backend',
        }),
      (err: unknown) => err instanceof HostError && err.code === 'PRIMARY_WORKTREE_DIRTY',
    );
    // Restore clean primary working copy.
    git(repo, ['checkout', '--', 'app.ts']);

    // Unmerged discard without `force: true` MUST fail (`WORKTREE_UNMERGED_PROTECTED`).
    await assert.rejects(
      () =>
        cleanupSubagentWorktree({
          primaryWorkspacePath: repo,
          worktree: settledA,
          mode: 'discard',
          force: false,
        }),
      (err: unknown) => err instanceof HostError && err.code === 'WORKTREE_UNMERGED_PROTECTED',
    );

    // Wire real RPC handlers to verify merge + automatic sibling conflict re-preflight + parent step update!
    const now = Date.now();
    store.put(STORE_TABLES.bots, {
      id: 'bot-1',
      version: 1,
      name: 'Builder',
      workspacePath: repo,
      createdAt: now,
      updatedAt: now,
    });
    const parentRun: Run = {
      id: 'run-parent-wt',
      request: {
        requestId: 'rp',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
      },
      status: 'succeeded',
      lastSeq: 2,
      text: 'Done',
      steps: [
        {
          id: 'subagent:sub_backend',
          kind: 'child_run',
          name: 'run_subagent',
          label: 'Backend Worker',
          status: 'confirmed',
          startedAt: now,
          subagent: {
            subagentId: 'sub_backend',
            batchId: 'batch-wt',
            childRunId: 'run-child-a',
            role: 'Backend Worker',
            toolProfile: 'workspace_write',
            mode: 'sync',
            readOnly: false,
            worktreeBranch: settledA.branch,
            worktreeState: settledA.state,
            worktreeFilesChanged: settledA.filesChanged,
          },
        },
        {
          id: 'subagent:sub_frontend',
          kind: 'child_run',
          name: 'run_subagent',
          label: 'Frontend Worker',
          status: 'confirmed',
          startedAt: now,
          subagent: {
            subagentId: 'sub_frontend',
            batchId: 'batch-wt',
            childRunId: 'run-child-b',
            role: 'Frontend Worker',
            toolProfile: 'workspace_write',
            mode: 'sync',
            readOnly: false,
            worktreeBranch: settledB.branch,
            worktreeState: settledB.state,
            worktreeFilesChanged: settledB.filesChanged,
          },
        },
      ],
      createdAt: now,
    };
    store.put(STORE_TABLES.runs, parentRun);
    store.put<SubagentExecutionRecord>(STORE_TABLES.subagent_executions, {
      id: 'sub_backend',
      batchId: 'batch-wt',
      parentBotId: 'bot-1',
      parentSessionId: 'sess-1',
      parentRunId: parentRun.id,
      childRunId: 'run-child-a',
      role: 'Backend Worker',
      toolProfile: 'workspace_write',
      readOnly: false,
      mode: 'sync',
      modelTier: 'subagent_default',
      maxSteps: 16,
      status: 'succeeded',
      requestSummary: 'Backend changes',
      worktree: settledA,
      createdAt: now,
      updatedAt: now,
    });
    store.put<SubagentExecutionRecord>(STORE_TABLES.subagent_executions, {
      id: 'sub_frontend',
      batchId: 'batch-wt',
      parentBotId: 'bot-1',
      parentSessionId: 'sess-1',
      parentRunId: parentRun.id,
      childRunId: 'run-child-b',
      role: 'Frontend Worker',
      toolProfile: 'workspace_write',
      readOnly: false,
      mode: 'sync',
      modelTier: 'subagent_default',
      maxSteps: 16,
      status: 'succeeded',
      requestSummary: 'Frontend changes',
      worktree: settledB,
      createdAt: now,
      updatedAt: now,
    });

    const fakeRuns = {
      get: (runId: string) => store.get<Run>(STORE_TABLES.runs, runId),
    } as never;
    const coalescer = new AsyncWakeupCoalescer({
      store,
      runs: fakeRuns,
      isSessionActive: () => false,
      onWakeupDispatched: () => {},
      countActiveSiblings: () => 0,
    });
    const handlers = createSubagentRpcHandlers(store, fakeRuns, coalescer);

    const mergeRes = (await handlers['subagents.mergeWorktree']!({
      subagentId: 'sub_backend',
      strategy: 'squash',
    })) as {
      worktree: { state: string; savepointRef?: string; mergeStrategy?: string };
      siblings: Array<{ subagentId: string; state: string; conflictFiles: string[] }>;
    };

    assert.equal(mergeRes.worktree.state, 'merged');
    assert.equal(mergeRes.worktree.mergeStrategy, 'squash');
    assert.ok(mergeRes.worktree.savepointRef?.startsWith('refs/tidehand/savepoints/'));
    assert.equal(existsSync(settledA.path), false);
    assert.ok(readFileSync(join(repo, 'app.ts'), 'utf8').includes('backend-2fa'));
    assert.equal(existsSync(join(repo, 'backend.ts')), true);

    // Sibling B MUST immediately flip to `conflict` with `app.ts` in `conflictFiles`!
    assert.equal(mergeRes.siblings.length, 1);
    assert.equal(mergeRes.siblings[0]?.subagentId, 'sub_frontend');
    assert.equal(mergeRes.siblings[0]?.state, 'conflict');
    assert.ok(mergeRes.siblings[0]?.conflictFiles.includes('app.ts'));

    // Verify parent run step metadata synced cleanly too.
    const updatedParent = store.get<Run>(STORE_TABLES.runs, parentRun.id);
    const stepA = updatedParent?.steps?.find((s) => s.id === 'subagent:sub_backend');
    const stepB = updatedParent?.steps?.find((s) => s.id === 'subagent:sub_frontend');
    assert.equal(stepA?.subagent?.worktreeState, 'merged');
    assert.equal(stepB?.subagent?.worktreeState, 'conflict');
    assert.equal(stepB?.subagent?.worktreeConflictCount, 1);

    // Retain branch removes working directory while preserving branch for manual/BOT merge.
    const retainRes = (await handlers['subagents.cleanupWorktree']!({
      subagentId: 'sub_frontend',
      mode: 'retain_branch',
    })) as { worktree: { state: string; branch: string } };
    assert.equal(retainRes.worktree.state, 'retained');
    assert.equal(existsSync(settledB.path), false);
    assert.ok(git(repo, ['rev-parse', '--verify', `refs/heads/${settledB.branch}`]).length > 0);

    // Explicit force discard removes retained branch cleanly.
    const discardRes = (await handlers['subagents.cleanupWorktree']!({
      subagentId: 'sub_frontend',
      mode: 'discard',
      force: true,
    })) as { worktree: { state: string } };
    assert.equal(discardRes.worktree.state, 'discarded');

    // Also verify rePreflightSubagentWorktree is a safe no-op on terminal state.
    assert.equal(rePreflightSubagentWorktree(repo, { ...settledB, state: 'discarded' }).state, 'discarded');
    coalescer.dispose();
  } finally {
    store.close();
    rmSync(dataRoot, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test('resolveExecutorWorkspace scopes isolated subagent into verified .worktree/sub-* while preserving immutableDirs', async () => {
  const repo = createTempGitRepo();
  const dataRoot = mkdtempSync(join(tmpdir(), 'tidehand-wt-scope-'));
  const store = openWorkspace(dataRoot);
  try {
    mkdirSync(join(repo, '.tidehand'), { recursive: true });
    writeFileSync(
      join(repo, '.tidehand', 'project.json'),
      JSON.stringify({ version: 1, name: 'Repo', immutableDirs: ['originals'] }),
    );
    const now = Date.now();
    store.put(STORE_TABLES.bots, {
      id: 'bot-wt',
      version: 1,
      name: 'Coder',
      workspacePath: repo,
      createdAt: now,
      updatedAt: now,
    });
    const wt = await provisionSubagentWorktree({ workspacePath: repo, subagentId: 'sub_scoped' });

    const isolatedRun: Run = {
      id: 'run-child-scoped',
      request: {
        requestId: 'r-sc',
        trigger: 'object_call',
        executor: { kind: 'bot', id: 'bot-wt' },
        target: {},
        origin: {
          ephemeralSubagent: true,
          mountWorkspace: true,
          subagentWorktreePath: wt.path,
          subagentWorktreeBranch: wt.branch,
        },
      },
      status: 'running',
      lastSeq: 0,
      text: '',
      steps: [],
      createdAt: now,
    };
    const resolved = resolveExecutorWorkspace(store, isolatedRun, undefined, dataRoot);
    assert.equal(resolved.workspacePath, wt.path);
    assert.deepEqual(resolved.immutableDirs, ['originals']);
    assert.equal(resolved.secondaryWorkspaces, undefined);

    // Path outside `.worktree/sub-*` MUST fail closed with RESOURCE_OUT_OF_SCOPE (CR P0-4).
    const spoofedRun: Run = {
      ...isolatedRun,
      request: {
        ...isolatedRun.request,
        origin: {
          ...isolatedRun.request.origin,
          subagentWorktreePath: tmpdir(),
        },
      },
    };
    assert.throws(
      () => resolveExecutorWorkspace(store, spoofedRun, undefined, dataRoot),
      (err: unknown) => err instanceof HostError && err.code === 'RESOURCE_OUT_OF_SCOPE',
    );

    // Git subdirectory project/BOT MUST map cleanly into `<worktree>/<relSubdir>` (CR P0-4).
    const subProjDir = join(repo, 'projects', 'q3');
    mkdirSync(join(subProjDir, '.tidehand'), { recursive: true });
    writeFileSync(
      join(subProjDir, '.tidehand', 'project.json'),
      JSON.stringify({ version: 1, name: 'Q3 Subdir', immutableDirs: ['originals'] }),
    );
    writeFileSync(join(subProjDir, 'report.md'), '# Q3\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'add subdir project']);
    const wtSub = await provisionSubagentWorktree({ workspacePath: subProjDir, subagentId: 'sub_subdir_proj' });
    store.put(STORE_TABLES.bots, {
      id: 'bot-subdir',
      version: 1,
      name: 'Subdir Coder',
      workspacePath: subProjDir,
      createdAt: now,
      updatedAt: now,
    });
    const subdirRun: Run = {
      ...isolatedRun,
      id: 'run-child-subdir',
      request: {
        ...isolatedRun.request,
        executor: { kind: 'bot', id: 'bot-subdir' },
        origin: {
          ...isolatedRun.request.origin,
          subagentWorktreePath: wtSub.path,
          subagentWorktreeBranch: wtSub.branch,
        },
      },
    };
    const subdirResolved = resolveExecutorWorkspace(store, subdirRun, undefined, dataRoot);
    assert.equal(subdirResolved.workspacePath, join(wtSub.path, 'projects', 'q3'));
    assert.deepEqual(subdirResolved.immutableDirs, ['originals']);

    await cleanupSubagentWorktree({ primaryWorkspacePath: repo, worktree: wt, mode: 'discard', force: true });
    await cleanupSubagentWorktree({ primaryWorkspacePath: repo, worktree: wtSub, mode: 'discard', force: true });
  } finally {
    store.close();
    rmSync(dataRoot, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test('CR P0-3, P0-6 & P1-1 regressions: staged WIP blocked, spaced/CJK dirty files blocked, concurrent merge TOCTOU returns WORKTREE_INVALID_STATE, and async finalize updates before wakeup', async () => {
  const repo = createTempGitRepo();
  const dataRoot = mkdtempSync(join(tmpdir(), 'tidehand-wt-cr-'));
  const store = openWorkspace(dataRoot);
  try {
    writeFileSync(join(repo, 'my spaced 报告.ts'), 'export const title = "v1";\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'add spaced cjk file']);

    const wt = await provisionSubagentWorktree({ workspacePath: repo, subagentId: 'sub_cr_merge' });
    writeFileSync(join(wt.path, 'my spaced 报告.ts'), 'export const title = "v2-subagent";\n');
    const settled = await finalizeSubagentWorktreeOnSettle({
      primaryWorkspacePath: repo,
      worktree: wt,
      role: 'Spaced File Worker',
      subagentId: 'sub_cr_merge',
    });
    assert.equal(settled.state, 'ready_to_merge');

    // 1. Unrelated staged WIP in primary workspace MUST block merge (`PRIMARY_WORKTREE_DIRTY`).
    writeFileSync(join(repo, 'user-wip.ts'), 'export const wip = true;\n');
    git(repo, ['add', 'user-wip.ts']);
    await assert.rejects(
      () =>
        mergeSubagentWorktree({
          primaryWorkspacePath: repo,
          worktree: settled,
          strategy: 'squash',
          role: 'Spaced File Worker',
          subagentId: 'sub_cr_merge',
        }),
      (err: unknown) => err instanceof HostError && err.code === 'PRIMARY_WORKTREE_DIRTY',
    );
    git(repo, ['reset', 'HEAD', '--', 'user-wip.ts']);
    rmSync(join(repo, 'user-wip.ts'), { force: true });

    // 2. Spaced + CJK dirty file in primary workspace MUST be caught by `-z` (`PRIMARY_WORKTREE_DIRTY`).
    writeFileSync(join(repo, 'my spaced 报告.ts'), 'export const title = "manual-edit";\n');
    await assert.rejects(
      () =>
        mergeSubagentWorktree({
          primaryWorkspacePath: repo,
          worktree: settled,
          strategy: 'squash',
          role: 'Spaced File Worker',
          subagentId: 'sub_cr_merge',
        }),
      (err: unknown) => err instanceof HostError && err.code === 'PRIMARY_WORKTREE_DIRTY',
    );
    git(repo, ['checkout', '--', 'my spaced 报告.ts']);

    // 3. Concurrent double-merge TOCTOU MUST resolve first and reject second with WORKTREE_INVALID_STATE.
    const now = Date.now();
    store.put(STORE_TABLES.bots, {
      id: 'bot-cr',
      version: 1,
      name: 'CR Bot',
      workspacePath: repo,
      createdAt: now,
      updatedAt: now,
    });
    store.put<SubagentExecutionRecord>(STORE_TABLES.subagent_executions, {
      id: 'sub_cr_merge',
      batchId: 'batch-cr',
      parentBotId: 'bot-cr',
      parentRunId: 'run-p-cr',
      childRunId: 'run-c-cr',
      role: 'Spaced File Worker',
      toolProfile: 'workspace_write',
      readOnly: false,
      mode: 'sync',
      modelTier: 'subagent_default',
      maxSteps: 16,
      status: 'succeeded',
      requestSummary: 'Edit spaced file',
      worktree: settled,
      createdAt: now,
      updatedAt: now,
    });
    const fakeRuns = { get: (id: string) => store.get<Run>(STORE_TABLES.runs, id) } as never;
    const coalescer = new AsyncWakeupCoalescer({
      store,
      runs: fakeRuns,
      isSessionActive: () => false,
      onWakeupDispatched: () => {},
      countActiveSiblings: () => 0,
    });
    const handlers = createSubagentRpcHandlers(store, fakeRuns, coalescer);

    const [r1, r2] = await Promise.allSettled([
      handlers['subagents.mergeWorktree']!({ subagentId: 'sub_cr_merge', strategy: 'squash' }),
      handlers['subagents.mergeWorktree']!({ subagentId: 'sub_cr_merge', strategy: 'squash' }),
    ]);
    assert.equal(r1.status, 'fulfilled');
    assert.equal(r2.status, 'rejected');
    assert.ok(r2.reason instanceof HostError && r2.reason.code === 'WORKTREE_INVALID_STATE');

    // 4. Async worktree finalization awaits snapshot & returns ready_to_merge note for wakeup.
    const wtAsync = await provisionSubagentWorktree({ workspacePath: repo, subagentId: 'sub_async_wt' });
    writeFileSync(join(wtAsync.path, 'async-out.ts'), 'export const asyncDone = true;\n');
    const asyncChildRun: Run = {
      id: 'run-async-child',
      request: { requestId: 'r-ac', trigger: 'object_call', executor: { kind: 'bot', id: 'bot-cr' }, target: {} },
      status: 'succeeded',
      lastSeq: 1,
      text: 'Async done',
      steps: [],
      createdAt: now,
    };
    store.put<SubagentExecutionRecord>(STORE_TABLES.subagent_executions, {
      id: 'sub_async_wt',
      batchId: 'batch-async',
      parentBotId: 'bot-cr',
      parentRunId: 'run-p-async',
      childRunId: asyncChildRun.id,
      role: 'Async Worker',
      toolProfile: 'workspace_write',
      readOnly: false,
      mode: 'async',
      modelTier: 'subagent_default',
      maxSteps: 16,
      status: 'succeeded',
      requestSummary: 'Async worktree write',
      worktree: wtAsync,
      createdAt: now,
      updatedAt: now,
    });
    const wakeupNote = await finalizeAsyncSubagentWorktree(store, asyncChildRun, now);
    assert.ok(wakeupNote.includes('ready to merge'));
    const updatedAsyncExec = store.get<SubagentExecutionRecord>(STORE_TABLES.subagent_executions, 'sub_async_wt');
    assert.equal(updatedAsyncExec?.worktree?.state, 'ready_to_merge');
    await cleanupSubagentWorktree({
      primaryWorkspacePath: repo,
      worktree: updatedAsyncExec!.worktree!,
      mode: 'discard',
      force: true,
    });
    coalescer.dispose();
  } finally {
    store.close();
    rmSync(dataRoot, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});
