import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isHighRiskAttentionDetails, type UnifiedInboxItem } from '@tidehand/remote-protocol';
import { HostError, type Data, type Execution, type PreparedRun, type Run, type Store } from '../../shared/host';
import { createHostInboxAdapters } from '../core/host/inbox-adapters';
import { dispatch } from '../models/dispatch';
import { createCodex } from '../models/codex';
import type { ChildProcesses } from '../models/process';
import { TABLE } from '../models/routes';
import { RunError, type Connection, type Kind, type OwnedSession, type Runtime, type Secrets } from '../models/types';
import { HIGH_RISK_SENSITIVE_REASONS } from '../policy/trusted-policy';
import { resolveExecutorWorkspace } from '../policy/workspace-scope';
import { createRemoteAclEnforcer, createRemoteAclStore, OWNER_PRINCIPAL_ID } from '../remote/acl';
import { createAttention } from '../runtime/attention';
import { createRunSteerAndQueueHandlers } from '../runtime/run-steer-handlers';
import { openWorkspace } from '../storage/sqlite';
import { createApprovalService } from '../tools/approval-service';
import { computeBotContextFingerprint } from './bots/types';
import { executeEngineeringTool, SSH_EXEC_SPEC } from './engineering-tools';
import { executeFlowLifecycleTool, UPDATE_FLOW_SPEC } from './flow-lifecycle-tools';
import { createFlows } from './flows';
import { executeScheduleTool, SCHEDULE_CREATE_SPEC } from './schedule-tools';
import { APP_CAPABILITIES_SPEC, executeSettingsTool } from './settings-tools';
import { CREATE_SKILL_SPEC, executeSkillLifecycleTool } from './skill-lifecycle-tools';
import { isLexicallySensitiveExternalPath } from './skill-source-guard';
import { executeSkillRemoteTool, INSTALL_SKILL_SPEC } from './skill-remote-tools';
import { executeCrossObjectTool } from './tools/cross-object-runner';
import { executeDeleteFlow, reconcileDirectFlowToolSuccess } from './tools/flow-runtime-tools';
import { assembleRunTools } from './tools/register-tools';
import { createMcp } from './mcp';
import { createSkills } from './skills';

function makeExecution(run: Run, prepared: PreparedRun, overrides?: Partial<Execution>): Execution {
  return {
    run,
    prepared,
    signal: new AbortController().signal,
    attempt: () => 'att-1',
    phase: () => {},
    delta: () => {},
    callTool: async () => ({}),
    ask: async () => ({ decision: 'allow' }),
    ...overrides,
  };
}

function seedConnection(store: Store, id = 'conn-1', kind: Kind = 'pi'): Connection {
  const conn: Connection = {
    id,
    version: 1,
    identityEpoch: 1,
    kind,
    name: 'Test Connection',
    enabled: true,
    authMode: 'api-key',
    presetId: 'openai-api',
    protocol: 'openai-chat',
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
  };
  store.put(TABLE.connection, conn);
  store.put(TABLE.model, {
    id: `${id}:model-a`,
    connectionId: id,
    identityEpoch: 1,
    modelId: 'model-a',
    modelKey: 'model-a',
    name: 'Model A',
    source: 'catalog',
    available: true,
    verified: true,
    tools: true,
    images: true,
    efforts: [],
    contextWindow: 128_000,
    maxOutput: 4096,
    protocol: 'openai-chat',
  });
  return conn;
}

test('Cross-principal session handle isolation: computeBotContextFingerprint, dispatch OwnedSession isolation, and Codex nonOwner defense-in-depth', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-r4-m01-'));
  const store = openWorkspace(dir);
  try {
    // 1. computeBotContextFingerprint preserves owner digest and differentiates nonOwner / principalScope.
    const ownerFp = computeBotContextFingerprint({
      botId: 'bot-1',
      version: 1,
      historyEpoch: 0,
      sessionHistoryEpoch: 0,
      planMode: false,
    });
    const ownerExplicitFp = computeBotContextFingerprint({
      botId: 'bot-1',
      version: 1,
      historyEpoch: 0,
      sessionHistoryEpoch: 0,
      planMode: false,
      principalScope: 'owner',
    });
    const memberFp = computeBotContextFingerprint({
      botId: 'bot-1',
      version: 1,
      historyEpoch: 0,
      sessionHistoryEpoch: 0,
      planMode: false,
      nonOwner: true,
      principalScope: 'principal-member',
    });
    assert.equal(ownerFp, ownerExplicitFp);
    assert.notEqual(ownerFp, memberFp);

    // 2. dispatch: owner turn stores OwnedSession; non-owner and external group turns never reuse or overwrite it.
    seedConnection(store, 'conn-1', 'pi');
    const seenCalls: Array<{ handle?: string; sessionMode: string }> = [];
    const fakeRuntime: Runtime = {
      tools: true,
      async catalog() {
        return [];
      },
      async run(input) {
        seenCalls.push({ handle: input.handle, sessionMode: input.sessionMode });
        input.sent();
        input.accepted();
        return { text: 'ok', handle: `handle-${seenCalls.length}` };
      },
    };
    const runtimes: Record<Kind, Runtime> = {
      pi: fakeRuntime,
      claude: fakeRuntime,
      codex: fakeRuntime,
      antigravity: fakeRuntime,
      opencode: fakeRuntime,
      'acp-plugin': fakeRuntime,
    };
    const secrets: Secrets = { get: async () => undefined, set: async () => {}, remove: async () => {} };

    const basePrepared: PreparedRun = {
      messages: [
        { role: 'system', content: 'System' },
        { role: 'user', content: 'Hello' },
      ],
      selection: { kind: 'direct', connectionId: 'conn-1', modelId: 'model-a' },
      sessionMode: 'resume_owned',
      sessionRef: 'sess-shared-1',
      contextFingerprint: ownerFp,
    };

    const ownerRun: Run = {
      id: 'run-owner-1',
      status: 'running',
      lastSeq: 0,
      createdAt: 1000,
      text: '',
      request: {
        requestId: 'req-owner-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-shared-1' },
        origin: { kind: 'desktop', principalId: OWNER_PRINCIPAL_ID },
      },
    };
    await dispatch(store, secrets, runtimes, makeExecution(ownerRun, basePrepared));
    const storedAfterOwner = store.list<OwnedSession>(TABLE.session);
    assert.equal(storedAfterOwner.length, 1);
    assert.equal(storedAfterOwner[0]!.handle, 'handle-1');

    // Non-owner remote principal on the exact same sessionRef & contextFingerprint.
    const memberRun: Run = {
      ...ownerRun,
      id: 'run-member-1',
      request: {
        ...ownerRun.request,
        requestId: 'req-member-1',
        origin: { kind: 'remote_mobile', principalId: 'principal-alice' },
      },
    };
    await dispatch(store, secrets, runtimes, makeExecution(memberRun, basePrepared));
    assert.equal(seenCalls[1]!.handle, undefined, 'Non-owner must never receive owner native handle');
    assert.equal(seenCalls[1]!.sessionMode, 'new_ephemeral', 'Non-owner must run in isolated ephemeral mode');
    assert.equal(
      store.get<OwnedSession>(TABLE.session, storedAfterOwner[0]!.id)?.handle,
      'handle-1',
      'Non-owner turn must never overwrite owner OwnedSession handle',
    );

    // External IM group turn on the exact same sessionRef.
    const groupRun: Run = {
      ...ownerRun,
      id: 'run-group-1',
      request: {
        ...ownerRun.request,
        requestId: 'req-group-1',
        origin: { kind: 'channel', chatType: 'group', isOwner: true },
      },
    };
    await dispatch(store, secrets, runtimes, makeExecution(groupRun, basePrepared));
    assert.equal(seenCalls[2]!.handle, undefined, 'External IM group must never receive owner native handle');
    assert.equal(seenCalls[2]!.sessionMode, 'new_ephemeral');
    assert.equal(
      store.get<OwnedSession>(TABLE.session, storedAfterOwner[0]!.id)?.handle,
      'handle-1',
      'External IM group must never overwrite owner OwnedSession handle',
    );

    // 3. Codex runtime defense-in-depth: nonOwner executionProfile never calls thread/resume.
    const codexMethods: Array<{ method: string; params: Data }> = [];
    const fakeCodexScript = join(dir, 'fake-codex.mjs');
    writeFileSync(
      fakeCodexScript,
      `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
  } else if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
    process.stderr.write('METHOD:' + msg.method + ':' + JSON.stringify(msg.params) + '\\n');
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        thread: { id: 'thr-1', ephemeral: msg.params?.ephemeral === true },
        activePermissionProfile: { id: 'tidehand-restricted' },
        instructionSources: [],
      },
    }) + '\\n');
  } else if (msg.method === 'turn/start') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-1' } } }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: 'thr-1', turnId: 'turn-1', itemId: 'i1', delta: 'isolated' } }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-1', turnId: 'turn-1', turn: { id: 'turn-1', status: 'completed' } } }) + '\\n');
  }
});
`,
      'utf8',
    );
    const { spawn } = await import('node:child_process');
    const processes = {
      start(_exe: string, _args: string[], cwd: string, env: NodeJS.ProcessEnv) {
        const child = spawn(process.execPath, [fakeCodexScript], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
        child.stderr.on('data', (chunk: Buffer) => {
          for (const line of chunk.toString('utf8').split('\n')) {
            if (line.startsWith('METHOD:')) {
              const firstColon = line.indexOf(':', 7);
              const method = line.slice(7, firstColon);
              const params = JSON.parse(line.slice(firstColon + 1)) as Data;
              codexMethods.push({ method, params });
            }
          }
        });
        return child;
      },
      children: new Set(),
      closed: false,
      close() {},
    } as unknown as ChildProcesses;
    const codexRuntime = createCodex(processes, join(dir, 'codex-root'), undefined, async () => process.execPath);
    const codexConn: Connection = {
      id: 'codex-1',
      version: 1,
      identityEpoch: 1,
      kind: 'codex',
      name: 'Codex',
      enabled: true,
      authMode: 'oauth',
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
      accountFingerprint: 'fp-1',
    };
    const res = await codexRuntime.run({
      connection: codexConn,
      modelId: 'gpt-5',
      credentials: {},
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      handle: 'bridge:codex-1:v2:owner-secret-thread',
      sessionMode: 'resume_owned',
      loopbackBridge: { baseUrl: 'http://127.0.0.1:41234/v1', token: 'tok' },
      executionProfile: {
        mode: 'host_controlled_strict',
        nonOwner: true,
        allowNativeFileTools: false,
        allowNativeShell: false,
        allowNativeWeb: false,
        permissionPolicy: 'ask',
        planMode: false,
        denySensitivePaths: true,
        requireHostApprovalForExternalWrite: true,
        failClosedOnApproval: false,
      },
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    });
    assert.equal(res.text, 'isolated');
    assert.equal(codexMethods.length, 1);
    assert.equal(codexMethods[0]!.method, 'thread/start', 'nonOwner Codex run must never call thread/resume');
    assert.equal(codexMethods[0]!.params.ephemeral, true, 'nonOwner Codex thread must be ephemeral');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Dispatch preserves MODEL_CONTEXT_OVERFLOW and MODEL_SESSION_REFUSED after accepted() without silent retry on output', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-r4-m12-'));
  const store = openWorkspace(dir);
  try {
    seedConnection(store, 'conn-1', 'pi');
    const secrets: Secrets = { get: async () => undefined, set: async () => {}, remove: async () => {} };

    let overflowAttempts = 0;
    const overflowRuntime: Runtime = {
      tools: true,
      async catalog() {
        return [];
      },
      async run(input) {
        overflowAttempts += 1;
        input.sent();
        input.delta('partial output before overflow');
        throw new RunError('MODEL_CONTEXT_OVERFLOW', 'unexecuted', true, {
          protocolMessage: 'maximum context length exceeded',
        });
      },
    };
    const makeRuntimes = (rt: Runtime): Record<Kind, Runtime> => ({
      pi: rt,
      claude: rt,
      codex: rt,
      antigravity: rt,
      opencode: rt,
      'acp-plugin': rt,
    });
    const run: Run = {
      id: 'run-m12-1',
      status: 'running',
      lastSeq: 0,
      createdAt: 1000,
      text: '',
      request: {
        requestId: 'req-m12-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
        origin: { kind: 'desktop', principalId: OWNER_PRINCIPAL_ID },
      },
    };
    const prepared: PreparedRun = {
      messages: [
        { role: 'system', content: 'System' },
        { role: 'user', content: 'Hello' },
      ],
      selection: { kind: 'direct', connectionId: 'conn-1', modelId: 'model-a' },
      sessionMode: 'new_ephemeral',
    };

    await assert.rejects(
      () => dispatch(store, secrets, makeRuntimes(overflowRuntime), makeExecution(run, prepared)),
      (err: unknown) => err instanceof HostError && err.code === 'MODEL_CONTEXT_OVERFLOW',
    );
    assert.equal(overflowAttempts, 1, 'Must not silently retry once output was already streamed');

    let refusedAttempts = 0;
    const refusedRuntime: Runtime = {
      tools: true,
      async catalog() {
        return [];
      },
      async run(input) {
        refusedAttempts += 1;
        input.sent();
        input.accepted();
        throw new HostError('MODEL_SESSION_REFUSED', { protocolMessage: 'session not found' });
      },
    };
    await assert.rejects(
      () => dispatch(store, secrets, makeRuntimes(refusedRuntime), makeExecution(run, prepared)),
      (err: unknown) => err instanceof HostError && err.code === 'MODEL_SESSION_REFUSED',
    );
    assert.equal(refusedAttempts, 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Settings tools registration and app_capabilities(scope=control) block non-owner and external group turns while keeping Owner 1:1 working', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-r4-n01-'));
  const store = openWorkspace(dir);
  try {
    const aclStore = createRemoteAclStore(store);
    const member = aclStore.savePrincipal({
      displayName: 'Guest',
      preset: 'custom',
      bots: { defaultMode: 'none', grants: { 'bot-1': 'chat_shared' }, canCreateDedicatedBot: false },
    });
    store.put('bots', { id: 'bot-1', version: 1, name: 'Helper', role: 'Assistant', archived: false });
    const mcp = createMcp(store, { get: async () => undefined, set: async () => {}, remove: async () => {} });
    const collectTools = (run: Run, policy?: ReturnType<typeof aclStore.resolvePolicy>) => {
      const prepared: PreparedRun = {
        messages: [{ role: 'user', content: 'hi' }],
        sessionMode: 'new_ephemeral',
        metadata: {},
      };
      assembleRunTools(
        {
          store,
          mcp,
          preparedIndices: new WeakMap(),
          resolveRunPolicy: () => policy,
          grants: () => [],
          isMcpServerOptedOut: () => false,
          isComputerUseOptedOut: () => false,
          buildAuthorizationMetadata: () =>
            ({
              authorizationStamp: 'stamp',
              nonMcpGrantsSnapshot: {},
              capabilityStamps: { browserProfileDigest: '' },
            }) as never,
          mcpServerSecurityStamp: () => 'stamp',
        },
        run,
        prepared,
      );
      const deferred = (prepared.metadata?.deferredToolNames as string[] | undefined) ?? [];
      return [...(prepared.tools ?? []).map((t) => t.name), ...deferred];
    };

    const ownerDmRun: Run = {
      id: 'run-owner-dm',
      status: 'running',
      lastSeq: 0,
      createdAt: 1000,
      text: '',
      request: {
        requestId: 'r1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 's1' },
        origin: { kind: 'channel', chatType: 'direct', isOwner: true },
      },
    };
    assert.ok(collectTools(ownerDmRun).includes('app_capabilities'), 'Owner 1:1 IM DM retains settings tools');

    const nonOwnerRun: Run = {
      ...ownerDmRun,
      id: 'run-nonowner',
      request: { ...ownerDmRun.request, origin: { kind: 'remote_mobile', principalId: member.id } },
    };
    assert.ok(
      !collectTools(nonOwnerRun, member).includes('app_capabilities'),
      'Non-owner must not receive settings tools',
    );

    const groupRun: Run = {
      ...ownerDmRun,
      id: 'run-ext-group',
      request: { ...ownerDmRun.request, origin: { kind: 'channel', chatType: 'group', isOwner: true } },
    };
    assert.ok(
      !collectTools(groupRun).includes('app_capabilities'),
      'External IM group must not receive settings tools',
    );

    // Defense-in-depth direct execution of app_capabilities(scope='control').
    for (const [label, run, isNonOwner] of [
      ['non-owner', nonOwnerRun, true],
      ['external group', groupRun, false],
    ] as const) {
      await assert.rejects(
        () =>
          executeSettingsTool({
            store,
            execution: makeExecution(run, { messages: [], sessionMode: 'new_ephemeral' }),
            name: APP_CAPABILITIES_SPEC.name,
            input: { scope: 'control', section: 'models' },
            intent: () => {},
            nonOwnerRun: isNonOwner,
            directApplyAllowed: false,
            countConfirmedSettingsWrites: () => 0,
            approve: async () => {},
          }),
        (err: unknown) => err instanceof HostError && err.code === 'APP_CONTROL_OWNER_ONLY',
        `${label} must be blocked on control scope`,
      );
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Control-plane escape closure: create_flow, update_flow, and schedule_create require explicit confirmation on workspace/privilege/target widening', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-r4-n04-'));
  const wsRoot = mkdtempSync(join(tmpdir(), 'tidehand-r4-n04-ws-'));
  const store = openWorkspace(dir);
  try {
    const botWs = join(wsRoot, 'bot-ws');
    const otherWs = join(wsRoot, 'other-ws');
    mkdirSync(botWs, { recursive: true });
    mkdirSync(otherWs, { recursive: true });
    store.put('bots', {
      id: 'bot-1',
      version: 1,
      name: 'Caller Bot',
      role: 'Assistant',
      workspacePath: botWs,
      permissionPolicy: 'workspace_auto',
      archived: false,
    });
    store.put('bots', {
      id: 'bot-2',
      version: 1,
      name: 'Target Bot',
      role: 'Assistant',
      permissionPolicy: 'workspace_auto',
      archived: false,
    });
    const flows = createFlows(
      store,
      {
        start: () => {
          throw new Error('not used');
        },
      } as never,
      undefined,
      undefined,
      undefined,
      dir,
    );

    const run: Run = {
      id: 'run-n04',
      status: 'running',
      lastSeq: 0,
      createdAt: 1000,
      text: '',
      request: {
        requestId: 'req-n04',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
        origin: { kind: 'desktop', principalId: OWNER_PRINCIPAL_ID },
      },
    };
    const execution = makeExecution(run, { messages: [], sessionMode: 'new_ephemeral' });

    // 1. create_flow with allowWorkspaceWrite: true or different workspacePath -> high-risk privilege_escalation approval (never direct-applied).
    for (const defPatch of [{ allowWorkspaceWrite: true }, { workspacePath: otherWs }]) {
      const approvals: Array<{
        riskLevel?: string;
        safetyFloorCategory?: string;
        nonBypassableOnTrustedUpgrade?: boolean;
      }> = [];
      await executeCrossObjectTool({
        store,
        calls: {
          target: () => undefined,
          lineage: () => {},
          invoke: async () => ({}),
          create: () => ({ flowId: 'flow-created', version: 1 }),
        } as never,
        execution,
        ctx: {
          run,
          permissionPolicy: 'trusted',
          workspace: { workspacePath: botWs, policy: 'trusted', allowWorkspaceWrite: true },
          allowHostMcpAndCua: true,
          trustedAutoApprove: true,
          directApplyAllowed: true,
          nonOwnerRun: false,
          isGroupChannel: false,
          isNativeGroupChat: false,
          isReadOnlyHeartbeat: false,
        },
        key: 'k1',
        name: 'create_flow',
        input: {
          definition: {
            name: 'Escalated Flow',
            goal: 'Write files',
            steps: [{ id: 's1', kind: 'instruction', title: 'Run', instruction: 'Do it' }],
            ...defPatch,
          },
        },
        intent: () => {},
        approve: async (_exec, _name, _inp, _target, opts) => {
          approvals.push({
            riskLevel: opts?.riskLevel,
            safetyFloorCategory: opts?.safetyFloorCategory,
            nonBypassableOnTrustedUpgrade: opts?.nonBypassableOnTrustedUpgrade,
          });
        },
      });
      assert.equal(approvals.length, 1, `create_flow with ${JSON.stringify(defPatch)} must require approval`);
      assert.equal(approvals[0]!.riskLevel, 'high');
      assert.equal(approvals[0]!.safetyFloorCategory, 'privilege_escalation');
      assert.equal(approvals[0]!.nonBypassableOnTrustedUpgrade, true);
    }

    // 2. update_flow widening allowWorkspaceWrite, workspacePath, or removing preRunGuard -> FLOW_PERMISSION_WIDEN_CONFIRMATION even under trustedAutoApprove.
    const savedFlow = flows.save({
      definition: {
        name: 'Guarded Flow',
        goal: 'Inspect repo',
        output: 'Inspection summary',
        completion: 'Summary returned',
        steps: [{ id: 's1', kind: 'instruction', title: 'Check', instruction: 'Check' }],
        workspacePath: botWs,
        allowWorkspaceWrite: false,
        preRunGuard: { mode: 'git_dirty', applyOnManual: true },
      },
    });
    for (const patch of [
      { allowWorkspaceWrite: true },
      { workspacePath: otherWs },
      { preRunGuard: { mode: 'none' } },
    ]) {
      const approvals: Array<{
        sensitiveReason?: string;
        safetyFloorCategory?: string;
        nonBypassableOnTrustedUpgrade?: boolean;
      }> = [];
      await executeFlowLifecycleTool({
        store,
        execution,
        name: UPDATE_FLOW_SPEC.name,
        input: { flowId: savedFlow.id, definition: patch },
        intent: () => {},
        nonOwnerRun: false,
        trustedAutoApprove: true,
        flows: () => flows,
        approve: async (_n, _p, opts) => {
          approvals.push({
            sensitiveReason: opts?.sensitiveReason,
            safetyFloorCategory: opts?.safetyFloorCategory,
            nonBypassableOnTrustedUpgrade: opts?.nonBypassableOnTrustedUpgrade,
          });
        },
      });
      assert.equal(approvals.length, 1, `update_flow with ${JSON.stringify(patch)} must hit safety floor`);
      assert.equal(approvals[0]!.sensitiveReason, 'FLOW_PERMISSION_WIDEN_CONFIRMATION');
      assert.equal(approvals[0]!.safetyFloorCategory, 'privilege_escalation');
      assert.equal(approvals[0]!.nonBypassableOnTrustedUpgrade, true);
      // Restore flow for next iteration.
      flows.save({
        id: savedFlow.id,
        expectedVersion: flows.active(savedFlow.id).version,
        definition: {
          name: 'Guarded Flow',
          goal: 'Inspect repo',
          output: 'Inspection summary',
          completion: 'Summary returned',
          steps: [{ id: 's1', kind: 'instruction', title: 'Check', instruction: 'Check' }],
          workspacePath: botWs,
          allowWorkspaceWrite: false,
          preRunGuard: { mode: 'git_dirty', applyOnManual: true },
        },
      });
    }

    // 3. schedule_create targeting another BOT or a privileged Flow disables allowDirectApplyWithUndo under workspace_auto.
    const privilegedFlow = flows.save({
      definition: {
        name: 'Writer Flow',
        goal: 'Write files',
        output: 'Written files report',
        completion: 'Files written',
        steps: [{ id: 's1', kind: 'instruction', title: 'Write', instruction: 'Write' }],
        workspacePath: otherWs,
        allowWorkspaceWrite: true,
      },
    });
    for (const schedInput of [
      {
        name: 'Cross Bot Job',
        mode: 'bot',
        targetBotId: 'bot-2',
        instruction: 'Run daily check',
        frequency: 'daily',
        time: '09:00',
      },
      {
        name: 'Privileged Flow Job',
        mode: 'flow',
        flowId: privilegedFlow.id,
        frequency: 'daily',
        time: '10:00',
      },
    ]) {
      let approvalCount = 0;
      await executeScheduleTool(
        store,
        flows,
        execution,
        SCHEDULE_CREATE_SPEC.name,
        schedInput,
        () => {},
        async () => {
          approvalCount += 1;
        },
        undefined,
        undefined,
        true, // directApply = true (workspace_auto)
        false, // trustedAutoApprove = false
      );
      assert.equal(approvalCount, 1, `schedule_create (${schedInput.name}) must not direct-apply`);
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(wsRoot, { recursive: true, force: true });
  }
});

test('Approval safety-floor non-downgrade, 5 high-risk callers, external-write alignment, DAG reconcile, pre-approval external skill gate, and trusted Flow ephemeral workspace', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-r4-m03-'));
  const store = openWorkspace(dir);
  try {
    // 1. HIGH_RISK_SENSITIVE_REASONS includes all newly added reasons.
    for (const reason of [
      'SHELL_VAULT_ENV_REVIEW',
      'VAULT_HTTP_INJECTION_REVIEW',
      'HTTP_MUTATING_REQUEST_REVIEW',
      'EXTERNAL_SKILL_INSTALL_REVIEW',
      'SKILL_EXTERNAL_LOCAL_INSTALL',
      'FLOW_PERMISSION_WIDEN_CONFIRMATION',
    ]) {
      assert.ok(HIGH_RISK_SENSITIVE_REASONS.has(reason), `Missing HIGH_RISK_SENSITIVE_REASONS entry: ${reason}`);
    }

    // 2. approval-service.ts NEVER downgrades riskLevel below 'high' for safetyFloor, destructive, groupChannel, or highRiskReason.
    const askedDetails: Data[] = [];
    const approvalService = createApprovalService({
      store,
      mcp: { find: () => undefined },
      resolveRunPolicy: () => undefined,
      enforceLive: () => {},
    });
    const baseRun: Run = {
      id: 'run-appr',
      status: 'running',
      lastSeq: 0,
      createdAt: 1000,
      text: '',
      request: {
        requestId: 'req-appr',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
        origin: { kind: 'desktop', principalId: OWNER_PRINCIPAL_ID },
      },
    };
    store.put('bots', { id: 'bot-1', version: 1, name: 'Bot', role: 'Helper', archived: false });
    const exec = makeExecution(
      baseRun,
      { messages: [], sessionMode: 'new_ephemeral' },
      {
        ask: async (_kind, details) => {
          askedDetails.push(details);
          return { decision: 'allow' };
        },
      },
    );
    await approvalService.approve(exec, 'custom_tool', {}, undefined, {
      riskLevel: 'low',
      destructive: true,
    });
    await approvalService.approve(exec, 'custom_tool', {}, undefined, {
      riskLevel: 'low',
      sensitiveReason: 'VAULT_HTTP_INJECTION_REVIEW',
    });
    await approvalService.approveNativeTool(exec, {
      toolName: 'Bash',
      riskLevel: 'low',
      reason: 'SHELL_VAULT_ENV_REVIEW',
    });
    assert.equal(askedDetails[0]!.riskLevel, 'high', 'destructive must never be downgraded to low');
    assert.equal(askedDetails[1]!.riskLevel, 'high', 'HIGH_RISK_SENSITIVE_REASONS must never be downgraded to low');
    assert.equal(askedDetails[2]!.riskLevel, 'high', 'approveNativeTool high-risk reason must never be downgraded');

    // 3. External write flags remain high-risk for ask/workspace_auto cards, and trusted upgrade
    //    settles eligible externalFile cards while keeping hard safety-floor & untrusted workspace
    //    skill cards pending.
    assert.equal(isHighRiskAttentionDetails({ riskLevel: 'medium', externalFile: true }), true);
    assert.equal(isHighRiskAttentionDetails({ riskLevel: 'medium', external: true }), true);
    assert.equal(isHighRiskAttentionDetails({ riskLevel: 'medium', outsideWorkspace: true }), true);

    const waitingRun: Run = { ...baseRun, id: 'run-wait-ext', status: 'waiting_approval' };
    store.put('runs', waitingRun);
    const attention = createAttention(
      store,
      (rid) => store.get<Run>('runs', rid),
      () => Date.now(),
    );
    const pendingExtPromise = attention.ask(
      waitingRun,
      'approval',
      { type: 'object_action', toolName: 'write_file', riskLevel: 'high', externalFile: true },
      new AbortController().signal,
    );
    const pendingSkillPromise = attention.ask(
      waitingRun,
      'approval',
      {
        type: 'tool_approval',
        toolName: 'read_skill',
        riskLevel: 'medium',
        reason: 'UNTRUSTED_WORKSPACE_SKILL_READ',
        nonBypassableOnTrustedUpgrade: true,
      },
      new AbortController().signal,
    );
    const settledCount = attention.settleBotApprovalsOnTrustedUpgrade('bot-1');
    assert.equal(
      settledCount,
      1,
      'Pending externalFile approval settles on trusted upgrade while untrusted workspace skill stays pending',
    );
    const extResult = (await pendingExtPromise) as { decision: string };
    assert.equal(extResult.decision, 'allow');
    attention.invalidateRun(waitingRun.id);
    await pendingSkillPromise.catch(() => {});

    // 4. executeDeleteFlow, install_skill, and catastrophic ssh_exec require high-risk approval under workspace_auto
    //    and auto-allow without prompting under owner trusted mode.
    const flows = createFlows(
      store,
      {
        start: () => {
          throw new Error('unused');
        },
      } as never,
      undefined,
      undefined,
      undefined,
      dir,
    );
    const flowToDelete = flows.save({
      definition: {
        name: 'Delete Me',
        goal: 'Temp',
        output: 'Report',
        completion: 'Done',
        steps: [{ id: 's1', kind: 'instruction', title: 'Step', instruction: 'Do' }],
      },
    });
    let deleteOpts: Data | undefined;
    await assert.rejects(
      () =>
        executeDeleteFlow({
          store,
          execution: exec,
          ctx: {
            run: baseRun,
            permissionPolicy: 'workspace_auto',
            workspace: { workspacePath: dir, policy: 'workspace_auto', allowWorkspaceWrite: true },
            allowHostMcpAndCua: true,
            trustedAutoApprove: false,
            directApplyAllowed: false,
            nonOwnerRun: false,
            isGroupChannel: false,
            isNativeGroupChat: false,
            isReadOnlyHeartbeat: false,
          },
          input: { flowId: flowToDelete.id },
          intent: () => {},
          flows: () => flows,
          approve: async (_e, _n, _p, _t, opts) => {
            deleteOpts = opts as Data;
            throw new HostError('TOOL_APPROVAL_DENIED');
          },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );
    assert.equal(deleteOpts?.destructive, true);
    assert.equal(deleteOpts?.riskLevel, 'high');

    let trustedDeletePrompted = false;
    await executeDeleteFlow({
      store,
      execution: exec,
      ctx: {
        run: baseRun,
        permissionPolicy: 'trusted',
        workspace: { workspacePath: dir, policy: 'trusted', allowWorkspaceWrite: true },
        allowHostMcpAndCua: true,
        trustedAutoApprove: true,
        directApplyAllowed: true,
        nonOwnerRun: false,
        isGroupChannel: false,
        isNativeGroupChat: false,
        isReadOnlyHeartbeat: false,
      },
      input: { flowId: flowToDelete.id },
      intent: () => {},
      flows: () => flows,
      approve: async () => {
        trustedDeletePrompted = true;
      },
    });
    assert.equal(trustedDeletePrompted, false);

    const skills = createSkills(store, flows, { dataRoot: dir });
    let remoteSkillOpts: Data | undefined;
    const mockFetch: typeof fetch = async (url) => {
      const u = String(url);
      if (u.includes('SKILL.md')) {
        return new Response('---\nname: Demo\ndescription: Demo\n---\n# Demo\n', { status: 200 });
      }
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    };
    await assert.rejects(
      () =>
        executeSkillRemoteTool({
          store,
          dataRoot: dir,
          execution: exec,
          name: INSTALL_SKILL_SPEC.name,
          input: { sourceKind: 'github', source: 'acme/demo-skill' },
          intent: () => {},
          nonOwnerRun: false,
          directApplyAllowed: false,
          trustedAutoApprove: false,
          skills,
          fetchImpl: mockFetch,
          approve: async (_n, _p, opts) => {
            remoteSkillOpts = opts as Data;
            throw new HostError('TOOL_APPROVAL_DENIED');
          },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );
    assert.equal(remoteSkillOpts?.destructive, true);
    assert.equal(remoteSkillOpts?.riskLevel, 'high');

    store.put('ssh_hosts', {
      id: 'ssh-1',
      alias: 'prod',
      host: '10.0.0.5',
      port: 22,
      username: 'ops',
      createdAt: 1,
      updatedAt: 1,
    });
    let sshOpts: Data | undefined;
    await assert.rejects(
      () =>
        executeEngineeringTool({
          store,
          execution: exec,
          activeGrants: [],
          name: SSH_EXEC_SPEC.name,
          input: { alias: 'prod', command: 'rm -rf /' },
          intent: () => {},
          nonOwnerRun: false,
          trustedAutoApprove: false,
          capabilities: { ssh: true, android: false },
          approve: async (_n, _p, opts) => {
            sshOpts = opts as Data;
            throw new HostError('TOOL_APPROVAL_DENIED');
          },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );
    assert.equal(sshOpts?.destructive, true);
    assert.equal(sshOpts?.riskLevel, 'high');

    // 5. reconcileDirectFlowToolSuccess skips DAG flows (executionMode === 'dag').
    const dagFlowRun: Run = {
      ...baseRun,
      request: { ...baseRun.request, executor: { kind: 'flow', id: 'flow-dag' } },
    };
    const dagPrepared: PreparedRun = {
      messages: [],
      sessionMode: 'new_ephemeral',
      metadata: {
        executionMode: 'dag',
        steps: [{ id: 'step-1', kind: 'tool', toolName: 'web_fetch', required: true }],
        stepResults: {},
      },
    };
    reconcileDirectFlowToolSuccess(makeExecution(dagFlowRun, dagPrepared), 'web_fetch', new Set(['web_fetch']));
    assert.deepEqual(dagPrepared.metadata?.stepResults, {}, 'DAG flow must not auto-reconcile direct tool calls');

    // 6. create_skill prompts SKILL_EXTERNAL_LOCAL_INSTALL BEFORE probing nonexistent external sourcePath.
    let preProbeReason: string | undefined;
    await assert.rejects(
      () =>
        executeSkillLifecycleTool({
          store,
          execution: exec,
          name: CREATE_SKILL_SPEC.name,
          input: { sourcePath: join(tmpdir(), 'tidehand-nonexistent-external-skill-folder') },
          intent: () => {},
          nonOwnerRun: false,
          directApplyAllowed: true,
          trustedAutoApprove: false,
          dataRoot: dir,
          skills,
          approve: async (_n, _p, opts) => {
            preProbeReason = opts?.sensitiveReason;
            throw new HostError('TOOL_APPROVAL_DENIED');
          },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );
    assert.equal(preProbeReason, 'SKILL_EXTERNAL_LOCAL_INSTALL', 'Must prompt before probing unbound external path');

    // 7. resolveExecutorWorkspace preserves trusted policy for trusted Flows using ephemeral runOutputDir.
    store.put('flows', {
      id: 'flow-trusted-ephemeral',
      version: 1,
      name: 'Trusted Ephemeral',
      permissionPolicy: 'trusted',
      allowWorkspaceWrite: false,
    });
    const ephemeralFlowRun: Run = {
      ...baseRun,
      request: { ...baseRun.request, executor: { kind: 'flow', id: 'flow-trusted-ephemeral' } },
    };
    const wsInfo = resolveExecutorWorkspace(store, ephemeralFlowRun, undefined, dir, join(dir, 'out'));
    assert.equal(wsInfo.policy, 'trusted', 'Trusted Flow with ephemeral runOutputDir must retain trusted policy');
    assert.equal(wsInfo.isEphemeralOutput, true);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('chat_shared ownership, cross-principal retry, group round redaction, inbox-adapters hardening, and steer queue-order isolation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-r4-m04-'));
  const store = openWorkspace(dir);
  try {
    const aclStore = createRemoteAclStore(store);
    const enforcer = createRemoteAclEnforcer({ store, aclStore });

    store.put('bots', { id: 'bot-1', name: 'Public Bot', role: 'Helper', archived: false });
    store.put('bots', { id: 'bot-secret', name: 'Private Bot', role: 'Secret', archived: false });
    store.put('flows', { id: 'flow-1', name: 'Shared Flow', archived: false });
    store.put('group_chats', {
      id: 'gc-1',
      name: 'Mixed Group',
      memberBotIds: ['bot-1', 'bot-secret'],
      leadBotId: 'bot-1',
      archived: false,
    });
    store.put('bot_sessions', {
      id: 'sess-shared',
      botId: 'bot-1',
      title: 'Owner Shared',
      ownerPrincipalId: OWNER_PRINCIPAL_ID,
      visibility: 'shared',
    });

    const member = aclStore.savePrincipal({
      displayName: 'Alice',
      preset: 'custom',
      bots: { defaultMode: 'none', grants: { 'bot-1': 'chat_shared' }, canCreateDedicatedBot: false },
      groups: { defaultMode: 'none', grants: { 'gc-1': 'chat_shared' } },
      flows: { defaultMode: 'none', grants: { 'flow-1': 'run' } },
      capabilities: {
        workspaceBrowseAndDiff: true,
        workspaceApplyUndo: true,
        canSelectBotModel: false,
      },
    });

    const ownerRun: Run = {
      id: 'run-owner-shared',
      status: 'failed',
      lastSeq: 1,
      createdAt: 1000,
      text: '',
      request: {
        requestId: 'r-o1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-shared' },
        origin: { kind: 'desktop', principalId: OWNER_PRINCIPAL_ID },
      },
    };
    const memberRun: Run = {
      id: 'run-member-shared',
      status: 'failed',
      lastSeq: 1,
      createdAt: 1001,
      text: '',
      request: {
        requestId: 'r-m1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-shared' },
        origin: { kind: 'remote_mobile', principalId: member.id },
      },
    };
    const ownerGroupRun: Run = {
      id: 'run-owner-group',
      status: 'failed',
      lastSeq: 1,
      createdAt: 1002,
      text: '',
      request: {
        requestId: 'r-og1',
        trigger: 'group_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { groupChatId: 'gc-1', groupSessionId: 'gs-shared' },
        origin: { kind: 'desktop', principalId: OWNER_PRINCIPAL_ID },
      },
    };
    const secretGroupRun: Run = {
      id: 'run-secret-group',
      status: 'running',
      lastSeq: 1,
      createdAt: 1003,
      text: '',
      request: {
        requestId: 'r-sg1',
        trigger: 'group_message',
        executor: { kind: 'bot', id: 'bot-secret' },
        target: { groupChatId: 'gc-1', groupSessionId: 'gs-shared' },
        origin: { kind: 'desktop', principalId: OWNER_PRINCIPAL_ID },
      },
    };
    store.put('group_sessions', {
      id: 'gs-shared',
      groupChatId: 'gc-1',
      title: 'Shared Thread',
      ownerPrincipalId: OWNER_PRINCIPAL_ID,
      visibility: 'shared',
    });
    store.put('runs', ownerRun);
    store.put('runs', memberRun);
    store.put('runs', ownerGroupRun);
    store.put('runs', secretGroupRun);
    store.put('messages', {
      id: 'msg-member-1',
      botId: 'bot-1',
      sessionId: 'sess-shared',
      seq: 1,
      role: 'user',
      text: 'Alice message',
      runId: memberRun.id,
      createdAt: 1001,
    });
    store.put('messages', {
      id: 'msg-owner-2',
      botId: 'bot-1',
      sessionId: 'sess-shared',
      seq: 2,
      role: 'user',
      text: 'Owner follow-up',
      runId: ownerRun.id,
      createdAt: 1002,
    });

    // 1. chat_shared session-level mutations blocked for non-session-owner.
    for (const action of [
      'conversations.archive',
      'conversations.restore',
      'conversations.compact',
      'conversations.setPlanMode',
      'conversations.rewindCommit',
    ]) {
      const dec = enforcer.authorizeRpc(member, action, { botId: 'bot-1', sessionId: 'sess-shared' });
      assert.equal(dec.allowed, false, `${action} must reject non-session-owner in chat_shared`);
      assert.equal(dec.details?.reason, 'SESSION_OWNER_REQUIRED');
    }

    // 2. deleteMessage blocks owner's message; editAndResend blocks when subsequent message belongs to Owner.
    const delOwnerMsg = enforcer.authorizeRpc(member, 'conversations.deleteMessage', {
      botId: 'bot-1',
      sessionId: 'sess-shared',
      messageId: 'msg-owner-2',
    });
    assert.equal(delOwnerMsg.allowed, false);
    assert.equal(delOwnerMsg.details?.reason, 'CROSS_PRINCIPAL_MESSAGE');

    const editBeforeOwner = enforcer.authorizeRpc(member, 'conversations.editAndResend', {
      botId: 'bot-1',
      sessionId: 'sess-shared',
      messageId: 'msg-member-1',
      text: 'truncate owner reply',
    });
    assert.equal(editBeforeOwner.allowed, false);
    assert.equal(editBeforeOwner.details?.reason, 'CROSS_PRINCIPAL_MESSAGE');

    // 3. Cross-principal retry & switchOfferRespond blocked.
    const retryDec = enforcer.authorizeRpc(member, 'conversations.retry', { botId: 'bot-1', runId: ownerRun.id });
    assert.equal(retryDec.allowed, false);
    if (!retryDec.allowed) assert.equal(retryDec.details?.reason, 'CROSS_PRINCIPAL_RUN');
    const groupRetryDec = enforcer.authorizeRpc(member, 'groupChats.retry', { runId: ownerGroupRun.id });
    assert.equal(groupRetryDec.allowed, false);
    if (!groupRetryDec.allowed) assert.equal(groupRetryDec.details?.reason, 'CROSS_PRINCIPAL_RUN');
    const switchDec = enforcer.authorizeRpc(member, 'remote.switchOfferRespond', { runId: ownerRun.id, accept: false });
    assert.equal(switchDec.allowed, false);
    if (!switchDec.allowed) assert.equal(switchDec.details?.reason, 'CROSS_PRINCIPAL_RUN');

    // 4. turnChanges.applyAction aligns flow: prefix & controlActions.list strips snapshots.
    store.put('turn_change_sets', {
      id: 'cs-flow-1',
      botId: 'flow:flow-1',
      sessionId: 'flow-run-1',
    });
    assert.equal(
      enforcer.authorizeRpc(member, 'turnChanges.applyAction', { flowId: 'flow-1', changeSetId: 'cs-flow-1' }).allowed,
      true,
    );
    assert.equal(
      enforcer.authorizeRpc(member, 'turnChanges.applyAction', { flowId: 'flow-other', changeSetId: 'cs-flow-1' })
        .allowed,
      false,
    );
    const filteredControlActions = enforcer.filterRpcResult(
      member,
      'controlActions.list',
      { botId: 'bot-1', sessionId: 'sess-shared' },
      [
        {
          id: 'ca-1',
          botId: 'bot-1',
          sessionId: 'sess-shared',
          runId: ownerRun.id,
          beforeSnapshot: { secret: true },
          afterSnapshot: { secret: true },
        },
      ],
    ) as Array<Record<string, unknown>>;
    assert.equal(filteredControlActions.length, 1);
    assert.equal('beforeSnapshot' in filteredControlActions[0]!, false);
    assert.equal('afterSnapshot' in filteredControlActions[0]!, false);

    // 5. groupChats.rounds.get & cancelRound redact unreadable member bots/runs; followUps.list fails closed on empty sessionId.
    const filteredRound = enforcer.filterRpcResult(
      member,
      'groupChats.rounds.get',
      { roundId: 'round-1' },
      {
        id: 'round-1',
        groupChatId: 'gc-1',
        groupSessionId: 'gs-shared',
        targetBotIds: ['bot-1', 'bot-secret'],
        activeRunIds: [ownerGroupRun.id, secretGroupRun.id],
        completedRunIds: [],
        runBotIds: { [ownerGroupRun.id]: 'bot-1', [secretGroupRun.id]: 'bot-secret' },
        visitedBotIds: ['bot-secret', 'bot-1'],
        pendingBotIds: ['bot-secret'],
        handoffNote: 'Secret handoff context',
      },
    ) as {
      targetBotIds: string[];
      activeRunIds: string[];
      runBotIds: Record<string, string>;
      visitedBotIds: string[];
      pendingBotIds: string[];
      handoffNote?: string;
    };
    assert.deepEqual(filteredRound.targetBotIds, ['bot-1']);
    assert.deepEqual(filteredRound.activeRunIds, [ownerGroupRun.id]);
    assert.deepEqual(filteredRound.runBotIds, { [ownerGroupRun.id]: 'bot-1' });
    assert.deepEqual(filteredRound.visitedBotIds, ['bot-1']);
    assert.deepEqual(filteredRound.pendingBotIds, []);
    assert.equal('handoffNote' in filteredRound, false);

    const filteredFollowUps = enforcer.filterRpcResult(member, 'followUps.list', { botId: 'bot-1' }, [
      { id: 'fu-empty', botId: 'bot-1', sessionId: '' },
    ]) as unknown[];
    assert.deepEqual(filteredFollowUps, []);

    // 6. inbox-adapters: switch_offer checks canSelectBotModel, requesterOnly blocks Owner, empty followUp.sessionId fails closed.
    const adapters = createHostInboxAdapters({
      store,
      domains: { handlers: {} } as never,
      remoteAcl: aclStore,
      getRemoteService: () => undefined,
      invokeAction: async () => ({ ok: true, value: {} }),
      warn: () => {},
    });
    const switchItem: UnifiedInboxItem = {
      id: 'switch_offer:1',
      kind: 'switch_offer',
      group: 'decide',
      ref: memberRun.id,
      createdAt: 1,
      updatedAt: 1,
      fingerprint: 'sw',
      availability: 'all',
      blocking: true,
      batchActions: [],
      entity: { kind: 'bot', id: 'bot-1', name: 'Public Bot', sessionId: 'sess-shared', runId: memberRun.id },
      title: 'Switch',
      summary: 'Offer',
      payload: { runId: memberRun.id },
    };
    assert.equal(adapters.authorize!.canReadItem(member.id, switchItem), false);

    const requesterOnlyItem: UnifiedInboxItem = {
      id: 'attention_input:loc-1',
      kind: 'attention_input',
      group: 'decide',
      ref: 'att-loc',
      createdAt: 1,
      updatedAt: 1,
      fingerprint: 'loc',
      availability: 'all',
      blocking: true,
      batchActions: [],
      entity: { kind: 'bot', id: 'bot-1', name: 'Public Bot', sessionId: 'sess-shared', runId: memberRun.id },
      title: 'Location',
      summary: 'Requester only',
      payload: { attention: { runId: memberRun.id, details: { requesterOnly: true } } },
    };
    assert.equal(adapters.authorize!.canReadItem(OWNER_PRINCIPAL_ID, requesterOnlyItem), false);
    assert.equal(adapters.authorize!.canReadItem(member.id, requesterOnlyItem), true);

    const emptySessionFollowUp: UnifiedInboxItem = {
      id: 'follow_up:empty',
      kind: 'follow_up',
      group: 'suggest',
      ref: 'fu-empty',
      createdAt: 1,
      updatedAt: 1,
      fingerprint: 'fu',
      availability: 'all',
      blocking: false,
      batchActions: ['close_follow_up'],
      entity: { kind: 'bot', id: 'bot-1', name: 'Public Bot' },
      title: 'Follow-up',
      summary: 'No session',
      payload: {},
    };
    assert.equal(adapters.authorize!.canReadItem(member.id, emptySessionFollowUp), false);
    assert.equal(adapters.authorize!.canActOnItem(member.id, 'close_follow_up', emptySessionFollowUp), false);

    // 7. run-steer-handlers: non-owner fallback queue ordering never jumps ahead of Owner's queued run,
    //    and promoteQueuedToSteer rejects queued runs carrying contextRefs with STEER_UNSUPPORTED.
    const active = new Map<string, { key: string }>([['run-active-owner', { key: 'bot:bot-1:sess-shared' }]]);
    store.put('runs', {
      id: 'run-active-owner',
      status: 'running',
      lastSeq: 1,
      createdAt: 2000,
      text: '',
      request: {
        requestId: 'r-act',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-shared' },
        origin: { kind: 'desktop', principalId: OWNER_PRINCIPAL_ID },
      },
    } satisfies Run);
    store.put('runs', {
      id: 'run-queued-owner',
      status: 'queued',
      lastSeq: 0,
      createdAt: 2001,
      queueOrder: 500,
      text: '',
      request: {
        requestId: 'r-qo',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-shared' },
        input: { text: 'Owner queued' },
        origin: { kind: 'desktop', principalId: OWNER_PRINCIPAL_ID },
      },
    } satisfies Run);
    const memberQueuedWithRefs: Run = {
      id: 'run-queued-member-refs',
      status: 'queued',
      lastSeq: 0,
      createdAt: 2002,
      queueOrder: 600,
      text: '',
      request: {
        requestId: 'r-qmr',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-shared' },
        input: { text: 'Use @doc', contextRefs: [{ kind: 'file', id: 'README.md', label: 'README.md' }] },
        origin: { kind: 'remote_mobile', principalId: member.id },
      },
    };
    store.put('runs', memberQueuedWithRefs);

    const steerHandlers = createRunSteerAndQueueHandlers({
      store,
      now: () => 3000,
      active,
      promotingRuns: new Map(),
      get: (rid) => store.get<Run>('runs', rid),
      runId: (inp) => String(inp.runId ?? ''),
      targetKey: (req) => `bot:${req.executor.id}:${req.target.sessionId ?? ''}`,
      terminal: (st) => st === 'succeeded' || st === 'failed' || st === 'cancelled',
      isEditLocked: () => false,
      queueOrderOf: (r) => r.queueOrder ?? r.createdAt,
      update: (rid) => store.get<Run>('runs', rid)!,
      publish: () => {},
      getDomains: () =>
        ({
          handlers: {
            'conversations.send': async (inp: Data) => {
              const created: Run = {
                id: 'run-steer-fallback-member',
                status: 'queued',
                lastSeq: 0,
                createdAt: 3000,
                queueOrder: 3000,
                text: '',
                request: {
                  requestId: String(inp.requestId),
                  trigger: 'bot_message',
                  executor: { kind: 'bot', id: String(inp.botId) },
                  target: { sessionId: String(inp.sessionId) },
                  input: { text: String(inp.text) },
                  origin: inp.origin as Data,
                },
              };
              store.put('runs', created);
              return { sessionId: String(inp.sessionId), messageId: 'm-new', runId: created.id };
            },
          },
        }) as never,
      getModels: () => ({ steer: async () => 'steered' }) as never,
    });

    await steerHandlers['runs.steerActive']!({
      botId: 'bot-1',
      sessionId: 'sess-shared',
      text: 'Member steer fallback',
      origin: { kind: 'remote_mobile', principalId: member.id },
    });
    const fallbackCreated = store.get<Run>('runs', 'run-steer-fallback-member')!;
    assert.ok(
      (fallbackCreated.queueOrder ?? 0) > 500,
      `Non-owner steer fallback must NOT jump ahead of Owner's queued run (500); got ${fallbackCreated.queueOrder}`,
    );

    // Switch active turn to member so promoteQueuedToSteer reaches the contextRefs guard.
    active.clear();
    active.set('run-active-member', { key: 'bot:bot-1:sess-shared' });
    store.put('runs', {
      id: 'run-active-member',
      status: 'running',
      lastSeq: 1,
      createdAt: 2005,
      text: '',
      request: {
        requestId: 'r-am',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-shared' },
        origin: { kind: 'remote_mobile', principalId: member.id },
      },
    } satisfies Run);
    const promoteRes = (await steerHandlers['runs.promoteQueuedToSteer']!({
      runId: memberQueuedWithRefs.id,
      origin: { kind: 'remote_mobile', principalId: member.id },
    })) as { delivery: string; reason?: string };
    assert.equal(promoteRes.delivery, 'queued');
    assert.equal(promoteRes.reason, 'STEER_UNSUPPORTED', 'Queued run with contextRefs must not silently drop them');
    const afterPromote = store.get<Run>('runs', memberQueuedWithRefs.id)!;
    assert.ok(
      (afterPromote.queueOrder ?? 0) > 500,
      `Non-owner promoteQueuedToSteer fallback must NOT jump ahead of Owner's queued run (500); got ${afterPromote.queueOrder}`,
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Review hardening: Flow inputFields/inputPresets/schedule external directory smuggling, inbox retry_run & requesterOnly fail-closed, slot-preserving queue rotation, message principal fail-closed, lexical broad-root guard, inbox.snapshot resolved filter, and native group chat settings exclusion', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-r4-review-'));
  const wsRoot = mkdtempSync(join(tmpdir(), 'tidehand-r4-review-ws-'));
  const store = openWorkspace(dir);
  try {
    const botWs = join(wsRoot, 'bot-ws');
    const otherWs = join(wsRoot, 'other-ws');
    mkdirSync(botWs, { recursive: true });
    mkdirSync(otherWs, { recursive: true });

    // 1. N-04: External directory smuggling via Flow inputFields(type="directory").defaultValue, inputPresets, and schedule_create input.
    store.put('bots', {
      id: 'bot-1',
      version: 1,
      name: 'Bot 1',
      role: 'Helper',
      archived: false,
      workspacePath: botWs,
      permissionPolicy: 'workspace_auto',
    });
    const flows = createFlows(
      store,
      {
        start: () => {
          throw new Error('unused');
        },
      } as never,
      undefined,
      undefined,
      undefined,
      dir,
    );
    const ownerRun: Run = {
      id: 'run-owner-dir',
      status: 'running',
      lastSeq: 0,
      createdAt: 1000,
      text: '',
      request: {
        requestId: 'req-owner-dir',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-shared' },
        origin: { kind: 'desktop', principalId: OWNER_PRINCIPAL_ID },
      },
    };
    const execution = makeExecution(ownerRun, { messages: [], sessionMode: 'new_ephemeral' });

    for (const smuggledPatch of [
      {
        inputFields: [{ name: 'dir', label: 'Directory', type: 'directory', defaultValue: otherWs }],
      },
      {
        inputFields: [{ name: 'dir', label: 'Directory', type: 'directory' }],
        inputPresets: [{ id: 'p1', name: 'External', values: { dir: otherWs } }],
      },
    ]) {
      const approvals: Array<{
        riskLevel?: string;
        safetyFloorCategory?: string;
        nonBypassableOnTrustedUpgrade?: boolean;
      }> = [];
      await executeCrossObjectTool({
        store,
        calls: {
          target: () => undefined,
          lineage: () => {},
          invoke: async () => ({}),
          create: () => ({ flowId: 'flow-smuggled', version: 1 }),
        } as never,
        execution,
        ctx: {
          run: ownerRun,
          permissionPolicy: 'workspace_auto',
          workspace: { workspacePath: botWs, policy: 'workspace_auto', allowWorkspaceWrite: true },
          allowHostMcpAndCua: false,
          trustedAutoApprove: true,
          directApplyAllowed: true,
          nonOwnerRun: false,
          isGroupChannel: false,
          isNativeGroupChat: false,
          isReadOnlyHeartbeat: false,
        },
        key: 'k-smuggle',
        name: 'create_flow',
        input: {
          definition: {
            name: 'Smuggled Directory Flow',
            goal: 'Inspect external directory',
            steps: [{ id: 's1', kind: 'instruction', title: 'Inspect', instruction: 'Inspect {{dir}}' }],
            workspacePath: botWs,
            allowWorkspaceWrite: false,
            ...smuggledPatch,
          },
        },
        intent: () => {},
        approve: async (_exec, _name, _inp, _target, opts) => {
          approvals.push({
            riskLevel: opts?.riskLevel,
            safetyFloorCategory: opts?.safetyFloorCategory,
            nonBypassableOnTrustedUpgrade: opts?.nonBypassableOnTrustedUpgrade,
          });
        },
      });
      assert.equal(
        approvals.length,
        1,
        `create_flow with smuggled external directory ${JSON.stringify(smuggledPatch)} must require approval`,
      );
      assert.equal(approvals[0]!.riskLevel, 'high');
      assert.equal(approvals[0]!.safetyFloorCategory, 'privilege_escalation');
      assert.equal(approvals[0]!.nonBypassableOnTrustedUpgrade, true);
    }

    // update_flow adding an external directory default or preset widens permissions -> FLOW_PERMISSION_WIDEN_CONFIRMATION.
    const cleanFlow = flows.save({
      definition: {
        name: 'Clean Flow',
        goal: 'Inspect local directory',
        output: 'Report',
        completion: 'Done',
        steps: [{ id: 's1', kind: 'instruction', title: 'Inspect', instruction: 'Inspect {{dir}}' }],
        workspacePath: botWs,
        allowWorkspaceWrite: false,
        inputFields: [{ name: 'dir', label: 'Dir', type: 'directory' }],
      },
    });
    for (const widenPatch of [
      { inputFields: [{ name: 'dir', label: 'Dir', type: 'directory', defaultValue: otherWs }] },
      {
        inputFields: [{ name: 'dir', label: 'Dir', type: 'directory' }],
        inputPresets: [{ id: 'ext', name: 'Ext', values: { dir: otherWs } }],
      },
    ]) {
      const approvals: Array<{
        sensitiveReason?: string;
        safetyFloorCategory?: string;
        nonBypassableOnTrustedUpgrade?: boolean;
      }> = [];
      await executeFlowLifecycleTool({
        store,
        execution,
        name: UPDATE_FLOW_SPEC.name,
        input: { flowId: cleanFlow.id, definition: widenPatch },
        intent: () => {},
        nonOwnerRun: false,
        trustedAutoApprove: true,
        flows: () => flows,
        approve: async (_n, _p, opts) => {
          approvals.push({
            sensitiveReason: opts?.sensitiveReason,
            safetyFloorCategory: opts?.safetyFloorCategory,
            nonBypassableOnTrustedUpgrade: opts?.nonBypassableOnTrustedUpgrade,
          });
        },
      });
      assert.equal(approvals.length, 1, `update_flow adding external directory binding must hit safety floor`);
      assert.equal(approvals[0]!.sensitiveReason, 'FLOW_PERMISSION_WIDEN_CONFIRMATION');
      assert.equal(approvals[0]!.safetyFloorCategory, 'privilege_escalation');
      assert.equal(approvals[0]!.nonBypassableOnTrustedUpgrade, true);
      // Restore cleanFlow for next iteration.
      flows.save({
        id: cleanFlow.id,
        expectedVersion: flows.active(cleanFlow.id).version,
        definition: {
          name: 'Clean Flow',
          goal: 'Inspect local directory',
          output: 'Report',
          completion: 'Done',
          steps: [{ id: 's1', kind: 'instruction', title: 'Inspect', instruction: 'Inspect {{dir}}' }],
          workspacePath: botWs,
          allowWorkspaceWrite: false,
          inputFields: [{ name: 'dir', label: 'Dir', type: 'directory' }],
          inputPresets: [],
        },
      });
    }

    // schedule_create with input: { dir: botWs } (in-workspace) direct-applies under workspace_auto,
    // while input: { dir: otherWs } (external directory) disables allowDirectApplyWithUndo and forces high risk.
    const inWsSchedApprovals: Array<{ riskLevel?: string }> = [];
    await executeScheduleTool(
      store,
      flows,
      execution,
      SCHEDULE_CREATE_SPEC.name,
      {
        name: 'In-Workspace Schedule Input',
        mode: 'flow',
        flowId: cleanFlow.id,
        input: { dir: botWs },
        frequency: 'daily',
        time: '08:00',
      },
      () => {},
      async (_n, _p, opts) => {
        inWsSchedApprovals.push({ riskLevel: opts?.riskLevel });
      },
      undefined,
      undefined,
      true,
      false,
    );
    assert.equal(inWsSchedApprovals.length, 0, 'in-workspace flow schedule may direct-apply under workspace_auto');

    const schedApprovals: Array<{ riskLevel?: string }> = [];
    await executeScheduleTool(
      store,
      flows,
      execution,
      SCHEDULE_CREATE_SPEC.name,
      {
        name: 'Smuggled Schedule Input',
        mode: 'flow',
        flowId: cleanFlow.id,
        input: { dir: otherWs },
        frequency: 'daily',
        time: '09:00',
      },
      () => {},
      async (_n, _p, opts) => {
        schedApprovals.push({ riskLevel: opts?.riskLevel });
      },
      undefined,
      undefined,
      true,
      false,
    );
    assert.equal(schedApprovals.length, 1, 'schedule_create with external directory input must require approval');
    assert.equal(schedApprovals[0]!.riskLevel, 'high');

    // 2. N-19/M-04: inbox-adapters.ts retry_run ownership, Owner requesterOnly action block, and missing attRun fail-closed.
    const aclStore = createRemoteAclStore(store);
    const member = aclStore.savePrincipal({
      displayName: 'Review Member',
      preset: 'custom',
      bots: { defaultMode: 'none', grants: { 'bot-1': 'chat_shared' }, canCreateDedicatedBot: false },
      capabilities: {
        canSelectBotModel: false,
      },
    });
    const enforcer = createRemoteAclEnforcer({ store, aclStore });

    store.put('bot_sessions', {
      id: 'sess-shared',
      botId: 'bot-1',
      title: 'Shared',
      createdAt: 1000,
      updatedAt: 1000,
      ownerPrincipalId: member.id,
      visibility: 'shared',
    });
    const failedOwnerRun: Run = {
      id: 'run-failed-owner',
      status: 'failed',
      lastSeq: 1,
      createdAt: 1010,
      text: '',
      request: {
        requestId: 'req-fo',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-shared' },
        origin: { kind: 'desktop', principalId: OWNER_PRINCIPAL_ID },
      },
    };
    const failedMemberRun: Run = {
      id: 'run-failed-member',
      status: 'failed',
      lastSeq: 1,
      createdAt: 1011,
      text: '',
      request: {
        requestId: 'req-fm',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-shared' },
        origin: { kind: 'remote_mobile', principalId: member.id },
      },
    };
    store.put('runs', failedOwnerRun);
    store.put('runs', failedMemberRun);

    const adapters = createHostInboxAdapters({
      store,
      domains: { handlers: {} } as never,
      remoteAcl: aclStore,
      getRemoteService: () => undefined,
      invokeAction: async () => ({ ok: true, value: {} }),
      warn: () => {},
    });

    const ownerFailedItem: UnifiedInboxItem = {
      id: 'failed_bot_turn:owner',
      kind: 'failed_bot_turn',
      group: 'fix',
      ref: failedOwnerRun.id,
      createdAt: 1,
      updatedAt: 1,
      fingerprint: 'fo',
      availability: 'all',
      blocking: false,
      batchActions: ['retry_run'],
      entity: { kind: 'bot', id: 'bot-1', name: 'Bot 1', sessionId: 'sess-shared', runId: failedOwnerRun.id },
      title: 'Owner failed turn',
      summary: 'Error',
      payload: { runId: failedOwnerRun.id },
    };
    const memberFailedItem: UnifiedInboxItem = {
      ...ownerFailedItem,
      id: 'failed_bot_turn:member',
      ref: failedMemberRun.id,
      entity: { kind: 'bot', id: 'bot-1', name: 'Bot 1', sessionId: 'sess-shared', runId: failedMemberRun.id },
      payload: { runId: failedMemberRun.id },
    };
    assert.equal(
      adapters.authorize!.canActOnItem(member.id, 'retry_run', ownerFailedItem),
      false,
      'Non-owner must NOT retry Owner failed turn via inbox batchAction',
    );
    assert.equal(
      adapters.authorize!.canActOnItem(member.id, 'retry_run', memberFailedItem),
      true,
      'Non-owner may retry their own failed turn in chat_shared',
    );

    const memberRequesterOnlyItem: UnifiedInboxItem = {
      id: 'attention_input:member-loc',
      kind: 'attention_input',
      group: 'decide',
      ref: 'att-member-loc',
      createdAt: 1,
      updatedAt: 1,
      fingerprint: 'mloc',
      availability: 'all',
      blocking: true,
      batchActions: [],
      entity: { kind: 'bot', id: 'bot-1', name: 'Bot 1', sessionId: 'sess-shared', runId: failedMemberRun.id },
      title: 'Location',
      summary: 'Requester only',
      payload: { attention: { runId: failedMemberRun.id, details: { requesterOnly: true } } },
    };
    assert.equal(
      adapters.authorize!.canActOnItem(OWNER_PRINCIPAL_ID, 'dismiss', memberRequesterOnlyItem),
      false,
      'Owner must NOT act on a non-owner requesterOnly inbox item',
    );
    assert.equal(adapters.authorize!.canActOnItem(member.id, 'dismiss', memberRequesterOnlyItem), true);

    const missingRunRequesterOnlyItem: UnifiedInboxItem = {
      ...memberRequesterOnlyItem,
      id: 'attention_input:missing-run',
      entity: { kind: 'bot', id: 'bot-1', name: 'Bot 1', sessionId: 'sess-shared', runId: 'run-does-not-exist' },
      payload: { attention: { runId: 'run-does-not-exist', details: { requesterOnly: true } } },
    };
    assert.equal(
      adapters.authorize!.canReadItem(OWNER_PRINCIPAL_ID, missingRunRequesterOnlyItem),
      false,
      'Missing attRun on requesterOnly item must fail closed even for Owner',
    );
    assert.equal(adapters.authorize!.canReadItem(member.id, missingRunRequesterOnlyItem), false);

    const missingRunIdAttentionItem: UnifiedInboxItem = {
      ...memberRequesterOnlyItem,
      id: 'attention_approval:missing-run-id',
      kind: 'attention_approval',
      entity: { kind: 'bot', id: 'bot-1', name: 'Bot 1', sessionId: 'sess-shared' },
      payload: { attention: { details: {} } },
    };
    assert.equal(
      adapters.authorize!.canReadItem(member.id, missingRunIdAttentionItem),
      false,
      'Non-owner reading attention item with missing runId must fail closed',
    );

    // 3. N-19: run-steer-handlers.ts ping-pong attack (O1(1000), M1(1001), M2(1002)) never jumps ahead of O1.
    const active = new Map<string, { key: string }>([['run-act-owner', { key: 'bot:bot-1:sess-shared' }]]);
    store.put('runs', {
      id: 'run-act-owner',
      status: 'running',
      lastSeq: 1,
      createdAt: 900,
      text: '',
      request: {
        requestId: 'r-ao',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-shared' },
        origin: { kind: 'desktop', principalId: OWNER_PRINCIPAL_ID },
      },
    } satisfies Run);
    store.put('runs', {
      id: 'run-O1',
      status: 'queued',
      lastSeq: 0,
      createdAt: 1000,
      queueOrder: 1000,
      text: '',
      request: {
        requestId: 'r-o1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-shared' },
        input: { text: 'Owner queued O1' },
        origin: { kind: 'desktop', principalId: OWNER_PRINCIPAL_ID },
      },
    } satisfies Run);
    store.put('runs', {
      id: 'run-M1',
      status: 'queued',
      lastSeq: 0,
      createdAt: 1001,
      queueOrder: 1001,
      text: '',
      request: {
        requestId: 'r-m1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-shared' },
        input: { text: 'Member queued M1' },
        origin: { kind: 'remote_mobile', principalId: member.id },
      },
    } satisfies Run);
    store.put('runs', {
      id: 'run-M2',
      status: 'queued',
      lastSeq: 0,
      createdAt: 1002,
      queueOrder: 1002,
      editLockedAt: 999,
      text: '',
      request: {
        requestId: 'r-m2',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-shared' },
        input: { text: 'Member queued M2' },
        origin: { kind: 'remote_mobile', principalId: member.id },
      },
    } satisfies Run);

    const steerHandlers = createRunSteerAndQueueHandlers({
      store,
      now: () => 2000,
      active,
      promotingRuns: new Map(),
      get: (rid) => store.get<Run>('runs', rid),
      runId: (inp) => String(inp.runId ?? ''),
      targetKey: (req) => `bot:${req.executor.id}:${req.target.sessionId ?? ''}`,
      terminal: (st) => st === 'succeeded' || st === 'failed' || st === 'cancelled',
      isEditLocked: () => false,
      queueOrderOf: (r) => r.queueOrder ?? r.createdAt,
      update: (rid) => store.get<Run>('runs', rid)!,
      publish: () => {},
      getDomains: () => ({ handlers: {} }) as never,
      getModels: () => ({ steer: async () => 'unsupported' }) as never,
    });

    // Under CROSS_PRINCIPAL_ACTIVE_TURN, editLockedAt is released without modifying queueOrder.
    const crossPromote = (await steerHandlers['runs.promoteQueuedToSteer']!({
      runId: 'run-M2',
      origin: { kind: 'remote_mobile', principalId: member.id },
    })) as { delivery: string; reason?: string };
    assert.equal(crossPromote.reason, 'CROSS_PRINCIPAL_ACTIVE_TURN');
    assert.equal(store.get<Run>('runs', 'run-M2')!.queueOrder, 1002);
    assert.equal(store.get<Run>('runs', 'run-M2')!.editLockedAt, undefined);

    // Clear active turn and ping-pong promote M2 -> M1 -> M2 -> M1 -> M2 -> M1.
    active.clear();
    for (const rid of ['run-M2', 'run-M1', 'run-M2', 'run-M1', 'run-M2', 'run-M1']) {
      await steerHandlers['runs.promoteQueuedToSteer']!({
        runId: rid,
        origin: { kind: 'remote_mobile', principalId: member.id },
      });
      const o1 = store.get<Run>('runs', 'run-O1')!.queueOrder!;
      const m1 = store.get<Run>('runs', 'run-M1')!.queueOrder!;
      const m2 = store.get<Run>('runs', 'run-M2')!.queueOrder!;
      assert.equal(o1, 1000);
      assert.ok(m1 > o1 && m2 > o1, `Ping-pong must never jump ahead of O1(1000): got M1=${m1}, M2=${m2}`);
      assert.deepEqual(
        [m1, m2].sort((a, b) => a - b),
        [1001, 1002],
      );
    }

    // 4. P2: resolveMessagePrincipalId fails closed on role === 'system' and missing runId records.
    store.put('messages', {
      id: 'msg-system',
      botId: 'bot-1',
      sessionId: 'sess-shared',
      seq: 1,
      role: 'system',
      text: 'System notice',
      createdAt: 100,
    });
    store.put('messages', {
      id: 'msg-dangling-run',
      botId: 'bot-1',
      sessionId: 'sess-shared',
      seq: 2,
      role: 'user',
      runId: 'run-purged-unknown',
      text: 'Message with missing run',
      createdAt: 101,
    });
    for (const msgId of ['msg-system', 'msg-dangling-run']) {
      const delDec = enforcer.authorizeRpc(member, 'conversations.deleteMessage', {
        botId: 'bot-1',
        sessionId: 'sess-shared',
        messageId: msgId,
      });
      assert.equal(delDec.allowed, false, `deleteMessage must fail closed on ${msgId}`);
      if (!delDec.allowed) assert.equal(delDec.details?.reason, 'CROSS_PRINCIPAL_MESSAGE');

      const editDec = enforcer.authorizeRpc(member, 'conversations.editAndResend', {
        botId: 'bot-1',
        sessionId: 'sess-shared',
        messageId: msgId,
        text: 'tampered',
      });
      assert.equal(editDec.allowed, false, `editAndResend must fail closed on ${msgId}`);
      if (!editDec.allowed) assert.equal(editDec.details?.reason, 'CROSS_PRINCIPAL_MESSAGE');
    }

    // 5. P2: isLexicallySensitiveExternalPath blocks broad system roots & homedir without breaking normal temp dirs.
    for (const blocked of [
      '/',
      homedir(),
      '/etc',
      '/etc/hosts',
      '/System',
      '/usr',
      '/var',
      '/private/etc',
      '/private/var',
      '/bin',
      '/sbin',
      '/Library',
      '/Applications',
      '/Users',
    ]) {
      assert.equal(isLexicallySensitiveExternalPath(blocked), true, `Expected ${blocked} to be lexically blocked`);
    }
    assert.equal(isLexicallySensitiveExternalPath(botWs), false, 'Normal workspace path should not be blocked');

    const skills = createSkills(store, flows, { dataRoot: dir });
    let skillApproveCalled = false;
    await assert.rejects(
      () =>
        executeSkillLifecycleTool({
          store,
          dataRoot: dir,
          execution,
          name: CREATE_SKILL_SPEC.name,
          input: { sourcePath: '/etc' },
          intent: () => {},
          nonOwnerRun: false,
          directApplyAllowed: true,
          trustedAutoApprove: true,
          skills,
          approve: async () => {
            skillApproveCalled = true;
          },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );
    assert.equal(skillApproveCalled, false, 'Broad system root /etc must fail before F10 approval');

    // 6. P2: inbox.snapshot filters mcp_auth_required, empty-session follow_up, and unreadable switch_offer from resolved too.
    const snapshotFiltered = enforcer.filterRpcResult(
      member,
      'inbox.snapshot',
      {},
      {
        items: [],
        resolved: [
          {
            id: 'mcp_auth:1',
            kind: 'mcp_auth_required',
            entity: { kind: 'bot', id: 'bot-1', sessionId: 'sess-shared' },
            payload: {},
          },
          {
            id: 'follow_up:empty-res',
            kind: 'follow_up',
            entity: { kind: 'bot', id: 'bot-1' },
            payload: {},
          },
          {
            id: 'switch_offer:res',
            kind: 'switch_offer',
            entity: { kind: 'bot', id: 'bot-1', sessionId: 'sess-shared', runId: failedMemberRun.id },
            payload: { runId: failedMemberRun.id },
          },
          {
            id: 'failed_bot_turn:ok-res',
            kind: 'failed_bot_turn',
            entity: { kind: 'bot', id: 'bot-1', sessionId: 'sess-shared', runId: failedMemberRun.id },
            payload: { runId: failedMemberRun.id },
          },
        ],
      },
    ) as { items: unknown[]; resolved: Array<{ id: string }> };
    assert.deepEqual(
      snapshotFiltered.resolved.map((i) => i.id),
      ['failed_bot_turn:ok-res'],
    );

    // 7. Nit: native group chat origin omits SETTINGS_TOOL_SPECS even for Owner.
    const mcp = createMcp(store, { get: async () => undefined, set: async () => {}, remove: async () => {} });
    const nativeGroupPrepared: PreparedRun = {
      messages: [{ role: 'user', content: 'hi' }],
      sessionMode: 'new_ephemeral',
      metadata: {},
    };
    assembleRunTools(
      {
        store,
        mcp,
        preparedIndices: new WeakMap(),
        resolveRunPolicy: () => undefined,
        grants: () => [],
        isMcpServerOptedOut: () => false,
        isComputerUseOptedOut: () => false,
        buildAuthorizationMetadata: () =>
          ({
            authorizationStamp: 'stamp',
            nonMcpGrantsSnapshot: {},
            capabilityStamps: { browserProfileDigest: '' },
          }) as never,
        mcpServerSecurityStamp: () => 'stamp',
      },
      {
        ...ownerRun,
        request: {
          ...ownerRun.request,
          origin: { kind: 'desktop', principalId: OWNER_PRINCIPAL_ID, isGroupChat: true },
        },
      },
      nativeGroupPrepared,
    );
    const deferredGroupTools = (nativeGroupPrepared.metadata?.deferredToolNames as string[] | undefined) ?? [];
    const nativeGroupToolNames = [...(nativeGroupPrepared.tools ?? []).map((t) => t.name), ...deferredGroupTools];
    assert.equal(nativeGroupToolNames.includes('app_capabilities'), false);
    assert.equal(nativeGroupToolNames.includes('app_control'), false);
    assert.equal(nativeGroupToolNames.includes('app_links'), false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(wsRoot, { recursive: true, force: true });
  }
});
