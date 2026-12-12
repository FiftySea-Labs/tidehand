import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createTranslate } from '@tidehand/i18n';
import { enDesktopOperations } from '../../../packages/i18n/src/catalogs/en/desktop/operations';
import { zhCNDesktopOperations } from '../../../packages/i18n/src/catalogs/zh-CN/desktop/operations';
import { HostError, type Data, type Run, type SwitchOffer, type ToolDefinition } from '../../shared/host';
import { formatToolErrorPayload, formatToolErrorText } from '../../shared/tool-errors';
import { validateToolArguments } from '../domains/mcp-schema';
import { createToolResultCache } from '../domains/tool-result-cache';
import { openWorkspace } from '../storage/sqlite';
import { dispatch } from './dispatch';
import { getRecentFailedCandidates } from './strategy';
import { extractContractErrorSignature, ToolLoopGuard } from './tool-loop-guard';
import { RunError, type Connection } from './types';

const NOTION_QUERY_SCHEMA: Data = {
  type: 'object',
  required: ['data'],
  properties: {
    data: {
      anyOf: [
        {
          type: 'object',
          additionalProperties: false,
          required: ['data_source_urls', 'query'],
          properties: {
            mode: { type: 'string', enum: ['sql'] },
            data_source_urls: { type: 'array', items: { type: 'string' } },
            query: { type: 'string' },
            params: { type: 'array' },
          },
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['mode', 'data_source_url'],
          properties: {
            mode: { type: 'string', enum: ['rows'] },
            data_source_url: { type: 'string' },
            filter: { type: 'object' },
            filter_properties: { type: 'array', items: { type: 'string' } },
            limit: { type: 'integer', minimum: 1, maximum: 100 },
            sort: { type: 'array' },
            start_cursor: { type: 'string' },
          },
        },
      ],
    },
  },
};

function makeStoreWithConnections(
  dir: string,
  specs: ReadonlyArray<{
    id: string;
    name: string;
    modelId: string;
    presetId?: string;
    baseUrl?: string;
    concurrency?: number;
  }>,
  opts?: {
    autoFallback?: boolean;
    handoffPolicy?: 'ask_on_cross_provider' | 'trust_configured_routes' | 'strict_always_ask';
  },
) {
  const store = openWorkspace(dir);
  const seenConnections = new Set<string>();
  for (const spec of specs) {
    if (!seenConnections.has(spec.id)) {
      seenConnections.add(spec.id);
      store.put<Connection>('model_connections', {
        id: spec.id,
        version: 1,
        name: spec.name,
        kind: 'pi',
        ...(spec.presetId ? { presetId: spec.presetId } : {}),
        ...(spec.concurrency !== undefined ? { concurrency: spec.concurrency } : {}),
        protocol: 'openai-chat',
        baseUrl: spec.baseUrl ?? `https://${spec.id}.example.invalid/v1`,
        enabled: true,
        acceptTasks: true,
        identityEpoch: 1,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
      });
    }
    store.put('models', {
      id: `${spec.id}/${spec.modelId}`,
      connectionId: spec.id,
      identityEpoch: 1,
      modelId: spec.modelId,
      name: spec.modelId,
      modelKey: `${spec.id}/${spec.modelId}`,
      source: 'catalog',
      available: true,
      verified: true,
      configured: true,
      tools: true,
      efforts: [],
    });
  }
  store.put('model_routes', {
    id: 'route-md',
    version: 1,
    name: 'M+D',
    kind: 'modelRoute',
    strategy: 'priority',
    autoFallback: opts?.autoFallback ?? true,
    enabled: true,
    windows: [],
    candidates: specs.map((spec) => ({
      connectionId: spec.id,
      modelId: spec.modelId,
      enabled: true,
      weight: 1,
    })),
  });
  if (opts?.handoffPolicy) {
    store.put('model_settings', { id: 'handoff-policy', policy: opts.handoffPolicy });
  }
  return store;
}

function makeScheduledRun(id: string): Run {
  return {
    id,
    status: 'running',
    lastSeq: 0,
    createdAt: 1,
    text: '',
    request: {
      requestId: `req-${id}`,
      trigger: 'schedule',
      executor: { kind: 'bot', id: 'bot-poetry' },
      target: { sessionId: 'sess-poetry' },
      origin: { scheduleId: 'sch-poetry' },
      input: { text: 'Daily classical reading' },
    },
  };
}

test('AC-1: validateToolArguments collects all violations on winning anyOf branch and returns scoped allowedKeys', () => {
  let caught: unknown;
  try {
    validateToolArguments(
      {
        data: {
          mode: 'rows',
          data_source_id: '00000000-0000-0000-0000-000000000001',
          page_size: '40',
          sorts: [{ property: 'updated_at', direction: 'descending' }],
        },
      },
      NOTION_QUERY_SCHEMA,
    );
  } catch (err) {
    caught = err;
  }

  assert.ok(caught instanceof HostError);
  assert.equal(caught.code, 'MCP_INVALID_TOOL_INPUT');
  assert.equal(caught.details?.field, 'data.data_source_url');
  assert.match(String(caught.details?.reason), /Missing required property "data_source_url"/);

  const issues = caught.details?.issues as Array<{ path: string; message: string }> | undefined;
  assert.ok(Array.isArray(issues));
  assert.deepEqual(
    issues.map((item) => item.path),
    ['data.data_source_url', 'data.data_source_id', 'data.page_size', 'data.sorts'],
  );

  const allowedKeys = caught.details?.allowedKeys as string[] | undefined;
  assert.ok(Array.isArray(allowedKeys));
  assert.ok(allowedKeys.includes('data_source_url'));
  assert.ok(allowedKeys.includes('limit'));
  assert.ok(allowedKeys.includes('sort'));

  const payload = formatToolErrorPayload(caught);
  assert.equal(payload.issues?.length, 4);
  assert.match(payload.hint ?? '', /Allowed keys at "data": .*limit.*sort/);
  const serialized = formatToolErrorText(caught);
  assert.ok(serialized.length <= 1200);
  const parsed = JSON.parse(serialized) as { issues?: Array<{ path: string }> };
  assert.equal(parsed.issues?.length, 4);
});

test('AC-2: tool_describe spillover preserves compact describedTools summary including union variants', () => {
  const cache = createToolResultCache();
  const oversizedResult = {
    tools: [
      {
        name: 'mcp_fetch',
        description: 'F'.repeat(22_000),
        inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      },
      {
        name: 'mcp_query',
        description: 'Q'.repeat(8_000),
        inputSchema: NOTION_QUERY_SCHEMA,
      },
      {
        name: 'mcp_create',
        description: 'C'.repeat(4_000),
        inputSchema: { type: 'object', required: ['pages'], properties: { pages: { type: 'array' } } },
      },
    ],
  };

  const spilled = cache.spillIfNeeded('run-desc-1', 'tool_describe', oversizedResult) as Data;
  assert.equal(spilled.overflowTruncated, true);
  const describedTools = spilled.describedTools as Array<{
    name: string;
    required?: string[];
    keys?: string[];
    variants?: Record<string, Array<{ match?: string; required?: string[]; keys?: string[] }>>;
  }>;
  assert.ok(Array.isArray(describedTools));
  assert.deepEqual(
    describedTools.map((t) => t.name),
    ['mcp_fetch', 'mcp_query', 'mcp_create'],
  );
  const querySummary = describedTools.find((t) => t.name === 'mcp_query');
  const rowsVariant = querySummary?.variants?.data?.find((v) => v.match === 'mode=rows');
  assert.ok(rowsVariant);
  assert.ok(rowsVariant.keys?.includes('data_source_url'));
  assert.ok(rowsVariant.keys?.includes('limit'));
  assert.ok(rowsVariant.keys?.includes('sort'));
  assert.match(String(spilled.hint), /single tool name/i);
});

test('AC-3: ToolLoopGuard allows converging distinct schema fixes while tripping on stalled repeats, oscillation, and progress cap', () => {
  // 1. Step-by-step convergence (3 distinct fixes -> 4th call succeeds) does NOT abort.
  const converging = new ToolLoopGuard({ contractConsecutiveLimit: 3, now: () => 1_000 });
  converging.onToolUse('c1', 'mcp_query', { data: { mode: 'rows', data_source_id: '1', page_size: '40', sorts: [] } });
  assert.equal(
    converging.onToolResult(
      'c1',
      'MCP_INVALID_TOOL_INPUT: Tool arguments did not match schema at "data.data_source_url": Missing required property',
      true,
      'turn:1',
    ).kind,
    'ok',
  );
  converging.onToolUse('c2', 'mcp_query', {
    data: { mode: 'rows', data_source_url: 'collection://1', page_size: '40', sorts: [] },
  });
  assert.equal(
    converging.onToolResult(
      'c2',
      'MCP_INVALID_TOOL_INPUT: Tool arguments did not match schema at "data.page_size": Property or value is not allowed',
      true,
      'turn:2',
    ).kind,
    'ok',
  );
  converging.onToolUse('c3', 'mcp_query', { data: { mode: 'rows', data_source_url: 'collection://1', sorts: [] } });
  assert.equal(
    converging.onToolResult(
      'c3',
      'MCP_INVALID_TOOL_INPUT: Tool arguments did not match schema at "data.sorts": Property or value is not allowed',
      true,
      'turn:3',
    ).kind,
    'ok',
  );
  converging.onToolUse('c4', 'mcp_query', { data: { mode: 'rows', data_source_url: 'collection://1', sort: [] } });
  assert.equal(converging.onToolResult('c4', '{"rows":[]}', false, 'turn:4').kind, 'ok');

  // 2. Repeating the exact same failing field across 3 turns trips at turn 3.
  const stalled = new ToolLoopGuard({ contractConsecutiveLimit: 3, now: () => 1_000 });
  for (let i = 1; i <= 3; i += 1) {
    stalled.onToolUse(`s${i}`, 'mcp_query', { data: { mode: 'rows', page_size: String(i * 10) } });
    const verdict = stalled.onToolResult(
      `s${i}`,
      'MCP_INVALID_TOOL_INPUT: Tool arguments did not match schema at "data.page_size": Property or value is not allowed',
      true,
      `turn:${i}`,
    );
    if (i < 3) assert.equal(verdict.kind, 'ok');
    else {
      assert.equal(verdict.kind, 'hard');
      assert.equal(verdict.reason, 'contract');
      assert.equal(verdict.count, 3);
      assert.equal(verdict.repeatedInvalidArgs, true);
    }
  }

  // 3. A <-> B error oscillation trips once stalledStreak reaches 3 (turn 4).
  const oscillating = new ToolLoopGuard({ contractConsecutiveLimit: 3, now: () => 1_000 });
  const oscErrors = [
    'MCP_INVALID_TOOL_INPUT: at "data.a": invalid',
    'MCP_INVALID_TOOL_INPUT: at "data.b": invalid',
    'MCP_INVALID_TOOL_INPUT: at "data.a": invalid',
    'MCP_INVALID_TOOL_INPUT: at "data.b": invalid',
  ];
  for (let i = 0; i < oscErrors.length; i += 1) {
    oscillating.onToolUse(`o${i}`, 'mcp_query', { attempt: i });
    const verdict = oscillating.onToolResult(`o${i}`, oscErrors[i]!, true, `turn:${i + 1}`);
    if (i < 3) assert.equal(verdict.kind, 'ok');
    else {
      assert.equal(verdict.kind, 'hard');
      assert.equal(verdict.reason, 'contract');
      assert.equal(verdict.count, 3);
    }
  }

  // 4. Endless distinct field thrashing trips cleanly at contractProgressLimit (6).
  const thrashing = new ToolLoopGuard({ contractConsecutiveLimit: 3, now: () => 1_000 });
  for (let i = 1; i <= 6; i += 1) {
    thrashing.onToolUse(`t${i}`, 'mcp_query', { fieldAttempt: i });
    const verdict = thrashing.onToolResult(
      `t${i}`,
      `MCP_INVALID_TOOL_INPUT: Tool arguments did not match schema at "data.bad_${i}": Property or value is not allowed`,
      true,
      `turn:${i}`,
    );
    if (i < 6) assert.equal(verdict.kind, 'ok');
    else {
      assert.equal(verdict.kind, 'hard');
      assert.equal(verdict.reason, 'contract');
      assert.equal(verdict.count, 6);
    }
  }

  // 5. JSON ToolErrorPayload signature distinguishes shrinking issue sets.
  const sig4 = extractContractErrorSignature(
    JSON.stringify({
      error: 'MCP_INVALID_TOOL_INPUT',
      field: 'data.data_source_url',
      issues: [
        { path: 'data.data_source_url', message: 'missing' },
        { path: 'data.page_size', message: 'disallowed' },
      ],
    }),
  );
  const sig1 = extractContractErrorSignature(
    JSON.stringify({
      error: 'MCP_INVALID_TOOL_INPUT',
      field: 'data.page_size',
      reason: 'disallowed',
    }),
  );
  assert.notEqual(sig4, sig1);
});

test('AC-4: dispatch auto-fails over on mid-turn read-only zero-output failures when handoff is authorized, and annotates blocked reasons accurately', async () => {
  const tools: ToolDefinition[] = [
    {
      name: 'read_skill',
      description: 'Read skill',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    {
      name: 'write_file',
      description: 'Write file',
      inputSchema: { type: 'object', properties: {} },
    },
  ];

  // 4a. Cross-provider route with trust_configured_routes -> seamless auto-failover on mid-turn MODEL_TOOL_LOOP_DETECTED.
  {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-midturn-trusted-'));
    const store = makeStoreWithConnections(
      dir,
      [
        { id: 'minimax-1', name: 'MiniMax (CN)', modelId: 'MiniMax-M3.1-Flash', presetId: 'minimax-cn' },
        { id: 'deepseek-1', name: 'DeepSeek', modelId: 'deepseek-flash', presetId: 'deepseek' },
      ],
      { autoFallback: true, handoffPolicy: 'trust_configured_routes' },
    );
    try {
      const attemptedModels: string[] = [];
      const phases: Array<{ phase: string; evidence?: Record<string, unknown> }> = [];
      let askCalls = 0;
      const res = await dispatch(
        store,
        { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
        {
          pi: {
            tools: true,
            run: async (input: Parameters<Parameters<typeof dispatch>[2]['pi']['run']>[0]) => {
              attemptedModels.push(input.modelId);
              input.sent();
              input.accepted();
              if (input.modelId === 'MiniMax-M3.1-Flash') {
                await input.callTool('c-ro', 'read_skill', { skillId: 'sk-1' });
                for (let turn = 1; turn <= 3; turn += 1) {
                  input.onEvent?.({ kind: 'assistant_turn_start' });
                  await input.callTool(`c-bad-${turn}`, 'read_skill', { bad: true }).catch(() => {});
                }
                throw new RunError('EXECUTION_CANCELLED', 'cancelled');
              }
              input.delta('Recovered via DeepSeek');
              return { text: 'Recovered via DeepSeek' };
            },
          },
        } as unknown as Parameters<typeof dispatch>[2],
        {
          run: makeScheduledRun('run-trusted-auto'),
          prepared: {
            messages: [{ role: 'user', content: 'Read today poem' }],
            selection: { kind: 'modelRoute', routeId: 'route-md' },
            sessionMode: 'new_ephemeral',
            tools,
          },
          signal: new AbortController().signal,
          attempt: () => `att-${attemptedModels.length + 1}`,
          phase: (_att, phase, evidence) => phases.push({ phase, evidence }),
          delta: () => {},
          callTool: async (_att, _id, _name, input) => {
            if (input.bad) throw new HostError('INVALID_TOOL_ARGUMENTS', { field: 'skillId', reason: 'missing' });
            return { ok: true };
          },
          ask: async () => {
            askCalls += 1;
            return { decision: 'allow' };
          },
        },
      );
      assert.equal(res.text, 'Recovered via DeepSeek');
      assert.deepEqual(attemptedModels, ['MiniMax-M3.1-Flash', 'deepseek-flash']);
      assert.equal(askCalls, 0);
      assert.ok(phases.some((p) => p.phase === 'terminal' && p.evidence?.midTurnFallback === true));
      assert.equal(getRecentFailedCandidates(store).size, 0);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 4b. Same-provider route under default ask_on_cross_provider -> seamless auto-failover on mid-turn MODEL_CONTENT_FILTERED.
  {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-midturn-sameprovider-'));
    const store = makeStoreWithConnections(
      dir,
      [
        { id: 'mm-a', name: 'MiniMax A', modelId: 'MiniMax-M3.1-Flash', presetId: 'minimax-cn' },
        { id: 'mm-b', name: 'MiniMax B', modelId: 'MiniMax-M3.1-Pro', presetId: 'minimax-cn' },
      ],
      { autoFallback: true, handoffPolicy: 'ask_on_cross_provider' },
    );
    try {
      const attemptedModels: string[] = [];
      const res = await dispatch(
        store,
        { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
        {
          pi: {
            tools: true,
            run: async (input: Parameters<Parameters<typeof dispatch>[2]['pi']['run']>[0]) => {
              attemptedModels.push(input.modelId);
              input.sent();
              input.accepted();
              if (input.modelId === 'MiniMax-M3.1-Flash') {
                await input.callTool('c-ro', 'read_skill', { skillId: 'sk-1' });
                throw new RunError('MODEL_CONTENT_FILTERED', 'failed', false, {
                  protocolMessage: 'output new_sensitive (1027)',
                });
              }
              return { text: 'Same-provider fallback succeeded' };
            },
          },
        } as unknown as Parameters<typeof dispatch>[2],
        {
          run: makeScheduledRun('run-same-provider'),
          prepared: {
            messages: [{ role: 'user', content: 'Analyze report' }],
            selection: { kind: 'modelRoute', routeId: 'route-md' },
            sessionMode: 'new_ephemeral',
            tools,
          },
          signal: new AbortController().signal,
          attempt: () => `att-${attemptedModels.length + 1}`,
          phase: () => {},
          delta: () => {},
          callTool: async () => ({ ok: true }),
          ask: async () => ({ decision: 'deny' }),
        },
      );
      assert.equal(res.text, 'Same-provider fallback succeeded');
      assert.deepEqual(attemptedModels, ['MiniMax-M3.1-Flash', 'MiniMax-M3.1-Pro']);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 4c. Cross-provider under default ask_on_cross_provider -> does NOT silently cross; returns switchOffer with handoff_policy reason.
  {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-midturn-handoff-blocked-'));
    const store = makeStoreWithConnections(
      dir,
      [
        { id: 'minimax-1', name: 'MiniMax (CN)', modelId: 'MiniMax-M3.1-Flash', presetId: 'minimax-cn' },
        { id: 'deepseek-1', name: 'DeepSeek', modelId: 'deepseek-flash', presetId: 'deepseek' },
      ],
      { autoFallback: true, handoffPolicy: 'ask_on_cross_provider' },
    );
    try {
      let askCalls = 0;
      await assert.rejects(
        dispatch(
          store,
          { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
          {
            pi: {
              tools: true,
              run: async (input: Parameters<Parameters<typeof dispatch>[2]['pi']['run']>[0]) => {
                input.sent();
                input.accepted();
                await input.callTool('c-ro', 'read_skill', { skillId: 'sk-1' });
                throw new RunError('MODEL_CONTENT_FILTERED', 'failed', false);
              },
            },
          } as unknown as Parameters<typeof dispatch>[2],
          {
            run: makeScheduledRun('run-handoff-blocked'),
            prepared: {
              messages: [{ role: 'user', content: 'Analyze report' }],
              selection: { kind: 'modelRoute', routeId: 'route-md' },
              sessionMode: 'new_ephemeral',
              tools,
            },
            signal: new AbortController().signal,
            attempt: () => 'att-1',
            phase: () => {},
            delta: () => {},
            callTool: async () => ({ ok: true }),
            ask: async () => {
              askCalls += 1;
              return { decision: 'allow' };
            },
          },
        ),
        (err: unknown) => {
          if (!(err instanceof HostError) || err.code !== 'MODEL_CONTENT_FILTERED') return false;
          const offer = err.details?.switchOffer as SwitchOffer | undefined;
          return offer?.autoFallbackEnabled === true && offer.autoFallbackBlockedReason === 'handoff_policy';
        },
      );
      assert.equal(askCalls, 0);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 4d. Partial visible assistant text already emitted -> does NOT silently restart; returns mid_turn_output reason.
  {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-midturn-output-blocked-'));
    const store = makeStoreWithConnections(
      dir,
      [
        { id: 'minimax-1', name: 'MiniMax (CN)', modelId: 'MiniMax-M3.1-Flash', presetId: 'minimax-cn' },
        { id: 'deepseek-1', name: 'DeepSeek', modelId: 'deepseek-flash', presetId: 'deepseek' },
      ],
      { autoFallback: true, handoffPolicy: 'trust_configured_routes' },
    );
    try {
      await assert.rejects(
        dispatch(
          store,
          { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
          {
            pi: {
              tools: true,
              run: async (input: Parameters<Parameters<typeof dispatch>[2]['pi']['run']>[0]) => {
                input.sent();
                input.accepted();
                input.delta('Partial answer...');
                throw new RunError('MODEL_CONTENT_FILTERED', 'failed', false);
              },
            },
          } as unknown as Parameters<typeof dispatch>[2],
          {
            run: makeScheduledRun('run-output-blocked'),
            prepared: {
              messages: [{ role: 'user', content: 'Write essay' }],
              selection: { kind: 'modelRoute', routeId: 'route-md' },
              sessionMode: 'new_ephemeral',
              tools,
            },
            signal: new AbortController().signal,
            attempt: () => 'att-1',
            phase: () => {},
            delta: () => {},
            callTool: async () => ({ ok: true }),
            ask: async () => ({ decision: 'allow' }),
          },
        ),
        (err: unknown) => {
          if (!(err instanceof HostError) || err.code !== 'MODEL_CONTENT_FILTERED') return false;
          const offer = err.details?.switchOffer as SwitchOffer | undefined;
          return offer?.autoFallbackEnabled === true && offer.autoFallbackBlockedReason === 'mid_turn_output';
        },
      );
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 4e. Bounded mid-turn fallback limit (MAX_MID_TURN_FALLBACKS = 2) stops after 2 fallbacks and tags fallback_limit.
  {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-midturn-limit-'));
    const store = makeStoreWithConnections(
      dir,
      [
        { id: 'mm-1', name: 'MM 1', modelId: 'm1', presetId: 'minimax-cn' },
        { id: 'mm-2', name: 'MM 2', modelId: 'm2', presetId: 'minimax-cn' },
        { id: 'mm-3', name: 'MM 3', modelId: 'm3', presetId: 'minimax-cn' },
        { id: 'mm-4', name: 'MM 4', modelId: 'm4', presetId: 'minimax-cn' },
      ],
      { autoFallback: true, handoffPolicy: 'trust_configured_routes' },
    );
    try {
      const attemptedModels: string[] = [];
      await assert.rejects(
        dispatch(
          store,
          { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
          {
            pi: {
              tools: true,
              run: async (input: Parameters<Parameters<typeof dispatch>[2]['pi']['run']>[0]) => {
                attemptedModels.push(input.modelId);
                input.sent();
                input.accepted();
                throw new RunError('MODEL_CONTENT_FILTERED', 'failed', false);
              },
            },
          } as unknown as Parameters<typeof dispatch>[2],
          {
            run: makeScheduledRun('run-limit'),
            prepared: {
              messages: [{ role: 'user', content: 'Analyze' }],
              selection: { kind: 'modelRoute', routeId: 'route-md' },
              sessionMode: 'new_ephemeral',
              tools,
            },
            signal: new AbortController().signal,
            attempt: () => `att-${attemptedModels.length + 1}`,
            phase: () => {},
            delta: () => {},
            callTool: async () => ({ ok: true }),
            ask: async () => ({ decision: 'allow' }),
          },
        ),
        (err: unknown) => {
          if (!(err instanceof HostError) || err.code !== 'MODEL_CONTENT_FILTERED') return false;
          const offer = err.details?.switchOffer as SwitchOffer | undefined;
          return (
            offer?.autoFallbackEnabled === true &&
            offer.autoFallbackBlockedReason === 'fallback_limit' &&
            offer.candidate.modelId === 'm4'
          );
        },
      );
      assert.deepEqual(attemptedModels, ['m1', 'm2', 'm3']);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('AC-5: localized SwitchOfferBanner lead messages exist in EN and zh-CN catalogs', () => {
  const tEn = createTranslate({
    source: enDesktopOperations,
    translations: { 'zh-CN': zhCNDesktopOperations },
    locale: 'en',
  });
  const tZh = createTranslate({
    source: enDesktopOperations,
    translations: { 'zh-CN': zhCNDesktopOperations },
    locale: 'zh-CN',
  });
  assert.match(
    tEn('desktop.operations.handoffPolicyBlockedAutoFallbackNext', { routeName: 'M+D' }),
    /data-transfer confirmation.*M\+D/,
  );
  assert.match(
    tEn('desktop.operations.midTurnOutputBlockedAutoFallbackNext', { routeName: 'M+D' }),
    /Partial output.*M\+D/,
  );
  assert.match(
    tZh('desktop.operations.handoffPolicyBlockedAutoFallbackNext', { routeName: 'M+D' }),
    /确认数据授权.*M\+D/,
  );
  assert.match(
    tZh('desktop.operations.midTurnOutputBlockedAutoFallbackNext', { routeName: 'M+D' }),
    /已输出部分内容.*M\+D/,
  );
});

test('CR regressions: dispatch structured HostError signatures, progressive compact error JSON, two-pass union budget, concurrency-1 backup, sibling union diagnostics, non-replayable activity, and 22-key scope precision', async () => {
  // CR-1: End-to-end dispatch() forwards formatToolErrorText(HostError) so 3 converging MCP schema fixes reach turn 4.
  {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-cr1-dispatch-conv-'));
    const store = makeStoreWithConnections(
      dir,
      [{ id: 'mm-1', name: 'MM', modelId: 'mm-flash', presetId: 'minimax-cn' }],
      { autoFallback: true },
    );
    try {
      let reachedTurn4 = false;
      const tools: ToolDefinition[] = [
        {
          name: 'mcp_query',
          description: 'Query rows',
          inputSchema: NOTION_QUERY_SCHEMA,
          annotations: { readOnlyHint: true, destructiveHint: false },
        },
      ];
      const res = await dispatch(
        store,
        { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
        {
          pi: {
            tools: true,
            run: async (input: Parameters<Parameters<typeof dispatch>[2]['pi']['run']>[0]) => {
              input.sent();
              input.accepted();
              const payloads = [
                { data: { mode: 'rows', data_source_id: '00000000-0000-0000-0000-000000000001' } },
                { data: { mode: 'rows', data_source_url: 'collection://1', page_size: '40' } },
                { data: { mode: 'rows', data_source_url: 'collection://1', sorts: [] } },
                { data: { mode: 'rows', data_source_url: 'collection://1', sort: [] } },
              ];
              for (let i = 0; i < payloads.length; i += 1) {
                input.onEvent?.({ kind: 'assistant_turn_start' });
                if (i === 3) reachedTurn4 = true;
                try {
                  await input.callTool(`c-${i}`, 'mcp_query', payloads[i]!);
                } catch {
                  if (input.signal.aborted) throw new RunError('EXECUTION_CANCELLED', 'cancelled');
                }
              }
              return { text: 'Converged on turn 4' };
            },
          },
        } as unknown as Parameters<typeof dispatch>[2],
        {
          run: makeScheduledRun('run-cr1'),
          prepared: {
            messages: [{ role: 'user', content: 'Query rows' }],
            selection: { kind: 'modelRoute', routeId: 'route-md' },
            sessionMode: 'new_ephemeral',
            tools,
          },
          signal: new AbortController().signal,
          attempt: () => 'att-cr1',
          phase: () => {},
          delta: () => {},
          callTool: async (_att, _id, _name, input) => {
            validateToolArguments(input, NOTION_QUERY_SCHEMA);
            return { rows: [] };
          },
          ask: async () => ({ decision: 'allow' }),
        },
      );
      assert.equal(reachedTurn4, true);
      assert.equal(res.text, 'Converged on turn 4');
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // CR-2: formatToolErrorText() with 6 long nested field issues never drops field/reason/hint to bare code.
  {
    const err = new HostError('MCP_INVALID_TOOL_INPUT', {
      field: 'data.query_configuration.first_required_field',
      reason: 'Missing required property "first_required_field" in query configuration object',
      hint: 'Missing required field(s) at "data": first_required_field. Allowed keys at "data": first_required_field, limit, mode, sort.',
      issues: Array.from({ length: 6 }, (_, i) => ({
        path: `data.query_configuration.nested_invalid_field_name_${i}`,
        message: `Property or value at nested_invalid_field_name_${i} is not allowed by strict schema variant`,
      })),
    });
    const text = formatToolErrorText(err);
    assert.ok(text.length <= 1200, `Expected <= 1200 chars, got ${text.length}`);
    const parsed = JSON.parse(text) as {
      error: string;
      field?: string;
      reason?: string;
      hint?: string;
      issues?: Array<{ path: string; message: string }>;
    };
    assert.equal(parsed.error, 'MCP_INVALID_TOOL_INPUT');
    assert.equal(parsed.field, 'data.query_configuration.first_required_field');
    assert.match(parsed.hint ?? '', /Allowed keys at "data":/);
    assert.ok(Array.isArray(parsed.issues) && parsed.issues.length >= 2);
  }

  // CR-3: Two-pass anyOf validation never exhausts MAX_VALIDATION_STEPS and fails open on invalid inputs.
  {
    const heavyAnyOfSchema: Data = {
      type: 'object',
      required: ['data'],
      properties: {
        data: {
          anyOf: Array.from({ length: 5 }, (_, idx) => ({
            type: 'object',
            additionalProperties: false,
            required: ['mode', `req_${idx}`, 'items'],
            properties: {
              mode: { type: 'string', enum: [`mode_${idx}`] },
              [`req_${idx}`]: { type: 'string' },
              items: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['id', 'label'],
                  properties: { id: { type: 'integer' }, label: { type: 'string' } },
                },
              },
            },
          })),
        },
      },
    };
    const invalidHeavyInput = {
      data: {
        mode: 'COMPLETELY_INVALID',
        items: Array.from({ length: 1_000 }, (_, i) => ({ id: i, label: `item-${i}` })),
      },
    };
    assert.throws(
      () => validateToolArguments(invalidHeavyInput, heavyAnyOfSchema),
      (err: unknown) =>
        err instanceof HostError && err.code === 'MCP_INVALID_TOOL_INPUT' && err.details?.field === 'data.mode',
    );
  }

  // CR-4: concurrency: 1 connection still auto-switches to same-connection backup model instead of skipping it.
  {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-cr4-concurrency-'));
    const store = makeStoreWithConnections(
      dir,
      [
        { id: 'mm-1', name: 'MiniMax', modelId: 'mm-flash', presetId: 'minimax-cn', concurrency: 1 },
        { id: 'mm-1', name: 'MiniMax', modelId: 'mm-pro', presetId: 'minimax-cn', concurrency: 1 },
        { id: 'ds-1', name: 'DeepSeek', modelId: 'ds-chat', presetId: 'deepseek' },
      ],
      { autoFallback: true, handoffPolicy: 'ask_on_cross_provider' },
    );
    try {
      const attemptedModels: string[] = [];
      const res = await dispatch(
        store,
        { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
        {
          pi: {
            tools: true,
            run: async (input: Parameters<Parameters<typeof dispatch>[2]['pi']['run']>[0]) => {
              attemptedModels.push(input.modelId);
              input.sent();
              input.accepted();
              if (input.modelId === 'mm-flash') {
                throw new RunError('MODEL_CONTENT_FILTERED', 'failed', false);
              }
              return { text: 'Same-connection concurrency-1 backup succeeded' };
            },
          },
        } as unknown as Parameters<typeof dispatch>[2],
        {
          run: makeScheduledRun('run-cr4'),
          prepared: {
            messages: [{ role: 'user', content: 'Analyze' }],
            selection: { kind: 'modelRoute', routeId: 'route-md' },
            sessionMode: 'new_ephemeral',
            tools: [],
          },
          signal: new AbortController().signal,
          attempt: () => `att-${attemptedModels.length + 1}`,
          phase: () => {},
          delta: () => {},
          callTool: async () => ({}),
          ask: async () => ({ decision: 'deny' }),
        },
      );
      assert.equal(res.text, 'Same-connection concurrency-1 backup succeeded');
      assert.deepEqual(attemptedModels, ['mm-flash', 'mm-pro']);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // CR-5: Sibling missing top-level required field does not suppress nested anyOf diagnostics.
  {
    const schemaWithSibling: Data = {
      type: 'object',
      required: ['workspace_id', 'data'],
      properties: {
        workspace_id: { type: 'string' },
        data: (NOTION_QUERY_SCHEMA.properties as Data).data,
      },
    };
    let caught: unknown;
    try {
      validateToolArguments(
        {
          data: {
            mode: 'rows',
            data_source_id: '00000000-0000-0000-0000-000000000001',
            page_size: '40',
            sorts: [],
          },
        },
        schemaWithSibling,
      );
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof HostError);
    const issuePaths = ((caught.details?.issues as Array<{ path: string }>) ?? []).map((item) => item.path);
    assert.ok(issuePaths.includes('workspace_id'));
    assert.ok(issuePaths.includes('data.data_source_url'));
    assert.ok(issuePaths.includes('data.page_size'));
    assert.ok(issuePaths.includes('data.sorts'));
  }

  // CR-6: Non-replayable activity (e.g. attach_file / browser_evaluate) blocks silent mid-turn auto-failover.
  {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-cr6-nonreplay-'));
    const store = makeStoreWithConnections(
      dir,
      [
        { id: 'mm-a', name: 'MiniMax A', modelId: 'mm-flash', presetId: 'minimax-cn' },
        { id: 'mm-b', name: 'MiniMax B', modelId: 'mm-pro', presetId: 'minimax-cn' },
      ],
      { autoFallback: true, handoffPolicy: 'trust_configured_routes' },
    );
    try {
      const attemptedModels: string[] = [];
      await assert.rejects(
        dispatch(
          store,
          { get: async () => 'sk-test', set: async () => {}, remove: async () => {} },
          {
            pi: {
              tools: true,
              run: async (input: Parameters<Parameters<typeof dispatch>[2]['pi']['run']>[0]) => {
                attemptedModels.push(input.modelId);
                input.sent();
                input.accepted();
                await input.callTool('c-attach', 'attach_file', { path: 'report.pdf' });
                throw new RunError('MODEL_CONTENT_FILTERED', 'failed', false);
              },
            },
          } as unknown as Parameters<typeof dispatch>[2],
          {
            run: makeScheduledRun('run-cr6'),
            prepared: {
              messages: [{ role: 'user', content: 'Attach report' }],
              selection: { kind: 'modelRoute', routeId: 'route-md' },
              sessionMode: 'new_ephemeral',
              tools: [{ name: 'attach_file', inputSchema: { type: 'object', properties: {} } }],
            },
            signal: new AbortController().signal,
            attempt: () => `att-${attemptedModels.length + 1}`,
            phase: () => {},
            delta: () => {},
            callTool: async () => ({ attachmentId: 'att-1' }),
            ask: async () => ({ decision: 'allow' }),
          },
        ),
        (err: unknown) =>
          err instanceof HostError && err.code === 'MODEL_CONTENT_FILTERED' && Boolean(err.details?.switchOffer),
      );
      assert.deepEqual(attemptedModels, ['mm-flash']);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // CR-7: 22-key object with required k21 present never falsely reports k21 missing; primary-path scope beats deeper secondary error.
  {
    const wideProps: Record<string, Data> = {};
    const wideInput: Record<string, unknown> = {};
    for (let i = 0; i < 22; i += 1) {
      wideProps[`k${i}`] = { type: 'string' };
      wideInput[`k${i}`] = `v${i}`;
    }
    wideInput.extra_bad = 'nope';
    let caughtWide: unknown;
    try {
      validateToolArguments(wideInput, {
        type: 'object',
        additionalProperties: false,
        required: ['k21'],
        properties: wideProps,
      });
    } catch (err) {
      caughtWide = err;
    }
    assert.ok(caughtWide instanceof HostError);
    assert.doesNotMatch(String(caughtWide.details?.hint ?? ''), /Missing required field\(s\):.*k21/);

    let caughtScoped: unknown;
    try {
      validateToolArguments(
        {
          data: {
            mode: 'rows',
            filter: { unexpected_nested: 1 },
          },
        },
        {
          type: 'object',
          required: ['data'],
          properties: {
            data: {
              type: 'object',
              required: ['mode', 'data_source_url'],
              properties: {
                mode: { type: 'string' },
                data_source_url: { type: 'string' },
                filter: {
                  type: 'object',
                  additionalProperties: false,
                  properties: { operator: { type: 'string' } },
                },
              },
            },
          },
        },
      );
    } catch (err) {
      caughtScoped = err;
    }
    assert.ok(caughtScoped instanceof HostError);
    assert.equal(caughtScoped.details?.field, 'data.data_source_url');
    assert.match(String(caughtScoped.details?.hint ?? ''), /Allowed keys at "data":/);
  }

  // CR-8: tool_describe spillover supports $ref union branches and top-level anyOf variants.
  {
    const cache = createToolResultCache();
    const refOversized = {
      tools: [
        {
          name: 'mcp_ref_tool',
          description: 'X'.repeat(26_000),
          inputSchema: {
            $defs: {
              RowsVariant: {
                type: 'object',
                required: ['mode', 'data_source_url'],
                properties: {
                  mode: { type: 'string', const: 'rows' },
                  data_source_url: { type: 'string' },
                  sort: { type: 'array' },
                },
              },
            },
            anyOf: [{ $ref: '#/$defs/RowsVariant' }],
          },
        },
      ],
    };
    const spilled = cache.spillIfNeeded('run-cr8', 'tool_describe', refOversized) as Data;
    const summaries = spilled.describedTools as Array<{
      name: string;
      variants?: Record<string, Array<{ match?: string; keys?: string[] }>>;
    }>;
    assert.equal(summaries?.[0]?.name, 'mcp_ref_tool');
    assert.equal(summaries?.[0]?.variants?.$root?.[0]?.match, 'mode=rows');
    assert.ok(summaries?.[0]?.variants?.$root?.[0]?.keys?.includes('sort'));
  }
});
