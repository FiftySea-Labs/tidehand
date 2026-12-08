import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type Execution, type PromptMessage, type Run } from '../../shared/host';
import { estimateTokens } from '../context/tokens';
import { computeHarnessSessionKey } from '../context/session-keys';
import {
  COMPACTION_FAILURE_LIMIT,
  COMPACTION_INEFFECTIVE_LIMIT,
  evaluateAutoCompactionGuard,
  readCompactionGuard,
  recordAutoCompactionFailure,
  recordAutoCompactionSuccess,
  resetCompactionGuard,
} from '../domains/compaction-guard';
import { createSideQuestion } from '../domains/side-question';
import { openWorkspace } from '../storage/sqlite';
import { applyAnthropicPromptCaching } from './anthropic-prompt-cache';
import { classifyCacheOptionRejection } from './cache-compat';
import { createClaude } from './claude';
import { createCodex } from './codex';
import { ContinuationCompactor } from './continuation-compactor';
import { buildEmergencyOverflowMessages, dispatch } from './dispatch';
import { resolveExecutionProfile } from './execution-profile';
import { piProxy } from './pi-proxy';
import { ChildProcesses } from './process';
import {
  applyInlineImageHysteresis,
  defaultInlineMediaBudget,
  isRequestSizeOrImageLimitError,
  tightenMediaBudgetAfterRejection,
} from './request-size-control';
import { TABLE } from './routes';
import {
  isContextOverflowErrorMessage,
  isRefusedSessionMessage,
  RunError,
  type Connection,
  type Kind,
  type Model,
  type OwnedSession,
  type Runtime,
  type RuntimeInput,
  type Secrets,
} from './types';

function makeConnection(overrides: Partial<Connection> = {}): Connection {
  return {
    id: 'conn-p4',
    version: 1,
    name: 'Test API',
    kind: 'pi',
    enabled: true,
    identityEpoch: 1,
    authMode: 'api-key',
    presetId: 'openai-api',
    protocol: 'openai-chat',
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
    ...overrides,
  };
}

function makeModel(overrides: Partial<Model> = {}): Model {
  return {
    id: 'model-p4',
    connectionId: 'conn-p4',
    identityEpoch: 1,
    modelId: 'gpt-4o',
    modelKey: 'gpt-4o',
    name: 'GPT-4o',
    source: 'catalog',
    available: true,
    verified: true,
    tools: true,
    images: true,
    efforts: [],
    contextWindow: 32_000,
    protocol: 'openai-chat',
    ...overrides,
  };
}

const dummySecrets: Secrets = {
  async get() {
    return JSON.stringify({ apiKey: 'sk-test-key' });
  },
  async set() {},
  async remove() {},
};

function makeStubRuntimes(overridePi: Runtime): Record<Kind, Runtime> {
  const unused: Runtime = {
    tools: true,
    async run() {
      throw new Error('unused runtime');
    },
  };
  return {
    pi: overridePi,
    codex: unused,
    claude: unused,
    opencode: unused,
    antigravity: unused,
    'acp-plugin': unused,
  };
}

test('PR 4: ContinuationCompactor compacts oldest tool results, preserves spill resultId, keeps recent 4, and locks stubs for KV cache stability', () => {
  const compactor = new ContinuationCompactor({
    triggerChars: 6_000,
    targetChars: 2_500,
    keepRecentTools: 4,
  });

  const makePayload = (label: string, len: number) => `${label}:HEAD:${'x'.repeat(len)}:TAIL:${label}`;
  const spillPayload = JSON.stringify({
    overflowTruncated: true,
    toolName: 'read_file',
    resultId: 'tr_spill_42',
    totalChars: 48_000,
    preview: 'P'.repeat(2_200),
  });

  const callNames = new Map<string, string>([
    ['c1', 'read_file'],
    ['c2', 'bash'],
    ['c3', 'grep'],
    ['c4', 'ls'],
    ['c5', 'cat'],
    ['c6', 'stat'],
    ['c7', 'diff'],
  ]);

  // Step 1: 6 tool calls -> c1 and c2 are evictable while c3..c6 (last 4) stay verbatim.
  const step1: Data[] = [
    { role: 'tool', tool_call_id: 'c1', content: spillPayload },
    { role: 'tool', tool_call_id: 'c2', content: makePayload('c2', 2_400) },
    { role: 'tool', tool_call_id: 'c3', content: makePayload('c3', 1_200) },
    { role: 'tool', tool_call_id: 'c4', content: makePayload('c4', 1_200) },
    { role: 'tool', tool_call_id: 'c5', content: makePayload('c5', 1_200) },
    { role: 'tool', tool_call_id: 'c6', content: makePayload('c6', 1_200) },
  ];

  const out1 = compactor.compactChatContinuation(step1, callNames);
  assert.equal(out1.compactedCount, 2);
  const c1Stub1 = String(out1.items[0]!.content);
  const c2Stub1 = String(out1.items[1]!.content);
  assert.match(c1Stub1, /tr_spill_42/u);
  assert.match(c1Stub1, /read_tool_result/u);
  assert.match(c2Stub1, /compacted in continuation/u);
  // Last 4 tool outputs remain untouched.
  assert.equal(out1.items[2]!.content, step1[2]!.content);
  assert.equal(out1.items[5]!.content, step1[5]!.content);

  // Step 2: Append c7 -> earlier compacted stubs c1 & c2 MUST remain byte-identical!
  const step2: Data[] = [...step1, { role: 'tool', tool_call_id: 'c7', content: makePayload('c7', 1_500) }];
  const out2 = compactor.compactChatContinuation(step2, callNames);
  assert.equal(String(out2.items[0]!.content), c1Stub1);
  assert.equal(String(out2.items[1]!.content), c2Stub1);
  assert.ok(out2.compactedCount >= 2);

  // Also verify Responses API `function_call_output` path.
  const respCompactor = new ContinuationCompactor({
    triggerChars: 5_000,
    targetChars: 2_000,
    keepRecentTools: 4,
  });
  const respItems: Data[] = [
    { type: 'function_call_output', call_id: 'c1', output: spillPayload },
    { type: 'function_call_output', call_id: 'c2', output: makePayload('c2', 2_400) },
    { type: 'function_call_output', call_id: 'c3', output: makePayload('c3', 1_000) },
    { type: 'function_call_output', call_id: 'c4', output: makePayload('c4', 1_000) },
    { type: 'function_call_output', call_id: 'c5', output: makePayload('c5', 1_000) },
    { type: 'function_call_output', call_id: 'c6', output: makePayload('c6', 1_000) },
  ];
  const respOut = respCompactor.compactResponsesContinuation(respItems, callNames);
  assert.equal(respOut.compactedCount, 2);
  assert.match(String(respOut.items[0]!.output), /tr_spill_42/u);
  assert.equal(respOut.items[5]!.output, respItems[5]!.output);
});

test('PR 4: applyInlineImageHysteresis enforces family caps (GPT 50->22, Claude 100->44) and keeps historical prefixes byte-stable', () => {
  const gptBudget = defaultInlineMediaBudget('gpt-4o');
  assert.equal(gptBudget.triggerImages, 50);
  assert.equal(gptBudget.targetImages, 22);

  const claudeBudget = defaultInlineMediaBudget('claude-sonnet-4-5');
  assert.equal(claudeBudget.triggerImages, 100);
  assert.equal(claudeBudget.targetImages, 44);

  // Build 51 user+assistant turns each carrying 1 image on GPT -> crosses 50 and offloads down to 22.
  const makeTurns = (count: number): PromptMessage[] => {
    const msgs: PromptMessage[] = [{ role: 'system', content: 'System prompt' }];
    for (let i = 1; i <= count; i += 1) {
      msgs.push({
        role: 'user',
        content: `Turn ${i}`,
        parts: [
          {
            type: 'image',
            attachmentId: `att-${i}`,
            path: `/tmp/img-${i}.png`,
            mimeType: 'image/png',
            name: `img-${i}.png`,
          },
        ],
      });
      if (i < count) {
        msgs.push({ role: 'assistant', content: `Ack ${i}` });
      }
    }
    return msgs;
  };

  const turns51 = makeTurns(51);
  const res51 = applyInlineImageHysteresis(turns51, gptBudget, { measureFileBytes: () => 20_000 });
  assert.equal(res51.changed, true);
  assert.equal(res51.retainedImages, 22);
  assert.equal(res51.removedImages, 29);
  assert.equal(res51.messages[1]!.parts, undefined);
  assert.match(res51.messages[1]!.content, /Media omitted to keep request within budget/u);
  assert.match(res51.messages[1]!.content, /\/tmp\/img-1\.png/u);

  // Appending 1 more turn (23 retained <= 50 trigger) MUST NOT re-evict or alter any earlier message bytes!
  const turns52 = makeTurns(52);
  const res52 = applyInlineImageHysteresis(turns52, gptBudget, { measureFileBytes: () => 20_000 });
  assert.equal(res52.retainedImages, 23);
  assert.equal(res52.removedImages, 29);
  for (let i = 0; i < turns51.length - 1; i += 1) {
    assert.deepEqual(res52.messages[i], res51.messages[i], `historical message ${i} drifted`);
  }

  // Tightening helper reduces thresholds aggressively after 413/image rejection.
  const tightened = tightenMediaBudgetAfterRejection(gptBudget);
  assert.ok((tightened.triggerImages ?? 999) < (gptBudget.triggerImages ?? 0));
  assert.ok(tightened.triggerBytes < gptBudget.triggerBytes);
  assert.equal(isRequestSizeOrImageLimitError(413, ''), true);
  assert.equal(isRequestSizeOrImageLimitError(400, '{"error":{"message":"too many images in request"}}'), true);
});

test('PR 4: piProxy reactively tightens inline image budget on HTTP 413 and succeeds on single retry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p4-img-'));
  try {
    // Write 1x1 valid PNG files on disk so encodeOpenAiMessage can base64-encode them.
    const pngBytes = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082',
      'hex',
    );
    const imgPaths: string[] = [];
    for (let i = 1; i <= 10; i += 1) {
      const p = join(dir, `shot-${i}.png`);
      writeFileSync(p, pngBytes);
      imgPaths.push(p);
    }

    const receivedBodies: Data[] = [];
    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Data;
        receivedBodies.push(parsed);
        const inlineCount = (parsed.messages as Data[]).reduce((acc, m) => {
          if (!Array.isArray(m.content)) return acc;
          return acc + (m.content as Data[]).filter((part) => part.type === 'image_url').length;
        }, 0);
        if (inlineCount > 4) {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Request too large: too many images' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-p4-413',
            object: 'chat.completion',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'Recovered after tightening' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const port = (upstream.address() as { port: number }).port;

    const messages: PromptMessage[] = [{ role: 'system', content: 'You are helpful.' }];
    for (let i = 0; i < imgPaths.length; i += 1) {
      messages.push({
        role: 'user',
        content: `Inspect image ${i + 1}`,
        parts: [
          {
            type: 'image',
            attachmentId: `att-shot-${i + 1}`,
            path: imgPaths[i]!,
            mimeType: 'image/png',
            name: `shot-${i + 1}.png`,
          },
        ],
      });
      if (i < imgPaths.length - 1) messages.push({ role: 'assistant', content: `Saw ${i + 1}` });
    }

    const proxy = await piProxy({
      connection: makeConnection({ baseUrl: `http://127.0.0.1:${port}/v1`, protocol: 'openai-chat' }),
      modelId: 'custom-vision-model',
      protocol: 'openai-chat',
      credentials: { apiKey: 'sk-test' },
      messages,
      tools: [],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent() {},
      accepted() {},
      delta() {},
      async callTool() {
        return {};
      },
      async ask() {
        return {};
      },
    });

    try {
      const resp = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'custom-vision-model', messages: [], stream: false }),
      });
      assert.equal(resp.status, 200);
      assert.equal(receivedBodies.length, 2, 'Expected initial 413 followed by single tightened retry');
      const countImages = (body: Data) =>
        (body.messages as Data[]).reduce(
          (acc, m) =>
            acc + (Array.isArray(m.content) ? (m.content as Data[]).filter((p) => p.type === 'image_url').length : 0),
          0,
        );
      assert.equal(countImages(receivedBodies[0]!), 10);
      assert.ok(countImages(receivedBodies[1]!) <= 4);
    } finally {
      proxy.close();
      upstream.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PR 4: piProxy classifies context_length_exceeded 400 as MODEL_CONTEXT_OVERFLOW without wasting cache-stripping retries', async () => {
  assert.equal(isContextOverflowErrorMessage('maximum context length is 128000 tokens'), true);
  assert.equal(isContextOverflowErrorMessage('prompt is too long: 210000 tokens > 200000 maximum'), true);
  assert.equal(isContextOverflowErrorMessage('上下文长度超出模型限制'), true);
  assert.equal(isContextOverflowErrorMessage('invalid api key'), false);

  let hitCount = 0;
  const upstream = createServer((req, res) => {
    hitCount += 1;
    req.resume();
    req.on('end', () => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            type: 'invalid_request_error',
            code: 'context_length_exceeded',
            message:
              'This model maximum context length is 32000 tokens, however your messages resulted in 41000 tokens.',
          },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const port = (upstream.address() as { port: number }).port;

  const proxy = await piProxy({
    connection: makeConnection({ baseUrl: `http://127.0.0.1:${port}/v1`, protocol: 'openai-chat' }),
    modelId: 'gpt-4o',
    protocol: 'openai-chat',
    credentials: { apiKey: 'sk-test' },
    messages: [
      { role: 'system', content: 'System' },
      { role: 'user', content: 'Huge prompt' },
    ],
    tools: [],
    promptCacheKey: 'th_overflow_session',
    sessionMode: 'new_ephemeral',
    signal: new AbortController().signal,
    sent() {},
    accepted() {},
    delta() {},
    async callTool() {
      return {};
    },
    async ask() {
      return {};
    },
  });

  try {
    const resp = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o', messages: [], stream: true }),
    });
    assert.equal(resp.status, 400);
    assert.equal(hitCount, 1, 'Must not waste cache-option stripping retries on context_length_exceeded');
    assert.equal(proxy.error(), 'MODEL_CONTEXT_OVERFLOW');
    assert.equal(proxy.rejectedBeforeExecution(), true);
    assert.equal(proxy.errorDetail()?.reason, 'CONTEXT_LENGTH_EXCEEDED');
  } finally {
    proxy.close();
    upstream.close();
  }
});

test('PR 4: dispatch performs single-shot two-level emergency recovery on MODEL_CONTEXT_OVERFLOW and never infinite-loops', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p4-dispatch-'));
  const store = openWorkspace(dir);
  try {
    const conn = makeConnection();
    const model = makeModel({ contextWindow: 16_000 });
    store.put(TABLE.connection, conn);
    store.put(TABLE.model, model);

    // Seed a multi-turn conversation large enough for Level 1 compaction.
    const longHistory: PromptMessage[] = [
      { role: 'system', content: 'You are a helpful coding assistant.' },
      { role: 'user', content: `Earlier requirement 1: ${'A'.repeat(4_000)}` },
      { role: 'assistant', content: `Earlier analysis 1: ${'B'.repeat(4_000)}` },
      { role: 'user', content: `Earlier requirement 2: ${'C'.repeat(4_000)}` },
      { role: 'assistant', content: `Earlier analysis 2: ${'D'.repeat(4_000)}` },
      { role: 'user', content: 'Please summarize the final architecture.' },
    ];

    const level1Check = buildEmergencyOverflowMessages({
      currentMessages: longHistory,
      contextWindow: 16_000,
      handoffMessages: () => [
        { role: 'system', content: 'Work with the current user input.' },
        longHistory[longHistory.length - 1]!,
      ],
    });
    assert.equal(level1Check?.level, 1);
    assert.equal(level1Check?.messages.length, 2);
    assert.match(level1Check!.messages[0]!.content, /Emergency context summary/u);

    // Case 1: Attempt 1 fails with MODEL_CONTEXT_OVERFLOW -> Level 1 recovery succeeds on Attempt 2.
    const seenInputs: RuntimeInput[] = [];
    const recoveringRuntime: Runtime = {
      tools: true,
      async run(input) {
        seenInputs.push(input);
        input.sent();
        if (seenInputs.length === 1) {
          throw new RunError('MODEL_CONTEXT_OVERFLOW', 'unexecuted', true, {
            reason: 'CONTEXT_LENGTH_EXCEEDED',
            protocolMessage: 'maximum context length exceeded',
          });
        }
        input.accepted();
        input.delta('Recovered answer');
        return { text: 'Recovered answer', handle: 'fresh-handle-after-overflow' };
      },
    };

    const run: Run = {
      id: 'run-overflow-1',
      request: {
        requestId: 'req-overflow-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
        input: { text: 'Please summarize the final architecture.' },
      },
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const phases: Array<{ phase: string; data?: Data }> = [];
    const execution: Execution = {
      run,
      prepared: {
        selection: { kind: 'direct', connectionId: conn.id, modelId: model.modelId },
        messages: longHistory,
        tools: [],
        sessionMode: 'resume_owned',
        sessionRef: 'sess-1',
        contextFingerprint: 'fp-1',
        metadata: { handoffSystem: 'Work with the current user input.' },
      },
      signal: new AbortController().signal,
      attempt: () => `att-${seenInputs.length + 1}`,
      delta: () => {},
      phase: (_id, phase, data) => {
        phases.push({ phase, data });
      },
      callTool: async () => ({}),
      ask: async () => ({}),
    };

    const result = await dispatch(store, dummySecrets, makeStubRuntimes(recoveringRuntime), execution);
    assert.equal(result.text, 'Recovered answer');
    assert.equal(seenInputs.length, 2);
    assert.equal(seenInputs[1]!.messages.length, 2);
    assert.match(seenInputs[1]!.messages[0]!.content, /Emergency context summary/u);
    assert.equal(seenInputs[1]!.handle, undefined, 'Stale handle must be cleared on overflow recovery');
    assert.ok(phases.some((p) => p.data?.overflowRecoveryLevel === 1));

    // Case 2: All attempts overflow -> escalates Level 1 -> Level 2 and stops cleanly after 3 total attempts.
    let alwaysOverflowCalls = 0;
    const alwaysOverflowPhases: Array<{ phase: string; data?: Data }> = [];
    const alwaysOverflowExecution: Execution = {
      ...execution,
      phase: (_id, phase, data) => {
        alwaysOverflowPhases.push({ phase, data });
      },
    };
    const alwaysOverflowRuntime: Runtime = {
      tools: true,
      async run(input) {
        alwaysOverflowCalls += 1;
        input.sent();
        throw new RunError('MODEL_CONTEXT_OVERFLOW', 'unexecuted', true, {
          reason: 'CONTEXT_LENGTH_EXCEEDED',
        });
      },
    };
    await assert.rejects(
      () => dispatch(store, dummySecrets, makeStubRuntimes(alwaysOverflowRuntime), alwaysOverflowExecution),
      (err: unknown) => {
        assert.ok(err instanceof HostError);
        assert.equal(err.code, 'MODEL_CONTEXT_OVERFLOW');
        assert.equal(err.details?.contextWindow, 16_000);
        assert.equal(typeof err.details?.estimatedTokens, 'number');
        return true;
      },
    );
    assert.equal(alwaysOverflowCalls, 3, 'Overflow recovery must escalate Level 1 -> Level 2 and stop cleanly');
    assert.ok(alwaysOverflowPhases.some((p) => p.data?.overflowRecoveryLevel === 1));
    assert.ok(alwaysOverflowPhases.some((p) => p.data?.overflowRecoveryLevel === 2));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PR 4: compaction-guard enforces growth gate, ineffective/failure circuit breakers, relief reset, and SQLite persistence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p4-guard-'));
  let store = openWorkspace(dir);
  try {
    const sessionId = 'sess-storm-1';
    const windowTokens = 100_000;
    const threshold = 0.8;

    // Initial check allowed.
    assert.deepEqual(evaluateAutoCompactionGuard(store, sessionId, { usedTokens: 82_000, windowTokens, threshold }), {
      allowed: true,
    });

    // 1st low-yield compaction (82k -> 78k, ~4.8% yield < 15% and still >= 70% relief watermark).
    recordAutoCompactionSuccess(store, sessionId, {
      beforeTokens: 82_000,
      afterTokens: 78_000,
      windowTokens,
      threshold,
    });
    assert.equal(readCompactionGuard(store, sessionId).ineffectiveCompactions, 1);

    // Growth gate blocks immediately when growth < 5% (5,000 tokens): 78k + 2k = 80k < 83k.
    assert.deepEqual(evaluateAutoCompactionGuard(store, sessionId, { usedTokens: 80_000, windowTokens, threshold }), {
      allowed: false,
      reason: 'insufficient_growth',
    });

    // Once growth >= 5% (84k >= 83k), allowed again.
    assert.deepEqual(evaluateAutoCompactionGuard(store, sessionId, { usedTokens: 84_000, windowTokens, threshold }), {
      allowed: true,
    });

    // 2nd consecutive low-yield compaction trips the ineffective circuit breaker.
    recordAutoCompactionSuccess(store, sessionId, {
      beforeTokens: 84_000,
      afterTokens: 81_000,
      windowTokens,
      threshold,
    });
    assert.equal(readCompactionGuard(store, sessionId).ineffectiveCompactions, COMPACTION_INEFFECTIVE_LIMIT);
    assert.deepEqual(evaluateAutoCompactionGuard(store, sessionId, { usedTokens: 92_000, windowTokens, threshold }), {
      allowed: false,
      reason: 'tripped_ineffective',
    });

    // Relief reset: if usage drops below threshold - 0.10 (70%), ineffective breaker clears automatically.
    assert.deepEqual(evaluateAutoCompactionGuard(store, sessionId, { usedTokens: 65_000, windowTokens, threshold }), {
      allowed: false,
      reason: 'insufficient_growth',
    });
    assert.equal(readCompactionGuard(store, sessionId).ineffectiveCompactions, 0);

    // Failure breaker persists across SQLite workspace reopen.
    recordAutoCompactionFailure(store, sessionId);
    recordAutoCompactionFailure(store, sessionId);
    assert.equal(readCompactionGuard(store, sessionId).failedCompactions, COMPACTION_FAILURE_LIMIT);
    store.close();

    store = openWorkspace(dir);
    assert.deepEqual(evaluateAutoCompactionGuard(store, sessionId, { usedTokens: 95_000, windowTokens, threshold }), {
      allowed: false,
      reason: 'tripped_failed',
    });

    // Manual reset clears breaker completely.
    resetCompactionGuard(store, sessionId);
    assert.deepEqual(evaluateAutoCompactionGuard(store, sessionId, { usedTokens: 95_000, windowTokens, threshold }), {
      allowed: true,
    });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PR 4: Side Question causes zero perturbation to primary OwnedSession, memory snapshots, and promptCacheKey', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p4-sideq-'));
  const store = openWorkspace(dir);
  try {
    const conn = makeConnection();
    const model = makeModel();
    store.put(TABLE.connection, conn);
    store.put(TABLE.model, model);

    // Seed a BOT, a primary session, an OwnedSession row, and a frozen memory snapshot.
    const botId = 'bot-sideq';
    const sessionId = 'sess-sideq';
    store.put('bots', {
      id: botId,
      version: 1,
      name: 'Alpha',
      role: 'Primary coding assistant',
      archived: false,
      historyEpoch: 1,
      selection: { kind: 'direct', connectionId: conn.id, modelId: model.modelId },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    store.put('bot_sessions', {
      id: sessionId,
      version: 1,
      botId,
      title: 'Main chat',
      purpose: 'chat',
      archived: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      nextSeq: 3,
      completedSeq: 2,
    });
    store.put('messages', {
      id: 'm1',
      botId,
      sessionId,
      seq: 1,
      role: 'user',
      text: 'Explain prompt caching breakpoints.',
      createdAt: Date.now() - 2_000,
    });
    store.put('messages', {
      id: 'm2',
      botId,
      sessionId,
      seq: 2,
      role: 'assistant',
      text: 'Breakpoints anchor static prefixes so subsequent turns hit KV cache.',
      createdAt: Date.now() - 1_000,
    });

    const ownedSessionBefore: OwnedSession = {
      id: 'owned-key-primary',
      connectionId: conn.id,
      identityEpoch: 1,
      modelId: model.modelId,
      fingerprint: 'fp-primary-stable',
      handle: 'native-handle-primary',
    };
    store.put<OwnedSession>(TABLE.session, ownedSessionBefore);
    const memorySnapshotBefore = {
      id: `snap:${sessionId}`,
      botId,
      sessionId,
      items: [{ id: 'mem-1', text: 'Prefers concise TypeScript' }],
      createdAt: Date.now() - 5_000,
    };
    store.put('memory_session_snapshots', memorySnapshotBefore);

    const capturedSideInputs: RuntimeInput[] = [];
    const runtime: Runtime = {
      tools: true,
      async run(input) {
        capturedSideInputs.push(input);
        input.sent();
        input.accepted();
        input.delta('Side answer: yes, breakpoints stay isolated.');
        return { text: 'Side answer: yes, breakpoints stay isolated.' };
      },
    };
    const sideQuestion = createSideQuestion(store, {
      execute: (exec) => dispatch(store, dummySecrets, makeStubRuntimes(runtime), exec),
    } as Parameters<typeof createSideQuestion>[1]);

    const res = await sideQuestion.ask({
      botId,
      sessionId,
      question: 'Does this disturb the main cache?',
    });
    assert.match(res.answer, /breakpoints stay isolated/u);
    assert.equal(capturedSideInputs.length, 1);

    const sideInput = capturedSideInputs[0]!;
    assert.equal(sideInput.sessionMode, 'new_ephemeral');
    assert.deepEqual(sideInput.tools, []);
    assert.equal(sideInput.promptCacheKey, undefined, 'Side Question must never reuse primary promptCacheKey');
    assert.equal(sideInput.handle, undefined, 'Side Question must never inherit primary session handle');

    // Primary OwnedSession and frozen memory snapshots remain byte-for-byte identical.
    assert.deepEqual(store.get<OwnedSession>(TABLE.session, ownedSessionBefore.id), ownedSessionBefore);
    assert.deepEqual(store.get('memory_session_snapshots', memorySnapshotBefore.id), memorySnapshotBefore);
    assert.equal(store.list(TABLE.session).length, 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR regression #1 & suggested #2: non-SIWC piProxy preserves 1.4 MiB screenshots on turn 1 and observed-size 413 tightening offloads 2x1 MiB images', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-cr-img-budget-'));
  try {
    // 1.4 MiB PNG buffer (valid PNG header + padding).
    const pngHeader = Buffer.from('89504e470d0a1a0a', 'hex');
    const img1400k = join(dir, 'mac-screenshot-1.4m.png');
    writeFileSync(img1400k, Buffer.concat([pngHeader, Buffer.alloc(1_400 * 1024 - pngHeader.length, 0x41)]));

    const img1mA = join(dir, 'img-1m-a.png');
    const img1mB = join(dir, 'img-1m-b.png');
    writeFileSync(img1mA, Buffer.concat([pngHeader, Buffer.alloc(1_000 * 1024 - pngHeader.length, 0x42)]));
    writeFileSync(img1mB, Buffer.concat([pngHeader, Buffer.alloc(1_000 * 1024 - pngHeader.length, 0x43)]));

    // 1) Verify 1.4 MiB screenshot is NOT stripped on non-SIWC Anthropic direct proxy!
    let anthReceived: Data | undefined;
    const anthUpstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        anthReceived = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Data;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'msg-cr-1',
            type: 'message',
            role: 'assistant',
            content: [{ type: 'text', text: 'I see the screenshot.' }],
            usage: { input_tokens: 500, output_tokens: 10 },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => anthUpstream.listen(0, '127.0.0.1', resolve));
    const anthPort = (anthUpstream.address() as { port: number }).port;

    const anthProxy = await piProxy({
      connection: makeConnection({
        baseUrl: `http://127.0.0.1:${anthPort}/v1`,
        presetId: 'anthropic-api',
        protocol: 'anthropic-messages',
      }),
      modelId: 'claude-sonnet-4-5',
      protocol: 'anthropic-messages',
      credentials: { apiKey: 'sk-ant-test' },
      messages: [
        { role: 'system', content: 'You are helpful.' },
        {
          role: 'user',
          content: 'Inspect this screenshot.',
          parts: [
            {
              type: 'image',
              attachmentId: 'att-mac-1400k',
              path: img1400k,
              mimeType: 'image/png',
              name: 'mac-screenshot-1.4m.png',
            },
          ],
        },
      ],
      tools: [],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent() {},
      accepted() {},
      delta() {},
      async callTool() {
        return {};
      },
      async ask() {
        return {};
      },
    });
    try {
      const resp = await fetch(`${anthProxy.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'claude-sonnet-4-5', messages: [], stream: false }),
      });
      assert.equal(resp.status, 200);
      const userBlocks = ((anthReceived?.messages as Data[])?.[0]?.content ?? []) as Data[];
      assert.equal(
        userBlocks.some((b) => b.type === 'image'),
        true,
        '1.4 MiB screenshot must reach Anthropic upstream intact',
      );
      assert.equal(
        JSON.stringify(anthReceived).includes('Media omitted'),
        false,
        'Must not silently strip a 1.4 MiB screenshot on Turn 1',
      );
    } finally {
      anthProxy.close();
      anthUpstream.close();
    }

    // 2) Verify 2 x 1 MiB images hitting a 2 MiB reverse-proxy 413 actually tighten and offload the older image!
    const sizesSeen: number[] = [];
    const imgCountsSeen: number[] = [];
    const proxy413 = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const buf = Buffer.concat(chunks);
        sizesSeen.push(buf.byteLength);
        const parsed = JSON.parse(buf.toString('utf8')) as Data;
        const imgCount = (parsed.messages as Data[]).reduce(
          (acc, m) =>
            acc + (Array.isArray(m.content) ? (m.content as Data[]).filter((p) => p.type === 'image_url').length : 0),
          0,
        );
        imgCountsSeen.push(imgCount);
        if (buf.byteLength > 2 * 1024 * 1024) {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Payload Too Large' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-cr-413',
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok after tighten' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 120, completion_tokens: 10, total_tokens: 130 },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => proxy413.listen(0, '127.0.0.1', resolve));
    const port413 = (proxy413.address() as { port: number }).port;

    const openaiProxy = await piProxy({
      connection: makeConnection({ baseUrl: `http://127.0.0.1:${port413}/v1`, protocol: 'openai-chat' }),
      modelId: 'gpt-4o',
      protocol: 'openai-chat',
      credentials: { apiKey: 'sk-test' },
      messages: [
        { role: 'system', content: 'System' },
        {
          role: 'user',
          content: 'First 1MB image',
          parts: [{ type: 'image', attachmentId: 'a1', path: img1mA, mimeType: 'image/png', name: 'img-1m-a.png' }],
        },
        { role: 'assistant', content: 'Saw first' },
        {
          role: 'user',
          content: 'Second 1MB image',
          parts: [{ type: 'image', attachmentId: 'a2', path: img1mB, mimeType: 'image/png', name: 'img-1m-b.png' }],
        },
      ],
      tools: [],
      sessionMode: 'new_ephemeral',
      signal: new AbortController().signal,
      sent() {},
      accepted() {},
      delta() {},
      async callTool() {
        return {};
      },
      async ask() {
        return {};
      },
    });
    try {
      const resp = await fetch(`${openaiProxy.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-4o', messages: [], stream: false }),
      });
      assert.equal(resp.status, 200);
      assert.deepEqual(imgCountsSeen, [2, 1], 'Expected 2 images on initial 413, then 1 retained image on retry');
      assert.ok(sizesSeen[0]! > 2 * 1024 * 1024);
      assert.ok(sizesSeen[1]! < 2 * 1024 * 1024);
    } finally {
      openaiProxy.close();
      proxy413.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR regression #3 & suggested #1/#3/#5/#6: CLI overflow separation, CJK-aware recovery, nested 400 classification, beta header merge, and multimodal cache breakpoint', async () => {
  // 1) Blocker #3: Context overflow phrases are cleanly separated from session-refused detection.
  assert.equal(isRefusedSessionMessage('prompt is too long: 210000 tokens > 200000 maximum'), false);
  assert.equal(isRefusedSessionMessage('context_length_exceeded'), false);
  assert.equal(isContextOverflowErrorMessage('prompt is too long: 210000 tokens > 200000 maximum'), true);
  assert.equal(isRefusedSessionMessage('invalid_session_id: sess-expired'), true);

  // 2) Suggestion #6: Dense CJK history compacts cleanly within 50% of windowTokens using CJK-aware estimateTokens().
  const denseChineseTurns: PromptMessage[] = [
    { role: 'system', content: '你是一名资深架构师。' },
    { role: 'user', content: '需求一：'.concat('中'.repeat(30_000)) },
    { role: 'assistant', content: '分析一：'.concat('文'.repeat(30_000)) },
    { role: 'user', content: '请基于以上内容总结最终设计：'.concat('测'.repeat(40_000)) },
  ];
  const recoveredCjk = buildEmergencyOverflowMessages({
    currentMessages: denseChineseTurns,
    contextWindow: 32_000,
    handoffMessages: () => [
      { role: 'system', content: '处理当前输入。' },
      denseChineseTurns[denseChineseTurns.length - 1]!,
    ],
  });
  assert.ok(recoveredCjk);
  const totalCjkTokens = recoveredCjk.messages.reduce((sum, m) => sum + estimateTokens(m.content), 0);
  assert.ok(
    totalCjkTokens <= 16_500,
    `Expected CJK emergency compaction <= ~50% of 32k window, got ${totalCjkTokens} tokens`,
  );

  // 3) Suggestion #1: Nested param paths & "Invalid value" on cache fields classify as explicit; content_policy returns undefined.
  assert.deepEqual(
    classifyCacheOptionRejection(400, '{"error":{"message":"cache_control.ttl: Invalid value \\"1h\\""}}'),
    { scope: 'extended_ttl', evidence: 'explicit' },
  );
  assert.deepEqual(
    classifyCacheOptionRejection(400, '{"error":{"message":"Invalid value for parameter prompt_cache_key"}}'),
    { scope: 'prompt_cache', evidence: 'explicit' },
  );
  assert.deepEqual(
    classifyCacheOptionRejection(400, '{"error":{"param":"system.0.cache_control","message":"Invalid field"}}'),
    { scope: 'prompt_cache', evidence: 'explicit' },
  );
  assert.equal(
    classifyCacheOptionRejection(400, '{"error":{"type":"content_policy","message":"Content violates safety policy"}}'),
    undefined,
  );

  // 4) Suggestion #5: Multimodal [text, image] user turn places cache_control on trailing image block.
  const multimodal = applyAnthropicPromptCaching(
    {
      model: 'claude-sonnet-4-5',
      system: [{ type: 'text', text: 'System' }],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Look at this diagram' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
          ],
        },
      ],
    },
    { enabled: true, cacheableSystemBlockIndex: 0, ttl: '5m' },
  );
  const userContent = ((multimodal.payload.messages as Data[])[0]!.content ?? []) as Data[];
  assert.equal(userContent[0]!.cache_control, undefined);
  assert.deepEqual(userContent[1]!.cache_control, { type: 'ephemeral' });

  // 5) Suggestion #3 + #1: 1h TTL merges custom anthropic-beta header AND unrelated content_policy 400 makes only 1 upstream call.
  const capturedBetas: Array<string | string[] | undefined> = [];
  let hits = 0;
  const mockAnth = createServer((req, res) => {
    hits += 1;
    capturedBetas.push(req.headers['anthropic-beta']);
    req.resume();
    req.on('end', () => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'content_policy', message: 'Content violates safety policy' } }));
    });
  });
  await new Promise<void>((resolve) => mockAnth.listen(0, '127.0.0.1', resolve));
  const mockPort = (mockAnth.address() as { port: number }).port;

  const proxy = await piProxy({
    connection: makeConnection({
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      presetId: 'anthropic-api',
      protocol: 'anthropic-messages',
    }),
    modelId: 'claude-sonnet-4-5',
    protocol: 'anthropic-messages',
    allowWebSearch: true,
    promptCacheTtl: '1h',
    credentials: {
      apiKey: 'sk-ant-test',
      headers: { 'anthropic-beta': 'interleaved-thinking-2025-05-14' },
    },
    messages: [
      { role: 'system', content: 'System' },
      { role: 'user', content: 'Hi' },
    ],
    tools: [],
    sessionMode: 'new_ephemeral',
    signal: new AbortController().signal,
    sent() {},
    accepted() {},
    delta() {},
    async callTool() {
      return {};
    },
    async ask() {
      return {};
    },
  });
  try {
    const resp = await fetch(`${proxy.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-5', messages: [], stream: false }),
    });
    assert.equal(resp.status, 400);
    assert.equal(hits, 1, 'Unrelated content_policy 400 must not trigger redundant fallback retries');
    assert.equal(
      capturedBetas[0],
      'interleaved-thinking-2025-05-14,extended-cache-ttl-2025-04-11',
      'Custom anthropic-beta header must be preserved alongside extended-cache-ttl',
    );
  } finally {
    proxy.close();
    mockAnth.close();
  }
});

test('T4-DISP-03: dispatch escalates Level 1 -> Level 2 on repeated MODEL_CONTEXT_OVERFLOW and succeeds on Attempt 3', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-t4-disp-03-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  try {
    const conn = makeConnection({ id: 'conn-l2' });
    const model = makeModel({ id: 'model-l2', connectionId: conn.id, contextWindow: 16_000 });
    store.put(TABLE.connection, conn);
    store.put(TABLE.model, model);

    const longHistory: PromptMessage[] = [
      { role: 'system', content: 'System rules: ' + 'R'.repeat(3_000) },
      { role: 'user', content: 'Turn 1: ' + 'A'.repeat(12_000) },
      { role: 'assistant', content: 'Reply 1: ' + 'B'.repeat(12_000) },
      { role: 'user', content: 'Turn 2: ' + 'C'.repeat(12_000) },
      { role: 'assistant', content: 'Reply 2: ' + 'D'.repeat(12_000) },
      { role: 'user', content: 'Final question: ' + 'E'.repeat(10_000) },
    ];

    const seen: RuntimeInput[] = [];
    const phases: Array<{ phase: string; data?: Data }> = [];
    const runtime: Runtime = {
      tools: true,
      async run(input) {
        seen.push(input);
        input.sent();
        if (seen.length <= 2) {
          throw new RunError('MODEL_CONTEXT_OVERFLOW', 'unexecuted', true, {
            reason: 'CONTEXT_LENGTH_EXCEEDED',
            protocolMessage: 'prompt is too long',
          });
        }
        input.accepted();
        input.delta('Recovered at Level 2');
        return { text: 'Recovered at Level 2' };
      },
    };
    const execution: Execution = {
      run: {
        id: 'run-l2',
        request: {
          requestId: 'req-l2',
          trigger: 'bot_message',
          executor: { kind: 'bot', id: 'bot-l2' },
          target: { sessionId: 'sess-l2' },
          input: { text: 'Final question' },
        },
        status: 'running',
        lastSeq: 0,
        text: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      prepared: {
        selection: { kind: 'direct', connectionId: conn.id, modelId: model.modelId },
        messages: longHistory,
        tools: [{ name: 'big_tool', description: 'T'.repeat(4_000), inputSchema: { type: 'object', properties: {} } }],
        sessionMode: 'resume_owned',
        sessionRef: 'sess-l2',
        contextFingerprint: 'fp-l2',
        metadata: { handoffSystem: 'Minimal handoff system.' },
      },
      signal: new AbortController().signal,
      attempt: () => `att-${seen.length + 1}`,
      delta: () => {},
      phase: (_id, phase, data) => {
        phases.push({ phase, data });
      },
      callTool: async () => ({}),
      ask: async () => ({}),
    };

    const result = await dispatch(store, dummySecrets, makeStubRuntimes(runtime), execution);
    assert.equal(result.text, 'Recovered at Level 2');
    assert.equal(seen.length, 3);
    assert.ok(phases.some((p) => p.data?.overflowRecoveryLevel === 1));
    assert.ok(phases.some((p) => p.data?.overflowRecoveryLevel === 2));
    // Attempt 3 (Level 2) must be strictly smaller than Attempt 2 (Level 1) and use minimal handoff system.
    const attempt2Chars = seen[1]!.messages.reduce((s, m) => s + m.content.length, 0);
    const attempt3Chars = seen[2]!.messages.reduce((s, m) => s + m.content.length, 0);
    assert.ok(attempt3Chars < attempt2Chars, 'Level 2 messages must shrink strictly below Level 1');
    assert.match(seen[2]!.messages[0]!.content, /Minimal handoff system/u);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T4-DISP-04: trust_configured_routes cross-provider failover skips approval and preserves boundedHandoffMessages + working_state_ledger', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-t4-disp-04-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  try {
    store.put(TABLE.settings, { id: 'handoff-policy', version: 1, policy: 'trust_configured_routes' });

    const connA = makeConnection({
      id: 'conn-prov-a',
      name: 'OpenAI Primary',
      presetId: 'openai-api',
      baseUrl: 'https://api.openai.com/v1',
      protocol: 'openai-responses',
    });
    const connB = makeConnection({
      id: 'conn-prov-b',
      name: 'Anthropic Backup',
      presetId: 'anthropic-api',
      baseUrl: 'https://api.anthropic.com',
      protocol: 'anthropic-messages',
    });
    const modelA = makeModel({
      id: 'm-a',
      connectionId: connA.id,
      modelId: 'gpt-5',
      modelKey: 'openai/gpt-5',
      protocol: 'openai-responses',
    });
    const modelB = makeModel({
      id: 'm-b',
      connectionId: connB.id,
      modelId: 'claude-sonnet-4-5',
      modelKey: 'anthropic/claude-sonnet-4-5',
      protocol: 'anthropic-messages',
    });
    store.put(TABLE.connection, connA);
    store.put(TABLE.connection, connB);
    store.put(TABLE.model, modelA);
    store.put(TABLE.model, modelB);
    store.put(TABLE.route, {
      id: 'route-custom-failover',
      kind: 'modelRoute',
      version: 1,
      name: 'Custom Multi-Provider Route',
      enabled: true,
      automatic: false,
      autoFallback: true,
      strategy: 'priority',
      candidates: [
        { connectionId: connA.id, modelId: modelA.modelId, enabled: true },
        { connectionId: connB.id, modelId: modelB.modelId, enabled: true },
      ],
    });
    // Seed existing owned session on Provider A + a turn_change_set for <working_state_ledger>.
    store.put<OwnedSession>(TABLE.session, {
      id: computeHarnessSessionKey('bot-trust', 'sess-trust'),
      connectionId: connA.id,
      identityEpoch: 1,
      modelId: modelA.modelId,
      fingerprint: 'fp-trust',
      handle: 'h-prov-a',
    });
    store.put('turn_change_sets', {
      id: 'tcs-trust-1',
      botId: 'bot-trust',
      sessionId: 'sess-trust',
      runId: 'run-prev',
      createdAt: Date.now() - 1000,
      files: [{ path: 'src/main/models/dispatch.ts', status: 'modified', additions: 5, deletions: 1 }],
    });

    let askCalled = 0;
    let backupMessages: PromptMessage[] = [];
    const runtime: Runtime = {
      tools: true,
      async run(input) {
        input.sent();
        if (input.connection.id === connA.id) {
          throw new RunError('MODEL_RATE_LIMITED', 'unexecuted', true);
        }
        backupMessages = input.messages;
        input.accepted();
        input.delta('Handled by backup provider');
        return { text: 'Handled by backup provider' };
      },
    };
    const execution: Execution = {
      run: {
        id: 'run-trust-2',
        request: {
          requestId: 'req-trust-2',
          trigger: 'bot_message',
          executor: { kind: 'bot', id: 'bot-trust' },
          target: { sessionId: 'sess-trust' },
          input: { text: 'Continue refactoring.' },
        },
        status: 'running',
        lastSeq: 0,
        text: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      prepared: {
        selection: { kind: 'modelRoute', routeId: 'route-custom-failover' },
        messages: [
          { role: 'system', content: 'You are Trust Bot.' },
          { role: 'user', content: 'Earlier requirement: keep API backward compatible.' },
          { role: 'assistant', content: 'Understood, keeping API backward compatible.' },
          { role: 'user', content: 'Continue refactoring.' },
        ],
        tools: [],
        sessionMode: 'resume_owned',
        sessionRef: 'sess-trust',
        contextFingerprint: 'fp-trust',
        metadata: { handoffSystem: 'You are Trust Bot.' },
      },
      signal: new AbortController().signal,
      attempt: () => 'att-trust',
      delta: () => {},
      phase: () => {},
      callTool: async () => ({}),
      ask: async () => {
        askCalled += 1;
        return { decision: 'allow' };
      },
    };

    const result = await dispatch(store, dummySecrets, makeStubRuntimes(runtime), execution);
    assert.equal(result.text, 'Handled by backup provider');
    assert.equal(askCalled, 0, 'trust_configured_routes must skip interactive handoff approval');
    const joined = backupMessages.map((m) => m.content).join('\n');
    assert.match(joined, /Earlier requirement: keep API backward compatible\./u);
    assert.match(joined, /<working_state_ledger>/u);
    assert.match(joined, /dispatch\.ts/u);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dispatch rotates stale owned native session on MODEL_CONTEXT_OVERFLOW even when DB history is tiny (<600 tokens) without looping and preserves full prompt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-overflow-rotate-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  try {
    assert.equal(isContextOverflowErrorMessage('contextWindowExceeded'), true);
    assert.equal(
      isContextOverflowErrorMessage("Codex ran out of room in the model's context window. Start a new thread."),
      true,
    );
    assert.equal(
      isRefusedSessionMessage(
        'messages.12: `tool_use` ids were found without `tool_result` blocks immediately after: toolu_01',
      ),
      true,
    );
    assert.equal(isRefusedSessionMessage('tool_use id was found without tool_result'), true);

    const conn = makeConnection({ id: 'conn-codex-overflow', kind: 'codex', name: 'Codex' });
    const mdl = makeModel({
      id: 'mdl-codex-overflow',
      connectionId: conn.id,
      modelId: 'gpt-5-codex',
      contextWindow: 128_000,
    });
    store.put(TABLE.connection, conn);
    store.put(TABLE.model, mdl);
    const sessionKey = computeHarnessSessionKey('bot-overflow-rotate', 'sess-overflow-rotate');
    store.put<OwnedSession>(TABLE.session, {
      id: sessionKey,
      connectionId: conn.id,
      identityEpoch: conn.identityEpoch,
      modelId: mdl.modelId,
      fingerprint: 'fp-overflow-rotate',
      handle: 'old-overflowed-thread',
      restrictHistory: false,
    });

    const seenHandles: Array<string | undefined> = [];
    const seenModes: string[] = [];
    const seenMessages: PromptMessage[][] = [];
    let failEveryAttempt = false;
    const codexStub: Runtime = {
      tools: true,
      async run(input) {
        seenHandles.push(input.handle);
        seenModes.push(input.sessionMode);
        seenMessages.push(input.messages);
        input.sent();
        if (input.handle === 'old-overflowed-thread' || failEveryAttempt) {
          throw new RunError('MODEL_CONTEXT_OVERFLOW', 'unexecuted', true, {
            reason: 'CONTEXT_LENGTH_EXCEEDED',
            codexErrorInfo: 'contextWindowExceeded',
            protocolMessage: "Codex ran out of room in the model's context window.",
          });
        }
        input.accepted();
        input.delta('Recovered on fresh thread');
        return { text: 'Recovered on fresh thread', handle: 'fresh-thread-2' };
      },
    };
    const runtimes = { ...makeStubRuntimes(codexStub), codex: codexStub };

    const tinyMessages: PromptMessage[] = [
      { role: 'system', content: 'Full BOT system prompt: enforce zero-downtime migration rules.' },
      { role: 'user', content: 'We are migrating payments_v1 to payments_v2.' },
      { role: 'assistant', content: 'Noted: zero-downtime dual-write plan prepared.' },
      { role: 'user', content: 'Continue' },
    ];
    const makeExec = (runId: string): Execution => ({
      run: {
        id: runId,
        request: {
          requestId: runId,
          trigger: 'bot_message',
          executor: { kind: 'bot', id: 'bot-overflow-rotate' },
          target: { sessionId: 'sess-overflow-rotate' },
          input: { text: 'Continue' },
        },
        status: 'running',
        lastSeq: 0,
        text: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      prepared: {
        selection: { kind: 'direct', connectionId: conn.id, modelId: mdl.modelId },
        // Tiny DB text (<600 tokens) so buildEmergencyOverflowMessages returns undefined.
        messages: tinyMessages,
        tools: [],
        sessionMode: 'resume_owned',
        sessionRef: 'sess-overflow-rotate',
        contextFingerprint: 'fp-overflow-rotate',
        metadata: { handoffSystem: 'Minimal handoff system.' },
      },
      signal: new AbortController().signal,
      attempt: () => `att-${runId}`,
      delta: () => {},
      phase: () => {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'deny' }),
    });

    // 1. Stale thread overflows -> rotated once to fresh thread, preserves full system prompt + short prior dialogue.
    const res = await dispatch(store, dummySecrets, runtimes, makeExec('run-overflow-rotate-1'));
    assert.equal(res.text, 'Recovered on fresh thread');
    assert.deepEqual(seenHandles, ['old-overflowed-thread', undefined]);
    assert.deepEqual(seenModes, ['resume_owned', 'new_owned']);
    assert.equal(
      seenMessages[1]?.length,
      tinyMessages.length,
      'rotated fresh thread must keep full BOT system prompt and short prior dialogue',
    );
    assert.equal(seenMessages[1]?.[0]?.content, tinyMessages[0]!.content);
    assert.equal(seenMessages[1]?.[1]?.content, tinyMessages[1]!.content);
    assert.equal(seenMessages[1]?.[2]?.content, tinyMessages[2]!.content);
    assert.equal(seenMessages[1]?.[3]?.content, tinyMessages[3]!.content);
    assert.equal(store.get<OwnedSession>(TABLE.session, sessionKey)?.handle, 'fresh-thread-2');

    // 2. If fresh thread also overflows, rotation happens at most once (no infinite loop).
    seenHandles.length = 0;
    failEveryAttempt = true;
    await assert.rejects(
      () => dispatch(store, dummySecrets, runtimes, makeExec('run-overflow-rotate-2')),
      (err: unknown) => err instanceof HostError && err.code === 'MODEL_CONTEXT_OVERFLOW',
    );
    assert.deepEqual(seenHandles, ['fresh-thread-2', undefined]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex parses codexErrorInfo=contextWindowExceeded, deduplicates retried agentMessage, and preserves steered multi-segment replies without post-steer duplication', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-codex-overflow-steer-'));
  const processes = new ChildProcesses();
  try {
    const scenarioPath = join(dir, 'scenario.txt');
    const fakeCodex = join(dir, 'fake-codex.mjs');
    writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const scenario = readFileSync(${JSON.stringify(scenarioPath)}, 'utf8').trim();
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const rl = createInterface({ input: process.stdin });

rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { userAgent: 'fake-codex' } });
  } else if (msg.method === 'account/read') {
    send({ id: msg.id, result: { account: { type: 'chatgpt', email: 'owner@example.com' } } });
  } else if (msg.method === 'thread/start') {
    send({
      id: msg.id,
      result: {
        thread: { id: 'thr-1', ephemeral: msg.params.ephemeral === true },
        activePermissionProfile: { id: 'tidehand-restricted' },
        approvalPolicy: msg.params.approvalPolicy,
        sandbox: msg.params.sandboxPolicy ?? { type: 'readOnly' },
        cwd: msg.params.cwd,
      },
    });
  } else if (msg.method === 'turn/start') {
    const turnId = 'turn-1';
    send({ id: msg.id, result: { turn: { id: turnId } } });
    if (scenario === 'overflow') {
      send({
        method: 'turn/completed',
        params: {
          threadId: 'thr-1',
          turnId,
          turn: {
            id: turnId,
            status: 'failed',
            error: {
              codexErrorInfo: 'contextWindowExceeded',
              message: "Codex ran out of room in the model's context window.",
            },
          },
        },
      });
    } else if (scenario === 'retry_dedupe') {
      send({ method: 'item/started', params: { threadId: 'thr-1', turnId, item: { id: 'msg-1', type: 'agentMessage' } } });
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-1', turnId, itemId: 'msg-1', delta: 'First partial report.' } });
      send({ method: 'item/completed', params: { threadId: 'thr-1', turnId, item: { id: 'msg-1', type: 'agentMessage', text: 'First partial report.' } } });
      // Omit threadId/turnId on retry error to confirm retry reset still triggers cleanly.
      send({ method: 'error', params: { willRetry: true, error: { message: 'stream disconnected' } } });
      send({ method: 'item/started', params: { threadId: 'thr-1', turnId, item: { id: 'msg-2', type: 'agentMessage' } } });
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-1', turnId, itemId: 'msg-2', delta: 'Clean final report.' } });
      send({ method: 'item/completed', params: { threadId: 'thr-1', turnId, item: { id: 'msg-2', type: 'agentMessage', text: 'Clean final report.' } } });
      send({ method: 'turn/completed', params: { threadId: 'thr-1', turnId, turn: { id: turnId, status: 'completed' } } });
    } else if (scenario === 'steer_segments') {
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-1', turnId, itemId: 'msg-a', delta: 'Segment 1. ' } });
      send({ method: 'item/completed', params: { threadId: 'thr-1', turnId, item: { id: 'msg-a', type: 'agentMessage', text: 'Segment 1. ' } } });
    } else if (scenario === 'steer_mid_item_completed') {
      // Stream delta for msg-a and hold item/completed until AFTER turn/steer resolves.
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-1', turnId, itemId: 'msg-a', delta: 'Segment 1. ' } });
    } else if (scenario === 'steer_mid_item_completed_with_tail') {
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-1', turnId, itemId: 'msg-a', delta: 'Segment 1' } });
    }
  } else if (msg.method === 'turn/steer') {
    send({ id: msg.id, result: {} });
    const emitPostSteer = () => {
      if (scenario === 'steer_mid_item_completed') {
        // Emit full item/completed for msg-a AFTER turn/steer resolves and commits its streamed delta.
        send({ method: 'item/completed', params: { threadId: 'thr-1', turnId: 'turn-1', item: { id: 'msg-a', type: 'agentMessage', text: 'Segment 1. ' } } });
      } else if (scenario === 'steer_mid_item_completed_with_tail') {
        // Emit item/completed for msg-a with an unstreamed trailing suffix AFTER turn/steer resolves.
        send({ method: 'item/completed', params: { threadId: 'thr-1', turnId: 'turn-1', item: { id: 'msg-a', type: 'agentMessage', text: 'Segment 1 (tail). ' } } });
      }
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-1', turnId: 'turn-1', itemId: 'msg-b', delta: 'Segment 2 after steer.' } });
      send({ method: 'item/completed', params: { threadId: 'thr-1', turnId: 'turn-1', item: { id: 'msg-b', type: 'agentMessage', text: 'Segment 2 after steer.' } } });
      send({ method: 'turn/completed', params: { threadId: 'thr-1', turnId: 'turn-1', turn: { id: 'turn-1', status: 'completed' } } });
    };
    if (scenario === 'steer_mid_item_completed' || scenario === 'steer_mid_item_completed_with_tail') {
      setTimeout(emitPostSteer, 15);
    } else {
      emitPostSteer();
    }
  }
});
`,
    );
    chmodSync(fakeCodex, 0o755);

    const codex = createCodex(processes, join(dir, 'codex-profiles'), undefined, async () => fakeCodex);
    const conn: Connection = {
      id: 'c-codex-overflow-steer',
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

    const runScenario = async (scenario: string, triggerSteer = false) => {
      writeFileSync(scenarioPath, scenario);
      let steerFn: ((msg: PromptMessage) => Promise<boolean>) | undefined;
      let triggeredSteer = false;
      return await codex.run({
        connection: conn,
        credentials: {},
        modelId: 'gpt-5-codex',
        tools: [],
        messages: [{ role: 'user', content: 'run' }],
        sessionMode: 'new_ephemeral',
        signal: new AbortController().signal,
        sent() {},
        accepted() {},
        delta() {
          if (triggerSteer && steerFn && !triggeredSteer) {
            triggeredSteer = true;
            void steerFn({ role: 'user', content: 'Also add segment 2' });
          }
        },
        onSteerReady(fn) {
          steerFn = fn;
        },
        callTool: async () => ({}),
        ask: async () => ({ decision: 'deny' }),
      });
    };

    // 1. contextWindowExceeded rejects with retryable unexecuted MODEL_CONTEXT_OVERFLOW.
    await assert.rejects(
      () => runScenario('overflow'),
      (err: unknown) =>
        err instanceof RunError &&
        err.code === 'MODEL_CONTEXT_OVERFLOW' &&
        err.outcome === 'unexecuted' &&
        err.retryable === true &&
        err.details?.codexErrorInfo === 'contextWindowExceeded',
    );

    // 2. Retry after willRetry=true (even when threadId/turnId are omitted) deduplicates stale partial report.
    const deduped = await runScenario('retry_dedupe');
    assert.equal(deduped.text, 'Clean final report.');

    // 3. Normal multi-segment reply separated by turn/steer preserves both segments.
    const steered = await runScenario('steer_segments', true);
    assert.equal(steered.text, 'Segment 1. Segment 2 after steer.');

    // 4. Mid-stream steer followed by item/completed (full text) for msg-a must never duplicate msg-a.
    const midSteered = await runScenario('steer_mid_item_completed', true);
    assert.equal(midSteered.text, 'Segment 1. Segment 2 after steer.');

    // 5. Mid-stream steer followed by item/completed with an unstreamed suffix appends only the missing tail.
    const midSteeredTail = await runScenario('steer_mid_item_completed_with_tail', true);
    assert.equal(midSteeredTail.text, 'Segment 1 (tail). Segment 2 after steer.');
  } finally {
    processes.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Claude subscription non-owner strict run isolates configDir to credential-only dir while keeping persistSession=false and strict isolation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-claude-shared-sub-'));
  const ws = join(dir, 'ws');
  mkdirSync(ws, { recursive: true });
  const logPath = join(dir, 'claude-shared-sub.json');
  const fakeSdk = join(dir, 'fake-claude-sdk.mjs');
  const processes = new ChildProcesses();
  try {
    const profilesRoot = join(dir, 'profiles');
    const ownerProfileDir = join(profilesRoot, '33333333-3333-4333-8333-333333333333');
    mkdirSync(join(ownerProfileDir, 'projects'), { recursive: true });
    writeFileSync(
      join(ownerProfileDir, '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'sub-owner-tok' } }),
      'utf8',
    );
    writeFileSync(join(ownerProfileDir, 'projects', 'owner-private.jsonl'), '{"secret":"owner-only"}\n', 'utf8');

    writeFileSync(
      fakeSdk,
      `import { existsSync, readdirSync, writeFileSync } from 'node:fs';
export async function* query({ options }) {
  const cfgDir = options.env?.CLAUDE_CONFIG_DIR ?? null;
  writeFileSync(${JSON.stringify(logPath)}, JSON.stringify({
    claudeConfigDir: cfgDir,
    configEntries: cfgDir && existsSync(cfgDir) ? readdirSync(cfgDir).sort() : [],
    persistSession: options.persistSession,
    resume: options.resume ?? null,
    settingSources: options.settingSources,
    strictMcpConfig: options.strictMcpConfig,
    tools: options.tools,
    permissionMode: options.permissionMode,
  }));
  yield { type: 'system', subtype: 'init', session_id: 'sess-should-not-persist' };
  yield { type: 'result', subtype: 'success', is_error: false, result: 'Trusted guest reply' };
}
`,
    );

    const claude = createClaude(processes, profilesRoot);
    const nonOwnerProfile = resolveExecutionProfile({
      run: {
        id: 'run-shared-claude-sub',
        request: {
          requestId: 'req-shared-claude-sub',
          trigger: 'bot_message',
          executor: { kind: 'bot', id: 'bot-shared-claude-sub' },
          target: { sessionId: 'sess-shared-claude-sub' },
          input: {},
        },
        status: 'running',
        lastSeq: 0,
        text: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      prepared: {
        messages: [],
        tools: [],
        sessionMode: 'resume_owned',
        metadata: { workspacePath: ws, permissionPolicy: 'trusted', allowShell: true },
      },
      nonOwner: true,
    });
    assert.equal(nonOwnerProfile.mode, 'host_controlled_strict');
    assert.equal(nonOwnerProfile.nonOwner, true);

    const out = await claude.run({
      connection: {
        id: 'c-claude-sub',
        version: 1,
        name: 'Owner Claude Subscription',
        kind: 'claude',
        authMode: 'subscription',
        profileId: '33333333-3333-4333-8333-333333333333',
        executable: fakeSdk,
        enabled: true,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
        identityEpoch: 1,
      },
      credentials: {},
      modelId: 'claude-sonnet-5',
      executionProfile: nonOwnerProfile,
      tools: [],
      messages: [{ role: 'user', content: 'Hello from trusted member' }],
      handle: 'owner-handle-must-not-resume',
      sessionMode: 'resume_owned',
      signal: new AbortController().signal,
      sent() {},
      accepted() {},
      delta() {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'deny' }),
    });

    assert.equal(out.text, 'Trusted guest reply');
    assert.equal(out.handle, undefined, 'non-owner run must never persist or return a session handle');
    const recorded = JSON.parse(readFileSync(logPath, 'utf8'));
    assert.ok(
      typeof recorded.claudeConfigDir === 'string' && !recorded.claudeConfigDir.startsWith(profilesRoot),
      `non-owner subscription run must NOT mount owner profile dir ${profilesRoot}, got ${recorded.claudeConfigDir}`,
    );
    assert.deepEqual(
      recorded.configEntries,
      ['.credentials.json'],
      'isolated subscription configDir must contain ONLY .credentials.json without Owner projects/*.jsonl',
    );
    assert.equal(recorded.persistSession, false);
    assert.equal(recorded.resume, null);
    assert.deepEqual(recorded.settingSources, []);
    assert.equal(recorded.strictMcpConfig, true);
    assert.deepEqual(recorded.tools, []);
    assert.equal(recorded.permissionMode, 'dontAsk');
  } finally {
    processes.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
