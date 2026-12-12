import assert from 'node:assert/strict';
import test from 'node:test';
import type { Run } from '../../../../shared/host';
import { mapRemoteTopicEventToRendererDispatch } from '../../../../main/desktop/remote-event-router';
import {
  applyRemoteRunEventOverlay,
  applySettledOverlay,
  applyStatusOverlay,
  applyStepNoteOverlay,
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

test('remote run overlay tracks monotonic lastSeq, drops stale events, and trusts authoritative snapshots when caught up', () => {
  let overlays: Record<string, import('./createRemoteRunOverlay').RemoteRunDeltaOverlay> = {};

  // Advance overlay through multiple event types with monotonic seq numbers.
  overlays = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-seq',
    type: 'run.status',
    seq: 2,
    payload: { status: 'running' },
  });
  overlays = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-seq',
    type: 'run.reasoning',
    seq: 3,
    payload: { text: 'Plan: ' },
  });
  overlays = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-seq',
    type: 'run.delta',
    seq: 5,
    payload: { text: 'Hello world' },
  });
  assert.equal(overlays['run-seq']?.lastSeq, 5);
  assert.equal(overlays['run-seq']?.text, 'Hello world');
  assert.equal(overlays['run-seq']?.reasoning, 'Plan: ');

  // Out-of-order / duplicate events with seq <= lastSeq MUST be ignored (no duplicated delta text).
  const afterStaleDelta = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-seq',
    type: 'run.delta',
    seq: 5,
    payload: { text: 'Hello world' },
  });
  assert.equal(afterStaleDelta, overlays);
  const afterOlderReasoning = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-seq',
    type: 'run.reasoning',
    seq: 4,
    payload: { text: 'Stale thought' },
  });
  assert.equal(afterOlderReasoning, overlays);
  assert.equal(overlays['run-seq']?.text, 'Hello world');
  assert.equal(overlays['run-seq']?.reasoning, 'Plan: ');

  // When authoritative runs.list snapshot leaps ahead (item.lastSeq >= overlay.lastSeq),
  // mergeRemoteRunOverlay trusts authoritative item.text & item.reasoning directly without duplicating.
  const leaped = mergeRemoteRunOverlay(
    makeRun({
      id: 'run-seq',
      status: 'running',
      lastSeq: 9,
      text: 'Hello world! Completed paragraph.',
      reasoning: 'Plan: check tests and report.',
    }),
    overlays['run-seq'],
  );
  assert.equal(leaped.text, 'Hello world! Completed paragraph.');
  assert.equal(leaped.reasoning, 'Plan: check tests and report.');

  // Even when authoritative text diverges completely after a server-side reset at a higher seq,
  // authoritative text wins with zero mergeStreamText concatenation.
  const resetCaughtUp = mergeRemoteRunOverlay(
    makeRun({
      id: 'run-seq',
      status: 'running',
      lastSeq: 12,
      text: 'Fresh post-tool answer',
      reasoning: 'New reasoning',
    }),
    overlays['run-seq'],
  );
  assert.equal(resetCaughtUp.text, 'Fresh post-tool answer');
  assert.equal(resetCaughtUp.reasoning, 'New reasoning');

  // When overlay has a stepNote textReset ahead of an older polled snapshot (item.lastSeq < overlay.lastSeq),
  // preserve textReset so pre-tool item.text does not flash back.
  let resetOverlays = applyStepNoteOverlay(
    overlays,
    'run-seq',
    {
      resetText: true,
      note: { id: 'note-1', text: 'Hello world', createdAt: 100, afterStepCount: 0 },
    },
    10,
  );
  resetOverlays = applyRemoteRunEventOverlay(resetOverlays, {
    runId: 'run-seq',
    type: 'run.delta',
    seq: 11,
    payload: { text: 'Post-tool text' },
  });
  assert.equal(resetOverlays['run-seq']?.lastSeq, 11);

  const staleSnapshot = mergeRemoteRunOverlay(
    makeRun({
      id: 'run-seq',
      status: 'running',
      lastSeq: 6,
      text: 'Hello world',
    }),
    resetOverlays['run-seq'],
  );
  assert.equal(staleSnapshot.text, 'Post-tool text');
  assert.equal(staleSnapshot.stepNotes?.length, 1);

  // Once authoritative snapshot catches up past the stepNote seq, authoritative text wins.
  const caughtUpAfterReset = mergeRemoteRunOverlay(
    makeRun({
      id: 'run-seq',
      status: 'running',
      lastSeq: 14,
      text: 'Post-tool text with final line.',
      stepNotes: [{ id: 'note-1', text: 'Hello world', createdAt: 100, afterStepCount: 0 }],
    }),
    resetOverlays['run-seq'],
  );
  assert.equal(caughtUpAfterReset.text, 'Post-tool text with final line.');
});

test('mergeRemoteRunOverlay preserves unmatched stepNote textReset even when item.lastSeq >= overlay.lastSeq, and pruneSettledOverlays clears caught-up buffers without duplicating later deltas', () => {
  // 1. Unmatched stepNote textReset MUST NOT be suppressed by item.lastSeq >= overlay.lastSeq.
  let overlays = applyStepNoteOverlay(
    { 'run-reset': { text: 'Pre-tool chatter' } },
    'run-reset',
    {
      resetText: true,
      note: { id: 'note-unmatched', text: 'Pre-tool chatter', createdAt: 100, afterStepCount: 0 },
    },
    4,
  );
  overlays = {
    ...overlays,
    'run-reset': {
      ...overlays['run-reset'],
      text: 'Final post-tool reply.',
    },
  };
  const unmatchedAuthoritative = makeRun({
    id: 'run-reset',
    status: 'running',
    lastSeq: 4,
    text: 'Pre-tool chatter',
    stepNotes: undefined,
  });
  const mergedUnmatched = mergeRemoteRunOverlay(unmatchedAuthoritative, overlays['run-reset']);
  assert.equal(mergedUnmatched.text, 'Final post-tool reply.');
  assert.equal(mergedUnmatched.stepNotes?.length, 1);

  // pruneSettledOverlays MUST retain text & textReset while authoritative.stepNotes has not caught up.
  const prunedWhileUnmatched = pruneSettledOverlays(overlays, [unmatchedAuthoritative]);
  assert.equal(prunedWhileUnmatched, overlays);
  assert.equal(prunedWhileUnmatched['run-reset']?.text, 'Final post-tool reply.');
  assert.equal(prunedWhileUnmatched['run-reset']?.textReset, true);

  // 2. Once authoritative catches up on both lastSeq and stepNotes, pruneSettledOverlays clears
  // text/reasoning/textReset while preserving lastSeq and structured fields.
  const richOverlays: Record<string, import('./createRemoteRunOverlay').RemoteRunDeltaOverlay> = {
    'run-reset': {
      ...overlays['run-reset'],
      reasoning: 'Old reasoning',
      steps: [{ id: 'st-1', kind: 'tool', name: 'read_file', label: 'Read', status: 'confirmed', startedAt: 10 }],
      steeredInputs: [{ id: 'steer-1', text: 'Focus on tests', createdAt: 20 }],
    },
  };
  const caughtUpAuthoritative = makeRun({
    id: 'run-reset',
    status: 'running',
    lastSeq: 4,
    text: 'Final post-tool reply.',
    reasoning: 'Old reasoning',
    stepNotes: [{ id: 'note-unmatched', text: 'Pre-tool chatter', createdAt: 100, afterStepCount: 0 }],
  });
  const prunedCaughtUp = pruneSettledOverlays(richOverlays, [caughtUpAuthoritative]);
  assert.notEqual(prunedCaughtUp, richOverlays);
  assert.equal(prunedCaughtUp['run-reset']?.text, undefined);
  assert.equal(prunedCaughtUp['run-reset']?.reasoning, undefined);
  assert.equal(prunedCaughtUp['run-reset']?.textReset, undefined);
  assert.equal(prunedCaughtUp['run-reset']?.lastSeq, 4);
  assert.equal(prunedCaughtUp['run-reset']?.steps?.length, 1);
  assert.equal(prunedCaughtUp['run-reset']?.stepNotes?.length, 1);
  assert.equal(prunedCaughtUp['run-reset']?.steeredInputs?.length, 1);

  // Re-running pruneSettledOverlays with already-cleared buffers is a referential no-op.
  assert.equal(pruneSettledOverlays(prunedCaughtUp, [caughtUpAuthoritative]), prunedCaughtUp);

  // 3. When the next run.delta arrives after pruning, it appends cleanly onto authoritative text
  // without re-concatenating old buffered overlay text.
  const afterNextDelta = applyRemoteRunEventOverlay(prunedCaughtUp, {
    runId: 'run-reset',
    type: 'run.delta',
    seq: 5,
    payload: { text: ' Next sentence.' },
  });
  assert.equal(afterNextDelta['run-reset']?.text, ' Next sentence.');
  assert.equal(afterNextDelta['run-reset']?.lastSeq, 5);

  const mergedNext = mergeRemoteRunOverlay(caughtUpAuthoritative, afterNextDelta['run-reset']);
  assert.equal(mergedNext.text, 'Final post-tool reply. Next sentence.');
});

test('parseOverlayStep maps tool summary to step.summary without leaking it into step.error', () => {
  let overlays: Record<string, import('./createRemoteRunOverlay').RemoteRunDeltaOverlay> = {};
  overlays = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-tool',
    type: 'run.step',
    seq: 1,
    payload: {
      stepId: 'step-notion',
      name: 'mcp__notion__notion-update-page',
      label: 'Notion · notion-update-page',
      status: 'running',
      summary: '{"command":"insert_content","content":"Hello"}',
    },
  });
  const runningStep = overlays['run-tool']?.steps?.[0];
  assert.equal(runningStep?.summary, '{"command":"insert_content","content":"Hello"}');
  assert.equal(runningStep?.error, undefined);

  overlays = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-tool',
    type: 'run.step',
    seq: 2,
    payload: {
      stepId: 'step-notion',
      name: 'mcp__notion__notion-update-page',
      label: 'Notion · notion-update-page',
      status: 'confirmed',
      summary: '{"command":"insert_content","content":"Hello"}',
      endedAt: 2_000,
    },
  });
  const confirmedStep = overlays['run-tool']?.steps?.[0];
  assert.equal(confirmedStep?.status, 'confirmed');
  assert.equal(confirmedStep?.summary, '{"command":"insert_content","content":"Hello"}');
  assert.equal(confirmedStep?.error, undefined);

  // Explicit tool error is still preserved alongside errorDetail when failed.
  overlays = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-tool',
    type: 'run.step',
    seq: 3,
    payload: {
      stepId: 'step-fail',
      name: 'schedule_create',
      label: 'Create schedule',
      status: 'failed',
      summary: '{"frequency":"daily"}',
      error: 'MISSING_SCHEDULE_INSTRUCTION',
      errorDetail: 'instruction',
    },
  });
  const failedStep = overlays['run-tool']?.steps?.[1];
  assert.equal(failedStep?.status, 'failed');
  assert.equal(failedStep?.summary, '{"frequency":"daily"}');
  assert.equal(failedStep?.error, 'MISSING_SCHEDULE_INSTRUCTION');
  assert.equal(failedStep?.errorDetail, 'instruction');
});
