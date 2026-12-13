import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type Execution, type PreparedRun, type Run } from '../../shared/host';
import { createApprovalRules } from '../domains/approval-rules';
import { createMcp } from '../domains/mcp';
import { buildMacosSeatbeltProfile } from '../domains/process-sandbox';
import { isProtectedExternalPath } from '../domains/workspace/path-policy';
import { evaluateNativeToolDecision, resolveExecutionProfile } from '../models/execution-profile';
import { shellReferencesDataRoot } from '../policy/data-root-shell-guard';
import { consumeRunGuardrailNotices } from '../policy/run-guardrails';
import { shouldFailClosedOnApproval } from '../policy/run-origin';
import {
  isSensitiveCredentialPath,
  isSensitivePath,
  isSensitiveWorkspacePath,
  resolveRealOrParentStrict,
  SENSITIVE_HOME_CREDENTIAL_DIRS,
  SENSITIVE_HOME_CREDENTIAL_FILES,
  SENSITIVE_SHELL_RE,
} from '../policy/sensitive-paths';
import { openWorkspace } from '../storage/sqlite';
import { createApprovalService } from './approval-service';

function makeRun(id: string, overrides: Partial<Run['request']> = {}): Run {
  const now = Date.now();
  return {
    id,
    request: {
      requestId: `req-${id}`,
      trigger: 'object_call',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      input: {},
      ...overrides,
    },
    status: 'running',
    lastSeq: 0,
    text: '',
    createdAt: now,
    updatedAt: now,
  };
}

function makeExecution(run: Run, ask: Execution['ask']): Execution {
  return {
    run,
    prepared: { messages: [], tools: [], sessionMode: 'resume_owned' } as PreparedRun,
    signal: new AbortController().signal,
    attempt: () => 'att-1',
    delta: () => {},
    phase: () => {},
    callTool: async () => ({}),
    ask,
  };
}

test('detached async tasks (asyncTask / detachFromParent) fail closed consistently in both approve() and approveNativeTool()', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-approval-unification-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  const mcp = createMcp(store);
  const approvalRules = createApprovalRules(store);
  const service = createApprovalService({
    store,
    mcp,
    approvalRules,
    resolveRunPolicy: () => undefined,
    enforceLive: () => {},
  });

  try {
    store.put('bots', {
      id: 'bot-1',
      name: 'Worker Bot',
      role: 'Worker',
      permissionPolicy: 'ask',
      workspacePath: dir,
      version: 1,
      archived: false,
    });
    // Pre-seed a persistent approval rule to verify fail-closed precedes rule lookup on detached async tasks too.
    approvalRules.save({
      executor: { kind: 'bot', id: 'bot-1' },
      scopeKey: 'workspace:edit',
      scopeLabel: 'Edit workspace files',
      toolName: 'Edit',
      workspacePath: dir,
    });

    const cases: Array<{ label: string; run: Run }> = [
      {
        label: 'origin.asyncTask=true',
        run: makeRun('run-async-task', { origin: { kind: 'desktop', asyncTask: true } }),
      },
      {
        label: 'detachFromParent=true',
        run: makeRun('run-detach-parent', { detachFromParent: true, origin: { kind: 'desktop' } }),
      },
    ];

    for (const { label, run } of cases) {
      assert.equal(shouldFailClosedOnApproval(run), true, `shouldFailClosedOnApproval must be true for ${label}`);
      let askedCount = 0;
      const exec = makeExecution(run, async () => {
        askedCount += 1;
        throw new Error(`must not prompt interactively for ${label}`);
      });

      const profile = resolveExecutionProfile({
        run,
        prepared: {
          messages: [],
          tools: [],
          sessionMode: 'resume_owned',
          metadata: { workspacePath: dir, permissionPolicy: 'ask', allowShell: true },
        } as PreparedRun,
        nonOwner: false,
      });
      assert.equal(profile.failClosedOnApproval, true, `execution profile must fail closed for ${label}`);

      // Host-tool approval path must fail closed with TOOL_APPROVAL_UNATTENDED_BLOCKED (and never call ask).
      await assert.rejects(
        () =>
          service.approve(exec, 'write_file', { path: 'notes.md' }, undefined, {
            sessionScopeKey: 'workspace:edit',
            sessionScopeLabel: 'Edit workspace files',
          }),
        (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_UNATTENDED_BLOCKED',
        `approve() must fail closed for ${label}`,
      );
      assert.equal(askedCount, 0, `approve() must not invoke interactive ask for ${label}`);
      const hostNotice = consumeRunGuardrailNotices(store, run.id);
      assert.equal(hostNotice?.unattendedBlocked?.toolName, 'write_file');

      // Native-tool approval path must also fail closed from run origin alone (even without explicit failClosedOnApproval flag).
      const nativeRes = await service.approveNativeTool(exec, {
        toolName: 'Edit',
        input: { file_path: join(dir, 'notes.md') },
        sessionScopeKey: 'workspace:edit',
      });
      assert.equal(nativeRes.decision, 'deny', `approveNativeTool() must fail closed for ${label}`);
      assert.equal(nativeRes.unattended, true, `approveNativeTool() must mark unattended=true for ${label}`);
      assert.equal(askedCount, 0, `approveNativeTool() must not invoke interactive ask for ${label}`);
      const nativeNotice = consumeRunGuardrailNotices(store, run.id);
      assert.equal(nativeNotice?.unattendedBlocked?.toolName, 'Edit');
    }
  } finally {
    await mcp.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('interactive approve() and approveNativeTool() share session memory, rule persistence, and TOCTOU tightening checks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-approval-interactive-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  const mcp = createMcp(store);
  const approvalRules = createApprovalRules(store);
  const service = createApprovalService({
    store,
    mcp,
    approvalRules,
    resolveRunPolicy: () => undefined,
    enforceLive: () => {},
  });

  try {
    store.put('bots', {
      id: 'bot-1',
      name: 'Interactive Bot',
      role: 'Helper',
      permissionPolicy: 'workspace_auto',
      workspacePath: dir,
      version: 1,
      archived: false,
    });

    const asked: Data[] = [];
    const run = makeRun('run-interactive', { trigger: 'bot_message', origin: { kind: 'desktop' } });
    const exec = makeExecution(run, async (_kind, details) => {
      asked.push(details);
      return { decision: 'allow', rememberForSession: true, rememberRule: true };
    });

    await service.approve(exec, 'custom_tool', { target: 'a' }, undefined, {
      sessionScopeKey: 'custom:scope',
      sessionScopeLabel: 'Custom tool',
    });
    assert.equal(asked.length, 1);

    // Second call hits session memory without prompting.
    await service.approve(exec, 'custom_tool', { target: 'b' }, undefined, {
      sessionScopeKey: 'custom:scope',
      sessionScopeLabel: 'Custom tool',
    });
    assert.equal(asked.length, 1);

    // A new session hits the persisted approval rule.
    const run2 = makeRun('run-interactive-2', {
      trigger: 'bot_message',
      target: { sessionId: 'sess-2' },
      origin: { kind: 'desktop' },
    });
    const exec2 = makeExecution(run2, async () => {
      throw new Error('must hit persisted approval rule');
    });
    await service.approve(exec2, 'custom_tool', { target: 'c' }, undefined, {
      sessionScopeKey: 'custom:scope',
      sessionScopeLabel: 'Custom tool',
    });

    // Post-wait TOCTOU tightening blocks both approve() and approveNativeTool().
    const tightenExec = makeExecution(run2, async () => {
      store.put('bots', {
        id: 'bot-1',
        name: 'Interactive Bot',
        role: 'Helper',
        permissionPolicy: 'ask',
        workspacePath: dir,
        version: 2,
        archived: false,
      });
      return { decision: 'allow' };
    });
    await assert.rejects(
      () => service.approve(tightenExec, 'other_tool', {}),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_POLICY_TIGHTENED',
    );

    // Restore workspace_auto then tighten during native ask.
    store.put('bots', {
      id: 'bot-1',
      name: 'Interactive Bot',
      role: 'Helper',
      permissionPolicy: 'workspace_auto',
      workspacePath: dir,
      version: 3,
      archived: false,
    });
    const nativeTighten = await service.approveNativeTool(tightenExec, {
      toolName: 'Read',
      input: { file_path: '/etc/hosts' },
    });
    assert.equal(nativeTighten.decision, 'deny');
    assert.equal(nativeTighten.reason, 'TOOL_POLICY_TIGHTENED');
  } finally {
    await mcp.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sensitive credential paths are unified across sensitive-paths, isProtectedExternalPath, shell regex, and Seatbelt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-sensitive-unify-'));
  const fakeHome = join(dir, 'home');
  const workspace = join(dir, 'workspace');
  const dataRoot = join(dir, 'data-root');
  mkdirSync(join(fakeHome, '.terraform.d'), { recursive: true });
  mkdirSync(join(fakeHome, '.claude'), { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(dataRoot, { recursive: true });

  const sensitiveRelTargets = [
    '.terraform.d/credentials.tfrc.json',
    '.vault-token',
    '.pgpass',
    '.my.cnf',
    '.claude/settings.json',
    '.claude/settings.local.json',
  ];

  try {
    for (const rel of sensitiveRelTargets) {
      const fullPath = join(fakeHome, rel);
      writeFileSync(fullPath, 'secret\n', 'utf8');
      assert.equal(isSensitivePath(fullPath), true, `isSensitivePath must block ${rel}`);
      assert.equal(isSensitiveCredentialPath(fullPath), true, `isSensitiveCredentialPath must block ${rel}`);
      assert.equal(isSensitiveWorkspacePath(rel), true, `isSensitiveWorkspacePath must block ${rel}`);
      assert.equal(
        await isProtectedExternalPath(fullPath, dataRoot, workspace),
        true,
        `isProtectedExternalPath must block ${rel}`,
      );
      assert.equal(SENSITIVE_SHELL_RE.test(`cat ~/${rel}`), true, `SENSITIVE_SHELL_RE must match cat ~/${rel}`);
    }

    // Non-regression: workspace `.claude/skills/...` remains governed by workspace-skill approval (`ask`), not hard-denied by isSensitivePath.
    const workspaceSkillPath = join(workspace, '.claude', 'skills', 'demo', 'SKILL.md');
    assert.equal(isSensitivePath(workspaceSkillPath, dataRoot, workspace), false);
    const skillDecision = evaluateNativeToolDecision({
      profile: {
        mode: 'native_owner',
        nonOwner: false,
        allowNativeFileTools: true,
        allowNativeFileWrites: true,
        allowNativeShell: true,
        allowNativeWeb: false,
        workspacePath: workspace,
        permissionPolicy: 'workspace_auto',
        planMode: false,
        denySensitivePaths: true,
        requireHostApprovalForExternalWrite: true,
        failClosedOnApproval: false,
      },
      toolName: 'Write',
      isWrite: true,
      isShell: false,
      input: { path: workspaceSkillPath },
    });
    assert.equal(skillDecision.action, 'ask');

    // Seatbelt profile covers all unified credential targets.
    assert.ok(SENSITIVE_HOME_CREDENTIAL_DIRS.includes('.terraform.d'));
    assert.ok(SENSITIVE_HOME_CREDENTIAL_FILES.includes('.vault-token'));
    assert.ok(SENSITIVE_HOME_CREDENTIAL_FILES.includes('.pgpass'));
    assert.ok(SENSITIVE_HOME_CREDENTIAL_FILES.includes('.my.cnf'));
    assert.ok(SENSITIVE_HOME_CREDENTIAL_FILES.includes('.claude/settings.json'));
    assert.ok(SENSITIVE_HOME_CREDENTIAL_FILES.includes('.claude/settings.local.json'));
    const profile = buildMacosSeatbeltProfile({ workspacePath: workspace, dataRoot, homeDir: fakeHome });
    for (const target of [
      join(fakeHome, '.terraform.d'),
      join(fakeHome, '.vault-token'),
      join(fakeHome, '.pgpass'),
      join(fakeHome, '.my.cnf'),
      join(fakeHome, '.claude', 'settings.json'),
      join(fakeHome, '.claude', 'settings.local.json'),
    ]) {
      assert.ok(profile.includes(JSON.stringify(target)), `Seatbelt profile must deny ${target}`);
    }

    // Shared symlink resolver catches dangling symlink inside workspace targeting dataRoot and throws ELOOP on cycles.
    const danglingLink = join(workspace, 'escape-to-db');
    symlinkSync(join(dataRoot, 'nonexistent-secret.json'), danglingLink);
    assert.ok(resolveRealOrParentStrict(danglingLink).endsWith('nonexistent-secret.json'));
    assert.equal(
      shellReferencesDataRoot(`cat ${danglingLink}`, dataRoot, workspace, workspace),
      true,
      'data-root-shell-guard must resolve dangling symlinks into dataRoot',
    );
    const loopA = join(workspace, 'loop-a');
    const loopB = join(workspace, 'loop-b');
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    assert.throws(() => resolveRealOrParentStrict(loopA), /ELOOP/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
