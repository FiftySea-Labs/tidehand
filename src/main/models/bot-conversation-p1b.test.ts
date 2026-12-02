import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data, PreparedRun, Run, ToolDefinition } from '../../shared/host';
import { createClaude } from './claude';
import { createCodex } from './codex';
import {
  evaluateNativeToolDecision,
  filterRedundantHostTools,
  isSensitivePath,
  isWithinWorkspace,
  resolveExecutionProfile,
} from './execution-profile';
import { ChildProcesses } from './process';

function fakeRun(overrides: Partial<Run['request']> = {}): Run {
  return {
    id: 'run-1',
    version: 1,
    lastSeq: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    status: 'running',
    text: '',
    request: {
      requestId: 'req-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      input: { text: 'hello' },
      ...overrides,
    },
  };
}

function fakePrepared(metadata: Data = {}): PreparedRun {
  return {
    messages: [{ role: 'user', content: 'hello' }],
    sessionMode: 'resume_owned',
    metadata,
  };
}

// ---------------------------------------------------------------------------
// AC-P1-5A: 3-tier execution profile matrix
// ---------------------------------------------------------------------------

test('P1-5A: resolveExecutionProfile classifies all 5 trigger and trust scenarios accurately', () => {
  const ws = '/tmp/tidehand-ws-example';

  // 1. Owner 1:1 desktop/mobile/IM DM -> native_owner
  const ownerProfile = resolveExecutionProfile({
    run: fakeRun({
      trigger: 'bot_message',
      origin: { kind: 'channel', platform: 'telegram', chatType: 'dm', isOwner: true },
    }),
    prepared: fakePrepared({ workspacePath: ws, permissionPolicy: 'workspace_auto', allowWebSearch: true }),
    nonOwner: false,
  });
  assert.equal(ownerProfile.mode, 'native_owner');
  assert.equal(ownerProfile.allowNativeFileTools, true);
  assert.equal(ownerProfile.allowNativeShell, true);
  assert.equal(ownerProfile.failClosedOnApproval, false);

  // 2. Owner 1:1 in Plan Mode -> native_owner with shell disabled and planMode=true
  const planProfile = resolveExecutionProfile({
    run: fakeRun({ trigger: 'bot_message' }),
    prepared: fakePrepared({ workspacePath: ws, permissionPolicy: 'workspace_auto', planMode: true }),
    nonOwner: false,
  });
  assert.equal(planProfile.mode, 'native_owner');
  assert.equal(planProfile.allowNativeFileTools, true);
  assert.equal(planProfile.allowNativeShell, false);
  assert.equal(planProfile.planMode, true);

  // 3. Headless Flow / unattended Schedule / delegated object_call -> native_confined_workspace (fail-closed)
  for (const trigger of ['flow_manual', 'schedule', 'object_call'] as const) {
    const confined = resolveExecutionProfile({
      run: fakeRun({ trigger }),
      prepared: fakePrepared({ workspacePath: ws, permissionPolicy: 'workspace_auto' }),
      nonOwner: false,
    });
    assert.equal(confined.mode, 'native_confined_workspace', `trigger=${trigger}`);
    assert.equal(confined.allowNativeFileTools, true);
    assert.equal(confined.allowNativeShell, true);
    assert.equal(confined.failClosedOnApproval, true);
  }

  // 4. Non-owner remote member -> ALWAYS host_controlled_strict
  const nonOwnerProfile = resolveExecutionProfile({
    run: fakeRun({ trigger: 'bot_message', origin: { principalId: 'member-2' } }),
    prepared: fakePrepared({ workspacePath: ws, permissionPolicy: 'full_access' }),
    nonOwner: true,
  });
  assert.equal(nonOwnerProfile.mode, 'host_controlled_strict');
  assert.equal(nonOwnerProfile.allowNativeFileTools, false);
  assert.equal(nonOwnerProfile.allowNativeShell, false);

  // 5. External IM group chat, native group chat, memory_review, and workspace-less runs -> ALWAYS host_controlled_strict
  const extGroup = resolveExecutionProfile({
    run: fakeRun({ trigger: 'bot_message', origin: { kind: 'channel', platform: 'feishu', chatType: 'group' } }),
    prepared: fakePrepared({ workspacePath: ws, permissionPolicy: 'full_access' }),
    nonOwner: false,
  });
  assert.equal(extGroup.mode, 'host_controlled_strict');

  const nativeGroup = resolveExecutionProfile({
    run: fakeRun({ trigger: 'group_message', target: { groupChatId: 'gc-1' }, origin: { isGroupChat: true } }),
    prepared: fakePrepared({ workspacePath: ws, permissionPolicy: 'full_access' }),
    nonOwner: false,
  });
  assert.equal(nativeGroup.mode, 'host_controlled_strict');

  const memReview = resolveExecutionProfile({
    run: fakeRun({ trigger: 'memory_review' }),
    prepared: fakePrepared({ workspacePath: ws, permissionPolicy: 'full_access' }),
    nonOwner: false,
  });
  assert.equal(memReview.mode, 'host_controlled_strict');

  const noWorkspace = resolveExecutionProfile({
    run: fakeRun({ trigger: 'bot_message' }),
    prepared: fakePrepared({ permissionPolicy: 'full_access' }),
    nonOwner: false,
  });
  assert.equal(noWorkspace.mode, 'host_controlled_strict');
});

// ---------------------------------------------------------------------------
// AC-P1-5B (Policy): Sensitive path, symlink escape, Plan Mode, and dedup
// ---------------------------------------------------------------------------

test('P1-5B: evaluateNativeToolDecision blocks sensitive paths, symlink escape, and enforces Plan Mode / ask / confined fail-closed', () => {
  const base = mkdtempSync(join(tmpdir(), 'tidehand-p1b-guard-'));
  try {
    const ws = join(base, 'workspace');
    const outside = join(base, 'outside');
    const dataRoot = join(base, 'appdata');
    mkdirSync(ws, { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(dataRoot, { recursive: true });
    writeFileSync(join(ws, 'app.ts'), 'export const x = 1;\n');
    writeFileSync(join(outside, 'secret.txt'), 'secret');
    symlinkSync(outside, join(ws, 'escape-link'));

    assert.equal(isWithinWorkspace(join(ws, 'app.ts'), ws), true);
    assert.equal(isWithinWorkspace(join(ws, 'escape-link', 'secret.txt'), ws), false);
    assert.equal(isSensitivePath('/Users/test/.ssh/id_ed25519', dataRoot), true);
    assert.equal(isSensitivePath(join(ws, '.env'), dataRoot), true);
    assert.equal(isSensitivePath(join(ws, '.env.example'), dataRoot), false);
    assert.equal(isSensitivePath(join(ws, '.git', 'hooks', 'pre-commit'), dataRoot), true);
    assert.equal(isSensitivePath(join(dataRoot, 'tidehand.db'), dataRoot), true);
    // Default managed workspace nested inside dataRoot must be allowed while peer bots and DB remain blocked.
    const managedBotWs = join(dataRoot, 'bots', 'bot-self');
    const peerBotWs = join(dataRoot, 'bots', 'bot-other');
    mkdirSync(managedBotWs, { recursive: true });
    mkdirSync(peerBotWs, { recursive: true });
    assert.equal(isSensitivePath(join(managedBotWs, 'notes.md'), dataRoot, managedBotWs), false);
    assert.equal(isSensitivePath(join(managedBotWs, '.env'), dataRoot, managedBotWs), true);
    assert.equal(isSensitivePath(join(peerBotWs, 'secret.md'), dataRoot, managedBotWs), true);
    assert.equal(isSensitivePath(join(dataRoot, 'tidehand.db'), dataRoot, managedBotWs), true);

    const ownerAuto = resolveExecutionProfile({
      run: fakeRun(),
      prepared: fakePrepared({ workspacePath: ws, permissionPolicy: 'workspace_auto' }),
      nonOwner: false,
    });

    // Safe workspace write -> allow
    assert.equal(
      evaluateNativeToolDecision({
        profile: ownerAuto,
        toolName: 'Write',
        isWrite: true,
        isShell: false,
        input: { file_path: join(ws, 'app.ts') },
        dataRoot,
      }).action,
      'allow',
    );

    // Sensitive .env / dataRoot -> hard deny (never ask)
    assert.equal(
      evaluateNativeToolDecision({
        profile: ownerAuto,
        toolName: 'Read',
        isWrite: false,
        isShell: false,
        input: { file_path: join(ws, '.env') },
        dataRoot,
      }).action,
      'deny',
    );
    assert.equal(
      evaluateNativeToolDecision({
        profile: ownerAuto,
        toolName: 'Read',
        isWrite: false,
        isShell: false,
        input: { file_path: join(dataRoot, 'tidehand.db') },
        dataRoot,
      }).action,
      'deny',
    );

    // Symlink escape write -> asks owner in native_owner, hard-denies in native_confined_workspace
    assert.equal(
      evaluateNativeToolDecision({
        profile: ownerAuto,
        toolName: 'Write',
        isWrite: true,
        isShell: false,
        input: { file_path: join(ws, 'escape-link', 'secret.txt') },
        dataRoot,
      }).action,
      'ask',
    );

    const confined = resolveExecutionProfile({
      run: fakeRun({ trigger: 'flow_manual' }),
      prepared: fakePrepared({ workspacePath: ws, permissionPolicy: 'workspace_auto' }),
      nonOwner: false,
    });
    assert.equal(
      evaluateNativeToolDecision({
        profile: confined,
        toolName: 'Write',
        isWrite: true,
        isShell: false,
        input: { file_path: join(ws, 'escape-link', 'secret.txt') },
        dataRoot,
      }).action,
      'deny',
    );

    // Plan mode blocks writes and shell, allows in-workspace read
    const planProfile = resolveExecutionProfile({
      run: fakeRun(),
      prepared: fakePrepared({ workspacePath: ws, permissionPolicy: 'workspace_auto', planMode: true }),
      nonOwner: false,
    });
    assert.equal(
      evaluateNativeToolDecision({
        profile: planProfile,
        toolName: 'Read',
        isWrite: false,
        isShell: false,
        input: { file_path: join(ws, 'app.ts') },
        dataRoot,
      }).action,
      'allow',
    );
    assert.equal(
      evaluateNativeToolDecision({
        profile: planProfile,
        toolName: 'Write',
        isWrite: true,
        isShell: false,
        input: { file_path: join(ws, 'app.ts') },
        dataRoot,
      }).action,
      'deny',
    );

    // Redundant host tool deduplication applies ONLY to claude/codex under native profiles
    const sampleTools: ToolDefinition[] = [
      { name: 'read_file', description: 'r', inputSchema: { type: 'object' } },
      { name: 'write_file', description: 'w', inputSchema: { type: 'object' } },
      { name: 'run_shell', description: 's', inputSchema: { type: 'object' } },
      { name: 'propose_memory', description: 'm', inputSchema: { type: 'object' } },
      { name: 'start_side_task', description: 't', inputSchema: { type: 'object' } },
    ];
    const dedupedClaude = filterRedundantHostTools(sampleTools, ownerAuto, 'claude').map((t) => t.name);
    assert.deepEqual(dedupedClaude, ['propose_memory', 'start_side_task']);
    const dedupedPlan = filterRedundantHostTools(sampleTools, planProfile, 'codex').map((t) => t.name);
    assert.deepEqual(dedupedPlan, ['run_shell', 'propose_memory', 'start_side_task']);
    const piUntouched = filterRedundantHostTools(sampleTools, ownerAuto, 'pi').map((t) => t.name);
    assert.equal(piUntouched.length, 5);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// AC-P1-5B (Claude): Native claude_code preset + host canUseTool approval/denial
// ---------------------------------------------------------------------------

test('P1-5B: Claude runtime enables claude_code preset under native_owner, enforces sensitive denies and host approval, and stays strict under host_controlled_strict', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p1b-claude-'));
  const processes = new ChildProcesses();
  try {
    const ws = join(dir, 'workspace');
    const outside = join(dir, 'outside');
    const dataRoot = join(dir, 'appdata');
    mkdirSync(ws, { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(dataRoot, { recursive: true });
    const logPath = join(dir, 'sdk-log.json');
    const fakeSdk = join(dir, 'fake-claude-sdk.mjs');
    writeFileSync(
      fakeSdk,
      `
import { writeFileSync } from 'node:fs';
export async function* query({ options }) {
  const decisions = {};
  if (typeof options.canUseTool === 'function') {
    decisions.wsWrite = await options.canUseTool('Write', { file_path: ${JSON.stringify(join(ws, 'demo.ts'))} });
    decisions.envRead = await options.canUseTool('Read', { file_path: ${JSON.stringify(join(ws, '.env'))} });
    decisions.extWrite = await options.canUseTool('Write', { file_path: ${JSON.stringify(join(outside, 'ext.txt'))} });
    decisions.bashSafe = await options.canUseTool('Bash', { command: 'ls -la' });
  }
  writeFileSync(${JSON.stringify(logPath)}, JSON.stringify({
    cwd: options.cwd,
    tools: options.tools,
    disallowedTools: options.disallowedTools,
    decisions,
  }));
  yield { type: 'system', subtype: 'init', session_id: 'cs-p1b' };
  yield { type: 'result', subtype: 'success', is_error: false, result: 'ok' };
}
`,
    );

    const claude = createClaude(processes, join(dir, 'profiles'));
    const approvals: Data[] = [];
    const ownerProfile = resolveExecutionProfile({
      run: fakeRun(),
      prepared: fakePrepared({ workspacePath: ws, permissionPolicy: 'workspace_auto' }),
      nonOwner: false,
    });

    await claude.run({
      connection: {
        id: 'c-claude-p1b',
        version: 1,
        name: 'Fake Claude',
        kind: 'claude',
        authMode: 'api-key',
        executable: fakeSdk,
        enabled: true,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
        identityEpoch: 1,
      },
      credentials: { apiKey: 'sk-ant-mock' },
      modelId: 'claude-sonnet-5',
      executionProfile: ownerProfile,
      dataRoot,
      tools: [{ name: 'propose_memory', description: 'mem', inputSchema: { type: 'object' } }],
      messages: [{ role: 'user', content: 'edit file' }],
      sessionMode: 'new_owned',
      signal: new AbortController().signal,
      sent() {},
      accepted() {},
      delta() {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'deny' }),
      askApproval: async (details) => {
        approvals.push(details);
        return { decision: 'allow' };
      },
    });

    const nativeLog = JSON.parse(readFileSync(logPath, 'utf8'));
    assert.equal(nativeLog.cwd, ws);
    assert.deepEqual(nativeLog.tools, { type: 'preset', preset: 'claude_code' });
    assert.ok(nativeLog.disallowedTools.includes('EnterPlanMode'));
    assert.ok(nativeLog.disallowedTools.includes('AskUserQuestion'));
    assert.equal(nativeLog.decisions.wsWrite.behavior, 'allow');
    assert.equal(nativeLog.decisions.envRead.behavior, 'deny');
    assert.equal(nativeLog.decisions.extWrite.behavior, 'allow');
    assert.equal(nativeLog.decisions.bashSafe.behavior, 'allow');
    assert.equal(approvals.length, 1, 'External write should trigger exactly one host approval');

    // Now verify host_controlled_strict keeps tools=[] and denies all native tools.
    const strictProfile = resolveExecutionProfile({
      run: fakeRun(),
      prepared: fakePrepared({ workspacePath: ws, permissionPolicy: 'full_access' }),
      nonOwner: true,
    });
    await claude.run({
      connection: {
        id: 'c-claude-strict',
        version: 1,
        name: 'Fake Claude',
        kind: 'claude',
        authMode: 'api-key',
        executable: fakeSdk,
        enabled: true,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
        identityEpoch: 1,
      },
      credentials: { apiKey: 'sk-ant-mock' },
      modelId: 'claude-sonnet-5',
      executionProfile: strictProfile,
      dataRoot,
      tools: [],
      messages: [{ role: 'user', content: 'strict' }],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent() {},
      accepted() {},
      delta() {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'allow' }),
      askApproval: async () => ({ decision: 'allow' }),
    });
    const strictLog = JSON.parse(readFileSync(logPath, 'utf8'));
    assert.deepEqual(strictLog.tools, []);
    assert.equal(strictLog.decisions.wsWrite.behavior, 'deny');
    assert.equal(strictLog.decisions.bashSafe.behavior, 'deny');
  } finally {
    await processes.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// AC-P1-5B (Codex): Native workspace-write + requestApproval host routing
// ---------------------------------------------------------------------------

test('P1-5B: Codex runtime enables workspace-write & shell_tool under native_owner, routes requestApproval via host policy, and stays strict under host_controlled_strict', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p1b-codex-'));
  const processes = new ChildProcesses();
  try {
    const ws = join(dir, 'workspace');
    const dataRoot = join(dir, 'appdata');
    mkdirSync(ws, { recursive: true });
    mkdirSync(dataRoot, { recursive: true });
    const logPath = join(dir, 'codex-log.json');
    const fakeCodex = join(dir, 'fake-codex.mjs');

    writeFileSync(
      fakeCodex,
      `#!${process.execPath}
import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';

const emit = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
const argv = process.argv.slice(2);
const state = { argv, threadStart: null, approvals: {} };
const pending = new Map();
let nextReqId = 100;

function requestHost(method, params) {
  const id = nextReqId++;
  return new Promise((resolve) => {
    pending.set(String(id), resolve);
    emit({ jsonrpc: '2.0', id, method, params });
  });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id != null && !msg.method && pending.has(String(msg.id))) {
    const resolve = pending.get(String(msg.id));
    pending.delete(String(msg.id));
    resolve(msg.result);
    return;
  }
  if (msg.method === 'initialize') {
    emit({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'fake-codex' } } });
  } else if (msg.method === 'account/read') {
    emit({ jsonrpc: '2.0', id: msg.id, result: { account: { type: 'chatgpt', email: 'owner@example.com' } } });
  } else if (msg.method === 'thread/start') {
    state.threadStart = msg.params;
    emit({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        thread: { id: 'th-p1b', ephemeral: msg.params.ephemeral === true },
        activePermissionProfile: { id: msg.params.permissions },
        instructionSources: [],
      },
    });
  } else if (msg.method === 'turn/start') {
    const tid = msg.params.threadId;
    const turnId = 'turn-1';
    emit({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId } } });
    state.approvals.wsFile = await requestHost('item/fileChange/requestApproval', {
      threadId: tid,
      turnId,
      changes: [{ path: ${JSON.stringify(join(ws, 'main.ts'))} }],
    });
    state.approvals.envFile = await requestHost('item/fileChange/requestApproval', {
      threadId: tid,
      turnId,
      changes: [{ path: ${JSON.stringify(join(ws, '.env'))} }],
    });
    state.approvals.dangerCmd = await requestHost('item/commandExecution/requestApproval', {
      threadId: tid,
      turnId,
      command: 'git push origin main --force',
    });
    writeFileSync(${JSON.stringify(logPath)}, JSON.stringify(state));
    emit({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: tid, turnId, delta: 'done' } });
    emit({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } });
  } else if (msg.id != null) {
    emit({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});
`,
    );
    chmodSync(fakeCodex, 0o755);

    const codex = createCodex(processes, join(dir, 'codex-profiles'), undefined, async () => fakeCodex);
    const ownerApprovals: Data[] = [];
    const ownerProfile = resolveExecutionProfile({
      run: fakeRun(),
      prepared: fakePrepared({ workspacePath: ws, permissionPolicy: 'workspace_auto' }),
      nonOwner: false,
    });

    await codex.run({
      connection: {
        id: 'c-codex-p1b',
        version: 1,
        name: 'Fake Codex',
        kind: 'codex',
        profileId: '11111111-1111-4111-8111-111111111111',
        executable: fakeCodex,
        accountFingerprint: createHash('sha256').update('owner@example.com').digest('hex'),
        enabled: true,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
        identityEpoch: 1,
      },
      credentials: {},
      modelId: 'gpt-5-codex',
      executionProfile: ownerProfile,
      dataRoot,
      tools: [],
      messages: [{ role: 'user', content: 'run work' }],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent() {},
      accepted() {},
      delta() {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'deny' }),
      askApproval: async (details) => {
        ownerApprovals.push(details);
        return { decision: 'deny' };
      },
    });

    const nativeState = JSON.parse(readFileSync(logPath, 'utf8'));
    assert.ok(nativeState.argv.includes('features.shell_tool=true'));
    assert.equal(nativeState.threadStart.cwd, ws);
    assert.equal(nativeState.threadStart.sandbox, 'workspace-write');
    assert.equal(nativeState.threadStart.approvalPolicy, 'on-request');
    assert.equal(nativeState.approvals.wsFile.decision, 'accept');
    assert.equal(nativeState.approvals.envFile.decision, 'decline');
    assert.equal(nativeState.approvals.dangerCmd.decision, 'decline');
    assert.equal(ownerApprovals.length, 1, 'Dangerous shell command should prompt owner approval');

    // Verify host_controlled_strict stays on features.shell_tool=false and declines all approvals.
    const strictProfile = resolveExecutionProfile({
      run: fakeRun(),
      prepared: fakePrepared({ workspacePath: ws, permissionPolicy: 'full_access' }),
      nonOwner: true,
    });
    await codex.run({
      connection: {
        id: 'c-codex-strict',
        version: 1,
        name: 'Fake Codex',
        kind: 'codex',
        profileId: '11111111-1111-4111-8111-111111111111',
        executable: fakeCodex,
        accountFingerprint: createHash('sha256').update('owner@example.com').digest('hex'),
        enabled: true,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
        identityEpoch: 1,
      },
      credentials: {},
      modelId: 'gpt-5-codex',
      executionProfile: strictProfile,
      dataRoot,
      tools: [],
      messages: [{ role: 'user', content: 'strict' }],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent() {},
      accepted() {},
      delta() {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'allow' }),
      askApproval: async () => ({ decision: 'allow' }),
    });
    const strictState = JSON.parse(readFileSync(logPath, 'utf8'));
    assert.ok(strictState.argv.includes('features.shell_tool=false'));
    assert.equal(strictState.threadStart.permissions, 'tidehand-restricted');
    assert.equal(strictState.approvals.wsFile.decision, 'decline');
    assert.equal(strictState.approvals.dangerCmd.decision, 'decline');
  } finally {
    await processes.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
