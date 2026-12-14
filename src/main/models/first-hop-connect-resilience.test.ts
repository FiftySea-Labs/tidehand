import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Run, type SwitchOffer } from '../../shared/host';
import {
  DiagnosticsLogger,
  getGlobalDiagnosticsLogger,
  setGlobalDiagnosticsLogger,
  withLogContext,
} from '../diagnostics/logger';
import { openWorkspace } from '../storage/sqlite';
import { dispatch } from './dispatch';
import { isMidTurnAutoFallbackEligibleCode } from './dispatch-diagnostics';
import { piProxy } from './pi-proxy';
import { registerModelNetworkFetch } from './proxy-env';
import { TABLE } from './routes';
import { attachStepRelaySnapshot, buildStepRelaySnapshot } from './step-relay';
import {
  canRetryPreHeaderStep,
  classifyPiProxyStreamFailure,
  MAX_FIRST_HOP_CONNECT_RETRIES,
  MAX_TRANSIENT_RUN_RETRIES,
  MAX_TRANSIENT_STEP_RETRIES,
} from './stream-resilience';
import { RunError, type Connection, type Model, type Route } from './types';

function makeUndiciSocketClosedError(): TypeError {
  const err = new TypeError('fetch failed') as TypeError & { cause?: unknown };
  err.cause = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
  return err;
}

function makeStoreWithTwoCandidateRoute(dir: string, options: { autoFallback: boolean; automatic?: boolean }) {
  const store = openWorkspace(dir);
  const conns: Array<{ id: string; name: string; modelId: string; presetId: string; baseUrl: string }> = [
    {
      id: 'conn-primary',
      name: 'MiniMax (CN)',
      modelId: 'DeepSeek-Flash',
      presetId: 'minimax-cn',
      baseUrl: 'https://api.minimaxi.com/anthropic',
    },
    {
      id: 'conn-backup',
      name: 'DeepSeek',
      modelId: 'deepseek-flash',
      presetId: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
    },
  ];
  for (const c of conns) {
    store.put<Connection>(TABLE.connection, {
      id: c.id,
      version: 1,
      name: c.name,
      kind: 'pi',
      presetId: c.presetId,
      baseUrl: c.baseUrl,
      protocol: c.presetId === 'minimax-cn' ? 'anthropic-messages' : 'openai-chat',
      authMode: 'api-key',
      poolMode: 'pooled',
      acceptTasks: true,
      enabled: true,
      identityEpoch: 1,
      createdAt: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    });
    store.put<Model>(TABLE.model, {
      id: `${c.id}:${c.modelId}`,
      connectionId: c.id,
      identityEpoch: 1,
      modelId: c.modelId,
      modelKey: `${c.presetId}/${c.modelId}`,
      name: c.modelId,
      source: 'manual',
      available: true,
      verified: true,
      configured: true,
      tools: true,
      efforts: [],
      contextWindow: 128_000,
    });
  }
  store.put<Route>(TABLE.route, {
    id: 'route-dd',
    version: 1,
    name: 'D+D',
    kind: 'modelRoute',
    strategy: 'order',
    enabled: true,
    automatic: options.automatic ?? false,
    autoFallback: options.autoFallback,
    candidates: conns.map((c) => ({ connectionId: c.id, modelId: c.modelId, enabled: true })),
  });
  return store;
}

function makeScheduledRun(id: string): Run {
  return {
    id,
    version: 1,
    status: 'running',
    lastSeq: 0,
    text: '',
    createdAt: Date.now(),
    request: {
      requestId: `req-${id}`,
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      trigger: 'schedule',
      origin: { scheduleId: 'sched-1', sourceLabel: 'Daily Sync' },
      input: { instruction: 'Run daily sync' },
    },
  };
}

test('canRetryPreHeaderStep and classifyPiProxyStreamFailure enforce first-hop connect retry and fail-closed boundaries', () => {
  // 1. First-hop connect retry allows MAX_FIRST_HOP_CONNECT_RETRIES (1), while http_or_sse remains gated on accepted.
  assert.equal(MAX_FIRST_HOP_CONNECT_RETRIES, 1);
  assert.equal(
    canRetryPreHeaderStep({
      kind: 'connect',
      accepted: false,
      closed: false,
      aborted: false,
      inFlightToolCalls: 0,
      transientStepRetries: 0,
      transientRunRetries: 0,
    }),
    true,
  );
  assert.equal(
    canRetryPreHeaderStep({
      kind: 'connect',
      accepted: false,
      closed: false,
      aborted: false,
      inFlightToolCalls: 0,
      transientStepRetries: 1,
      transientRunRetries: 1,
    }),
    false,
  );
  assert.equal(
    canRetryPreHeaderStep({
      kind: 'http_or_sse',
      accepted: false,
      closed: false,
      aborted: false,
      inFlightToolCalls: 0,
      transientStepRetries: 0,
      transientRunRetries: 0,
    }),
    false,
  );

  // 2. Accepted continuation hops retain full MAX_TRANSIENT_STEP_RETRIES (2) and honor run/tool/abort guards.
  assert.equal(
    canRetryPreHeaderStep({
      kind: 'connect',
      accepted: true,
      closed: false,
      aborted: false,
      inFlightToolCalls: 0,
      transientStepRetries: MAX_TRANSIENT_STEP_RETRIES - 1,
      transientRunRetries: MAX_TRANSIENT_RUN_RETRIES - 1,
    }),
    true,
  );
  assert.equal(
    canRetryPreHeaderStep({
      kind: 'connect',
      accepted: true,
      closed: false,
      aborted: false,
      inFlightToolCalls: 1,
      transientStepRetries: 0,
      transientRunRetries: 0,
    }),
    false,
  );

  // 3. First-hop UND_ERR_SOCKET exhaustion classifies as MODEL_STREAM_INTERRUPTED with rejectionProven=true.
  const firstHopSocket = classifyPiProxyStreamFailure({
    streamStage: 'upstream_connect',
    caughtError: makeUndiciSocketClosedError(),
    responseDestroyed: false,
    accepted: false,
    emittedToolCall: false,
    emittedVisibleText: false,
    inFlightToolCalls: 0,
    transientStepRetries: 1,
    transientRunRetries: 1,
    bytesForwarded: 0,
  });
  assert.equal(firstHopSocket.providerError, 'MODEL_STREAM_INTERRUPTED');
  assert.equal(firstHopSocket.rejectionProven, true);
  assert.equal(firstHopSocket.grantTransientRetry, false);
  assert.equal(firstHopSocket.retryAttempts, 1);
  assert.equal(firstHopSocket.reason, 'UPSTREAM_CONNECT_FAILED (UND_ERR_SOCKET, after 1 retry)');

  // 4. Non-transient first-hop connect errors remain fail-closed EXECUTION_UNKNOWN with rejectionProven=false.
  for (const nonTransient of [
    Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
    new DOMException('Request timeout', 'TimeoutError'),
    Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' }),
    new Error('Proxy response (407) != 200'),
  ]) {
    const classified = classifyPiProxyStreamFailure({
      streamStage: 'upstream_connect',
      caughtError: nonTransient,
      responseDestroyed: false,
      accepted: false,
      emittedToolCall: false,
      emittedVisibleText: false,
      inFlightToolCalls: 0,
      transientStepRetries: 0,
      transientRunRetries: 0,
      bytesForwarded: 0,
    });
    assert.equal(classified.providerError, 'EXECUTION_UNKNOWN');
    assert.equal(classified.rejectionProven, false);
    assert.equal(classified.grantTransientRetry, false);
  }

  assert.equal(isMidTurnAutoFallbackEligibleCode('MODEL_STREAM_INTERRUPTED'), true);
});

test('piProxy retries first-hop transient UND_ERR_SOCKET once and recovers when retry succeeds', async (t) => {
  const prevLogger = getGlobalDiagnosticsLogger();
  const testLogger = new DiagnosticsLogger({ level: 'debug' });
  setGlobalDiagnosticsLogger(testLogger);
  t.after(() => {
    registerModelNetworkFetch(undefined);
    setGlobalDiagnosticsLogger(prevLogger);
    testLogger.close();
  });

  let fetchCalls = 0;
  registerModelNetworkFetch((async () => {
    fetchCalls += 1;
    if (fetchCalls === 1) {
      throw makeUndiciSocketClosedError();
    }
    return new Response(
      'event: message_start\ndata: {"type":"message_start"}\n\n' +
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Recovered"}}\n\n' +
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    );
  }) as unknown as typeof fetch);

  const proxy = await withLogContext({ runId: 'run-firsthop-recover' }, () =>
    piProxy(
      {
        connection: { baseUrl: 'https://api.minimaxi.com/anthropic', protocol: 'anthropic-messages' } as Connection,
        modelId: 'DeepSeek-Flash',
        credentials: { apiKey: 'test-key' },
        messages: [{ role: 'user', content: 'sync now' }],
        tools: [],
        sessionMode: 'new_ephemeral',
        signal: new AbortController().signal,
        sent() {},
        accepted() {},
        delta() {},
        callTool: async () => {},
        ask: async () => ({}),
      },
      { transientRetryDelayMs: () => 5 },
    ),
  );
  t.after(() => proxy.close());

  const res = await fetch(proxy.baseUrl + '/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'DeepSeek-Flash', stream: true, messages: [{ role: 'user', content: 'sync now' }] }),
  });
  const bodyText = await res.text();
  assert.equal(res.status, 200);
  assert.match(bodyText, /Recovered/u);
  assert.equal(fetchCalls, 2);
  assert.equal(proxy.error(), undefined);
  assert.equal(proxy.transientRetryCount(), 1);

  const retryLog = testLogger
    .queryRunLogs('run-firsthop-recover')
    .records.find((entry) => entry.msg.includes('Retrying transient upstream connect failure'));
  assert.ok(retryLog, 'Expected structured first-hop connect retry warning');
  assert.equal(retryLog.data?.accepted, false);
  assert.equal(retryLog.data?.stepRetryAttempt, 1);
});

test('piProxy marks MODEL_STREAM_INTERRUPTED and rejectedBeforeExecution when first-hop connect retry exhausts, while ECONNREFUSED stays 0-retry fail-closed', async (t) => {
  t.after(() => registerModelNetworkFetch(undefined));

  // 1. Exhausted first-hop UND_ERR_SOCKET -> exactly 2 calls (1 initial + 1 retry), MODEL_STREAM_INTERRUPTED + rejectedBeforeExecution=true.
  let socketCalls = 0;
  registerModelNetworkFetch((async () => {
    socketCalls += 1;
    throw makeUndiciSocketClosedError();
  }) as unknown as typeof fetch);

  const exhaustProxy = await piProxy(
    {
      connection: { baseUrl: 'https://api.minimaxi.com/anthropic', protocol: 'anthropic-messages' } as Connection,
      modelId: 'DeepSeek-Flash',
      credentials: { apiKey: 'test-key' },
      messages: [{ role: 'user', content: 'sync now' }],
      tools: [],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent() {},
      accepted() {},
      delta() {},
      callTool: async () => {},
      ask: async () => ({}),
    },
    { transientRetryDelayMs: () => 5 },
  );
  t.after(() => exhaustProxy.close());

  await fetch(exhaustProxy.baseUrl + '/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'DeepSeek-Flash', stream: true, messages: [{ role: 'user', content: 'sync now' }] }),
  })
    .then((r) => r.text())
    .catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.equal(socketCalls, 2);
  assert.equal(exhaustProxy.error(), 'MODEL_STREAM_INTERRUPTED');
  assert.equal(exhaustProxy.rejectedBeforeExecution(), true);
  assert.equal(exhaustProxy.canTransientRetry(), false);
  assert.equal(exhaustProxy.errorDetail()?.reason, 'UPSTREAM_CONNECT_FAILED (UND_ERR_SOCKET, after 1 retry)');
  assert.equal(exhaustProxy.errorDetail()?.retryAttempts, 1);

  // 2. Non-transient ECONNREFUSED -> exactly 1 call (0 retries), EXECUTION_UNKNOWN + rejectedBeforeExecution=false.
  let refusedCalls = 0;
  registerModelNetworkFetch((async () => {
    refusedCalls += 1;
    throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
  }) as unknown as typeof fetch);

  const refusedProxy = await piProxy(
    {
      connection: { baseUrl: 'https://api.minimaxi.com/anthropic', protocol: 'anthropic-messages' } as Connection,
      modelId: 'DeepSeek-Flash',
      credentials: { apiKey: 'test-key' },
      messages: [{ role: 'user', content: 'sync now' }],
      tools: [],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent() {},
      accepted() {},
      delta() {},
      callTool: async () => {},
      ask: async () => ({}),
    },
    { transientRetryDelayMs: () => 5 },
  );
  t.after(() => refusedProxy.close());

  await fetch(refusedProxy.baseUrl + '/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'DeepSeek-Flash', stream: true, messages: [{ role: 'user', content: 'sync now' }] }),
  })
    .then((r) => r.text())
    .catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.equal(refusedCalls, 1);
  assert.equal(refusedProxy.error(), 'EXECUTION_UNKNOWN');
  assert.equal(refusedProxy.rejectedBeforeExecution(), false);

  // 3. Non-transient 300s headers Request timeout -> exactly 1 call (0 retries), EXECUTION_UNKNOWN + rejectedBeforeExecution=false.
  let timeoutCalls = 0;
  registerModelNetworkFetch((async () => {
    timeoutCalls += 1;
    throw new DOMException('Request timeout', 'TimeoutError');
  }) as unknown as typeof fetch);

  const timeoutProxy = await piProxy(
    {
      connection: { baseUrl: 'https://api.minimaxi.com/anthropic', protocol: 'anthropic-messages' } as Connection,
      modelId: 'DeepSeek-Flash',
      credentials: { apiKey: 'test-key' },
      messages: [{ role: 'user', content: 'sync now' }],
      tools: [],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent() {},
      accepted() {},
      delta() {},
      callTool: async () => {},
      ask: async () => ({}),
    },
    { transientRetryDelayMs: () => 5 },
  );
  t.after(() => timeoutProxy.close());

  await fetch(timeoutProxy.baseUrl + '/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'DeepSeek-Flash', stream: true, messages: [{ role: 'user', content: 'sync now' }] }),
  })
    .then((r) => r.text())
    .catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.equal(timeoutCalls, 1);
  assert.equal(timeoutProxy.error(), 'EXECUTION_UNKNOWN');
  assert.equal(timeoutProxy.rejectedBeforeExecution(), false);

  // 4. First-hop HTTP 502 -> fails fast with 1 call (0 local proxy retries), MODEL_UPSTREAM_TEMPORARY + rejectedBeforeExecution=true.
  let http502Calls = 0;
  registerModelNetworkFetch((async () => {
    http502Calls += 1;
    return new Response('bad gateway', { status: 502, headers: { 'Content-Type': 'text/plain' } });
  }) as unknown as typeof fetch);

  const http502Proxy = await piProxy(
    {
      connection: { baseUrl: 'https://api.minimaxi.com/anthropic', protocol: 'anthropic-messages' } as Connection,
      modelId: 'DeepSeek-Flash',
      credentials: { apiKey: 'test-key' },
      messages: [{ role: 'user', content: 'sync now' }],
      tools: [],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent() {},
      accepted() {},
      delta() {},
      callTool: async () => {},
      ask: async () => ({}),
    },
    { transientRetryDelayMs: () => 5 },
  );
  t.after(() => http502Proxy.close());

  await fetch(http502Proxy.baseUrl + '/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'DeepSeek-Flash', stream: true, messages: [{ role: 'user', content: 'sync now' }] }),
  })
    .then((r) => r.text())
    .catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.equal(http502Calls, 1);
  assert.equal(http502Proxy.error(), 'MODEL_UPSTREAM_TEMPORARY');
  assert.equal(http502Proxy.rejectedBeforeExecution(), true);
});

test('dispatch auto-fails over on first-hop unexecuted MODEL_STREAM_INTERRUPTED and offers switchOffer when autoFallback=false', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-firsthop-dispatch-'));
  try {
    // 1. autoFallback=true: Candidate 1 exhausts first-hop connect retry -> automatically fails over to Candidate 2.
    const storeAuto = makeStoreWithTwoCandidateRoute(join(dir, 'auto'), { autoFallback: true });
    const triedAuto: string[] = [];
    let askCount = 0;
    try {
      const res = await dispatch(
        storeAuto,
        { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
        {
          pi: {
            tools: true,
            run: async (input: Parameters<Parameters<typeof dispatch>[2]['pi']['run']>[0]) => {
              triedAuto.push(input.modelId);
              input.sent();
              if (input.modelId === 'DeepSeek-Flash') {
                throw new RunError('MODEL_STREAM_INTERRUPTED', 'unexecuted', true, {
                  reason: 'UPSTREAM_CONNECT_FAILED (UND_ERR_SOCKET, after 1 retry)',
                  retryAttempts: 1,
                });
              }
              input.accepted();
              input.delta('Synced via backup');
              return { text: 'Synced via backup' };
            },
          },
        } as unknown as Parameters<typeof dispatch>[2],
        {
          run: makeScheduledRun('run-firsthop-auto'),
          prepared: {
            messages: [{ role: 'user', content: 'Run daily sync' }],
            selection: { kind: 'modelRoute', routeId: 'route-dd' },
            sessionMode: 'new_ephemeral',
            tools: [],
          },
          signal: new AbortController().signal,
          attempt: () => `att-${triedAuto.length}`,
          phase: () => {},
          delta: () => {},
          callTool: async () => ({ ok: true }),
          ask: async () => {
            askCount += 1;
            return { decision: 'deny' };
          },
        },
      );
      assert.equal(res.text, 'Synced via backup');
      assert.deepEqual(triedAuto, ['DeepSeek-Flash', 'deepseek-flash']);
      assert.equal(askCount, 0);
    } finally {
      storeAuto.close();
    }

    // 2. autoFallback=false: stays on Candidate 1, surfaces MODEL_STREAM_INTERRUPTED + switchOffer (never EXECUTION_UNKNOWN).
    const storeManual = makeStoreWithTwoCandidateRoute(join(dir, 'manual'), { autoFallback: false });
    const triedManual: string[] = [];
    try {
      await assert.rejects(
        dispatch(
          storeManual,
          { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
          {
            pi: {
              tools: true,
              run: async (input: Parameters<Parameters<typeof dispatch>[2]['pi']['run']>[0]) => {
                triedManual.push(input.modelId);
                input.sent();
                throw new RunError('MODEL_STREAM_INTERRUPTED', 'unexecuted', true, {
                  reason: 'UPSTREAM_CONNECT_FAILED (UND_ERR_SOCKET, after 1 retry)',
                  retryAttempts: 1,
                });
              },
            },
          } as unknown as Parameters<typeof dispatch>[2],
          {
            run: makeScheduledRun('run-firsthop-manual'),
            prepared: {
              messages: [{ role: 'user', content: 'Run daily sync' }],
              selection: { kind: 'modelRoute', routeId: 'route-dd' },
              sessionMode: 'new_ephemeral',
              tools: [],
            },
            signal: new AbortController().signal,
            attempt: () => `att-m-${triedManual.length}`,
            phase: () => {},
            delta: () => {},
            callTool: async () => ({ ok: true }),
            ask: async () => ({ decision: 'deny' }),
          },
        ),
        (err: unknown) => {
          if (!(err instanceof HostError) || err.code !== 'MODEL_STREAM_INTERRUPTED') return false;
          const offer = (err.details as { switchOffer?: SwitchOffer } | undefined)?.switchOffer;
          return offer?.candidate.connectionId === 'conn-backup' && offer.candidate.modelId === 'deepseek-flash';
        },
      );
      assert.deepEqual(triedManual, ['DeepSeek-Flash']);
    } finally {
      storeManual.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dispatch auto-fails over on accepted zero-effect MODEL_STREAM_INTERRUPTED and stays fail-closed after confirmed mutation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-midturn-stream-'));
  try {
    // 1. Accepted mid-turn disconnect with zero mutations and zero visible text -> auto-fails over to Candidate 2.
    const storeClean = makeStoreWithTwoCandidateRoute(join(dir, 'clean'), { autoFallback: true });
    const triedClean: string[] = [];
    try {
      const res = await dispatch(
        storeClean,
        { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
        {
          pi: {
            tools: true,
            run: async (input: Parameters<Parameters<typeof dispatch>[2]['pi']['run']>[0]) => {
              triedClean.push(input.modelId);
              input.sent();
              input.accepted();
              if (input.modelId === 'DeepSeek-Flash') {
                throw new RunError('MODEL_STREAM_INTERRUPTED', 'failed', false, {
                  reason: 'UPSTREAM_STREAM_INTERRUPTED (ECONNRESET, after 2 retries)',
                  retryAttempts: 2,
                });
              }
              input.delta('Recovered on backup');
              return { text: 'Recovered on backup' };
            },
          },
        } as unknown as Parameters<typeof dispatch>[2],
        {
          run: makeScheduledRun('run-midturn-stream-auto'),
          prepared: {
            messages: [{ role: 'user', content: 'Run daily sync' }],
            selection: { kind: 'modelRoute', routeId: 'route-dd' },
            sessionMode: 'new_ephemeral',
            tools: [],
          },
          signal: new AbortController().signal,
          attempt: () => `att-c-${triedClean.length}`,
          phase: () => {},
          delta: () => {},
          callTool: async () => ({ ok: true }),
          ask: async () => ({ decision: 'deny' }),
        },
      );
      assert.equal(res.text, 'Recovered on backup');
      assert.deepEqual(triedClean, ['DeepSeek-Flash', 'deepseek-flash']);
    } finally {
      storeClean.close();
    }

    // 1b. Accepted zero-effect MODEL_STREAM_INTERRUPTED with autoFallback=false -> surfaces switchOffer targeting conn-backup.
    const storeMidManual = makeStoreWithTwoCandidateRoute(join(dir, 'mid-manual'), { autoFallback: false });
    try {
      await assert.rejects(
        dispatch(
          storeMidManual,
          { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
          {
            pi: {
              tools: true,
              run: async (input: Parameters<Parameters<typeof dispatch>[2]['pi']['run']>[0]) => {
                input.sent();
                input.accepted();
                throw new RunError('MODEL_STREAM_INTERRUPTED', 'failed', false, {
                  reason: 'UPSTREAM_STREAM_INTERRUPTED (ECONNRESET, after 2 retries)',
                  retryAttempts: 2,
                });
              },
            },
          } as unknown as Parameters<typeof dispatch>[2],
          {
            run: makeScheduledRun('run-midturn-stream-manual'),
            prepared: {
              messages: [{ role: 'user', content: 'Run daily sync' }],
              selection: { kind: 'modelRoute', routeId: 'route-dd' },
              sessionMode: 'new_ephemeral',
              tools: [],
            },
            signal: new AbortController().signal,
            attempt: () => 'att-mid-manual',
            phase: () => {},
            delta: () => {},
            callTool: async () => ({ ok: true }),
            ask: async () => ({ decision: 'deny' }),
          },
        ),
        (err: unknown) => {
          if (!(err instanceof HostError) || err.code !== 'MODEL_STREAM_INTERRUPTED') return false;
          const offer = (err.details as { switchOffer?: SwitchOffer } | undefined)?.switchOffer;
          return offer?.candidate.connectionId === 'conn-backup' && offer.candidate.modelId === 'deepseek-flash';
        },
      );
    } finally {
      storeMidManual.close();
    }

    // 1c. Multi-step read-only MODEL_STREAM_INTERRUPTED with StepRelaySnapshot preserves step_relay instead of restarting from scratch.
    const storeReadOnlyRelay = makeStoreWithTwoCandidateRoute(join(dir, 'ro-relay'), { autoFallback: true });
    const roDecisions: Array<string | undefined> = [];
    let backupSawRelayBoundary = false;
    try {
      const res = await dispatch(
        storeReadOnlyRelay,
        { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
        {
          pi: {
            tools: true,
            run: async (input: Parameters<Parameters<typeof dispatch>[2]['pi']['run']>[0]) => {
              input.sent();
              input.accepted();
              if (input.modelId === 'DeepSeek-Flash') {
                await input.callTool('tc-ro-1', 'read_file', { path: 'notes.md' });
                const err = new RunError('MODEL_STREAM_INTERRUPTED', 'failed', false, {
                  reason: 'UPSTREAM_STREAM_INTERRUPTED (ECONNRESET, after 2 retries)',
                });
                attachStepRelaySnapshot(
                  err,
                  buildStepRelaySnapshot([
                    {
                      stepSeq: 1,
                      id: 'tc-ro-1',
                      name: 'read_file',
                      logicalName: 'read_file',
                      arguments: { path: 'notes.md' },
                      resultSummary: 'ok',
                      isError: false,
                      mutatingConfirmed: false,
                    },
                  ]),
                );
                throw err;
              }
              backupSawRelayBoundary = input.messages.some(
                (msg) => typeof msg.content === 'string' && msg.content.includes('notes.md'),
              );
              input.delta('Relayed read-only answer');
              return { text: 'Relayed read-only answer' };
            },
          },
        } as unknown as Parameters<typeof dispatch>[2],
        {
          run: makeScheduledRun('run-ro-step-relay'),
          prepared: {
            messages: [{ role: 'user', content: 'Run daily sync' }],
            selection: { kind: 'modelRoute', routeId: 'route-dd' },
            sessionMode: 'new_ephemeral',
            tools: [{ name: 'read_file', description: 'Read file', inputSchema: { type: 'object' } }],
          },
          signal: new AbortController().signal,
          attempt: (record) => {
            roDecisions.push((record as { decision?: string } | undefined)?.decision);
            return `att-ro-${roDecisions.length}`;
          },
          phase: () => {},
          delta: () => {},
          callTool: async () => ({ ok: true }),
          ask: async () => ({ decision: 'deny' }),
        },
      );
      assert.equal(res.text, 'Relayed read-only answer');
      assert.deepEqual(roDecisions, ['initial', 'step_relay']);
      assert.equal(backupSawRelayBoundary, true);
    } finally {
      storeReadOnlyRelay.close();
    }

    // 1d. Pre-tool interim narration (archived) + step_relay -> backup fails -> MUST NOT leak stale switchOffer recommending the failed backup.
    const storeStaleOffer = makeStoreWithTwoCandidateRoute(join(dir, 'stale-offer'), { autoFallback: true });
    try {
      await assert.rejects(
        dispatch(
          storeStaleOffer,
          { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
          {
            pi: {
              tools: true,
              run: async (input: Parameters<Parameters<typeof dispatch>[2]['pi']['run']>[0]) => {
                input.sent();
                if (input.modelId === 'DeepSeek-Flash') {
                  input.accepted();
                  input.delta('Checking notes first...');
                  input.archiveInterimText?.();
                  await input.callTool('tc-ro-2', 'read_file', { path: 'notes.md' });
                  const err = new RunError('MODEL_STREAM_INTERRUPTED', 'failed', false, {
                    reason: 'UPSTREAM_STREAM_INTERRUPTED (ECONNRESET, after 2 retries)',
                  });
                  attachStepRelaySnapshot(
                    err,
                    buildStepRelaySnapshot([
                      {
                        stepSeq: 1,
                        id: 'tc-ro-2',
                        name: 'read_file',
                        logicalName: 'read_file',
                        arguments: { path: 'notes.md' },
                        resultSummary: 'ok',
                        isError: false,
                        mutatingConfirmed: false,
                      },
                    ]),
                  );
                  throw err;
                }
                input.accepted();
                throw new RunError('MODEL_PROVIDER_FAILED', 'failed', false, { reason: 'HTTP_500' });
              },
            },
          } as unknown as Parameters<typeof dispatch>[2],
          {
            run: makeScheduledRun('run-stale-offer-guard'),
            prepared: {
              messages: [{ role: 'user', content: 'Run daily sync' }],
              selection: { kind: 'modelRoute', routeId: 'route-dd' },
              sessionMode: 'new_ephemeral',
              tools: [{ name: 'read_file', description: 'Read file', inputSchema: { type: 'object' } }],
            },
            signal: new AbortController().signal,
            attempt: () => 'att-stale',
            phase: () => {},
            delta: () => {},
            callTool: async () => ({ ok: true }),
            ask: async () => ({ decision: 'deny' }),
          },
        ),
        (err: unknown) =>
          err instanceof HostError &&
          err.code === 'MODEL_PROVIDER_FAILED' &&
          !(err.details as { switchOffer?: unknown } | undefined)?.switchOffer,
      );
    } finally {
      storeStaleOffer.close();
    }

    // 2. Step-relay backup failing with unexecuted MODEL_STREAM_INTERRUPTED after prior confirmed mutation -> MUST fail closed as EXECUTION_UNKNOWN.
    const storeRelay = makeStoreWithTwoCandidateRoute(join(dir, 'relay'), { autoFallback: true });
    try {
      await assert.rejects(
        dispatch(
          storeRelay,
          { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
          {
            pi: {
              tools: true,
              run: async (input: Parameters<Parameters<typeof dispatch>[2]['pi']['run']>[0]) => {
                input.sent();
                if (input.modelId === 'DeepSeek-Flash') {
                  input.accepted();
                  await input.callTool('tc-1', 'write_file', { path: 'a.txt', content: 'ok' });
                  const err = new RunError('MODEL_STREAM_INTERRUPTED', 'failed', false, {
                    reason: 'UPSTREAM_STREAM_INTERRUPTED (ECONNRESET, after 2 retries)',
                  });
                  attachStepRelaySnapshot(
                    err,
                    buildStepRelaySnapshot([
                      {
                        stepSeq: 1,
                        id: 'tc-1',
                        name: 'write_file',
                        logicalName: 'write_file',
                        arguments: { path: 'a.txt' },
                        resultSummary: 'ok',
                        isError: false,
                        mutatingConfirmed: true,
                      },
                    ]),
                  );
                  throw err;
                }
                // Backup candidate fails pre-header after prior confirmed mutation -> fail closed.
                throw new RunError('MODEL_STREAM_INTERRUPTED', 'unexecuted', true, {
                  reason: 'UPSTREAM_CONNECT_FAILED (UND_ERR_SOCKET, after 1 retry)',
                  retryAttempts: 1,
                });
              },
            },
          } as unknown as Parameters<typeof dispatch>[2],
          {
            run: makeScheduledRun('run-midturn-relay-failclosed'),
            prepared: {
              messages: [{ role: 'user', content: 'Run daily sync' }],
              selection: { kind: 'modelRoute', routeId: 'route-dd' },
              sessionMode: 'new_ephemeral',
              tools: [{ name: 'write_file', description: 'Write file', inputSchema: { type: 'object' } }],
            },
            signal: new AbortController().signal,
            attempt: () => 'att-relay',
            phase: () => {},
            delta: () => {},
            callTool: async () => ({ ok: true }),
            ask: async () => ({ decision: 'deny' }),
          },
        ),
        { code: 'EXECUTION_UNKNOWN' },
      );
    } finally {
      storeRelay.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
