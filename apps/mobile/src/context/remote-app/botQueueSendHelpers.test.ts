import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeSteerDeliveryResult } from '../../features/bots/durableOutbox';
import {
  removeQueuedSessionRun,
  resolveQueuedSendLabel,
  shouldQueueBotSendOptimistically,
  shouldTreatSteerFallbackAsQueued,
  upsertQueuedSessionRun,
} from './botQueueSendHelpers';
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
