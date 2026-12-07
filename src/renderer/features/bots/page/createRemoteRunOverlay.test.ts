import assert from 'node:assert/strict';
import test from 'node:test';
import type { Run } from '../../../../shared/host';
import { mapRemoteTopicEventToRendererDispatch } from '../../../../main/desktop/remote-event-router';
import {
  applySettledOverlay,
  applyStatusOverlay,
  mergeRemoteRunOverlay,
  pruneSettledOverlays,
  SETTLED_OVERLAY_GRACE_MS,
} from './createRemoteRunOverlay';

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run-1',
    status: 'running',
    text: '',
    ...overrides,
  } as Run;
}

test('mergeRemoteRunOverlay handles cumulative, contained, overlapping, and disjoint deltas cleanly', () => {
  // Cumulative overlay superset replaces older polled snapshot
  assert.equal(mergeRemoteRunOverlay(makeRun({ text: 'Hello ' }), { text: 'Hello world' }).text, 'Hello world');

  // Polled snapshot already contains an earlier prefix or suffix delta (no duplication)
  assert.equal(mergeRemoteRunOverlay(makeRun({ text: 'Hello world' }), { text: 'Hello ' }).text, 'Hello world');
  assert.equal(mergeRemoteRunOverlay(makeRun({ text: 'Hello world' }), { text: 'world' }).text, 'Hello world');

  // Suffix-prefix overlap merges cleanly without repeating overlapping text
  assert.equal(mergeRemoteRunOverlay(makeRun({ text: 'Hello world' }), { text: 'world!' }).text, 'Hello world!');

  // Disjoint suffix appends cleanly, including single-character repeated letters
  assert.equal(mergeRemoteRunOverlay(makeRun({ text: 'Hello ' }), { text: 'world' }).text, 'Hello world');
  assert.equal(mergeRemoteRunOverlay(makeRun({ text: 'Hel' }), { text: 'lo' }).text, 'Hello');

  // Status and reasoning overlay apply together
  const merged = mergeRemoteRunOverlay(makeRun({ text: 'Ans', reasoning: 'Step 1 ' }), {
    text: 'wer',
    reasoning: 'Step 1 -> Step 2',
    status: 'waiting_approval',
  });
  assert.equal(merged.text, 'Answer');
  assert.equal(merged.reasoning, 'Step 1 -> Step 2');
  assert.equal(merged.status, 'waiting_approval');
});

test('mergeRemoteRunOverlay merges steps, dag stepResults, steeredInputs, and ignores invalid tool statuses', () => {
  const base = makeRun({
    status: 'running',
    steps: [{ id: 'st-1', kind: 'tool', name: 'read_file', label: 'Read a.ts', status: 'running', startedAt: 10 }],
  });

  // Invalid status such as tool step 'confirmed' MUST NOT clobber active Run status!
  const withBogusStatus = mergeRemoteRunOverlay(base, {
    status: 'confirmed' as unknown as Run['status'],
    steps: [
      {
        id: 'st-1',
        kind: 'tool',
        name: 'read_file',
        label: 'Read a.ts',
        status: 'confirmed',
        startedAt: 10,
        endedAt: 20,
      },
      { id: 'st-2', kind: 'tool', name: 'search', label: 'Search repo', status: 'running', startedAt: 21 },
    ],
    stepResults: {
      node1: { status: 'succeeded', required: true, startedAt: 10, endedAt: 20 },
    },
    steeredInputs: [{ id: 'm-steer', text: 'Keep it brief', createdAt: 25 }],
  });

  assert.equal(withBogusStatus.status, 'running');
  assert.equal(withBogusStatus.steps?.length, 2);
  assert.equal(withBogusStatus.steps?.[0]?.status, 'confirmed');
  assert.equal(withBogusStatus.steps?.[1]?.id, 'st-2');
  assert.equal((withBogusStatus.result?.stepResults as Record<string, { status: string }>)?.node1?.status, 'succeeded');
  assert.equal(withBogusStatus.steeredInputs?.[0]?.text, 'Keep it brief');

  // Remote event router routes run.steer to runtime and includes group scopes on run.settled.
  const steerDispatch = mapRemoteTopicEventToRendererDispatch('host-1', {
    topic: 'run:r1',
    seq: 5,
    type: 'run.steer',
    payload: { runId: 'r1', text: 'Pivot' },
  });
  assert.equal(steerDispatch.runtime?.type, 'run.steer');
  assert.equal(steerDispatch.scopes, undefined);

  const settledDispatch = mapRemoteTopicEventToRendererDispatch('host-1', {
    topic: 'run:r1',
    seq: 6,
    type: 'run.settled',
    payload: { runId: 'r1' },
  });
  assert.ok(settledDispatch.scopes?.includes('group_sessions'));
  assert.ok(settledDispatch.scopes?.includes('group_messages'));
  assert.ok(settledDispatch.scopes?.includes('group_rounds'));
});

test('applySettledOverlay and pruneSettledOverlays prevent high-latency visual flash until authoritative runs catch up or grace window expires', () => {
  const initial = {
    'run-1': { text: 'Full streamed answer', status: 'running' as const },
  };
  const settled = applySettledOverlay(initial, 'run-1', { runId: 'run-1', status: 'succeeded' }, 1_000);
  assert.equal(settled['run-1']?.text, 'Full streamed answer');
  assert.equal(settled['run-1']?.status, 'succeeded');
  assert.equal(settled['run-1']?.settledAt, 1_000);

  // While authoritative run list still shows stale 'running', overlay MUST be retained so UI does not flash blank.
  const whileStale = pruneSettledOverlays(settled, [makeRun({ id: 'run-1', status: 'running', text: '' })], 1_500);
  assert.equal(whileStale, settled);
  const mergedWhileStale = mergeRemoteRunOverlay(
    makeRun({ id: 'run-1', status: 'running', text: '' }),
    whileStale['run-1'],
  );
  assert.equal(mergedWhileStale.text, 'Full streamed answer');
  assert.equal(mergedWhileStale.status, 'succeeded');

  // Once authoritative list catches up to terminal status, overlay is pruned immediately.
  const afterCatchUp = pruneSettledOverlays(
    settled,
    [makeRun({ id: 'run-1', status: 'succeeded', text: 'Full streamed answer' })],
    1_600,
  );
  assert.equal(afterCatchUp['run-1'], undefined);

  // If authoritative list never updates, overlay is cleaned up once grace window elapses.
  const afterGrace = pruneSettledOverlays(
    settled,
    [makeRun({ id: 'run-1', status: 'running', text: '' })],
    1_000 + SETTLED_OVERLAY_GRACE_MS,
  );
  assert.equal(afterGrace['run-1'], undefined);
});

test('pruneSettledOverlays drops unsettled overlays on authoritative terminal state and ignores late non-terminal regressions', () => {
  // Missed run.settled during reconnect: overlay has no settledAt and stale status='running'.
  const unsettledRunning = {
    'run-1': { text: 'Streamed partial', status: 'running' as const },
    'run-2': { text: 'Still active', status: 'running' as const },
  };

  // Authoritative terminal status must NOT be regressed back to 'running' by mergeRemoteRunOverlay.
  const mergedSucceeded = mergeRemoteRunOverlay(
    makeRun({ id: 'run-1', status: 'succeeded', text: 'Final answer' }),
    unsettledRunning['run-1'],
  );
  assert.equal(mergedSucceeded.status, 'succeeded');

  const mergedFailed = mergeRemoteRunOverlay(makeRun({ id: 'run-1', status: 'failed', text: '' }), {
    status: 'dispatching' as const,
  });
  assert.equal(mergedFailed.status, 'failed');

  // pruneSettledOverlays must immediately drop 'run-1' once authoritative status is terminal,
  // even though settledAt was never set, while retaining still-active 'run-2'.
  const pruned = pruneSettledOverlays(unsettledRunning, [
    makeRun({ id: 'run-1', status: 'succeeded', text: 'Final answer' }),
    makeRun({ id: 'run-2', status: 'running', text: 'Still active' }),
  ]);
  assert.equal(pruned['run-1'], undefined);
  assert.ok(pruned['run-2']);

  // Out-of-order late `run.status: running` must NOT overwrite a settled overlay or terminal authoritative run.
  const settledOverlay = applySettledOverlay(
    { 'run-3': { text: 'Done', status: 'running' as const } },
    'run-3',
    { runId: 'run-3', status: 'succeeded' },
    2_000,
  );
  const afterLateRunning = applyStatusOverlay(settledOverlay, 'run-3', 'running');
  assert.equal(afterLateRunning, settledOverlay);
  assert.equal(afterLateRunning['run-3']?.status, 'succeeded');

  const afterTerminalAuth = applyStatusOverlay({}, 'run-4', 'preparing', 'failed');
  assert.deepEqual(afterTerminalAuth, {});

  // Valid non-terminal status update still applies while run is active.
  const activeUpdated = applyStatusOverlay({}, 'run-5', 'waiting_approval', 'running');
  assert.equal(activeUpdated['run-5']?.status, 'waiting_approval');
});
