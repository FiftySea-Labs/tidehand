import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data, Models, PromptMessage, SteerDeliveryResult } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createDomains } from '../domains/index';
import type { Message } from '../domains/bots/types';
import { createAcpPermissionGate, executeAcpTurn } from '../models/acp';
import { ChildProcesses } from '../models/process';
import type { RuntimeInput } from '../models/types';
import { createRemoteAclStore } from '../remote/acl';
import { createRemoteEventBus } from '../remote/event-bus';
import { openWorkspace } from '../storage/sqlite';
import { createRuntime } from './runs';

function setupSteerHarness(options: {
  execute: Models['execute'];
  steer?: Models['steer'];
  steerCapability?: Models['steerCapability'];
}) {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-r9-track-c-steer-'));
  const store = openWorkspace(root);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root, aclStore });
  runtime.configure(domains, {
    handlers: {},
    execute: options.execute,
    steer: options.steer,
    steerCapability: options.steerCapability,
  });
  runtime.resume();

  const invoke = async <T = unknown>(action: string, input: Data = {}): Promise<T> => {
    const handler = runtime.handlers[action] ?? domains.handlers[action];
    assert.ok(handler, `missing handler for ${action}`);
    return (await handler(input)) as T;
  };

  const cleanup = async () => {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  };

  return { root, store, runtime, domains, invoke, cleanup };
}

test('runs.steerActive and conversations.send share unified conversation_requests idempotency across steered and fallback deliveries', async () => {
  let markActiveStarted!: () => void;
  const activeStarted = new Promise<void>((resolve) => {
    markActiveStarted = resolve;
  });
  let releaseActive!: () => void;
  const activeGate = new Promise<void>((resolve) => {
    releaseActive = resolve;
  });

  let steerCalls = 0;
  let steerOutcome: 'steered' | 'unsupported' = 'steered';
  const sessionChangedEvents: Array<{ botId: string; sessionId?: string }> = [];

  const { store, runtime, invoke, cleanup } = setupSteerHarness({
    async execute(execution) {
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      if (execution.run.request.input?.text === 'INITIAL_TURN') {
        markActiveStarted();
        await activeGate;
      }
      execution.phase(attemptId, 'terminal');
      return { text: `DONE:${String(execution.run.request.input?.text ?? '')}` };
    },
    async steer() {
      steerCalls += 1;
      return steerOutcome;
    },
    steerCapability: () => 'native',
  });

  // Mirror host.ts runtime.onEvent forwarding for steer_injected -> emitBotSessionsChanged.
  const eventBus = createRemoteEventBus({ store });
  const receivedTopics: Array<{ topic: string; type: string }> = [];
  let resolveTopicReceived!: () => void;
  const topicReceived = new Promise<void>((resolve) => {
    resolveTopicReceived = resolve;
  });
  const sink = (frame: { kind: string; topic?: string; type?: string }) => {
    if (frame.kind === 'topic.event' && frame.topic && frame.type) {
      receivedTopics.push({ topic: frame.topic, type: frame.type });
      if (frame.topic.endsWith(':sessions')) resolveTopicReceived();
    }
  };
  eventBus.registerSink('dev-1', sink);
  runtime.onEvent((event, run) => {
    if (run.request.executor.kind === 'bot' && event.type === 'steer_injected') {
      sessionChangedEvents.push({ botId: run.request.executor.id, sessionId: run.request.target.sessionId });
      eventBus.emitBotSessionsChanged(run.request.executor.id, run.request.target.sessionId);
    }
  });

  try {
    const bot = await invoke<{ id: string }>('bots.save', { name: 'IdempotentBot', role: 'Helper.' });
    eventBus.subscribe('dev-1', sink, [`bot:${bot.id}:sessions`]);

    const first = await invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'req-init',
      text: 'INITIAL_TURN',
    });
    await activeStarted;

    // 1. Live steer records `${botId}:${requestId}` in conversation_requests and emits steer_injected.
    const steerRes = await invoke<SteerDeliveryResult>('runs.steerActive', {
      botId: bot.id,
      sessionId: first.sessionId,
      requestId: 'req-live-steer-1',
      text: 'Tighten the summary',
    });
    assert.equal(steerRes.delivery, 'steered');
    assert.equal(steerRes.runId, first.runId);
    assert.ok(steerRes.messageId);
    assert.equal(steerCalls, 1);
    assert.equal(sessionChangedEvents.length, 1);
    assert.deepEqual(sessionChangedEvents[0], { botId: bot.id, sessionId: first.sessionId });

    const storedRecord = store.get<Data & { id: string }>(
      STORE_TABLES.conversation_requests,
      `${bot.id}:req-live-steer-1`,
    );
    assert.ok(storedRecord, 'live steer must persist conversation_requests under unified botId:requestId key');
    assert.equal(storedRecord.delivery, 'steered');
    assert.equal(storedRecord.runId, first.runId);
    assert.equal(storedRecord.messageId, steerRes.messageId);

    // 2. Replaying runs.steerActive with the same requestId returns idempotently without re-steering.
    const replaySteer = await invoke<SteerDeliveryResult>('runs.steerActive', {
      botId: bot.id,
      sessionId: first.sessionId,
      requestId: 'req-live-steer-1',
      text: 'Tighten the summary',
    });
    assert.deepEqual(replaySteer, steerRes);
    assert.equal(steerCalls, 1, 'replayed steerActive must not call models.steer again');

    // 3. Replaying conversations.send with the same requestId (e.g., Mobile DurableOutbox retry)
    // returns idempotently without creating a duplicate message or queued Run.
    const replaySend = await invoke<{ sessionId: string; messageId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: first.sessionId,
      requestId: 'req-live-steer-1',
      text: 'Tighten the summary',
    });
    assert.equal(replaySend.runId, first.runId);
    assert.equal(replaySend.messageId, steerRes.messageId);
    assert.equal(replaySend.sessionId, first.sessionId);

    const userMessagesAfterReplay = store
      .list<Message>(STORE_TABLES.messages)
      .filter((m) => m.sessionId === first.sessionId && m.role === 'user' && m.text === 'Tighten the summary');
    assert.equal(userMessagesAfterReplay.length, 1, 'idempotent replays must not duplicate user messages');

    // 4. Reusing the same requestId with different text fails closed with REQUEST_CONFLICT.
    await assert.rejects(
      () =>
        invoke('runs.steerActive', {
          botId: bot.id,
          sessionId: first.sessionId,
          requestId: 'req-live-steer-1',
          text: 'Different conflicting text',
        }),
      (err: { code?: string }) => err.code === 'REQUEST_CONFLICT',
    );

    // 5. Fallback to queue uses `${botId}:${requestId}` directly (no `steer-fallback:` prefix).
    steerOutcome = 'unsupported';
    const fallbackRes = await invoke<SteerDeliveryResult>('runs.steerActive', {
      botId: bot.id,
      sessionId: first.sessionId,
      requestId: 'req-fallback-1',
      text: 'Queue this next',
    });
    assert.equal(fallbackRes.delivery, 'queued');
    assert.equal(
      store.get(STORE_TABLES.conversation_requests, `${bot.id}:steer-fallback:req-fallback-1`),
      undefined,
      'must not use legacy steer-fallback: prefix',
    );
    assert.ok(
      store.get(STORE_TABLES.conversation_requests, `${bot.id}:req-fallback-1`),
      'fallback must record unified botId:requestId key',
    );

    // Replaying either conversations.send or runs.steerActive with req-fallback-1 returns the same run.
    const fallbackSendReplay = await invoke<{ runId: string; messageId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: first.sessionId,
      requestId: 'req-fallback-1',
      text: 'Queue this next',
    });
    assert.equal(fallbackSendReplay.runId, fallbackRes.runId);
    assert.equal(fallbackSendReplay.messageId, fallbackRes.messageId);

    const fallbackSteerReplay = await invoke<SteerDeliveryResult>('runs.steerActive', {
      botId: bot.id,
      sessionId: first.sessionId,
      requestId: 'req-fallback-1',
      text: 'Queue this next',
    });
    assert.equal(fallbackSteerReplay.delivery, 'queued');
    assert.equal(fallbackSteerReplay.runId, fallbackRes.runId);
    assert.equal(fallbackSteerReplay.messageId, fallbackRes.messageId);

    releaseActive();
    await Promise.all([runtime.runs.wait(first.runId), runtime.runs.wait(fallbackRes.runId), topicReceived]);
    assert.ok(
      receivedTopics.some((t) => t.topic === `bot:${bot.id}:sessions`),
      'bot sessions topic should receive steer_injected notification',
    );
  } finally {
    eventBus.disconnectDevice('dev-1');
    await cleanup();
  }
});

test('concurrent runs.steerActive calls with the same requestId deduplicate in-flight models.steer and reject fingerprint conflicts', async () => {
  let markActiveStarted!: () => void;
  const activeStarted = new Promise<void>((resolve) => {
    markActiveStarted = resolve;
  });
  let releaseActive!: () => void;
  const activeGate = new Promise<void>((resolve) => {
    releaseActive = resolve;
  });

  let markSteerEntered!: () => void;
  const steerEntered = new Promise<void>((resolve) => {
    markSteerEntered = resolve;
  });
  let releaseSteer!: () => void;
  const steerGate = new Promise<void>((resolve) => {
    releaseSteer = resolve;
  });

  let steerCalls = 0;
  const { store, runtime, invoke, cleanup } = setupSteerHarness({
    async execute(execution) {
      const attemptId = execution.attempt({ modelId: 'fake' });
      execution.phase(attemptId, 'send_intent');
      execution.phase(attemptId, 'accepted');
      markActiveStarted();
      await activeGate;
      execution.phase(attemptId, 'terminal');
      return { text: 'DONE' };
    },
    async steer() {
      steerCalls += 1;
      markSteerEntered();
      await steerGate;
      return 'steered';
    },
    steerCapability: () => 'native',
  });

  try {
    const bot = await invoke<{ id: string }>('bots.save', { name: 'ConcurrentSteerBot', role: 'Helper.' });
    const first = await invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'req-init-concurrent',
      text: 'INITIAL',
    });
    await activeStarted;

    // Fire two concurrent runs.steerActive calls with the same 160-char requestId and identical text.
    const longRequestId = `req-${'x'.repeat(156)}`;
    const firstCall = invoke<SteerDeliveryResult>('runs.steerActive', {
      botId: bot.id,
      sessionId: first.sessionId,
      requestId: longRequestId,
      text: 'Hold steady',
      attachmentIds: ['  ', ''],
    });
    await steerEntered;

    const secondCall = invoke<SteerDeliveryResult>('runs.steerActive', {
      botId: bot.id,
      sessionId: first.sessionId,
      requestId: longRequestId,
      text: 'Hold steady',
    });

    // A concurrent call with the same requestId but conflicting text MUST reject with REQUEST_CONFLICT.
    await assert.rejects(
      () =>
        invoke('runs.steerActive', {
          botId: bot.id,
          sessionId: first.sessionId,
          requestId: longRequestId,
          text: 'Conflicting concurrent text',
        }),
      (err: { code?: string }) => err.code === 'REQUEST_CONFLICT',
    );

    releaseSteer();
    const [resA, resB] = await Promise.all([firstCall, secondCall]);
    assert.equal(steerCalls, 1, 'concurrent duplicate steerActive calls must invoke models.steer only once');
    assert.equal(resA.delivery, 'steered');
    assert.deepEqual(resB, resA);

    const userMessages = store
      .list<Message>(STORE_TABLES.messages)
      .filter((m) => m.sessionId === first.sessionId && m.role === 'user' && m.text === 'Hold steady');
    assert.equal(userMessages.length, 1, 'concurrent duplicate steerActive calls must append only one user message');
    assert.ok(
      store.get(STORE_TABLES.conversation_requests, `${bot.id}:${longRequestId}`),
      'full 160-char requestId must be preserved without truncation to 120',
    );

    releaseActive();
    await runtime.runs.wait(first.runId);
  } finally {
    await cleanup();
  }
});

test('AcpPermissionGate.hasPendingRequests tracks in-flight permission and elicitation requests accurately', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-r9-acp-gate-'));
  try {
    let resolveApproval!: (value: Data) => void;
    let resolveAsk!: (value: Data) => void;
    const gate = createAcpPermissionGate({
      sessionId: 'sess-gate',
      cwd: dir,
      signal: new AbortController().signal,
      allowedNativeTools: [/^run_shell$/u],
      executionProfile: {
        mode: 'native_confined_workspace',
        permissionPolicy: 'ask',
        workspacePath: dir,
        allowNativeFileTools: true,
        allowNativeShell: true,
        allowNativeWeb: false,
        computerUseEnabled: false,
        planMode: false,
        nonOwner: false,
        denySensitivePaths: true,
        requireHostApprovalForExternalWrite: true,
        failClosedOnApproval: false,
      },
      holdIdle: () => () => {},
      askApproval: () =>
        new Promise<Data>((resolve) => {
          resolveApproval = resolve;
        }),
      ask: () =>
        new Promise<Data>((resolve) => {
          resolveAsk = resolve;
        }),
    });

    assert.equal(gate.hasPendingRequests(), false);

    // 1. Permission approval in flight -> hasPendingRequests() is true until settled.
    const permPromise = gate.handleRequest(
      'session/request_permission',
      {
        sessionId: 'sess-gate',
        toolCall: {
          toolCallId: 'tc-1',
          name: 'run_shell',
          kind: 'execute',
          rawInput: { command: 'touch output.txt' },
        },
        options: [
          { optionId: 'allow_once', kind: 'allow_once' },
          { optionId: 'reject_once', kind: 'reject_once' },
        ],
      },
      101,
    );
    assert.equal(gate.hasPendingRequests(), true);

    // 2. Concurrent elicitation in flight -> stays true even after permission settles.
    const askPromise = gate.handleRequest(
      'elicitation/create',
      {
        sessionId: 'sess-gate',
        message: 'Confirm target environment',
      },
      102,
    );
    assert.equal(gate.hasPendingRequests(), true);

    resolveApproval({ decision: 'allow' });
    await permPromise;
    assert.equal(gate.hasPendingRequests(), true, 'must stay true while elicitation is still pending');

    resolveAsk({ answer: 'staging' });
    await askPromise;
    assert.equal(gate.hasPendingRequests(), false, 'must return false once all requests settle');

    // 3. Cancelled request also decrements pendingCount cleanly.
    const cancelledAsk = gate.handleRequest(
      'elicitation/create',
      {
        sessionId: 'sess-gate',
        message: 'Cancel me',
      },
      103,
    );
    assert.equal(gate.hasPendingRequests(), true);
    gate.cancelRequest(103);
    const cancelRes = await cancelledAsk;
    assert.equal(cancelRes.action, 'cancel');
    assert.equal(gate.hasPendingRequests(), false);

    gate.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('executeAcpTurn blocks live steer while permissionGate has pending request and fails closed when promptSteer RPC rejects', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-r9-acp-driver-'));
  const processes = new ChildProcesses();
  const fakeAgent = join(dir, 'fake-acp-steer.mjs');

  writeFileSync(
    fakeAgent,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline';

const mode = process.env.FAKE_ACP_MODE || 'explicit';
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let activePromptId = null;
let promptCalls = 0;
let steeringCount = 0;

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const f = JSON.parse(line);
  if (f.method === 'initialize') {
    const meta =
      mode === 'explicit'
        ? { steering: { supported: true } }
        : { steerByPrompt: true };
    return send({
      jsonrpc: '2.0',
      id: f.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { _meta: meta },
      },
    });
  }
  if (f.method === 'session/new') {
    return send({
      jsonrpc: '2.0',
      id: f.id,
      result: {
        sessionId: 'acp-sess-1',
        configOptions: [{ id: 'model', currentValue: 'm1', options: [{ value: 'm1' }] }],
      },
    });
  }
  if (f.method === 'session/set_config_option') {
    return send({
      jsonrpc: '2.0',
      id: f.id,
      result: { configOptions: [{ id: 'model', currentValue: f.params.value, options: [{ value: f.params.value }] }] },
    });
  }
  if (f.method === '_session/steering') {
    steeringCount += 1;
    send({ jsonrpc: '2.0', id: f.id, result: { accepted: true } });
    if (activePromptId !== null) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp-sess-1',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STEERED:' + steeringCount } },
        },
      });
      send({ jsonrpc: '2.0', id: activePromptId, result: { stopReason: 'end_turn' } });
      activePromptId = null;
    }
    return;
  }
  if (f.method === 'session/prompt') {
    promptCalls += 1;
    if (promptCalls === 1) {
      activePromptId = f.id;
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp-sess-1',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'START:' } },
        },
      });
      if (mode === 'explicit') {
        send({
          jsonrpc: '2.0',
          id: 9001,
          method: 'elicitation/create',
          params: { sessionId: 'acp-sess-1', message: 'Need confirmation' },
        });
      }
      return;
    }
    // Second session/prompt is a promptSteer attempt.
    if (mode === 'prompt-reject') {
      send({
        jsonrpc: '2.0',
        id: f.id,
        error: { code: -32000, message: 'Session busy' },
      });
      if (activePromptId !== null) {
        send({ jsonrpc: '2.0', id: activePromptId, result: { stopReason: 'end_turn' } });
        activePromptId = null;
      }
      return;
    }
    if (mode === 'prompt-accept') {
      send({ jsonrpc: '2.0', id: f.id, result: { stopReason: 'end_turn' } });
      if (activePromptId !== null) {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'acp-sess-1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PROMPT_STEERED' } },
          },
        });
        send({ jsonrpc: '2.0', id: activePromptId, result: { stopReason: 'end_turn' } });
        activePromptId = null;
      }
      return;
    }
    if (mode === 'prompt-stream-open') {
      // Simulate an engine that keeps the steer session/prompt open until turn completion.
      setTimeout(() => {
        if (activePromptId !== null) {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'acp-sess-1',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STREAM_STEERED' } },
            },
          });
          send({ jsonrpc: '2.0', id: f.id, result: { stopReason: 'end_turn' } });
          send({ jsonrpc: '2.0', id: activePromptId, result: { stopReason: 'end_turn' } });
          activePromptId = null;
        }
      }, 650);
      return;
    }
  }
  if (f.id === 9001 && f.result) {
    // Elicitation answered: keep turn open so post-elicitation steer can be verified.
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'acp-sess-1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ASK_DONE:' } },
      },
    });
  }
});
`,
    'utf8',
  );

  const makeInput = (overrides: Partial<RuntimeInput>): RuntimeInput => ({
    connection: {
      id: 'conn-1',
      version: 1,
      kind: 'acp-plugin',
      identityEpoch: 1,
      name: 'Fake',
      enabled: true,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
      config: {},
    },
    modelId: 'm1',
    credentials: {},
    sessionMode: 'new_ephemeral',
    messages: [{ role: 'user', content: 'Run task' }],
    tools: [],
    signal: new AbortController().signal,
    sent: () => {},
    accepted: () => {},
    delta: () => {},
    callTool: async () => ({}),
    ask: async () => ({}),
    ...overrides,
  });

  const makeProfile = (mode: string) => ({
    profileId: `fake-${mode}`,
    prepareSpawn: async (tempDir: string) => ({
      command: process.execPath,
      args: [fakeAgent],
      cwd: join(tempDir, 'work'),
      env: { ...process.env, FAKE_ACP_MODE: mode },
    }),
  });

  try {
    // 1. Explicit steer blocked while elicitation/create is pending, then succeeds once answered.
    let steerHandler: ((msg: PromptMessage) => Promise<boolean>) | undefined;
    let markAskEntered!: () => void;
    const askEntered = new Promise<void>((resolve) => {
      markAskEntered = resolve;
    });
    let resolveAsk!: (value: Data) => void;
    let markAskDone!: () => void;
    const askDone = new Promise<void>((resolve) => {
      markAskDone = resolve;
    });

    const explicitTurn = executeAcpTurn(
      processes,
      makeInput({
        onSteerReady: (handler) => {
          steerHandler = handler;
        },
        delta: (chunk) => {
          if (chunk.includes('ASK_DONE:')) markAskDone();
        },
        ask: () => {
          markAskEntered();
          return new Promise<Data>((resolve) => {
            resolveAsk = resolve;
          });
        },
      }),
      makeProfile('explicit'),
    );

    await askEntered;
    assert.ok(steerHandler, 'onSteerReady must register handler');
    const blockedDuringAsk = await steerHandler({ role: 'user', content: 'Too early' });
    assert.equal(blockedDuringAsk, false, 'steer must return false while permissionGate has pending elicitation');

    resolveAsk({ ok: true });
    await askDone;
    const allowedAfterAsk = await steerHandler({ role: 'user', content: 'Now steer' });
    assert.equal(allowedAfterAsk, true, 'steer must succeed after pending elicitation settles');
    const explicitOut = await explicitTurn;
    assert.match(explicitOut.text ?? '', /^START:ASK_DONE:(?:\n\n)?STEERED:1$/);

    // 2. promptSteer rejecting with JSON-RPC error MUST return false (never silently swallowed).
    let rejectSteerHandler: ((msg: PromptMessage) => Promise<boolean>) | undefined;
    let markRejectStarted!: () => void;
    const rejectStarted = new Promise<void>((resolve) => {
      markRejectStarted = resolve;
    });
    const rejectTurn = executeAcpTurn(
      processes,
      makeInput({
        onSteerReady: (handler) => {
          rejectSteerHandler = handler;
        },
        delta: () => markRejectStarted(),
      }),
      makeProfile('prompt-reject'),
    );
    await rejectStarted;
    assert.ok(rejectSteerHandler);
    const rejectedSteer = await rejectSteerHandler({ role: 'user', content: 'Should fall back to queue' });
    assert.equal(rejectedSteer, false, 'rejected promptSteer RPC must return false so host queues the message');
    await rejectTurn;

    // 3. promptSteer accepted by the agent returns true cleanly.
    let acceptSteerHandler: ((msg: PromptMessage) => Promise<boolean>) | undefined;
    let markAcceptStarted!: () => void;
    const acceptStarted = new Promise<void>((resolve) => {
      markAcceptStarted = resolve;
    });
    const acceptTurn = executeAcpTurn(
      processes,
      makeInput({
        onSteerReady: (handler) => {
          acceptSteerHandler = handler;
        },
        delta: () => markAcceptStarted(),
      }),
      makeProfile('prompt-accept'),
    );
    await acceptStarted;
    assert.ok(acceptSteerHandler);
    const acceptedSteer = await acceptSteerHandler({ role: 'user', content: 'Accepted steer' });
    assert.equal(acceptedSteer, true, 'accepted promptSteer RPC must return true');
    const acceptOut = await acceptTurn;
    assert.equal(acceptOut.text, 'START:PROMPT_STEERED');

    // 4. promptSteer kept open while streaming resolves true after confirmation window without hanging the turn.
    let streamSteerHandler: ((msg: PromptMessage) => Promise<boolean>) | undefined;
    let markStreamStarted!: () => void;
    const streamStarted = new Promise<void>((resolve) => {
      markStreamStarted = resolve;
    });
    const streamTurn = executeAcpTurn(
      processes,
      makeInput({
        onSteerReady: (handler) => {
          streamSteerHandler = handler;
        },
        delta: () => markStreamStarted(),
      }),
      makeProfile('prompt-stream-open'),
    );
    await streamStarted;
    assert.ok(streamSteerHandler);
    const streamSteered = await streamSteerHandler({ role: 'user', content: 'Streaming steer' });
    assert.equal(streamSteered, true, 'open streaming promptSteer must return true after ack window');
    const streamOut = await streamTurn;
    assert.equal(streamOut.text, 'START:STREAM_STEERED');
  } finally {
    await processes.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
