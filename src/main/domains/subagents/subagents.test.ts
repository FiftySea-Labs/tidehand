import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { resolveExecutionProfile } from '../../models/execution-profile';
import { resolveHostedRoleSelection, roleRoute, selectionForHostedRole } from '../../models/role-routing';
import { resolveExecutorWorkspace } from '../../policy/workspace-scope';
import { projectRunDetail } from '../../remote/projector';
import { resolveAttentionRunLineage } from '../../runtime/attention-lineage';
import { createRuntime } from '../../runtime/runs';
import { openWorkspace } from '../../storage/sqlite';
import { ALL_BUILTIN_TOOL_NAMES } from '../tools/builtin-catalog';
import { assembleRunTools } from '../tools/register-tools';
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
  normalizeSubagentTerminalStatus,
  prepareEphemeralSubagentRun,
  RESEARCH_ALLOWED_TOOLS,
  runSubagentSchema,
  SUBAGENT_HARD_DENYLIST,
  SubagentStepLimiter,
  syncSubagentExecutionOnSettle,
  WEB_ONLY_ALLOWED_TOOLS,
  WORKSPACE_READ_ALLOWED_TOOLS,
  WORKSPACE_WRITE_ALLOWED_TOOLS,
  WORKSPACE_WRITE_EXTRA_TOOLS,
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

test('SUBAGENT_HARD_DENYLIST and profile allowlists match ALL_BUILTIN_TOOL_NAMES and block real high-risk tools', () => {
  for (const name of SUBAGENT_HARD_DENYLIST) {
    assert.equal(ALL_BUILTIN_TOOL_NAMES.has(name), true, `Unknown tool in SUBAGENT_HARD_DENYLIST: ${name}`);
  }
  for (const set of [
    WEB_ONLY_ALLOWED_TOOLS,
    WORKSPACE_READ_ALLOWED_TOOLS,
    RESEARCH_ALLOWED_TOOLS,
    WORKSPACE_WRITE_EXTRA_TOOLS,
    WORKSPACE_WRITE_ALLOWED_TOOLS,
  ]) {
    for (const name of set) {
      assert.equal(ALL_BUILTIN_TOOL_NAMES.has(name), true, `Unknown tool in subagent profile allowlist: ${name}`);
    }
  }

  const inheritPolicy = buildSubagentRuntimePolicy({ toolProfile: 'inherit' });
  for (const dangerous of [
    'browser_fill_secret',
    'vault_list',
    'capture_screen',
    'ssh_manage_host',
    'app_settings_update',
    'app_settings_reset',
    'session_start_new',
    'webhook_create',
    'watcher_create',
    'invoke_flow_tool',
    'render_html_preview',
    'html_preview',
  ]) {
    assert.equal(isSubagentToolAllowed({ policy: inheritPolicy, toolName: dangerous }), false, dangerous);
  }
});

test('web_only subagent blocks attach_file and resolves zero workspace path via resolveExecutorWorkspace', () => {
  const store = createMemoryStore();
  store.put(STORE_TABLES.bots, {
    id: 'bot-secret',
    name: 'Secret BOT',
    workspacePath: '/tmp/secret-parent-ws',
    permissionPolicy: 'workspace_auto',
  });
  const policy = buildSubagentRuntimePolicy({ toolProfile: 'web_only' });
  assert.equal(policy.mountWorkspace, false);
  assert.equal(isSubagentToolAllowed({ policy, toolName: 'attach_file' }), false);

  const webOnlyRun = makeParentRun({
    id: 'run-sub-web-only',
    request: {
      requestId: 'req-web-only',
      trigger: 'object_call',
      executor: { kind: 'bot', id: 'bot-secret' },
      target: {},
      origin: {
        kind: 'desktop',
        principalId: 'owner',
        isOwner: true,
        ephemeralSubagent: true,
        mountWorkspace: false,
        subagentPolicy: policy as unknown as Data,
      },
    },
  });
  const ws = resolveExecutorWorkspace(store, webOnlyRun);
  assert.equal(ws.workspacePath, undefined);
  assert.equal(ws.policy, 'ask');
  assert.equal(ws.allowWorkspaceWrite, false);
});

test('assembleRunTools preserves deferred read-only MCP tools for research subagents and blocks high-risk tools under inherit', () => {
  const store = createMemoryStore();
  store.put(STORE_TABLES.bots, {
    id: 'bot-mcp',
    name: 'MCP BOT',
    workspacePath: '/tmp/ws-mcp',
    permissionPolicy: 'workspace_auto',
  });
  const mockMcp = {
    listTools: () => [
      {
        server: { id: 'srv-docs', name: 'Docs', progressiveDiscovery: 'always' as const, trustReadOnlyHint: true },
        tool: {
          name: 'search_docs',
          qualifiedName: 'mcp_docs__search_docs',
          description: 'Search docs',
          inputSchema: { type: 'object', properties: {} },
          annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
        },
      },
      {
        server: { id: 'srv-docs', name: 'Docs', progressiveDiscovery: 'always' as const, trustReadOnlyHint: true },
        tool: {
          name: 'delete_docs',
          qualifiedName: 'mcp_docs__delete_docs',
          description: 'Delete docs',
          inputSchema: { type: 'object', properties: {} },
          annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
        },
      },
    ],
  };

  const researchPolicy = buildSubagentRuntimePolicy({ toolProfile: 'research' });
  const researchRun = makeParentRun({
    id: 'run-sub-mcp-research',
    request: {
      requestId: 'req-mcp-research',
      trigger: 'object_call',
      executor: { kind: 'bot', id: 'bot-mcp' },
      target: {},
      origin: {
        kind: 'desktop',
        principalId: 'owner',
        isOwner: true,
        ephemeralSubagent: true,
        mountWorkspace: true,
        readOnlyOnly: true,
        subagentPolicy: researchPolicy as unknown as Data,
      },
    },
  });
  const preparedResearch: { messages: []; tools?: unknown[]; metadata?: Data; sessionMode: 'new_ephemeral' } = {
    messages: [],
    sessionMode: 'new_ephemeral',
    metadata: { workspacePath: '/tmp/ws-mcp', readOnlyOnly: true },
  };
  const indices = new WeakMap();
  assembleRunTools(
    {
      store,
      mcp: mockMcp as never,
      preparedIndices: indices as never,
      resolveRunPolicy: () => undefined,
      grants: () => [],
      isMcpServerOptedOut: () => false,
      isComputerUseOptedOut: () => true,
      buildAuthorizationMetadata: () => ({
        authorizationStamp: 's',
        nonMcpGrantsSnapshot: {},
        capabilityStamps: { browserProfileDigest: '' } as never,
      }),
      mcpServerSecurityStamp: () => 'stamp',
    },
    researchRun,
    preparedResearch as never,
  );
  const deferredNames = (preparedResearch.metadata?.deferredToolNames as string[]) ?? [];
  assert.ok(deferredNames.includes('mcp_docs__search_docs'), 'deferred read-only MCP tool must stay visible');
  assert.ok(!deferredNames.includes('mcp_docs__delete_docs'), 'destructive MCP tool must be excluded');

  // Verify `inherit` subagent still excludes `vault_list` and `browser_fill_secret`.
  const inheritPolicy = buildSubagentRuntimePolicy({ toolProfile: 'inherit' });
  const inheritRun = makeParentRun({
    id: 'run-sub-inherit',
    request: {
      requestId: 'req-inherit',
      trigger: 'object_call',
      executor: { kind: 'bot', id: 'bot-mcp' },
      target: {},
      origin: {
        kind: 'desktop',
        principalId: 'owner',
        isOwner: true,
        ephemeralSubagent: true,
        mountWorkspace: true,
        subagentPolicy: inheritPolicy as unknown as Data,
      },
    },
  });
  const preparedInherit: {
    messages: [];
    tools?: Array<{ name: string }>;
    metadata?: Data;
    sessionMode: 'new_ephemeral';
  } = {
    messages: [],
    sessionMode: 'new_ephemeral',
    metadata: { workspacePath: '/tmp/ws-mcp' },
  };
  assembleRunTools(
    {
      store,
      mcp: { listTools: () => [] } as never,
      extras: { vault: {} as never, stageRunAttachment: (() => {}) as never },
      preparedIndices: indices as never,
      resolveRunPolicy: () => undefined,
      grants: () => [],
      isMcpServerOptedOut: () => false,
      isComputerUseOptedOut: () => true,
      buildAuthorizationMetadata: () => ({
        authorizationStamp: 's',
        nonMcpGrantsSnapshot: {},
        capabilityStamps: { browserProfileDigest: '' } as never,
      }),
      mcpServerSecurityStamp: () => 'stamp',
    },
    inheritRun,
    preparedInherit as never,
  );
  const allInheritNames = [
    ...(preparedInherit.tools ?? []).map((t) => t.name),
    ...((preparedInherit.metadata?.deferredToolNames as string[]) ?? []),
  ];
  assert.ok(!allInheritNames.includes('vault_list'));
  assert.ok(!allInheritNames.includes('browser_fill_secret'));
});

test('worker preset inherits default allowShell, uses native_confined_workspace, and sync strict subagents preserve approval bubbling', () => {
  const store = createMemoryStore();
  const defaultBot = {
    id: 'bot-worker',
    name: 'Default Local BOT',
    role: 'Coder',
    workspacePath: '/tmp/ws-worker',
    permissionPolicy: 'workspace_auto' as const,
    version: 1,
    // allowShell intentionally omitted (opt-out default = enabled)
  };
  store.put(STORE_TABLES.bots, defaultBot);

  const workerPolicy = buildSubagentRuntimePolicy({ toolProfile: 'workspace_write' });
  assert.equal(workerPolicy.hasCustomToolFilter, false);

  const workerRun = makeParentRun({
    id: 'run-sub-worker',
    request: {
      requestId: 'req-worker',
      trigger: 'object_call',
      executor: { kind: 'bot', id: defaultBot.id },
      target: {},
      origin: {
        kind: 'desktop',
        principalId: 'owner',
        isOwner: true,
        ephemeralSubagent: true,
        mountWorkspace: true,
        subagentPolicy: workerPolicy as unknown as Data,
        subagentConfig: {
          subagentId: 'sub_w',
          batchId: 'b_w',
          role: 'Worker',
          preset: 'worker',
          toolProfile: 'workspace_write',
          contextMode: 'isolated',
          includeWorkspaceDocs: true,
          modelTier: 'subagent_default',
          maxSteps: 12,
          maxOutputChars: 4000,
          timeoutSeconds: 180,
          mode: 'sync',
        } as unknown as Data,
      },
    },
  });
  const preparedWorker = prepareEphemeralSubagentRun({ store, run: workerRun, bot: defaultBot as never });
  assert.equal(preparedWorker.metadata?.allowShell, true);
  const workerExecProfile = resolveExecutionProfile({ run: workerRun, prepared: preparedWorker, nonOwner: false });
  assert.equal(workerExecProfile.mode, 'native_confined_workspace');
  assert.equal(workerExecProfile.failClosedOnApproval, false);

  // Sync owner 1:1 research subagent uses host_controlled_strict but still allows approval bubbling.
  const researchPolicy = buildSubagentRuntimePolicy({ toolProfile: 'research' });
  const researchRun = makeParentRun({
    id: 'run-sub-research-strict',
    request: {
      requestId: 'req-research-strict',
      trigger: 'object_call',
      executor: { kind: 'bot', id: defaultBot.id },
      target: {},
      origin: {
        kind: 'desktop',
        principalId: 'owner',
        isOwner: true,
        ephemeralSubagent: true,
        mountWorkspace: true,
        readOnlyOnly: true,
        subagentHasCustomToolFilter: true,
        subagentPolicy: researchPolicy as unknown as Data,
        subagentConfig: {
          subagentId: 'sub_r',
          batchId: 'b_r',
          role: 'Researcher',
          preset: 'researcher',
          toolProfile: 'research',
          contextMode: 'isolated',
          includeWorkspaceDocs: false,
          modelTier: 'subagent_default',
          maxSteps: 10,
          maxOutputChars: 4000,
          timeoutSeconds: 180,
          mode: 'sync',
        } as unknown as Data,
      },
    },
  });
  const preparedResearch = prepareEphemeralSubagentRun({ store, run: researchRun, bot: defaultBot as never });
  const syncStrictProfile = resolveExecutionProfile({
    run: researchRun,
    prepared: preparedResearch,
    nonOwner: false,
  });
  assert.equal(syncStrictProfile.mode, 'host_controlled_strict');
  assert.equal(syncStrictProfile.failClosedOnApproval, false);

  // Async subagent still fails closed on approval.
  const asyncRun = makeParentRun({
    ...researchRun,
    id: 'run-sub-async-strict',
    request: {
      ...researchRun.request,
      origin: { ...(researchRun.request.origin ?? {}), asyncTask: true },
    },
  });
  const asyncStrictProfile = resolveExecutionProfile({ run: asyncRun, prepared: preparedResearch, nonOwner: false });
  assert.equal(asyncStrictProfile.failClosedOnApproval, true);

  // When role-defaults.subagent is NOT configured, resolveHostedRoleSelection still preserves task.effort.
  const noSlotStore = createMemoryStore();
  const baseSel = { kind: 'direct' as const, connectionId: 'conn-1', modelId: 'gpt-5' };
  const resolved = resolveHostedRoleSelection(noSlotStore, baseSel, {
    run: makeParentRun({
      id: 'run-sub-effort-fallback',
      request: {
        requestId: 'req-ef',
        trigger: 'object_call',
        executor: { kind: 'bot', id: defaultBot.id },
        target: {},
        origin: { ephemeralSubagent: true, subagentModelTier: 'subagent_default', subagentEffort: 'low' },
      },
    }),
    prepared: preparedResearch,
    signal: new AbortController().signal,
    attempt: () => 'a',
    phase: () => {
      // No-op
    },
    delta: () => {
      // No-op
    },
    callTool: async () => ({}),
    ask: async () => ({}),
  });
  assert.equal(resolved.hostedRole, undefined);
  assert.equal(resolved.selection.effort, 'low');
});

test('executeRunSubagentTool enforces trigger/readOnly guards, settles async parent step, and fails empty sync timeouts', async () => {
  const store = createMemoryStore();
  store.put(STORE_TABLES.bots, { id: 'bot-g', name: 'Guard BOT', role: 'Helper', archived: false });
  const stubRuns: Runs = {
    start: (req) => ({
      id: `child-${req.requestId}`,
      request: req,
      status: 'running',
      lastSeq: 1,
      createdAt: Date.now(),
      startedAt: Date.now(),
      text: '',
    }),
    get: () => undefined,
    events: () => [],
    wait: async () => {
      throw new Error('not expected');
    },
    cancel: () => {
      throw new Error('not expected');
    },
  };
  const makeExecFor = (run: Run, recorded: RunStep[] = []): Execution => ({
    run,
    prepared: { messages: [], sessionMode: 'resume_owned', metadata: {} },
    signal: new AbortController().signal,
    attempt: () => 'a1',
    phase: () => {
      // No-op
    },
    delta: () => {
      // No-op
    },
    recordStep: (s) => recorded.push(s),
    callTool: async () => ({}),
    ask: async () => ({}),
  });

  // Non-bot_message trigger blocked.
  await assert.rejects(
    () =>
      executeRunSubagentTool({
        store,
        runs: stubRuns,
        bots: () => ({ active: () => store.get(STORE_TABLES.bots, 'bot-g') }) as never,
        execution: makeExecFor(
          makeParentRun({
            request: { ...makeParentRun().request, trigger: 'schedule' },
          }),
        ),
        key: 'k-sched',
        input: { preset: 'researcher', task: 'Do work' },
        intent: () => {
          // No-op
        },
      }),
    (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
  );

  // readOnlyOnly parent blocked.
  await assert.rejects(
    () =>
      executeRunSubagentTool({
        store,
        runs: stubRuns,
        bots: () => ({ active: () => store.get(STORE_TABLES.bots, 'bot-g') }) as never,
        execution: makeExecFor(
          makeParentRun({
            request: {
              ...makeParentRun().request,
              origin: { kind: 'desktop', principalId: 'owner', isOwner: true, readOnlyOnly: true },
            },
          }),
        ),
        key: 'k-ro',
        input: { preset: 'researcher', task: 'Do work' },
        intent: () => {
          // No-op
        },
      }),
    (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
  );

  // Async mode marks parent step confirmed immediately (not stuck running) and syncSubagentExecutionOnSettle marks stepLimitReached -> partial.
  const asyncSteps: RunStep[] = [];
  const asyncRes = await executeRunSubagentTool({
    store,
    runs: stubRuns,
    bots: () => ({ active: () => store.get(STORE_TABLES.bots, 'bot-g') }) as never,
    execution: makeExecFor(makeParentRun(), asyncSteps),
    key: 'k-async-step',
    input: { preset: 'researcher', task: 'Background audit', mode: 'async' },
    intent: () => {
      // No-op
    },
  });
  assert.equal(asyncRes.mode, 'async');
  assert.equal(asyncSteps.length, 1);
  assert.equal(asyncSteps[0]?.status, 'confirmed');
  const childRunId = (asyncRes.tasks as Array<{ childRunId: string }>)[0]!.childRunId;
  syncSubagentExecutionOnSettle(
    store,
    makeParentRun({
      id: childRunId,
      status: 'succeeded',
      text: 'Partial background audit',
      result: { subagentStepLimitReached: true },
      request: {
        ...makeParentRun().request,
        trigger: 'object_call',
        origin: { ephemeralSubagent: true },
      },
    }),
  );
  const settledRow = store
    .list<Item & { childRunId: string; status: string; stepLimitReached?: boolean }>(STORE_TABLES.subagent_executions)
    .find((r) => r.childRunId === childRunId);
  assert.equal(settledRow?.status, 'partial');
  assert.equal(settledRow?.stepLimitReached, true);

  // Timeout status normalization: empty output fails with SUBAGENT_TIMEOUT; non-empty output settles partial.
  assert.equal(normalizeSubagentTerminalStatus('cancelled', false, true, false), 'failed');
  assert.equal(normalizeSubagentTerminalStatus('cancelled', false, true, true), 'partial');
  assert.equal(normalizeSubagentTerminalStatus('succeeded', true, false, true), 'partial');
  assert.equal(normalizeSubagentTerminalStatus('succeeded', false, false, true), 'succeeded');
});

test('real runtime recordStep emits step.subagent in tool_start/tool_end events and projector preserves subagent metadata', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'th-subagent-rt-'));
  const wsStore = openWorkspace(tmpDir);
  const runtime = createRuntime(wsStore);
  try {
    const emitted: Array<{ seq: number; type: string; payload: Data }> = [];
    runtime.onEvent((ev) => {
      emitted.push({ seq: ev.seq, type: ev.type, payload: ev.payload });
    });
    runtime.configure(
      {
        prepare: () => ({ messages: [{ role: 'user', content: 'hi' }], sessionMode: 'new_ephemeral' }),
        settle: () => undefined,
        callTool: async () => ({}),
      } as never,
      {
        execute: async (exec: Execution) => {
          exec.recordStep?.({
            id: 'subagent:child-e2e-1',
            kind: 'child_run',
            name: 'run_subagent',
            label: 'Security Auditor',
            status: 'running',
            startedAt: 1000,
            summary: 'Scanning auth middleware',
            subagent: {
              subagentId: 'sub_e2e_1',
              batchId: 'batch_e2e_1',
              childRunId: 'child-e2e-1',
              role: 'Security Auditor',
              preset: 'reviewer',
              toolProfile: 'workspace_read',
              mode: 'sync',
              readOnly: true,
              stepsCount: 2,
              maxSteps: 8,
              latestActivity: 'Scanning auth middleware',
            },
          });
          exec.recordStep?.({
            id: 'subagent:child-e2e-1',
            kind: 'child_run',
            name: 'run_subagent',
            label: 'Security Auditor',
            status: 'confirmed',
            startedAt: 1000,
            endedAt: 2000,
            summary: 'No auth bypass found.',
            subagent: {
              subagentId: 'sub_e2e_1',
              batchId: 'batch_e2e_1',
              childRunId: 'child-e2e-1',
              role: 'Security Auditor',
              preset: 'reviewer',
              toolProfile: 'workspace_read',
              mode: 'sync',
              readOnly: true,
              stepsCount: 3,
              maxSteps: 8,
              latestActivity: 'No auth bypass found.',
            },
          });
          return { text: 'Done', usage: {} };
        },
      } as never,
    );
    runtime.resume();

    const started = runtime.runs.start({
      requestId: 'req-e2e-sub-event',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-e2e' },
      target: { sessionId: 'sess-e2e' },
      input: { text: 'audit' },
    });
    const done = await runtime.runs.wait(started.id);
    assert.equal(done.status, 'succeeded');
    const startEv = emitted.find((e) => e.type === 'tool_start');
    const endEv = emitted.find((e) => e.type === 'tool_end');
    assert.ok(startEv);
    assert.ok(endEv);
    assert.equal((startEv.payload.subagent as Data | undefined)?.childRunId, 'child-e2e-1');
    assert.equal((startEv.payload.subagent as Data | undefined)?.role, 'Security Auditor');
    assert.equal((startEv.payload.subagent as Data | undefined)?.stepsCount, 2);
    assert.equal((endEv.payload.subagent as Data | undefined)?.stepsCount, 3);
    assert.equal(endEv.payload.status, 'confirmed');

    // Even when a huge run forces `projectRunDetail` into metadata-only step trimming, `subagent` survives.
    const hugeRun = {
      ...done,
      reasoning: 'X'.repeat(600 * 1024),
    };
    const projected = projectRunDetail(hugeRun) as Run;
    assert.equal(projected.steps?.[0]?.subagent?.childRunId, 'child-e2e-1');
    assert.equal(projected.steps?.[0]?.subagent?.role, 'Security Auditor');
  } finally {
    await runtime.shutdown();
    wsStore.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
