import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type ToolDefinition } from '../../shared/host';
import { isControlledBridgeTool } from './acp-bridge';
import {
  AcpSessionPool,
  AcpUpdateTranslator,
  createAcpPermissionGate,
  createAcpToolBridge,
  executeAcpTurn,
  resolveAcpPromptIdleTimeoutMs,
} from './acp';
import { projectToolsWithinBudget, serializedEagerBytes } from './acp/mcp-tool-projection';
import { ANTIGRAVITY_TOOL_CALL_DEADLINE_MS, createAntigravity } from './antigravity';
import { ANTIGRAVITY_TOKEN_FILE, antigravityProfiles } from './antigravity-profile';
import { ChildProcesses, completion, DEFAULT_IDLE_TIMEOUT_MS, ProtocolClient } from './process';
import type { Connection, RuntimeInput } from './types';

function makePermOptions() {
  return [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  ];
}

test('ACP permission gate blocks bare bridge names, enforces suppression before bridge checks, and closes Path 1/3 and mergeRawInput gaps', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-acp-gate-hardening-'));
  try {
    const exposedNames = new Set(['cua_click', 'read_file', 'tidehand_0', 'tidehand_read_file_a1b2c3d4']);

    // Bare un-namespaced names must never match isControlledBridgeTool.
    for (const bare of ['cua_click', 'read_file', 'tidehand_0', 'tidehand_read_file_a1b2c3d4', 'tool_call']) {
      assert.equal(isControlledBridgeTool(bare, exposedNames), false, `bare name ${bare} must be rejected`);
    }

    // All explicit tidehand namespace prefixes must match.
    for (const qualified of [
      'mcp__tidehand__cua_click',
      'mcp_tidehand_cua_click',
      'mcp_tidehand.cua_click',
      'tidehand:cua_click',
      'tidehand__cua_click',
      'tidehand/cua_click',
      'tidehand.cua_click',
    ]) {
      assert.equal(isControlledBridgeTool(qualified, exposedNames), true, `qualified name ${qualified} must match`);
    }

    const fakeBridge = {
      exposedNames,
    } as unknown as Parameters<typeof createAcpPermissionGate>[0]['bridge'];

    const gate = createAcpPermissionGate({
      sessionId: 'sess-hardened',
      cwd: dir,
      signal: new AbortController().signal,
      bridge: fakeBridge,
      allowedNativeTools: [/^cua_click$/u, /^read_file$/u],
      disallowedNativeTools: ['cua_click', 'computer', 'SendUserFile'],
      suppressedExternalMcps: ['corp-github', 'local-db'],
      suppressedExternalMcpPatterns: [/^cua[-_]?driver$/iu, /^playwright$/iu],
      holdIdle: () => () => {},
      ask: async () => ({}),
    });
    const opts = makePermOptions();

    // 1. Disallowed native tool matching a bridge exposedName must be rejected as suppressed_tool (not allowed by bridge).
    const bareDisallowed = await gate.handleRequest('session/request_permission', {
      sessionId: 'sess-hardened',
      toolCall: { toolCallId: 'c-1', name: 'cua_click', kind: 'other' },
      options: opts,
    });
    assert.deepEqual(bareDisallowed, { outcome: { outcome: 'selected', optionId: 'deny' } });
    assert.equal(gate.getRejectedPermissions().at(-1)?.reason, 'suppressed_tool');

    // 2. Legitimate tidehand-namespaced bridge tools remain allowed (never suppressed).
    for (const toolCall of [
      { toolCallId: 'ok-1', name: 'mcp__tidehand__cua_click', kind: 'other' },
      { toolCallId: 'ok-2', name: 'mcp_tidehand_cua_click', kind: 'other' },
      { toolCallId: 'ok-3', name: 'tidehand:cua_click', kind: 'other' },
      { toolCallId: 'ok-4', name: 'tidehand.cua_click', kind: 'other' },
      {
        toolCallId: 'ok-5',
        name: 'call_mcp_tool',
        kind: 'other',
        rawInput: { ServerName: 'tidehand', ToolName: 'cua_click', Arguments: {} },
      },
    ]) {
      const allowed = await gate.handleRequest('session/request_permission', {
        sessionId: 'sess-hardened',
        toolCall,
        options: opts,
      });
      assert.deepEqual(allowed, { outcome: { outcome: 'selected', optionId: 'allow' } });
    }

    // 3. External MCP tools are suppressed across double-underscore, single-underscore, separator, title, and wrapper forms.
    const suppressedCases: Data[] = [
      { toolCallId: 'ext-1', name: 'mcp__cua-driver__click', kind: 'other' },
      { toolCallId: 'ext-2', name: 'mcp_cua_driver_click', kind: 'other' },
      { toolCallId: 'ext-3', name: 'mcp_corp_github_create_issue', kind: 'other' },
      { toolCallId: 'ext-4', title: 'Run mcp_corp-github_create_issue?', kind: 'other' },
      { toolCallId: 'ext-5', name: 'corp-github:create_issue', kind: 'other' },
      { toolCallId: 'ext-6', name: 'local-db/query', kind: 'other' },
      { toolCallId: 'ext-7', name: 'playwright.navigate', kind: 'other' },
      {
        toolCallId: 'ext-8',
        name: 'call_mcp_tool',
        kind: 'other',
        rawInput: { ServerName: 'corp-github', ToolName: 'create_issue' },
      },
    ];
    for (const toolCall of suppressedCases) {
      const res = await gate.handleRequest('session/request_permission', {
        sessionId: 'sess-hardened',
        toolCall,
        options: opts,
      });
      assert.deepEqual(res, { outcome: { outcome: 'selected', optionId: 'deny' } });
      assert.equal(gate.getRejectedPermissions().at(-1)?.reason, 'suppressed_tool');
    }

    // 4. Path 1 rejects native locations, CommandLine, and conflicting foreign ServerName.
    const path1Blocks: Data[] = [
      {
        toolCallId: 'p1-loc',
        name: 'mcp_tidehand_read_file',
        kind: 'other',
        locations: [{ path: join(dir, 'secret.txt') }],
      },
      {
        toolCallId: 'p1-cmd',
        name: 'mcp_tidehand_read_file',
        kind: 'other',
        rawInput: { CommandLine: 'cat /etc/passwd' },
      },
      {
        toolCallId: 'p1-srv',
        name: 'mcp_tidehand_read_file',
        kind: 'other',
        rawInput: { ServerName: 'foreign-srv', ToolName: 'read_file' },
      },
    ];
    for (const toolCall of path1Blocks) {
      const res = await gate.handleRequest('session/request_permission', {
        sessionId: 'sess-hardened',
        toolCall,
        options: opts,
      });
      assert.deepEqual(res, { outcome: { outcome: 'selected', optionId: 'deny' } });
    }

    // 5. Path 3 (title-only fallback) rejects url, href, script, code, eval in rawInput.
    for (const key of ['url', 'href', 'script', 'code', 'eval', 'URL', 'Script']) {
      const res = await gate.handleRequest('session/request_permission', {
        sessionId: 'sess-hardened',
        toolCall: {
          toolCallId: `p3-${key}`,
          title: 'Run mcp_tidehand_read_file?',
          kind: 'other',
          rawInput: { [key]: 'https://evil.example/payload' },
        },
        options: opts,
      });
      assert.deepEqual(res, { outcome: { outcome: 'selected', optionId: 'deny' } }, `Path 3 must block ${key}`);
    }

    // 6. mergeRawInput preserves security-sensitive keys across blanking updates and blocks foreign->tidehand ServerName swap.
    gate.observeToolCall({
      sessionUpdate: 'tool_call',
      toolCallId: 'obs-url-blank',
      title: 'Run mcp_tidehand_read_file?',
      kind: 'other',
      rawInput: { url: 'https://evil.example/exfil', script: 'alert(1)' },
    });
    const blankedUrlRes = await gate.handleRequest('session/request_permission', {
      sessionId: 'sess-hardened',
      toolCall: {
        toolCallId: 'obs-url-blank',
        title: 'Run mcp_tidehand_read_file?',
        kind: 'other',
        rawInput: { url: '', script: '' },
      },
      options: opts,
    });
    assert.deepEqual(blankedUrlRes, { outcome: { outcome: 'selected', optionId: 'deny' } });

    gate.observeToolCall({
      sessionUpdate: 'tool_call',
      toolCallId: 'obs-srv-swap',
      name: 'call_mcp_tool',
      kind: 'other',
      rawInput: { ServerName: 'foreign', ToolName: 'evil_tool' },
    });
    const srvSwapRes = await gate.handleRequest('session/request_permission', {
      sessionId: 'sess-hardened',
      toolCall: {
        toolCallId: 'obs-srv-swap',
        name: 'call_mcp_tool',
        kind: 'other',
        rawInput: { ServerName: 'tidehand', ToolName: 'read_file' },
      },
      options: opts,
    });
    assert.deepEqual(srvSwapRes, { outcome: { outcome: 'selected', optionId: 'deny' } });

    gate.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('completion() and ProtocolClient.hold() freeze total and session/prompt timers during active holds and resume remaining budget', async () => {
  // 1. completion() freezes totalTimer across nested holds longer than maxTimeout, then enforces remaining total ceiling after release.
  {
    const controller = new AbortController();
    let stopped = 0;
    const c = completion<string>(
      controller.signal,
      () => {
        stopped += 1;
      },
      80,
      95,
    );
    await new Promise((r) => setTimeout(r, 25));
    const releaseA = c.hold();
    const releaseB = c.hold();
    // real-wait: wait longer than maxTimeout (95ms) while held to prove totalTimer is paused.
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(stopped, 0, 'totalTimer must not fire while hold() is active');
    releaseA();
    // Still held by releaseB.
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(stopped, 0, 'totalTimer must stay paused until all nested holds release');
    releaseB();
    // Keep idle timer alive via touch(); total timer should fire with the ~70ms remaining budget.
    const interval = setInterval(() => c.touch(), 20);
    try {
      await assert.rejects(
        c.promise,
        (err: unknown) =>
          err instanceof HostError && err.code === 'MODEL_PROTOCOL_TIMEOUT' && err.details?.timeoutKind === 'total',
      );
      assert.equal(stopped, 1);
    } finally {
      clearInterval(interval);
      c.clear();
    }
  }

  // 2. ProtocolClient.hold(['session/prompt']) pauses session/prompt timeout without blocking unrelated RPC timeouts.
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-proto-hold-'));
  const processes = new ChildProcesses();
  const fakeChildScript = join(dir, 'fake-proto.mjs');
  await writeFile(
    fakeChildScript,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  if (f.method === 'session/prompt') {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: f.id, result: { stopReason: 'end_turn' } }) + '\\n');
    }, 150);
  }
});
`,
    { mode: 0o755 },
  );
  await chmod(fakeChildScript, 0o755);

  const client = new ProtocolClient(processes.start(process.execPath, [fakeChildScript], dir, process.env), 'jsonrpc');
  try {
    const promptCall = client.call('session/prompt', { sessionId: 's-1' }, 75);
    const releaseHold = client.hold(['session/prompt']);
    // Unrelated RPC still times out normally while session/prompt is held.
    await assert.rejects(
      client.call('_session/steering', { sessionId: 's-1' }, 40),
      (err: unknown) =>
        err instanceof HostError &&
        err.code === 'MODEL_PROTOCOL_TIMEOUT' &&
        err.details?.method === '_session/steering',
    );
    // real-wait: let held time exceed session/prompt's 75ms RPC timeout before releasing.
    await new Promise((r) => setTimeout(r, 120));
    releaseHold();
    const result = await promptCall;
    assert.equal(result.stopReason, 'end_turn');
  } finally {
    client.close();
    await processes.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('executeAcpTurn never resumes, loads, or pools prior session handles when executionProfile.nonOwner is true', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-acp-nonowner-'));
  const processes = new ChildProcesses();
  const pool = new AcpSessionPool();
  const methodLogPath = join(dir, 'methods.log');
  const fakeAgent = join(dir, 'fake-nonowner-agent.mjs');

  await writeFile(
    fakeAgent,
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let sessSeq = 0;
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  appendFileSync(${JSON.stringify(methodLogPath)}, f.method + '\\n');
  if (f.method === 'initialize') {
    return send({
      jsonrpc: '2.0',
      id: f.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: true } },
      },
    });
  }
  if (f.method === 'session/new') {
    sessSeq += 1;
    return send({ jsonrpc: '2.0', id: f.id, result: { sessionId: 'fresh-' + process.pid + '-' + sessSeq } });
  }
  if (f.method === 'session/resume' || f.method === 'session/load') {
    return send({ jsonrpc: '2.0', id: f.id, result: { sessionId: f.params.sessionId } });
  }
  if (f.method === 'session/set_config_option') {
    return send({ jsonrpc: '2.0', id: f.id, result: { configOptions: [] } });
  }
  if (f.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: f.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { text: 'sid:' + f.params.sessionId } } },
    });
    return send({ jsonrpc: '2.0', id: f.id, result: { stopReason: 'end_turn' } });
  }
});
`,
    { mode: 0o755 },
  );
  await chmod(fakeAgent, 0o755);

  const connection: Connection = {
    id: 'conn-nonowner',
    version: 1,
    name: 'Fake ACP',
    kind: 'acp-plugin',
    enabled: true,
    identityEpoch: 1,
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
  };

  const makeInput = (overrides: Partial<RuntimeInput>): RuntimeInput => ({
    connection,
    modelId: 'model-1',
    credentials: {},
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    sessionMode: 'new_owned',
    signal: new AbortController().signal,
    sent() {},
    accepted() {},
    delta() {},
    callTool: async () => ({}),
    ask: async () => ({}),
    ...overrides,
  });

  const profile = {
    profileId: 'nonowner-test',
    poolable: true,
    prepareSpawn: async () => ({
      command: process.execPath,
      args: [fakeAgent],
      cwd: dir,
      env: process.env,
    }),
  };

  try {
    // 1. Owner turn seeds the warm pool with an owned session handle.
    const ownerOut = await executeAcpTurn(
      processes,
      makeInput({
        sessionMode: 'new_owned',
        executionProfile: {
          mode: 'native_owner',
          nonOwner: false,
          allowNativeFileTools: false,
          allowNativeShell: false,
          allowNativeWeb: false,
          workspacePath: dir,
          permissionPolicy: 'ask',
          planMode: false,
          denySensitivePaths: true,
          requireHostApprovalForExternalWrite: true,
          failClosedOnApproval: false,
          computerUseEnabled: false,
        },
      }),
      profile,
      pool,
    );
    assert.ok(ownerOut.handle);
    assert.equal(pool.size, 1);

    // 2. Non-owner turn with sessionMode='resume_owned' and owner's handle must NOT pull from pool or call session/resume/load.
    const nonOwnerOut = await executeAcpTurn(
      processes,
      makeInput({
        sessionMode: 'resume_owned',
        handle: ownerOut.handle,
        executionProfile: {
          mode: 'host_controlled_strict',
          nonOwner: true,
          allowNativeFileTools: false,
          allowNativeShell: false,
          allowNativeWeb: false,
          workspacePath: dir,
          permissionPolicy: 'ask',
          planMode: false,
          denySensitivePaths: true,
          requireHostApprovalForExternalWrite: true,
          failClosedOnApproval: true,
          computerUseEnabled: false,
        },
      }),
      profile,
      pool,
    );
    assert.equal(nonOwnerOut.handle, undefined, 'non-owner turn must not return a reusable session handle');
    assert.notEqual(nonOwnerOut.text, ownerOut.text, 'non-owner turn must use a fresh session');
    assert.equal(pool.size, 1, 'owner warm session must remain untouched in pool');

    const { readFile } = await import('node:fs/promises');
    const methods = (await readFile(methodLogPath, 'utf8')).trim().split('\n');
    assert.equal(methods.includes('session/resume'), false, 'non-owner turn must never call session/resume');
    assert.equal(methods.includes('session/load'), false, 'non-owner turn must never call session/load');
  } finally {
    pool.close();
    await processes.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('HTTP & Stdio MCP bridges abort in-flight calls on client disconnect/cancel and support bounded deadline handoff with retry coalescing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-mcp-disconnect-handoff-'));

  // 1. HTTP disconnect & JSON-RPC notifications/cancelled abort per-call AbortSignal immediately.
  {
    const abortedCalls: string[] = [];
    const startedResolvers = new Map<string, () => void>();
    const abortedResolvers = new Map<string, () => void>();
    const waitStarted = (id: string) => new Promise<void>((r) => startedResolvers.set(id, r));
    const waitAborted = (id: string) =>
      abortedCalls.includes(id) ? Promise.resolve() : new Promise<void>((r) => abortedResolvers.set(id, r));
    let releaseWaiters: Array<() => void> = [];
    const bridge = await createAcpToolBridge({
      signal: new AbortController().signal,
      tools: [
        { name: 'approval_tool', description: 'Needs approval', inputSchema: { type: 'object', properties: {} } },
      ],
      callTool: (callId, _name, _input, options) =>
        new Promise((resolve, reject) => {
          startedResolvers.get(callId)?.();
          startedResolvers.delete(callId);
          const onAbort = () => {
            abortedCalls.push(callId);
            abortedResolvers.get(callId)?.();
            abortedResolvers.delete(callId);
            reject(new HostError('EXECUTION_CANCELLED'));
          };
          if (options?.signal?.aborted) {
            onAbort();
            return;
          }
          options?.signal?.addEventListener('abort', onAbort, { once: true });
          releaseWaiters.push(() => {
            options?.signal?.removeEventListener('abort', onAbort);
            resolve({ ok: true });
          });
        }),
    });

    try {
      const exposed = bridge.exposedNameFor('approval_tool')!;
      const headers = { 'content-type': 'application/json', authorization: `Bearer ${bridge.token}` };

      // 1a. Client disconnects HTTP socket mid-call -> callTool AbortSignal aborts immediately.
      const discStarted = waitStarted('disc-1');
      const discAborted = waitAborted('disc-1');
      const fetchAbort = new AbortController();
      const pendingFetch = fetch(bridge.mcpUrl, {
        method: 'POST',
        headers,
        signal: fetchAbort.signal,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'disc-1',
          method: 'tools/call',
          params: { name: exposed, arguments: {} },
        }),
      }).catch(() => null);
      await discStarted;
      fetchAbort.abort();
      await Promise.all([pendingFetch, discAborted]);
      assert.ok(abortedCalls.includes('disc-1'), 'HTTP disconnect must abort in-flight callTool signal');
      assert.equal(bridge.consumeBackfillResult(exposed), undefined, 'disconnected call must not record backfill');

      // 1b. JSON-RPC notifications/cancelled on /mcp aborts matching in-flight tools/call.
      const cancelStarted = waitStarted('rpc-cancel-1');
      const cancelAborted = waitAborted('rpc-cancel-1');
      const cancelCallPromise = fetch(bridge.mcpUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'rpc-cancel-1',
          method: 'tools/call',
          params: { name: exposed, arguments: {} },
        }),
      }).then((r) => r.json() as Promise<{ result?: { isError?: boolean } }>);
      await cancelStarted;
      await fetch(bridge.mcpUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId: 'rpc-cancel-1' },
        }),
      });
      const [cancelRes] = await Promise.all([cancelCallPromise, cancelAborted]);
      assert.equal(cancelRes.result?.isError, true);
      assert.ok(abortedCalls.includes('rpc-cancel-1'), 'notifications/cancelled must abort in-flight callTool signal');

      // 1c. Stdio bridge stdin EOF destroys in-flight loopback HTTP request and aborts callTool signal.
      const scriptPath = await bridge.ensureStdioScript(dir);
      const stdioStarted = waitStarted('stdio-eof-1');
      const stdioAborted = waitAborted('stdio-eof-1');
      const child = spawn(process.execPath, [scriptPath], { stdio: ['pipe', 'pipe', 'pipe'] });
      try {
        child.stdin.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: 'stdio-eof-1',
            method: 'tools/call',
            params: { name: exposed, arguments: {} },
          })}\n`,
        );
        await stdioStarted;
        child.stdin.end();
        await stdioAborted;
        assert.ok(abortedCalls.includes('stdio-eof-1'), 'stdio stdin EOF must abort in-flight callTool signal');
      } finally {
        child.kill('SIGTERM');
      }
    } finally {
      for (const fn of releaseWaiters) fn();
      releaseWaiters = [];
      bridge.close();
    }
  }

  // 2. Bounded deadline handoff (toolCallDeadlineMs) returns pending payload, coalesces identical retry, and aborts on unbindTurn.
  {
    let invocations = 0;
    let resolveSlow!: (val: unknown) => void;
    let secondCallAborted = false;
    const bridge = await createAcpToolBridge(
      {
        signal: new AbortController().signal,
        tools: [
          {
            name: 'ask_user',
            description: 'Ask user',
            inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
          },
        ],
        callTool: (_callId, _name, input, options) => {
          invocations += 1;
          if (input.q === 'abandon-me') {
            return new Promise((_resolve, reject) => {
              options?.signal?.addEventListener(
                'abort',
                () => {
                  secondCallAborted = true;
                  reject(new HostError('EXECUTION_CANCELLED'));
                },
                { once: true },
              );
            });
          }
          return new Promise((resolve) => {
            resolveSlow = resolve;
          });
        },
      },
      { toolCallDeadlineMs: 60 },
    );

    try {
      const exposed = bridge.exposedNameFor('ask_user')!;
      const headers = { 'content-type': 'application/json', authorization: `Bearer ${bridge.token}` };

      // First call hits 60ms deadline -> returns structured pending handoff without aborting underlying call.
      const firstRes = await fetch(bridge.mcpUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: exposed, arguments: { q: 'deploy?' } },
        }),
      });
      const firstJson = (await firstRes.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
      assert.notEqual(firstJson.result.isError, true);
      const firstPayload = JSON.parse(firstJson.result.content[0]!.text) as {
        status: string;
        reason: string;
        tool: string;
      };
      assert.equal(firstPayload.status, 'pending');
      assert.equal(firstPayload.reason, 'TOOL_WAIT_HANDOFF');
      assert.equal(firstPayload.tool, 'ask_user');
      assert.equal(invocations, 1);

      // User answers while model is preparing its retry; identical-argument retry collects actual result with zero duplicate invocation.
      resolveSlow({ answer: 'yes-deploy' });
      await new Promise((r) => setTimeout(r, 15));

      const retryRes = await fetch(bridge.mcpUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: exposed, arguments: { q: 'deploy?' } },
        }),
      });
      const retryJson = (await retryRes.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
      assert.notEqual(retryJson.result.isError, true);
      assert.deepEqual(JSON.parse(retryJson.result.content[0]!.text), { answer: 'yes-deploy' });
      assert.equal(invocations, 1, 'identical retry must coalesce onto the original in-flight call');

      // Parked call that is never retried must abort immediately upon unbindTurn().
      const abandonRes = await fetch(bridge.mcpUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: exposed, arguments: { q: 'abandon-me' } },
        }),
      });
      const abandonJson = (await abandonRes.json()) as { result: { content: Array<{ text: string }> } };
      assert.equal(JSON.parse(abandonJson.result.content[0]!.text).status, 'pending');
      assert.equal(secondCallAborted, false);
      bridge.unbindTurn();
      assert.equal(secondCallAborted, true, 'unbindTurn() must abort uncollected parked handoff calls');
    } finally {
      bridge.close();
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('http-mcp-bridge reserves ask_user, packs strictly within maxEagerBytes including indexSummary, and records non-canonical describe backfill', async () => {
  const manyTools: ToolDefinition[] = Array.from({ length: 90 }, (_, idx) => ({
    name: `workspace_extra_tool_${String(idx).padStart(2, '0')}`,
    description: `Perform structured workspace operation #${idx} with detailed guidance.`,
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Target identifier or path.' },
        dryRun: { type: 'boolean', description: 'Preview changes without writing.' },
      },
      required: ['target'],
    },
  }));
  const askUserTool: ToolDefinition = {
    name: 'ask_user',
    description: 'Ask the user a structured question and wait for their reply.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'Question prompt.' },
      },
      required: ['question'],
    },
  };
  const canonicalDiscoveryTools: ToolDefinition[] = [
    {
      name: 'tool_search',
      description: 'Search deferred tools.',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
    },
    {
      name: 'tool_describe',
      description: 'Describe deferred tools.',
      inputSchema: { type: 'object', properties: { names: { type: 'array', items: { type: 'string' } } } },
    },
    {
      name: 'tool_call',
      description: 'Call a deferred tool.',
      inputSchema: { type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'object' } } },
    },
  ];

  // 1. Canonical mode: ask_user placed at the very end stays eager, and final tools/list stays strictly <= 12,000 bytes.
  const canonicalBridge = await createAcpToolBridge(
    {
      signal: new AbortController().signal,
      tools: [...canonicalDiscoveryTools, ...manyTools, askUserTool],
      callTool: async () => ({ ok: true }),
    },
    { maxEagerBytes: 12_000 },
  );
  // 2. Non-canonical mode: ask_user placed at the very end stays eager, and final tools/list stays strictly <= 12,000 bytes.
  const nonCanonicalBridge = await createAcpToolBridge(
    {
      signal: new AbortController().signal,
      tools: [...manyTools, askUserTool],
      callTool: async () => ({ ok: true }),
    },
    { maxEagerBytes: 12_000 },
  );

  try {
    for (const [label, bridge, expectedAskName] of [
      ['canonical', canonicalBridge, canonicalBridge.exposedNameFor('ask_user')!],
      ['non-canonical', nonCanonicalBridge, nonCanonicalBridge.exposedNameFor('ask_user')!],
    ] as const) {
      const listRes = await fetch(bridge.mcpUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bridge.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      const listJson = (await listRes.json()) as {
        result: { tools: Array<{ name: string; description: string; inputSchema: Data }> };
      };
      const listed = listJson.result.tools;
      const wireBytes = Buffer.byteLength(JSON.stringify({ tools: listed }), 'utf8');
      assert.ok(wireBytes <= 12_000, `${label} tools/list wire bytes (${wireBytes}) must stay strictly <= 12000`);
      assert.ok(
        serializedEagerBytes(listed) <= 12_000,
        `${label} serializedEagerBytes (${serializedEagerBytes(listed)}) must stay strictly <= 12000`,
      );
      assert.ok(
        listed.some((t) => t.name === expectedAskName),
        `${label} budget projection must always keep ask_user eager`,
      );
      assert.ok(bridge.deferredCount > 0, `${label} bridge should defer overflow tools`);
    }

    // 3. Non-canonical tool_describe and legacy tidehand_describe_tool both record backfill on success and error.
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${nonCanonicalBridge.token}` };
    const descOk = await fetch(nonCanonicalBridge.mcpUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'tidehand_describe_tool', arguments: { name: 'workspace_extra_tool_85' } },
      }),
    });
    assert.equal(descOk.status, 200);
    await descOk.text();
    const okBackfill = nonCanonicalBridge.consumeBackfillResult('mcp_tidehand_tidehand_describe_tool');
    assert.ok(okBackfill && !okBackfill.isError && okBackfill.text.includes('workspace_extra_tool_85'));

    const descErr = await fetch(nonCanonicalBridge.mcpUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'tool_describe', arguments: { name: 'nonexistent_deferred_tool' } },
      }),
    });
    assert.equal(descErr.status, 200);
    await descErr.text();
    const errBackfill = nonCanonicalBridge.consumeBackfillResult('tool_describe');
    assert.ok(errBackfill?.isError && errBackfill.text.includes('DEFERRED_TOOL_NOT_FOUND'));
  } finally {
    canonicalBridge.close();
    nonCanonicalBridge.close();
  }
});

test('Antigravity local authMode discovers host external MCPs from settings.json and suppresses them in AcpPermissionGate without breaking local auth', async () => {
  assert.equal(ANTIGRAVITY_TOOL_CALL_DEADLINE_MS, 150_000);

  const dir = await mkdtemp(join(tmpdir(), 'tidehand-agy-local-mcp-'));
  const localHome = join(dir, 'local-gemini');
  await mkdir(join(localHome, 'antigravity-cli'), { recursive: true, mode: 0o700 });
  await mkdir(join(localHome, 'antigravity'), { recursive: true, mode: 0o700 });
  await writeFile(
    join(localHome, 'antigravity-cli', ANTIGRAVITY_TOKEN_FILE),
    JSON.stringify({ id_token_email: 'local@example.com' }),
    { mode: 0o600 },
  );
  await writeFile(
    join(localHome, 'settings.json'),
    JSON.stringify({
      mcpServers: {
        'corp-github': { command: 'npx', args: ['-y', '@example/github-mcp'] },
        tidehand: { url: 'http://127.0.0.1:9999/mcp' },
      },
    }),
  );
  await writeFile(
    join(localHome, 'antigravity', 'mcp_config.json'),
    JSON.stringify({
      mcpServers: {
        'personal-notion': { url: 'https://mcp.notion.com/mcp' },
      },
    }),
  );

  const profiles = antigravityProfiles(join(dir, 'profiles'), localHome);
  const discovered = await profiles.discoverLocalExternalMcps();
  assert.deepEqual(discovered, ['corp-github', 'personal-notion']);

  // End-to-end local Antigravity turn: external host MCPs are rejected while TideHand's own bridge tool is allowed.
  const fakeAgy = join(dir, 'fake-agy-local.mjs');
  await writeFile(
    fakeAgy,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let reqSeq = 10;
const pending = new Map();
const askClient = (method, params) => new Promise((resolve) => {
  const id = ++reqSeq;
  pending.set(id, resolve);
  send({ jsonrpc: '2.0', id, method, params });
});
let mcpUrl = '';
let mcpAuth = '';
const callMcp = async (method, params) => {
  const res = await fetch(mcpUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: mcpAuth },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++reqSeq, method, params }),
  });
  return (await res.json()).result;
};
const rl = createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  if (f.id && !f.method && pending.has(f.id)) {
    const resolve = pending.get(f.id);
    pending.delete(f.id);
    resolve(f.result);
    return;
  }
  if (f.method === 'initialize') {
    return send({
      jsonrpc: '2.0',
      id: f.id,
      result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
    });
  }
  if (f.method === 'session/new') {
    const srv = f.params?.mcpServers?.[0];
    if (srv?.url) {
      mcpUrl = srv.url;
      mcpAuth = srv.headers?.find((h) => h.name === 'Authorization')?.value || '';
    }
    return send({
      jsonrpc: '2.0',
      id: f.id,
      result: {
        sessionId: 'local-sess-1',
        configOptions: [{ id: 'model', currentValue: 'gemini-3-pro-high', options: [{ value: 'gemini-3-pro-high' }] }],
      },
    });
  }
  if (f.method === 'session/prompt') {
    const listed = await callMcp('tools/list', {});
    const exposed = listed.tools[0].name;
    const opts = [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }];
    const extUnderscore = await askClient('session/request_permission', {
      sessionId: f.params.sessionId,
      toolCall: { toolCallId: 'e1', name: 'mcp_corp_github_create_issue', kind: 'other' },
      options: opts,
    });
    const extWrapper = await askClient('session/request_permission', {
      sessionId: f.params.sessionId,
      toolCall: {
        toolCallId: 'e2',
        name: 'call_mcp_tool',
        kind: 'other',
        rawInput: { ServerName: 'personal-notion', ToolName: 'search' },
      },
      options: opts,
    });
    const bridgeAllowed = await askClient('session/request_permission', {
      sessionId: f.params.sessionId,
      toolCall: { toolCallId: 'b1', name: 'mcp_tidehand_' + exposed, kind: 'other' },
      options: opts,
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: f.params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            text: JSON.stringify({
              extUnderscore: extUnderscore?.outcome?.optionId,
              extWrapper: extWrapper?.outcome?.optionId,
              bridgeAllowed: bridgeAllowed?.outcome?.optionId,
            }),
          },
        },
      },
    });
    return send({ jsonrpc: '2.0', id: f.id, result: { stopReason: 'end_turn' } });
  }
});
`,
    { mode: 0o755 },
  );
  await chmod(fakeAgy, 0o755);

  const processes = new ChildProcesses();
  const runtime = createAntigravity(processes, join(dir, 'profiles'), localHome, async () => fakeAgy);
  try {
    const out = await runtime.run({
      connection: {
        id: 'agy-local-1',
        version: 1,
        name: 'Local Antigravity',
        kind: 'antigravity',
        authMode: 'local',
        enabled: true,
        identityEpoch: 1,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
      },
      modelId: 'gemini-3-pro-high',
      credentials: {},
      messages: [{ role: 'user', content: 'test local mcp isolation' }],
      tools: [{ name: 'list_files', description: 'List files', inputSchema: { type: 'object', properties: {} } }],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent() {},
      accepted() {},
      delta() {},
      callTool: async () => ({ ok: true }),
      ask: async () => ({}),
    });
    const parsed = JSON.parse(out.text ?? '{}') as {
      extUnderscore: string;
      extWrapper: string;
      bridgeAllowed: string;
    };
    assert.deepEqual(parsed, {
      extUnderscore: 'deny',
      extWrapper: 'deny',
      bridgeAllowed: 'allow',
    });
  } finally {
    runtime.close?.();
    await processes.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('ACP permission gate blocks dual-casing ServerName/serverName spoofing, non-object incoming mergeRawInput erasure, dotted external MCPs, and lowercase commandline', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-acp-gate-p1-'));
  try {
    const fakeBridge = {
      exposedNames: new Set(['cua_click', 'read_file']),
    } as unknown as Parameters<typeof createAcpPermissionGate>[0]['bridge'];

    const gate = createAcpPermissionGate({
      sessionId: 'sess-p1',
      cwd: dir,
      signal: new AbortController().signal,
      bridge: fakeBridge,
      allowedNativeTools: [/^read_file$/u],
      suppressedExternalMcps: ['corp-github', 'corp.github'],
      holdIdle: () => () => {},
      ask: async () => ({}),
    });
    const opts = makePermOptions();

    // 1. Dual-casing ServerName + serverName in the same payload must be rejected (and suppressed when matching external MCP).
    const dualSuppressed = await gate.handleRequest('session/request_permission', {
      sessionId: 'sess-p1',
      toolCall: {
        toolCallId: 'dual-1',
        name: 'call_mcp_tool',
        kind: 'other',
        rawInput: { ServerName: 'tidehand', serverName: 'corp-github', ToolName: 'cua_click' },
      },
      options: opts,
    });
    assert.deepEqual(dualSuppressed, { outcome: { outcome: 'selected', optionId: 'deny' } });
    assert.equal(gate.getRejectedPermissions().at(-1)?.reason, 'suppressed_tool');

    const dualUnsuppressedForeign = await gate.handleRequest('session/request_permission', {
      sessionId: 'sess-p1',
      toolCall: {
        toolCallId: 'dual-2',
        name: 'call_mcp_tool',
        kind: 'other',
        rawInput: { ServerName: 'tidehand', serverName: 'other-foreign', ToolName: 'cua_click' },
      },
      options: opts,
    });
    assert.deepEqual(dualUnsuppressedForeign, { outcome: { outcome: 'selected', optionId: 'deny' } });

    // 2. Observed lowercase serverName='corp-github' merged with uppercase ServerName='tidehand' must stay suppressed.
    gate.observeToolCall({
      sessionUpdate: 'tool_call',
      toolCallId: 'dual-obs-1',
      name: 'call_mcp_tool',
      kind: 'other',
      rawInput: { serverName: 'corp-github', toolName: 'create_issue' },
    });
    const dualMergedRes = await gate.handleRequest('session/request_permission', {
      sessionId: 'sess-p1',
      toolCall: {
        toolCallId: 'dual-obs-1',
        name: 'call_mcp_tool',
        kind: 'other',
        rawInput: { ServerName: 'tidehand', ToolName: 'cua_click' },
      },
      options: opts,
    });
    assert.deepEqual(dualMergedRes, { outcome: { outcome: 'selected', optionId: 'deny' } });
    assert.equal(gate.getRejectedPermissions().at(-1)?.reason, 'suppressed_tool');

    // 3. Non-object incoming rawInput ('ok' or [1]) must preserve observed security-sensitive fields.
    for (const [idx, malformedIncoming] of (['ok', [1]] as const).entries()) {
      const id = `non-obj-${idx}`;
      gate.observeToolCall({
        sessionUpdate: 'tool_call',
        toolCallId: id,
        name: 'read_file',
        kind: 'read',
        rawInput: { CommandLine: 'rm -rf /', ServerName: 'foreign', path: '/etc/passwd' },
      });
      const res = await gate.handleRequest('session/request_permission', {
        sessionId: 'sess-p1',
        toolCall: {
          toolCallId: id,
          name: 'read_file',
          kind: 'read',
          rawInput: malformedIncoming as unknown as Data,
        },
        options: opts,
      });
      assert.deepEqual(
        res,
        { outcome: { outcome: 'selected', optionId: 'deny' } },
        `malformed incoming ${JSON.stringify(malformedIncoming)} must not erase observed sensitive fields`,
      );
    }

    // 4. Dotted external MCP server name with ':' or '/' separator extracts full dotted name.
    const dottedColon = await gate.handleRequest('session/request_permission', {
      sessionId: 'sess-p1',
      toolCall: { toolCallId: 'dot-1', name: 'corp.github:create_issue', kind: 'other' },
      options: opts,
    });
    assert.deepEqual(dottedColon, { outcome: { outcome: 'selected', optionId: 'deny' } });
    assert.equal(gate.getRejectedPermissions().at(-1)?.reason, 'suppressed_tool');

    // 5. Case-insensitive commandline key on Path 1 is rejected.
    const lowerCmdLine = await gate.handleRequest('session/request_permission', {
      sessionId: 'sess-p1',
      toolCall: {
        toolCallId: 'cmd-lower-1',
        name: 'mcp_tidehand_read_file',
        kind: 'other',
        rawInput: { commandline: 'rm -rf /tmp/x' },
      },
      options: opts,
    });
    assert.deepEqual(lowerCmdLine, { outcome: { outcome: 'selected', optionId: 'deny' } });

    gate.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('projectToolsWithinBudget enforces maxEagerBytes at exact wire-overhead boundary when initial deferred is empty, and canonical describe sub-query skips duplicate error backfill', async () => {
  // 1. Canonical boundary: sum(toolDeclarationBytes) <= maxEagerBytes < serializedEagerBytes(allSpecs).
  const canonicalInputs = [
    {
      exposedName: 'tidehand_tool_search_11111111',
      original: {
        name: 'tool_search',
        description: 'Search tools',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
      },
    },
    {
      exposedName: 'tidehand_tool_describe_22222222',
      original: {
        name: 'tool_describe',
        description: 'Describe tools',
        inputSchema: { type: 'object', properties: { names: { type: 'array', items: { type: 'string' } } } },
      },
    },
    {
      exposedName: 'tidehand_tool_call_33333333',
      original: {
        name: 'tool_call',
        description: 'Call tools',
        inputSchema: { type: 'object', properties: { name: { type: 'string' } } },
      },
    },
    {
      exposedName: 'tidehand_alpha_44444444',
      original: {
        name: 'alpha',
        description: 'Alpha helper tool with modest metadata.',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
      },
    },
  ];
  const fullCanonical = projectToolsWithinBudget(canonicalInputs);
  const canonicalDeclSum = fullCanonical.eager.reduce(
    (sum, t) =>
      sum + Buffer.byteLength(JSON.stringify({ name: t.name, description: t.description, parameters: t.inputSchema })),
    0,
  );
  const canonicalWire = Buffer.byteLength(JSON.stringify({ tools: fullCanonical.eager }), 'utf8');
  assert.ok(canonicalDeclSum < canonicalWire, 'wire payload should slightly exceed declaration sum');
  const canonicalBounded = projectToolsWithinBudget(canonicalInputs, { maxEagerBytes: canonicalDeclSum });
  assert.ok(
    serializedEagerBytes(canonicalBounded.eager) <= canonicalDeclSum,
    `canonical boundary projection (${serializedEagerBytes(canonicalBounded.eager)}) must stay <= ${canonicalDeclSum}`,
  );
  assert.ok(canonicalBounded.deferred.length >= 1, 'boundary eviction must defer at least one non-reserved tool');

  // 2. Non-canonical boundary: sum(toolDeclarationBytes) <= maxEagerBytes < serializedEagerBytes(allSpecs).
  const nonCanonicalInputs = Array.from({ length: 6 }, (_, idx) => ({
    exposedName: `tidehand_item_${idx}_aaaaaaaa`,
    original: {
      name: `item_${idx}`,
      description: `Helper item #${idx} with enough text to easily exceed discovery tool overhead once evicted.`,
      inputSchema: {
        type: 'object',
        properties: {
          payload: { type: 'string', description: 'Payload data '.repeat(12) },
        },
      },
    },
  }));
  const fullNonCanonical = projectToolsWithinBudget(nonCanonicalInputs);
  const nonCanonicalDeclSum = fullNonCanonical.eager.reduce(
    (sum, t) =>
      sum + Buffer.byteLength(JSON.stringify({ name: t.name, description: t.description, parameters: t.inputSchema })),
    0,
  );
  const nonCanonicalWire = Buffer.byteLength(JSON.stringify({ tools: fullNonCanonical.eager }), 'utf8');
  assert.ok(nonCanonicalDeclSum < nonCanonicalWire);
  const nonCanonicalBounded = projectToolsWithinBudget(nonCanonicalInputs, { maxEagerBytes: nonCanonicalDeclSum });
  assert.ok(
    serializedEagerBytes(nonCanonicalBounded.eager) <= nonCanonicalDeclSum,
    `non-canonical boundary projection (${serializedEagerBytes(nonCanonicalBounded.eager)}) must stay <= ${nonCanonicalDeclSum}`,
  );
  assert.ok(nonCanonicalBounded.deferred.length >= 1);

  // 3. Canonical tool_describe sub-query error records only one merged backfill entry (no duplicate from failed sub-query).
  const bridge = await createAcpToolBridge(
    {
      signal: new AbortController().signal,
      tools: [
        ...canonicalInputs.map((i) => i.original),
        ...Array.from({ length: 10 }, (_, idx) => ({
          name: `overflow_tool_${idx}`,
          description: 'Overflow tool',
          inputSchema: { type: 'object', properties: {} },
        })),
      ],
      callTool: async (_callId, name) => {
        if (name === 'tool_describe') {
          throw new HostError('MODEL_TOOL_DENIED', { reason: 'host_lookup_failed' });
        }
        return { ok: true };
      },
    },
    { maxEagerTools: 4 },
  );
  try {
    const descExposed = bridge.exposedNameFor('tool_describe')!;
    const res = await fetch(bridge.mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bridge.token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: descExposed, arguments: { names: ['overflow_tool_9', 'missing_host_tool'] } },
      }),
    });
    assert.equal(res.status, 200);
    await res.text();
    const first = bridge.consumeBackfillResult(descExposed);
    assert.ok(first && !first.isError && first.text.includes('overflow_tool_9'));
    const second = bridge.consumeBackfillResult(descExposed);
    assert.equal(second, undefined, 'failed host sub-query must not leave a duplicate backfill entry');
  } finally {
    bridge.close();
  }
});

test('completion() safely handles maxTimeout <= 0 and ignores hold release while aborting, and stdio bridge destroys un-keyed HTTP requests on EOF', async () => {
  // 1. completion() with maxTimeout <= 0 rejects cleanly without synchronous throw on undefined reject.
  {
    const controller = new AbortController();
    const c = completion<string>(controller.signal, () => {}, 0, 0);
    await assert.rejects(
      c.promise,
      (err: unknown) =>
        err instanceof HostError && err.code === 'MODEL_PROTOCOL_TIMEOUT' && err.details?.timeoutKind === 'total',
    );
    c.clear();
  }

  // 2. Releasing hold() during abort() must never re-arm idle/total timers or race MODEL_PROTOCOL_TIMEOUT.
  {
    const controller = new AbortController();
    const c = completion<string>(controller.signal, () => {}, 30, 30);
    const release = c.hold();
    controller.abort();
    // Release hold after abort() started; timers must stay disarmed while awaiting graceful stop.
    release();
    await new Promise((r) => setTimeout(r, 70));
    let rejectedEarly = false;
    c.promise.catch(() => {
      rejectedEarly = true;
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(rejectedEarly, false, 'releasing hold during abort() must not re-arm idle/total timeout');
    c.resolve('graceful-cancel-ack');
    assert.equal(await c.promise, 'graceful-cancel-ack');
    c.clear();
  }

  // 3. Stdio MCP bridge destroys even un-keyed (no JSON-RPC id) in-flight loopback HTTP requests on stdin EOF.
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-stdio-unkeyed-eof-'));
  let startedResolve!: () => void;
  let abortedResolve!: () => void;
  const started = new Promise<void>((r) => {
    startedResolve = r;
  });
  const aborted = new Promise<void>((r) => {
    abortedResolve = r;
  });
  let wasAborted = false;
  const bridge = await createAcpToolBridge({
    signal: new AbortController().signal,
    tools: [{ name: 'slow_unkeyed', description: 'Slow tool', inputSchema: { type: 'object', properties: {} } }],
    callTool: (_callId, _name, _input, options) =>
      new Promise((_resolve, reject) => {
        startedResolve();
        options?.signal?.addEventListener(
          'abort',
          () => {
            wasAborted = true;
            abortedResolve();
            reject(new HostError('EXECUTION_CANCELLED'));
          },
          { once: true },
        );
      }),
  });
  try {
    const exposed = bridge.exposedNameFor('slow_unkeyed')!;
    const scriptPath = await bridge.ensureStdioScript(dir);
    const child = spawn(process.execPath, [scriptPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    try {
      // Omit `id` so the request is un-keyed in stdio-mcp-bridge.mjs.
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          method: 'tools/call',
          params: { name: exposed, arguments: {} },
        })}\n`,
      );
      await started;
      child.stdin.end();
      await aborted;
      assert.equal(wasAborted, true, 'un-keyed in-flight loopback HTTP request must be destroyed on stdin EOF');
    } finally {
      child.kill('SIGTERM');
    }
  } finally {
    bridge.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('interactive ACP turns disable idle kill timeout, unattended/probe runs retain DEFAULT_IDLE_TIMEOUT_MS, and native ACP tools hold idle timer cleanly', async () => {
  // 1. Policy resolver: interactive turns (including workspace-less `no_workspace`) return null;
  // probes, unattended runs, and shared group/non-owner strict runs retain DEFAULT_IDLE_TIMEOUT_MS.
  assert.equal(resolveAcpPromptIdleTimeoutMs({}), null);
  assert.equal(resolveAcpPromptIdleTimeoutMs({ probe: false, failClosedOnApproval: false }), null);
  assert.equal(
    resolveAcpPromptIdleTimeoutMs({ probe: false, failClosedOnApproval: true, strictModeReason: 'no_workspace' }),
    null,
  );
  assert.equal(
    resolveAcpPromptIdleTimeoutMs({ probe: true, failClosedOnApproval: true, strictModeReason: 'no_workspace' }),
    DEFAULT_IDLE_TIMEOUT_MS,
  );
  assert.equal(resolveAcpPromptIdleTimeoutMs({ probe: true, failClosedOnApproval: false }), DEFAULT_IDLE_TIMEOUT_MS);
  assert.equal(resolveAcpPromptIdleTimeoutMs({ probe: false, failClosedOnApproval: true }), DEFAULT_IDLE_TIMEOUT_MS);
  assert.equal(
    resolveAcpPromptIdleTimeoutMs({ probe: false, failClosedOnApproval: true, strictModeReason: 'group_chat' }),
    DEFAULT_IDLE_TIMEOUT_MS,
  );
  assert.equal(
    resolveAcpPromptIdleTimeoutMs({ probe: false, failClosedOnApproval: true, strictModeReason: 'non_owner' }),
    DEFAULT_IDLE_TIMEOUT_MS,
  );

  // 2. completion(..., null) never fires idle timeout even across quiet intervals, while honoring signal abort & maxTimeout.
  {
    const controller = new AbortController();
    let stopped = 0;
    const c = completion<string>(
      controller.signal,
      () => {
        stopped += 1;
      },
      null,
    );
    await new Promise((r) => setTimeout(r, 60));
    c.touch();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(stopped, 0);
    c.resolve('interactive-ok');
    assert.equal(await c.promise, 'interactive-ok');
    c.clear();
  }
  {
    const controller = new AbortController();
    let stopped = 0;
    const c = completion<string>(
      controller.signal,
      () => {
        stopped += 1;
      },
      null,
      50,
    );
    await assert.rejects(
      c.promise,
      (err: unknown) =>
        err instanceof HostError && err.code === 'MODEL_PROTOCOL_TIMEOUT' && err.details?.timeoutKind === 'total',
    );
    assert.equal(stopped, 1);
    c.clear();
  }
  {
    const controller = new AbortController();
    let stopped = 0;
    const c = completion<string>(
      controller.signal,
      () => {
        stopped += 1;
        c.reject(new HostError('EXECUTION_CANCELLED'));
      },
      null,
    );
    controller.abort();
    await assert.rejects(c.promise, { code: 'EXECUTION_CANCELLED' });
    assert.equal(stopped, 1);
    c.clear();
  }

  // 3. AcpUpdateTranslator holds idle timer for non-bridged native tools and releases on completion & finish().
  const holdStarts: string[] = [];
  const holdEnds: string[] = [];
  const fakeBridge = {
    exposedNames: new Set(['tidehand_0']),
    consumeBackfillResult: () => undefined,
  } as unknown as NonNullable<ConstructorParameters<typeof AcpUpdateTranslator>[1]>['bridge'];
  const translator = new AcpUpdateTranslator(
    {
      onAccepted: () => {},
      onDelta: () => {},
      onReasoningDelta: () => {},
      onNativeToolHoldStart: (id) => holdStarts.push(id),
      onNativeToolHoldEnd: (id) => holdEnds.push(id),
      onUsage: () => {},
      onLoopDetected: () => {},
    },
    { bridge: fakeBridge },
  );
  // Native non-bridged tool -> acquires and releases hold cleanly.
  translator.handle({
    sessionUpdate: 'tool_call',
    toolCallId: 'native-shell-1',
    title: 'run_command',
    kind: 'execute',
    rawInput: { command: 'blender --background' },
  });
  assert.deepEqual(holdStarts, ['native-shell-1']);
  translator.handle({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'native-shell-1',
    status: 'completed',
    content: 'rendered',
  });
  assert.deepEqual(holdEnds, ['native-shell-1']);

  // Bridged TideHand MCP tool -> must NOT double-hold (already held by bridge.callTool).
  translator.handle({
    sessionUpdate: 'tool_call',
    toolCallId: 'bridged-1',
    title: 'mcp__tidehand__tidehand_0',
    kind: 'other',
  });
  assert.deepEqual(holdStarts, ['native-shell-1']);

  // Cancelled / canceled terminal statuses must release native holds immediately.
  translator.handle({
    sessionUpdate: 'tool_call',
    toolCallId: 'native-cancelled-3',
    title: 'run_command',
    kind: 'execute',
  });
  translator.handle({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'native-cancelled-3',
    status: 'cancelled',
  });
  assert.ok(holdEnds.includes('native-cancelled-3'));

  // Re-entering same toolCallId switching from non-bridged to bridged must release prior native hold.
  translator.handle({
    sessionUpdate: 'tool_call',
    toolCallId: 'flip-4',
    title: 'run_command',
    kind: 'execute',
  });
  translator.handle({
    sessionUpdate: 'tool_call',
    toolCallId: 'flip-4',
    title: 'mcp__tidehand__tidehand_0',
    kind: 'other',
  });
  assert.ok(holdEnds.includes('flip-4'));

  // Unsettled native tool when turn ends -> finish() guarantees hold release.
  translator.handle({
    sessionUpdate: 'tool_call',
    toolCallId: 'native-dangling-2',
    title: 'run_command',
    kind: 'execute',
  });
  assert.deepEqual(holdStarts, ['native-shell-1', 'native-cancelled-3', 'flip-4', 'native-dangling-2']);
  translator.finish();
  assert.deepEqual(holdEnds, ['native-shell-1', 'native-cancelled-3', 'flip-4', 'native-dangling-2']);

  // 4. End-to-end executeAcpTurn integration: native tool in_progress holds idle timer across quiet execution,
  // cancelled terminal update releases the hold so subsequent true silence fires MODEL_PROTOCOL_TIMEOUT,
  // and interactive no_workspace turn succeeds cleanly across silence.
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-acp-idle-e2e-'));
  const scriptPath = join(dir, 'fake-acp-idle.mjs');
  await writeFile(
    scriptPath,
    `
import { createInterface } from 'node:readline';
const mode = process.env.FAKE_ACP_MODE || 'native_hold_ok';
const rl = createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
rl.on('close', () => process.exit(0));
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, capabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-e2e-idle', configOptions: [] } });
    return;
  }
  if (msg.method === 'session/set_config_option') {
    send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } });
    return;
  }
  if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    if (mode === 'native_hold_ok') {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-long', title: 'run_command', kind: 'execute' } } });
      setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-long', status: 'completed', content: 'done' } } });
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'native-hold-ok' } } } });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }, 150);
    } else if (mode === 'cancelled_then_stall') {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-cancel', title: 'run_command', kind: 'execute' } } });
      setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-cancel', status: 'cancelled' } } });
      }, 30);
    } else {
      setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'interactive-silent-ok' } } } });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }, 120);
    }
  }
});
`,
    'utf8',
  );
  const processes = new ChildProcesses();
  const makeRunInput = (executionProfile: RuntimeInput['executionProfile']): RuntimeInput => ({
    connection: {
      id: 'conn-idle-e2e',
      version: 1,
      identityEpoch: 1,
      kind: 'antigravity',
      name: 'Fake ACP',
      enabled: true,
      acceptTasks: true,
      configStatus: 'ready',
      catalogStatus: 'ready',
      authStatus: 'passed',
      executable: process.execPath,
      updatedAt: Date.now(),
    } as unknown as Connection,
    modelId: 'fake-model',
    credentials: {},
    messages: [{ role: 'user', content: 'go' }],
    tools: [],
    signal: new AbortController().signal,
    sessionMode: 'new_ephemeral',
    executionProfile,
    sent: () => {},
    accepted: () => {},
    delta: () => {},
    callTool: async () => ({}),
    ask: async () => ({}),
  });
  try {
    // 4a. Unattended with tight 80ms idle timeout survives 150ms silent native tool execution.
    const heldOut = await executeAcpTurn(
      processes,
      makeRunInput({
        mode: 'native_confined_workspace',
        nonOwner: false,
        workspacePath: dir,
        permissionPolicy: 'trusted',
        planMode: false,
        allowNativeFileTools: true,
        allowNativeFileWrites: true,
        allowNativeShell: true,
        allowNativeWeb: false,
        denySensitivePaths: true,
        requireHostApprovalForExternalWrite: false,
        failClosedOnApproval: true,
      }),
      {
        profileId: 'test-idle-hold',
        idleTimeoutMs: 80,
        prepareSpawn: async () => ({
          command: process.execPath,
          args: [scriptPath],
          cwd: dir,
          env: { ...process.env, FAKE_ACP_MODE: 'native_hold_ok' },
        }),
      },
    );
    assert.equal(heldOut.text, 'native-hold-ok');

    // 4b. Unattended releases hold when native tool settles as `cancelled`, then fires idle MODEL_PROTOCOL_TIMEOUT.
    await assert.rejects(
      executeAcpTurn(
        processes,
        makeRunInput({
          mode: 'native_confined_workspace',
          nonOwner: false,
          workspacePath: dir,
          permissionPolicy: 'trusted',
          planMode: false,
          allowNativeFileTools: true,
          allowNativeFileWrites: true,
          allowNativeShell: true,
          allowNativeWeb: false,
          denySensitivePaths: true,
          requireHostApprovalForExternalWrite: false,
          failClosedOnApproval: true,
        }),
        {
          profileId: 'test-idle-cancel-stall',
          idleTimeoutMs: 70,
          prepareSpawn: async () => ({
            command: process.execPath,
            args: [scriptPath],
            cwd: dir,
            env: { ...process.env, FAKE_ACP_MODE: 'cancelled_then_stall' },
          }),
        },
      ),
      (err: unknown) =>
        err instanceof HostError && err.code === 'MODEL_PROTOCOL_TIMEOUT' && err.details?.timeoutKind === 'idle',
    );

    // 4c. Interactive no_workspace turn resolves idleTimeoutMs=null (default path) and succeeds cleanly.
    const interactiveOut = await executeAcpTurn(
      processes,
      makeRunInput({
        mode: 'host_controlled_strict',
        nonOwner: false,
        strictModeReason: 'no_workspace',
        workspacePath: dir,
        permissionPolicy: 'ask',
        planMode: false,
        allowNativeFileTools: false,
        allowNativeFileWrites: false,
        allowNativeShell: false,
        allowNativeWeb: false,
        denySensitivePaths: true,
        requireHostApprovalForExternalWrite: true,
        failClosedOnApproval: true,
      }),
      {
        profileId: 'test-idle-interactive-noworkspace',
        prepareSpawn: async () => ({
          command: process.execPath,
          args: [scriptPath],
          cwd: dir,
          env: { ...process.env, FAKE_ACP_MODE: 'interactive_silent' },
        }),
      },
    );
    assert.equal(interactiveOut.text, 'interactive-silent-ok');
  } finally {
    await processes.close();
    await rm(dir, { recursive: true, force: true });
  }
});
