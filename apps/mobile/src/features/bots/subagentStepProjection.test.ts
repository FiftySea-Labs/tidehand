import assert from 'node:assert/strict';
import test from 'node:test';
import type { RemoteRpcClient } from '@tidehand/remote-protocol';
import { toCacheableConversations } from '../cache/workspaceCacheBridge';
import { createBotChatController } from './botChatStore';
import { applyAuthoritativeRunSnapshot, normalizeMobileFailedRunSummary } from './botChatSnapshotHelpers';
import { extractMobileSubagentMeta } from './subagentStepMeta';
import { normalizeActiveBotRuns } from './normalizeActiveBotRuns';
import { applyRunEventToStream } from './run-event-reducer';

test('mobile run hydration and live step reducer preserve subagent metadata cleanly', () => {
  const sampleMeta = {
    subagentId: 'sub_1',
    batchId: 'batch_1',
    childRunId: 'run-child-1',
    role: 'Security Auditor',
    preset: 'reviewer',
    toolProfile: 'workspace_read',
    mode: 'sync',
    readOnly: true,
    modelId: 'deepseek-chat',
    stepsCount: 2,
    maxSteps: 8,
    latestActivity: 'Inspecting auth.ts',
  };

  const extracted = extractMobileSubagentMeta(sampleMeta);
  assert.equal(extracted?.role, 'Security Auditor');
  assert.equal(extracted?.childRunId, 'run-child-1');
  assert.equal(extracted?.readOnly, true);
  assert.equal(extractMobileSubagentMeta({ role: 'Missing IDs' }), undefined);

  const hydrated = normalizeActiveBotRuns([
    {
      id: 'run-parent-m',
      status: 'running',
      lastSeq: 3,
      steps: [
        {
          id: 'subagent:run-child-1',
          name: 'run_subagent',
          label: 'Security Auditor',
          status: 'running',
          summary: 'Inspecting auth.ts',
          subagent: sampleMeta,
        },
      ],
    },
  ]);

  assert.equal(hydrated.length, 1);
  assert.equal(hydrated[0]?.steps[0]?.subagent?.role, 'Security Auditor');
  assert.equal(hydrated[0]?.steps[0]?.subagent?.stepsCount, 2);

  const stream = hydrated[0]!;
  applyRunEventToStream(
    stream,
    4,
    'step',
    {
      id: 'subagent:run-child-1',
      name: 'run_subagent',
      label: 'Security Auditor',
      status: 'confirmed',
      summary: 'No issues found',
      subagent: { ...sampleMeta, stepsCount: 4, latestActivity: 'No issues found' },
    },
    () => undefined,
  );
  assert.equal(stream.steps[0]?.status, 'confirmed');
  assert.equal(stream.steps[0]?.subagent?.stepsCount, 4);
  assert.equal(stream.steps[0]?.subagent?.latestActivity, 'No issues found');

  // Missing batchId defaults cleanly to subagentId rather than silently dropping metadata.
  const noBatchMeta = extractMobileSubagentMeta({
    subagentId: 'sub_no_batch',
    childRunId: 'run-child-2',
    role: 'Researcher',
  });
  assert.equal(noBatchMeta?.batchId, 'sub_no_batch');
});

test('mobile run-event-reducer handles retroactive secret redaction on settled, steer events, bounds, and overlap catch-up', () => {
  const stream = {
    runId: 'run-mobile-p04',
    status: 'running',
    text: 'Token is sk-live-very-long-secret-token-1234567890',
    reasoningText: '',
    steps: [] as Array<{ id: string; title: string; status: string }>,
    lastSeq: 4,
  };

  // Coalesced partial overlap [3..6] sets needsCatchUp without corrupting text or advancing lastSeq.
  applyRunEventToStream(stream, 6, 'run.delta', { text: 'overlap', fromSeq: 3 }, () => undefined);
  assert.equal((stream as { needsCatchUp?: boolean }).needsCatchUp, true);
  assert.equal(stream.lastSeq, 4);

  // Live non-delta events while catch-up is pending are held without advancing lastSeq.
  applyRunEventToStream(stream, 7, 'run.steer', { messageId: 'st-hold', text: 'Held steer' }, () => undefined);
  assert.equal(stream.lastSeq, 4);

  // Catch-up replay resolves needsCatchUp and applies run.steer / steer_injected.
  applyRunEventToStream(stream, 5, 'delta', { text: '!' }, () => undefined, { isCatchUpReplay: true });
  applyRunEventToStream(stream, 6, 'delta', { text: '!' }, () => undefined, { isCatchUpReplay: true });
  applyRunEventToStream(stream, 7, 'steer_injected', { messageId: 'st-1', text: 'Focus on P0' }, () => undefined, {
    isCatchUpReplay: true,
  });
  assert.equal((stream as { needsCatchUp?: boolean }).needsCatchUp, undefined);
  assert.equal(stream.lastSeq, 7);
  assert.equal((stream as { steeredInputs?: Array<{ text: string }> }).steeredInputs?.[0]?.text, 'Focus on P0');

  // Shorter retroactively redacted text on settled MUST replace longer unredacted buffer.
  applyRunEventToStream(stream, 8, 'settled', { status: 'succeeded', text: 'Token is [REDACTED]' }, () => undefined);
  assert.equal(stream.text, 'Token is [REDACTED]');
  assert.equal(stream.status, 'succeeded');

  // PoC 4: Mobile run.step preserves error and errorDetail for non-standard failure statuses
  // ('denied', 'cancelled', 'error') rather than stripping them via defaultStatus='confirmed'.
  const stepStream = {
    runId: 'run-step-err',
    status: 'running',
    text: '',
    reasoningText: '',
    steps: [] as Array<{ id: string; title: string; status: string; error?: string; errorDetail?: string }>,
    lastSeq: 0,
  };
  applyRunEventToStream(
    stepStream,
    1,
    'run.step',
    {
      stepId: 'st-deny',
      label: 'Run shell',
      status: 'denied',
      error: 'Approval denied',
      errorDetail: 'Owner rejected tool execution',
    },
    () => undefined,
  );
  assert.equal(stepStream.steps[0]?.status, 'denied');
  assert.equal(stepStream.steps[0]?.error, 'Approval denied');
  assert.equal(stepStream.steps[0]?.errorDetail, 'Owner rejected tool execution');

  applyRunEventToStream(
    stepStream,
    2,
    'run.step',
    { stepId: 'st-cancel', label: 'Edit file', status: 'cancelled', error: 'Cancelled', errorDetail: 'Stop-loss' },
    () => undefined,
  );
  assert.equal(stepStream.steps[1]?.status, 'cancelled');
  assert.equal(stepStream.steps[1]?.error, 'Cancelled');
  assert.equal(stepStream.steps[1]?.errorDetail, 'Stop-loss');

  // Genuine succeeded status clears prior error/errorDetail cleanly.
  applyRunEventToStream(
    stepStream,
    3,
    'run.step',
    { stepId: 'st-deny', label: 'Run shell', status: 'confirmed' },
    () => undefined,
  );
  assert.equal(stepStream.steps[0]?.status, 'confirmed');
  assert.equal(stepStream.steps[0]?.error, undefined);
  assert.equal(stepStream.steps[0]?.errorDetail, undefined);
});

test('PoC 3a/3b & P1-4: applyAuthoritativeRunSnapshot blocks stale un-redaction and stepNote empty-text wipe; cache preserves ownerPrincipalId', () => {
  let topicListener:
    | ((ev: { topic: string; seq: number; type: string; payload: Record<string, unknown> }) => void)
    | null = null;
  const fakeClient = {
    onTopicEvent: (
      fn: (ev: { topic: string; seq: number; type: string; payload: Record<string, unknown> }) => void,
    ) => {
      topicListener = fn;
      return () => {
        topicListener = null;
      };
    },
    invoke: async () => [],
    subscribe: async () => [],
    hasNegotiatedCapability: () => false,
  } as unknown as RemoteRpcClient;

  const ctrl = createBotChatController(fakeClient);
  assert.ok(topicListener);
  const emitEvent = topicListener as (ev: {
    topic: string;
    seq: number;
    type: string;
    payload: Record<string, unknown>;
  }) => void;

  // PoC 3a: Stream unredacted secret then settle with shorter [REDACTED] at seq 5.
  emitEvent({ topic: 'run:run-3a', seq: 4, type: 'run.delta', payload: { text: 'Token: sk-live-SECRET-999999' } });
  emitEvent({
    topic: 'run:run-3a',
    seq: 5,
    type: 'run.settled',
    payload: { status: 'succeeded', text: 'Token: [REDACTED]' },
  });
  assert.equal(ctrl.getActiveRun('run-3a')?.text, 'Token: [REDACTED]');

  // Stale lower-seq snapshot MUST NOT un-redact or regress status.
  const afterLower = ctrl.reconcileRunSnapshot('run-3a', {
    id: 'run-3a',
    status: 'running',
    lastSeq: 4,
    text: 'Token: sk-live-SECRET-999999',
    createdAt: 1_700_000_000_000,
  });
  assert.equal(afterLower.text, 'Token: [REDACTED]');
  assert.equal(afterLower.status, 'succeeded');
  assert.equal(afterLower.startedAt, 1_700_000_000_000);

  // Equal-seq snapshot carrying longer unredacted text MUST NOT overwrite redacted text.
  const afterEqual = ctrl.reconcileRunSnapshot('run-3a', {
    id: 'run-3a',
    status: 'running',
    lastSeq: 5,
    text: 'Token: sk-live-SECRET-999999',
  });
  assert.equal(afterEqual.text, 'Token: [REDACTED]');
  assert.equal(afterEqual.status, 'succeeded');

  // PoC 3b: Stale or equal-seq snapshot carrying a new stepNote + empty text MUST NOT wipe final answer.
  emitEvent({ topic: 'run:run-3b', seq: 5, type: 'run.delta', payload: { text: 'Final verified answer.' } });
  const afterLowerNote = ctrl.reconcileRunSnapshot('run-3b', {
    id: 'run-3b',
    status: 'running',
    lastSeq: 4,
    text: '',
    stepNotes: [{ id: 'note-1', text: 'Checking files...', createdAt: 1000, afterStepCount: 0 }],
  });
  assert.equal(afterLowerNote.text, 'Final verified answer.');
  assert.equal(afterLowerNote.stepNotes, undefined);

  const afterEqualNote = ctrl.reconcileRunSnapshot('run-3b', {
    id: 'run-3b',
    status: 'running',
    lastSeq: 5,
    text: '',
    stepNotes: [{ id: 'note-1', text: 'Checking files...', createdAt: 1000, afterStepCount: 0 }],
  });
  assert.equal(afterEqualNote.text, 'Final verified answer.');
  assert.equal(afterEqualNote.stepNotes?.length, 1);

  // P1-4: Offline cache preserves ownerPrincipalId so chat_shared model switcher never flickers on cold load.
  const cached = toCacheableConversations('bot-1', [
    { id: 'sess-own', botId: 'bot-1', title: 'Mine', ownerPrincipalId: 'member:alice', updatedAt: 100 },
    { id: 'sess-owner', botId: 'bot-1', title: 'Owner', ownerPrincipalId: 'owner', updatedAt: 200 },
  ]);
  assert.equal(cached[0]?.ownerPrincipalId, 'member:alice');
  assert.equal(cached[1]?.ownerPrincipalId, 'owner');
});

test('applyAuthoritativeRunSnapshot and normalizeMobileFailedRunSummary preserve step.subagent metadata', () => {
  const sampleSubagent = {
    subagentId: 'sub_fe',
    batchId: 'batch_1',
    childRunId: 'run-child-fe',
    role: 'Frontend Worker',
    preset: 'worker',
    toolProfile: 'workspace_write',
    mode: 'sync',
    readOnly: false,
    harnessKind: 'codex',
    modelId: 'gpt-5.4',
    stepsCount: 3,
    maxSteps: 16,
    waitingAttentionId: 'attn-1',
    deliveryCheckPassed: false,
    deliveryCheckSummary: 'Delivery check flagged: missing deliverables: report.md',
    reworkAttempted: true,
  };

  const reconciled = applyAuthoritativeRunSnapshot(
    {
      runId: 'run-parent-reconcile',
      status: 'running',
      text: '',
      reasoningText: '',
      steps: [],
      lastSeq: 1,
    },
    {
      id: 'run-parent-reconcile',
      status: 'running',
      lastSeq: 2,
      steps: [
        {
          id: 'subagent:sub_fe',
          name: 'run_subagent',
          label: 'Frontend Worker',
          status: 'running',
          summary: 'Waiting for approval',
          subagent: sampleSubagent,
        },
      ],
    },
  );
  assert.equal(reconciled.steps[0]?.subagent?.harnessKind, 'codex');
  assert.equal(reconciled.steps[0]?.subagent?.waitingAttentionId, 'attn-1');
  assert.equal(reconciled.steps[0]?.subagent?.deliveryCheckPassed, false);
  assert.equal(reconciled.steps[0]?.subagent?.reworkAttempted, true);

  const failed = normalizeMobileFailedRunSummary({
    id: 'run-parent-failed',
    status: 'failed',
    error: 'Subagent failed',
    steps: [
      {
        id: 'subagent:sub_fe',
        name: 'run_subagent',
        label: 'Frontend Worker',
        status: 'failed',
        error: 'SUBAGENT_TARGET_UNAVAILABLE',
        subagent: sampleSubagent,
      },
    ],
  });
  assert.equal(failed?.steps?.[0]?.subagent?.harnessKind, 'codex');
  assert.equal(failed?.steps?.[0]?.subagent?.deliveryCheckPassed, false);
});
