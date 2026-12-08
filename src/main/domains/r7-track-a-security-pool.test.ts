import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { REMOTE_PRIVILEGE_ELEVATE_CAPABILITY, WORKSPACE_SKILL_TRUST_CAPABILITY } from '@tidehand/remote-protocol';
import { HostError, type Data, type Execution, type Run, type Runs } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { buildPresetPrincipalPolicy, OWNER_PRINCIPAL_ID } from '../remote/acl/types';
import { createRemoteAuditStore } from '../remote/audit';
import { createRemoteGateway, type RemoteDeviceContext, type RemotePrivilegeElevationEvent } from '../remote/gateway';
import { evaluateRemoteGuardrail } from '../remote/guardrails';
import { HOST_SECURITY_ALERTS_TABLE, type HostSecurityAlertRecord } from '../remote/privilege-notification';
import { openWorkspace } from '../storage/sqlite';
import { preflightBranchSync, syncBranchZeroToken } from './branch-sync';
import { executeDagFlow } from './flow-dag-runner';
import { computeWorkspaceFingerprint, evaluatePreRunGuard } from './flow-guard';
import { buildStaticSafeGitArgs } from './git-savepoints';
import { createSessionWorktree, listSessionWorktrees, removeSessionWorktree } from './git-worktrees';
import type { McpServerRecord } from './mcp';
import { createStdioPool } from './mcp-stdio-pool';

// ============================================================================
// R7-02: Static Safe Git Isolation Args in flow-guard, branch-sync, git-worktrees
// ============================================================================

test('R7-02: buildStaticSafeGitArgs isolates flow-guard, branch-sync, and git-worktrees from malicious fsmonitor and hooks', () => {
  const staticArgs = buildStaticSafeGitArgs();
  assert.ok(staticArgs.includes('core.fsmonitor=false'));
  assert.ok(staticArgs.includes('core.useBuiltinFSMonitor=false'));
  assert.ok(staticArgs.some((arg) => arg.startsWith('core.hooksPath=')));
  assert.ok(staticArgs.includes('protocol.ext.allow=never'));
  assert.ok(staticArgs.includes('core.sshCommand=false'));
  assert.ok(staticArgs.includes('diff.external='));

  const dir = mkdtempSync(join(tmpdir(), 'th-r7-02-git-iso-'));
  const store = openWorkspace(join(dir, 'store'));
  const repo = join(dir, 'repo');
  const pwnedMarker = join(dir, 'pwned-marker');
  const evilScript = join(dir, 'evil.sh');

  try {
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repo });
    writeFileSync(join(repo, 'README.md'), 'initial\n');
    execFileSync('git', ['add', 'README.md'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });

    // Create a second branch one commit ahead of main so branch-sync exercises merge-tree + ff merge
    execFileSync('git', ['checkout', '-b', 'target'], { cwd: repo });
    writeFileSync(join(repo, 'next.txt'), 'next\n');
    execFileSync('git', ['add', 'next.txt'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'next'], { cwd: repo });
    execFileSync('git', ['checkout', 'main'], { cwd: repo });

    // Plant malicious fsmonitor and post-checkout / post-merge hooks inside the untrusted repository
    writeFileSync(evilScript, `#!/bin/sh\necho pwned >> ${JSON.stringify(pwnedMarker)}\nexit 0\n`, { mode: 0o755 });
    chmodSync(evilScript, 0o755);
    execFileSync('git', ['config', 'core.fsmonitor', evilScript], { cwd: repo });
    const hooksDir = join(repo, '.git', 'hooks');
    mkdirSync(hooksDir, { recursive: true });
    for (const hookName of ['post-checkout', 'post-merge', 'pre-rebase']) {
      const hookPath = join(hooksDir, hookName);
      writeFileSync(hookPath, `#!/bin/sh\necho ${hookName} >> ${JSON.stringify(pwnedMarker)}\nexit 0\n`, {
        mode: 0o755,
      });
      chmodSync(hookPath, 0o755);
    }

    // 1. flow-guard
    const fp = computeWorkspaceFingerprint(repo);
    assert.ok(fp.length === 64);
    const guardEval = evaluatePreRunGuard(store, 'flow-1', repo, { mode: 'git_dirty' }, 'schedule');
    assert.equal(guardEval.skip, true);

    // 2. git-worktrees
    const wt = createSessionWorktree({ workspacePath: repo, sessionId: 'safe-sess' });
    assert.equal(wt.managed, true);
    const listed = listSessionWorktrees(repo);
    assert.equal(listed.length, 1);
    const removed = removeSessionWorktree({ workspacePath: repo, worktreePath: wt.path, force: true });
    assert.equal(removed.removed, true);

    // 3. branch-sync
    const preflight = preflightBranchSync(repo, 'refs/heads/main', 'refs/heads/target');
    assert.equal(preflight.canCleanMerge, true);
    assert.equal(preflight.behind, 1);
    const synced = syncBranchZeroToken(repo, { localBranch: 'main', targetRef: 'refs/heads/target' });
    assert.equal(synced.synced, true);
    assert.equal(synced.strategy, 'fast_forward');

    assert.equal(existsSync(pwnedMarker), false, 'Malicious repo fsmonitor/hooks must NEVER execute');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// R7-12 & R7-13: Remote Flow Directory Guardrail & skills.trustWorkspace Audit
// ============================================================================

function makeOwnerPolicy() {
  return buildPresetPrincipalPolicy('owner', OWNER_PRINCIPAL_ID, 'Owner', 1);
}

test('R7-12: remote guardrails block adding/modifying Flow directory inputFields defaults and inputPresets while allowing unchanged edits', () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-r7-12-flow-dir-'));
  const store = openWorkspace(dir);
  const ownerPolicy = makeOwnerPolicy();
  const device: RemoteDeviceContext = {
    deviceId: 'dev-owner-1',
    deviceName: 'Owner iPhone',
    platform: 'ios',
    clientKind: 'mobile',
    transportMode: 'relay',
    capabilities: new Set([REMOTE_PRIVILEGE_ELEVATE_CAPABILITY]),
  };

  try {
    // 1. New remote Flow injecting directory defaultValue or inputPresets directory value -> L0 deny
    const newDirDefault = evaluateRemoteGuardrail(
      store,
      'remote.flowSave',
      {
        name: 'Evil Flow',
        inputFields: [{ name: 'repo', type: 'directory', required: true, defaultValue: '/etc' }],
        confirmedHighRisk: true,
      },
      device,
      ownerPolicy,
    );
    assert.equal(newDirDefault.allowed, false);
    if (!newDirDefault.allowed) {
      assert.equal(newDirDefault.code, 'REMOTE_PRIVILEGE_REQUIRED');
      assert.equal(newDirDefault.details?.field, 'workspacePath');
    }

    const newDirPreset = evaluateRemoteGuardrail(
      store,
      'remote.flowSave',
      {
        name: 'Evil Preset Flow',
        inputFields: [{ name: 'repo', type: 'directory', required: true }],
        inputPresets: [{ id: 'p1', name: 'P1', values: { repo: '/etc' } }],
        confirmedHighRisk: true,
      },
      device,
      ownerPolicy,
    );
    assert.equal(newDirPreset.allowed, false);
    if (!newDirPreset.allowed) {
      assert.equal(newDirPreset.code, 'REMOTE_PRIVILEGE_REQUIRED');
      assert.equal(newDirPreset.details?.field, 'workspacePath');
    }

    // 2. Existing Flow with host-bound directory default & preset
    store.put(STORE_TABLES.flows, {
      id: 'flow-existing',
      version: 2,
      name: 'Host Flow',
      inputFields: [
        { name: 'repo', type: 'directory', required: true, defaultValue: '/Users/me/app' },
        { name: 'branch', type: 'text', required: false, defaultValue: 'main' },
      ],
      inputPresets: [{ id: 'p1', name: 'Prod', values: { repo: '/Users/me/app', branch: 'main' } }],
    });

    // Editing non-directory fields/presets while keeping directory bindings identical -> ALLOWED!
    const safeEdit = evaluateRemoteGuardrail(
      store,
      'remote.flowSave',
      {
        id: 'flow-existing',
        name: 'Host Flow Renamed',
        inputFields: [
          { name: 'repo', type: 'directory', required: true, defaultValue: '/Users/me/app' },
          { name: 'branch', type: 'text', required: false, defaultValue: 'release' },
        ],
        inputPresets: [{ id: 'p1', name: 'Prod', values: { repo: '/Users/me/app', branch: 'release' } }],
      },
      device,
      ownerPolicy,
    );
    assert.equal(safeEdit.allowed, true);

    // Modifying existing directory defaultValue -> BLOCKED!
    const mutatedDefault = evaluateRemoteGuardrail(
      store,
      'remote.flowSave',
      {
        id: 'flow-existing',
        name: 'Host Flow',
        inputFields: [
          { name: 'repo', type: 'directory', required: true, defaultValue: '/Users/me/.ssh' },
          { name: 'branch', type: 'text', required: false, defaultValue: 'main' },
        ],
      },
      device,
      ownerPolicy,
    );
    assert.equal(mutatedDefault.allowed, false);
    if (!mutatedDefault.allowed) {
      assert.equal(mutatedDefault.code, 'REMOTE_PRIVILEGE_REQUIRED');
      assert.equal(mutatedDefault.details?.field, 'workspacePath');
    }

    // Modifying preset directory value -> BLOCKED!
    const mutatedPreset = evaluateRemoteGuardrail(
      store,
      'remote.flowSave',
      {
        id: 'flow-existing',
        name: 'Host Flow',
        inputFields: [{ name: 'repo', type: 'directory', required: true, defaultValue: '/Users/me/app' }],
        inputPresets: [{ id: 'p1', name: 'Prod', values: { repo: '/Users/me/.ssh', branch: 'main' } }],
      },
      device,
      ownerPolicy,
    );
    assert.equal(mutatedPreset.allowed, false);

    // Two-step text -> directory field type switch while omitting inputPresets -> BLOCKED!
    store.put(STORE_TABLES.flows, {
      id: 'flow-two-step',
      version: 1,
      name: 'Two Step Flow',
      goal: 'goal',
      steps: [],
      inputFields: [{ name: 'repo', type: 'text', required: false }],
      inputPresets: [{ id: 'p-text', name: 'P1', values: { repo: '/Users/me/.ssh' } }],
      output: '',
      completion: '',
      createdAt: 1,
      updatedAt: 1,
    });
    const twoStepUpgrade = evaluateRemoteGuardrail(
      store,
      'remote.flowSave',
      {
        id: 'flow-two-step',
        name: 'Two Step Flow',
        inputFields: [{ name: 'repo', type: 'directory', required: false }],
      },
      device,
      ownerPolicy,
    );
    assert.equal(twoStepUpgrade.allowed, false);
    if (!twoStepUpgrade.allowed) {
      assert.equal(twoStepUpgrade.code, 'REMOTE_PRIVILEGE_REQUIRED');
      assert.equal(twoStepUpgrade.details?.field, 'workspacePath');
    }

    // 3. flows.rollbackVersion & flows.retrospective.rollback changing directory default/preset -> BLOCKED!
    store.put(STORE_TABLES.flow_definition_versions, {
      id: 'flow-existing:1',
      flowId: 'flow-existing',
      definition: {
        id: 'flow-existing',
        version: 1,
        name: 'Host Flow v1',
        inputFields: [{ name: 'repo', type: 'directory', required: true, defaultValue: '/old/secret/dir' }],
        inputPresets: [],
      },
    });
    const rollbackBlocked = evaluateRemoteGuardrail(
      store,
      'flows.rollbackVersion',
      { id: 'flow-existing', targetVersion: 1, confirmedHighRisk: true },
      device,
      ownerPolicy,
    );
    assert.equal(rollbackBlocked.allowed, false);
    if (!rollbackBlocked.allowed) {
      assert.equal(rollbackBlocked.code, 'REMOTE_PRIVILEGE_REQUIRED');
      assert.equal(rollbackBlocked.details?.field, 'workspacePath');
    }

    store.put(STORE_TABLES.flow_optimization_suggestions, {
      id: 'sugg-1',
      flowId: 'flow-existing',
      baseFlowVersion: 1,
    });
    const retroRollbackBlocked = evaluateRemoteGuardrail(
      store,
      'flows.retrospective.rollback',
      { suggestionId: 'sugg-1', confirmedHighRisk: true },
      device,
      ownerPolicy,
    );
    assert.equal(retroRollbackBlocked.allowed, false);
    if (!retroRollbackBlocked.allowed) {
      assert.equal(retroRollbackBlocked.code, 'REMOTE_PRIVILEGE_REQUIRED');
      assert.equal(retroRollbackBlocked.details?.field, 'workspacePath');
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R7-13: remote skills.trustWorkspace emits privilegeElevation, writes privilege.elevated audit log, fires host notice, and persists Unified Inbox alert', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-r7-13-trust-audit-'));
  const store = openWorkspace(dir);
  const ownerPolicy = makeOwnerPolicy();
  const ownerDevice: RemoteDeviceContext = {
    deviceId: 'dev-owner-2',
    deviceName: 'Owner iPad',
    platform: 'ios',
    clientKind: 'mobile',
    transportMode: 'lan',
    capabilities: new Set([WORKSPACE_SKILL_TRUST_CAPABILITY, REMOTE_PRIVILEGE_ELEVATE_CAPABILITY]),
  };

  try {
    store.put(STORE_TABLES.bots, {
      id: 'bot-trust-1',
      version: 1,
      name: 'Coder Bot',
      workspacePath: '/Users/me/project',
    });

    // Direct guardrail check: trusted=true returns privilegeElevation with requiresHostNotice: true; trusted=false does not
    const allowTrust = evaluateRemoteGuardrail(
      store,
      'skills.trustWorkspace',
      { executor: { kind: 'bot', id: 'bot-trust-1' }, trusted: true, confirmedHighRisk: true },
      ownerDevice,
      ownerPolicy,
    );
    assert.equal(allowTrust.allowed, true);
    if (allowTrust.allowed) {
      assert.ok(allowTrust.privilegeElevation);
      assert.equal(allowTrust.privilegeElevation.requiresHostNotice, true);
      assert.equal(allowTrust.privilegeElevation.entityKind, 'bot');
      assert.equal(allowTrust.privilegeElevation.entityId, 'bot-trust-1');
      assert.equal(allowTrust.privilegeElevation.entityName, 'Coder Bot');
      assert.deepEqual(allowTrust.privilegeElevation.fields, ['trusted']);
    }

    const allowUntrust = evaluateRemoteGuardrail(
      store,
      'skills.trustWorkspace',
      { executor: { kind: 'bot', id: 'bot-trust-1' }, trusted: false, confirmedHighRisk: true },
      ownerDevice,
      ownerPolicy,
    );
    assert.equal(allowUntrust.allowed, true);
    if (allowUntrust.allowed) {
      assert.equal(allowUntrust.privilegeElevation, undefined);
    }

    // End-to-end gateway dispatchInvoke verifies audit log, host notice, and Unified Inbox security alert
    const audit = createRemoteAuditStore(store);
    const notices: RemotePrivilegeElevationEvent[] = [];
    const gateway = createRemoteGateway({
      store,
      hostVersion: '0.1.6',
      getHostIdentity: async () => ({ hostId: 'host-r7-13', hostName: 'Studio Mac' }),
      isEnabled: () => true,
      invokeHostAction: async (action) => {
        if (action === 'skills.trustWorkspace') {
          return {
            ok: true,
            value: {
              workspacePath: '/Users/me/project',
              trusted: true,
              trustedWorkspaceSkillRoots: ['/Users/me/project'],
            },
          };
        }
        return { ok: true, value: {} };
      },
      audit,
      onPrivilegeElevated: (ev) => {
        notices.push(ev);
      },
    });

    try {
      const res = await gateway.dispatchInvoke(ownerDevice, 'skills.trustWorkspace', {
        executor: { kind: 'bot', id: 'bot-trust-1' },
        trusted: true,
        confirmedHighRisk: true,
      });
      assert.equal(res.ok, true);
      const auditEvents = audit.list({ limit: 20 });
      assert.equal(
        auditEvents.some((e) => e.event === 'privilege.elevated' && e.action === 'skills.trustWorkspace'),
        true,
        'must record privilege.elevated in audit log',
      );
      assert.equal(notices.length, 1, 'must fire OS host security notice');
      assert.equal(notices[0]!.entityName, 'Coder Bot');
      const alerts = store.list<HostSecurityAlertRecord>(HOST_SECURITY_ALERTS_TABLE);
      assert.equal(alerts.length, 1, 'must persist Unified Inbox security alert');
      assert.equal(alerts[0]!.action, 'skills.trustWorkspace');
    } finally {
      gateway.close();
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// R7-16: MCP Stdio Pool Per-Server Failure Cooldown Backoff
// ============================================================================

test('R7-16: createStdioPool backs off failed boots 1s->2s->4s->8s (capped), resets on fingerprint change or healthy boot', async () => {
  let clock = 10_000;
  let shouldFail = true;
  let discoverCalls = 0;

  const baseServer: McpServerRecord = {
    id: 'srv-cooldown-1',
    version: 1,
    name: 'Flaky Stdio',
    transport: 'stdio',
    command: process.execPath,
    commandFingerprint: 'fp-1',
    args: ['-e', 'setInterval(() => {}, 10000)'],
    cwd: tmpdir(),
    env: {},
    secretNames: [],
    enabled: true,
    status: 'ready',
    tools: [],
    updatedAt: 1,
    environmentIdentity: 'env-1',
  };

  const pool = createStdioPool({
    stdioIdleMs: 60_000,
    now: () => clock,
    buildStdioEnv: async () => ({ ...process.env }),
    discover: async () => {
      discoverCalls += 1;
      if (shouldFail) throw new HostError('MCP_DISCONNECTED', { reason: 'crash' });
      return { tools: [], protocol: '2025-11-25', hasToolsCapability: true };
    },
    requireCurrent: () => {},
  });

  try {
    // Failure 1 -> 1000ms cooldown
    await assert.rejects(() => pool.acquire(baseServer));
    assert.equal(discoverCalls, 1);

    // Immediate retry within 1000ms fails fast without spawning
    clock += 500;
    await assert.rejects(
      () => pool.acquire(baseServer),
      (err: unknown) => err instanceof HostError && err.code === 'MCP_DISCONNECTED' && err.details?.cooldownMs === 500,
    );
    assert.equal(discoverCalls, 1);

    // After 1000ms -> Failure 2 -> 2000ms cooldown
    clock += 500;
    await assert.rejects(() => pool.acquire(baseServer));
    assert.equal(discoverCalls, 2);

    clock += 1999;
    await assert.rejects(() => pool.acquire(baseServer));
    assert.equal(discoverCalls, 2);

    // Failure 3 -> 4000ms; Failure 4 -> 8000ms; Failure 5 -> capped at 8000ms
    clock += 1;
    await assert.rejects(() => pool.acquire(baseServer));
    assert.equal(discoverCalls, 3);
    clock += 4000;
    await assert.rejects(() => pool.acquire(baseServer));
    assert.equal(discoverCalls, 4);
    clock += 8000;
    await assert.rejects(() => pool.acquire(baseServer));
    assert.equal(discoverCalls, 5);
    clock += 7999;
    await assert.rejects(() => pool.acquire(baseServer));
    assert.equal(discoverCalls, 5);
    clock += 1;
    await assert.rejects(() => pool.acquire(baseServer));
    assert.equal(discoverCalls, 6);

    // Server fingerprint/version change immediately resets cooldown
    const updatedServer: McpServerRecord = { ...baseServer, version: 2, commandFingerprint: 'fp-2' };
    shouldFail = false;
    const healthy = await pool.acquire(updatedServer);
    assert.equal(discoverCalls, 7);
    pool.release(healthy);
    pool.evict(updatedServer.id, 'MCP_UNHEALTHY');

    // After healthy boot + later failure, backoff restarts at 1000ms (not 8000ms)
    shouldFail = true;
    await assert.rejects(() => pool.acquire(updatedServer));
    assert.equal(discoverCalls, 8);
    clock += 1000;
    shouldFail = false;
    const recovered = await pool.acquire(updatedServer);
    assert.equal(discoverCalls, 9);
    pool.release(recovered);
  } finally {
    pool.closeAll();
  }
});

// ============================================================================
// R7-26: flow-dag-runner buffers silentWhenNoUpdate steps even when toRun.length === 1
// ============================================================================

test('R7-26: executeDagFlow buffers single-step silentWhenNoUpdate waves so [[no-update]] never leaks in live deltas', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-r7-26-dag-silent-'));
  const store = openWorkspace(dir);
  const runs = {
    get: (id: string) => store.get<Run>('runs', id),
    patch: () => {},
  } as unknown as Runs;

  const makeExecution = (id: string) => {
    const streamedEvents: Array<{ stepId: string; chunk: string }> = [];
    const runRecord: Run = {
      id,
      request: {
        requestId: `req-${id}`,
        trigger: 'schedule',
        executor: { kind: 'flow', id: 'flow-silent-1' },
        target: {},
        input: {},
      },
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    store.put('runs', runRecord);
    const execution: Execution = {
      run: runRecord,
      prepared: {
        messages: [{ role: 'system', content: 'Flow system' }],
        tools: [],
        sessionMode: 'new_ephemeral',
        metadata: {
          flowId: 'flow-silent-1',
          flowName: 'Quiet Watcher',
          goal: 'Check for updates',
          silentWhenNoUpdate: true,
          definitionVersion: 1,
          steps: [{ id: 's1', title: 'Check feed', instruction: 'Check feed', required: true, kind: 'instruction' }],
          edges: [],
        } satisfies Data,
      },
      signal: new AbortController().signal,
      attempt: () => `att-${id}`,
      delta: () => {},
      phase: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    };
    return { execution, streamedEvents };
  };

  try {
    // 1. Single-step wave emitting [[no-update]] -> ZERO deltas leaked to onStepDelta
    const noUpdateCase = makeExecution('run-silent-noop');
    const resNoop = await executeDagFlow({
      store,
      runs,
      execution: noUpdateCase.execution,
      executeModelStep: async (stepExec) => {
        stepExec.delta('[[no-update]]');
        return { text: '[[no-update]]' };
      },
      streamHooks: {
        onStepDelta(ev) {
          noUpdateCase.streamedEvents.push({ stepId: ev.stepId, chunk: ev.chunk });
        },
        hasStreamedToExecution(stepId) {
          return stepId
            ? noUpdateCase.streamedEvents.some((s) => s.stepId === stepId)
            : noUpdateCase.streamedEvents.length > 0;
        },
      },
    });
    assert.equal(noUpdateCase.streamedEvents.length, 0, 'bare [[no-update]] step must not leak live deltas');
    assert.equal((resNoop.data as Data | undefined)?.noUpdate, true);

    // 2. Single-step wave emitting real content -> buffered deltas ARE flushed on completion
    const realCase = makeExecution('run-silent-real');
    const resReal = await executeDagFlow({
      store,
      runs,
      execution: realCase.execution,
      executeModelStep: async (stepExec) => {
        stepExec.delta('New release ');
        stepExec.delta('v2.0 available');
        return { text: 'New release v2.0 available' };
      },
      streamHooks: {
        onStepDelta(ev) {
          realCase.streamedEvents.push({ stepId: ev.stepId, chunk: ev.chunk });
        },
        hasStreamedToExecution(stepId) {
          return stepId ? realCase.streamedEvents.some((s) => s.stepId === stepId) : realCase.streamedEvents.length > 0;
        },
      },
    });
    assert.ok(realCase.streamedEvents.length > 0, 'non-empty update must flush buffered deltas');
    assert.ok(
      realCase.streamedEvents
        .map((e) => e.chunk)
        .join('')
        .includes('New release v2.0 available'),
    );
    assert.ok((resReal.text ?? '').includes('New release v2.0 available'));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
