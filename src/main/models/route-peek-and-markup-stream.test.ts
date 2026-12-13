import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openWorkspace } from '../storage/sqlite';
import { evaluateRouteHandoffPolicy, peekNextRouteCandidatePolicy } from './dispatch-handoff';
import { createLeakedToolMarkupStreamFilter } from './leaked-tool-markup';
import { candidateIdentity, resolve, TABLE } from './routes';
import { probePreOutputSseStream } from './stream-resilience';
import type { Connection, Model, Route } from './types';

test('N4: unclosed non-exposed <invoke> in ordinary prose streams immediately once opening tag closes instead of buffering until flush', () => {
  const filter = createLeakedToolMarkupStreamFilter({
    exposedToolNames: new Set(['read_file', 'shell_exec']),
  });

  const delta1 = filter.push('Here is XML syntax: <invoke name="not_a_real_tool">hello world');
  assert.equal(delta1, 'Here is XML syntax: <invoke name="not_a_real_tool">hello world');

  const delta2 = filter.push(' and more streaming prose');
  assert.equal(delta2, ' and more streaming prose');
  assert.equal(filter.flush(), '');
});

test('N4: unclosed <tool_call> followed by ordinary prose or non-exposed JSON streams immediately while exposed tools still strip', () => {
  const stripped: string[] = [];
  const filter = createLeakedToolMarkupStreamFilter({
    exposedToolNames: new Set(['read_file', 'shell_exec']),
    onStripped: (ev) => stripped.push(ev.toolName),
  });

  const delta1 = filter.push('Format note: <tool_call>plain prose explanation');
  assert.equal(delta1, 'Format note: <tool_call>plain prose explanation');

  const delta2 = filter.push(' continuing live');
  assert.equal(delta2, ' continuing live');

  const delta3 = filter.push(' <tool_call>{"name":"not_a_real_tool","args":{}} trailing');
  assert.equal(delta3, ' <tool_call>{"name":"not_a_real_tool","args":{}} trailing');

  // An actual exposed tool leak later in the same stream is still captured and stripped.
  const delta4 = filter.push(' before <invoke name="shell_exec">rm -rf /tmp/x</invoke> after');
  assert.equal(delta4, ' before  after');
  assert.equal(filter.flush(), '');
  assert.deepEqual(stripped, ['shell_exec']);
});

test('N4: MiniMax delimiter immediately after unexposed <invoke> still strips cleanly when streamed 1 char at a time', () => {
  const stripped: string[] = [];
  const filter = createLeakedToolMarkupStreamFilter({
    exposedToolNames: new Set(['read_file']),
    onStripped: (ev) => stripped.push(ev.toolName),
  });

  const payload =
    'Intro <invoke name="render_interactive_card">]<]minimax[>[<title>T</title></invoke>]<]minimax[>[</tool_call> End';
  let out = '';
  for (const ch of payload) {
    out += filter.push(ch);
  }
  out += filter.flush();
  assert.equal(out, 'Intro  End');
  assert.deepEqual(stripped, ['render_interactive_card']);
});

test('probePreOutputSseStream: aborts promptly when signal fires while awaiting pre-output SSE bytes or when pre-aborted', async () => {
  let cancelled = false;
  const stalledBody = new ReadableStream<Uint8Array>({
    start() {
      // Intentionally never enqueues bytes to simulate a stalled pre-output upstream.
    },
    cancel() {
      cancelled = true;
    },
  });

  const controller = new AbortController();
  const abortTimer = setTimeout(() => controller.abort(new DOMException('aborted by caller', 'AbortError')), 10);
  let watchdogTimer: ReturnType<typeof setTimeout> | undefined;

  try {
    const outcome = await Promise.race([
      probePreOutputSseStream(stalledBody, { signal: controller.signal }).then(
        () => 'resolved',
        (err) => ({ rejected: err }),
      ),
      new Promise<'timed_out'>((resolvePromise) => {
        watchdogTimer = setTimeout(() => resolvePromise('timed_out'), 80);
      }),
    ]);

    assert.notEqual(outcome, 'timed_out', 'probePreOutputSseStream hung instead of aborting promptly on signal');
    assert.ok(
      typeof outcome === 'object' && outcome !== null && 'rejected' in outcome,
      `expected rejection on abort, got ${JSON.stringify(outcome)}`,
    );
    assert.equal(cancelled, true, 'expected upstream ReadableStream reader to be cancelled on abort');
  } finally {
    clearTimeout(abortTimer);
    if (watchdogTimer) clearTimeout(watchdogTimer);
  }

  // Pre-aborted signal rejects immediately and cancels reader.
  let preAbortedCancelled = false;
  const preAbortedBody = new ReadableStream<Uint8Array>({
    cancel() {
      preAbortedCancelled = true;
    },
  });
  const alreadyAborted = new AbortController();
  alreadyAborted.abort(new DOMException('already cancelled', 'AbortError'));
  await assert.rejects(
    probePreOutputSseStream(preAbortedBody, { signal: alreadyAborted.signal }),
    (err: unknown) => err instanceof Error && err.name === 'AbortError',
  );
  assert.equal(preAbortedCancelled, true);
});

test('probePreOutputSseStream: forwards onActivity on SSE ping and comment keepalive frames before substantive output', async () => {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(encoder.encode(': keepalive\n'));
      ctrl.enqueue(encoder.encode('\n'));
      ctrl.enqueue(encoder.encode('event: ping\ndata: {"type":"ping"}\n\n'));
      ctrl.enqueue(
        encoder.encode('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"ok"}}\n\n'),
      );
      ctrl.close();
    },
  });

  let activityCount = 0;
  const probed = await probePreOutputSseStream(body, {
    onActivity: () => {
      activityCount += 1;
    },
  });

  assert.equal(probed.kind, 'pass');
  assert.ok(activityCount >= 2, `expected onActivity >= 2 for keepalive + ping frames, got ${activityCount}`);

  let replayed = '';
  for await (const chunk of probed.stream) {
    replayed += Buffer.from(chunk).toString('utf8');
  }
  assert.ok(replayed.includes(': keepalive'));
  assert.ok(replayed.includes('"type":"ping"'));
  assert.ok(replayed.includes('"text":"ok"'));
});

test('shared route handoff policy & peekNextRouteCandidatePolicy enforce consistent same-provider, route-trusted, and strict policies', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-route-peek-'));
  const store = openWorkspace(dir);
  try {
    const connA: Connection = {
      id: 'conn-a',
      version: 1,
      name: 'Provider A',
      kind: 'pi',
      presetId: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      protocol: 'openai-responses',
      authMode: 'api-key',
      poolMode: 'pooled',
      acceptTasks: true,
      enabled: true,
      identityEpoch: 1,
      createdAt: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const connB: Connection = {
      ...connA,
      id: 'conn-b',
      name: 'Provider B',
      presetId: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
      protocol: 'openai-chat',
    };
    for (const conn of [connA, connB]) {
      store.put<Connection>(TABLE.connection, conn);
      store.put<Model>(TABLE.model, {
        id: `${conn.id}:m1`,
        connectionId: conn.id,
        identityEpoch: 1,
        modelId: 'm1',
        modelKey: `${conn.presetId}/m1`,
        name: 'm1',
        source: 'manual',
        available: true,
        verified: true,
        configured: true,
        tools: true,
        efforts: [],
        contextWindow: 128_000,
      });
    }
    const customRoute: Route = {
      id: 'route-ab',
      version: 1,
      name: 'A->B',
      kind: 'modelRoute',
      strategy: 'order',
      enabled: true,
      automatic: false,
      autoFallback: true,
      candidates: [
        { connectionId: 'conn-a', modelId: 'm1', enabled: true },
        { connectionId: 'conn-b', modelId: 'm1', enabled: true },
      ],
    };
    store.put<Route>(TABLE.route, customRoute);

    // Custom route with autoFallback=true trusts cross-provider switch under ask_on_cross_provider.
    const selection = { kind: 'modelRoute' as const, routeId: 'route-ab' };
    const snapshot = resolve(store, selection, { handoffPolicy: 'ask_on_cross_provider' });
    const trustedPeek = peekNextRouteCandidatePolicy({
      store,
      selection,
      snapshot,
      baseOptions: { handoffPolicy: 'ask_on_cross_provider' },
      availabilityOptions: {},
      approved: new Set(),
      initialDestination: undefined,
      reservedDestination: undefined,
      permitted: new Set(snapshot.candidates.map(candidateIdentity)),
      attempted: new Set([JSON.stringify(['conn-a', 'm1'])]),
      rejectedConnections: new Set(),
      connection: connA,
      handoffPolicy: 'ask_on_cross_provider',
    });
    assert.equal(trustedPeek.nextCandidate?.connectionId, 'conn-b');
    assert.equal(trustedPeek.policy?.routeTrustedFallback, true);
    assert.equal(trustedPeek.policy?.requiresHandoff, false);

    // Under strict_always_ask, cross-provider switch is blocked unless explicitly approved.
    const strictPolicy = evaluateRouteHandoffPolicy({
      handoffPolicy: 'strict_always_ask',
      selectionKind: 'modelRoute',
      route: customRoute,
      fromConnection: connA,
      targetConnection: connB,
      targetStatus: 'eligible',
      approved: new Set(),
    });
    assert.equal(strictPolicy.routeTrustedFallback, false);
    assert.equal(strictPolicy.requiresHandoff, true);

    const approvedStrict = evaluateRouteHandoffPolicy({
      handoffPolicy: 'strict_always_ask',
      selectionKind: 'modelRoute',
      route: customRoute,
      fromConnection: connA,
      targetConnection: connB,
      targetStatus: 'eligible',
      approved: new Set(['conn-b:1']),
    });
    assert.equal(approvedStrict.requiresHandoff, false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
