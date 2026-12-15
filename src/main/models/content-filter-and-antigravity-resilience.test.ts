import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Execution, Run } from '../../shared/host';
import { openWorkspace } from '../storage/sqlite';
import { classifyAntigravityError, createAntigravity, isAntigravityTransientInvalidArgument } from './antigravity';
import { dispatch } from './dispatch';
import { resolve, TABLE } from './routes';
import { getRefusalCooldownCandidates, recordCandidateFailure } from './strategy';
import { computeSwitchOffer } from './switch-offer';
import {
  isContentFilteredErrorMessage,
  RunError,
  type Connection,
  type Model,
  type Route,
  type RuntimeInput,
} from './types';

function makeRun(id: string): Run {
  return {
    id,
    status: 'running',
    lastSeq: 0,
    createdAt: Date.now(),
    text: '',
    request: {
      requestId: `req-${id}`,
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      input: {},
    },
  };
}

function seedMultiAccountPool(dir: string, options: { autoFallback: boolean }) {
  const store = openWorkspace(dir);
  const conns: Connection[] = [
    {
      id: 'acct-a1',
      version: 1,
      name: 'Account A1',
      kind: 'pi',
      presetId: 'anthropic',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    },
    {
      id: 'acct-a2',
      version: 1,
      name: 'Account A2',
      kind: 'pi',
      presetId: 'anthropic',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    },
    {
      id: 'acct-b1',
      version: 1,
      name: 'Account B1',
      kind: 'pi',
      presetId: 'deepseek',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    },
  ];
  for (const c of conns) store.put(TABLE.connection, c);

  const models: Model[] = [
    {
      id: 'm-a1',
      connectionId: 'acct-a1',
      identityEpoch: 1,
      modelId: 'claude-sonnet-4-6',
      modelKey: 'anthropic/claude-sonnet-4-6',
      name: 'Claude Sonnet 4.6',
      source: 'catalog',
      available: true,
      verified: true,
      tools: true,
      efforts: [],
    },
    {
      id: 'm-a2',
      connectionId: 'acct-a2',
      identityEpoch: 1,
      modelId: 'claude-sonnet-4-6',
      modelKey: 'anthropic/claude-sonnet-4-6',
      name: 'Claude Sonnet 4.6',
      source: 'catalog',
      available: true,
      verified: true,
      tools: true,
      efforts: [],
    },
    {
      id: 'm-b1',
      connectionId: 'acct-b1',
      identityEpoch: 1,
      modelId: 'deepseek-chat',
      modelKey: 'deepseek/deepseek-chat',
      name: 'DeepSeek Chat',
      source: 'catalog',
      available: true,
      verified: true,
      tools: true,
      efforts: [],
    },
  ];
  for (const m of models) store.put(TABLE.model, m);

  const route: Route = {
    id: 'route-cf',
    version: 1,
    name: 'Pool Route',
    kind: 'modelRoute',
    strategy: 'order',
    enabled: true,
    autoFallback: options.autoFallback,
    candidates: [
      { connectionId: 'acct-a1', modelId: 'claude-sonnet-4-6', enabled: true },
      { connectionId: 'acct-a2', modelId: 'claude-sonnet-4-6', enabled: true },
      { connectionId: 'acct-b1', modelId: 'deepseek-chat', enabled: true },
    ],
  };
  store.put(TABLE.route, route);
  store.put(TABLE.settings, { id: 'cross-provider-handoff', policy: 'trust_configured_routes' });
  return { store, conns, route };
}

test('Cybersecurity refusal messages classify as MODEL_CONTENT_FILTERED', () => {
  assert.equal(
    isContentFilteredErrorMessage('invalid_request_error: Your request was flagged for possible cybersecurity risk.'),
    true,
  );
  assert.equal(isContentFilteredErrorMessage('Request rejected due to cybersecurity risk policy.'), true);
});

test('MODEL_CONTENT_FILTERED excludes all accounts sharing the same canonical model in dispatch and SwitchOffer', async () => {
  // 1. Auto-fallback dispatch skips Account A2 (same canonical model) and jumps directly to Model B
  const dir1 = mkdtempSync(join(tmpdir(), 'tidehand-cf-dispatch-'));
  const { store: store1 } = seedMultiAccountPool(dir1, { autoFallback: true });
  try {
    const tried: Array<{ conn: string; model: string }> = [];
    const res = await dispatch(
      store1,
      { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
      {
        pi: {
          tools: true,
          run: async (input: RuntimeInput) => {
            tried.push({ conn: input.connection.id, model: input.modelId });
            input.sent();
            if (input.modelId === 'claude-sonnet-4-6') {
              throw new RunError('MODEL_CONTENT_FILTERED', 'failed', false, {
                protocolMessage: 'Request flagged for possible cybersecurity risk',
              });
            }
            input.accepted();
            return { text: 'Handled by Model B' };
          },
        },
      } as unknown as Parameters<typeof dispatch>[2],
      {
        run: makeRun('run-cf-1'),
        prepared: {
          messages: [{ role: 'user', content: 'Audit firewall rules' }],
          selection: { kind: 'modelRoute', routeId: 'route-cf' },
          sessionMode: 'new_ephemeral',
          tools: [],
        },
        signal: new AbortController().signal,
        attempt: () => `att-${tried.length + 1}`,
        phase: () => {},
        delta: () => {},
        callTool: async () => ({}),
        ask: async () => ({ decision: 'deny' }),
      } satisfies Execution,
    );
    assert.equal(res.text, 'Handled by Model B');
    assert.deepEqual(
      tried,
      [
        { conn: 'acct-a1', model: 'claude-sonnet-4-6' },
        { conn: 'acct-b1', model: 'deepseek-chat' },
      ],
      'content-filter failover must skip sibling account of the same canonical model',
    );
  } finally {
    store1.close();
    rmSync(dir1, { recursive: true, force: true });
  }

  // 2. Manual SwitchOffer on MODEL_CONTENT_FILTERED also skips Account A2 and offers Model B
  const dir2 = mkdtempSync(join(tmpdir(), 'tidehand-cf-offer-'));
  const { store: store2, conns: conns2 } = seedMultiAccountPool(dir2, { autoFallback: false });
  try {
    const selection = { kind: 'modelRoute' as const, routeId: 'route-cf' };
    const snapshot = resolve(store2, selection, { reservations: false });
    const failedCandidate = snapshot.candidates.find((c) => c.connectionId === 'acct-a1')!;
    const offer = computeSwitchOffer(store2, {
      run: makeRun('run-cf-2'),
      selection,
      snapshot,
      failedCandidate,
      failedConnection: conns2[0]!,
      failureCode: 'MODEL_CONTENT_FILTERED',
      needsTools: false,
      hasImages: false,
    });
    assert.ok(offer, 'switchOffer should be computed');
    assert.equal(
      offer.candidate.modelId,
      'deepseek-chat',
      'SwitchOffer on MODEL_CONTENT_FILTERED must exclude sibling accounts of the same model',
    );
    assert.equal(
      offer.alternatives?.some((alt) => alt.modelId === 'claude-sonnet-4-6'),
      false,
    );
  } finally {
    store2.close();
    rmSync(dir2, { recursive: true, force: true });
  }
});

test('Antigravity classifies transient 400 INVALID_ARGUMENT and MODEL_PLACEHOLDER_M<n> as MODEL_UPSTREAM_TEMPORARY', () => {
  assert.equal(
    classifyAntigravityError('HTTP 400 INVALID_ARGUMENT: Request contains an invalid argument.'),
    'MODEL_UPSTREAM_TEMPORARY',
    'generic 400 INVALID_ARGUMENT must map to MODEL_UPSTREAM_TEMPORARY',
  );
  assert.equal(
    classifyAntigravityError('RPC failed: unknown model key MODEL_PLACEHOLDER_M18'),
    'MODEL_UPSTREAM_TEMPORARY',
    'placeholder catalog key error must map to MODEL_UPSTREAM_TEMPORARY',
  );
  assert.equal(
    classifyAntigravityError('INVALID_ARGUMENT: fieldViolations: contents[0].parts must be non-empty'),
    'MODEL_PROVIDER_FAILED',
    'field-level validation errors must NOT be misclassified as transient temporary errors',
  );
});

test('Two consecutive MODEL_NOT_FOUND failures on a route candidate trigger cooldown and route around it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-refusal-cooldown-'));
  const store = openWorkspace(dir);
  try {
    const c1: Connection = {
      id: 'ag-1',
      version: 1,
      name: 'AG 1',
      kind: 'pi',
      presetId: 'openai',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const c2: Connection = {
      id: 'ag-2',
      version: 1,
      name: 'AG 2',
      kind: 'pi',
      presetId: 'openai',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    store.put(TABLE.connection, c1);
    store.put(TABLE.connection, c2);
    store.put(TABLE.model, {
      id: 'm1',
      connectionId: 'ag-1',
      identityEpoch: 1,
      modelId: 'model-x',
      modelKey: 'openai/model-x',
      name: 'Model X',
      source: 'catalog',
      available: true,
      verified: true,
      tools: true,
      efforts: [],
    } satisfies Model);
    store.put(TABLE.model, {
      id: 'm2',
      connectionId: 'ag-2',
      identityEpoch: 1,
      modelId: 'model-y',
      modelKey: 'openai/model-y',
      name: 'Model Y',
      source: 'catalog',
      available: true,
      verified: true,
      tools: true,
      efforts: [],
    } satisfies Model);
    store.put(TABLE.route, {
      id: 'route-order',
      version: 1,
      name: 'Order Route',
      kind: 'modelRoute',
      strategy: 'order',
      enabled: true,
      autoFallback: true,
      candidates: [
        { connectionId: 'ag-1', modelId: 'model-x', enabled: true },
        { connectionId: 'ag-2', modelId: 'model-y', enabled: true },
      ],
    } satisfies Route);

    const runDispatch = async (idx: number) => {
      const tried: string[] = [];
      const res = await dispatch(
        store,
        { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
        {
          pi: {
            tools: true,
            run: async (input: RuntimeInput) => {
              tried.push(input.connection.id);
              input.sent();
              if (input.connection.id === 'ag-1') {
                throw new RunError('MODEL_NOT_FOUND', 'unexecuted', true);
              }
              input.accepted();
              return { text: `ok-${idx}` };
            },
          },
        } as unknown as Parameters<typeof dispatch>[2],
        {
          run: makeRun(`run-ref-${idx}`),
          prepared: {
            messages: [{ role: 'user', content: 'hello' }],
            selection: { kind: 'modelRoute', routeId: 'route-order' },
            sessionMode: 'new_ephemeral',
            tools: [],
          },
          signal: new AbortController().signal,
          attempt: () => `att-${idx}-${tried.length + 1}`,
          phase: () => {},
          delta: () => {},
          callTool: async () => ({}),
          ask: async () => ({ decision: 'deny' }),
        } satisfies Execution,
      );
      return { res, tried };
    };

    const r1 = await runDispatch(1);
    assert.deepEqual(r1.tried, ['ag-1', 'ag-2']);
    const r2 = await runDispatch(2);
    assert.deepEqual(r2.tried, ['ag-1', 'ag-2']);
    // After 2 consecutive MODEL_NOT_FOUND refusals on ag-1, 3rd dispatch must skip ag-1 directly!
    const r3 = await runDispatch(3);
    assert.deepEqual(
      r3.tried,
      ['ag-2'],
      'after 2 consecutive MODEL_NOT_FOUND refusals, candidate must be in cooldown and skipped on next turn',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M2: Antigravity classifies overflow, content filter, and permanent MIME/param errors ahead of transient 400', () => {
  const overflowMsg =
    'HTTP 400 INVALID_ARGUMENT: Request contains an invalid argument. maximum context length exceeded';
  assert.equal(isAntigravityTransientInvalidArgument(overflowMsg), false);
  assert.equal(classifyAntigravityError(overflowMsg), 'MODEL_CONTEXT_OVERFLOW');

  const contentFilterMsg = 'HTTP 400 INVALID_ARGUMENT: Request contains an invalid argument. PROHIBITED_CONTENT';
  assert.equal(isAntigravityTransientInvalidArgument(contentFilterMsg), false);
  assert.equal(classifyAntigravityError(contentFilterMsg), 'MODEL_CONTENT_FILTERED');

  const mimeMsg = 'HTTP 400 INVALID_ARGUMENT: Request contains an invalid argument. Unsupported MIME type image/tiff';
  assert.equal(isAntigravityTransientInvalidArgument(mimeMsg), false);
  assert.equal(classifyAntigravityError(mimeMsg), 'MODEL_PROVIDER_FAILED');

  const paramMsg = 'HTTP 400 INVALID_ARGUMENT: Request contains an invalid argument. invalid parameter temperature';
  assert.equal(isAntigravityTransientInvalidArgument(paramMsg), false);
  assert.equal(classifyAntigravityError(paramMsg), 'MODEL_PROVIDER_FAILED');
});

test('M2: Antigravity inner + outer dispatch retry caps total attempts on one candidate (never 6x) and single refusal strike decays after 30m', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-m2-retry-and-decay-'));
  const store = openWorkspace(dir);
  try {
    // Part A: Refusal strike decay after 30 minutes
    const t0 = 1_700_000_000_000;
    recordCandidateFailure(store, 'cand-decay', t0, { refusal: true });
    assert.equal(getRefusalCooldownCandidates(store, t0 + 1_000).has('cand-decay'), false);
    // 31 minutes later (> 30m decay window): 1st strike has expired, so a 2nd isolated refusal must NOT trigger cooldown
    recordCandidateFailure(store, 'cand-decay', t0 + 31 * 60_000, { refusal: true });
    assert.equal(
      getRefusalCooldownCandidates(store, t0 + 31 * 60_000 + 1_000).has('cand-decay'),
      false,
      'single refusal strike must decay after 30m without triggering cooldown',
    );
    // Another refusal 5 minutes later (within 30m) MUST trigger cooldown
    recordCandidateFailure(store, 'cand-decay', t0 + 36 * 60_000, { refusal: true });
    assert.equal(
      getRefusalCooldownCandidates(store, t0 + 36 * 60_000 + 1_000).has('cand-decay'),
      true,
      'two refusals within 30m must enter cooldown',
    );

    // Part B: Combined inner + outer retry cap on MODEL_UPSTREAM_TEMPORARY (retriesExhausted prevents 6x multiplication)
    const conn: Connection = {
      id: 'ag-cap-1',
      version: 1,
      name: 'AG Cap',
      kind: 'antigravity',
      authMode: 'api-key',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const model: Model = {
      id: 'm-ag-cap-1',
      connectionId: 'ag-cap-1',
      identityEpoch: 1,
      modelId: 'gemini-3-pro-high',
      modelKey: 'antigravity/gemini-3-pro-high',
      name: 'Gemini 3 Pro',
      source: 'catalog',
      available: true,
      verified: true,
      tools: true,
      efforts: [],
    };
    store.put(TABLE.connection, conn);
    store.put(TABLE.model, model);

    // Simulate a runtime whose internal evict+retry ran once (2 attempts total) and tags retriesExhausted: true
    let outerCalls = 0;
    const antigravityWrapped = {
      tools: true,
      run: async (input: RuntimeInput) => {
        outerCalls += 1;
        input.sent();
        throw new RunError('MODEL_UPSTREAM_TEMPORARY', 'unexecuted', true, {
          protocolMessage: 'HTTP 400 INVALID_ARGUMENT: Request contains an invalid argument.',
          retriesExhausted: true,
        });
      },
    };
    await assert.rejects(
      dispatch(
        store,
        { get: async () => 'gemini-key', set: async () => {}, remove: async () => {} },
        { antigravity: antigravityWrapped } as unknown as Parameters<typeof dispatch>[2],
        {
          run: makeRun('run-ag-cap'),
          prepared: {
            messages: [{ role: 'user', content: 'hi' }],
            selection: { kind: 'direct', connectionId: 'ag-cap-1', modelId: 'gemini-3-pro-high' },
            sessionMode: 'new_ephemeral',
            tools: [],
          },
          signal: new AbortController().signal,
          attempt: () => `att-${outerCalls + 1}`,
          phase: () => {},
          delta: () => {},
          callTool: async () => ({}),
          ask: async () => ({ decision: 'deny' }),
        } satisfies Execution,
      ),
      /MODEL_UPSTREAM_TEMPORARY/,
    );
    assert.equal(
      outerCalls,
      1,
      'dispatch must not multiply retries when antigravity already exhausted its internal retry',
    );
    // Confirm createAntigravity still constructs cleanly
    assert.equal(typeof createAntigravity, 'function');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
