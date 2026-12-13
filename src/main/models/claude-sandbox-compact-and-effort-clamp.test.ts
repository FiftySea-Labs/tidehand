import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data, Item, Models, Run } from '../../shared/host';
import { createDomains } from '../domains';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import {
  buildClaudePostCompactContext,
  buildClaudeSandboxSettings,
  createClaude,
  isClaudeOfflineSandboxActive,
  normalizeClaudeEffort,
} from './claude';
import { createCodex, parseCodexSupportedEfforts, selectDefaultCodexEffort } from './codex';
import type { ToolExecutionProfile } from './execution-profile';
import { createPi, normalizePiEffort } from './pi';
import { ChildProcesses } from './process';
import type { Connection, RuntimeInput } from './types';

function writeFakeCli(dir: string, name: string, source: string): string {
  const scriptPath = join(dir, name);
  writeFileSync(scriptPath, `#!${process.execPath}\n${source}`, { mode: 0o755 });
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

function makeClaudeConnection(executable: string, overrides: Partial<Connection> = {}): Connection {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    version: 1,
    name: 'Claude Test',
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

// ============================================================================
// 1. Claude offline sandbox network denial & osOfflineSandboxActive parity
// ============================================================================

test('Claude workspace_auto configures offline network denial and auto-allows safe in-workspace Bash writes on macOS while keeping ask/trusted intact', async () => {
  const base = mkdtempSync(join(tmpdir(), 'tidehand-claude-offline-sandbox-'));
  const dataRoot = join(base, 'data-root');
  const ws = join(dataRoot, 'workspaces', 'bot-1');
  mkdirSync(ws, { recursive: true });

  const baseProfile: ToolExecutionProfile = {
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
  };

  // 1a. Sandbox settings configure offline network denial for workspace_auto without altering ask or writable trusted.
  const macWorkspaceAuto = buildClaudeSandboxSettings(baseProfile, { platform: 'darwin', dataRoot });
  assert.deepEqual(macWorkspaceAuto?.network, { allowedDomains: [] });
  assert.equal(macWorkspaceAuto?.failIfUnavailable, true);

  const askSandbox = buildClaudeSandboxSettings(
    { ...baseProfile, permissionPolicy: 'ask' },
    { platform: 'darwin', dataRoot },
  );
  assert.ok(askSandbox);
  assert.equal(askSandbox.network, undefined);

  assert.equal(
    buildClaudeSandboxSettings({ ...baseProfile, permissionPolicy: 'trusted' }, { platform: 'darwin', dataRoot }),
    undefined,
  );

  // 1b. End-to-end Claude run under workspace_auto passes offline sandbox settings and auto-allows safe in-workspace Bash writes on macOS.
  const captureFile = join(base, 'capture.json');
  const fakeCli = writeFakeCli(
    base,
    'fake-claude-sandbox',
    `
const { writeFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const settingsIdx = process.argv.indexOf('--settings');
const parsedSettings = settingsIdx >= 0 ? JSON.parse(process.argv[settingsIdx + 1]) : null;
const rl = createInterface({ input: process.stdin });
const capture = { settings: parsedSettings, responses: {} };
const expected = ['hk-safe-write', 'hk-network', 'hk-disable-sandbox'];
let sent = false;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'user' && !sent) {
    sent = true;
    const checks = [
      {
        request_id: 'hk-safe-write',
        request: {
          subtype: 'hook_callback',
          callback_id: 'tidehand-pre-tool-use',
          input: {
            hook_event_name: 'PreToolUse',
            tool_name: 'Bash',
            tool_input: { command: 'mkdir -p out && echo ok > out/result.txt' },
          },
        },
      },
      {
        request_id: 'hk-network',
        request: {
          subtype: 'hook_callback',
          callback_id: 'tidehand-pre-tool-use',
          input: {
            hook_event_name: 'PreToolUse',
            tool_name: 'Bash',
            tool_input: { command: 'curl https://example.com' },
          },
        },
      },
      {
        request_id: 'hk-disable-sandbox',
        request: {
          subtype: 'hook_callback',
          callback_id: 'tidehand-pre-tool-use',
          input: {
            hook_event_name: 'PreToolUse',
            tool_name: 'Bash',
            tool_input: { command: 'echo hi > out/result.txt', dangerouslyDisableSandbox: true },
          },
        },
      },
    ];
    for (const item of checks) {
      process.stdout.write(JSON.stringify({ type: 'control_request', ...item }) + '\\n');
    }
    return;
  }
  if (msg.type === 'control_response') {
    capture.responses[msg.response.request_id] = msg.response.response;
    if (expected.every((id) => id in capture.responses)) {
      writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify(capture));
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'sandbox-ok' }) + '\\n');
    }
  }
});
`,
  );

  const processes = new ChildProcesses();
  const runtime = createClaude(processes, join(base, 'profiles'));
  let approvalCalls = 0;
  try {
    const output = await runtime.run({
      connection: makeClaudeConnection(fakeCli),
      credentials: { apiKey: 'sk-ant-test' },
      modelId: 'claude-sonnet-5',
      messages: [{ role: 'user', content: 'write build artifact' }],
      tools: [],
      sessionMode: 'new_ephemeral',
      dataRoot,
      executionProfile: baseProfile,
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({ ok: true }),
      ask: async () => ({ decision: 'deny' }),
      askApproval: async () => {
        approvalCalls += 1;
        return { decision: 'deny' };
      },
    } as RuntimeInput);

    assert.equal(output.text, 'sandbox-ok');
    assert.equal(approvalCalls, 0);
    const capture = JSON.parse(readFileSync(captureFile, 'utf8')) as {
      settings: Data;
      responses: Record<string, Data>;
    };
    assert.deepEqual((capture.settings?.sandbox as Data)?.network, { allowedDomains: [] });

    const safeWriteHook = capture.responses['hk-safe-write']?.hookSpecificOutput as Data;
    if (process.platform === 'darwin') {
      assert.equal(safeWriteHook?.permissionDecision, 'allow');
    } else {
      assert.equal(safeWriteHook?.permissionDecision, 'ask');
    }

    const networkHook = capture.responses['hk-network']?.hookSpecificOutput as Data;
    assert.equal(networkHook?.permissionDecision, 'ask');

    const disableSandboxHook = capture.responses['hk-disable-sandbox']?.hookSpecificOutput as Data;
    assert.equal(disableSandboxHook?.permissionDecision, 'ask');
  } finally {
    runtime.close?.();
    await processes.close();
    rmSync(base, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. Claude native client SessionStart (compact) hook registration & context
// ============================================================================

test('Claude native CLI registers SessionStart compact hook and returns workspace rules & reply-language additionalContext on compact callback', async () => {
  const base = mkdtempSync(join(tmpdir(), 'tidehand-claude-session-start-'));
  const ws = join(base, 'ws');
  mkdirSync(ws, { recursive: true });
  const captureFile = join(base, 'compact-hook.json');

  const fakeCli = writeFakeCli(
    base,
    'fake-claude-session-start',
    `
const { writeFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const rl = createInterface({ input: process.stdin });
const capture = { initRequest: null, responses: {} };
const expected = ['hk-compact', 'hk-startup'];
let sent = false;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'control_request' && msg.request && msg.request.subtype === 'initialize') {
    capture.initRequest = msg.request;
    return;
  }
  if (msg.type === 'user' && !sent) {
    sent = true;
    const compactCallbackId =
      capture.initRequest?.hooks?.SessionStart?.[0]?.hookCallbackIds?.[0] || 'tidehand-session-start-compact';
    process.stdout.write(JSON.stringify({
      type: 'control_request',
      request_id: 'hk-compact',
      request: {
        subtype: 'hook_callback',
        callback_id: compactCallbackId,
        input: { hook_event_name: 'SessionStart', source: 'compact' },
      },
    }) + '\\n');
    process.stdout.write(JSON.stringify({
      type: 'control_request',
      request_id: 'hk-startup',
      request: {
        subtype: 'hook_callback',
        callback_id: 'other-session-start',
        input: { hook_event_name: 'SessionStart', source: 'startup' },
      },
    }) + '\\n');
    return;
  }
  if (msg.type === 'control_response') {
    capture.responses[msg.response.request_id] = msg.response.response;
    if (expected.every((id) => id in capture.responses)) {
      writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify(capture));
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'compact-hook-ok' }) + '\\n');
    }
  }
});
`,
  );

  const processes = new ChildProcesses();
  const runtime = createClaude(processes, join(base, 'profiles'));
  try {
    const output = await runtime.run({
      connection: makeClaudeConnection(fakeCli),
      credentials: { apiKey: 'sk-ant-test' },
      modelId: 'claude-sonnet-5',
      messages: [
        { role: 'system', content: 'Workspace instructions (AGENTS.md):\nAlways run pnpm test before finishing.' },
        { role: 'user', content: 'continue task' },
      ],
      systemSegments: {
        stable: [{ id: 'id-1', source: 'identity', content: 'You are TideHand assistant.' }],
        context: [
          {
            id: 'ws-1',
            source: 'workspace_instructions',
            content: 'Always run pnpm test before finishing.',
          },
        ],
        volatile: [],
      },
      tools: [],
      sessionMode: 'new_ephemeral',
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
      },
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'deny' }),
    } as RuntimeInput);

    assert.equal(output.text, 'compact-hook-ok');
    const capture = JSON.parse(readFileSync(captureFile, 'utf8')) as {
      initRequest: Data;
      responses: Record<string, Data>;
    };

    const hooks = capture.initRequest?.hooks as Data | undefined;
    const sessionStartHooks = hooks?.SessionStart as Data[] | undefined;
    assert.ok(
      Array.isArray(sessionStartHooks) && sessionStartHooks.length === 1,
      'Expected SessionStart hook registered',
    );
    assert.equal(sessionStartHooks[0]?.matcher, 'compact');
    assert.deepEqual(sessionStartHooks[0]?.hookCallbackIds, ['tidehand-session-start-compact']);

    const compactRes = capture.responses['hk-compact'] as Data;
    assert.equal(compactRes?.continue, true);
    const hookOut = compactRes?.hookSpecificOutput as Data | undefined;
    assert.equal(hookOut?.hookEventName, 'SessionStart');
    assert.equal(typeof hookOut?.additionalContext, 'string');
    const additionalContext = String(hookOut?.additionalContext);
    assert.match(additionalContext, /Always run pnpm test before finishing/);
    assert.match(additionalContext, /language/i);
    assert.match(additionalContext, new RegExp(ws.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')));

    // Non-compact SessionStart with another callback ID stays passive.
    assert.deepEqual(capture.responses['hk-startup'], { continue: true });
  } finally {
    runtime.close?.();
    await processes.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('Claude SDK worker registers SessionStart compact hook and returns additionalContext when compactContext is set', async () => {
  const base = mkdtempSync(join(tmpdir(), 'tidehand-claude-sdk-session-start-'));
  const ws = join(base, 'ws');
  mkdirSync(ws, { recursive: true });
  const captureFile = join(base, 'sdk-compact-hook.json');
  const fakeSdk = join(base, 'fake-claude-sdk.mjs');
  writeFileSync(
    fakeSdk,
    `
import { writeFileSync } from 'node:fs';
export async function* query({ options }) {
  const sessionStart = options?.hooks?.SessionStart;
  let hookResult = null;
  if (Array.isArray(sessionStart) && sessionStart[0]?.hooks?.[0]) {
    hookResult = await sessionStart[0].hooks[0]({ hook_event_name: 'SessionStart', source: 'compact' });
  }
  writeFileSync(
    ${JSON.stringify(captureFile)},
    JSON.stringify({
      hasPreToolUse: Array.isArray(options?.hooks?.PreToolUse) && options.hooks.PreToolUse.length > 0,
      sessionStartCount: Array.isArray(sessionStart) ? sessionStart.length : 0,
      matcher: sessionStart?.[0]?.matcher ?? null,
      hookResult,
    }),
  );
  yield { type: 'system', subtype: 'init', session_id: 'sdk-sess-1' };
  yield { type: 'result', subtype: 'success', is_error: false, result: 'sdk-compact-hook-ok' };
}
`,
  );

  const processes = new ChildProcesses();
  const runtime = createClaude(processes, join(base, 'profiles'));
  try {
    // 2a. With system context & native tools, SDK worker registers SessionStart(compact) alongside PreToolUse.
    const output = await runtime.run({
      connection: makeClaudeConnection(fakeSdk),
      credentials: { apiKey: 'sk-ant-test' },
      modelId: 'claude-sonnet-5',
      messages: [
        { role: 'system', content: 'Workspace instructions (AGENTS.md):\nAlways verify before reporting.' },
        { role: 'user', content: 'continue task' },
      ],
      systemSegments: {
        stable: [{ id: 'id-1', source: 'identity', content: 'You are TideHand assistant.' }],
        context: [
          {
            id: 'ws-1',
            source: 'workspace_instructions',
            content: 'Always verify before reporting.',
          },
        ],
        volatile: [],
      },
      tools: [],
      sessionMode: 'new_ephemeral',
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
      },
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'deny' }),
    } as RuntimeInput);

    assert.equal(output.text, 'sdk-compact-hook-ok');
    const withContext = JSON.parse(readFileSync(captureFile, 'utf8')) as {
      hasPreToolUse: boolean;
      sessionStartCount: number;
      matcher: string | null;
      hookResult: Data | null;
    };
    assert.equal(withContext.hasPreToolUse, true);
    assert.equal(withContext.sessionStartCount, 1);
    assert.equal(withContext.matcher, 'compact');
    assert.equal(withContext.hookResult?.continue, true);
    const hookOut = withContext.hookResult?.hookSpecificOutput as Data | undefined;
    assert.equal(hookOut?.hookEventName, 'SessionStart');
    assert.equal(typeof hookOut?.additionalContext, 'string');
    const additionalContext = String(hookOut?.additionalContext);
    assert.match(additionalContext, /Always verify before reporting/);
    assert.match(additionalContext, /language/i);
    assert.match(additionalContext, new RegExp(ws.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')));

    // 2b. Without system context, SDK worker omits SessionStart hook cleanly.
    const emptyOut = await runtime.run({
      connection: makeClaudeConnection(fakeSdk),
      credentials: { apiKey: 'sk-ant-test' },
      modelId: 'claude-sonnet-5',
      messages: [{ role: 'user', content: 'plain hello' }],
      tools: [],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'deny' }),
    } as RuntimeInput);
    assert.equal(emptyOut.text, 'sdk-compact-hook-ok');
    const withoutContext = JSON.parse(readFileSync(captureFile, 'utf8')) as {
      hasPreToolUse: boolean;
      sessionStartCount: number;
    };
    assert.equal(withoutContext.hasPreToolUse, false);
    assert.equal(withoutContext.sessionStartCount, 0);
  } finally {
    runtime.close?.();
    await processes.close();
    rmSync(base, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. Codex resetRetriedAttempt emits pure live-stream text reset without stepNotes pollution
// ============================================================================

test('Codex resetRetriedAttempt emits pure live-stream text reset via resetStreamText without calling archiveInterimText or polluting stepNotes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-codex-retry-reset-'));
  const scenarioPath = join(dir, 'scenario.txt');
  const fakeCodex = writeFakeCli(
    dir,
    'fake-codex-retry-reset',
    `
const fs = require('node:fs');
const readline = require('node:readline');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { serverInfo: { name: 'fake-codex' } } });
  } else if (msg.method === 'account/read') {
    send({ id: msg.id, result: { account: { type: 'chatgpt', email: 'owner@example.com' } } });
  } else if (msg.method === 'thread/start') {
    send({
      id: msg.id,
      result: {
        thread: { id: 'thr-1', ephemeral: msg.params.ephemeral === true },
        activePermissionProfile: { id: msg.params.permissions },
        approvalPolicy: msg.params.approvalPolicy,
        sandbox: msg.params.sandboxPolicy ?? { type: 'readOnly' },
        cwd: msg.params.cwd,
      },
    });
  } else if (msg.method === 'turn/start') {
    const scenario = fs.readFileSync(${JSON.stringify(scenarioPath)}, 'utf8').trim();
    const turnId = 'turn-1';
    send({ id: msg.id, result: { turn: { id: turnId } } });
    if (scenario === 'retry_with_partial_text') {
      send({ method: 'item/started', params: { threadId: 'thr-1', turnId, item: { id: 'msg-1', type: 'agentMessage' } } });
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-1', turnId, itemId: 'msg-1', delta: 'Cut partial attempt.' } });
      send({ method: 'error', params: { willRetry: true, error: { message: 'stream disconnected' } } });
      send({ method: 'item/started', params: { threadId: 'thr-1', turnId, item: { id: 'msg-2', type: 'agentMessage' } } });
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-1', turnId, itemId: 'msg-2', delta: 'Clean retried answer.' } });
      send({ method: 'item/completed', params: { threadId: 'thr-1', turnId, item: { id: 'msg-2', type: 'agentMessage', text: 'Clean retried answer.' } } });
      send({ method: 'turn/completed', params: { threadId: 'thr-1', turnId, turn: { id: turnId, status: 'completed' } } });
    } else if (scenario === 'retry_without_text') {
      send({ method: 'item/started', params: { threadId: 'thr-1', turnId, item: { id: 'msg-1', type: 'agentMessage' } } });
      send({ method: 'error', params: { willRetry: true, error: { message: 'stream disconnected' } } });
      send({ method: 'item/started', params: { threadId: 'thr-1', turnId, item: { id: 'msg-2', type: 'agentMessage' } } });
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-1', turnId, itemId: 'msg-2', delta: 'Clean fresh answer.' } });
      send({ method: 'item/completed', params: { threadId: 'thr-1', turnId, item: { id: 'msg-2', type: 'agentMessage', text: 'Clean fresh answer.' } } });
      send({ method: 'turn/completed', params: { threadId: 'thr-1', turnId, turn: { id: turnId, status: 'completed' } } });
    }
  }
});
`,
  );

  const processes = new ChildProcesses();
  const codex = createCodex(processes, join(dir, 'codex-profiles'), undefined, async () => fakeCodex);
  const conn: Connection = {
    id: 'c-codex-retry-reset',
    version: 1,
    name: 'Fake Codex',
    kind: 'codex',
    profileId: '22222222-2222-4222-8222-222222222222',
    executable: fakeCodex,
    accountFingerprint: createHash('sha256').update('owner@example.com').digest('hex'),
    enabled: true,
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
    identityEpoch: 1,
  };

  try {
    // 3a. Cut attempt with streamed text emits pure live-stream reset without archiving broken partial prose.
    writeFileSync(scenarioPath, 'retry_with_partial_text');
    let liveText = '';
    let resetCount = 0;
    let archiveCount = 0;
    const out = await codex.run({
      connection: conn,
      credentials: {},
      modelId: 'gpt-5-codex',
      tools: [],
      messages: [{ role: 'user', content: 'run' }],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent() {},
      accepted() {},
      delta(chunk) {
        liveText += chunk;
      },
      archiveInterimText() {
        archiveCount += 1;
      },
      resetStreamText() {
        resetCount += 1;
        liveText = '';
      },
      callTool: async () => ({}),
      ask: async () => ({ decision: 'deny' }),
    });
    assert.equal(resetCount, 1);
    assert.equal(archiveCount, 0, 'broken cut retry prose must not be archived into stepNotes');
    assert.equal(liveText, 'Clean retried answer.');
    assert.equal(out.text, 'Clean retried answer.');

    // 3b. Retry before any text streamed does not emit a spurious reset.
    writeFileSync(scenarioPath, 'retry_without_text');
    liveText = '';
    resetCount = 0;
    archiveCount = 0;
    const outNoText = await codex.run({
      connection: conn,
      credentials: {},
      modelId: 'gpt-5-codex',
      tools: [],
      messages: [{ role: 'user', content: 'run' }],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent() {},
      accepted() {},
      delta(chunk) {
        liveText += chunk;
      },
      archiveInterimText() {
        archiveCount += 1;
      },
      resetStreamText() {
        resetCount += 1;
        liveText = '';
      },
      callTool: async () => ({}),
      ask: async () => ({ decision: 'deny' }),
    });
    assert.equal(resetCount, 0);
    assert.equal(archiveCount, 0);
    assert.equal(liveText, 'Clean fresh answer.');
    assert.equal(outNoText.text, 'Clean fresh answer.');

    // 3c. Runtime execution.resetStreamText clears persisted run.text and emits note-less resetText without stepNotes pollution.
    const rtDir = join(dir, 'runtime-reset');
    mkdirSync(rtDir, { recursive: true });
    const store = openWorkspace(rtDir);
    const runtime = createRuntime(store);
    const domains = createDomains(store, runtime.runs, undefined, undefined, { root: rtDir });
    const stepNotePayloads: Data[] = [];
    runtime.onEvent((event) => {
      if (event.type === 'step_note') stepNotePayloads.push(event.payload);
    });
    try {
      const models: Models = {
        handlers: {},
        execute: async (execution) => {
          execution.delta('Cut partial attempt.');
          await new Promise((resolve) => setTimeout(resolve, 60));
          assert.equal(typeof execution.resetStreamText, 'function', 'execution.resetStreamText must be wired');
          execution.resetStreamText?.();
          execution.delta('Clean retried answer.');
          return { text: 'Clean retried answer.' };
        },
      };
      runtime.configure(domains, models);
      runtime.resume();
      const bot = (await domains.handlers['bots.save']!({ name: 'RetryBot', role: 'Test' })) as Item;
      const session = (await domains.handlers['conversations.create']!({ botId: bot.id })) as Item;
      const started = runtime.runs.start({
        requestId: 'req-reset-stream-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: session.id },
        input: { text: 'hello' },
      });
      const done = await runtime.runs.wait(started.id);
      const persisted = store.get<Run>('runs', started.id);
      assert.equal(done.status, 'succeeded');
      assert.equal(persisted?.text, 'Clean retried answer.');
      assert.equal(persisted?.stepNotes?.length ?? 0, 0, 'resetStreamText must not append to run.stepNotes');
      assert.ok(
        stepNotePayloads.some((p) => p.resetText === true && p.note === undefined),
        'resetStreamText must emit a note-less resetText event',
      );
    } finally {
      await runtime.shutdown();
      store.close();
    }
  } finally {
    await processes.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. Effort clamping for 'persistent' on Claude & Pi + Codex default exclusion
// ============================================================================

test('effort: persistent clamps cleanly on Claude (max/high) and Pi (xhigh/high), and Codex orders/excludes persistent from default selection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-effort-clamp-'));
  const processes = new ChildProcesses();

  // 4a. Claude CLI clamps 'persistent' -> 'max' on Opus and 'high' on Haiku.
  const claudeArgCapture = join(dir, 'claude-args.json');
  const fakeClaude = writeFakeCli(
    dir,
    'fake-claude-effort',
    `
const { writeFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const effortIdx = process.argv.indexOf('--effort');
const effortVal = effortIdx >= 0 ? process.argv[effortIdx + 1] : null;
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'user') {
    writeFileSync(${JSON.stringify(claudeArgCapture)}, JSON.stringify({ effort: effortVal }));
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok' }) + '\\n');
  }
});
`,
  );

  // 4b. Pi RPC clamps 'persistent' -> 'xhigh' (openai-responses) and 'high' (openai-chat).
  const piCapturePath = join(dir, 'pi-effort.json');
  const fakePi = writeFakeCli(
    dir,
    'fake-pi-effort',
    `
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const modelsJson = JSON.parse(fs.readFileSync(path.join(process.env.PI_CODING_AGENT_DIR, 'models.json'), 'utf8'));
const record = { thinkingLevels: [] };
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.type === 'set_model') {
    process.stdout.write(JSON.stringify({ type: 'response', id: req.id, command: 'set_model', success: true, data: { id: req.modelId, provider: req.provider } }) + '\\n');
  } else if (req.type === 'set_thinking_level') {
    record.thinkingLevels.push(req.level);
    process.stdout.write(JSON.stringify({ type: 'response', id: req.id, command: req.type, success: true }) + '\\n');
  } else if (req.type === 'set_auto_retry' || req.type === 'set_auto_compaction') {
    process.stdout.write(JSON.stringify({ type: 'response', id: req.id, command: req.type, success: true }) + '\\n');
  } else if (req.type === 'prompt') {
    fs.writeFileSync(${JSON.stringify(piCapturePath)}, JSON.stringify(record));
    const baseUrl = modelsJson.providers.tidehand.baseUrl;
    const api = modelsJson.providers.tidehand.api;
    const endpoint = api === 'openai-responses' ? '/responses' : '/chat/completions';
    await fetch(baseUrl + endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(
        api === 'openai-responses'
          ? { model: 'gpt-5.4', input: [{ role: 'user', content: req.message }], stream: false }
          : { model: 'deepseek-reasoner', messages: [{ role: 'user', content: req.message }], stream: false },
      ),
    });
    process.stdout.write(JSON.stringify({ type: 'response', id: req.id, command: 'prompt', success: true, data: { disposition: 'queued' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'ok' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');
  }
});
`,
  );

  // 4c. Codex model/list with 'persistent' listed first must order standard tiers ahead of 'persistent'.
  const fakeCodexCatalog = writeFakeCli(
    dir,
    'fake-codex-catalog',
    `
const readline = require('node:readline');
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { serverInfo: { name: 'fake-codex' } } });
  } else if (msg.method === 'account/read') {
    send({ id: msg.id, result: { account: { type: 'chatgpt', email: 'owner@example.com' } } });
  } else if (msg.method === 'model/list') {
    send({
      id: msg.id,
      result: {
        data: [
          {
            model: 'gpt-5.4',
            displayName: 'GPT-5.4',
            defaultReasoningEffort: 'persistent',
            supportedReasoningEfforts: [
              { reasoningEffort: 'persistent' },
              { reasoningEffort: 'low' },
              { reasoningEffort: 'medium' },
              { reasoningEffort: 'high' },
              { reasoningEffort: 'xhigh' },
            ],
          },
          {
            model: 'gpt-5.4-pro',
            displayName: 'GPT-5.4 Pro',
            defaultReasoningEffort: 'high',
            supportedReasoningEfforts: [
              { reasoningEffort: 'persistent' },
              { reasoningEffort: 'low' },
              { reasoningEffort: 'high' },
            ],
          },
          {
            model: 'gpt-5.4-optin-only',
            displayName: 'GPT-5.4 OptIn',
            defaultReasoningEffort: 'persistent',
            supportedReasoningEfforts: [{ reasoningEffort: 'persistent' }],
          },
        ],
      },
    });
  }
});
`,
  );

  const upstream = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url?.includes('/responses')) {
      res.end(
        JSON.stringify({
          id: 'resp-1',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
        }),
      );
    } else {
      res.end(JSON.stringify({ id: 'cmpl-1', choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
    }
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const port = (upstream.address() as { port: number }).port;

  const claude = createClaude(processes, join(dir, 'claude-profiles'));
  const pi = createPi(processes, join(dir, 'pi-root'), async () => fakePi);
  const codex = createCodex(processes, join(dir, 'codex-profiles'), undefined, async () => fakeCodexCatalog);

  try {
    // Claude Opus with effort='persistent' -> clamped to 'max'
    await claude.run({
      connection: makeClaudeConnection(fakeClaude),
      credentials: { apiKey: 'sk-ant-test' },
      modelId: 'claude-opus-5',
      effort: 'persistent',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'deny' }),
    } as RuntimeInput);
    const opusCapture = JSON.parse(readFileSync(claudeArgCapture, 'utf8')) as { effort: string | null };
    assert.equal(opusCapture.effort, 'max');

    // Claude Haiku with effort='persistent' -> clamped to 'high'
    await claude.run({
      connection: makeClaudeConnection(fakeClaude),
      credentials: { apiKey: 'sk-ant-test' },
      modelId: 'claude-haiku-4-5',
      effort: 'persistent',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'deny' }),
    } as RuntimeInput);
    const haikuCapture = JSON.parse(readFileSync(claudeArgCapture, 'utf8')) as { effort: string | null };
    assert.equal(haikuCapture.effort, 'high');

    // Pi openai-responses with effort='persistent' -> clamped to 'xhigh'
    await pi.run({
      connection: {
        id: '11111111-1111-4111-8111-111111111111',
        version: 1,
        name: 'OpenAI Responses',
        kind: 'pi',
        presetId: 'openai-api',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        protocol: 'openai-responses',
        enabled: true,
        identityEpoch: 1,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
      },
      credentials: { apiKey: 'sk-test' },
      modelId: 'gpt-5.4',
      protocol: 'openai-responses',
      effort: 'persistent',
      sessionMode: 'new_ephemeral',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'deny' }),
    });
    const piResponsesCapture = JSON.parse(readFileSync(piCapturePath, 'utf8')) as { thinkingLevels: string[] };
    assert.deepEqual(piResponsesCapture.thinkingLevels, ['xhigh']);

    // Pi openai-chat with effort='persistent' -> clamped to 'high'
    await pi.run({
      connection: {
        id: '11111111-1111-4111-8111-111111111112',
        version: 1,
        name: 'DeepSeek Chat',
        kind: 'pi',
        presetId: 'deepseek',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        protocol: 'openai-chat',
        enabled: true,
        identityEpoch: 1,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
      },
      credentials: { apiKey: 'sk-test' },
      modelId: 'deepseek-reasoner',
      protocol: 'openai-chat',
      effort: 'persistent',
      sessionMode: 'new_ephemeral',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'deny' }),
    });
    const piChatCapture = JSON.parse(readFileSync(piCapturePath, 'utf8')) as { thinkingLevels: string[] };
    assert.deepEqual(piChatCapture.thinkingLevels, ['high']);

    // Codex catalog never places 'persistent' first as default effort.
    const inspected = await codex.inspectAccount!({
      id: 'c-codex-cat',
      version: 1,
      name: 'Codex Catalog',
      kind: 'codex',
      profileId: '33333333-3333-4333-8333-333333333333',
      executable: fakeCodexCatalog,
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    });
    const model = inspected.models.find((m) => m.modelId === 'gpt-5.4');
    assert.ok(model);
    assert.notEqual(model.efforts?.[0], 'persistent');
    assert.deepEqual(model.efforts, ['low', 'medium', 'high', 'xhigh', 'persistent']);
    assert.equal(model.defaultEffort, 'medium', 'server defaultReasoningEffort=persistent must fall back to medium');

    const proModel = inspected.models.find((m) => m.modelId === 'gpt-5.4-pro');
    assert.ok(proModel);
    assert.equal(
      proModel.defaultEffort,
      'high',
      'valid non-persistent server defaultReasoningEffort must be preserved',
    );

    const optInOnlyModel = inspected.models.find((m) => m.modelId === 'gpt-5.4-optin-only');
    assert.ok(optInOnlyModel);
    assert.equal(optInOnlyModel.defaultEffort, undefined, 'opt-in-only model must not select persistent by default');
  } finally {
    claude.close?.();
    await processes.close();
    upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pure helper boundaries: offline sandbox checks, post-compact anchors, and effort normalization/default exclusion', () => {
  const ws = '/tmp/tidehand-ws-unit';
  const baseProfile: ToolExecutionProfile = {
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
  };

  // Offline sandbox verification requires failIfUnavailable=true and empty allowedDomains.
  const macSandbox = buildClaudeSandboxSettings(baseProfile, { platform: 'darwin' });
  const linuxSandbox = buildClaudeSandboxSettings(baseProfile, { platform: 'linux' });
  assert.equal(isClaudeOfflineSandboxActive(macSandbox, baseProfile, 'darwin'), true);
  assert.equal(isClaudeOfflineSandboxActive(linuxSandbox, baseProfile, 'linux'), false);
  assert.equal(isClaudeOfflineSandboxActive(macSandbox, baseProfile, 'win32'), false);
  assert.equal(
    isClaudeOfflineSandboxActive(
      { ...macSandbox!, network: { allowedDomains: ['example.com'] } },
      baseProfile,
      'darwin',
    ),
    false,
  );
  assert.equal(isClaudeOfflineSandboxActive(macSandbox, { ...baseProfile, permissionPolicy: 'ask' }, 'darwin'), false);
  assert.equal(isClaudeOfflineSandboxActive(macSandbox, { ...baseProfile, planMode: true }, 'darwin'), false);
  assert.equal(isClaudeOfflineSandboxActive(macSandbox, { ...baseProfile, nonOwner: true }, 'darwin'), false);

  // Post-compact anchor preserves Plan Mode and systemPrompt fallback, and omits when no system context exists.
  assert.equal(buildClaudePostCompactContext({ executionProfile: baseProfile }), undefined);
  const planAnchor = buildClaudePostCompactContext({
    systemPrompt: 'Keep answers concise.',
    executionProfile: { ...baseProfile, planMode: true },
  });
  assert.ok(planAnchor);
  assert.match(planAnchor, /Plan Mode is active \(read-only\)/);
  assert.match(planAnchor, /Keep answers concise\./);
  assert.match(planAnchor, /same language/i);

  // Effort clamping boundaries on Claude, Pi, and Codex default exclusion.
  assert.equal(normalizeClaudeEffort('persistent', 'claude-opus-5'), 'max');
  assert.equal(normalizeClaudeEffort('persistent', 'claude-sonnet-5'), 'max');
  assert.equal(normalizeClaudeEffort('persistent', 'claude-haiku-4-5'), 'high');
  assert.equal(normalizeClaudeEffort('minimal', 'claude-opus-5'), 'low');
  assert.equal(normalizeClaudeEffort('none', 'claude-opus-5'), undefined);

  assert.equal(normalizePiEffort('persistent', 'openai-responses'), 'xhigh');
  assert.equal(normalizePiEffort('persistent', 'anthropic-messages'), 'xhigh');
  assert.equal(normalizePiEffort('persistent', 'openai-chat'), 'high');
  assert.equal(normalizePiEffort('persistent', 'google-generative-ai'), 'high');
  assert.equal(normalizePiEffort('none', 'openai-responses'), undefined);

  assert.deepEqual(
    parseCodexSupportedEfforts({
      supportedReasoningEfforts: [
        { reasoningEffort: 'persistent' },
        { reasoningEffort: 'medium' },
        { reasoningEffort: 'high' },
        { reasoningEffort: 'persistent' },
      ],
    }),
    ['medium', 'high', 'persistent'],
  );
  assert.equal(selectDefaultCodexEffort(['persistent', 'high', 'medium'], 'persistent'), 'medium');
  assert.equal(selectDefaultCodexEffort(['persistent', 'high'], 'high'), 'high');
  assert.equal(selectDefaultCodexEffort(['persistent'], 'persistent'), undefined);
});
