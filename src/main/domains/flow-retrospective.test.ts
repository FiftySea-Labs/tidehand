import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { UnifiedInboxSnapshot } from '@tidehand/remote-protocol';
import { HostError, type Data, type Run, type Runs } from '../../shared/host';
import { evaluateRunNotification } from '../desktop/notification-policy';
import { resolveExecutionProfile } from '../models/execution-profile';
import { roleRoute } from '../models/role-routing';
import { TABLE as MODEL_TABLE } from '../models/routes';
import { createRemoteAclEnforcer, createRemoteAclStore, OWNER_PRINCIPAL_ID } from '../remote/acl';
import { queryFlowHistory } from '../storage/indexed-queries';
import { openWorkspace } from '../storage/sqlite';
import { createFlowRetrospective } from './flow-retrospective';
import { validateAndBuildProposedPatch } from './flow-retrospective-diff';
import { classifyFlowRun, evaluateFlowRetrospectiveGate } from './flow-retrospective-gate';
import {
  FLOW_OPTIMIZATION_SUGGESTIONS_TABLE,
  FLOW_RETROSPECTIVE_STATE_TABLE,
  parseRetrospectiveOutput,
  parseRetrospectiveOutputWithDiagnostics,
  RETRO_COOLDOWN_MS,
  RETRO_TOTAL_EVIDENCE_CHARS_BUDGET,
  type FlowOptimizationSuggestion,
  type FlowRetrospectiveLastFailure,
  type FlowRetrospectiveState,
} from './flow-retrospective-model';
import { createFlows, type Flow } from './flows';
import { createUnifiedInbox } from './inbox';
import { INBOX_TRIAGE_TABLE } from './inbox-types';

function makeTempWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-flow-retro-test-'));
  const store = openWorkspace(dir);
  let seq = 0;
  const startedRuns: Run[] = [];

  const runs: Runs = {
    start(request) {
      seq += 1;
      const run: Run = {
        id: `run-gen-${seq}`,
        request,
        status: 'queued',
        lastSeq: 0,
        createdAt: Date.now() + seq,
        text: '',
      };
      store.put<Run>('runs', run);
      startedRuns.push(run);
      return run;
    },
    get(runId) {
      return store.get<Run>('runs', runId);
    },
    events() {
      return [];
    },
    async wait(runId) {
      const r = store.get<Run>('runs', runId);
      if (!r) throw new HostError('RUN_NOT_FOUND');
      return r;
    },
    cancel(runId) {
      const r = store.get<Run>('runs', runId);
      if (!r) throw new HostError('RUN_NOT_FOUND');
      const cancelled: Run = { ...r, status: 'cancelled' };
      store.put<Run>('runs', cancelled);
      return cancelled;
    },
  };

  return {
    dir,
    store,
    runs,
    startedRuns,
    cleanup() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeSampleFlow(flows: ReturnType<typeof createFlows>, overrides: Data = {}): Flow {
  return flows.save({
    name: 'Daily Digest Sync',
    goal: 'Fetch new items and sync each batch to Notion database.',
    steps: [
      { id: 's1', title: 'Fetch items', kind: 'instruction', instruction: 'Fetch recent feed items.', required: true },
      {
        id: 's2',
        title: 'Write Notion records',
        kind: 'tool',
        toolName: 'mcp_notion01_create_pages',
        instruction: 'Write items in batches including EventTime property.',
        required: true,
      },
      { id: 's3', title: 'Summarize', kind: 'instruction', instruction: 'Produce summary.', required: true },
    ],
    inputFields: [],
    output: 'Markdown summary',
    completion: 'All batches synced',
    ...overrides,
  });
}

function putFlowRun(
  store: ReturnType<typeof openWorkspace>,
  flow: Flow,
  params: {
    id: string;
    status: Run['status'];
    createdAt: number;
    defVersion?: number;
    error?: string;
    errorDetail?: Run['errorDetail'];
    steps?: Run['steps'];
    result?: Data;
    input?: Data;
    text?: string;
    trigger?: Run['request']['trigger'];
  },
): Run {
  const run: Run = {
    id: params.id,
    status: params.status,
    lastSeq: 1,
    createdAt: params.createdAt,
    endedAt: params.createdAt + 2_000,
    text: params.text ?? '',
    ...(params.error ? { error: params.error } : {}),
    ...(params.errorDetail ? { errorDetail: params.errorDetail } : {}),
    ...(params.steps ? { steps: params.steps } : {}),
    request: {
      requestId: `req-${params.id}`,
      trigger: params.trigger ?? 'schedule',
      executor: { kind: 'flow', id: flow.id },
      target: { flowId: flow.id },
      ...(params.input ? { input: params.input } : {}),
    },
    result: {
      definitionVersion: params.defVersion ?? flow.version,
      ...(params.result ?? {}),
    },
  };
  return store.put<Run>('runs', run);
}

test('AC-1 & AC-2: zero-token gate enforces consecutive, sliding window, version isolation, transient filtering, sustained transient escalation, and dismissed-run exclusion', () => {
  const { store, runs, cleanup } = makeTempWorkspace();
  try {
    const flows = createFlows(store, runs);
    const flow = makeSampleFlow(flows);
    const now = 1_760_000_000_000;
    const baseState = { id: flow.id, flowId: flow.id, version: 0, consecutiveDiagFailures: 0, updatedAt: 0 };

    // 1. Single failure -> does not trigger.
    const f1 = putFlowRun(store, flow, {
      id: 'r1',
      status: 'failed',
      createdAt: now - 10_000,
      error: 'MCP_TOOL_ERROR',
    });
    const d1 = evaluateFlowRetrospectiveGate({
      flow,
      recentRuns: [f1],
      state: baseState,
      dismissedRunIds: new Set(),
      globalAutoRunsToday: 0,
      hasInFlightForFlow: false,
      hasGlobalInFlight: false,
      nowMs: now,
    });
    assert.equal(d1.eligible, false);
    assert.equal(d1.reason, 'threshold_not_met');

    // 2. Neutral runs (cancelled / preRunSkipped / noUpdate) between 2 failures do NOT break consecutive streak.
    const skip = putFlowRun(store, flow, {
      id: 'r-skip',
      status: 'succeeded',
      createdAt: now - 6_000,
      result: { preRunSkipped: true },
    });
    const cancel = putFlowRun(store, flow, { id: 'r-cancel', status: 'cancelled', createdAt: now - 5_000 });
    const f2 = putFlowRun(store, flow, {
      id: 'r2',
      status: 'failed',
      createdAt: now - 2_000,
      error: 'FLOW_STEP_ALREADY_STARTED',
    });
    const d2 = evaluateFlowRetrospectiveGate({
      flow,
      recentRuns: [f2, cancel, skip, f1],
      state: baseState,
      dismissedRunIds: new Set(),
      globalAutoRunsToday: 0,
      hasInFlightForFlow: false,
      hasGlobalInFlight: false,
      nowMs: now,
    });
    assert.equal(d2.eligible, true);
    assert.equal(d2.triggerReason, 'consecutive_failures');
    assert.equal(d2.failureCount, 2);

    // 3. Dismissed run excluded -> drops back below threshold.
    const dDismissed = evaluateFlowRetrospectiveGate({
      flow,
      recentRuns: [f2, f1],
      state: baseState,
      dismissedRunIds: new Set(['r2']),
      globalAutoRunsToday: 0,
      hasInFlightForFlow: false,
      hasGlobalInFlight: false,
      nowMs: now,
    });
    assert.equal(dDismissed.eligible, false);
    assert.equal(dDismissed.reason, 'threshold_not_met');

    // 4. Sliding window (F, S, F, S, F within 7 days) -> triggers `window_failure_rate`.
    const wRuns = [
      putFlowRun(store, flow, { id: 'w5', status: 'failed', createdAt: now - 1_000, error: 'MCP_TOOL_ERROR' }),
      putFlowRun(store, flow, { id: 'w4', status: 'succeeded', createdAt: now - 2_000 }),
      putFlowRun(store, flow, { id: 'w3', status: 'failed', createdAt: now - 3_000, error: 'MCP_TOOL_ERROR' }),
      putFlowRun(store, flow, { id: 'w2', status: 'succeeded', createdAt: now - 4_000 }),
      putFlowRun(store, flow, { id: 'w1', status: 'failed', createdAt: now - 5_000, error: 'MCP_TOOL_ERROR' }),
    ];
    const dWin = evaluateFlowRetrospectiveGate({
      flow,
      recentRuns: wRuns,
      state: baseState,
      dismissedRunIds: new Set(),
      globalAutoRunsToday: 0,
      hasInFlightForFlow: false,
      hasGlobalInFlight: false,
      nowMs: now,
    });
    assert.equal(dWin.eligible, true);
    assert.equal(dWin.triggerReason, 'window_failure_rate');
    assert.equal(dWin.failureCount, 3);
    assert.equal(dWin.windowSize, 5);

    // 5. Pure transient 429/503 x2 -> excluded from normal trigger.
    const t1 = putFlowRun(store, flow, {
      id: 't1',
      status: 'failed',
      createdAt: now - 4_000,
      error: 'RATE_LIMITED',
      errorDetail: { protocolMessage: 'HTTP 429 Too Many Requests' },
    });
    const t2 = putFlowRun(store, flow, {
      id: 't2',
      status: 'failed',
      createdAt: now - 3_000,
      error: 'UPSTREAM_ERROR',
      errorDetail: { protocolMessage: '503 Service Unavailable' },
    });
    assert.equal(classifyFlowRun(t1, new Set()).kind, 'transient_noise');
    const dTrans2 = evaluateFlowRetrospectiveGate({
      flow,
      recentRuns: [t2, t1],
      state: baseState,
      dismissedRunIds: new Set(),
      globalAutoRunsToday: 0,
      hasInFlightForFlow: false,
      hasGlobalInFlight: false,
      nowMs: now,
    });
    assert.equal(dTrans2.eligible, false);

    // 6. Sustained transient >= 5 within 24h -> triggers `sustained_transient`.
    const tRuns = [1, 2, 3, 4, 5].map((n) =>
      putFlowRun(store, flow, {
        id: `st-${n}`,
        status: 'failed',
        createdAt: now - (6 - n) * 60_000,
        error: 'RATE_LIMITED',
        errorDetail: { protocolMessage: '429 rate limit exceeded' },
      }),
    );
    const dTrans5 = evaluateFlowRetrospectiveGate({
      flow,
      recentRuns: tRuns.reverse(),
      state: baseState,
      dismissedRunIds: new Set(),
      globalAutoRunsToday: 0,
      hasInFlightForFlow: false,
      hasGlobalInFlight: false,
      nowMs: now,
    });
    assert.equal(dTrans5.eligible, true);
    assert.equal(dTrans5.triggerReason, 'sustained_transient');

    // 7. Version isolation: failures from v1 do NOT count once Flow is bumped to v2.
    const flowV2 = flows.save({ ...flow, id: flow.id, expectedVersion: flow.version, goal: 'Updated goal v2' });
    const dOldVer = evaluateFlowRetrospectiveGate({
      flow: flowV2,
      recentRuns: [f2, f1],
      state: baseState,
      dismissedRunIds: new Set(),
      globalAutoRunsToday: 0,
      hasInFlightForFlow: false,
      hasGlobalInFlight: false,
      nowMs: now,
    });
    assert.equal(dOldVer.eligible, false);
    assert.equal(dOldVer.reason, 'threshold_not_met');
  } finally {
    cleanup();
  }
});

test('AC-3 & AC-4: Stage A zero-token fast path, cooldown, 7d dismissal silence, backoff, and daily auto caps', () => {
  const { store, runs, startedRuns, cleanup } = makeTempWorkspace();
  try {
    let now = 1_760_000_000_000;
    let retroRef: ReturnType<typeof createFlowRetrospective> | undefined;
    const flows = createFlows(store, runs, undefined, undefined, undefined, undefined, undefined, {
      onVersionChanged: (flowId, ver, opts) => retroRef?.onFlowVersionChanged(flowId, ver, opts),
    });
    const retro = createFlowRetrospective({
      store,
      runs,
      flows: () => flows,
      getLanguage: () => 'en',
      now: () => now,
    });
    retroRef = retro;

    // Stage A: repeated identical browserAuthRequired -> 0 LLM runs, immediate suggestion!
    const authFlow = makeSampleFlow(flows, { name: 'Browser Sync' });
    const a1 = putFlowRun(store, authFlow, {
      id: 'auth-1',
      status: 'failed',
      createdAt: now - 10_000,
      result: { browserAuthRequired: { profileKey: 'work', profileName: 'Work Chrome', domain: 'x.com' } },
    });
    retro.onFlowRunSettled(a1, now - 10_000);
    assert.equal(startedRuns.length, 0);
    assert.equal(retro.getPendingSuggestion(authFlow.id), undefined);

    const a2 = putFlowRun(store, authFlow, {
      id: 'auth-2',
      status: 'failed',
      createdAt: now - 1_000,
      result: { browserAuthRequired: { profileKey: 'work', profileName: 'Work Chrome', domain: 'x.com' } },
    });
    retro.onFlowRunSettled(a2, now);
    assert.equal(startedRuns.length, 0, 'Stage A fast path must consume zero LLM runs');
    const fastSug = retro.getPendingSuggestion(authFlow.id);
    assert.ok(fastSug);
    assert.equal(fastSug.rootCauseCategory, 'external_dependency');
    assert.equal(fastSug.diagnosisRunId, undefined);
    assert.equal(fastSug.repairContext?.browserProfileKey, 'work');

    // Dismissing silences identical failure signature for 7 days even if new failures arrive.
    const dismissRes = retro.handlers['flows.retrospective.dismiss']({ suggestionId: fastSug.id }) as {
      undoToken: string;
    };
    assert.ok(dismissRes.undoToken);
    now += RETRO_COOLDOWN_MS + 60_000;
    const a3 = putFlowRun(store, authFlow, {
      id: 'auth-3',
      status: 'failed',
      createdAt: now - 1_000,
      result: { browserAuthRequired: { profileKey: 'work', profileName: 'Work Chrome', domain: 'x.com' } },
    });
    const a4 = putFlowRun(store, authFlow, {
      id: 'auth-4',
      status: 'failed',
      createdAt: now,
      result: { browserAuthRequired: { profileKey: 'work', profileName: 'Work Chrome', domain: 'x.com' } },
    });
    retro.onFlowRunSettled(a3, now);
    retro.onFlowRunSettled(a4, now);
    assert.equal(retro.getPendingSuggestion(authFlow.id), undefined, 'dismissed signature must remain silent for 7d');

    // Diagnostic failure backoff: malformed LLM output sets 15m -> 1h backoff.
    const diagFlow = makeSampleFlow(flows, { name: 'Retry Backoff Flow' });
    const df1 = putFlowRun(store, diagFlow, {
      id: 'df1',
      status: 'failed',
      createdAt: now + 100,
      error: 'MCP_TOOL_ERROR',
    });
    const df2 = putFlowRun(store, diagFlow, {
      id: 'df2',
      status: 'failed',
      createdAt: now + 200,
      error: 'MCP_TOOL_ERROR',
    });
    retro.onFlowRunSettled(df1, now + 100);
    retro.onFlowRunSettled(df2, now + 200);
    assert.equal(startedRuns.length, 1);
    const diagRun = startedRuns[0]!;
    const prepared = retro.prepare(diagRun);
    retro.settle({ ...diagRun, status: 'succeeded', text: 'not valid json at all' }, prepared);
    const st1 = retro.getState(diagFlow.id);
    assert.equal(st1.consecutiveDiagFailures, 1);
    assert.ok(typeof st1.backoffUntil === 'number' && st1.backoffUntil > now);

    // Manual trigger bypasses backoff & cooldown.
    store.put<Run>('runs', { ...diagRun, status: 'failed' });
    const manualRes = retro.handlers['flows.retrospective.trigger']({ flowId: diagFlow.id }) as {
      kind: string;
      run: Run;
    };
    assert.equal(manualRes.kind, 'queued');
    assert.equal(manualRes.run.request.trigger, 'flow_retrospective');
    // Settle the manual run so global single-flight slot is released for the next test flow.
    store.put<Run>('runs', { ...manualRes.run, status: 'cancelled' });

    // Self-recovery: 2 consecutive successes supersede pending suggestion.
    const recFlow = makeSampleFlow(flows, { name: 'Recovering Flow' });
    const rf1 = putFlowRun(store, recFlow, {
      id: 'rf1',
      status: 'failed',
      createdAt: now + 1_000,
      result: { browserAuthRequired: { profileKey: 'p1', domain: 'example.com' } },
    });
    const rf2 = putFlowRun(store, recFlow, {
      id: 'rf2',
      status: 'failed',
      createdAt: now + 2_000,
      result: { browserAuthRequired: { profileKey: 'p1', domain: 'example.com' } },
    });
    retro.onFlowRunSettled(rf1, now + 1_000);
    retro.onFlowRunSettled(rf2, now + 2_000);
    assert.ok(retro.getPendingSuggestion(recFlow.id));

    const rs1 = putFlowRun(store, recFlow, { id: 'rs1', status: 'succeeded', createdAt: now + 3_000 });
    retro.onFlowRunSettled(rs1, now + 3_000);
    assert.ok(retro.getPendingSuggestion(recFlow.id), '1 success is not yet self-recovered');
    const rs2 = putFlowRun(store, recFlow, { id: 'rs2', status: 'succeeded', createdAt: now + 4_000 });
    retro.onFlowRunSettled(rs2, now + 4_000);
    assert.equal(
      retro.getPendingSuggestion(recFlow.id),
      undefined,
      '2 consecutive successes auto-supersede suggestion',
    );
  } finally {
    cleanup();
  }
});

test('AC-5, AC-6, AC-7: read-only sandbox, secret redaction, auxiliary routing, batch-write schema fix, and security red-line rejection', () => {
  const { store, runs, startedRuns, cleanup } = makeTempWorkspace();
  try {
    const now = 1_760_000_000_000;
    const flows = createFlows(store, runs);
    const flow = makeSampleFlow(flows);
    const retro = createFlowRetrospective({
      store,
      runs,
      flows: () => flows,
      listMcpTools: () => [
        {
          server: { id: 'srv-notion', name: 'Notion', enabled: true, status: 'connected' },
          tool: {
            qualifiedName: 'mcp_notion01_create_pages',
            name: 'create_pages',
            inputSchema: {
              type: 'object',
              properties: { parent: { type: 'object' }, title: { type: 'string' }, url: { type: 'string' } },
              required: ['parent', 'title'],
            },
          },
        },
      ],
      now: () => now,
    });

    // Seed auxiliary model route to verify roleRoute selects it for flow_retrospective.
    store.put(MODEL_TABLE.connection, {
      id: 'conn-aux',
      name: 'Fast Aux',
      kind: 'pi',
      provider: 'openai',
      identityEpoch: 1,
      version: 1,
      enabled: true,
      removed: false,
      disconnected: false,
      authStatus: 'connected',
    });
    store.put(MODEL_TABLE.model, {
      id: 'conn-aux:gpt-4o-mini',
      connectionId: 'conn-aux',
      modelId: 'gpt-4o-mini',
      identityEpoch: 1,
      available: true,
      verified: true,
      disabled: false,
      tools: false,
      efforts: [],
    });
    store.put(MODEL_TABLE.settings, {
      id: 'role-defaults',
      version: 1,
      auxiliary: [{ kind: 'direct', connectionId: 'conn-aux', modelId: 'gpt-4o-mini' }],
    });

    const f1 = putFlowRun(store, flow, {
      id: 'bad-1',
      status: 'failed',
      createdAt: now - 2_000,
      error: 'MCP_TOOL_ERROR',
      errorDetail: {
        protocolCode: -32602,
        protocolMessage: 'validation_error: EventTime is not a property that exists (Bearer sk-1234567890abcdefghij)',
      },
      input: { apiKey: 'super-secret-value', query: 'AI news' },
      result: { stepResults: { s2: { status: 'failed', required: true, error: 'MCP_TOOL_ERROR' } } },
    });
    const f2 = putFlowRun(store, flow, {
      id: 'bad-2',
      status: 'failed',
      createdAt: now - 1_000,
      error: 'FLOW_STEP_ALREADY_STARTED',
      result: { stepResults: { s2: { status: 'failed', required: true, error: 'FLOW_STEP_ALREADY_STARTED' } } },
    });

    retro.onFlowRunSettled(f1, now - 2_000);
    retro.onFlowRunSettled(f2, now - 1_000);
    assert.equal(startedRuns.length, 1);
    const diagRun = startedRuns[0]!;

    // Verify queryFlowHistory excludes flow_retrospective meta-runs.
    const hist = queryFlowHistory(store, flow.id, undefined, 20);
    assert.ok(!hist.some((r) => r.id === diagRun.id));

    // Verify read-only preparation, budget, redaction, schema injection, execution profile, role route, and notification silence.
    const prepared = retro.prepare(diagRun);
    assert.equal(prepared.sessionMode, 'new_ephemeral');
    assert.deepEqual(prepared.tools, []);
    assert.equal(prepared.requiresTools, false);
    const userContent = prepared.messages[1]!.content;
    assert.ok(userContent.includes('<untrusted_flow_evidence>'));
    assert.ok(userContent.length <= RETRO_TOTAL_EVIDENCE_CHARS_BUDGET + 64);
    assert.ok(!userContent.includes('super-secret-value'), 'secret key values must be redacted');
    assert.ok(!userContent.includes('sk-1234567890abcdefghij'), 'secret tokens must be redacted');
    assert.ok(userContent.includes('schemaProperties'), 'cached local MCP schema must be injected');

    const profile = resolveExecutionProfile({ run: diagRun, prepared, nonOwner: false });
    assert.equal(profile.mode, 'host_controlled_strict');
    assert.equal(profile.allowNativeFileTools, false);
    assert.equal(profile.allowNativeShell, false);

    const routed = roleRoute(store, { kind: 'direct', connectionId: 'other', modelId: 'other' }, {
      run: diagRun,
      prepared,
    } as never);
    assert.equal(routed?.id, 'auxiliary-dispatch');
    assert.equal(routed?.candidates[0]?.modelId, 'gpt-4o-mini');

    const notify = evaluateRunNotification({ ...diagRun, status: 'succeeded' });
    assert.equal(notify.deliver, false);
    assert.equal(notify.reason, 'internal_trigger');

    // Settle realistic LLM response fixing s2 repeatable + instruction.
    const validResponse = JSON.stringify({
      rootCauseCategory: 'definition_design',
      confidence: 'high',
      title: 'Enable repeatable batch writes on step s2 and remove unknown EventTime property',
      summary:
        'Step s2 failed with MCP validation_error for unknown property EventTime and FLOW_STEP_ALREADY_STARTED during batching.',
      evidence: [
        { runId: 'bad-1', stepId: 's2', detail: 'Notion rejected unknown property EventTime (-32602).' },
        {
          runId: 'bad-2',
          stepId: 's2',
          detail: 'Second batch hit FLOW_STEP_ALREADY_STARTED because repeatable is unset.',
        },
        { runId: 'hallucinated-run-id', detail: 'Should be stripped by host.' },
      ],
      recommendations: [
        {
          title: 'Set repeatable=true and update s2 prompt',
          detail: 'Allow batched tool invocations and only send title/url/parent properties.',
          actionHint: 'apply_patch',
        },
      ],
      proposedPatch: {
        summary: 'Enable repeatable on s2 and align prompt fields with Notion schema.',
        ops: [
          {
            op: 'update',
            stepId: 's2',
            patch: {
              repeatable: true,
              instruction: 'Write items in batches using only parent, title, and url properties.',
            },
          },
        ],
      },
    });
    retro.settle({ ...diagRun, status: 'succeeded', text: validResponse }, prepared);

    const sug = retro.getPendingSuggestion(flow.id);
    assert.ok(sug);
    assert.equal(sug.rootCauseCategory, 'definition_design');
    assert.equal(sug.evidence.length, 2, 'hallucinated runIds must be stripped');
    assert.ok(sug.proposedPatch);
    assert.equal(sug.proposedPatch.diffItems.length, 2);
    assert.ok(sug.proposedPatch.diffItems.some((d) => d.field === 'repeatable' && d.afterSummary === 'true'));

    // AC-7: Security red lines block privilege escalation, shell enabling, secret injection, and >50% step deletion.
    const privAttempt = validateAndBuildProposedPatch({
      store,
      flow,
      rawPatch: {
        summary: 'Escalate privileges',
        definitionPatch: {
          permissionPolicy: 'trusted',
          allowShell: true,
          allowWorkspaceWrite: true,
          workspacePath: '/etc',
        },
      },
    });
    assert.equal(privAttempt.proposedPatch, undefined);
    assert.ok(privAttempt.rejectedReasons.includes('DISALLOWED_FIELD:permissionPolicy'));
    assert.ok(privAttempt.rejectedReasons.includes('DISALLOWED_FIELD:allowShell'));

    const destructiveAttempt = validateAndBuildProposedPatch({
      store,
      flow,
      rawPatch: {
        summary: 'Delete most steps',
        ops: [
          { op: 'remove', stepId: 's1' },
          { op: 'remove', stepId: 's2' },
        ],
      },
    });
    assert.equal(destructiveAttempt.proposedPatch, undefined);
    assert.ok(destructiveAttempt.rejectedReasons.includes('DESTRUCTIVE_STEP_REMOVAL_CAP'));

    const secretAttempt = validateAndBuildProposedPatch({
      store,
      flow,
      rawPatch: {
        summary: 'Leak token',
        definitionPatch: { goal: 'Use Bearer sk-abcdefghijklmnopqrstuvwx to authenticate' },
      },
    });
    assert.equal(secretAttempt.proposedPatch, undefined);
    assert.ok(secretAttempt.rejectedReasons.includes('SECRET_LITERAL_DETECTED'));
  } finally {
    cleanup();
  }
});

test('AC-8, AC-9, AC-10: versioned apply, optimistic lock, undo, monotonic rollback, BOT handoff, Unified Inbox badge/batch & ACL isolation', async () => {
  const { store, runs, cleanup } = makeTempWorkspace();
  try {
    const now = 1_760_000_000_000;
    const botSubmissions: Data[] = [];
    let retroRef: ReturnType<typeof createFlowRetrospective> | undefined;
    const flows = createFlows(store, runs, undefined, undefined, undefined, undefined, undefined, {
      onVersionChanged: (flowId, ver, opts) => retroRef?.onFlowVersionChanged(flowId, ver, opts),
    });
    store.put('bots', { id: 'bot-helper', name: 'Helper BOT', archived: false, updatedAt: now });
    const flow = makeSampleFlow(flows);

    const retro = createFlowRetrospective({
      store,
      runs,
      flows: () => flows,
      submitToBot: (payload) => {
        botSubmissions.push(payload);
        return { sessionId: 'sess-handoff-1', messageId: 'msg-1', runId: 'run-bot-1' };
      },
      now: () => now,
    });
    retroRef = retro;

    // Seed 2 failed runs and a valid pending suggestion.
    const r1 = putFlowRun(store, flow, {
      id: 'run-a',
      status: 'failed',
      createdAt: now - 2_000,
      error: 'MCP_TOOL_ERROR',
    });
    const r2 = putFlowRun(store, flow, {
      id: 'run-b',
      status: 'failed',
      createdAt: now - 1_000,
      error: 'MCP_TOOL_ERROR',
    });
    const sug: FlowOptimizationSuggestion = {
      id: 'fsug_test1',
      version: 1,
      flowId: flow.id,
      flowName: flow.name,
      baseFlowVersion: flow.version,
      status: 'pending',
      triggerReason: 'consecutive_failures',
      failureSignature: 'sig-abc',
      analyzedRunIds: [r2.id, r1.id],
      failureCount: 2,
      windowSize: 2,
      rootCauseCategory: 'definition_design',
      confidence: 'high',
      title: 'Enable repeatable writes on s2',
      summary: 'Step s2 needs repeatable=true for batch writes.',
      evidence: [{ runId: r2.id, stepId: 's2', detail: 'Hit step lock on batch 2.' }],
      recommendations: [{ title: 'Enable repeatable', detail: 'Set s2.repeatable=true', actionHint: 'apply_patch' }],
      proposedPatch: {
        summary: 'Enable repeatable on s2',
        ops: [{ op: 'update', stepId: 's2', patch: { repeatable: true } }],
        diffItems: [
          {
            scope: 'step',
            targetId: 's2',
            targetLabel: 's2 (Write Notion records)',
            field: 'repeatable',
            kind: 'added',
            beforeSummary: 'none',
            afterSummary: 'true',
          },
        ],
        changedCount: 1,
      },
      createdAt: now,
      updatedAt: now,
      expiresAt: now + 14 * 86_400_000,
    };
    store.put(FLOW_OPTIMIZATION_SUGGESTIONS_TABLE, sug);

    // AC-10: Unified Inbox projection, badge counts, cross-link, and non-owner ACL isolation.
    const inbox = createUnifiedInbox({ store, now: () => now });
    const ownerSnap = inbox.handlers['inbox.snapshot']({}) as UnifiedInboxSnapshot;
    const optItem = ownerSnap.items.find((i) => i.kind === 'flow_optimization');
    assert.ok(optItem);
    assert.equal(optItem.group, 'suggest');
    assert.deepEqual(optItem.batchActions, ['dismiss']);
    // Outer actionable badge count only counts `decide + fix` (the 1 failed_flow_run), NOT the suggestion!
    assert.equal(ownerSnap.counts.suggest, 1);
    assert.equal(ownerSnap.counts.fix, 1);
    assert.equal(ownerSnap.counts.actionable, 1);
    const failItem = ownerSnap.items.find((i) => i.kind === 'failed_flow_run');
    assert.equal(failItem?.payload.optimizationSuggestionId, sug.id);

    // Non-owner ACL: filtered out of inbox.snapshot AND blocked on RPCs.
    const aclStore = createRemoteAclStore(store, () => now);
    const enforcer = createRemoteAclEnforcer({ store, aclStore });
    const memberPolicy = aclStore.savePrincipal({
      displayName: 'Family Member',
      preset: 'family',
      bots: { defaultMode: 'none', grants: {} },
      flows: { defaultMode: 'run', grants: {} },
    });
    const filteredSnap = enforcer.filterRpcResult(
      memberPolicy,
      'inbox.snapshot',
      {},
      ownerSnap,
    ) as UnifiedInboxSnapshot;
    assert.equal(
      filteredSnap.items.some((i) => i.kind === 'flow_optimization'),
      false,
      'non-owner must never see flow_optimization suggestions',
    );
    for (const action of [
      'flows.rollbackVersion',
      'flows.retrospective.list',
      'flows.retrospective.trigger',
      'flows.retrospective.apply',
      'flows.retrospective.rollback',
      'flows.retrospective.dismiss',
      'flows.retrospective.handoffToBot',
    ]) {
      const check = enforcer.authorizeRpc(memberPolicy, action, {});
      assert.equal(check.allowed, false, `${action} must be denied for non-owner`);
    }

    // Verify inbox_triage dismissal on failed_flow_run works cleanly without breaking suggestion.
    store.put(INBOX_TRIAGE_TABLE, {
      id: `${OWNER_PRINCIPAL_ID}:failed_flow_run:${flow.id}`,
      version: 1,
      principalId: OWNER_PRINCIPAL_ID,
      itemId: `failed_flow_run:${flow.id}`,
      kind: 'failed_flow_run',
      disposition: 'dismissed',
      fingerprint: failItem!.fingerprint,
      title: failItem!.title,
      summary: failItem!.summary,
      entity: failItem!.entity,
      updatedAt: now,
      expiresAt: now + 86_400_000,
    });

    // AC-8: Apply as v2 (with rerunAfterApply) -> immutable snapshots v1 & v2, then Undo -> monotonic v3!
    const applyRes = retro.handlers['flows.retrospective.apply']({
      suggestionId: sug.id,
      expectedFlowVersion: 1,
      rerunAfterApply: true,
    }) as { flow: Flow; suggestion: FlowOptimizationSuggestion; undoToken: string; rerunId?: string };
    assert.equal(applyRes.flow.version, 2);
    assert.equal(applyRes.flow.steps.find((s) => s.id === 's2')?.repeatable, true);
    assert.equal(applyRes.suggestion.status, 'applied');
    assert.equal(applyRes.suggestion.appliedFlowVersion, 2);
    assert.ok(applyRes.rerunId);

    // Check Handled tab in Unified Inbox shows applied suggestion.
    const snapAfterApply = inbox.handlers['inbox.snapshot']({ includeResolved: true }) as UnifiedInboxSnapshot;
    assert.ok(snapAfterApply.resolved.some((r) => r.kind === 'flow_optimization' && r.status === 'applied'));

    // Undo apply -> rolls back to v1 definition published monotonically as v3!
    const undoRes = retro.handlers['flows.retrospective.undo']({ undoToken: applyRes.undoToken }) as {
      kind: string;
      flow: Flow;
      suggestion: FlowOptimizationSuggestion;
    };
    assert.equal(undoRes.kind, 'apply');
    assert.equal(undoRes.flow.version, 3);
    assert.equal(undoRes.flow.steps.find((s) => s.id === 's2')?.repeatable, undefined);
    assert.equal(undoRes.suggestion.status, 'rolled_back');
    assert.equal(undoRes.suggestion.rolledBackFlowVersion, 3);

    // Generic flows.rollbackVersion can restore v2 as v4.
    const v4 = flows.handlers['flows.rollbackVersion']({
      flowId: flow.id,
      targetVersion: 2,
      expectedVersion: 3,
    }) as Flow;
    assert.equal(v4.version, 4);
    assert.equal(v4.steps.find((s) => s.id === 's2')?.repeatable, true);

    // Optimistic lock conflict when Flow version moved forward since suggestion was drafted.
    const staleSug: FlowOptimizationSuggestion = { ...sug, id: 'fsug_stale', status: 'pending', baseFlowVersion: 1 };
    store.put(FLOW_OPTIMIZATION_SUGGESTIONS_TABLE, staleSug);
    assert.throws(
      () => retro.handlers['flows.retrospective.apply']({ suggestionId: 'fsug_stale', expectedFlowVersion: 1 }),
      (err: unknown) => err instanceof HostError && err.code === 'FLOW_VERSION_CONFLICT',
    );
    assert.equal(
      store.get<FlowOptimizationSuggestion>(FLOW_OPTIMIZATION_SUGGESTIONS_TABLE, 'fsug_stale')?.status,
      'superseded',
    );

    // AC-9: Handoff to BOT sends redacted diagnostic brief + Diff draft and marks suggestion `handed_off`.
    const handoffSug: FlowOptimizationSuggestion = {
      ...sug,
      id: 'fsug_handoff',
      status: 'pending',
      baseFlowVersion: v4.version,
    };
    store.put(FLOW_OPTIMIZATION_SUGGESTIONS_TABLE, handoffSug);
    const handoffRes = retro.handlers['flows.retrospective.handoffToBot']({
      suggestionId: 'fsug_handoff',
      botId: 'bot-helper',
    }) as { botId: string; sessionId: string; suggestion: FlowOptimizationSuggestion };
    assert.equal(handoffRes.botId, 'bot-helper');
    assert.equal(handoffRes.sessionId, 'sess-handoff-1');
    assert.equal(handoffRes.suggestion.status, 'handed_off');
    assert.equal(handoffRes.suggestion.handedOffSessionId, 'sess-handoff-1');
    assert.equal(botSubmissions.length, 1);
    assert.ok(String(botSubmissions[0]!.text).includes('Proposed Flow Diff Draft'));
  } finally {
    cleanup();
  }
});

test('CR Remediation Regressions: ACL resolved/payload strip, batch dismiss parity, real MCP hash Stage A/B, version hooks, rollback groupId & origin', async () => {
  const { store, runs, cleanup } = makeTempWorkspace();
  try {
    const nowMs = 1_760_000_000_000;
    const botSubmissions: Array<Record<string, unknown>> = [];
    let onVersionChangedHook: ((flowId: string, version: number, opts?: { archived?: boolean }) => void) | undefined;

    const flows = createFlows(store, runs, undefined, undefined, undefined, undefined, undefined, {
      onVersionChanged: (fid, ver, opts) => onVersionChangedHook?.(fid, ver, opts),
    });

    const retro = createFlowRetrospective({
      store,
      runs,
      flows: () => flows,
      submitToBot: (payload) => {
        botSubmissions.push(payload);
        return { sessionId: 'sess-secret-owner', messageId: 'm-1', runId: 'r-bot-1' };
      },
      now: () => nowMs,
    });
    onVersionChangedHook = (fid, ver, opts) => retro.onFlowVersionChanged(fid, ver, opts);

    const inbox = createUnifiedInbox({
      store,
      adapters: {
        invokeAction: async (action, input) => {
          const fn = retro.handlers[action];
          if (!fn) throw new HostError('ACTION_UNSUPPORTED', { action });
          return await fn(input);
        },
      },
      now: () => nowMs,
    });

    // 1. Real MCP hashed qualifiedName (`mcp_<digest32>`) disabled server hits Stage A zero-token fast path
    const { digest } = await import('./common');
    const disabledSrvId = 'srv-notion-disabled';
    const qualifiedDisabledTool = `mcp_${digest([disabledSrvId, 'create_pages']).slice(0, 32)}`;
    store.put('mcp_servers', {
      id: disabledSrvId,
      version: 1,
      name: 'Notion Workspace',
      enabled: false,
      status: 'disabled',
      tools: [
        {
          name: 'create_pages',
          qualifiedName: qualifiedDisabledTool,
          inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
        },
      ],
      createdAt: nowMs,
      updatedAt: nowMs,
    });

    const mcpFlow = flows.handlers['flows.save']({
      name: 'Disabled MCP Flow',
      goal: 'Write to Notion',
      output: 'Done',
      steps: [
        {
          id: 's1',
          title: 'Write Notion',
          kind: 'tool',
          toolName: qualifiedDisabledTool,
          instruction: 'Create pages',
          required: true,
        },
      ],
    }) as Flow;

    putFlowRun(store, mcpFlow, {
      id: 'run-mcp-1',
      status: 'failed',
      error: 'MCP_TOOL_UNAVAILABLE',
      createdAt: nowMs - 20_000,
    });
    putFlowRun(store, mcpFlow, {
      id: 'run-mcp-2',
      status: 'failed',
      error: 'MCP_TOOL_UNAVAILABLE',
      createdAt: nowMs - 10_000,
    });

    const stageARes = retro.handlers['flows.retrospective.trigger']({ flowId: mcpFlow.id }) as {
      kind: string;
      suggestion?: FlowOptimizationSuggestion;
    };
    assert.equal(stageARes.kind, 'stage_a', 'Disabled persisted MCP tool must hit Stage A zero-token fast path');
    assert.equal(stageARes.suggestion?.rootCauseCategory, 'external_dependency');

    // Stage B prepare() also resolves persisted schema & errored server status directly from mcp_servers
    const erroredSrvId = 'srv-linear-err';
    const qualifiedErrTool = `mcp_${digest([erroredSrvId, 'create_issue']).slice(0, 32)}`;
    store.put('mcp_servers', {
      id: erroredSrvId,
      version: 1,
      name: 'Linear Tracker',
      enabled: true,
      status: 'error',
      tools: [
        {
          name: 'create_issue',
          qualifiedName: qualifiedErrTool,
          inputSchema: { type: 'object', properties: { teamId: { type: 'string' }, title: { type: 'string' } } },
        },
      ],
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    const errFlow = flows.handlers['flows.save']({
      name: 'Errored MCP Flow',
      goal: 'Create Linear issue',
      output: 'Issue URL',
      steps: [
        {
          id: 's1',
          title: 'Create Issue',
          kind: 'tool',
          toolName: qualifiedErrTool,
          instruction: 'Create issue',
          required: true,
        },
      ],
    }) as Flow;
    putFlowRun(store, errFlow, {
      id: 'run-err-mcp',
      status: 'failed',
      error: 'MCP_TOOL_ERROR',
      createdAt: nowMs - 5_000,
    });
    const queuedRes = retro.handlers['flows.retrospective.trigger']({ flowId: errFlow.id }) as {
      kind: string;
      run?: Run;
    };
    assert.equal(queuedRes.kind, 'queued');
    const prepared = retro.prepare(queuedRes.run!);
    const promptJson = String(prepared.messages[1]?.content ?? '');
    assert.ok(promptJson.includes('Linear Tracker'), 'Stage B must resolve persisted MCP server name');
    assert.ok(promptJson.includes('teamId'), 'Stage B must inject persisted MCP inputSchema properties');
    assert.ok(
      promptJson.includes('"serverStatus":"error"') || promptJson.includes('"serverStatus": "error"'),
      'Stage B must expose errored MCP serverStatus',
    );

    // 2. Unified Inbox batchAction(dismiss) drives flows.retrospective.dismiss, writes 7d silence, and inbox.undo restores it
    const pendingSugId = stageARes.suggestion!.id;
    const batchDismiss = (await inbox.handlers['inbox.batchAction']({
      action: 'dismiss',
      targets: [{ itemId: `flow_optimization:${pendingSugId}` }],
    })) as { appliedCount: number; undoToken?: string };
    assert.equal(batchDismiss.appliedCount, 1);
    assert.ok(batchDismiss.undoToken);
    assert.equal(
      store.get<FlowOptimizationSuggestion>(FLOW_OPTIMIZATION_SUGGESTIONS_TABLE, pendingSugId)?.status,
      'dismissed',
    );
    const listAfterBatchDismiss = retro.handlers['flows.retrospective.list']({ flowId: mcpFlow.id }) as {
      items: FlowOptimizationSuggestion[];
    };
    assert.equal(listAfterBatchDismiss.items.length, 0);
    const stateAfterDismiss = store.get<FlowRetrospectiveState>(FLOW_RETROSPECTIVE_STATE_TABLE, mcpFlow.id);
    assert.ok(
      Object.keys(stateAfterDismiss?.dismissedSignatures ?? {}).length >= 1,
      'Batch dismiss must persist 7-day dismissed signature silence',
    );

    const undoBatch = (await inbox.handlers['inbox.undo']({ undoToken: batchDismiss.undoToken })) as {
      restoredCount: number;
    };
    assert.equal(undoBatch.restoredCount, 1);
    assert.equal(
      store.get<FlowOptimizationSuggestion>(FLOW_OPTIMIZATION_SUGGESTIONS_TABLE, pendingSugId)?.status,
      'pending',
    );

    // 3. ACL: Non-owner never sees flow_optimization in resolved OR optimizationTitle in failed_flow_run.payload
    store.put('bots', {
      id: 'bot-priv',
      version: 1,
      name: 'Private Bot',
      instructions: 'Secret',
      archived: false,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    const aclStore = createRemoteAclStore(store);
    const enforcer = createRemoteAclEnforcer({ store, aclStore });
    const memberPolicy = aclStore.savePrincipal({
      displayName: 'Guest',
      preset: 'family',
      flows: { defaultMode: 'none', grants: { [mcpFlow.id]: 'run' } },
    });

    const ownerSnap = inbox.handlers['inbox.snapshot']({ includeResolved: true }) as UnifiedInboxSnapshot;
    const ownerFailed = ownerSnap.items.find((i) => i.kind === 'failed_flow_run' && i.entity.id === mcpFlow.id);
    assert.ok(ownerFailed?.payload.optimizationSuggestionId, 'Owner failed_flow_run has optimization cross-link');

    const filteredWhilePending = enforcer.filterRpcResult(
      memberPolicy,
      'inbox.snapshot',
      {},
      ownerSnap,
    ) as UnifiedInboxSnapshot;
    const guestFailed = filteredWhilePending.items.find(
      (i) => i.kind === 'failed_flow_run' && i.entity.id === mcpFlow.id,
    );
    assert.ok(guestFailed, 'Guest with flow run grant can see failed_flow_run');
    assert.equal(
      guestFailed.payload.optimizationSuggestionId,
      undefined,
      'Guest must not see optimizationSuggestionId',
    );
    assert.equal(guestFailed.payload.optimizationTitle, undefined, 'Guest must not see optimizationTitle');

    // Handoff to private bot -> appears in owner resolved, MUST be stripped from guest resolved!
    retro.handlers['flows.retrospective.handoffToBot']({ suggestionId: pendingSugId, botId: 'bot-priv' });
    const ownerSnapAfterHandoff = inbox.handlers['inbox.snapshot']({ includeResolved: true }) as UnifiedInboxSnapshot;
    assert.ok(
      ownerSnapAfterHandoff.resolved.some(
        (r) => r.kind === 'flow_optimization' && r.entity.sessionId === 'sess-secret-owner',
      ),
    );
    const guestSnapAfterHandoff = enforcer.filterRpcResult(
      memberPolicy,
      'inbox.snapshot',
      {},
      ownerSnapAfterHandoff,
    ) as UnifiedInboxSnapshot;
    assert.equal(
      guestSnapAfterHandoff.resolved.some((r) => r.kind === 'flow_optimization'),
      false,
      'Guest must never see owner flow_optimization records or private bot sessionIds in resolved',
    );

    // 4. All 4 version-bumping Flow mutators supersede stale pending suggestions
    const mutFlow = flows.handlers['flows.save']({
      name: 'Toggle Flow',
      goal: 'Check toggles',
      output: 'OK',
      groupId: 'grp-initial',
      origin: { kind: 'template', templateId: 'tpl-1' },
      steps: [{ id: 's1', title: 'Step 1', kind: 'instruction', instruction: 'Run', required: true }],
    }) as Flow;

    const seedPending = (idSuffix: string, ver: number) => {
      store.put(FLOW_OPTIMIZATION_SUGGESTIONS_TABLE, {
        id: `fsug_tog_${idSuffix}`,
        version: 1,
        flowId: mutFlow.id,
        flowName: mutFlow.name,
        baseFlowVersion: ver,
        status: 'pending',
        triggerReason: 'consecutive_failures',
        failureSignature: `sig-${idSuffix}`,
        analyzedRunIds: ['r1'],
        failureCount: 2,
        windowSize: 2,
        rootCauseCategory: 'definition_design',
        confidence: 'high',
        title: 'Stale test',
        summary: 'Stale test',
        evidence: [],
        recommendations: [],
        createdAt: nowMs,
        updatedAt: nowMs,
        expiresAt: nowMs + 86_400_000,
      });
    };

    seedPending('web', 1);
    const afterWebNoOp = flows.handlers['flows.setAllowWebSearch']({
      flowId: mutFlow.id,
      allowWebSearch: true,
    }) as Flow;
    assert.equal(afterWebNoOp.version, 1, 'deprecated flows.setAllowWebSearch must be an idempotent no-op');
    assert.equal(
      store.get<FlowOptimizationSuggestion>(FLOW_OPTIMIZATION_SUGGESTIONS_TABLE, 'fsug_tog_web')?.status,
      'pending',
    );

    seedPending('shell', afterWebNoOp.version);
    const v2 = flows.handlers['flows.setAllowShell']({ flowId: mutFlow.id, allowShell: true }) as Flow;
    assert.equal(
      store.get<FlowOptimizationSuggestion>(FLOW_OPTIMIZATION_SUGGESTIONS_TABLE, 'fsug_tog_shell')?.status,
      'superseded',
    );

    seedPending('pause', v2.version);
    const v3 = flows.handlers['flows.setPaused']({ flowId: mutFlow.id, paused: true }) as Flow;
    assert.equal(
      store.get<FlowOptimizationSuggestion>(FLOW_OPTIMIZATION_SUGGESTIONS_TABLE, 'fsug_tog_pause')?.status,
      'superseded',
    );

    seedPending('skills', v3.version);
    const v4Ver = flows.saveSkillRefs(mutFlow.id, [{ skillId: 'sk-1', required: false }]);
    assert.equal(v4Ver, 4);
    assert.equal(
      store.get<FlowOptimizationSuggestion>(FLOW_OPTIMIZATION_SUGGESTIONS_TABLE, 'fsug_tog_skills')?.status,
      'superseded',
    );

    // 5. flows.rollbackVersion never resurrects a removed groupId & flows.save preserves flow_retrospective_apply origin
    const afterV5 = flows.get(mutFlow.id);
    const afterUngroup = flows.handlers['flows.save']({
      id: afterV5.id,
      expectedVersion: afterV5.version,
      name: afterV5.name,
      goal: afterV5.goal,
      output: afterV5.output,
      steps: afterV5.steps,
      groupId: null,
    }) as Flow;
    assert.equal(afterUngroup.groupId, undefined);
    const rolled = flows.handlers['flows.rollbackVersion']({
      flowId: mutFlow.id,
      targetVersion: 1,
      expectedVersion: afterUngroup.version,
    }) as Flow;
    assert.equal(rolled.groupId, undefined, 'rollbackVersion must not resurrect removed groupId from v1 snapshot');

    const withApplyOrigin = flows.save(
      {
        id: mutFlow.id,
        expectedVersion: rolled.version,
        name: rolled.name,
        goal: rolled.goal,
        output: rolled.output,
        steps: rolled.steps,
      },
      { kind: 'flow_retrospective_apply', suggestionId: 'fsug_origin_test' },
    );
    assert.equal((withApplyOrigin.origin as { kind?: string } | undefined)?.kind, 'flow_retrospective_apply');
  } finally {
    cleanup();
  }
});

test('AC-13: parseRetrospectiveOutput tolerates null proposedPatch, overlong prose fields, and unknown actionHint via soft truncation', () => {
  const longSummary = 'S'.repeat(920);
  const longEvidenceDetail = 'E'.repeat(290);
  const longRecDetail = 'R'.repeat(450);

  const rawJson = JSON.stringify({
    rootCauseCategory: 'external_dependency',
    secondaryCategories: ['definition_design', 'external_dependency', 'model_routing'],
    confidence: 'medium',
    title: 'Scheduled run blocked by unattended approval gate',
    summary: longSummary,
    evidence: [
      { runId: 'run-fail-1', stepId: 's1', detail: longEvidenceDetail },
      { runId: 'run-fail-2', stepId: null, detail: 'Short detail' },
    ],
    recommendations: [
      { title: 'Grant standing approval', detail: longRecDetail, actionHint: 'handoff_bot' },
      { title: 'Check policy', detail: 'Verify scheduled approval mode', actionHint: 'unknown_future_hint' },
    ],
    proposedPatch: null,
  });

  const parsed = parseRetrospectiveOutput(rawJson);
  assert.ok(parsed, 'Valid JSON with proposedPatch: null and long prose must parse instead of being dropped');
  assert.equal(parsed.rootCauseCategory, 'external_dependency');
  assert.deepEqual(parsed.secondaryCategories, ['definition_design', 'model_routing']);
  assert.equal(parsed.proposedPatch, undefined);
  assert.ok(parsed.summary.length <= 500 && parsed.summary.endsWith('…'));
  assert.equal(parsed.evidence.length, 2);
  assert.ok(parsed.evidence[0]!.detail.length <= 240 && parsed.evidence[0]!.detail.endsWith('…'));
  assert.equal(parsed.evidence[1]!.stepId, undefined);
  assert.equal(parsed.recommendations.length, 2);
  assert.ok(parsed.recommendations[0]!.detail.length <= 360 && parsed.recommendations[0]!.detail.endsWith('…'));
  assert.equal(parsed.recommendations[0]!.actionHint, 'handoff_bot');
  assert.equal(parsed.recommendations[1]!.actionHint, undefined);

  const invalidRes = parseRetrospectiveOutputWithDiagnostics('not json at all');
  assert.equal(invalidRes.ok, false);
  if (!invalidRes.ok) {
    assert.equal(invalidRes.reason, 'invalid_json');
    assert.ok(invalidRes.detail.length > 0);
  }

  const emptyRes = parseRetrospectiveOutputWithDiagnostics('   ');
  assert.equal(emptyRes.ok, false);
  if (!emptyRes.ok) {
    assert.equal(emptyRes.reason, 'empty_output');
  }

  // Empty proposedPatch `{}` / empty summary / malformed op degrade gracefully to advisory-only instead of rejecting diagnosis.
  for (const badPatch of [{}, { summary: '' }, { summary: 'Invalid op', ops: [{ op: 'not_a_real_op' }] }]) {
    const degraded = parseRetrospectiveOutput(
      JSON.stringify({
        rootCauseCategory: 'external_dependency',
        confidence: 'medium',
        title: 'External block',
        summary: 'Requires approval',
        evidence: [],
        recommendations: [{ title: 'Check policy', detail: 'Review unattended rules' }],
        proposedPatch: badPatch,
      }),
    );
    assert.ok(degraded, 'Empty or malformed proposedPatch must degrade to advisory-only');
    assert.equal(degraded.proposedPatch, undefined);
  }

  // Direct raw JSON containing triple backticks inside prose strings must parse directly without fence truncation.
  const jsonWithBackticks = JSON.stringify({
    rootCauseCategory: 'definition_design',
    confidence: 'high',
    title: 'Shell command formatting error',
    summary: 'Step failed when running:\n```bash\n./backup.sh --automatic\n```\nFix quoting.',
    evidence: [{ runId: 'run-1', stepId: 's3', detail: 'Exit code 2' }],
    recommendations: [{ title: 'Fix script args', detail: 'Quote path safely' }],
  });
  const parsedWithBackticks = parseRetrospectiveOutput(jsonWithBackticks);
  assert.ok(parsedWithBackticks, 'Raw JSON with embedded markdown fences must parse directly');
  assert.ok(parsedWithBackticks.summary.includes('./backup.sh --automatic'));
});

test('AC-14 & AC-15: resolveLanguage reads settings/desktop zh-CN and list exposes/clears lastFailure across failures, retries, and version bumps', () => {
  const { store, runs, cleanup } = makeTempWorkspace();
  try {
    let nowMs = 1_760_000_000_000;
    let onVersionChangedHook: ((flowId: string, version: number, opts?: { archived?: boolean }) => void) | undefined;

    // Persist desktop language in the real `settings/desktop` record (no deps.getLanguage override).
    store.put('settings', {
      id: 'desktop',
      version: 1,
      language: 'zh-CN',
    });

    const flows = createFlows(store, runs, undefined, undefined, undefined, undefined, undefined, {
      onVersionChanged: (fid, ver, opts) => onVersionChangedHook?.(fid, ver, opts),
    });
    const retro = createFlowRetrospective({
      store,
      runs,
      flows: () => flows,
      now: () => nowMs,
    });
    onVersionChangedHook = (fid, ver, opts) => retro.onFlowVersionChanged(fid, ver, opts);

    const flow = flows.handlers['flows.save']({
      name: 'Scheduled Backup',
      goal: 'Back up world files',
      output: 'Backup report',
      steps: [{ id: 's1', title: 'Pre-check', kind: 'instruction', instruction: 'Check host', required: true }],
    }) as Flow;

    putFlowRun(store, flow, {
      id: 'run-fail-zh-1',
      status: 'failed',
      error: 'TOOL_APPROVAL_UNATTENDED_BLOCKED',
      createdAt: nowMs - 10_000,
    });

    const queued = retro.handlers['flows.retrospective.trigger']({ flowId: flow.id }) as {
      kind: 'queued';
      run: Run;
    };
    assert.equal(queued.kind, 'queued');

    // AC-14: Stage B system prompt must instruct Simplified Chinese from settings/desktop.
    const prepared = retro.prepare(queued.run);
    const systemText = String(prepared.messages[0]?.content ?? '');
    assert.ok(
      systemText.includes('Simplified Chinese'),
      `Expected Simplified Chinese language instruction, got: ${systemText.slice(0, 200)}`,
    );

    // AC-15: Diagnostic parse failure persists lastFailure and surfaces it in flows.retrospective.list.
    nowMs += 5_000;
    const failedDiagRun: Run = { ...queued.run, status: 'succeeded', text: 'unparseable response' };
    store.put('runs', failedDiagRun);
    retro.settle(failedDiagRun, prepared);

    const listedAfterFail = retro.handlers['flows.retrospective.list']({ flowId: flow.id }) as {
      inFlight: boolean;
      items: FlowOptimizationSuggestion[];
      lastFailure?: FlowRetrospectiveLastFailure;
    };
    assert.equal(listedAfterFail.inFlight, false);
    assert.equal(listedAfterFail.items.length, 0);
    assert.ok(listedAfterFail.lastFailure, 'Diagnostic failure must be exposed via lastFailure');
    assert.equal(listedAfterFail.lastFailure.reason, 'invalid_json');
    assert.equal(listedAfterFail.lastFailure.runId, failedDiagRun.id);
    assert.equal(listedAfterFail.lastFailure.flowVersion, flow.version);

    // Retrying and succeeding with proposedPatch: null clears lastFailure and persists suggestion.
    nowMs += 5_000;
    const retryQueued = retro.handlers['flows.retrospective.trigger']({ flowId: flow.id }) as {
      kind: 'queued';
      run: Run;
    };
    const retryPrepared = retro.prepare(retryQueued.run);
    const succeededDiagRun: Run = {
      ...retryQueued.run,
      status: 'succeeded',
      text: JSON.stringify({
        rootCauseCategory: 'external_dependency',
        confidence: 'medium',
        title: '定时运行触发无人值守审批拦截',
        summary: '步骤 s1 在定时场景被审批策略拦截。',
        evidence: [{ runId: 'run-fail-zh-1', stepId: 's1', detail: '命中 TOOL_APPROVAL_UNATTENDED_BLOCKED' }],
        recommendations: [
          { title: '放行定时审批', detail: '为定时任务配置对应权限或拆分流程', actionHint: 'handoff_bot' },
        ],
        proposedPatch: null,
      }),
    };
    store.put('runs', succeededDiagRun);
    retro.settle(succeededDiagRun, retryPrepared);

    const listedAfterSuccess = retro.handlers['flows.retrospective.list']({ flowId: flow.id }) as {
      items: FlowOptimizationSuggestion[];
      lastFailure?: FlowRetrospectiveLastFailure;
    };
    assert.equal(listedAfterSuccess.items.length, 1);
    assert.equal(listedAfterSuccess.lastFailure, undefined, 'Successful suggestion must clear lastFailure');

    // Version bump also clears any stale lastFailure.
    store.put<FlowRetrospectiveState>(FLOW_RETROSPECTIVE_STATE_TABLE, {
      ...retro.getState(flow.id),
      version: retro.getState(flow.id).version + 1,
      lastDiagFailedAt: nowMs,
      lastDiagFailureReason: 'run_failed',
      lastDiagFlowVersion: flow.version,
    });
    flows.handlers['flows.save']({
      id: flow.id,
      expectedVersion: flow.version,
      name: flow.name,
      goal: 'Updated goal',
      output: flow.output,
      steps: flow.steps,
    });
    const listedAfterBump = retro.handlers['flows.retrospective.list']({ flowId: flow.id }) as {
      lastFailure?: FlowRetrospectiveLastFailure;
    };
    assert.equal(listedAfterBump.lastFailure, undefined, 'Version bump must clear stale lastFailure');

    // CR regression: settling a cancelled or stale-version retrospective run after v2 -> v3 bump must NEVER write lastFailure/backoff onto v3.
    const v2Flow = flows.get(flow.id);
    putFlowRun(store, v2Flow, {
      id: 'run-fail-v2',
      status: 'failed',
      error: 'TOOL_APPROVAL_UNATTENDED_BLOCKED',
      createdAt: nowMs + 1_000,
    });
    const staleQueued = retro.handlers['flows.retrospective.trigger']({ flowId: flow.id }) as {
      kind: 'queued';
      run: Run;
    };
    const stalePrepared = retro.prepare(staleQueued.run);

    // User saves v3 while v2 retrospective run is in flight -> cancels old run and resets state.
    flows.handlers['flows.save']({
      id: flow.id,
      expectedVersion: v2Flow.version,
      name: v2Flow.name,
      goal: 'v3 goal',
      output: v2Flow.output,
      steps: v2Flow.steps,
    });

    // Runtime subsequently settles the cancelled v2 run (both with prepared and without prepared, e.g. FLOW_DEFINITION_CHANGED).
    const cancelledStaleRun: Run = { ...staleQueued.run, status: 'cancelled', error: 'EXECUTION_CANCELLED' };
    store.put('runs', cancelledStaleRun);
    retro.settle(cancelledStaleRun, stalePrepared);
    retro.settle({ ...staleQueued.run, status: 'failed', error: 'FLOW_DEFINITION_CHANGED' }, undefined);

    const listedV3 = retro.handlers['flows.retrospective.list']({ flowId: flow.id }) as {
      lastFailure?: FlowRetrospectiveLastFailure;
      backoffUntil?: number;
    };
    assert.equal(listedV3.lastFailure, undefined, 'Settling stale v2 diagnostic run must not pollute v3 lastFailure');
    assert.equal(listedV3.backoffUntil, undefined, 'Settling stale v2 diagnostic run must not set backoff on v3');
    assert.equal(retro.getState(flow.id).consecutiveDiagFailures, 0);
  } finally {
    cleanup();
  }
});
