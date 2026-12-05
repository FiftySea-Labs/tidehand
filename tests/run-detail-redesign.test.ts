import { equal, ok } from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { translateForDesktop } from '@tidehand/i18n/desktop';
import { createCalls } from '../src/main/domains/object-calls';
import { buildRedactedInputPreview, buildRedactedOutputPreview } from '../src/main/domains/tools';
import { buildPresetPrincipalPolicy, createRemoteAclEnforcer, type RemoteAclStore } from '../src/main/remote/acl';
import { projectRemoteResult } from '../src/main/remote/projector';
import type { Item, Run, Runs, Store } from '../src/shared/host';
import {
  buildFailureDiagnosisPrompt,
  findFailedStepAnchor,
  formatCompactDuration,
  formatReadableToolName,
  redactJsonForDisplay,
  summarizeRunListExcerpt,
} from '../src/renderer/shared/execution/run-detail/run-detail-utils';

function createTestStore(): Store {
  const records = new Map<string, Map<string, Item>>();
  return {
    get<T extends Item>(scope: string, id: string) {
      return structuredClone(records.get(scope)?.get(id)) as T | undefined;
    },
    list<T extends Item>(scope: string) {
      return structuredClone([...(records.get(scope)?.values() ?? [])]) as T[];
    },
    put<T extends Item>(scope: string, item: T) {
      const rows = records.get(scope) ?? new Map();
      rows.set(item.id, structuredClone(item));
      records.set(scope, rows);
      return item;
    },
    remove(scope: string, id: string) {
      records.get(scope)?.delete(id);
    },
    transaction<T>(write: () => T) {
      return write();
    },
  };
}

test('buildRedactedInputPreview scrubs sensitive keys and inline tokens while bounding size', () => {
  equal(buildRedactedInputPreview({}), undefined);
  equal(buildRedactedInputPreview(undefined), undefined);

  const preview = buildRedactedInputPreview({
    repo: 'FiftySea-Labs/tidehand',
    apiKey: 'sk-proj-supersecretvalue1234567890',
    note: 'Authorization Bearer ghp_abcdefghijklmnopqrstuvwxyz123456',
  });
  ok(preview, 'expected non-empty redacted input preview');
  ok(preview.includes('FiftySea-Labs/tidehand'));
  ok(!preview.includes('supersecretvalue1234567890'));
  ok(!preview.includes('ghp_abcdefghijklmnopqrstuvwxyz123456'));

  const huge = buildRedactedInputPreview({ payload: 'x'.repeat(8000) });
  ok(huge && huge.length <= 4100 && huge.endsWith('…'));
});

test('buildRedactedOutputPreview computes byte size, truncates large payloads, and scrubs secrets', () => {
  const small = buildRedactedOutputPreview({
    ok: true,
    token: 'secret-token-value-123456',
    message: 'Done',
  });
  ok(small.outputPreview?.includes('Done'));
  ok(!small.outputPreview?.includes('secret-token-value-123456'));
  ok(typeof small.outputBytes === 'number' && small.outputBytes > 20);
  equal(small.outputTruncated, undefined);

  const largeText = 'line\n'.repeat(2000);
  const large = buildRedactedOutputPreview(largeText, true);
  equal(large.outputTruncated, true);
  equal(large.outputBytes, Buffer.byteLength(largeText, 'utf8'));
  ok(large.outputPreview?.endsWith('…'));
});

test('runs.children returns enriched targetName, durationMs, resultExcerpt, and error', () => {
  const store = createTestStore();
  const runs: Runs = {
    start: () => {
      throw new Error('not implemented');
    },
    get: (runId) => store.get<Run>('runs', runId),
    events: () => [],
    wait: async () => {
      throw new Error('not implemented');
    },
    cancel: () => {
      throw new Error('not implemented');
    },
  };
  store.put('bots', { id: 'bot-helper', name: 'Release Analyst', role: 'Analyst', archived: false, version: 1 });
  store.put('runs', {
    id: 'run-parent',
    request: { requestId: 'req-p', trigger: 'flow_manual', executor: { kind: 'flow', id: 'flow-1' }, target: {} },
    status: 'succeeded',
    lastSeq: 1,
    createdAt: 1_000,
    startedAt: 1_000,
    endedAt: 5_000,
    text: 'Parent done',
  });
  store.put('runs', {
    id: 'run-child-1',
    request: {
      requestId: 'req-c1',
      trigger: 'object_call',
      executor: { kind: 'bot', id: 'bot-helper' },
      target: {},
      parentRunId: 'run-parent',
    },
    status: 'succeeded',
    lastSeq: 2,
    createdAt: 1_500,
    startedAt: 1_500,
    endedAt: 4_200,
    text: '  Found 2 release regressions\n  across desktop builds.  ',
  });
  store.put('object_calls', {
    id: 'call-1',
    rootRunId: 'run-parent',
    parentRunId: 'run-parent',
    childRunId: 'run-child-1',
    executor: { kind: 'flow', id: 'flow-1' },
    target: { kind: 'bot', id: 'bot-helper' },
    required: true,
    status: 'running',
    createdAt: 1_500,
  });

  const calls = createCalls(store, runs);
  const rows = calls.handlers['runs.children']({ runId: 'run-parent' }) as Array<Record<string, unknown>>;
  equal(rows.length, 1);
  equal(rows[0]!.targetName, 'Release Analyst');
  equal(rows[0]!.status, 'succeeded');
  equal(rows[0]!.durationMs, 2_700);
  equal(rows[0]!.resultExcerpt, 'Found 2 release regressions across desktop builds.');
});

test('run-detail-utils locates failing steps, formats readable tool names, and scrubs diagnosis prompts', () => {
  equal(formatReadableToolName('mcp__github__list_pulls'), 'github · list pulls');
  equal(formatReadableToolName('workspace_read_file'), 'workspace read file');
  equal(formatCompactDuration(0, 0, 420), '420ms');
  equal(formatCompactDuration(0, 0, 18_400), '18s');
  equal(formatCompactDuration(0, 0, 125_000), '2m 5s');

  const redacted = redactJsonForDisplay({ query: 'status', apiKey: 'secret-123' });
  ok(redacted.includes('"query": "status"'));
  ok(redacted.includes('[REDACTED]'));
  ok(!redacted.includes('secret-123'));

  const run: Run = {
    id: 'run-fail-1',
    request: {
      requestId: 'req-f1',
      trigger: 'schedule',
      executor: { kind: 'flow', id: 'flow-pr' },
      target: {},
    },
    status: 'failed',
    lastSeq: 5,
    createdAt: 1_000,
    startedAt: 1_000,
    endedAt: 9_200,
    text: '',
    error: 'MCP_TOOL_FAILED',
    errorDetail: {
      errRef: 'ERR-9F42',
      protocolMessage: '401 Unauthorized using Bearer ghp_1234567890abcdef',
    },
    steps: [
      {
        id: 'step-tool-1',
        kind: 'tool',
        name: 'mcp__github__list_pulls',
        label: 'GitHub · list pulls',
        status: 'failed',
        startedAt: 2_000,
        endedAt: 8_900,
        error: 'MCP_TOOL_FAILED',
      },
    ],
  };

  const declaredAnchor = findFailedStepAnchor(
    run,
    [
      { id: 's1', title: 'Filter repos', instruction: 'Filter', required: true, kind: 'condition' },
      { id: 's2', title: 'Fetch open PRs', instruction: 'Fetch PRs', required: true, kind: 'tool' },
    ],
    {
      s1: { status: 'succeeded', required: true },
      s2: { status: 'failed', required: true, error: '401 Unauthorized' },
    },
  );
  equal(declaredAnchor?.key, 'declared:s2');
  equal(declaredAnchor?.label, '2. Fetch open PRs');

  const runtimeAnchor = findFailedStepAnchor(run);
  equal(runtimeAnchor?.key, 'step:step-tool-1');

  const tZh = translateForDesktop('zh-CN');
  const zhPrompt = buildFailureDiagnosisPrompt({
    t: tZh,
    executorName: 'PR 巡检流',
    executorKind: 'flow',
    run,
    humanError: 'GitHub 工具认证失败',
    failedStepLabel: declaredAnchor?.label,
    failedStepError: '401 Unauthorized',
  });
  ok(zhPrompt.includes('PR 巡检流'));
  ok(zhPrompt.includes('ERR-9F42'));
  ok(zhPrompt.includes('2. Fetch open PRs'));
  ok(!zhPrompt.includes('ghp_1234567890abcdef'));

  const excerpt = summarizeRunListExcerpt(run, tZh, () => '工具认证失败');
  equal(excerpt?.tone, 'error');
  equal(excerpt?.text, '工具认证失败');
});

test('desktop run detail unifies DesktopRuns and FlowRunViewport on RunDetailCanvas and retires RunEvidence', () => {
  const root = resolve(import.meta.dirname, '..');
  const desktopRuns = readFileSync(resolve(root, 'src/renderer/features/operations/DesktopRuns.tsx'), 'utf8');
  const flowViewport = readFileSync(resolve(root, 'src/renderer/features/flows/FlowRunViewport.tsx'), 'utf8');
  ok(desktopRuns.includes('RunDetailCanvas'), 'DesktopRuns must render shared RunDetailCanvas');
  ok(desktopRuns.includes('runs-workspace'), 'DesktopRuns must use master-detail split layout');
  ok(flowViewport.includes('RunDetailCanvas'), 'FlowRunViewport must delegate to shared RunDetailCanvas');
  equal(
    existsSync(resolve(root, 'src/renderer/features/operations/RunEvidence.tsx')),
    false,
    'Legacy RunEvidence.tsx should be retired once unified into RunExecutionTimeline and RunAuditDrawer',
  );
});

test('runs.children redacts inline secrets in resultExcerpt and error', () => {
  const store = createTestStore();
  const runs: Runs = {
    start: () => {
      throw new Error('not implemented');
    },
    get: (runId) => store.get<Run>('runs', runId),
    events: () => [],
    wait: async () => {
      throw new Error('not implemented');
    },
    cancel: () => {
      throw new Error('not implemented');
    },
  };
  store.put('bots', { id: 'bot-sec', name: 'Secret Bot', role: 'Helper', archived: false, version: 1 });
  store.put('runs', {
    id: 'run-p-sec',
    request: { requestId: 'req-ps', trigger: 'flow_manual', executor: { kind: 'flow', id: 'flow-sec' }, target: {} },
    status: 'failed',
    lastSeq: 1,
    createdAt: 1_000,
    text: '',
  });
  store.put('runs', {
    id: 'run-c-sec',
    request: {
      requestId: 'req-cs',
      trigger: 'object_call',
      executor: { kind: 'bot', id: 'bot-sec' },
      target: {},
      parentRunId: 'run-p-sec',
    },
    status: 'failed',
    lastSeq: 2,
    createdAt: 1_100,
    endedAt: 1_900,
    text: 'Authorization Bearer ghp_1234567890abcdefghij failed',
    error: 'AUTH_FAILED with sk-proj-secretvalue9876543210',
  });
  store.put('object_calls', {
    id: 'call-sec',
    rootRunId: 'run-p-sec',
    parentRunId: 'run-p-sec',
    childRunId: 'run-c-sec',
    executor: { kind: 'flow', id: 'flow-sec' },
    target: { kind: 'bot', id: 'bot-sec' },
    required: true,
    status: 'failed',
    createdAt: 1_100,
  });

  const calls = createCalls(store, runs);
  const rows = calls.handlers['runs.children']({ runId: 'run-p-sec' }) as Array<Record<string, unknown>>;
  equal(rows.length, 1);
  ok(typeof rows[0]!.resultExcerpt === 'string' && !rows[0]!.resultExcerpt.includes('ghp_1234567890abcdefghij'));
  ok(typeof rows[0]!.error === 'string' && !rows[0]!.error.includes('sk-proj-secretvalue9876543210'));
});

test('remote ACL filters unauthorized child runs out of runs.children for non-owner principals', () => {
  const store = createTestStore();
  store.put('runs', {
    id: 'run-child-allowed',
    request: {
      requestId: 'req-a',
      trigger: 'object_call',
      executor: { kind: 'bot', id: 'bot-public' },
      target: {},
      origin: { principalId: 'principal-viewer' },
    },
    status: 'succeeded',
    lastSeq: 1,
    createdAt: 1_000,
    text: 'Public helper result',
  });
  store.put('runs', {
    id: 'run-child-private',
    request: {
      requestId: 'req-b',
      trigger: 'object_call',
      executor: { kind: 'bot', id: 'bot-owner-private' },
      target: {},
      origin: { principalId: 'principal-viewer' },
    },
    status: 'succeeded',
    lastSeq: 1,
    createdAt: 1_000,
    text: 'Private owner data',
  });
  store.put('runs', {
    id: 'run-child-other-principal',
    request: {
      requestId: 'req-c',
      trigger: 'object_call',
      executor: { kind: 'bot', id: 'bot-public' },
      target: {},
      origin: { principalId: 'owner' },
    },
    status: 'succeeded',
    lastSeq: 1,
    createdAt: 1_000,
    text: 'Owner private session result',
  });

  const stubAclStore = {} as RemoteAclStore;
  const enforcer = createRemoteAclEnforcer({ store, aclStore: stubAclStore });
  const viewerPolicy = buildPresetPrincipalPolicy('viewer', 'principal-viewer', 'Viewer', 1_000);
  viewerPolicy.bots.grants['bot-public'] = 'read_only';
  const ownerPolicy = buildPresetPrincipalPolicy('owner', 'owner', 'Owner', 1_000);

  const rawRows = [
    {
      id: 'call-a',
      parentRunId: 'run-parent',
      childRunId: 'run-child-allowed',
      target: { kind: 'bot', id: 'bot-public' },
      targetName: 'Public Bot',
      resultExcerpt: 'Public helper result',
      status: 'succeeded',
      required: true,
    },
    {
      id: 'call-b',
      parentRunId: 'run-parent',
      childRunId: 'run-child-private',
      target: { kind: 'bot', id: 'bot-owner-private' },
      targetName: 'Owner Private Finance Bot',
      resultExcerpt: 'Private owner data',
      status: 'succeeded',
      required: true,
    },
    {
      id: 'call-c',
      parentRunId: 'run-parent',
      childRunId: 'run-child-other-principal',
      target: { kind: 'bot', id: 'bot-public' },
      targetName: 'Public Bot',
      resultExcerpt: 'Owner private session result',
      status: 'succeeded',
      required: true,
    },
  ];

  const viewerRows = enforcer.filterRpcResult(viewerPolicy, 'runs.children', { runId: 'run-parent' }, rawRows) as Array<
    Record<string, unknown>
  >;
  equal(viewerRows.length, 1);
  equal(viewerRows[0]!.childRunId, 'run-child-allowed');

  const ownerRows = enforcer.filterRpcResult(ownerPolicy, 'runs.children', { runId: 'run-parent' }, rawRows) as Array<
    Record<string, unknown>
  >;
  equal(ownerRows.length, 3);
});

test('projectRemoteResult bounds RunStep inputPreview and outputPreview in runs.list summaries', () => {
  const longText = 'A'.repeat(4_000);
  const activeRun: Run = {
    id: 'run-active-relay',
    request: {
      requestId: 'req-relay',
      trigger: 'flow_manual',
      executor: { kind: 'flow', id: 'flow-relay' },
      target: {},
    },
    status: 'running',
    lastSeq: 3,
    createdAt: 1_000,
    startedAt: 1_000,
    text: 'Streaming…',
    steps: [
      {
        id: 'step-1',
        kind: 'tool',
        name: 'workspace_read_file',
        status: 'confirmed',
        startedAt: 1_100,
        endedAt: 1_400,
        inputPreview: longText,
        outputPreview: longText,
        outputBytes: 4_000,
        outputTruncated: true,
      },
    ],
  };

  const projected = projectRemoteResult('runs.list', [activeRun]) as Array<{
    steps?: Array<{ inputPreview?: string; outputPreview?: string }>;
  }>;
  equal(projected.length, 1);
  const step = projected[0]!.steps?.[0];
  ok(step?.inputPreview && step.inputPreview.length <= 1_025 && step.inputPreview.endsWith('…'));
  ok(step?.outputPreview && step.outputPreview.length <= 1_025 && step.outputPreview.endsWith('…'));
});

test('run detail components memoize run.id and key live step lists to preserve expansions during streaming', () => {
  const root = resolve(import.meta.dirname, '..');
  const timeline = readFileSync(
    resolve(root, 'src/renderer/shared/execution/run-detail/RunExecutionTimeline.tsx'),
    'utf8',
  );
  const canvas = readFileSync(resolve(root, 'src/renderer/shared/execution/run-detail/RunDetailCanvas.tsx'), 'utf8');
  const diagnosis = readFileSync(
    resolve(root, 'src/renderer/shared/execution/run-detail/RunFailureDiagnosis.tsx'),
    'utf8',
  );
  const desktopRuns = readFileSync(resolve(root, 'src/renderer/features/operations/DesktopRuns.tsx'), 'utf8');
  const flowRunList = readFileSync(resolve(root, 'src/renderer/features/flows/FlowRunList.tsx'), 'utf8');
  const flowPage = readFileSync(resolve(root, 'src/renderer/features/flows/FlowPage.tsx'), 'utf8');
  const auditDrawer = readFileSync(
    resolve(root, 'src/renderer/shared/execution/run-detail/RunAuditDrawer.tsx'),
    'utf8',
  );

  for (const [name, src] of [
    ['RunExecutionTimeline', timeline],
    ['RunDetailCanvas', canvas],
    ['RunFailureDiagnosis', diagnosis],
  ] as const) {
    ok(
      src.includes('const runId = createMemo(() => props.run.id)'),
      `${name} must memoize props.run.id before passing it to createEffect`,
    );
    ok(
      !/createEffect\(\s*\(\)\s*=>\s*props\.run\.id/.test(src),
      `${name} must not pass an unmemoized () => props.run.id getter directly to createEffect`,
    );
    ok(
      src.includes('createEffect(runId, (nextRunId, prevRunId) =>'),
      `${name} must guard run-switch reset effects with memoized runId`,
    );
  }

  ok(
    timeline.includes('<For each={unifiedToolSteps()} keyed={(step) => step.id}>'),
    'RunExecutionTimeline tool steps must use keyed <For> to avoid DOM teardown on live step updates',
  );
  ok(
    timeline.includes('<For each={declared()} keyed={(item) => item.id}>'),
    'RunExecutionTimeline declared steps must use keyed <For>',
  );
  ok(
    timeline.includes('<For each={childRuns()} keyed={(child) => child.id}>'),
    'RunExecutionTimeline child runs must use keyed <For>',
  );
  ok(
    desktopRuns.includes('<For each={visible()} keyed={(run) => run.id}>'),
    'DesktopRuns rail list must use keyed <For> to keep rows stable during streaming',
  );
  ok(
    flowRunList.includes('<For each={filtered()} keyed={(item) => item.id}>'),
    'FlowRunList rail list must use keyed <For> to keep rows stable during streaming',
  );
  ok(
    flowPage.includes('const targetRunId = createMemo(() => activeRunId() ?? history.data()?.[0]?.id)'),
    'FlowPage must memoize targetRunId to prevent redundant runs.get refetches on history refreshes',
  );
  ok(
    canvas.includes('sessionKey: runId') &&
      canvas.includes('getDocumentId: runId') &&
      canvas.includes('const isActive = createMemo(() => activeRunStatuses.has(props.run.status))'),
    'RunDetailCanvas reading guide and isActive must consume memoized runId/status signals',
  );
  ok(
    canvas.includes("createHostQuery<Artifact[]>('artifacts.list', () => ({ runId: runId() }), true)") &&
      canvas.includes('() => (remote.isRemote() ? undefined : { runId: runId() })') &&
      canvas.includes("createHostQuery<ChildRunSummary[]>('runs.children', () => ({ runId: runId() }), true)") &&
      canvas.includes('() => (remote.isRemote() ? undefined : { runId: runId(), limit: 100 })'),
    'RunDetailCanvas secondary host queries should reference memoized runId() instead of raw props.run.id',
  );
  ok(
    auditDrawer.includes('setInputsOpen(false)') && auditDrawer.includes('setEventsOpen(false)'),
    'RunAuditDrawer must reset sub-disclosure state when switching runs',
  );
});

test('delayed failed-step hydration auto-expands once without overriding user toggles', async () => {
  const { createEffect, createMemo, createRoot, createSignal, flush } = await import('@solidjs/signals');

  createRoot((dispose) => {
    const [run, setRun] = createSignal<{
      id: string;
      status: string;
      steps?: Array<{ id: string; status: string }>;
    }>({ id: 'run-remote-fail', status: 'failed' });
    const [expandedKeys, setExpandedKeys] = createSignal<Record<string, boolean>>({});
    let autoExpandedFailed = false;
    let hasManualToggle = false;

    const runId = createMemo(() => run().id);
    createEffect(runId, (nextRunId, prevRunId) => {
      if (nextRunId === prevRunId) return;
      autoExpandedFailed = false;
      hasManualToggle = false;
      setExpandedKeys({});
    });

    createEffect(
      () => {
        if (run().status !== 'failed') return undefined;
        const failedStep = (run().steps ?? []).find((s) => s.status === 'failed' || s.status === 'unknown');
        return {
          runId: runId(),
          stepKey: failedStep ? `step:${failedStep.id}` : undefined,
        };
      },
      (failed) => {
        if (!failed || autoExpandedFailed || hasManualToggle || !failed.stepKey) return;
        autoExpandedFailed = true;
        setExpandedKeys((prev) => ({ ...prev, [failed.stepKey!]: true }));
      },
    );

    // 1. Remote list summary arrives first without `steps`.
    flush();
    equal(expandedKeys()['step:s-fail'], undefined);

    // 2. Authoritative `runs.get` arrives with full steps -> auto-expands first failed step once.
    setRun({ id: 'run-remote-fail', status: 'failed', steps: [{ id: 's-fail', status: 'failed' }] });
    flush();
    equal(expandedKeys()['step:s-fail'], true);

    // 3. User manually collapses it -> subsequent refreshes must NOT re-expand it.
    hasManualToggle = true;
    setExpandedKeys({ 'step:s-fail': false });
    flush();
    setRun({ id: 'run-remote-fail', status: 'failed', steps: [{ id: 's-fail', status: 'failed' }] });
    flush();
    equal(expandedKeys()['step:s-fail'], false);

    // 4. Live run where user already interacted transitions running -> failed: manual choice is preserved.
    setRun({ id: 'run-live-to-fail', status: 'running', steps: [{ id: 's-1', status: 'confirmed' }] });
    flush();
    hasManualToggle = true;
    setExpandedKeys({ 'step:s-1': true });
    flush();
    setRun({
      id: 'run-live-to-fail',
      status: 'failed',
      steps: [
        { id: 's-1', status: 'confirmed' },
        { id: 's-2', status: 'failed' },
      ],
    });
    flush();
    equal(expandedKeys()['step:s-1'], true);
    equal(expandedKeys()['step:s-2'], undefined);

    dispose();
  });
});

test('memoized runId effect preserves step expansion across streaming updates and resets on run switch', async () => {
  const { createEffect, createMemo, createRoot, createSignal, flush } = await import('@solidjs/signals');

  createRoot((dispose) => {
    const [run, setRun] = createSignal({ id: 'run-live-1', status: 'running', text: 'tick 0' });
    const [expandedKeys, setExpandedKeys] = createSignal<Record<string, boolean>>({});
    let resetCount = 0;

    const runId = createMemo(() => run().id);
    createEffect(runId, (nextRunId, prevRunId) => {
      if (nextRunId === prevRunId) return;
      resetCount += 1;
      setExpandedKeys({});
    });

    flush();
    equal(resetCount, 1);

    // User expands a tool step while the run is actively streaming.
    setExpandedKeys({ 'step:tool-2': true });
    flush();
    equal(expandedKeys()['step:tool-2'], true);

    // Subsequent streaming updates produce new Run objects with the same id.
    setRun({ id: 'run-live-1', status: 'running', text: 'tick 1' });
    flush();
    setRun({ id: 'run-live-1', status: 'running', text: 'tick 2' });
    flush();

    equal(resetCount, 1, 'same-run streaming deltas must not re-fire run-switch reset effect');
    equal(expandedKeys()['step:tool-2'], true, 'expanded tool step must remain open across streaming updates');

    // Switching to another run must reset local disclosure state.
    setRun({ id: 'run-other-2', status: 'succeeded', text: 'done' });
    flush();
    equal(resetCount, 2);
    equal(expandedKeys()['step:tool-2'], undefined);

    dispose();
  });
});
