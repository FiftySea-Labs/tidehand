import assert from 'node:assert/strict';
import test from 'node:test';
import type { Run } from '../../../../shared/host';
import { mapRemoteTopicEventToRendererDispatch } from '../../../../main/desktop/remote-event-router';
import {
  applyCatchUpEventsToOverlay,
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

test('mergeRemoteRunOverlay reconciles sequenced and disjoint deltas without fuzzy overlap guessing', () => {
  // Authoritative snapshot already caught up to overlay lastSeq trusts snapshot directly (no duplication)
  assert.equal(
    mergeRemoteRunOverlay(makeRun({ text: 'Hello world', lastSeq: 5 }), { text: 'Hello ', lastSeq: 3 }).text,
    'Hello world',
  );
  assert.equal(
    mergeRemoteRunOverlay(makeRun({ text: 'Hello world', lastSeq: 5 }), { text: 'world', lastSeq: 5 }).text,
    'Hello world',
  );

  // Strictly-after sequenced delta appends cleanly
  assert.equal(
    mergeRemoteRunOverlay(makeRun({ text: 'Hello world', lastSeq: 5 }), {
      text: '!',
      textFromSeq: 6,
      textLastSeq: 6,
      lastSeq: 6,
    }).text,
    'Hello world!',
  );

  // Disjoint unsequenced suffix appends cleanly, including single-character repeated letters
  assert.equal(mergeRemoteRunOverlay(makeRun({ text: 'Hello ' }), { text: 'world' }).text, 'Hello world');
  assert.equal(mergeRemoteRunOverlay(makeRun({ text: 'Hel' }), { text: 'lo' }).text, 'Hello');

  // Status and reasoning delta overlay apply together
  const merged = mergeRemoteRunOverlay(makeRun({ text: 'Ans', reasoning: 'Step 1 ', lastSeq: 2 }), {
    text: 'wer',
    textFromSeq: 3,
    textLastSeq: 4,
    reasoning: '-> Step 2',
    reasoningFromSeq: 3,
    reasoningLastSeq: 4,
    lastSeq: 4,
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

test('mergeRemoteRunOverlay preserves repeated suffix deltas without fuzzy suffix truncation', () => {
  // 1. Repeated blank-line suffix (`base = "foo\n\n"`, `delta = "\n\n"`) must append, never drop.
  let overlays: Record<string, import('./createRemoteRunOverlay').RemoteRunDeltaOverlay> = {};
  overlays = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-repeat-nl',
    type: 'run.delta',
    seq: 3,
    payload: { text: '\n\n', fromSeq: 3 },
  });
  assert.equal(
    mergeRemoteRunOverlay(makeRun({ id: 'run-repeat-nl', text: 'foo\n\n', lastSeq: 2 }), overlays['run-repeat-nl'])
      .text,
    'foo\n\n\n\n',
  );

  // 2. Repeated numeric suffix (`base = "100"`, `delta = "000"`) must append full delta ("100000"), never truncate overlap.
  overlays = applyRemoteRunEventOverlay(
    {},
    {
      runId: 'run-repeat-num',
      type: 'run.delta',
      seq: 3,
      payload: { text: '000', fromSeq: 3 },
    },
  );
  assert.equal(
    mergeRemoteRunOverlay(makeRun({ id: 'run-repeat-num', text: '100', lastSeq: 2 }), overlays['run-repeat-num']).text,
    '100000',
  );

  // 3. Repeated markdown rule/delimiter (`base = "---"`, `delta = "---"`) must append full delta ("------").
  overlays = applyRemoteRunEventOverlay(
    {},
    {
      runId: 'run-repeat-dash',
      type: 'run.delta',
      seq: 3,
      payload: { text: '---', fromSeq: 3 },
    },
  );
  assert.equal(
    mergeRemoteRunOverlay(makeRun({ id: 'run-repeat-dash', text: '---', lastSeq: 2 }), overlays['run-repeat-dash'])
      .text,
    '------',
  );

  // 4. Reasoning deltas with repeated suffixes must also reconcile without fuzzy truncation.
  overlays = applyRemoteRunEventOverlay(
    {},
    {
      runId: 'run-repeat-reason',
      type: 'run.reasoning',
      seq: 4,
      payload: { text: '...', fromSeq: 4 },
    },
  );
  assert.equal(
    mergeRemoteRunOverlay(
      makeRun({ id: 'run-repeat-reason', reasoning: '...', lastSeq: 3 }),
      overlays['run-repeat-reason'],
    ).reasoning,
    '......',
  );
});

test('remote run overlay reconciles exact [fromSeq, lastSeq] ranges and triggers catch-up on partial overlap without corrupting text', () => {
  // 1. Multi-delta buffer [4..6] when snapshot advances mid-range to lastSeq=5:
  // compact [textFromSeq, textLastSeq] detects the straddle, refuses fuzzy merge, triggers catch-up from 5,
  // and heals exact repeated blank lines ("\n\n") cleanly.
  let overlays: Record<string, import('./createRemoteRunOverlay').RemoteRunDeltaOverlay> = {};
  overlays = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-buf',
    type: 'run.delta',
    seq: 5,
    payload: { text: '\n\n', fromSeq: 4 },
  });
  overlays = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-buf',
    type: 'run.delta',
    seq: 6,
    payload: { text: '\n\n', fromSeq: 6 },
  });
  assert.equal(overlays['run-buf']?.textFromSeq, 4);
  assert.equal(overlays['run-buf']?.textLastSeq, 6);
  const bufSnapshot = makeRun({ id: 'run-buf', text: 'foo\n\n', lastSeq: 5 });
  assert.equal(mergeRemoteRunOverlay(bufSnapshot, overlays['run-buf']).text, 'foo\n\n');
  const bufPruned = pruneSettledOverlays(overlays, [bufSnapshot]);
  assert.equal(bufPruned['run-buf']?.needsCatchUp, true);
  assert.equal(bufPruned['run-buf']?.lastSeq, 5);
  assert.equal(bufPruned['run-buf']?.catchUpTargetSeq, 6);
  assert.equal(bufPruned['run-buf']?.text, undefined);
  // Repeating prune with the same snapshot is a referential no-op.
  assert.equal(pruneSettledOverlays(bufPruned, [bufSnapshot]), bufPruned);
  const bufHealed = applyCatchUpEventsToOverlay(bufPruned, 'run-buf', [
    { seq: 6, type: 'delta', payload: { text: '\n\n' } },
  ]);
  assert.equal(bufHealed['run-buf']?.needsCatchUp, undefined);
  assert.equal(bufHealed['run-buf']?.textFromSeq, 6);
  assert.equal(bufHealed['run-buf']?.textLastSeq, 6);
  assert.equal(mergeRemoteRunOverlay(bufSnapshot, bufHealed['run-buf']).text, 'foo\n\n\n\n');

  // 2. Partial overlap against existing overlay cursor (`fromSeq <= cur.lastSeq < seq`):
  // must NOT append corrupt overlapping text and must flag catch-up.
  const catchUpRuns: string[] = [];
  let overlapOverlays: Record<string, import('./createRemoteRunOverlay').RemoteRunDeltaOverlay> = {};
  overlapOverlays = applyRemoteRunEventOverlay(overlapOverlays, {
    runId: 'run-overlap',
    type: 'run.delta',
    seq: 5,
    payload: { text: 'Hello', fromSeq: 4 },
  });
  overlapOverlays = applyRemoteRunEventOverlay(overlapOverlays, {
    runId: 'run-overlap',
    type: 'run.delta',
    seq: 7,
    payload: { text: 'lo world', fromSeq: 5 },
    onCatchUpNeeded: (runId: string) => catchUpRuns.push(runId),
  });
  assert.deepEqual(catchUpRuns, ['run-overlap']);
  assert.equal(overlapOverlays['run-overlap']?.text, 'Hello');
  assert.equal(overlapOverlays['run-overlap']?.lastSeq, 5);
  assert.equal(overlapOverlays['run-overlap']?.needsCatchUp, true);
  assert.equal(overlapOverlays['run-overlap']?.catchUpTargetSeq, 7);

  // Subsequent live delta while catch-up is pending is held cleanly (no mid-stream gap) and bumps target seq.
  overlapOverlays = applyRemoteRunEventOverlay(overlapOverlays, {
    runId: 'run-overlap',
    type: 'run.delta',
    seq: 8,
    payload: { text: '!', fromSeq: 8 },
    onCatchUpNeeded: (runId: string) => catchUpRuns.push(runId),
  });
  assert.equal(overlapOverlays['run-overlap']?.text, 'Hello');
  assert.equal(overlapOverlays['run-overlap']?.catchUpTargetSeq, 8);

  // Replaying exact un-coalesced `runs.events` records heals the stream and clears needsCatchUp.
  overlapOverlays = applyCatchUpEventsToOverlay(overlapOverlays, 'run-overlap', [
    { seq: 6, type: 'delta', payload: { text: ' wo' } },
    { seq: 7, type: 'delta', payload: { text: 'rld' } },
    { seq: 8, type: 'delta', payload: { text: '!' } },
  ]);
  assert.equal(overlapOverlays['run-overlap']?.needsCatchUp, undefined);
  assert.equal(overlapOverlays['run-overlap']?.catchUpTargetSeq, undefined);
  assert.equal(overlapOverlays['run-overlap']?.lastSeq, 8);
  assert.equal(
    mergeRemoteRunOverlay(makeRun({ id: 'run-overlap', text: '', lastSeq: 3 }), overlapOverlays['run-overlap']).text,
    'Hello world!',
  );

  // 3. Partial overlap against authoritative snapshot cursor (`fromSeq <= item.lastSeq < seq`):
  // coalesced delta [4..7] straddles snapshot lastSeq=5 -> triggers catch-up and does NOT corrupt text.
  const authCatchUpRuns: string[] = [];
  let authOverlap: Record<string, import('./createRemoteRunOverlay').RemoteRunDeltaOverlay> = {};
  authOverlap = applyRemoteRunEventOverlay(authOverlap, {
    runId: 'run-auth-overlap',
    type: 'run.delta',
    seq: 7,
    payload: { text: '000999', fromSeq: 4 },
    authoritativeLastSeq: 5,
    onCatchUpNeeded: (runId) => authCatchUpRuns.push(runId),
  });
  assert.deepEqual(authCatchUpRuns, ['run-auth-overlap']);
  assert.equal(authOverlap['run-auth-overlap']?.needsCatchUp, true);
  assert.equal(
    mergeRemoteRunOverlay(makeRun({ id: 'run-auth-overlap', text: '100', lastSeq: 5 }), authOverlap['run-auth-overlap'])
      .text,
    '100',
  );

  // 4. Buffered coalesced delta [4..7] when polled snapshot lands mid-range at lastSeq=5:
  // mergeRemoteRunOverlay refuses fuzzy merge, and pruneSettledOverlays marks needsCatchUp from seq=5.
  let snapshotOverlap: Record<string, import('./createRemoteRunOverlay').RemoteRunDeltaOverlay> = {};
  snapshotOverlap = applyRemoteRunEventOverlay(snapshotOverlap, {
    runId: 'run-snap-overlap',
    type: 'run.delta',
    seq: 7,
    payload: { text: '000999', fromSeq: 4 },
  });
  const midSnapshot = makeRun({ id: 'run-snap-overlap', text: '100', lastSeq: 5 });
  assert.equal(mergeRemoteRunOverlay(midSnapshot, snapshotOverlap['run-snap-overlap']).text, '100');

  const prunedStraddle = pruneSettledOverlays(snapshotOverlap, [midSnapshot]);
  assert.equal(prunedStraddle['run-snap-overlap']?.needsCatchUp, true);
  assert.equal(prunedStraddle['run-snap-overlap']?.lastSeq, 5);
  assert.equal(prunedStraddle['run-snap-overlap']?.catchUpTargetSeq, 7);
  assert.equal(prunedStraddle['run-snap-overlap']?.text, undefined);
  assert.equal(prunedStraddle['run-snap-overlap']?.textFromSeq, undefined);
  assert.equal(prunedStraddle['run-snap-overlap']?.textLastSeq, undefined);

  // Replaying exact un-coalesced events after seq 5 heals cleanly without dropping repeated digits.
  const healed = applyCatchUpEventsToOverlay(prunedStraddle, 'run-snap-overlap', [
    { seq: 6, type: 'delta', payload: { text: '00' } },
    { seq: 7, type: 'delta', payload: { text: '999' } },
  ]);
  assert.equal(healed['run-snap-overlap']?.needsCatchUp, undefined);
  assert.equal(mergeRemoteRunOverlay(midSnapshot, healed['run-snap-overlap']).text, '10000999');
});

test('non-delta live events arriving during catch-up never advance lastSeq or clear needsCatchUp', () => {
  const catchUpCalls: string[] = [];
  let overlays: Record<string, import('./createRemoteRunOverlay').RemoteRunDeltaOverlay> = {};

  // Initial delta establishes seq 5, then a partial overlap at [5..7] puts overlay into catch-up mode.
  overlays = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-hold',
    type: 'run.delta',
    seq: 5,
    payload: { text: 'Hello', fromSeq: 4 },
  });
  overlays = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-hold',
    type: 'run.delta',
    seq: 7,
    payload: { text: 'lo world', fromSeq: 5 },
    onCatchUpNeeded: (id) => catchUpCalls.push(id),
  });
  assert.equal(overlays['run-hold']?.lastSeq, 5);
  assert.equal(overlays['run-hold']?.needsCatchUp, true);
  assert.equal(overlays['run-hold']?.catchUpTargetSeq, 7);

  // Live non-delta events (`run.status`, `run.step`, `run.stepNote`, `run.uiBlock`, `run.steer`)
  // MUST NOT advance `lastSeq` or clear `needsCatchUp` — only bump `catchUpTargetSeq`.
  overlays = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-hold',
    type: 'run.status',
    seq: 8,
    payload: { status: 'waiting_approval' },
    onCatchUpNeeded: (id) => catchUpCalls.push(id),
  });
  assert.equal(overlays['run-hold']?.lastSeq, 5);
  assert.equal(overlays['run-hold']?.needsCatchUp, true);
  assert.equal(overlays['run-hold']?.catchUpTargetSeq, 8);
  assert.equal(overlays['run-hold']?.status, undefined);

  overlays = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-hold',
    type: 'run.step',
    seq: 9,
    payload: { stepId: 'st-9', label: 'Search', status: 'running' },
    onCatchUpNeeded: (id) => catchUpCalls.push(id),
  });
  assert.equal(overlays['run-hold']?.lastSeq, 5);
  assert.equal(overlays['run-hold']?.needsCatchUp, true);
  assert.equal(overlays['run-hold']?.catchUpTargetSeq, 9);
  assert.equal(overlays['run-hold']?.steps, undefined);

  overlays = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-hold',
    type: 'run.stepNote',
    seq: 10,
    payload: { resetText: true, note: { id: 'note-10', text: 'Working', createdAt: 10, afterStepCount: 1 } },
    onCatchUpNeeded: (id) => catchUpCalls.push(id),
  });
  assert.equal(overlays['run-hold']?.lastSeq, 5);
  assert.equal(overlays['run-hold']?.needsCatchUp, true);
  assert.equal(overlays['run-hold']?.catchUpTargetSeq, 10);
  assert.equal(overlays['run-hold']?.textReset, undefined);

  // Direct calls to applyStatusOverlay / applyStepNoteOverlay without catch-up flag also hold cleanly.
  const directStatus = applyStatusOverlay(overlays, 'run-hold', 'running', 'running', 11);
  assert.equal(directStatus['run-hold']?.lastSeq, 5);
  assert.equal(directStatus['run-hold']?.needsCatchUp, true);
  assert.equal(directStatus['run-hold']?.catchUpTargetSeq, 11);

  const directNote = applyStepNoteOverlay(
    directStatus,
    'run-hold',
    { resetText: true, note: { id: 'note-12', text: 'Skip', createdAt: 12, afterStepCount: 1 } },
    12,
  );
  assert.equal(directNote['run-hold']?.lastSeq, 5);
  assert.equal(directNote['run-hold']?.needsCatchUp, true);
  assert.equal(directNote['run-hold']?.catchUpTargetSeq, 12);
  assert.equal(catchUpCalls.length, 4);

  // Subsequent catch-up replay from seq 5 delivers ALL missing text and non-delta events in order.
  const healed = applyCatchUpEventsToOverlay(overlays, 'run-hold', [
    { seq: 6, type: 'delta', payload: { text: ' wo' } },
    { seq: 7, type: 'delta', payload: { text: 'rld' } },
    { seq: 8, type: 'waiting', payload: { status: 'waiting_approval' } },
    { seq: 9, type: 'step', payload: { stepId: 'st-9', label: 'Search', status: 'running' } },
    { seq: 10, type: 'delta', payload: { text: '!' } },
  ]);
  assert.equal(healed['run-hold']?.needsCatchUp, undefined);
  assert.equal(healed['run-hold']?.catchUpTargetSeq, undefined);
  assert.equal(healed['run-hold']?.lastSeq, 10);
  assert.equal(healed['run-hold']?.status, 'waiting_approval');
  assert.equal(healed['run-hold']?.steps?.length, 1);
  assert.equal(
    mergeRemoteRunOverlay(makeRun({ id: 'run-hold', text: '', lastSeq: 3 }), healed['run-hold']).text,
    'Hello world!',
  );
});

test('pruneSettledOverlays clears textReset residue once authoritative snapshot includes matching stepNote', () => {
  let overlays: Record<string, import('./createRemoteRunOverlay').RemoteRunDeltaOverlay> = {};
  overlays = applyStepNoteOverlay(
    overlays,
    'run-reset-clear',
    {
      resetText: true,
      note: { id: 'note-matched', text: 'Pre-tool thought', createdAt: 100, afterStepCount: 0 },
    },
    10,
  );
  overlays = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-reset-clear',
    type: 'run.delta',
    seq: 11,
    payload: { text: 'Post-tool answer', fromSeq: 11 },
  });
  assert.equal(overlays['run-reset-clear']?.textReset, true);
  assert.equal(overlays['run-reset-clear']?.textFromSeq, 11);
  assert.equal(overlays['run-reset-clear']?.textLastSeq, 11);

  // Authoritative snapshot includes `note-matched` at lastSeq=10 (still behind post-reset delta seq=11):
  // pruneSettledOverlays MUST clear `textReset` residue while preserving strictly-after post-reset text [11..11].
  const matchedSnapshot = makeRun({
    id: 'run-reset-clear',
    status: 'running',
    lastSeq: 10,
    text: '',
    stepNotes: [{ id: 'note-matched', text: 'Pre-tool thought', createdAt: 100, afterStepCount: 0 }],
  });
  const pruned = pruneSettledOverlays(overlays, [matchedSnapshot]);
  assert.notEqual(pruned, overlays);
  assert.equal(pruned['run-reset-clear']?.textReset, undefined);
  assert.equal(pruned['run-reset-clear']?.text, 'Post-tool answer');
  assert.equal(pruned['run-reset-clear']?.textFromSeq, 11);
  assert.equal(pruned['run-reset-clear']?.textLastSeq, 11);
  assert.equal(mergeRemoteRunOverlay(matchedSnapshot, pruned['run-reset-clear']).text, 'Post-tool answer');

  // Re-pruning with same snapshot is a referential no-op.
  assert.equal(pruneSettledOverlays(pruned, [matchedSnapshot]), pruned);

  // With textReset cleared, authoritativeLastSeq dedup is active again for stale or overlapping deltas.
  const staleAfterClear = applyRemoteRunEventOverlay(pruned, {
    runId: 'run-reset-clear',
    type: 'run.delta',
    seq: 10,
    payload: { text: 'stale', fromSeq: 10 },
    authoritativeLastSeq: 10,
  });
  assert.equal(staleAfterClear, pruned);

  // When snapshot straddles a post-reset delta range [11..13] at authSeq=12 (with matching stepNote),
  // pruneSettledOverlays clears both the straddled text buffer AND textReset residue.
  let straddleAfterReset = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-reset-clear',
    type: 'run.delta',
    seq: 13,
    payload: { text: ' more', fromSeq: 12 },
  });
  const midMatchedSnapshot = makeRun({
    id: 'run-reset-clear',
    status: 'running',
    lastSeq: 12,
    text: 'Post-tool answer ',
    stepNotes: [{ id: 'note-matched', text: 'Pre-tool thought', createdAt: 100, afterStepCount: 0 }],
  });
  straddleAfterReset = pruneSettledOverlays(straddleAfterReset, [midMatchedSnapshot]);
  assert.equal(straddleAfterReset['run-reset-clear']?.textReset, undefined);
  assert.equal(straddleAfterReset['run-reset-clear']?.text, undefined);
  assert.equal(straddleAfterReset['run-reset-clear']?.needsCatchUp, true);
  assert.equal(straddleAfterReset['run-reset-clear']?.lastSeq, 12);
  assert.equal(straddleAfterReset['run-reset-clear']?.catchUpTargetSeq, 13);
});

test('applyCatchUpEventsToOverlay derives default run status for raw lifecycle events missing payload.status', () => {
  let overlays: Record<string, import('./createRemoteRunOverlay').RemoteRunDeltaOverlay> = {
    'run-status-catchup': { lastSeq: 1, needsCatchUp: true, catchUpTargetSeq: 6 },
  };

  overlays = applyCatchUpEventsToOverlay(overlays, 'run-status-catchup', [{ seq: 2, type: 'preparing', payload: {} }]);
  assert.equal(overlays['run-status-catchup']?.status, 'preparing');

  overlays = applyCatchUpEventsToOverlay(overlays, 'run-status-catchup', [{ seq: 3, type: 'started', payload: {} }]);
  assert.equal(overlays['run-status-catchup']?.status, 'running');

  overlays = applyCatchUpEventsToOverlay(overlays, 'run-status-catchup', [{ seq: 4, type: 'waiting', payload: {} }]);
  assert.equal(overlays['run-status-catchup']?.status, 'waiting_approval');

  overlays = applyCatchUpEventsToOverlay(overlays, 'run-status-catchup', [{ seq: 5, type: 'resumed', payload: {} }]);
  assert.equal(overlays['run-status-catchup']?.status, 'running');

  overlays = applyCatchUpEventsToOverlay(overlays, 'run-status-catchup', [{ seq: 6, type: 'cancelling', payload: {} }]);
  assert.equal(overlays['run-status-catchup']?.status, 'cancelling');
  assert.equal(overlays['run-status-catchup']?.needsCatchUp, undefined);

  // Explicit payload.status (e.g., waiting_input) is preserved over the default.
  const explicitWaiting = applyCatchUpEventsToOverlay(
    { 'run-explicit-wait': { lastSeq: 1, needsCatchUp: true, catchUpTargetSeq: 2 } },
    'run-explicit-wait',
    [{ seq: 2, type: 'waiting', payload: { status: 'waiting_input' } }],
  );
  assert.equal(explicitWaiting['run-explicit-wait']?.status, 'waiting_input');
});

test('pruneSettledOverlays trims persisted discrete local delta segments without text rollback or catch-up', () => {
  let overlays: Record<string, import('./createRemoteRunOverlay').RemoteRunDeltaOverlay> = {};
  overlays = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-local-discrete',
    type: 'run.delta',
    seq: 3,
    payload: { text: 'Hello ' },
  });
  overlays = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-local-discrete',
    type: 'run.delta',
    seq: 4,
    payload: { text: 'world!' },
  });
  overlays = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-local-discrete',
    type: 'run.delta',
    seq: 5,
    payload: { text: ' How' },
  });

  // Authoritative runs.list lands at seq=4 while local_run_event already delivered seq=5.
  const midListRun = makeRun({ id: 'run-local-discrete', status: 'running', text: 'Hello world!', lastSeq: 4 });
  assert.equal(mergeRemoteRunOverlay(midListRun, overlays['run-local-discrete']).text, 'Hello world! How');

  const pruned = pruneSettledOverlays(overlays, [midListRun]);
  assert.equal(pruned['run-local-discrete']?.needsCatchUp, undefined);
  assert.equal(pruned['run-local-discrete']?.text, ' How');
  assert.equal(pruned['run-local-discrete']?.textFromSeq, 5);
  assert.equal(pruned['run-local-discrete']?.textLastSeq, 5);
  assert.equal(mergeRemoteRunOverlay(midListRun, pruned['run-local-discrete']).text, 'Hello world! How');
});

test('applyRemoteRunEventOverlay handles ephemeral run.toolPreparing without mutating steps or advancing lastSeq', () => {
  let overlays: Record<string, import('./createRemoteRunOverlay').RemoteRunDeltaOverlay> = {};
  overlays = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-prep',
    type: 'run.status',
    seq: 2,
    payload: { status: 'running' },
  });
  // Ephemeral tool_preparing arrives at same seq=2 and must NOT be dropped as stale.
  overlays = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-prep',
    type: 'run.toolPreparing',
    seq: 2,
    payload: { active: true, toolName: 'write_file', targetPath: 'guide.md' },
  });
  assert.deepEqual(overlays['run-prep']?.toolPreparing, {
    active: true,
    toolName: 'write_file',
    targetPath: 'guide.md',
  });
  assert.equal(overlays['run-prep']?.steps, undefined);

  const merged = mergeRemoteRunOverlay(
    makeRun({ id: 'run-prep', status: 'running', lastSeq: 2 }),
    overlays['run-prep'],
  );
  assert.deepEqual(merged.toolPreparing, { active: true, toolName: 'write_file', targetPath: 'guide.md' });
  assert.equal(merged.steps, undefined);

  // Starting the actual tool step clears toolPreparing immediately.
  overlays = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-prep',
    type: 'run.step',
    seq: 3,
    payload: { stepId: 'st-1', name: 'write_file', label: 'Write file', status: 'running' },
  });
  assert.equal(overlays['run-prep']?.toolPreparing, undefined);
  assert.equal(overlays['run-prep']?.steps?.length, 1);

  // Settling also clears toolPreparing if active.
  overlays = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-prep',
    type: 'run.toolPreparing',
    seq: 3,
    payload: { active: true, toolName: 'edit_file' },
  });
  // Delta clears toolPreparing cleanly.
  overlays = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-prep',
    type: 'run.delta',
    seq: 4,
    payload: { text: 'Hello' },
  });
  assert.equal(overlays['run-prep']?.toolPreparing, undefined);

  // Reasoning delta also clears toolPreparing cleanly.
  overlays = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-prep',
    type: 'run.toolPreparing',
    seq: 4,
    payload: { active: true, toolName: 'edit_file' },
  });
  assert.equal(overlays['run-prep']?.toolPreparing?.active, true);
  overlays = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-prep',
    type: 'run.reasoning',
    seq: 5,
    payload: { text: 'Thinking...' },
  });
  assert.equal(overlays['run-prep']?.toolPreparing, undefined);

  // Stale out-of-order run.toolPreparing (seq < lastSeq or seq < authoritativeLastSeq) MUST be dropped!
  overlays = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-prep',
    type: 'run.toolPreparing',
    seq: 4,
    payload: { active: true, toolName: 'write_file', targetPath: 'stale.md' },
  });
  assert.equal(overlays['run-prep']?.toolPreparing, undefined);
  overlays = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-prep',
    type: 'run.toolPreparing',
    seq: 5,
    authoritativeLastSeq: 6,
    payload: { active: true, toolName: 'write_file', targetPath: 'stale-auth.md' },
  });
  assert.equal(overlays['run-prep']?.toolPreparing, undefined);

  overlays = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-prep',
    type: 'run.toolPreparing',
    seq: 5,
    payload: { active: true, toolName: 'edit_file' },
  });
  overlays = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-prep',
    type: 'run.settled',
    seq: 6,
    payload: { status: 'succeeded' },
  });
  assert.equal(overlays['run-prep']?.toolPreparing, undefined);
});

test('mergeRemoteRunOverlay hydrates active toolPreparing from running snapshots and clears it immediately on live events or snapshot transitions', () => {
  const hydratedRunning = makeRun({
    id: 'run-hydrate-prep',
    status: 'running',
    lastSeq: 4,
    toolPreparing: { active: true, toolName: 'write_file', targetPath: '02-复盘笔记.md' },
  });

  // 1. Joining mid-run with no overlay preserves authoritative running toolPreparing.
  assert.deepEqual(mergeRemoteRunOverlay(hydratedRunning, undefined).toolPreparing, {
    active: true,
    toolName: 'write_file',
    targetPath: '02-复盘笔记.md',
  });

  // 2. Non-running snapshots never leak toolPreparing even with no overlay.
  assert.equal(mergeRemoteRunOverlay({ ...hydratedRunning, status: 'succeeded' }, undefined).toolPreparing, undefined);

  // 3. Live run.toolPreparing { active: false } clears hydrated toolPreparing before runs.list refetches.
  let overlays: Record<string, import('./createRemoteRunOverlay').RemoteRunDeltaOverlay> = {};
  overlays = applyRemoteRunEventOverlay(overlays, {
    runId: 'run-hydrate-prep',
    type: 'run.toolPreparing',
    seq: 4,
    authoritativeLastSeq: 4,
    payload: { active: false },
  });
  assert.equal(mergeRemoteRunOverlay(hydratedRunning, overlays['run-hydrate-prep']).toolPreparing, undefined);

  // 4. Live run.delta / run.step also suppresses stale hydrated item.toolPreparing immediately.
  let deltaOverlays: Record<string, import('./createRemoteRunOverlay').RemoteRunDeltaOverlay> = {};
  deltaOverlays = applyRemoteRunEventOverlay(deltaOverlays, {
    runId: 'run-hydrate-prep',
    type: 'run.delta',
    seq: 5,
    payload: { text: 'Done writing.' },
  });
  assert.equal(mergeRemoteRunOverlay(hydratedRunning, deltaOverlays['run-hydrate-prep']).toolPreparing, undefined);

  // 5. pruneSettledOverlays clears stale overlay toolPreparing once authoritative lastSeq advances.
  let staleOverlays: Record<string, import('./createRemoteRunOverlay').RemoteRunDeltaOverlay> = {};
  staleOverlays = applyRemoteRunEventOverlay(staleOverlays, {
    runId: 'run-hydrate-prep',
    type: 'run.toolPreparing',
    seq: 4,
    payload: { active: true, toolName: 'write_file', targetPath: '02-复盘笔记.md' },
  });
  const advancedAuthoritative = makeRun({
    id: 'run-hydrate-prep',
    status: 'running',
    lastSeq: 5,
    text: 'Writing complete.',
  });
  const pruned = pruneSettledOverlays(staleOverlays, [advancedAuthoritative]);
  assert.equal(pruned['run-hydrate-prep']?.toolPreparing, undefined);
  assert.equal(mergeRemoteRunOverlay(advancedAuthoritative, pruned['run-hydrate-prep']).toolPreparing, undefined);
});
