import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type PreparedRun, type Run } from '../../shared/host';
import { createUnifiedInbox } from '../domains/inbox';
import { openWorkspace } from '../storage/sqlite';
import { buildClaudeSandboxSettings, createClaude } from './claude';
import { assertCodexThreadPermissions, codexThreadPermissions } from './codex-permissions';
import {
  evaluateNativeToolDecision,
  isTrustedOwnerExecutionProfile,
  resolveExecutionProfile,
  trustedSshAgentEnv,
  type ToolExecutionProfile,
} from './execution-profile';
import { ChildProcesses } from './process';
import type { Connection, RuntimeInput } from './types';

function makeClaudeConnection(executable: string, overrides: Partial<Connection> = {}): Connection {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    version: 1,
    name: 'Claude R9 Test',
    kind: 'claude',
    authMode: 'api-key',
    executable,
    enabled: true,
    identityEpoch: 1,
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
    ...overrides,
  };
}

function writeFakeCli(dir: string, name: string, source: string): string {
  const scriptPath = join(dir, name);
  writeFileSync(scriptPath, `#!${process.execPath}\n${source}`, { mode: 0o755 });
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

function makeRun(overrides: Partial<Run['request']> = {}): Run {
  return {
    id: 'run-r9-1',
    version: 1,
    status: 'running',
    lastSeq: 0,
    text: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    request: {
      requestId: 'req-r9-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      input: {},
      ...overrides,
    },
  };
}

function makePrepared(metadata: Data = {}): PreparedRun {
  return {
    sessionMode: 'resume_owned',
    messages: [{ role: 'user', content: 'hello' }],
    metadata,
  };
}

// ============================================================================
// 1. R9-P0-1: Claude Native CLI PreToolUse Hook Registration & Handling
// ============================================================================

test('R9-P0-1: Claude native CLI registers PreToolUse hook when nativeToolsEnabled and routes hook_callback decisions cleanly', async () => {
  const base = mkdtempSync(join(tmpdir(), 'tidehand-r9-claude-hook-'));
  const dataRoot = join(base, 'data-root');
  const ws = join(dataRoot, 'workspaces', 'bot-1');
  const outsideDir = join(base, 'outside');
  mkdirSync(ws, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(ws, '.env'), 'SECRET=1\n');
  writeFileSync(join(ws, 'notes.md'), 'hello\n');
  writeFileSync(join(dataRoot, 'tidehand.db'), 'sqlite\n');
  writeFileSync(join(outsideDir, 'readme.txt'), 'outside\n');

  const captureFile = join(base, 'capture.json');
  const fakeCli = writeFakeCli(
    base,
    'fake-claude-pretool',
    `
const { writeFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const allowedIdx = process.argv.indexOf('--allowedTools');
const allowedList = allowedIdx >= 0 ? process.argv[allowedIdx + 1].split(',') : [];
const mcpWireTool = allowedList.find((name) => name.startsWith('mcp__tidehand__')) || 'mcp__tidehand__echo_note';
const rl = createInterface({ input: process.stdin });
const capture = { initRequest: null, responses: {} };
let sentChecks = false;
const expectedIds = ['hk-env', 'hk-ssh', 'hk-db', 'hk-outside', 'hk-inside', 'hk-mcp', 'cu-outside'];
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'control_request' && msg.request && msg.request.subtype === 'initialize') {
    capture.initRequest = msg.request;
    return;
  }
  if (msg.type === 'user' && !sentChecks) {
    sentChecks = true;
    const requests = [
      {
        request_id: 'hk-env',
        request: {
          subtype: 'hook_callback',
          callback_id: 'tidehand-pre-tool-use',
          input: { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: ${JSON.stringify(join(ws, '.env'))} } },
        },
      },
      {
        request_id: 'hk-ssh',
        request: {
          subtype: 'hook_callback',
          callback_id: 'tidehand-pre-tool-use',
          input: { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: ${JSON.stringify(join(homedir(), '.ssh', 'id_rsa'))} } },
        },
      },
      {
        request_id: 'hk-db',
        request: {
          subtype: 'hook_callback',
          callback_id: 'tidehand-pre-tool-use',
          input: { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: ${JSON.stringify(join(dataRoot, 'tidehand.db'))} } },
        },
      },
      {
        request_id: 'hk-outside',
        request: {
          subtype: 'hook_callback',
          input: { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: ${JSON.stringify(join(outsideDir, 'readme.txt'))} } },
        },
      },
      {
        request_id: 'hk-inside',
        request: {
          subtype: 'hook_callback',
          callback_id: 'tidehand-pre-tool-use',
          input: { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: ${JSON.stringify(join(ws, 'notes.md'))} } },
        },
      },
      {
        request_id: 'hk-mcp',
        request: {
          subtype: 'hook_callback',
          callback_id: 'tidehand-pre-tool-use',
          input: { hook_event_name: 'PreToolUse', tool_name: mcpWireTool, tool_input: { text: 'ok' } },
        },
      },
      {
        request_id: 'cu-outside',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'Read',
          input: { file_path: ${JSON.stringify(join(outsideDir, 'readme.txt'))} },
        },
      },
    ];
    for (const item of requests) {
      process.stdout.write(JSON.stringify({ type: 'control_request', ...item }) + '\\n');
    }
    return;
  }
  if (msg.type === 'control_response') {
    capture.responses[msg.response.request_id] = msg.response.response;
    if (expectedIds.every((id) => id in capture.responses)) {
      writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify(capture));
      process.stdout.write(JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'done',
      }) + '\\n');
    }
  }
});
`,
  );

  const processes = new ChildProcesses();
  const runtime = createClaude(processes, join(base, 'profiles'));
  const approvalCalls: Data[] = [];
  try {
    const output = await runtime.run({
      connection: makeClaudeConnection(fakeCli),
      credentials: { apiKey: 'sk-ant-test' },
      modelId: 'claude-sonnet-5',
      messages: [{ role: 'user', content: 'inspect files' }],
      tools: [
        {
          name: 'echo_note',
          description: 'Echo note',
          inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
        },
      ],
      sessionMode: 'new_ephemeral',
      dataRoot,
      executionProfile: {
        mode: 'native_owner',
        nonOwner: false,
        allowNativeFileTools: true,
        allowNativeFileWrites: true,
        allowNativeShell: true,
        allowNativeWeb: false,
        workspacePath: ws,
        permissionPolicy: 'workspace_auto',
        planMode: false,
        denySensitivePaths: true,
        requireHostApprovalForExternalWrite: true,
        failClosedOnApproval: false,
        dataRoot,
      },
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({ ok: true }),
      ask: async () => ({ decision: 'deny' }),
      askApproval: async (details) => {
        approvalCalls.push(details);
        return { decision: 'allow' };
      },
    } as RuntimeInput);

    assert.equal(output.text, 'done');
    const capture = JSON.parse(readFileSync(captureFile, 'utf8')) as {
      initRequest: Data;
      responses: Record<string, Data>;
    };

    assert.deepEqual(capture.initRequest, {
      subtype: 'initialize',
      hooks: {
        PreToolUse: [{ hookCallbackIds: ['tidehand-pre-tool-use'] }],
        PostToolUse: [{ matcher: 'Skill', hookCallbackIds: ['tidehand-post-tool-use-skill'] }],
      },
    });

    // Dev sensitive reads (.env, .ssh) defer via prompt-each-time ('ask') in Owner interactive native_owner runs,
    // while zero-floor internal DB (tidehand.db) remains hard-denied in PreToolUse hook format.
    for (const id of ['hk-env', 'hk-ssh']) {
      const res = capture.responses[id]!;
      assert.equal(res.continue, true, `Expected continue=true for ${id}`);
      const hookOut = res.hookSpecificOutput as Data;
      assert.equal(hookOut.hookEventName, 'PreToolUse');
      assert.equal(hookOut.permissionDecision, 'ask');
    }
    const dbRes = capture.responses['hk-db']!;
    assert.equal(dbRes.continue, true, 'Expected continue=true for hk-db');
    const dbHookOut = dbRes.hookSpecificOutput as Data;
    assert.equal(dbHookOut.hookEventName, 'PreToolUse');
    assert.equal(dbHookOut.permissionDecision, 'deny');
    assert.equal(typeof dbHookOut.permissionDecisionReason, 'string');

    // Out-of-workspace non-sensitive read defers via permissionDecision='ask'.
    assert.deepEqual(capture.responses['hk-outside'], {
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'ask',
      },
    });

    // In-workspace read and TideHand MCP tool return permissionDecision='allow'.
    assert.deepEqual(capture.responses['hk-inside'], {
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
      },
    });
    assert.deepEqual(capture.responses['hk-mcp'], {
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
      },
    });

    // Subsequent can_use_tool still uses the standard can_use_tool response format and asks host approval.
    assert.equal(approvalCalls.length, 1);
    assert.equal(approvalCalls[0]?.toolName, 'Read');
    assert.deepEqual(capture.responses['cu-outside'], {
      behavior: 'allow',
      updatedInput: { file_path: join(outsideDir, 'readme.txt') },
    });
  } finally {
    runtime.close?.();
    await processes.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('R9-P0-1: Claude native CLI omits PreToolUse hook when nativeToolsEnabled is false and denies hook_callback during compaction', async () => {
  const base = mkdtempSync(join(tmpdir(), 'tidehand-r9-claude-strict-'));
  const strictCaptureFile = join(base, 'strict-init.json');
  const compactCaptureFile = join(base, 'compact-capture.json');

  const fakeStrictCli = writeFakeCli(
    base,
    'fake-claude-no-hooks',
    `
const { writeFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const rl = createInterface({ input: process.stdin });
let initReq = null;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'control_request' && msg.request && msg.request.subtype === 'initialize') {
    initReq = msg.request;
    return;
  }
  if (msg.type === 'user') {
    writeFileSync(${JSON.stringify(strictCaptureFile)}, JSON.stringify({ initReq }));
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'strict-ok' }) + '\\n');
  }
});
`,
  );

  const fakeCompactCli = writeFakeCli(
    base,
    'fake-claude-compact-hook',
    `
const { writeFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const rl = createInterface({ input: process.stdin });
const capture = { initReq: null, hookResponse: null };
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'control_request' && msg.request && msg.request.subtype === 'initialize') {
    capture.initReq = msg.request;
    return;
  }
  if (msg.type === 'user') {
    process.stdout.write(JSON.stringify({
      type: 'control_request',
      request_id: 'hk-compact',
      request: {
        subtype: 'hook_callback',
        callback_id: 'tidehand-pre-tool-use',
        input: { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/tmp/a' } },
      },
    }) + '\\n');
    return;
  }
  if (msg.type === 'control_response' && msg.response && msg.response.request_id === 'hk-compact') {
    capture.hookResponse = msg.response.response;
    writeFileSync(${JSON.stringify(compactCaptureFile)}, JSON.stringify(capture));
    process.stdout.write(JSON.stringify({ type: 'system', subtype: 'compact_boundary', session_id: 'sess-c1' }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'compacted' }) + '\\n');
  }
});
`,
  );

  const processes = new ChildProcesses();
  const runtime = createClaude(processes, join(base, 'profiles'));
  try {
    const strictOutput = await runtime.run({
      connection: makeClaudeConnection(fakeStrictCli),
      credentials: { apiKey: 'sk-ant-test' },
      modelId: 'claude-sonnet-5',
      messages: [{ role: 'user', content: 'hello' }],
      tools: [],
      sessionMode: 'new_ephemeral',
      executionProfile: {
        mode: 'host_controlled_strict',
        nonOwner: false,
        allowNativeFileTools: false,
        allowNativeFileWrites: false,
        allowNativeShell: false,
        allowNativeWeb: false,
        permissionPolicy: 'workspace_auto',
        planMode: false,
        denySensitivePaths: true,
        requireHostApprovalForExternalWrite: true,
        failClosedOnApproval: true,
      },
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'deny' }),
    } as RuntimeInput);
    assert.equal(strictOutput.text, 'strict-ok');
    const strictCapture = JSON.parse(readFileSync(strictCaptureFile, 'utf8')) as { initReq: Data };
    assert.deepEqual(strictCapture.initReq, { subtype: 'initialize' });

    const compactRes = await runtime.compactSession!({
      connection: makeClaudeConnection(fakeCompactCli),
      credentials: { apiKey: 'sk-ant-test' },
      modelId: 'claude-sonnet-5',
      handle: 'sess-c1',
      signal: new AbortController().signal,
    });
    assert.equal(compactRes.status, 'compacted');
    const compactCapture = JSON.parse(readFileSync(compactCaptureFile, 'utf8')) as {
      initReq: Data;
      hookResponse: Data;
    };
    assert.deepEqual(compactCapture.initReq, { subtype: 'initialize' });
    assert.deepEqual(compactCapture.hookResponse, {
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'Tools are disabled during compaction.',
      },
    });
  } finally {
    runtime.close?.();
    await processes.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('R9-P0-1: Claude native CLI acknowledges unmatched hook_callback requests with continue: true to avoid blocking', async () => {
  const base = mkdtempSync(join(tmpdir(), 'tidehand-r9-claude-unmatched-hook-'));
  const ws = join(base, 'ws');
  mkdirSync(ws, { recursive: true });
  const captureFile = join(base, 'unmatched-hook.json');

  const fakeCli = writeFakeCli(
    base,
    'fake-claude-unmatched-hook',
    `
const { writeFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const rl = createInterface({ input: process.stdin });
let sent = false;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'user' && !sent) {
    sent = true;
    process.stdout.write(JSON.stringify({
      type: 'control_request',
      request_id: 'hk-unmatched',
      request: {
        subtype: 'hook_callback',
        callback_id: 'other-hook-id',
        input: { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: '/tmp/a' } },
      },
    }) + '\\n');
    return;
  }
  if (msg.type === 'control_response' && msg.response && msg.response.request_id === 'hk-unmatched') {
    writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify(msg.response));
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'unmatched-ok' }) + '\\n');
  }
});
`,
  );

  const processes = new ChildProcesses();
  const runtime = createClaude(processes, join(base, 'profiles'));
  let approvalCalled = false;
  try {
    const output = await runtime.run({
      connection: makeClaudeConnection(fakeCli),
      credentials: { apiKey: 'sk-ant-test' },
      modelId: 'claude-sonnet-5',
      messages: [{ role: 'user', content: 'run' }],
      tools: [],
      sessionMode: 'new_ephemeral',
      executionProfile: {
        mode: 'native_owner',
        nonOwner: false,
        allowNativeFileTools: true,
        allowNativeFileWrites: true,
        allowNativeShell: false,
        allowNativeWeb: false,
        workspacePath: ws,
        permissionPolicy: 'workspace_auto',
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
      ask: async () => ({ decision: 'deny' }),
      askApproval: async () => {
        approvalCalled = true;
        return { decision: 'deny' };
      },
    } as RuntimeInput);

    assert.equal(output.text, 'unmatched-ok');
    assert.equal(approvalCalled, false);
    const captured = JSON.parse(readFileSync(captureFile, 'utf8')) as Data;
    assert.deepEqual(captured, {
      subtype: 'success',
      request_id: 'hk-unmatched',
      response: { continue: true },
    });
  } finally {
    runtime.close?.();
    await processes.close();
    rmSync(base, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. R9-P1-8: Owner `trusted` Convergence Across `native_confined_workspace`
// ============================================================================

test('R9-P1-8: isTrustedOwnerExecutionProfile converges Codex, Claude sandbox, SSH_AUTH_SOCK, and native tool guards for owner trusted flows/schedules', () => {
  const base = mkdtempSync(join(tmpdir(), 'tidehand-r9-trusted-'));
  const dataRoot = join(base, 'data-root');
  const ws = join(dataRoot, 'workspaces', 'flow-1');
  mkdirSync(ws, { recursive: true });
  const prevAuthSock = process.env.SSH_AUTH_SOCK;
  process.env.SSH_AUTH_SOCK = '/tmp/r9-owner-agent.sock';

  try {
    // 1. Owner trusted Flow (`flow_manual`) -> mode: 'native_confined_workspace', nonOwner: false, trusted
    const trustedFlowProfile = resolveExecutionProfile({
      run: makeRun({
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: 'flow-1' },
      }),
      prepared: makePrepared({
        workspacePath: ws,
        dataRoot,
        permissionPolicy: 'trusted',
        allowShell: true,
        allowWorkspaceWrite: true,
      }),
      nonOwner: false,
    });
    assert.equal(trustedFlowProfile.mode, 'native_confined_workspace');
    assert.equal(isTrustedOwnerExecutionProfile(trustedFlowProfile), true);

    // 2. Owner trusted scheduled BOT -> mode: 'native_confined_workspace', nonOwner: false, trusted
    const trustedScheduleProfile = resolveExecutionProfile({
      run: makeRun({
        trigger: 'schedule',
        executor: { kind: 'bot', id: 'bot-1' },
      }),
      prepared: makePrepared({
        workspacePath: ws,
        dataRoot,
        permissionPolicy: 'trusted',
        allowShell: true,
      }),
      nonOwner: false,
    });
    assert.equal(trustedScheduleProfile.mode, 'native_confined_workspace');
    assert.equal(isTrustedOwnerExecutionProfile(trustedScheduleProfile), true);

    // 3. Codex permissions -> danger-full-access + untrusted when shell + writes enabled
    for (const profile of [trustedFlowProfile, trustedScheduleProfile]) {
      const codexPerms = codexThreadPermissions(ws, profile);
      assert.equal(codexPerms.sandbox, 'danger-full-access');
      assert.equal(codexPerms.approvalPolicy, 'untrusted');
      assert.doesNotThrow(() =>
        assertCodexThreadPermissions({ sandbox: 'danger-full-access', approvalPolicy: 'untrusted' }, profile, ws),
      );
    }

    // Read-only Flow (`allowWorkspaceWrite: false`) still stays read-only on Codex even when trusted.
    const readonlyTrustedFlow = resolveExecutionProfile({
      run: makeRun({ trigger: 'flow_manual', executor: { kind: 'flow', id: 'flow-ro' } }),
      prepared: makePrepared({
        workspacePath: ws,
        dataRoot,
        permissionPolicy: 'trusted',
        allowShell: true,
        allowWorkspaceWrite: false,
      }),
      nonOwner: false,
    });
    assert.equal(codexThreadPermissions(ws, readonlyTrustedFlow).permissions, 'tidehand-plan-readonly');

    // 4. Claude OS sandbox omitted for owner trusted `native_confined_workspace`, retained for `workspace_auto`
    assert.equal(buildClaudeSandboxSettings(trustedFlowProfile, { platform: 'darwin' }), undefined);
    assert.equal(buildClaudeSandboxSettings(trustedScheduleProfile, { platform: 'darwin' }), undefined);
    const autoFlowProfile: ToolExecutionProfile = { ...trustedFlowProfile, permissionPolicy: 'workspace_auto' };
    assert.ok(buildClaudeSandboxSettings(autoFlowProfile, { platform: 'darwin' }));

    // 5. SSH_AUTH_SOCK preserved for owner trusted `native_confined_workspace` with shell
    assert.deepEqual(trustedSshAgentEnv(trustedFlowProfile), { SSH_AUTH_SOCK: '/tmp/r9-owner-agent.sock' });
    assert.deepEqual(trustedSshAgentEnv(trustedScheduleProfile), { SSH_AUTH_SOCK: '/tmp/r9-owner-agent.sock' });
    assert.deepEqual(trustedSshAgentEnv(autoFlowProfile), {});
    assert.deepEqual(trustedSshAgentEnv({ ...trustedFlowProfile, planMode: true }), {});

    // 6. evaluateNativeToolDecision: owner trusted allows non-Keychain host dev paths, while Keychains & dataRoot remain denied
    assert.equal(
      evaluateNativeToolDecision({
        profile: trustedScheduleProfile,
        toolName: 'Read',
        isWrite: false,
        isShell: false,
        input: { file_path: join(homedir(), '.ssh', 'config') },
        dataRoot,
      }).action,
      'allow',
    );
    assert.equal(
      evaluateNativeToolDecision({
        profile: trustedScheduleProfile,
        toolName: 'Read',
        isWrite: false,
        isShell: false,
        input: { file_path: join(homedir(), '.ssh', 'id_rsa') },
        dataRoot,
      }).action,
      'allow',
    );
    assert.equal(
      evaluateNativeToolDecision({
        profile: autoFlowProfile,
        toolName: 'Read',
        isWrite: false,
        isShell: false,
        input: { file_path: join(homedir(), '.ssh', 'id_rsa') },
        dataRoot,
      }).action,
      'deny',
    );
    assert.equal(
      evaluateNativeToolDecision({
        profile: trustedScheduleProfile,
        toolName: 'Read',
        isWrite: false,
        isShell: false,
        input: { file_path: join(homedir(), 'Library', 'Keychains', 'login.keychain-db') },
        dataRoot,
      }).action,
      'deny',
    );
    assert.equal(
      evaluateNativeToolDecision({
        profile: trustedScheduleProfile,
        toolName: 'Bash',
        isWrite: false,
        isShell: true,
        input: { command: 'ssh -F ~/.ssh/config build-box uptime' },
        dataRoot,
      }).action,
      'allow',
    );
    assert.equal(
      evaluateNativeToolDecision({
        profile: trustedScheduleProfile,
        toolName: 'Bash',
        isWrite: false,
        isShell: true,
        input: { command: `cat "${join(dataRoot, 'tidehand.db')}"` },
        dataRoot,
      }).action,
      'deny',
    );

    // 7. Non-owner, external group, native multi-BOT group, and host_controlled_strict remain strictly confined
    const strictProfiles = [
      resolveExecutionProfile({
        run: makeRun({ trigger: 'bot_message' }),
        prepared: makePrepared({ workspacePath: ws, dataRoot, permissionPolicy: 'trusted', allowShell: true }),
        nonOwner: true,
      }),
      resolveExecutionProfile({
        run: makeRun({
          trigger: 'bot_message',
          origin: { kind: 'channel', chatType: 'group', isOwner: true },
        }),
        prepared: makePrepared({ workspacePath: ws, dataRoot, permissionPolicy: 'trusted', allowShell: true }),
        nonOwner: false,
      }),
      resolveExecutionProfile({
        run: makeRun({
          trigger: 'group_message',
          target: { sessionId: 'gs-1', groupChatId: 'g-1' },
        }),
        prepared: makePrepared({ workspacePath: ws, dataRoot, permissionPolicy: 'trusted', allowShell: true }),
        nonOwner: false,
      }),
    ];
    for (const strict of strictProfiles) {
      assert.equal(strict.mode, 'host_controlled_strict');
      assert.equal(isTrustedOwnerExecutionProfile(strict), false);
      assert.equal(codexThreadPermissions(ws, strict).permissions, 'tidehand-restricted');
      assert.deepEqual(trustedSshAgentEnv(strict), {});
      assert.equal(
        evaluateNativeToolDecision({
          profile: strict,
          toolName: 'Bash',
          isWrite: false,
          isShell: true,
          input: { command: 'ls' },
          dataRoot,
        }).action,
        'deny',
      );
    }

    // Explicit synthetic nonOwner=true on native_confined_workspace also stays excluded.
    assert.equal(isTrustedOwnerExecutionProfile({ ...trustedFlowProfile, nonOwner: true }), false);
    assert.equal(isTrustedOwnerExecutionProfile(undefined), false);
    assert.throws(
      () =>
        assertCodexThreadPermissions({ activePermissionProfile: { id: 'tidehand-workspace' } }, strictProfiles[0], ws),
      (err: unknown) => err instanceof HostError && err.code === 'MODEL_SESSION_ISOLATION_UNVERIFIED',
    );
  } finally {
    if (prevAuthSock === undefined) delete process.env.SSH_AUTH_SOCK;
    else process.env.SSH_AUTH_SOCK = prevAuthSock;
    rmSync(base, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. R9-P1-9: Succeeded Scheduled / Main-Session BOT Runs with Guardrails
// ============================================================================

test('R9-P1-9: Unified Inbox surfaces succeeded BOT runs carrying unattendedBlocked or browserAuthRequired in both schedule and chat sessions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-r9-inbox-'));
  const store = openWorkspace(dir);
  try {
    const now = 1_760_000_000_000;
    store.put('bots', { id: 'bot-sched', name: 'Ops Watcher', archived: false, updatedAt: now });

    // 1. Isolated schedule session: succeeded with unattendedBlocked
    store.put('bot_sessions', {
      id: 'sess-sched-unattended',
      botId: 'bot-sched',
      title: 'Nightly Check',
      purpose: 'schedule',
      archived: false,
      updatedAt: now - 5_000,
    });
    store.put('runs', {
      id: 'run-sched-unattended',
      status: 'succeeded',
      createdAt: now - 10_000,
      endedAt: now - 5_000,
      text: 'I could not run the deploy script without approval.',
      lastSeq: 1,
      switchOffer: {
        routeName: 'Fallback',
        candidate: { modelId: 'gpt-fallback', modelName: 'GPT Fallback' },
      },
      result: {
        unattendedBlocked: {
          toolName: 'run_shell',
          reason: 'UNATTENDED_APPROVAL_REQUIRED',
        },
      },
      request: {
        trigger: 'schedule',
        executor: { kind: 'bot', id: 'bot-sched' },
        target: { sessionId: 'sess-sched-unattended' },
        input: {},
      },
    });

    // 2. Isolated schedule session: succeeded with browserAuthRequired
    store.put('bot_sessions', {
      id: 'sess-sched-browser',
      botId: 'bot-sched',
      title: 'Dashboard Digest',
      purpose: 'schedule',
      archived: false,
      updatedAt: now - 4_000,
    });
    store.put('runs', {
      id: 'run-sched-browser',
      status: 'succeeded',
      createdAt: now - 9_000,
      endedAt: now - 4_000,
      text: 'Hit login wall on github.com.',
      lastSeq: 1,
      result: {
        browserAuthRequired: {
          profileKey: 'work',
          profileName: 'Work',
          domain: 'github.com',
        },
      },
      request: {
        trigger: 'schedule',
        executor: { kind: 'bot', id: 'bot-sched' },
        target: { sessionId: 'sess-sched-browser' },
        input: {},
      },
    });

    // 3. Isolated schedule session: clean succeeded run (must NOT appear in inbox)
    store.put('bot_sessions', {
      id: 'sess-sched-clean',
      botId: 'bot-sched',
      title: 'Clean Schedule',
      purpose: 'schedule',
      archived: false,
      updatedAt: now - 3_000,
    });
    store.put('runs', {
      id: 'run-sched-clean',
      status: 'succeeded',
      createdAt: now - 8_000,
      endedAt: now - 3_000,
      text: 'All green.',
      lastSeq: 1,
      result: {},
      request: {
        trigger: 'schedule',
        executor: { kind: 'bot', id: 'bot-sched' },
        target: { sessionId: 'sess-sched-clean' },
        input: {},
      },
    });

    // 4. Main chat session: scheduled run succeeded with unattendedBlocked
    store.put('bot_sessions', {
      id: 'sess-chat-unattended',
      botId: 'bot-sched',
      title: 'Main Chat',
      purpose: 'chat',
      archived: false,
      updatedAt: now - 2_000,
    });
    store.put('runs', {
      id: 'run-chat-unattended',
      status: 'succeeded',
      createdAt: now - 7_000,
      endedAt: now - 2_000,
      text: 'Blocked unattended edit.',
      lastSeq: 1,
      result: {
        unattendedBlocked: {
          toolName: 'write_file',
          reason: 'UNATTENDED_APPROVAL_REQUIRED',
        },
      },
      request: {
        trigger: 'schedule',
        executor: { kind: 'bot', id: 'bot-sched' },
        target: { sessionId: 'sess-chat-unattended' },
        input: {},
      },
    });

    // 5. Main chat session: scheduled run succeeded with browserAuthRequired
    store.put('bot_sessions', {
      id: 'sess-chat-browser',
      botId: 'bot-sched',
      title: 'Main Chat Browser',
      purpose: 'chat',
      archived: false,
      updatedAt: now - 1_000,
    });
    store.put('runs', {
      id: 'run-chat-browser',
      status: 'succeeded',
      createdAt: now - 6_000,
      endedAt: now - 1_000,
      text: 'Sign-in required on linear.app.',
      lastSeq: 1,
      result: {
        browserAuthRequired: {
          profileKey: 'default',
          profileName: 'Default',
          domain: 'linear.app',
        },
      },
      request: {
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-sched' },
        target: { sessionId: 'sess-chat-browser' },
        input: {},
      },
    });

    const inbox = createUnifiedInbox({ store, now: () => now });
    const snap = inbox.collectSnapshot();

    const schedUnattended = snap.items.find((i) => i.id === 'failed_bot_turn:sess-sched-unattended');
    assert.ok(schedUnattended, 'Expected isolated schedule unattendedBlocked item');
    assert.equal(schedUnattended.group, 'fix');
    assert.deepEqual(schedUnattended.batchActions, ['dismiss']);
    assert.match(schedUnattended.title, /run_shell/);
    assert.deepEqual(schedUnattended.payload?.unattendedBlocked, {
      toolName: 'run_shell',
      reason: 'UNATTENDED_APPROVAL_REQUIRED',
    });
    assert.equal(
      snap.items.some((i) => i.id === 'switch_offer:run-sched-unattended'),
      false,
      'Succeeded run with stale switchOffer must not emit switch_offer',
    );

    const schedBrowser = snap.items.find((i) => i.id === 'failed_bot_turn:sess-sched-browser');
    assert.ok(schedBrowser, 'Expected isolated schedule browserAuthRequired item');
    assert.equal(schedBrowser.group, 'fix');
    assert.match(schedBrowser.title, /github\.com/);
    assert.deepEqual(schedBrowser.payload?.browserAuthRequired, {
      profileKey: 'work',
      profileName: 'Work',
      domain: 'github.com',
    });

    assert.equal(
      snap.items.some((i) => i.id === 'failed_bot_turn:sess-sched-clean'),
      false,
      'Clean succeeded schedule run must not appear in inbox',
    );

    const chatUnattended = snap.items.find((i) => i.id === 'failed_bot_turn:sess-chat-unattended');
    assert.ok(chatUnattended, 'Expected main chat unattendedBlocked item');
    assert.equal(chatUnattended.group, 'fix');
    assert.deepEqual(chatUnattended.batchActions, ['dismiss']);
    assert.deepEqual(chatUnattended.payload?.unattendedBlocked, {
      toolName: 'write_file',
      reason: 'UNATTENDED_APPROVAL_REQUIRED',
    });

    const chatBrowser = snap.items.find((i) => i.id === 'failed_bot_turn:sess-chat-browser');
    assert.ok(chatBrowser, 'Expected main chat browserAuthRequired item');
    assert.equal(chatBrowser.group, 'fix');
    assert.deepEqual(chatBrowser.batchActions, ['dismiss']);
    assert.match(chatBrowser.title, /linear\.app/);
    assert.deepEqual(chatBrowser.payload?.browserAuthRequired, {
      profileKey: 'default',
      profileName: 'Default',
      domain: 'linear.app',
    });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
