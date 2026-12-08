import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type PromptMessage, type Run, type Store } from '../../shared/host';
import { createDomains } from '../domains';
import { createBots } from '../domains/bots';
import { computeBotContextFingerprint, type Message, type Session } from '../domains/bots/types';
import { executeAcpTurn } from '../models/acp';
import { createCodex } from '../models/codex';
import { dispatch } from '../models/dispatch';
import { ChildProcesses } from '../models/process';
import { TABLE } from '../models/routes';
import type { Connection, Kind, Runtime, Secrets } from '../models/types';
import { createRemoteAclStore, OWNER_PRINCIPAL_ID, resolveEffectiveRunPolicy } from '../remote/acl';
import { openWorkspace } from '../storage/sqlite';
import type { AttentionRecord } from './attention';
import { createRuntime } from './runs';

function seedPiConnection(store: Store, id = 'conn-signal-test'): Connection {
  const conn: Connection = {
    id,
    version: 1,
    identityEpoch: 1,
    kind: 'pi',
    name: 'Signal Test Provider',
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
    id: `${id}:model-1`,
    connectionId: id,
    identityEpoch: 1,
    modelId: 'model-1',
    modelKey: 'model-1',
    name: 'Model 1',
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

function makeRuntimes(custom: Runtime): Record<Kind, Runtime> {
  return {
    pi: custom,
    claude: custom,
    codex: custom,
    antigravity: custom,
    opencode: custom,
    'acp-plugin': custom,
  };
}

const emptySecrets: Secrets = {
  get: async () => undefined,
  set: async () => {},
  remove: async () => {},
};

test('Mid-turn per-call AbortSignal cancels a parked approval card without aborting the parent run or executing orphaned side effects', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-per-call-abort-e2e-'));
  const wsDir = mkdtempSync(join(tmpdir(), 'tidehand-per-call-abort-ws-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  try {
    seedPiConnection(store);
    const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });
    const bot = domains.handlers['bots.save']({
      name: 'AbortTestBot',
      role: 'Tests per-call tool cancellation.',
      workspacePath: wsDir,
      permissionPolicy: 'ask',
      selection: { kind: 'direct', connectionId: 'conn-signal-test', modelId: 'model-1' },
    }) as { id: string };
    const session = domains.handlers['conversations.create']({
      botId: bot.id,
      title: 'Abort session',
    }) as { id: string };

    let createdCard!: AttentionRecord;
    let resolveCardCreated!: (record: AttentionRecord) => void;
    const cardCreatedPromise = new Promise<AttentionRecord>((resolve) => {
      resolveCardCreated = resolve;
    });
    const unsubscribeAttention = runtime.onAttention({
      onCreated(record) {
        if (record.kind === 'approval') {
          createdCard = record;
          resolveCardCreated(record);
        }
      },
    });

    let parentSignalAbortedAfterToolCancel = true;
    let statusAfterToolCancel: string | undefined;
    let caughtToolErrorCode: string | undefined;

    const fakeRuntime: Runtime = {
      tools: true,
      async run(input) {
        input.sent();
        input.accepted();

        const callAbort = new AbortController();
        const toolPromise = input.callTool(
          'call-orphan-write',
          'write_file',
          { path: 'orphan.txt', content: 'must never be written' },
          { signal: callAbort.signal },
        );

        const card = await cardCreatedPromise;
        assert.equal(card.status, 'pending');
        assert.equal(runtime.runs.get(card.runId)?.status, 'waiting_approval');

        // Abort ONLY this single tool call's signal (leave parent run signal untouched).
        callAbort.abort(new HostError('EXECUTION_CANCELLED'));

        try {
          await toolPromise;
          assert.fail('Expected write_file callTool to reject when its per-call AbortSignal aborted');
        } catch (err) {
          caughtToolErrorCode = err instanceof HostError ? err.code : String(err);
        }

        parentSignalAbortedAfterToolCancel = input.signal.aborted;
        statusAfterToolCancel = runtime.runs.get(card.runId)?.status;
        input.delta('Recovered cleanly after cancelled tool call.');
        return { text: 'Recovered cleanly after cancelled tool call.' };
      },
    };

    const runtimes = makeRuntimes(fakeRuntime);
    runtime.configure(domains, {
      handlers: {},
      execute: (execution) => dispatch(store, emptySecrets, runtimes, execution),
    });
    runtime.resume();

    try {
      const sent = domains.handlers['conversations.send']({
        botId: bot.id,
        sessionId: session.id,
        requestId: 'req-per-call-cancel-1',
        text: 'Try writing a file then recover if cancelled',
      }) as { runId: string; sessionId: string };

      const finished = await runtime.runs.wait(sent.runId);
      assert.equal(caughtToolErrorCode, 'EXECUTION_CANCELLED');
      assert.equal(parentSignalAbortedAfterToolCancel, false, 'Parent run signal must stay active');
      assert.equal(statusAfterToolCancel, 'running', 'Parent run must resume cleanly after single card cancel');
      assert.equal(finished.status, 'succeeded');
      assert.equal(finished.text, 'Recovered cleanly after cancelled tool call.');

      // Pending approval card must already be cancelled and immune to late clicks.
      const persistedCard = runtime.getAttention(createdCard.id);
      assert.equal(persistedCard?.status, 'cancelled');
      assert.throws(
        () =>
          runtime.handlers['attention.respond']({
            attentionId: createdCard.id,
            requestId: 'late-click-after-abort',
            expectedVersion: createdCard.version,
            decision: 'allow',
          }),
        (err: unknown) => err instanceof HostError && err.code === 'ATTENTION_INACTIVE',
      );
      assert.equal(existsSync(join(wsDir, 'orphan.txt')), false, 'Orphaned side effect must never execute');
    } finally {
      unsubscribeAttention();
      await domains.close();
    }
  } finally {
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('Concurrent sibling tool approvals isolate per-call abort to only the aborted card while sibling stays approvable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-sibling-abort-'));
  const wsDir = mkdtempSync(join(tmpdir(), 'tidehand-sibling-abort-ws-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  try {
    seedPiConnection(store);
    const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });
    const bot = domains.handlers['bots.save']({
      name: 'SiblingBot',
      role: 'Tests concurrent approval isolation.',
      workspacePath: wsDir,
      permissionPolicy: 'ask',
      selection: { kind: 'direct', connectionId: 'conn-signal-test', modelId: 'model-1' },
    }) as { id: string };
    const session = domains.handlers['conversations.create']({
      botId: bot.id,
      title: 'Sibling session',
    }) as { id: string };

    const createdCards: AttentionRecord[] = [];
    let resolveBothCreated!: () => void;
    const bothCreatedPromise = new Promise<void>((resolve) => {
      resolveBothCreated = resolve;
    });
    const unsubscribeAttention = runtime.onAttention({
      onCreated(record) {
        if (record.kind === 'approval') {
          createdCards.push(record);
          if (createdCards.length === 2) resolveBothCreated();
        }
      },
    });

    const fakeRuntime: Runtime = {
      tools: true,
      async run(input) {
        input.sent();
        input.accepted();

        const abortA = new AbortController();
        const abortB = new AbortController();

        const callA = input.callTool(
          'call-a',
          'write_file',
          { path: 'a.txt', content: 'from A' },
          { signal: abortA.signal },
        );
        const callB = input.callTool(
          'call-b',
          'write_file',
          { path: 'b.txt', content: 'from B' },
          { signal: abortB.signal },
        );

        await bothCreatedPromise;
        const cardA = createdCards.find((card) => JSON.stringify(card.details).includes('a.txt'))!;
        const cardB = createdCards.find((card) => JSON.stringify(card.details).includes('b.txt'))!;
        assert.ok(cardA && cardB);

        // Cancel only call A.
        abortA.abort(new HostError('EXECUTION_CANCELLED'));
        await assert.rejects(callA, (err: unknown) => err instanceof HostError && err.code === 'EXECUTION_CANCELLED');

        // Card A is cancelled, card B remains pending, and run remains in waiting_approval.
        assert.equal(runtime.getAttention(cardA.id)?.status, 'cancelled');
        assert.equal(runtime.getAttention(cardB.id)?.status, 'pending');
        assert.equal(runtime.runs.get(cardB.runId)?.status, 'waiting_approval');

        // Approve card B cleanly.
        runtime.handlers['attention.respond']({
          attentionId: cardB.id,
          requestId: 'approve-card-b',
          expectedVersion: cardB.version,
          decision: 'allow',
        });
        await callB;
        assert.equal(runtime.getAttention(cardB.id)?.status, 'approved');
        return { text: 'Sibling B succeeded after A was cancelled.' };
      },
    };

    const runtimes = makeRuntimes(fakeRuntime);
    runtime.configure(domains, {
      handlers: {},
      execute: (execution) => dispatch(store, emptySecrets, runtimes, execution),
    });
    runtime.resume();

    try {
      const sent = domains.handlers['conversations.send']({
        botId: bot.id,
        sessionId: session.id,
        requestId: 'req-sibling-cancel-1',
        text: 'Write two files concurrently',
      }) as { runId: string };

      const finished = await runtime.runs.wait(sent.runId);
      assert.equal(finished.status, 'succeeded');
      assert.equal(existsSync(join(wsDir, 'a.txt')), false, 'Aborted sibling A must not write');
      assert.equal(readFileSync(join(wsDir, 'b.txt'), 'utf8'), 'from B');
    } finally {
      unsubscribeAttention();
      await domains.close();
    }
  } finally {
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('executeAcpTurn forwards per-call AbortSignal from HTTP MCP bridge into input.callTool on mid-turn cancellation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-acp-signal-forward-'));
  const fakeAgent = join(dir, 'fake-acp-agent.mjs');
  const processes = new ChildProcesses();
  let resolveCallEntered!: () => void;
  const callEnteredPromise = new Promise<void>((resolve) => {
    resolveCallEntered = resolve;
  });
  const barrierServer = createServer((req, res) => {
    if (req.url === '/wait-call-entered') {
      void callEnteredPromise.then(() => {
        res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => barrierServer.listen(0, '127.0.0.1', () => resolve()));
  const barrierAddr = barrierServer.address();
  assert.ok(barrierAddr && typeof barrierAddr !== 'string');
  const barrierUrl = `http://127.0.0.1:${barrierAddr.port}/wait-call-entered`;
  try {
    writeFileSync(
      fakeAgent,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline';

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let mcpUrl = '';
let mcpAuth = '';
const rl = createInterface({ input: process.stdin });

rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { mcpCapabilities: { http: true } },
      },
    });
  } else if (msg.method === 'session/new') {
    const srv = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers[0] : undefined;
    mcpUrl = srv?.url ?? '';
    const authHeader = Array.isArray(srv?.headers) ? srv.headers.find((h) => h.name === 'Authorization') : undefined;
    mcpAuth = authHeader?.value ?? '';
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'acp-sess-1',
        configOptions: [{ id: 'model', category: 'model', currentValue: 'test-model', options: [{ value: 'test-model', name: 'Test' }] }],
      },
    });
  } else if (msg.method === 'session/prompt') {
    const listRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: mcpAuth },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'list-1', method: 'tools/list', params: {} }),
    });
    const listJson = await listRes.json();
    const exposedToolName = listJson?.result?.tools?.[0]?.name ?? 'slow_guarded_tool';

    const reqAbort = new AbortController();
    const callFetch = fetch(mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: mcpAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'rpc-cancel-1',
        method: 'tools/call',
        params: { name: exposedToolName, arguments: { path: 'target.txt' } },
      }),
      signal: reqAbort.signal,
    }).catch(() => {});

    // Wait deterministically until host input.callTool has entered, then send MCP notifications/cancelled.
    await fetch(${JSON.stringify(barrierUrl)});
    await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: mcpAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 'rpc-cancel-1', reason: 'abandoned_mid_turn' },
      }),
    });
    await callFetch;

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'acp-sess-1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Turn survived cancelled tool call.' } },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
      'utf8',
    );
    chmodSync(fakeAgent, 0o755);

    const turnAbort = new AbortController();
    let receivedCallSignal: AbortSignal | undefined;
    let callSignalAborted = false;
    let turnSignalAbortedAtCancel = true;

    const conn: Connection = {
      id: 'c-acp-signal',
      version: 1,
      identityEpoch: 1,
      kind: 'acp-plugin',
      name: 'Fake ACP Agent',
      enabled: true,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };

    const output = await executeAcpTurn(
      processes,
      {
        connection: conn,
        modelId: 'test-model',
        credentials: {},
        messages: [{ role: 'user', content: 'Call tool then cancel it' }],
        tools: [{ name: 'slow_guarded_tool', description: 'Guarded tool', inputSchema: { type: 'object' } }],
        sessionMode: 'new_ephemeral',
        signal: turnAbort.signal,
        sent() {},
        accepted() {},
        delta() {},
        callTool(_callId, _name, _args, options) {
          receivedCallSignal = options?.signal;
          return new Promise((_resolve, reject) => {
            if (!options?.signal) {
              reject(new Error('Expected per-call AbortSignal to be forwarded to input.callTool'));
              return;
            }
            const onAbort = () => {
              callSignalAborted = true;
              turnSignalAbortedAtCancel = turnAbort.signal.aborted;
              reject(new HostError('EXECUTION_CANCELLED'));
            };
            if (options.signal.aborted) onAbort();
            else options.signal.addEventListener('abort', onAbort, { once: true });
            resolveCallEntered();
          });
        },
        ask: async () => ({ decision: 'deny' }),
      },
      {
        profileId: 'test-acp-signal',
        async prepareSpawn(tempDir) {
          return {
            command: process.execPath,
            args: [fakeAgent],
            cwd: join(tempDir, 'work'),
            env: { ...process.env },
          };
        },
      },
    );

    assert.ok(receivedCallSignal, 'executeAcpTurn must pass a per-call AbortSignal to input.callTool');
    assert.notEqual(receivedCallSignal, turnAbort.signal, 'Per-call signal must be distinct from the turn signal');
    assert.equal(callSignalAborted, true, 'Mid-turn notifications/cancelled must abort the forwarded call signal');
    assert.equal(turnSignalAbortedAtCancel, false, 'Outer turn signal must remain un-aborted');
    assert.equal(output.text, 'Turn survived cancelled tool call.');
  } finally {
    barrierServer.closeAllConnections?.();
    barrierServer.close();
    processes.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run-lifecycle prepare wires nonOwner and principalScope into computeBotContextFingerprint without breaking owner digests', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-fp-wiring-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const aclStore = createRemoteAclStore(store);
  try {
    const bots = createBots(
      store,
      runtime.runs,
      () => ({ epoch: 0, items: [], essentialItems: [], searchableCount: 0 }),
      () => {},
      undefined,
      {
        dataRoot: dir,
        aclStore,
      },
    );
    const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir, aclStore });
    try {
      const bot = domains.handlers['bots.save']({
        name: 'FingerprintBot',
        role: 'Tests fingerprint principal scoping.',
      }) as { id: string; version: number; historyEpoch: number };
      const session = domains.handlers['conversations.create']({
        botId: bot.id,
        title: 'Shared session',
      }) as { id: string };

      const alice = aclStore.savePrincipal({
        displayName: 'Alice',
        preset: 'family',
        bots: { defaultMode: 'none', grants: { [bot.id]: 'chat_shared' }, canCreateDedicatedBot: false },
        flows: { defaultMode: 'none', grants: {}, canToggleSchedules: false },
      });
      const bob = aclStore.savePrincipal({
        displayName: 'Bob',
        preset: 'family',
        bots: { defaultMode: 'none', grants: { [bot.id]: 'chat_shared' }, canCreateDedicatedBot: false },
        flows: { defaultMode: 'none', grants: {}, canToggleSchedules: false },
      });

      const makeRun = (id: string, origin: Data): Run => ({
        id,
        status: 'preparing',
        lastSeq: 1,
        createdAt: Date.now(),
        text: '',
        request: {
          requestId: `req-${id}`,
          trigger: 'bot_message',
          executor: { kind: 'bot', id: bot.id },
          target: { sessionId: session.id },
          input: { text: 'Hello' },
          origin,
        },
      });

      // 1. Direct bots.prepare (run-lifecycle) matches computeBotContextFingerprint exactly.
      const ownerBaseDefault = await bots.prepare(makeRun('r-base-owner-default', { kind: 'desktop' }));
      const ownerBaseExplicit = await bots.prepare(
        makeRun('r-base-owner-explicit', { kind: 'desktop', principalId: OWNER_PRINCIPAL_ID }),
      );
      const aliceBase = await bots.prepare(makeRun('r-base-alice', { kind: 'remote_mobile', principalId: alice.id }));
      const bobBase = await bots.prepare(makeRun('r-base-bob', { kind: 'remote_mobile', principalId: bob.id }));
      const groupBase = await bots.prepare(
        makeRun('r-base-group', { kind: 'channel', chatType: 'group', isOwner: true }),
      );
      const nonOwnerDmRun = makeRun('r-base-non-owner-dm', {
        kind: 'channel',
        chatType: 'direct',
        isOwner: false,
        platform: 'telegram',
        senderId: 'tg-guest-1',
      });
      const nonOwnerDmBase = await bots.prepare(nonOwnerDmRun);
      const nonOwnerDmOtherBase = await bots.prepare(
        makeRun('r-base-non-owner-dm-2', {
          kind: 'channel',
          chatType: 'direct',
          isOwner: false,
          platform: 'telegram',
          senderId: 'tg-guest-2',
        }),
      );

      const expectedOwnerFp = computeBotContextFingerprint({
        botId: bot.id,
        version: bot.version,
        historyEpoch: bot.historyEpoch,
        sessionHistoryEpoch: 0,
        compactionId: undefined,
        planMode: false,
      });
      assert.equal(ownerBaseDefault.contextFingerprint, expectedOwnerFp);
      assert.equal(ownerBaseExplicit.contextFingerprint, expectedOwnerFp);
      assert.equal(
        aliceBase.contextFingerprint,
        computeBotContextFingerprint({
          botId: bot.id,
          version: bot.version,
          historyEpoch: bot.historyEpoch,
          sessionHistoryEpoch: 0,
          compactionId: undefined,
          planMode: false,
          nonOwner: true,
          principalScope: alice.id,
        }),
      );
      assert.equal(
        groupBase.contextFingerprint,
        computeBotContextFingerprint({
          botId: bot.id,
          version: bot.version,
          historyEpoch: bot.historyEpoch,
          sessionHistoryEpoch: 0,
          compactionId: undefined,
          planMode: false,
          nonOwner: true,
          principalScope: 'group',
        }),
      );
      const nonOwnerDmPolicy = resolveEffectiveRunPolicy(aclStore, nonOwnerDmRun);
      assert.ok(nonOwnerDmPolicy && nonOwnerDmPolicy.id !== OWNER_PRINCIPAL_ID);
      assert.equal(
        nonOwnerDmBase.contextFingerprint,
        computeBotContextFingerprint({
          botId: bot.id,
          version: bot.version,
          historyEpoch: bot.historyEpoch,
          sessionHistoryEpoch: 0,
          compactionId: undefined,
          planMode: false,
          nonOwner: true,
          principalScope: nonOwnerDmPolicy.id,
        }),
      );
      assert.notEqual(nonOwnerDmBase.contextFingerprint, nonOwnerDmOtherBase.contextFingerprint);
      assert.notEqual(aliceBase.contextFingerprint, ownerBaseDefault.contextFingerprint);
      assert.notEqual(bobBase.contextFingerprint, aliceBase.contextFingerprint);
      assert.notEqual(groupBase.contextFingerprint, aliceBase.contextFingerprint);

      // 2. Full domains.prepare (with skill/tool decorators) preserves owner identity and isolates non-owner/group.
      const ownerDefault = await domains.prepare(makeRun('r-owner-default', { kind: 'desktop' }));
      const ownerExplicit = await domains.prepare(
        makeRun('r-owner-explicit', { kind: 'desktop', principalId: OWNER_PRINCIPAL_ID }),
      );
      const alicePrepared = await domains.prepare(makeRun('r-alice', { kind: 'remote_mobile', principalId: alice.id }));
      const bobPrepared = await domains.prepare(makeRun('r-bob', { kind: 'remote_mobile', principalId: bob.id }));
      const groupPrepared = await domains.prepare(
        makeRun('r-group', { kind: 'channel', chatType: 'group', isOwner: true }),
      );
      const nonOwnerDmPrepared = await domains.prepare(
        makeRun('r-non-owner-dm', { kind: 'channel', chatType: 'direct', isOwner: false }),
      );

      assert.equal(ownerDefault.contextFingerprint, ownerExplicit.contextFingerprint);
      assert.equal(ownerDefault.sessionMode, 'resume_owned');
      assert.notEqual(alicePrepared.contextFingerprint, ownerDefault.contextFingerprint);
      assert.notEqual(bobPrepared.contextFingerprint, alicePrepared.contextFingerprint);
      assert.notEqual(groupPrepared.contextFingerprint, ownerDefault.contextFingerprint);
      assert.notEqual(groupPrepared.contextFingerprint, alicePrepared.contextFingerprint);
      assert.notEqual(nonOwnerDmPrepared.contextFingerprint, ownerDefault.contextFingerprint);
      assert.equal(alicePrepared.sessionMode, 'new_ephemeral');
      assert.equal(groupPrepared.sessionMode, 'new_ephemeral');
      assert.equal(nonOwnerDmPrepared.sessionMode, 'new_ephemeral');
    } finally {
      bots.close();
      await domains.close();
    }
  } finally {
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run-lifecycle settle suppresses bare [[no-update]] on 1:1 BOT and automated runs while preserving schedule_trial and backticked prose', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-bare-no-update-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  try {
    const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });
    try {
      const bot = domains.handlers['bots.save']({
        name: 'QuietBot',
        role: 'Tests bare no-update suppression.',
      }) as { id: string };
      const session = domains.handlers['conversations.create']({
        botId: bot.id,
        title: 'Main chat',
      }) as { id: string };

      const settleRun = (id: string, trigger: Run['request']['trigger'], text: string, extra?: Partial<Run>): Run => {
        const run: Run = {
          id,
          status: 'succeeded',
          lastSeq: 2,
          createdAt: 1000,
          endedAt: 1100,
          text,
          request: {
            requestId: `req-${id}`,
            trigger,
            executor: { kind: 'bot', id: bot.id },
            target: { sessionId: session.id },
            input: { text: 'check', messageId: `user-${id}` },
            ...(extra?.request?.origin ? { origin: extra.request.origin } : {}),
          },
          ...(extra?.uiBlocks ? { uiBlocks: extra.uiBlocks } : {}),
        };
        store.put('runs', run);
        domains.settle(run, undefined);
        return store.get<Run>('runs', id)!;
      };

      const listAssistantMessages = () =>
        store
          .list<Message>('messages')
          .filter((msg) => msg.sessionId === session.id && msg.role === 'assistant')
          .sort((a, b) => a.seq - b.seq);

      // 1. Standard 1:1 bot_message with bare [[no-update]] (and whitespace/case variants) is suppressed cleanly.
      const silent1on1 = settleRun('r-bare-1on1', 'bot_message', '  [[no-update]] \n');
      assert.equal(silent1on1.result?.noUpdate, true);
      assert.equal(listAssistantMessages().length, 0);
      assert.equal(store.get<Session>('bot_sessions', session.id)?.lastAssistantMessageAt, undefined);

      const silentUpper = settleRun('r-bare-upper', 'bot_message', '[[NO-UPDATE]]\n  [[no-update]]  ');
      assert.equal(silentUpper.result?.noUpdate, true);
      assert.equal(listAssistantMessages().length, 0);

      // 2. Automated schedule, proactive, and webhook runs with bare [[no-update]] are suppressed cleanly,
      //    and scheduled silent runs still advance their pre-run guard baseline.
      const silentSchedule = settleRun('r-bare-sched', 'schedule', '[[no-update]]', {
        request: {
          requestId: 'req-r-bare-sched',
          trigger: 'schedule',
          executor: { kind: 'bot', id: bot.id },
          target: { sessionId: session.id },
          origin: { kind: 'schedule', scheduleId: 'sched-1', preRunGuardFingerprint: 'fp-guard-42' },
        },
      });
      assert.equal(silentSchedule.result?.noUpdate, true);
      assert.equal(
        store.get<{ id: string; fingerprint: string }>('flow_guard_state', 'schedule:sched-1')?.fingerprint,
        'fp-guard-42',
      );

      const silentProactive = settleRun('r-bare-proactive', 'proactive', '[[no-update]]');
      assert.equal(silentProactive.result?.noUpdate, true);

      const silentWebhook = settleRun('r-bare-webhook', 'bot_message', '[[no-update]]', {
        request: {
          requestId: 'req-r-bare-webhook',
          trigger: 'bot_message',
          executor: { kind: 'bot', id: bot.id },
          target: { sessionId: session.id },
          origin: { kind: 'webhook', webhookId: 'wh-1' },
        },
      });
      assert.equal(silentWebhook.result?.noUpdate, true);
      assert.equal(listAssistantMessages().length, 0);

      // 3. Explicit manual schedule_trial run keeps [[no-update]] visible in chat.
      const trialRun = settleRun('r-trial', 'schedule_trial', '[[no-update]]');
      assert.notEqual(trialRun.result?.noUpdate, true);
      assert.equal(listAssistantMessages().length, 1);
      assert.equal(listAssistantMessages()[0]!.text, '[[no-update]]');

      // 4. Backticked code references and prose mentioning [[no-update]] remain untouched.
      const proseRun = settleRun('r-prose', 'bot_message', 'Return `[[no-update]]` when idle.');
      assert.notEqual(proseRun.result?.noUpdate, true);
      const backtickOnlyRun = settleRun('r-backtick', 'bot_message', '`[[no-update]]`');
      assert.notEqual(backtickOnlyRun.result?.noUpdate, true);
      assert.equal(listAssistantMessages().length, 3);
      assert.equal(listAssistantMessages()[1]!.text, 'Return `[[no-update]]` when idle.');
      assert.equal(listAssistantMessages()[2]!.text, '`[[no-update]]`');

      // 5. Run carrying interactive uiBlocks is never silently dropped even if text is [[no-update]].
      const uiRun = settleRun('r-with-ui', 'bot_message', '[[no-update]]', {
        uiBlocks: [
          {
            id: 'blk-1',
            kind: 'html_artifact',
            title: 'Preview',
            html: '<p>ok</p>',
          },
        ],
      });
      assert.notEqual(uiRun.result?.noUpdate, true);
      assert.equal(listAssistantMessages().length, 4);
    } finally {
      await domains.close();
    }
  } finally {
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex out-of-order item/completed and stale deltas after error(willRetry: true) never clear retry dedup early or pollute retried output', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-codex-ooo-retry-'));
  const scenarioPath = join(dir, 'scenario.txt');
  const fakeCodex = join(dir, 'fake-codex-ooo.mjs');
  const processes = new ChildProcesses();
  try {
    writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const scenario = readFileSync(${JSON.stringify(scenarioPath)}, 'utf8').trim();
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const rl = createInterface({ input: process.stdin });

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { userAgent: 'fake-codex-ooo' } });
  } else if (msg.method === 'account/read') {
    send({ id: msg.id, result: { account: { type: 'chatgpt', email: 'owner@example.com' } } });
  } else if (msg.method === 'thread/start') {
    send({
      id: msg.id,
      result: {
        thread: { id: 'thr-ooo', ephemeral: msg.params.ephemeral === true },
        activePermissionProfile: { id: 'tidehand-restricted' },
        approvalPolicy: msg.params.approvalPolicy,
        sandbox: msg.params.sandboxPolicy ?? { type: 'readOnly' },
        cwd: msg.params.cwd,
      },
    });
  } else if (msg.method === 'turn/start') {
    const turnId = 'turn-ooo';
    send({ id: msg.id, result: { turn: { id: turnId } } });
    if (scenario === 'ooo_completed_before_retry_item') {
      send({ method: 'item/started', params: { threadId: 'thr-ooo', turnId, item: { id: 'msg-1', type: 'agentMessage' } } });
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-ooo', turnId, itemId: 'msg-1', delta: 'Stale partial 1.' } });
      send({ method: 'error', params: { willRetry: true, error: { message: 'stream dropped' } } });
      // Out-of-order item/completed for stale msg-1 arrives AFTER error(willRetry: true) and BEFORE msg-2.
      send({ method: 'item/completed', params: { threadId: 'thr-ooo', turnId, item: { id: 'msg-1', type: 'agentMessage', text: 'Stale partial 1.' } } });
      send({ method: 'item/started', params: { threadId: 'thr-ooo', turnId, item: { id: 'msg-2', type: 'agentMessage' } } });
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-ooo', turnId, itemId: 'msg-2', delta: 'Clean retried answer.' } });
      send({ method: 'item/completed', params: { threadId: 'thr-ooo', turnId, item: { id: 'msg-2', type: 'agentMessage', text: 'Clean retried answer.' } } });
      send({ method: 'turn/completed', params: { threadId: 'thr-ooo', turnId, turn: { id: turnId, status: 'completed' } } });
    } else if (scenario === 'ooo_completed_after_retry_item_started') {
      send({ method: 'item/started', params: { threadId: 'thr-ooo', turnId, item: { id: 'msg-1', type: 'agentMessage' } } });
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-ooo', turnId, itemId: 'msg-1', delta: 'Stale partial 1.' } });
      send({ method: 'error', params: { willRetry: true, error: { message: 'stream dropped' } } });
      send({ method: 'item/started', params: { threadId: 'thr-ooo', turnId, item: { id: 'msg-2', type: 'agentMessage' } } });
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-ooo', turnId, itemId: 'msg-2', delta: 'Clean retried answer.' } });
      // Very late item/completed for stale msg-1 arrives AFTER msg-2 has already started.
      send({ method: 'item/completed', params: { threadId: 'thr-ooo', turnId, item: { id: 'msg-1', type: 'agentMessage', text: 'Stale partial 1.' } } });
      send({ method: 'item/completed', params: { threadId: 'thr-ooo', turnId, item: { id: 'msg-2', type: 'agentMessage', text: 'Clean retried answer.' } } });
      send({ method: 'turn/completed', params: { threadId: 'thr-ooo', turnId, turn: { id: turnId, status: 'completed' } } });
    } else if (scenario === 'zero_delta_started_then_retry_then_ooo_completed') {
      send({ method: 'item/started', params: { threadId: 'thr-ooo', turnId, item: { id: 'msg-1', type: 'agentMessage' } } });
      send({ method: 'error', params: { willRetry: true, error: { message: 'early reset' } } });
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-ooo', turnId, itemId: 'msg-1', delta: 'Late stale delta.' } });
      send({ method: 'item/completed', params: { threadId: 'thr-ooo', turnId, item: { id: 'msg-1', type: 'agentMessage', text: 'Late stale delta.' } } });
      send({ method: 'item/started', params: { threadId: 'thr-ooo', turnId, item: { id: 'msg-2', type: 'agentMessage' } } });
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-ooo', turnId, itemId: 'msg-2', delta: 'Fresh attempt 2.' } });
      send({ method: 'item/completed', params: { threadId: 'thr-ooo', turnId, item: { id: 'msg-2', type: 'agentMessage', text: 'Fresh attempt 2.' } } });
      send({ method: 'turn/completed', params: { threadId: 'thr-ooo', turnId, turn: { id: turnId, status: 'completed' } } });
    } else if (scenario === 'anon_ooo_completed_before_anon_retry') {
      // Anonymous (itemId omitted) attempt 1 streams partial text, fails with willRetry=true, then sends stale completed before retry attempt 2.
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-ooo', turnId, delta: 'Stale anon partial.' } });
      send({ method: 'error', params: { willRetry: true, error: { message: 'stream dropped' } } });
      send({ method: 'item/completed', params: { threadId: 'thr-ooo', turnId, item: { type: 'agentMessage', text: 'Stale anon partial.' } } });
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-ooo', turnId, delta: 'Clean anonymous retry.' } });
      send({ method: 'item/completed', params: { threadId: 'thr-ooo', turnId, item: { type: 'agentMessage', text: 'Clean anonymous retry.' } } });
      send({ method: 'turn/completed', params: { threadId: 'thr-ooo', turnId, turn: { id: turnId, status: 'completed' } } });
    } else if (scenario === 'anon_deltaless_retry_replaces_stale_anon') {
      // Anonymous stale delta followed by willRetry=true, then delta-less retried anonymous item/completed with different text.
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-ooo', turnId, delta: 'Stale anon partial.' } });
      send({ method: 'error', params: { willRetry: true, error: { message: 'stream dropped' } } });
      send({ method: 'item/completed', params: { threadId: 'thr-ooo', turnId, item: { type: 'agentMessage', text: 'Brand new delta-less retry.' } } });
      send({ method: 'turn/completed', params: { threadId: 'thr-ooo', turnId, turn: { id: turnId, status: 'completed' } } });
    } else if (scenario === 'late_named_completed_mid_anon_retry') {
      // Named msg-1 fails with willRetry=true; retried attempt streams anonymous deltas in two chunks with late named item/completed(msg-1) in between.
      send({ method: 'item/started', params: { threadId: 'thr-ooo', turnId, item: { id: 'msg-1', type: 'agentMessage' } } });
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-ooo', turnId, itemId: 'msg-1', delta: 'Stale named.' } });
      send({ method: 'error', params: { willRetry: true, error: { message: 'stream dropped' } } });
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-ooo', turnId, delta: 'Part A ' } });
      send({ method: 'item/completed', params: { threadId: 'thr-ooo', turnId, item: { id: 'msg-1', type: 'agentMessage', text: 'Stale named.' } } });
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-ooo', turnId, delta: 'Part B.' } });
      send({ method: 'item/completed', params: { threadId: 'thr-ooo', turnId, item: { type: 'agentMessage', text: 'Part A Part B.' } } });
      send({ method: 'turn/completed', params: { threadId: 'thr-ooo', turnId, turn: { id: turnId, status: 'completed' } } });
    } else if (scenario === 'steer_races_retry_drops_stale') {
      send({ method: 'item/started', params: { threadId: 'thr-ooo', turnId, item: { id: 'msg-1', type: 'agentMessage' } } });
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-ooo', turnId, itemId: 'msg-1', delta: 'Stale pre-retry.' } });
      send({ method: 'error', params: { willRetry: true, error: { message: 'stream dropped' } } });
    }
  } else if (msg.method === 'turn/steer') {
    send({ id: msg.id, result: {} });
    send({ method: 'item/started', params: { threadId: 'thr-ooo', turnId: 'turn-ooo', item: { id: 'msg-2', type: 'agentMessage' } } });
    send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-ooo', turnId: 'turn-ooo', itemId: 'msg-2', delta: 'Post-steer answer.' } });
    send({ method: 'item/completed', params: { threadId: 'thr-ooo', turnId: 'turn-ooo', item: { id: 'msg-2', type: 'agentMessage', text: 'Post-steer answer.' } } });
    send({ method: 'turn/completed', params: { threadId: 'thr-ooo', turnId: 'turn-ooo', turn: { id: 'turn-ooo', status: 'completed' } } });
  }
});
`,
      'utf8',
    );
    chmodSync(fakeCodex, 0o755);

    const codex = createCodex(processes, join(dir, 'codex-profiles'), undefined, async () => fakeCodex);
    const conn: Connection = {
      id: 'c-codex-ooo',
      version: 1,
      name: 'Fake Codex OOO',
      kind: 'codex',
      profileId: '44444444-4444-4444-8444-444444444444',
      executable: fakeCodex,
      accountFingerprint: createHash('sha256').update('owner@example.com').digest('hex'),
      enabled: true,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
      identityEpoch: 1,
    };

    const runScenario = async (scenario: string, triggerSteerOnDelta = false) => {
      writeFileSync(scenarioPath, scenario);
      const streamedDeltas: string[] = [];
      let steerFn: ((msg: PromptMessage) => Promise<boolean>) | undefined;
      let steered = false;
      const res = await codex.run({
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
          streamedDeltas.push(chunk);
          if (triggerSteerOnDelta && steerFn && !steered) {
            steered = true;
            // Let the immediately following error(willRetry: true) frame process on the same tick before steering.
            setTimeout(() => {
              void steerFn?.({ role: 'user', content: 'Steer now' });
            }, 10);
          }
        },
        onSteerReady(fn) {
          steerFn = fn;
        },
        callTool: async () => ({}),
        ask: async () => ({ decision: 'deny' }),
      });
      return { res, streamedDeltas };
    };

    const s1 = await runScenario('ooo_completed_before_retry_item');
    assert.equal(s1.res.text, 'Clean retried answer.');

    const s2 = await runScenario('ooo_completed_after_retry_item_started');
    assert.equal(s2.res.text, 'Clean retried answer.');

    const s3 = await runScenario('zero_delta_started_then_retry_then_ooo_completed');
    assert.equal(s3.res.text, 'Fresh attempt 2.');
    assert.deepEqual(s3.streamedDeltas, ['Fresh attempt 2.'], 'Late stale delta after willRetry must not stream');

    const s4 = await runScenario('anon_ooo_completed_before_anon_retry');
    assert.equal(s4.res.text, 'Clean anonymous retry.');

    const s5 = await runScenario('anon_deltaless_retry_replaces_stale_anon');
    assert.equal(s5.res.text, 'Brand new delta-less retry.');

    const s6 = await runScenario('late_named_completed_mid_anon_retry');
    assert.equal(s6.res.text, 'Part A Part B.');

    const s7 = await runScenario('steer_races_retry_drops_stale', true);
    assert.equal(s7.res.text, 'Post-steer answer.');
  } finally {
    processes.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
