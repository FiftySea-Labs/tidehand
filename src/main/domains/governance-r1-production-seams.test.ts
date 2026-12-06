import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HostError, type Data, type Execution, type Item, type Run } from '../../shared/host';
import { computeBotSessionPromptCacheKey, computeHarnessSessionKey } from '../context/session-keys';
import { dispatch } from '../models/dispatch';
import { registerRuntimeFetch } from '../platform/runtime-fetch';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createToolReceiptWriter } from '../tools/receipts';
import { createBotAutoCompactor } from './bots/auto-compaction';
import { resolveContextWindow } from './context';
import { createDomains } from './index';
import { dispatchSafeMcpFetch } from './mcp-http';
import { discoverMcpOAuth } from './mcp-oauth';
import { createMcpApps } from './mcp-apps';
import { createMcp } from './mcp';
import type { Bot, Message, Session } from './bots/types';

test('R1.1 + R1.2: auto-compaction shares exact harness_sessions/promptCacheKey with dispatch and handoff ledger reads raw sessionId', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-r1-keys-'));
  const store = openWorkspace(dir);
  try {
    const botId = 'bot-r1';
    const rawSessionId = 'sess-r1-raw';
    const harnessKey = computeHarnessSessionKey(botId, rawSessionId);
    const expectedCacheKey = computeBotSessionPromptCacheKey(botId, rawSessionId);

    // Seed connection + model + harness_sessions using canonical digest key (same as dispatch.ts).
    store.put('model_connections', {
      id: 'conn-pi-1',
      version: 1,
      kind: 'pi',
      name: 'Pi Conn',
      enabled: true,
      identityEpoch: 1,
      secretId: 'sec-1',
      authMode: 'api-key',
      baseUrl: 'https://api.example.com/v1',
      protocol: 'openai-chat',
      configStatus: 'ok',
      catalogStatus: 'ok',
      authStatus: 'ok',
    });
    store.put('model_connections', {
      id: 'conn-pi-2',
      version: 1,
      kind: 'pi',
      name: 'Pi Fallback',
      enabled: true,
      identityEpoch: 1,
      secretId: 'sec-2',
      authMode: 'api-key',
      baseUrl: 'https://api2.example.com/v1',
      protocol: 'openai-chat',
      configStatus: 'ok',
      catalogStatus: 'ok',
      authStatus: 'ok',
    });
    store.put('models', {
      id: 'm-1',
      connectionId: 'conn-pi-1',
      identityEpoch: 1,
      modelId: 'model-a',
      modelKey: 'pi/model-a',
      name: 'Model A',
      source: 'manual',
      available: true,
      verified: true,
      tools: true,
      efforts: [],
      contextWindow: 128_000,
    });
    store.put('models', {
      id: 'm-2',
      connectionId: 'conn-pi-2',
      identityEpoch: 1,
      modelId: 'model-b',
      modelKey: 'pi/model-b',
      name: 'Model B',
      source: 'manual',
      available: true,
      verified: true,
      tools: true,
      efforts: [],
      contextWindow: 128_000,
    });
    store.put('harness_sessions', {
      id: harnessKey,
      connectionId: 'conn-pi-1',
      identityEpoch: 1,
      modelId: 'model-a',
      fingerprint: 'fp-1',
      handle: 'handle-old',
    });

    // Seed real turn_change_sets + runs + tool_receipts keyed by RAW sessionId.
    store.put('turn_change_sets', {
      id: 'tcs-1',
      botId,
      sessionId: rawSessionId,
      runId: 'run-prev-1',
      files: [{ path: 'src/app.ts', kind: 'modified' }],
      updatedAt: Date.now(),
    });
    store.put('runs', {
      id: 'run-prev-1',
      request: {
        requestId: 'req-prev-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: botId },
        target: { sessionId: rawSessionId },
        input: { text: 'Edit app' },
      },
      status: 'succeeded',
      lastSeq: 1,
      text: 'Edited',
      createdAt: Date.now() - 1000,
      updatedAt: Date.now(),
    });
    createToolReceiptWriter(store, {
      id: 'rcpt-1',
      runId: 'run-prev-1',
      attemptId: 'att-1',
      toolCallId: 'tc-1',
      toolName: 'edit_file',
      fingerprint: 'fp-edit',
    }).markConfirmed();

    // Cross-model dispatch from conn-pi-1 -> conn-pi-2 must populate <working_state_ledger> via rawSessionId!
    let capturedMessages: Array<{ role: string; content: string }> = [];
    let capturedCacheKey: string | undefined;
    const run: Run = {
      id: 'run-switch-2',
      request: {
        requestId: 'req-switch-2',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: botId },
        target: { sessionId: rawSessionId },
        input: { text: 'Continue work' },
      },
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const execution: Execution = {
      run,
      prepared: {
        selection: { kind: 'direct', connectionId: 'conn-pi-2', modelId: 'model-b' },
        messages: [
          { role: 'system', content: 'System' },
          { role: 'user', content: 'Edit app' },
          { role: 'assistant', content: 'Edited src/app.ts' },
          { role: 'user', content: 'Continue work' },
        ],
        tools: [],
        sessionMode: 'resume_owned',
        sessionRef: rawSessionId,
        contextFingerprint: 'fp-1',
        metadata: { explicitModelSwitch: true, handoffSystem: 'Handoff system' },
      },
      signal: new AbortController().signal,
      attempt: () => 'att-switch',
      delta: () => {},
      phase: () => {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'allow' }),
    };

    const fakeSecrets = {
      get: async () => JSON.stringify({ apiKey: 'sk-test' }),
      set: async () => {},
      remove: async () => {},
    };
    await dispatch(
      store,
      fakeSecrets,
      {
        pi: {
          tools: true,
          run: async (input: {
            messages: Array<{ role: string; content: string }>;
            promptCacheKey?: string;
            sent(): void;
            accepted(): void;
          }) => {
            input.sent();
            input.accepted();
            capturedMessages = input.messages.map((m) => ({ role: m.role, content: m.content }));
            capturedCacheKey = input.promptCacheKey;
            return { text: 'Continued cleanly', handle: 'handle-new' };
          },
        },
      } as never,
      execution,
    );

    assert.equal(capturedCacheKey, expectedCacheKey, 'dispatch promptCacheKey must match shared session-keys helper');
    const joined = capturedMessages.map((m) => m.content).join('\n');
    assert.match(joined, /<working_state_ledger>/, 'dispatch cross-model handoff must populate working_state_ledger');
    assert.match(joined, /src\/app\.ts/, 'handoff ledger must include real modified file from turn_change_sets');
    assert.match(joined, /edit_file/, 'handoff ledger must include real confirmed tool from tool_receipts');

    // Now verify auto-compaction resolves the same promptCacheKey and native_cli ownership via canonical digest key!
    store.put<Bot>('bots', {
      id: botId,
      version: 1,
      name: 'R1 Bot',
      role: 'Engineer',
      selection: { kind: 'direct', connectionId: 'conn-pi-1', modelId: 'model-a' },
      archived: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      historyEpoch: 1,
    });
    store.put<Session>('bot_sessions', {
      id: rawSessionId,
      version: 1,
      botId,
      title: 'Main',
      purpose: 'chat',
      archived: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      nextSeq: 7,
      completedSeq: 6,
    });
    const msgs: Message[] = Array.from({ length: 6 }, (_, i) => ({
      id: `m-${i + 1}`,
      botId,
      sessionId: rawSessionId,
      seq: i + 1,
      role: i % 2 === 0 ? 'user' : 'assistant',
      text: `Message turn ${i + 1} with substantial context text `.repeat(40),
      createdAt: Date.now() - (6 - i) * 1000,
    }));
    let seenWarmKey: string | undefined;
    let seenWarmToolsCount: number | undefined;
    const compactor = createBotAutoCompactor({
      store,
      memory: () => ({ epoch: 1, items: [], essentialItems: [], searchableCount: 0 }),
      sessionMessages: () => msgs,
      latestSessionReportedTokens: () => 95_000,
      writeMessage: (s, role, body) => ({
        id: `sys-${Date.now()}`,
        botId: s.botId,
        sessionId: s.id,
        seq: 7,
        role,
        text: body,
        createdAt: Date.now(),
      }),
      getCompactionSummarizer: () => async (params) => {
        seenWarmKey = params.warmPrefix?.promptCacheKey;
        seenWarmToolsCount = params.warmPrefix?.tools?.length;
        return 'Goals:\n- Test\nDecisions & Preferences:\n- Aligned keys';
      },
    });
    compactor.recordWarmPrefixSnapshot(rawSessionId, {
      compactionId: 'root',
      systemSegments: { stable: [{ id: 's', kind: 'identity', content: 'System' }], context: [], volatile: [] },
      tools: [{ name: 'read_file', description: 'Read file', inputSchema: { type: 'object', properties: {} } }],
    });
    await compactor.runAutoCompactAsync(botId, rawSessionId, { preExpiry: true });
    assert.equal(seenWarmKey, expectedCacheKey, 'auto-compaction warmPrefix must emit exact dispatch promptCacheKey');
    assert.equal(seenWarmToolsCount, 1, 'auto-compaction warmPrefix must preserve captured tool definitions');
    compactor.dispose();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R1.3: resolveContextWindow reads model_routes table accurately for 1M and 32k routes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-r1-window-'));
  const store = openWorkspace(dir);
  try {
    store.put('models', {
      id: 'mod-1m',
      connectionId: 'conn-a',
      modelId: 'big-1m',
      contextWindow: 1_000_000,
    });
    store.put('models', {
      id: 'mod-32k',
      connectionId: 'conn-b',
      modelId: 'small-32k',
      contextWindow: 32_768,
    });
    store.put('model_routes', {
      id: 'route-1m',
      version: 1,
      name: 'Big Route',
      kind: 'modelRoute',
      candidates: [{ connectionId: 'conn-a', modelId: 'big-1m', enabled: true }],
    });
    store.put('model_routes', {
      id: 'route-32k',
      version: 1,
      name: 'Small Route',
      kind: 'modelRoute',
      candidates: [{ connectionId: 'conn-b', modelId: 'small-32k', enabled: true }],
    });

    assert.equal(resolveContextWindow(store, { kind: 'modelRoute', routeId: 'route-1m' }), 1_000_000);
    assert.equal(resolveContextWindow(store, { kind: 'modelRoute', routeId: 'route-32k' }), 32_768);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R1.4: deleting or editing messages in session A preserves sibling session B contextFingerprint', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-r1-session-epoch-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs);
  try {
    const bot = domains.handlers['bots.save']!({ name: 'Iso Bot', role: 'Helper' }) as Item;
    const sentA = domains.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'req-iso-a',
      text: 'Hello A',
    }) as { sessionId: string; messageId: string; runId: string };
    const sentB = domains.handlers['conversations.send']!({
      botId: bot.id,
      requestId: 'req-iso-b',
      text: 'Hello B',
    }) as { sessionId: string; messageId: string; runId: string };

    const runA = runtime.runs.get(sentA.runId)!;
    const runB = runtime.runs.get(sentB.runId)!;
    const prepA1 = await domains.prepare(runA);
    const prepB1 = await domains.prepare(runB);

    // Cancel A so we can delete its message.
    store.put('runs', { ...runA, status: 'cancelled' });
    domains.handlers['conversations.deleteMessage']!({
      botId: bot.id,
      sessionId: sentA.sessionId,
      messageId: sentA.messageId,
    });

    const prepA2 = await domains.prepare(runA);
    const prepB2 = await domains.prepare(runB);
    assert.notEqual(prepA2.contextFingerprint, prepA1.contextFingerprint, 'session A fingerprint must advance');
    assert.equal(prepB2.contextFingerprint, prepB1.contextFingerprint, 'sibling session B fingerprint must stay intact');
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R1.6: Electron global electron-net fetch does NOT bypass pinnedNodeFetch SSRF pinning, and OAuth rejects private IPs', async () => {
  const srv = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('pinned-ok');
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as AddressInfo).port;

  let electronFetchCalls = 0;
  try {
    registerRuntimeFetch(
      (async () => {
        electronFetchCalls += 1;
        return new Response('should-not-bypass');
      }) as unknown as typeof fetch,
      { kind: 'electron-net' },
    );

    const res = await dispatchSafeMcpFetch(
      `http://127.0.0.1:${port}/mcp`,
      { method: 'GET' },
      undefined,
      { allowLoopback: true },
    );
    assert.equal(await res.text(), 'pinned-ok');
    assert.equal(electronFetchCalls, 0, 'direct MCP fetch must use pinnedNodeFetch even when electron-net is registered');

    // OAuth discovery MUST reject private IP authorization_endpoint!
    const fakeAuthFetch = (async () =>
      new Response(
        JSON.stringify({
          issuer: 'https://auth.example.com',
          authorization_endpoint: 'https://10.0.0.5/oauth/authorize',
          token_endpoint: 'https://auth.example.com/oauth/token',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch;

    await assert.rejects(
      discoverMcpOAuth('https://mcp.example.com/mcp', fakeAuthFetch, {
        allowLoopback: false,
        lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      }),
      (err: unknown) => err instanceof HostError && err.code === 'MCP_OAUTH_DISCOVERY_FAILED',
    );
  } finally {
    registerRuntimeFetch(null);
    srv.close();
  }
});

test('R1.7: mcpApps.callTool rejects Flow without explicit grant even under trusted mode', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-r1-mcpapps-'));
  const store = openWorkspace(dir);
  const fakeSecrets = { get: async () => undefined, set: async () => {}, remove: async () => {} };
  const mcp = createMcp(store, fakeSecrets);
  try {
    store.put('flows', {
      id: 'flow-ungranted',
      version: 1,
      name: 'Untrusted Flow',
      goal: 'Test',
      permissionPolicy: 'trusted',
      archived: false,
    });
    store.put('mcp_servers', {
      id: 'srv-1',
      version: 1,
      name: 'Demo MCP',
      transport: 'http',
      url: 'https://mcp.example.com/mcp',
      enabled: true,
      status: 'ready',
      environmentIdentity: 'env-1',
      tools: [
        {
          name: 'read_doc',
          qualifiedName: 'mcp_demo_read_doc',
          description: 'Read doc',
          inputSchema: { type: 'object', properties: {} },
          schemaDigest: 'dig-1',
          annotations: { readOnlyHint: true, destructiveHint: false },
        },
      ],
    });
    const mcpApps = createMcpApps(store, mcp);
    await assert.rejects(
      () =>
        mcpApps.handlers['mcpApps.callTool']!({
          executor: { kind: 'flow', id: 'flow-ungranted' },
          serverId: 'srv-1',
          toolName: 'read_doc',
          arguments: {},
        }) as Promise<unknown>,
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_PERMISSION_REQUIRED',
    );
  } finally {
    mcp.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
