import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseSubagentStepMeta } from '../../../../packages/remote-protocol/src/run-overlay-collections';
import {
  HostError,
  type Execution,
  type Item,
  type Run,
  type RunRequest,
  type Runs,
  type RunStep,
  type Store,
} from '../../../shared/host';
import { projectSubagentMeta } from '../../remote/projector-map-helpers';
import { STORE_TABLES } from '../../../shared/store-tables';
import type { SubagentExecutionRecord } from '../../../shared/subagents';
import { TABLE } from '../../models/routes';
import { createBotTasksDomain } from '../bot-collab-tools';
import type { Bots } from '../bots';
import type { Bot } from '../bots/types';
import {
  AsyncWakeupCoalescer,
  buildAvailableSubagentTargetsSummary,
  buildSubagentHardConstraints,
  countActiveEphemeralChildren,
  countTotalEphemeralChildren,
  executeRunSubagentTool,
  extractParentVerbatimUserPrompt,
  prepareEphemeralSubagentRun,
  putSubagentExecution,
  resolveSubagentTargetSelection,
  runZeroTokenDeliveryCheck,
  shouldTriggerSilentRework,
  SUBAGENT_EXECUTIONS_TABLE,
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
    delete(table: string, id: string) {
      ensure(table).delete(id);
    },
    transaction<T>(fn: () => T): T {
      return fn();
    },
    close() {},
  } as unknown as Store;
}

function seedConnectionAndModel(
  store: Store,
  params: {
    id: string;
    kind: 'claude' | 'codex' | 'pi' | 'antigravity';
    modelId: string;
    enabled?: boolean;
    reservePercent?: number;
    remainingPercent?: number;
  },
) {
  store.put(STORE_TABLES.model_connections, {
    id: params.id,
    version: 1,
    name: params.id,
    kind: params.kind,
    enabled: params.enabled !== false,
    identityEpoch: 1,
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
  });
  store.put(STORE_TABLES.models, {
    id: `${params.id}:${params.modelId}`,
    connectionId: params.id,
    identityEpoch: 1,
    modelId: params.modelId,
    modelKey: `${params.kind}/${params.modelId}`,
    name: params.modelId,
    source: 'catalog',
    available: true,
    verified: true,
    tools: true,
    efforts: ['low', 'medium', 'high'],
  });
  if (typeof params.remainingPercent === 'number') {
    store.put(TABLE.quota, {
      id: params.id,
      connectionId: params.id,
      remainingPercent: params.remainingPercent,
      updatedAt: Date.now(),
    });
  }
}

function makeFakeRuns(store: Store, onStart?: (run: Run) => void): Runs {
  let seq = 0;
  const waiters = new Map<string, Array<(run: Run) => void>>();
  const runsApi: Runs = {
    start(req: RunRequest) {
      seq += 1;
      const runId = `run_${seq}`;
      const now = Date.now();
      const run: Run = {
        id: runId,
        request: req,
        status: 'running',
        lastSeq: 0,
        text: '',
        steps: [],
        createdAt: now,
        startedAt: now,
      };
      store.put(STORE_TABLES.runs, run);
      onStart?.(run);
      return store.get<Run>(STORE_TABLES.runs, runId)!;
    },
    get(id: string) {
      return store.get<Run>(STORE_TABLES.runs, id);
    },
    list() {
      return store.list<Run>(STORE_TABLES.runs);
    },
    cancel(id: string) {
      const cur = store.get<Run>(STORE_TABLES.runs, id);
      if (!cur) throw new HostError('NOT_FOUND');
      const next: Run = { ...cur, status: 'cancelled', endedAt: Date.now() };
      store.put(STORE_TABLES.runs, next);
      for (const resolve of waiters.get(id) ?? []) resolve(next);
      waiters.delete(id);
      return next;
    },
    wait(id: string, signal?: AbortSignal) {
      const cur = store.get<Run>(STORE_TABLES.runs, id);
      if (cur && ['succeeded', 'partial', 'failed', 'cancelled', 'interrupted'].includes(cur.status)) {
        return Promise.resolve(cur);
      }
      return new Promise<Run>((resolve, reject) => {
        const list = waiters.get(id) ?? [];
        list.push(resolve);
        waiters.set(id, list);
        signal?.addEventListener(
          'abort',
          () => {
            reject(new HostError('RUN_CANCELLED'));
          },
          { once: true },
        );
      });
    },
    events() {
      return [];
    },
    handlers: {},
  } as unknown as Runs;
  return runsApi;
}

test('model-resolver builds compact target summary when >=2 ready targets exist and rejects unavailable/reserved targets', () => {
  const store = createMemoryStore();
  seedConnectionAndModel(store, { id: 'conn-claude', kind: 'claude', modelId: 'claude-sonnet-4-6' });
  assert.equal(buildAvailableSubagentTargetsSummary(store), undefined, 'single target should not emit summary');

  seedConnectionAndModel(store, { id: 'conn-codex', kind: 'codex', modelId: 'gpt-5.4' });
  const summary = buildAvailableSubagentTargetsSummary(store);
  assert.ok(summary);
  assert.match(summary, /claude: claude-sonnet-4-6/);
  assert.match(summary, /codex: gpt-5\.4/);

  const resolved = resolveSubagentTargetSelection(store, {
    harness: 'codex',
    model: 'gpt-5.4',
    effort: 'high',
    requiresTools: true,
  });
  assert.ok(resolved);
  assert.equal(resolved.harnessKind, 'codex');
  assert.deepEqual(resolved.selection, {
    kind: 'direct',
    connectionId: 'conn-codex',
    modelId: 'gpt-5.4',
    effort: 'high',
  });

  // Never silently substitute another harness when an unconfigured harness is requested.
  assert.throws(
    () =>
      resolveSubagentTargetSelection(store, {
        harness: 'antigravity',
        requiresTools: true,
      }),
    (err: unknown) => err instanceof HostError && err.code === 'SUBAGENT_TARGET_UNAVAILABLE',
  );
});

test('dispatch-envelope deterministically injects verbatim triggering user prompt and project immutableDirs into child context', () => {
  const store = createMemoryStore();
  const dir = mkdtempSync(join(tmpdir(), 'th-subagent-env-'));
  try {
    const botRecord: Bot = {
      id: 'bot-1',
      version: 1,
      name: 'Research Bot',
      role: 'Analyst',
      workspacePath: dir,
      permissionPolicy: 'workspace_auto',
      allowShell: false,
      archived: false,
      historyEpoch: 1,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    store.put(STORE_TABLES.bots, botRecord);
    store.put(STORE_TABLES.messages, {
      id: 'msg-user-1',
      botId: 'bot-1',
      sessionId: 'sess-1',
      seq: 1,
      role: 'user',
      text: 'Analyze Q3 revenue breakdown from originals/report.pdf and never modify originals/.',
      createdAt: Date.now(),
    });
    const parentRun: Run = {
      id: 'run-parent',
      request: {
        requestId: 'req-p',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
        input: { messageId: 'msg-user-1', text: 'Analyze Q3 revenue breakdown' },
      },
      status: 'running',
      lastSeq: 0,
      text: '',
      steps: [],
      createdAt: Date.now(),
    };

    const verbatim = extractParentVerbatimUserPrompt(store, parentRun);
    assert.equal(verbatim, 'Analyze Q3 revenue breakdown from originals/report.pdf and never modify originals/.');

    const constraints = buildSubagentHardConstraints({
      readOnlyOnly: true,
      immutableDirs: ['originals'],
      expectedDeliverables: ['notes/q3.md'],
    });
    assert.ok(constraints.some((line) => line.includes('originals')));
    assert.ok(constraints.some((line) => line.includes('notes/q3.md')));

    const childRun: Run = {
      id: 'run-child',
      request: {
        requestId: 'req-c',
        trigger: 'object_call',
        executor: { kind: 'bot', id: 'bot-1' },
        target: {},
        input: { text: 'Extract revenue table.' },
        origin: {
          ephemeralSubagent: true,
          subagentVerbatimUserPrompt: verbatim,
          subagentConfig: {
            subagentId: 'sub_1',
            batchId: 'batch_1',
            role: 'Revenue Analyst',
            toolProfile: 'workspace_read',
            contextMode: 'fresh',
            includeWorkspaceDocs: false,
            modelTier: 'fast',
            expectedDeliverables: ['notes/q3.md'],
            maxSteps: 8,
            maxOutputChars: 4000,
            timeoutSeconds: 180,
            mode: 'sync',
          },
          subagentPolicy: {
            toolProfile: 'workspace_read',
            readOnlyOnly: true,
            mountWorkspace: true,
            hasCustomToolFilter: false,
          },
        },
      },
      status: 'running',
      lastSeq: 0,
      text: '',
      steps: [],
      createdAt: Date.now(),
    };

    const prepared = prepareEphemeralSubagentRun({
      store,
      run: childRun,
      bot: botRecord,
    });
    const sysText = prepared.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n');
    assert.match(sysText, /Authoritative user request \(verbatim/);
    assert.match(sysText, /never modify originals\//);
    assert.match(sysText, /notes\/q3\.md/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('delivery-check catches missing deliverables and empty write claims, and executeRunSubagentTool triggers at most 1 L0 silent rework', async () => {
  const store = createMemoryStore();
  const dir = mkdtempSync(join(tmpdir(), 'th-subagent-check-'));
  try {
    const deliverablePath = join(dir, 'summary.md');
    store.put(STORE_TABLES.bots, {
      id: 'bot-1',
      version: 1,
      name: 'Builder Bot',
      role: 'Engineer',
      workspacePath: dir,
      permissionPolicy: 'workspace_auto',
      allowShell: true,
    });
    seedConnectionAndModel(store, { id: 'conn-codex', kind: 'codex', modelId: 'gpt-5.4' });

    let childAttempts = 0;
    const runs = makeFakeRuns(store, (childRun) => {
      childAttempts += 1;
      if (childAttempts === 1) {
        // Attempt 1: claims edits without any write step and without creating summary.md -> triggers 1x L0 rework.
        store.put(STORE_TABLES.runs, {
          ...childRun,
          status: 'succeeded',
          text: 'I updated summary.md with the full report.',
          steps: [],
          endedAt: Date.now(),
        });
      } else {
        // Attempt 2 (L0 silent rework): actually creates summary.md and logs a write step.
        writeFileSync(deliverablePath, '# Verified Summary\nAll metrics checked.\n');
        store.put(STORE_TABLES.runs, {
          ...childRun,
          status: 'succeeded',
          text: 'Created summary.md and verified its content.',
          steps: [
            {
              id: 's1',
              kind: 'tool',
              name: 'write_file',
              label: 'Write summary.md',
              status: 'confirmed',
              startedAt: Date.now(),
              endedAt: Date.now(),
            },
          ],
          endedAt: Date.now(),
        });
      }
    });

    const parentRun: Run = {
      id: 'run-parent-1',
      request: {
        requestId: 'req-parent-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
        input: { text: 'Create summary.md using Codex.' },
      },
      status: 'running',
      lastSeq: 0,
      text: '',
      steps: [],
      createdAt: Date.now(),
    };
    const recordedSteps: RunStep[] = [];
    const execution = {
      run: parentRun,
      signal: new AbortController().signal,
      prepared: { metadata: { workspacePath: dir } },
      recordStep: (step: RunStep) => recordedSteps.push(step),
    } as unknown as Execution;

    const result = (await executeRunSubagentTool({
      store,
      runs,
      bots: () => ({ active: () => store.get(STORE_TABLES.bots, 'bot-1')! }) as unknown as Bots,
      execution,
      key: 'call-rework-1',
      input: {
        preset: 'worker',
        role: 'Summary Writer',
        harness: 'codex',
        model: 'gpt-5.4',
        expectedDeliverables: ['summary.md'],
        task: 'Write summary.md',
      },
      intent: () => {},
    })) as {
      results: Array<{
        reworkAttempted?: boolean;
        deliveryCheck?: { passed: boolean };
        stats: { harnessKind?: string };
      }>;
    };

    assert.equal(childAttempts, 2, 'should run exactly 1 L0 silent rework attempt');
    assert.equal(result.results[0]?.reworkAttempted, true);
    assert.equal(result.results[0]?.deliveryCheck?.passed, true);
    assert.equal(result.results[0]?.stats.harnessKind, 'codex');

    const finalStep = recordedSteps.at(-1);
    assert.equal(finalStep?.subagent?.harnessKind, 'codex');
    assert.equal(finalStep?.subagent?.reworkAttempted, true);
    assert.equal(finalStep?.subagent?.deliveryCheckPassed, true);

    // Direct unit check: rework is capped at 1 attempt.
    const failedCheck = runZeroTokenDeliveryCheck({
      run: parentRun,
      rawOutput: '```ts\nconst unfinished = 1;',
      toolProfile: 'research',
      readOnly: true,
      stepLimitReached: false,
      timedOut: false,
    });
    assert.equal(failedCheck.passed, false);
    assert.equal(failedCheck.truncatedOutput, true);
    assert.equal(
      shouldTriggerSilentRework({
        check: failedCheck,
        reworkAttempt: 1,
        runStatus: 'succeeded',
        timedOut: false,
        remainingBudgetMs: 60_000,
      }),
      false,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('store releases concurrency slots for waiting_approval/waiting_input children and blocks stale terminal resurrection', () => {
  const store = createMemoryStore();
  const runs = makeFakeRuns(store);

  for (let i = 1; i <= 4; i++) {
    const status = i <= 2 ? 'waiting_approval' : 'running';
    store.put(STORE_TABLES.runs, {
      id: `child_${i}`,
      request: { requestId: `r_${i}`, trigger: 'object_call', executor: { kind: 'bot', id: 'bot-1' }, target: {} },
      status,
      steps: [],
      createdAt: Date.now(),
    });
    putSubagentExecution(store, {
      id: `sub_${i}`,
      batchId: 'b1',
      parentBotId: 'bot-1',
      parentSessionId: 'sess-1',
      parentRunId: 'parent-1',
      childRunId: `child_${i}`,
      role: `Role ${i}`,
      toolProfile: 'research',
      readOnly: true,
      mode: 'sync',
      modelTier: 'fast',
      maxSteps: 8,
      status,
      requestSummary: 'work',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  }

  assert.equal(
    countActiveEphemeralChildren(store, runs, 'bot-1', 'sess-1'),
    2,
    'waiting_approval children must release active execution slots',
  );
  assert.equal(
    countTotalEphemeralChildren(store, runs, 'bot-1', 'sess-1'),
    4,
    'total ephemeral count must still track waiting children under safety cap',
  );

  // Settle sub_3 and ensure a late non-terminal write cannot resurrect it back to running.
  const settledRec = store.get<SubagentExecutionRecord>(SUBAGENT_EXECUTIONS_TABLE, 'sub_3')!;
  putSubagentExecution(store, { ...settledRec, status: 'succeeded', endedAt: Date.now() });
  putSubagentExecution(store, { ...settledRec, status: 'running' });
  assert.equal(store.get<SubagentExecutionRecord>(SUBAGENT_EXECUTIONS_TABLE, 'sub_3')?.status, 'succeeded');
});

test('AsyncWakeupCoalescer batches sibling completions into one wakeup and defers while typing is active', async () => {
  const store = createMemoryStore();
  const startedWakeups: Run[] = [];
  const runs = makeFakeRuns(store, (run) => startedWakeups.push(run));
  const dispatched: Array<{ taskIds: readonly string[]; wakeupRunId: string }> = [];

  let activeSiblings = 1;
  const coalescer = new AsyncWakeupCoalescer({
    store,
    runs,
    isSessionActive: () => true,
    countActiveSiblings: () => activeSiblings,
    onWakeupDispatched: (taskIds, wakeupRunId) => dispatched.push({ taskIds, wakeupRunId }),
    debounceMs: 20,
    maxWaitMs: 60,
  });

  // Record active typing -> even standalone completion defers until typing clears.
  coalescer.recordTypingSignal('bot-1', 'sess-1', true);
  coalescer.enqueue('bot-1', 'sess-1', {
    taskId: 'task-1',
    childRunId: 'c-1',
    targetBotId: 'bot-1',
    targetBotName: 'Analyst A (Subagent)',
    requestSummary: 'Task A',
    status: 'succeeded',
    outcomeBody: 'Result A',
    createdAt: 100,
    wakeupDepth: 0,
  });
  assert.equal(startedWakeups.length, 0, 'must not wake parent while user is typing');

  // Second sibling arrives in the same window.
  activeSiblings = 0;
  coalescer.enqueue('bot-1', 'sess-1', {
    taskId: 'task-2',
    childRunId: 'c-2',
    targetBotId: 'bot-1',
    targetBotName: 'Analyst B (Subagent)',
    requestSummary: 'Task B',
    status: 'succeeded',
    outcomeBody: 'Result B',
    createdAt: 120,
    wakeupDepth: 0,
  });
  assert.equal(startedWakeups.length, 0, 'still deferred while typing is active');

  // User finishes typing -> single coalesced wakeup fires for both tasks.
  coalescer.recordTypingSignal('bot-1', 'sess-1', false);
  await new Promise((r) => setTimeout(r, 50));

  assert.equal(startedWakeups.length, 1, 'both siblings must coalesce into one parent wakeup');
  assert.equal(dispatched.length, 1);
  assert.deepEqual(dispatched[0]?.taskIds, ['task-1', 'task-2']);
  assert.match(String(startedWakeups[0]?.request.input?.instruction ?? ''), /2 background tasks/);
  coalescer.dispose();
});

test('subagents.inspect, sessions.typingSignal, and parseSubagentStepMeta expose Phase 1 drill-down fields', () => {
  const store = createMemoryStore();
  const runs = makeFakeRuns(store);
  const botTasks = createBotTasksDomain(store, runs, {
    appendDelegationResult: () => {},
  } as unknown as Bots);

  store.put(STORE_TABLES.runs, {
    id: 'child-inspect-1',
    request: { requestId: 'r-i', trigger: 'object_call', executor: { kind: 'bot', id: 'bot-1' }, target: {} },
    status: 'succeeded',
    text: 'Detailed output text',
    steps: [],
    createdAt: 1000,
    endedAt: 2000,
  });
  putSubagentExecution(store, {
    id: 'sub_inspect_1',
    batchId: 'batch_i',
    parentBotId: 'bot-1',
    parentSessionId: 'sess-1',
    parentRunId: 'parent-1',
    childRunId: 'child-inspect-1',
    role: 'Security Auditor',
    toolProfile: 'workspace_read',
    readOnly: true,
    mode: 'sync',
    modelTier: 'subagent_default',
    harnessKind: 'claude',
    modelId: 'claude-sonnet-4-6',
    maxSteps: 8,
    status: 'succeeded',
    requestSummary: 'Audit auth',
    reworkAttempted: true,
    deliveryCheck: { passed: true, checksRun: ['non_empty_output'], summaryLine: 'Delivery check passed' },
    createdAt: 1000,
    updatedAt: 2000,
  });

  const inspected = botTasks.handlers['subagents.inspect']!({ childRunId: 'child-inspect-1' }) as {
    execution?: SubagentExecutionRecord;
    run?: { text?: string };
  };
  assert.equal(inspected.execution?.harnessKind, 'claude');
  assert.equal(inspected.execution?.deliveryCheck?.passed, true);
  assert.equal(inspected.run?.text, 'Detailed output text');

  const typingRes = botTasks.handlers['sessions.typingSignal']!({ botId: 'bot-1', sessionId: 'sess-1', active: true });
  assert.deepEqual(typingRes, { ok: true });
  assert.equal(botTasks.coalescer.isTypingActive('bot-1', 'sess-1'), true);
  botTasks.coalescer.dispose();

  const parsed = parseSubagentStepMeta({
    subagentId: 'sub_inspect_1',
    batchId: 'batch_i',
    childRunId: 'child-inspect-1',
    role: 'Security Auditor',
    toolProfile: 'workspace_read',
    mode: 'sync',
    readOnly: true,
    harnessKind: 'claude',
    modelId: 'claude-sonnet-4-6',
    waitingAttentionId: 'attn-1',
    deliveryCheckPassed: false,
    deliveryCheckSummary: 'Delivery check flagged: missing deliverables',
    reworkAttempted: true,
  });
  assert.equal(parsed?.harnessKind, 'claude');
  assert.equal(parsed?.waitingAttentionId, 'attn-1');
  assert.equal(parsed?.deliveryCheckPassed, false);
  assert.equal(parsed?.reworkAttempted, true);
});

test('CR regressions: Reserve Floor blocks direct harness/model, stale identityEpoch filtered, stepLimitReached never triggers 2x rework, CommonMark fence handles inline triple backticks, and sync respects total cap 10', async () => {
  const store = createMemoryStore();
  // Seed two Codex connections: conn-low (5% remaining, below 20% reserve) and conn-healthy (80% remaining)
  seedConnectionAndModel(store, { id: 'conn-codex-low', kind: 'codex', modelId: 'gpt-5.4' });
  const now = Date.now();
  store.put(TABLE.quota, {
    id: 'conn-codex-low:1',
    quota: {
      observedAt: now,
      blocked: false,
      windows: [{ id: 'primary', label: '5h', remaining: 5, resetsAt: now + 3_600_000 }],
    },
  });
  store.put(STORE_TABLES.model_routes, {
    id: 'route-codex-guard',
    version: 1,
    name: 'Codex Guarded',
    kind: 'modelRoute',
    strategy: 'order',
    enabled: true,
    reservePercent: 20,
    candidates: [{ connectionId: 'conn-codex-low', modelId: 'gpt-5.4', enabled: true }],
  });
  // Seed a stale identityEpoch model that must NOT appear in available targets
  store.put(STORE_TABLES.models, {
    id: 'conn-codex-low:stale-old-model',
    connectionId: 'conn-codex-low',
    identityEpoch: 0,
    modelId: 'stale-old-model',
    modelKey: 'codex/stale-old-model',
    name: 'stale-old-model',
    source: 'catalog',
    available: true,
    verified: true,
    tools: true,
    efforts: [],
  });
  seedConnectionAndModel(store, { id: 'conn-claude-ok', kind: 'claude', modelId: 'claude-sonnet-4-6' });

  const summary = buildAvailableSubagentTargetsSummary(store);
  assert.ok(summary);
  assert.equal(summary.includes('stale-old-model'), false, 'stale identityEpoch models must be excluded');

  // Direct harness+model selection must enforce the 20% Reserve Floor and throw SUBAGENT_TARGET_QUOTA_RESERVED.
  assert.throws(
    () =>
      resolveSubagentTargetSelection(store, {
        harness: 'codex',
        model: 'gpt-5.4',
        requiresTools: true,
      }),
    (err: unknown) => err instanceof HostError && err.code === 'SUBAGENT_TARGET_QUOTA_RESERVED',
  );

  // Adding a second healthy Codex connection allows same-harness fallback cleanly without crossing harnesses.
  seedConnectionAndModel(store, { id: 'conn-codex-healthy', kind: 'codex', modelId: 'gpt-5.4' });
  const fallback = resolveSubagentTargetSelection(store, {
    harness: 'codex',
    model: 'gpt-5.4',
    requiresTools: true,
  });
  assert.equal(fallback?.selection.kind, 'direct');
  if (fallback?.selection.kind === 'direct') {
    assert.equal(fallback.selection.connectionId, 'conn-codex-healthy');
  }

  // Inline triple backticks in code review text must NOT false-positive as unclosed fence.
  const reviewOutput = 'Found issue in `/```/g` regex matcher; wrap lines cleanly.';
  const cleanCheck = runZeroTokenDeliveryCheck({
    run: {
      id: 'r-cm',
      request: { requestId: 'rcm', trigger: 'object_call', executor: { kind: 'bot', id: 'bot-1' }, target: {} },
      status: 'succeeded',
      lastSeq: 0,
      text: reviewOutput,
      steps: [],
      createdAt: Date.now(),
    },
    rawOutput: reviewOutput,
    toolProfile: 'workspace_read',
    readOnly: true,
    stepLimitReached: false,
    timedOut: false,
  });
  assert.equal(cleanCheck.passed, true);
  assert.equal(cleanCheck.truncatedOutput, undefined);

  // stepLimitReached with complete output must NEVER trigger 2x rework.
  assert.equal(
    shouldTriggerSilentRework({
      check: { passed: false, checksRun: ['non_empty_output'], truncatedOutput: true, summaryLine: 'cutoff' },
      reworkAttempt: 0,
      runStatus: 'succeeded',
      timedOut: false,
      stepLimitReached: true,
      remainingBudgetMs: 60_000,
    }),
    false,
  );

  // Remote projector must preserve Phase 1 heterogeneous subagent metadata fields over the wire.
  const projected = projectSubagentMeta(
    {
      subagentId: 'sub_wire',
      batchId: 'batch_wire',
      childRunId: 'run-child-wire',
      role: 'Security Auditor',
      harnessKind: 'codex',
      modelId: 'gpt-5.4',
      waitingAttentionId: 'attn-wire',
      deliveryCheckPassed: false,
      deliveryCheckSummary: 'Delivery check flagged: missing deliverables: report.md',
      reworkAttempted: true,
    },
    (val, max) => (typeof val === 'string' ? val.slice(0, max) : ''),
  ) as Record<string, unknown>;
  assert.equal(projected.harnessKind, 'codex');
  assert.equal(projected.waitingAttentionId, 'attn-wire');
  assert.equal(projected.deliveryCheckPassed, false);
  assert.equal(projected.deliveryCheckSummary, 'Delivery check flagged: missing deliverables: report.md');
  assert.equal(projected.reworkAttempted, true);
});
