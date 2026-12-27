import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeSteerDeliveryResult } from '../../features/bots/durableOutbox';
import { normalizeActiveBotRuns } from '../../features/bots/normalizeActiveBotRuns';
import {
  buildBotSendResolutionMeta,
  prioritizeQueuedSessionRun,
  removeQueuedSessionRun,
  resolveQueuedSendLabel,
  shouldQueueBotSendOptimistically,
  shouldTreatSteerFallbackAsQueued,
  upsertQueuedSessionRun,
} from './botQueueSendHelpers';
import { appendOptimisticSteeredMessage, useRunStreamStore } from '../../stores/remoteStores';
import { mergeHydratedPausedQueuedRuns } from './helpers';
import { partitionHydratedBotRuns } from './hydrateBotActiveRuns';
import type { MobileActiveRunStream } from '../../features/bots/botChatStore';

function makeStream(status: MobileActiveRunStream['status']): MobileActiveRunStream {
  return {
    runId: 'run-active',
    status,
    text: '',
    reasoningText: '',
    steps: [],
    lastSeq: 1,
    startedAt: 1_000,
  };
}

test('shouldQueueBotSendOptimistically queues during active runs but excludes idle and waiting_input', () => {
  assert.equal(shouldQueueBotSendOptimistically(undefined), false);
  assert.equal(shouldQueueBotSendOptimistically(makeStream('running')), true);
  assert.equal(shouldQueueBotSendOptimistically(makeStream('preparing')), true);
  assert.equal(shouldQueueBotSendOptimistically(makeStream('waiting_input')), false);
  assert.equal(shouldQueueBotSendOptimistically(makeStream('completed')), false);
});

test('shouldTreatSteerFallbackAsQueued respects explicit queued boolean and falls back safely for legacy hosts', () => {
  const running = makeStream('running');
  // Explicit queued: true -> queued even if local active stream already cleared
  assert.equal(shouldTreatSteerFallbackAsQueued({ delivery: 'queued', runId: 'r2', queued: true }, undefined), true);
  // Explicit queued: false (R1 settled mid-RTT on Host) -> NOT queued even if local stream still looks running
  assert.equal(shouldTreatSteerFallbackAsQueued({ delivery: 'queued', runId: 'r2', queued: false }, running), false);
  // Legacy host omitting queued -> falls back to local active stream state
  assert.equal(shouldTreatSteerFallbackAsQueued({ delivery: 'queued', runId: 'r2' }, running), true);
  assert.equal(shouldTreatSteerFallbackAsQueued({ delivery: 'queued', runId: 'r2' }, undefined), false);
  assert.equal(shouldTreatSteerFallbackAsQueued({ delivery: 'steered', runId: 'r1' }, running), false);
});

test('normalizeSteerDeliveryResult preserves explicit queued flag', () => {
  assert.equal(normalizeSteerDeliveryResult({ delivery: 'queued', runId: 'r2', queued: true }).queued, true);
  assert.equal(normalizeSteerDeliveryResult({ delivery: 'queued', runId: 'r2', queued: false }).queued, false);
  assert.equal(normalizeSteerDeliveryResult({ delivery: 'queued', runId: 'r2' }).queued, undefined);
});

test('queue list helpers deduplicate, remove, and resolve preview labels', () => {
  const initial = upsertQueuedSessionRun({}, 's1', { runId: 'optimistic:req-1', text: 'Follow up' });
  assert.equal(upsertQueuedSessionRun(initial, 's1', { runId: 'optimistic:req-1', text: 'Duplicate' }), initial);
  const removed = removeQueuedSessionRun(initial, 's1', 'optimistic:req-1');
  assert.deepEqual(removed.s1, []);
  assert.equal(resolveQueuedSendLabel('', [{ id: 'a1', name: 'spec.pdf', mimeType: 'application/pdf' }]), 'spec.pdf');
  assert.equal(
    resolveQueuedSendLabel('', undefined, { precision: 'city', label: 'Shanghai', capturedAt: '2026-12-15T00:00:00Z' }),
    'Shanghai',
  );
});

test('normalizeActiveBotRuns and mergeHydratedPausedQueuedRuns preserve userPaused queued turns', () => {
  const normalized = normalizeActiveBotRuns([
    {
      id: 'run-paused-1',
      status: 'queued',
      userPaused: true,
      lastSeq: 2,
      request: {
        target: { sessionId: 'sess-1' },
        input: { text: 'Wait until I confirm' },
      },
    },
  ]);
  assert.equal(normalized.length, 1);
  assert.equal(normalized[0]?.userPaused, true);
  assert.equal(normalized[0]?.queuedText, 'Wait until I confirm');

  const merged = mergeHydratedPausedQueuedRuns(
    {},
    new Map([['sess-1', [{ runId: 'run-paused-1', text: 'Wait until I confirm', userPaused: true }]]]),
    ['sess-1'],
  );
  assert.deepEqual(merged['sess-1'], [{ runId: 'run-paused-1', text: 'Wait until I confirm', userPaused: true }]);

  // Once resumed/gone on host, reconciliation removes it cleanly from the paused queue.
  const reconciled = mergeHydratedPausedQueuedRuns(merged, new Map(), ['sess-1']);
  assert.deepEqual(reconciled['sess-1'], []);

  // P0-1 regression: partitionHydratedBotRuns routes userPaused queued runs strictly to
  // pausedQueuedBySession (queue strip) and NEVER seeds them as active streaming runs.
  const registeredTargets: string[] = [];
  const partitioned = partitionHydratedBotRuns(
    'bot-1',
    normalized,
    undefined,
    null,
    (runId) => registeredTargets.push(runId),
    () => {},
    (status) => status === 'running' || status === 'queued' || status === 'preparing',
  );
  assert.equal(partitioned.seeded.length, 0);
  assert.deepEqual(partitioned.pausedQueuedBySession.get('sess-1'), [
    { runId: 'run-paused-1', text: 'Wait until I confirm', userPaused: true },
  ]);
  assert.deepEqual(registeredTargets, ['run-paused-1']);
});

test('buildBotSendResolutionMeta propagates queued and resolvedAttentionId flags accurately', () => {
  assert.deepEqual(buildBotSendResolutionMeta('sess-1', { sessionId: 'sess-1', queued: true }), {
    sessionId: 'sess-1',
    queued: true,
  });

  // Direct ask_user resolution never reports queued: true even if host echoes queued.
  assert.deepEqual(
    buildBotSendResolutionMeta('sess-1', {
      sessionId: 'sess-1',
      queued: true,
      resolvedAttentionId: 'att-ask-1',
    }),
    {
      sessionId: 'sess-1',
      resolvedAttentionId: 'att-ask-1',
    },
  );

  // Non-queued immediate start omits queued flag.
  assert.deepEqual(buildBotSendResolutionMeta('sess-1', { sessionId: 'sess-2', queued: false }), {
    sessionId: 'sess-2',
  });
});

test('prioritizeQueuedSessionRun keeps fallback item visible at the front of the queue without dropping it', () => {
  const initial = {
    s1: [
      { runId: 'q1', text: 'First queued' },
      { runId: 'q2', text: 'Second queued' },
      { runId: 'q3', text: 'Third queued' },
    ],
  };
  const prioritized = prioritizeQueuedSessionRun(initial, 's1', 'q3');
  assert.deepEqual(
    prioritized.s1.map((item) => item.runId),
    ['q3', 'q1', 'q2'],
  );
  // Already at head returns original reference unchanged.
  assert.equal(prioritizeQueuedSessionRun(prioritized, 's1', 'q3'), prioritized);
});

test('appendOptimisticSteeredMessage sets steered flag accurately and recordOptimisticSteeredInput deduplicates live steers', () => {
  const steeredList = appendOptimisticSteeredMessage([], {
    messageId: 'm-steer-1',
    requestId: 'req-steer-1',
    text: 'Check edge case',
    runId: 'run-live-1',
  });
  assert.equal(steeredList.length, 1);
  assert.equal(steeredList[0]?.steered, true);

  const normalStart = appendOptimisticSteeredMessage(steeredList, {
    messageId: 'm-normal-2',
    requestId: 'req-normal-2',
    text: 'Fresh turn',
    runId: 'run-live-2',
    steered: false,
  });
  assert.equal(normalStart.length, 2);
  assert.equal(normalStart[1]?.steered, undefined);

  // Optimistic live steeredInputs immediately populate activeRuns and deduplicate by ID.
  useRunStreamStore.getState().clearActiveRuns();
  useRunStreamStore.getState().syncRuns(
    {
      'run-live-1': {
        runId: 'run-live-1',
        status: 'running',
        text: 'Replying...',
        reasoningText: '',
        steps: [],
        lastSeq: 2,
        startedAt: 1_000,
      },
    },
    { 'run-live-1': { kind: 'bot', botId: 'bot-1', sessionId: 'sess-1' } },
  );
  useRunStreamStore.getState().recordOptimisticSteeredInput('run-live-1', {
    id: 'promote-run-live-1-abc',
    text: 'Check edge case',
    createdAt: 2_000,
  });
  // Authoritative run.steer arrival replaces matching optimistic entry in place without duplicating.
  useRunStreamStore.getState().recordOptimisticSteeredInput('run-live-1', {
    id: 'm-steer-1',
    text: 'Check edge case',
    createdAt: 2_001,
  });
  useRunStreamStore.getState().recordOptimisticSteeredInput('run-live-1', {
    id: 'local-steer-req-late',
    text: 'Check edge case',
    createdAt: 2_002,
  });
  const live = useRunStreamStore.getState().activeRuns['run-live-1'];
  assert.equal(live?.steeredInputs?.length, 1);
  assert.equal(live?.steeredInputs?.[0]?.id, 'm-steer-1');
  assert.equal(live?.steeredInputs?.[0]?.text, 'Check edge case');
  useRunStreamStore.getState().clearActiveRuns();
});
