import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HostError,
  type Data,
  type Execution,
  type Item,
  type Run,
  type RunRequest,
  type Runs,
  type RunStep,
  type Store,
} from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { roleRoute, selectionForHostedRole } from '../../models/role-routing';
import { resolveAttentionRunLineage } from '../../runtime/attention-lineage';
import {
  assembleSubagentSystemContext,
  buildSanitizedParentSummary,
  buildSubagentRuntimePolicy,
  executeRunSubagentTool,
  fitSectionsToBudget,
  isRunSubagentPayloadReadOnly,
  isSubagentToolAllowed,
  listUnifiedChildRuns,
  normalizeRunSubagentInput,
  runSubagentSchema,
  SUBAGENT_HARD_DENYLIST,
  SubagentStepLimiter,
} from './index';

function createMemoryStore(): Store {
  const tables = new Map<string, Map<string, Item>>();
  const ensure = (table: string) => {
    let map = tables.get(table);
    if (!map) {
      map = new Map();
      tables.set(table, map);
    }
    return map;
  };
  return {
    get(table: string, id: string) {
      return ensure(table).get(id) as never;
    },
    list(table: string) {
      return [...ensure(table).values()] as never;
    },
    put(table: string, item: Item) {
      ensure(table).set(item.id, item);
      return item as never;
    },
    remove(table: string, id: string) {
      return ensure(table).delete(id);
    },
    transaction<T>(fn: () => T): T {
      return fn();
    },
  };
}

function makeParentRun(overrides: Partial<Run> = {}): Run {
  const now = Date.now();
  return {
    id: 'run-parent-1',
    status: 'running',
    lastSeq: 1,
    createdAt: now,
    startedAt: now,
    text: '',
    request: {
      requestId: 'req-parent-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-main' },
      target: { sessionId: 'sess-main' },
      origin: { kind: 'desktop', principalId: 'owner', isOwner: true },
    },
    ...overrides,
  };
}

test('schema normalization enforces preset/role rules, batch bounds, and Plan Mode read-only detection', () => {
  const single = normalizeRunSubagentInput(
    runSubagentSchema.parse({
      preset: 'reviewer',
      task: 'Inspect auth middleware for edge cases.',
    }),
  );
  assert.equal(single.mode, 'sync');
  assert.equal(single.tasks.length, 1);
  assert.equal(single.tasks[0]!.role, 'Reviewer');
  assert.equal(single.tasks[0]!.toolProfile, 'workspace_read');
  assert.equal(single.tasks[0]!.includeWorkspaceDocs, true);
  assert.equal(single.tasks[0]!.maxSteps, 8);

  const adhoc = normalizeRunSubagentInput(
    runSubagentSchema.parse({
      role: 'Security Auditor',
      instructions: 'Focus on token storage and SSRF.',
      task: 'Audit webhook handlers.',
      toolProfile: 'web_only',
    }),
  );
  assert.equal(adhoc.tasks[0]!.role, 'Security Auditor');
  assert.equal(adhoc.tasks[0]!.toolProfile, 'web_only');
  assert.equal(adhoc.tasks[0]!.includeWorkspaceDocs, false);

  assert.throws(
    () =>
      normalizeRunSubagentInput(
        runSubagentSchema.parse({
          task: 'Missing role and preset',
        }),
      ),
    (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
  );

  assert.throws(
    () =>
      normalizeRunSubagentInput(
        runSubagentSchema.parse({
          task: 'Top level',
          tasks: [{ preset: 'researcher', task: 'Nested' }],
        }),
      ),
    (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
  );

  assert.equal(isRunSubagentPayloadReadOnly({ preset: 'researcher', task: 'Look up docs' }), true);
  assert.equal(isRunSubagentPayloadReadOnly({ preset: 'worker', task: 'Edit files' }), false);
  assert.equal(
    isRunSubagentPayloadReadOnly({
      tasks: [
        { preset: 'reviewer', task: 'Check diff' },
        { role: 'Editor', toolProfile: 'workspace_write', task: 'Patch file' },
      ],
    }),
    false,
  );
});

test('monotonic tool filter blocks hard denylist, respects profile ceilings, and intersects allowedTools without widening', () => {
  const webPolicy = buildSubagentRuntimePolicy({
    toolProfile: 'web_only',
    allowedTools: ['web_search', 'write_file', 'create_bot'],
  });
  assert.equal(webPolicy.readOnlyOnly, true);
  assert.equal(webPolicy.mountWorkspace, false);
  assert.equal(isSubagentToolAllowed({ policy: webPolicy, toolName: 'web_search' }), true);
  assert.equal(isSubagentToolAllowed({ policy: webPolicy, toolName: 'web_fetch' }), false);
  assert.equal(isSubagentToolAllowed({ policy: webPolicy, toolName: 'read_file' }), false);
  assert.equal(isSubagentToolAllowed({ policy: webPolicy, toolName: 'write_file' }), false);
  assert.equal(isSubagentToolAllowed({ policy: webPolicy, toolName: 'create_bot' }), false);

  const nonePolicy = buildSubagentRuntimePolicy({ toolProfile: 'none' });
  assert.equal(isSubagentToolAllowed({ policy: nonePolicy, toolName: 'read_file' }), false);
  assert.equal(isSubagentToolAllowed({ policy: nonePolicy, toolName: 'web_search' }), false);

  const writePolicy = buildSubagentRuntimePolicy({
    toolProfile: 'workspace_write',
    disallowedTools: ['run_shell'],
  });
  assert.equal(isSubagentToolAllowed({ policy: writePolicy, toolName: 'edit_file' }), true);
  assert.equal(isSubagentToolAllowed({ policy: writePolicy, toolName: 'run_shell' }), false);

  // Every hard-denied tool is blocked even under `inherit`.
  const inheritPolicy = buildSubagentRuntimePolicy({ toolProfile: 'inherit' });
  for (const forbidden of [
    'create_bot',
    'ask_user',
    'propose_memory',
    'run_subagent',
    'start_side_task',
    'delegate_to_bot',
    'open_settings_link',
    'browser_handoff',
  ]) {
    assert.equal(SUBAGENT_HARD_DENYLIST.has(forbidden), true);
    assert.equal(isSubagentToolAllowed({ policy: inheritPolicy, toolName: forbidden }), false);
  }

  // Parent read-only clamp forces write profile down to read-only.
  const clamped = buildSubagentRuntimePolicy({ toolProfile: 'workspace_write', parentReadOnly: true });
  assert.equal(clamped.readOnlyOnly, true);
  assert.equal(isSubagentToolAllowed({ policy: clamped, toolName: 'write_file' }), false);
  assert.equal(isSubagentToolAllowed({ policy: clamped, toolName: 'read_file' }), true);
});

test('fitSectionsToBudget redistributes unused surplus from short sections to long sections', () => {
  const shortText = 'All clear.';
  const longText = `HEAD:${'A'.repeat(2000)}:TAIL`;
  const fitted = fitSectionsToBudget(
    [
      { id: 's1', text: shortText, individualCap: 4000 },
      { id: 's2', text: longText, individualCap: 4000 },
    ],
    1200,
  );
  assert.equal(fitted[0]!.text, shortText);
  assert.equal(fitted[0]!.truncated, false);
  assert.equal(fitted[1]!.truncated, true);
  assert.ok(fitted[1]!.text.length <= 1200 - shortText.length);
  assert.ok(fitted[1]!.text.startsWith('HEAD:'));
  assert.ok(fitted[1]!.text.endsWith(':TAIL'));
});

test('SubagentStepLimiter returns soft wrap-up guidance on first overshoot and hard-throws on second', () => {
  const limiter = new SubagentStepLimiter();
  const childRun = makeParentRun({
    id: 'run-child-limit',
    request: {
      requestId: 'req-child-limit',
      trigger: 'object_call',
      executor: { kind: 'bot', id: 'bot-main' },
      target: {},
      origin: { ephemeralSubagent: true, subagentMaxSteps: 2 },
    },
  });

  // Discovery calls do not count against step budget.
  assert.equal(limiter.checkBeforeTool(childRun, 'tool_search'), undefined);
  assert.equal(limiter.checkBeforeTool(childRun, 'read_file'), undefined);
  assert.equal(limiter.checkBeforeTool(childRun, 'search_files'), undefined);

  // 3rd real tool call -> soft wrap-up payload.
  const soft = limiter.checkBeforeTool(childRun, 'read_file');
  assert.equal(soft?.stepLimitReached, true);

  // 4th real tool call -> hard error.
  assert.throws(
    () => limiter.checkBeforeTool(childRun, 'read_file'),
    (err: unknown) => err instanceof HostError && err.code === 'SUBAGENT_STEP_LIMIT_EXCEEDED',
  );
  assert.equal(limiter.consumeReachedFlag('run-child-limit'), true);
  assert.equal(limiter.consumeReachedFlag('run-child-limit'), false);
});

test('assembleSubagentSystemContext builds focused ephemeral prompt and buildSanitizedParentSummary strips noise', () => {
  const store = createMemoryStore();
  store.put(STORE_TABLES.messages, {
    id: 'm1',
    botId: 'bot-main',
    sessionId: 'sess-main',
    role: 'user',
    text: 'Please review the payment gateway timeout handling.',
    seq: 1,
  });
  store.put(STORE_TABLES.messages, {
    id: 'm2',
    botId: 'bot-main',
    sessionId: 'sess-main',
    role: 'system',
    kind: 'delegation_result',
    text: 'ignored system card',
    seq: 2,
  });
  const summary = buildSanitizedParentSummary(store, 'bot-main', 'sess-main');
  assert.ok(summary?.includes('payment gateway timeout handling'));
  assert.ok(!summary?.includes('ignored system card'));

  const policy = buildSubagentRuntimePolicy({ toolProfile: 'workspace_read' });
  const assembled = assembleSubagentSystemContext({
    config: {
      subagentId: 'sub_1',
      batchId: 'batch_1',
      role: 'Security Auditor',
      preset: 'reviewer',
      instructions: 'Check OWASP Top 10.',
      toolProfile: 'workspace_read',
      contextMode: 'parent_summary',
      includeWorkspaceDocs: false,
      modelTier: 'subagent_default',
      maxSteps: 8,
      maxOutputChars: 4000,
      timeoutSeconds: 180,
      mode: 'sync',
    },
    policy,
    parentBotName: 'Main Assistant',
    workspacePath: '/tmp/ws',
    runtimeEnvLines: ['Current date: 2026-12-15'],
    parentSummary: summary,
  });
  const joined = assembled.allBlocks.join('\n');
  assert.ok(joined.includes('Security Auditor'));
  assert.ok(joined.includes('Check OWASP Top 10.'));
  assert.ok(joined.includes('payment gateway timeout handling'));
  assert.ok(joined.includes('Read-only mode is enforced'));
});

test('executeRunSubagentTool runs parallel sync fan-out without creating bot_sessions, mirrors parent RunSteps, and unifies runs.children', async () => {
  const store = createMemoryStore();
  store.put(STORE_TABLES.bots, { id: 'bot-main', name: 'Main BOT', role: 'General helper', archived: false });
  const parentRun = makeParentRun();
  store.put(STORE_TABLES.runs, parentRun);

  let runCounter = 0;
  const runMap = new Map<string, Run>([[parentRun.id, parentRun]]);
  const runs: Runs = {
    start(req: RunRequest): Run {
      runCounter += 1;
      const childId = `run-child-${runCounter}`;
      const role = String(req.origin?.subagentRole ?? 'Subagent');
      const isAsync = req.detachFromParent === true;
      const created: Run = {
        id: childId,
        request: req,
        status: isAsync ? 'running' : 'succeeded',
        lastSeq: 1,
        createdAt: Date.now(),
        startedAt: Date.now(),
        endedAt: isAsync ? undefined : Date.now() + 25,
        text: isAsync ? '' : `Findings from ${role}`,
        totalStepCount: isAsync ? 0 : 2,
        actualModel: { modelId: 'deepseek-chat' },
        usage: { inputTokens: 120, outputTokens: 45 },
      };
      runMap.set(childId, created);
      store.put(STORE_TABLES.runs, created);
      return created;
    },
    get(runId: string) {
      return runMap.get(runId);
    },
    events() {
      return [];
    },
    async wait(runId: string) {
      return runMap.get(runId)!;
    },
    cancel(runId: string) {
      const existing = runMap.get(runId)!;
      const next: Run = { ...existing, status: 'cancelled', endedAt: Date.now() };
      runMap.set(runId, next);
      store.put(STORE_TABLES.runs, next);
      return next;
    },
  };

  const recordedSteps: RunStep[] = [];
  const execution: Execution = {
    run: parentRun,
    prepared: { messages: [], sessionMode: 'resume_owned', metadata: {} },
    signal: new AbortController().signal,
    attempt: () => 'att-1',
    phase: () => {
      // No-op stub
    },
    delta: () => {
      // No-op stub
    },
    recordStep: (step) => {
      const idx = recordedSteps.findIndex((s) => s.id === step.id);
      if (idx >= 0) recordedSteps[idx] = step;
      else recordedSteps.push(step);
    },
    callTool: async () => ({}),
    ask: async () => ({}),
  };

  const botsStub = () =>
    ({
      active: (botId: string) => store.get(STORE_TABLES.bots, botId),
    }) as never;

  const syncResult = (await executeRunSubagentTool({
    store,
    runs,
    bots: botsStub,
    execution,
    key: 'call-sync-1',
    input: {
      tasks: [
        { preset: 'reviewer', role: 'Security Auditor', task: 'Audit auth.' },
        { preset: 'researcher', role: 'Doc Researcher', task: 'Find RFC details.' },
      ],
    },
    intent: () => {
      // No-op stub
    },
  })) as {
    mode: string;
    summary: { total: number; succeeded: number };
    results: Array<{ role: string; output: string }>;
  };

  assert.equal(syncResult.mode, 'sync');
  assert.equal(syncResult.summary.total, 2);
  assert.equal(syncResult.summary.succeeded, 2);
  assert.equal(syncResult.results[0]!.role, 'Security Auditor');
  assert.ok(syncResult.results[0]!.output.includes('Security Auditor'));
  assert.equal(
    store.list(STORE_TABLES.bot_sessions).length,
    0,
    'ephemeral subagents must not create bot_sessions rows',
  );
  assert.equal(recordedSteps.length, 2);
  assert.equal(recordedSteps[0]!.subagent?.role, 'Security Auditor');
  assert.equal(recordedSteps[0]!.status, 'confirmed');

  // Verify unified runs.children includes both ephemeral subagents.
  const unifiedChildren = listUnifiedChildRuns(store, runs, parentRun.id, 'object_calls');
  assert.equal(unifiedChildren.length, 2);
  assert.equal(unifiedChildren[0]!.childKind, 'subagent');
  assert.equal(unifiedChildren[0]!.roleLabel, 'Security Auditor');

  // Verify nested subagent spawning is strictly forbidden (MAX_SUBAGENT_DEPTH = 1).
  const nestedParent = makeParentRun({
    id: 'run-child-1',
    request: {
      requestId: 'req-nested',
      trigger: 'object_call',
      executor: { kind: 'bot', id: 'bot-main' },
      target: {},
      origin: { ephemeralSubagent: true, principalId: 'owner', isOwner: true },
    },
  });
  await assert.rejects(
    () =>
      executeRunSubagentTool({
        store,
        runs,
        bots: botsStub,
        execution: { ...execution, run: nestedParent },
        key: 'call-nested',
        input: { preset: 'researcher', task: 'Attempt nested spawn' },
        intent: () => {
          // No-op stub
        },
      }),
    (err: unknown) => err instanceof HostError && err.code === 'SUBAGENT_NESTING_FORBIDDEN',
  );

  // Verify Plan Mode rejects workspace_write subagent requests.
  await assert.rejects(
    () =>
      executeRunSubagentTool({
        store,
        runs,
        bots: botsStub,
        execution: { ...execution, prepared: { ...execution.prepared, metadata: { planMode: true } } },
        key: 'call-plan-write',
        input: { preset: 'worker', task: 'Modify code during plan mode' },
        intent: () => {
          // No-op stub
        },
      }),
    (err: unknown) => err instanceof HostError && err.code === 'PLAN_MODE_READ_ONLY',
  );

  // Verify async mode persists async_bot_tasks with taskKind='subagent' and enforces concurrency cap.
  const asyncRes = (await executeRunSubagentTool({
    store,
    runs,
    bots: botsStub,
    execution,
    key: 'call-async-1',
    input: {
      mode: 'async',
      tasks: [
        { role: 'Async 1', task: 'Task 1' },
        { role: 'Async 2', task: 'Task 2' },
        { role: 'Async 3', task: 'Task 3' },
        { role: 'Async 4', task: 'Task 4' },
      ],
    },
    intent: () => {
      // No-op stub
    },
  })) as { started: boolean; tasks: Array<{ role: string }> };
  assert.equal(asyncRes.started, true);
  assert.equal(asyncRes.tasks.length, 4);

  await assert.rejects(
    () =>
      executeRunSubagentTool({
        store,
        runs,
        bots: botsStub,
        execution,
        key: 'call-async-overflow',
        input: { preset: 'researcher', task: '5th concurrent subagent' },
        intent: () => {
          // No-op stub
        },
      }),
    (err: unknown) => err instanceof HostError && err.code === 'SUBAGENT_LIMIT_EXCEEDED',
  );
});

test('roleRoute preserves configured effort and honors subagentModelTier and resolveAttentionRunLineage annotates subagentRole', () => {
  const store = createMemoryStore();
  store.put(STORE_TABLES.model_connections, {
    id: 'conn-1',
    name: 'Test Provider',
    kind: 'pi',
    enabled: true,
    identityEpoch: 1,
    status: 'connected',
  });
  store.put(STORE_TABLES.models, {
    id: 'conn-1:fast-model',
    connectionId: 'conn-1',
    identityEpoch: 1,
    modelId: 'fast-model',
    name: 'Fast Model',
    available: true,
    verified: true,
    tools: true,
    efforts: ['low', 'medium', 'high'],
  });
  store.put(STORE_TABLES.models, {
    id: 'conn-1:sub-model',
    connectionId: 'conn-1',
    identityEpoch: 1,
    modelId: 'sub-model',
    name: 'Sub Model',
    available: true,
    verified: true,
    tools: true,
    efforts: ['low', 'medium', 'high'],
  });
  store.put(STORE_TABLES.model_settings, {
    id: 'role-defaults',
    version: 1,
    subagent: { kind: 'direct', connectionId: 'conn-1', modelId: 'sub-model', effort: 'low' },
    auxiliary: [{ kind: 'direct', connectionId: 'conn-1', modelId: 'fast-model', effort: 'low' }],
  });

  const makeExec = (origin: Data): Execution => ({
    run: makeParentRun({
      id: 'run-sub-route',
      request: {
        requestId: 'req-sub-route',
        trigger: 'object_call',
        executor: { kind: 'bot', id: 'bot-main' },
        target: {},
        origin,
      },
    }),
    prepared: { messages: [], sessionMode: 'new_ephemeral', requiresTools: true },
    signal: new AbortController().signal,
    attempt: () => 'a1',
    phase: () => {
      // No-op stub
    },
    delta: () => {
      // No-op stub
    },
    callTool: async () => ({}),
    ask: async () => ({}),
  });

  const baseSel = { kind: 'direct' as const, connectionId: 'conn-1', modelId: 'sub-model' };
  const defaultRoute = roleRoute(
    store,
    baseSel,
    makeExec({ ephemeralSubagent: true, subagentModelTier: 'subagent_default' }),
  );
  assert.equal(defaultRoute?.candidates[0]?.modelId, 'sub-model');
  assert.equal(defaultRoute?.effort, 'low');
  assert.equal(defaultRoute?.candidates[0]?.effort, 'low');
  assert.equal(selectionForHostedRole(defaultRoute, baseSel).effort, 'low');

  const fastRoute = roleRoute(
    store,
    baseSel,
    makeExec({ ephemeralSubagent: true, subagentModelTier: 'fast', subagentEffort: 'medium' }),
  );
  assert.equal(fastRoute?.candidates[0]?.modelId, 'fast-model');
  assert.equal(fastRoute?.effort, 'medium');

  const inheritRoute = roleRoute(store, baseSel, makeExec({ ephemeralSubagent: true, subagentModelTier: 'inherit' }));
  assert.equal(inheritRoute, undefined);

  // Attention lineage annotates ephemeral subagent role cleanly.
  store.put(STORE_TABLES.bots, { id: 'bot-main', name: 'Main BOT', permissionPolicy: 'ask' });
  const parent = makeParentRun();
  const child = makeParentRun({
    id: 'run-child-approval',
    request: {
      requestId: 'req-child-approval',
      trigger: 'object_call',
      executor: { kind: 'bot', id: 'bot-main' },
      target: {},
      parentRunId: parent.id,
      origin: { ephemeralSubagent: true, subagentRole: 'Security Auditor' },
    },
  });
  const lineage = resolveAttentionRunLineage(store, child, (rid) => (rid === parent.id ? parent : child));
  assert.equal(lineage.rootBotId, 'bot-main');
  assert.equal(lineage.rootSessionId, 'sess-main');
  assert.equal(lineage.delegationChain?.length, 2);
  assert.equal(lineage.delegationChain?.[1]?.name, 'Security Auditor');
  assert.equal(lineage.delegationChain?.[1]?.subagentRole, 'Security Auditor');
});
