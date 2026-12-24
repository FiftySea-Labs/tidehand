import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyCatchUpEvents,
  applyDeltaSegment,
  applyRunEventToOverlayMap,
  applySettledOverlayText,
  applySettledToOverlayMap,
  MAX_OVERLAY_STEP_NOTES,
  MAX_OVERLAY_STEPS,
  MAX_OVERLAY_UI_BLOCKS,
  mergeOverlayStepNotes,
  mergeRunWithOverlay,
  parseOverlayStep,
  parseSubagentStepMeta,
  pruneSettledRunOverlays,
  upsertOverlayStep,
  upsertOverlayUiBlocks,
  type AuthoritativeRunLike,
  type OverlayStepLike,
  type RunOverlayState,
} from './index';

function makeAuthRun(overrides: Partial<AuthoritativeRunLike> = {}): AuthoritativeRunLike {
  return {
    id: 'run-1',
    status: 'running',
    text: '',
    ...overrides,
  };
}

test('parseSubagentStepMeta defaults missing or blank batchId to subagentId without silent drop', () => {
  const withoutBatch = parseSubagentStepMeta({
    subagentId: 'sub-42',
    childRunId: 'run-child-42',
    role: 'Code Reviewer',
    preset: 'reviewer',
    toolProfile: 'workspace_read',
    mode: 'async',
    readOnly: true,
    stepsCount: 3,
    maxSteps: 10,
  });
  assert.ok(withoutBatch);
  assert.equal(withoutBatch.subagentId, 'sub-42');
  assert.equal(withoutBatch.batchId, 'sub-42');
  assert.equal(withoutBatch.mode, 'async');
  assert.equal(withoutBatch.readOnly, true);

  const blankBatch = parseSubagentStepMeta({
    subagentId: 'sub-99',
    batchId: '   ',
    childRunId: 'run-child-99',
    role: 'Researcher',
  });
  assert.equal(blankBatch?.batchId, 'sub-99');
  assert.equal(blankBatch?.toolProfile, 'research');
  assert.equal(blankBatch?.mode, 'sync');

  // Missing required fields still returns undefined cleanly.
  assert.equal(parseSubagentStepMeta({ subagentId: 'sub-1', role: 'Only Role' }), undefined);
  assert.equal(parseSubagentStepMeta(null), undefined);
});

test('[fromSeq, toSeq] ordered deltas, duplicates, partial overlaps, and catch-up replay recovery', () => {
  let overlays: Record<string, RunOverlayState> = {};
  const catchUpTriggered: string[] = [];

  // Ordered deltas [1..1], [2..2]
  overlays = applyRunEventToOverlayMap(overlays, {
    runId: 'run-1',
    type: 'run.delta',
    seq: 1,
    payload: { text: 'Hello', fromSeq: 1 },
  });
  overlays = applyRunEventToOverlayMap(overlays, {
    runId: 'run-1',
    type: 'run.delta',
    seq: 2,
    payload: { text: ' ', fromSeq: 2 },
  });
  assert.equal(overlays['run-1']?.text, 'Hello ');
  assert.equal(overlays['run-1']?.lastSeq, 2);

  // Duplicate / stale delta (seq <= lastSeq) is ignored.
  const afterDup = applyRunEventToOverlayMap(overlays, {
    runId: 'run-1',
    type: 'run.delta',
    seq: 2,
    payload: { text: ' ', fromSeq: 2 },
  });
  assert.equal(afterDup, overlays);

  // Partial overlap coalesced delta [2..5] while cursor is at 2 triggers catch-up without corrupting text.
  overlays = applyRunEventToOverlayMap(overlays, {
    runId: 'run-1',
    type: 'run.delta',
    seq: 5,
    payload: { text: ' world!', fromSeq: 2 },
    onCatchUpNeeded: (id) => catchUpTriggered.push(id),
  });
  assert.deepEqual(catchUpTriggered, ['run-1']);
  assert.equal(overlays['run-1']?.needsCatchUp, true);
  assert.equal(overlays['run-1']?.catchUpTargetSeq, 5);
  assert.equal(overlays['run-1']?.lastSeq, 2);
  assert.equal(overlays['run-1']?.text, 'Hello ');

  // Non-delta live events arriving while catch-up is pending are held cleanly without advancing lastSeq.
  overlays = applyRunEventToOverlayMap(overlays, {
    runId: 'run-1',
    type: 'run.status',
    seq: 6,
    payload: { status: 'waiting_approval' },
    onCatchUpNeeded: (id) => catchUpTriggered.push(id),
  });
  assert.equal(overlays['run-1']?.lastSeq, 2);
  assert.equal(overlays['run-1']?.catchUpTargetSeq, 6);
  assert.equal(overlays['run-1']?.status, undefined);

  // Exact un-coalesced catch-up replay heals missing events and clears needsCatchUp.
  overlays = applyCatchUpEvents(overlays, 'run-1', [
    { seq: 3, type: 'delta', payload: { text: 'wo' } },
    { seq: 4, type: 'delta', payload: { text: 'rld' } },
    { seq: 5, type: 'delta', payload: { text: '!' } },
    { seq: 6, type: 'waiting', payload: { status: 'waiting_approval' } },
  ]);
  assert.equal(overlays['run-1']?.needsCatchUp, undefined);
  assert.equal(overlays['run-1']?.catchUpTargetSeq, undefined);
  assert.equal(overlays['run-1']?.lastSeq, 6);
  assert.equal(overlays['run-1']?.status, 'waiting_approval');
  assert.equal(mergeRunWithOverlay(makeAuthRun({ lastSeq: 0 }), overlays['run-1']).text, 'Hello world!');

  // Mid-range snapshot straddle on a coalesced delta [10..13] when snapshot is at lastSeq=11 triggers catch-up.
  let straddle: Record<string, RunOverlayState> = {};
  straddle = applyRunEventToOverlayMap(straddle, {
    runId: 'run-2',
    type: 'run.delta',
    seq: 13,
    payload: { text: '000999', fromSeq: 10 },
  });
  const snap = makeAuthRun({ id: 'run-2', text: '100', lastSeq: 11 });
  const pruned = pruneSettledRunOverlays(straddle, [snap]);
  assert.equal(pruned['run-2']?.needsCatchUp, true);
  assert.equal(pruned['run-2']?.lastSeq, 11);
  assert.equal(pruned['run-2']?.catchUpTargetSeq, 13);
  const healed = applyCatchUpEvents(pruned, 'run-2', [
    { seq: 12, type: 'delta', payload: { text: '00' } },
    { seq: 13, type: 'delta', payload: { text: '999' } },
  ]);
  assert.equal(mergeRunWithOverlay(snap, healed['run-2']).text, '10000999');
});

test('retroactive secret redaction: shorter settled text replaces longer streamed buffer instead of being dropped', () => {
  const unredacted = 'API key is sk-live-1234567890abcdefghijklmnopqrstuvwxyz';
  const redacted = 'API key is [REDACTED]';
  assert.ok(redacted.length < unredacted.length);

  // Direct helper replaces shorter non-stale settled text and records textReplacedSeq.
  const res = applySettledOverlayText({
    currentText: unredacted,
    incomingText: redacted,
    currentLastSeq: 5,
    incomingSeq: 6,
  });
  assert.equal(res.replaced, true);
  assert.equal(res.text, redacted);
  assert.equal(res.textReplacedSeq, 6);

  // Stale settled payload (incomingSeq < currentLastSeq) is ignored.
  const staleRes = applySettledOverlayText({
    currentText: unredacted,
    incomingText: redacted,
    currentLastSeq: 5,
    incomingSeq: 4,
  });
  assert.equal(staleRes.replaced, false);
  assert.equal(staleRes.text, unredacted);

  // Empty string without replace=true preserves already-streamed partial text,
  // while empty string WITH replace=true explicitly clears it.
  assert.equal(
    applySettledOverlayText({ currentText: 'Partial', incomingText: '', currentLastSeq: 2, incomingSeq: 3 }).replaced,
    false,
  );
  assert.equal(
    applySettledOverlayText({
      currentText: 'Partial',
      incomingText: '',
      currentLastSeq: 2,
      incomingSeq: 3,
      replace: true,
    }).text,
    '',
  );

  // End-to-end overlay map: run.settled with shorter redacted text overrides unredacted buffer
  // and mergeRunWithOverlay exposes the redacted text during the settled grace window.
  let overlays = applyRunEventToOverlayMap(
    {},
    { runId: 'run-sec', type: 'run.delta', seq: 5, payload: { text: unredacted, fromSeq: 1 } },
  );
  overlays = applySettledToOverlayMap(overlays, 'run-sec', { status: 'succeeded', text: redacted }, 10_000, 6);
  assert.equal(overlays['run-sec']?.text, redacted);
  assert.equal(overlays['run-sec']?.textReplacedSeq, 6);
  const mergedWhileStale = mergeRunWithOverlay(
    makeAuthRun({ id: 'run-sec', status: 'running', text: unredacted, lastSeq: 5 }),
    overlays['run-sec'],
  );
  assert.equal(mergedWhileStale.text, redacted);
});

test('bounded steps (<=80), stepNotes (<=80), uiBlocks (<=12), error clearing on success, and run.steer / steer_injected', () => {
  // 1. Bounded steps + clearing error/errorDetail on confirmed | succeeded | completed.
  let steps: OverlayStepLike[] = upsertOverlayStep<OverlayStepLike>([], {
    id: 'st-0',
    status: 'failed',
    error: 'TIMEOUT',
    errorDetail: 'socket hung up',
  });
  assert.equal(steps[0]?.error, 'TIMEOUT');
  steps = upsertOverlayStep(steps, { id: 'st-0', status: 'succeeded' });
  assert.equal(steps[0]?.error, undefined);
  assert.equal(steps[0]?.errorDetail, undefined);

  for (let i = 1; i <= 100; i += 1) {
    steps = upsertOverlayStep(steps, { id: `st-${i}`, status: 'confirmed' });
  }
  assert.equal(steps.length, MAX_OVERLAY_STEPS);
  assert.equal(steps[0]?.id, 'st-21');
  assert.equal(steps.at(-1)?.id, 'st-100');

  // 2. Bounded stepNotes (<=80) with deduplication.
  const incomingNotes = Array.from({ length: 95 }, (_, i) => ({
    id: `note-${i + 1}`,
    text: `Note ${i + 1}`,
    createdAt: 100 + i,
    afterStepCount: i,
  }));
  const mergedNotes = mergeOverlayStepNotes(undefined, incomingNotes);
  assert.equal(mergedNotes?.length, MAX_OVERLAY_STEP_NOTES);
  assert.equal(mergedNotes?.[0]?.id, 'note-16');
  assert.equal(mergedNotes?.at(-1)?.id, 'note-95');

  // 3. Bounded uiBlocks (<=12) with in-place upsert; invalid blocks without id preserve undefined.
  assert.equal(upsertOverlayUiBlocks(undefined, { kind: 'incomplete' } as unknown as { id: string }), undefined);
  let blocks: Array<{ id: string; v: number }> | undefined;
  for (let i = 1; i <= 16; i += 1) {
    blocks = upsertOverlayUiBlocks(blocks, { id: `blk-${i}`, v: 1 });
  }
  blocks = upsertOverlayUiBlocks(blocks, { id: 'blk-16', v: 2 });
  assert.equal(blocks?.length, MAX_OVERLAY_UI_BLOCKS);
  assert.equal(blocks?.[0]?.id, 'blk-5');
  assert.equal(blocks?.at(-1)?.v, 2);

  // 4. Both `run.steer` and raw `steer_injected` append cleanly without duplicates.
  let overlays: Record<string, RunOverlayState> = {};
  overlays = applyRunEventToOverlayMap(overlays, {
    runId: 'run-steer',
    type: 'steer_injected',
    seq: 1,
    payload: { messageId: 'm-1', text: 'Focus on tests' },
    nowMs: 1_000,
  });
  overlays = applyRunEventToOverlayMap(overlays, {
    runId: 'run-steer',
    type: 'run.steer',
    seq: 2,
    payload: { messageId: 'm-2', text: 'Keep it concise' },
    nowMs: 2_000,
  });
  assert.deepEqual(
    overlays['run-steer']?.steeredInputs?.map((s) => ({ id: s.id, text: s.text })),
    [
      { id: 'm-1', text: 'Focus on tests' },
      { id: 'm-2', text: 'Keep it concise' },
    ],
  );
});

test('PoC 2a/2b/2c: settled secret redaction never reverts across discrete segments, coalesced segments, or undefined seq', () => {
  // PoC 2a: Discrete streamed segments [1..1] + [2..2], then settled with shorter redacted text.
  // Stale textFromSeq/textLastSeq/textSegments MUST be cleared and grace-window prune MUST NOT trim them back.
  let discrete: Record<string, RunOverlayState> = {};
  discrete = applyRunEventToOverlayMap(discrete, {
    runId: 'run-2a',
    type: 'run.delta',
    seq: 1,
    payload: { text: 'Token: ', fromSeq: 1 },
  });
  discrete = applyRunEventToOverlayMap(discrete, {
    runId: 'run-2a',
    type: 'run.delta',
    seq: 2,
    payload: { text: 'SECRET999', fromSeq: 2 },
  });
  discrete = applySettledToOverlayMap(
    discrete,
    'run-2a',
    { status: 'succeeded', text: 'Token: [REDACTED]' },
    10_000,
    3,
  );
  assert.equal(discrete['run-2a']?.text, 'Token: [REDACTED]');
  assert.equal(discrete['run-2a']?.textFromSeq, undefined);
  assert.equal(discrete['run-2a']?.textLastSeq, undefined);
  assert.equal(discrete['run-2a']?.textSegments, undefined);
  assert.equal(discrete['run-2a']?.textReplacedSeq, 3);

  const snap2a = makeAuthRun({ id: 'run-2a', status: 'running', text: 'Token: ', lastSeq: 1 });
  const pruned2a = pruneSettledRunOverlays(discrete, [snap2a], 10_500);
  assert.equal(pruned2a['run-2a']?.text, 'Token: [REDACTED]');
  assert.equal(pruned2a['run-2a']?.textReplacedSeq, 3);
  assert.equal(mergeRunWithOverlay(snap2a, pruned2a['run-2a']).text, 'Token: [REDACTED]');

  // PoC 2b: Coalesced segment [1..5], then settled with redacted text at seq 6.
  // Lagging non-terminal straddling snapshot during 3s grace window MUST NOT clear overlay text or textReplacedSeq.
  let coalesced: Record<string, RunOverlayState> = {};
  coalesced = applyRunEventToOverlayMap(coalesced, {
    runId: 'run-2b',
    type: 'run.delta',
    seq: 5,
    payload: { text: 'Token: sk-live-SECRET', fromSeq: 1 },
  });
  coalesced = applySettledToOverlayMap(
    coalesced,
    'run-2b',
    { status: 'succeeded', text: 'Token: [REDACTED]' },
    20_000,
    6,
  );
  const straddleSnap = makeAuthRun({ id: 'run-2b', status: 'running', text: 'Token: ', lastSeq: 3 });
  const equalPreSettleSnap = makeAuthRun({
    id: 'run-2b',
    status: 'running',
    text: 'Token: sk-live-SECRET',
    lastSeq: 5,
  });
  const pruned2bStraddle = pruneSettledRunOverlays(coalesced, [straddleSnap], 20_500);
  assert.equal(pruned2bStraddle['run-2b']?.text, 'Token: [REDACTED]');
  assert.equal(pruned2bStraddle['run-2b']?.needsCatchUp, undefined);
  assert.equal(mergeRunWithOverlay(straddleSnap, pruned2bStraddle['run-2b']).text, 'Token: [REDACTED]');

  const pruned2bLag = pruneSettledRunOverlays(coalesced, [equalPreSettleSnap], 21_000);
  assert.equal(pruned2bLag['run-2b']?.text, 'Token: [REDACTED]');
  assert.equal(mergeRunWithOverlay(equalPreSettleSnap, pruned2bLag['run-2b']).text, 'Token: [REDACTED]');

  // PoC 2c: Settled payload without seq (incomingSeq === undefined) computes textReplacedSeq = (lastSeq ?? 0) + 1
  // so an unredacted authoritative snapshot at the same lastSeq NEVER overrides [REDACTED].
  let noSeq: Record<string, RunOverlayState> = {};
  noSeq = applyRunEventToOverlayMap(noSeq, {
    runId: 'run-2c',
    type: 'run.delta',
    seq: 5,
    payload: { text: 'Token: sk-live-SECRET', fromSeq: 1 },
  });
  noSeq = applySettledToOverlayMap(noSeq, 'run-2c', { status: 'succeeded', text: 'Token: [REDACTED]' }, 30_000);
  assert.equal(noSeq['run-2c']?.text, 'Token: [REDACTED]');
  assert.equal(noSeq['run-2c']?.textReplacedSeq, 6);
  const sameSeqSnap = makeAuthRun({ id: 'run-2c', status: 'running', text: 'Token: sk-live-SECRET', lastSeq: 5 });
  const pruned2c = pruneSettledRunOverlays(noSeq, [sameSeqSnap], 30_500);
  assert.equal(pruned2c['run-2c']?.text, 'Token: [REDACTED]');
  assert.equal(mergeRunWithOverlay(sameSeqSnap, pruned2c['run-2c']).text, 'Token: [REDACTED]');

  // Direct helper with undefined incomingSeq & undefined currentLastSeq yields textReplacedSeq === 1.
  const noSeqDirect = applySettledOverlayText({ incomingText: 'Token: [REDACTED]' });
  assert.equal(noSeqDirect.replaced, true);
  assert.equal(noSeqDirect.textReplacedSeq, 1);
});

test('PoC 4: parseOverlayStep preserves error/errorDetail for non-standard failure statuses when defaultStatus is confirmed', () => {
  for (const rawStatus of ['denied', 'cancelled', 'error']) {
    const parsed = parseOverlayStep(
      {
        stepId: `st-${rawStatus}`,
        label: 'Run shell',
        status: rawStatus,
        error: `Step ${rawStatus}`,
        errorDetail: `detail:${rawStatus}`,
      },
      1,
      { defaultStatus: 'confirmed' },
    );
    assert.ok(parsed);
    assert.equal(parsed.error, `Step ${rawStatus}`);
    assert.equal(parsed.errorDetail, `detail:${rawStatus}`);
  }

  for (const okStatus of ['confirmed', 'succeeded', 'completed']) {
    const parsed = parseOverlayStep(
      {
        stepId: `st-${okStatus}`,
        label: 'Run shell',
        status: okStatus,
        error: 'stale error',
        errorDetail: 'stale detail',
      },
      2,
      { defaultStatus: 'confirmed' },
    );
    assert.ok(parsed);
    assert.equal(parsed.error, undefined);
    assert.equal(parsed.errorDetail, undefined);
  }
});

test('PoC 5: applyDeltaSegment accepts replace=true frames even when [fromSeq, seq] overlaps baselineSeq', () => {
  const res = applyDeltaSegment({
    chunk: 'Token: [REDACTED]',
    replace: true,
    fromSeq: 1,
    seq: 6,
    currentText: 'Token: sk-live-SECRET',
    currentFromSeq: 1,
    currentLastSeq: 4,
    cursorSeq: 4,
  });
  assert.equal(res.kind, 'applied');
  if (res.kind === 'applied') {
    assert.equal(res.text, 'Token: [REDACTED]');
    assert.equal(res.replacedSeq, 6);
    assert.equal(res.lastSeq, 6);
  }

  // End-to-end overlay map applies replace=true without triggering catch-up overlap.
  const catchUps: string[] = [];
  let overlays = applyRunEventToOverlayMap(
    {},
    { runId: 'run-rep', type: 'run.delta', seq: 4, payload: { text: 'Token: sk-live-SECRET', fromSeq: 1 } },
  );
  overlays = applyRunEventToOverlayMap(overlays, {
    runId: 'run-rep',
    type: 'run.delta',
    seq: 6,
    payload: { text: 'Token: [REDACTED]', fromSeq: 1, replace: true },
    onCatchUpNeeded: (id) => catchUps.push(id),
  });
  assert.deepEqual(catchUps, []);
  assert.equal(overlays['run-rep']?.needsCatchUp, undefined);
  assert.equal(overlays['run-rep']?.text, 'Token: [REDACTED]');
  assert.equal(overlays['run-rep']?.textReplacedSeq, 6);
});

test('P2: upsertOverlayStep handles maxSteps <= 1 cleanly without slice(-0) unbounded growth', () => {
  const afterOne = upsertOverlayStep<OverlayStepLike>([{ id: 's1' }, { id: 's2' }], { id: 's3' }, 1);
  assert.deepEqual(afterOne, [{ id: 's3' }]);

  const afterZero = upsertOverlayStep<OverlayStepLike>([{ id: 's1' }], { id: 's2' }, 0);
  assert.deepEqual(afterZero, []);
});

test('ephemeral toolPreparing hydrates from running snapshots, drops stale seq, and clears on delta/reasoning/step/settled', () => {
  // 1. Mid-run snapshot hydration preserves active toolPreparing only while running.
  const runningSnap = makeAuthRun({
    id: 'run-prep',
    status: 'running',
    lastSeq: 4,
    toolPreparing: { active: true, toolName: 'write_file', targetPath: 'report.md' },
  });
  assert.deepEqual(mergeRunWithOverlay(runningSnap, undefined).toolPreparing, {
    active: true,
    toolName: 'write_file',
    targetPath: 'report.md',
  });
  assert.equal(mergeRunWithOverlay({ ...runningSnap, status: 'succeeded' }, undefined).toolPreparing, undefined);

  // 2. Same-seq ephemeral tool_preparing applies without advancing lastSeq or mutating steps.
  let overlays: Record<string, RunOverlayState> = {};
  overlays = applyRunEventToOverlayMap(overlays, {
    runId: 'run-prep',
    type: 'run.status',
    seq: 4,
    payload: { status: 'running' },
  });
  overlays = applyRunEventToOverlayMap(overlays, {
    runId: 'run-prep',
    type: 'tool_preparing',
    seq: 4,
    payload: { active: true, toolName: 'edit_file', targetPath: 'guide.md' },
  });
  assert.deepEqual(overlays['run-prep']?.toolPreparing, {
    active: true,
    toolName: 'edit_file',
    targetPath: 'guide.md',
  });
  assert.equal(overlays['run-prep']?.lastSeq, 4);
  assert.equal(overlays['run-prep']?.steps, undefined);

  // 3. Clearing via delta / reasoning / step / settled suppresses stale snapshot toolPreparing immediately.
  overlays = applyRunEventToOverlayMap(overlays, {
    runId: 'run-prep',
    type: 'run.delta',
    seq: 5,
    payload: { text: 'Updated.' },
  });
  assert.equal(overlays['run-prep']?.toolPreparing, undefined);
  assert.equal(mergeRunWithOverlay(runningSnap, overlays['run-prep']).toolPreparing, undefined);

  // 4. Out-of-order seq < lastSeq tool_preparing is dropped.
  overlays = applyRunEventToOverlayMap(overlays, {
    runId: 'run-prep',
    type: 'run.toolPreparing',
    seq: 4,
    payload: { active: true, toolName: 'write_file', targetPath: 'stale.md' },
  });
  assert.equal(overlays['run-prep']?.toolPreparing, undefined);

  // 5. Reasoning, step, and settled each clear active toolPreparing.
  overlays = applyRunEventToOverlayMap(overlays, {
    runId: 'run-prep',
    type: 'run.toolPreparing',
    seq: 5,
    payload: { active: true, toolName: 'write_file' },
  });
  assert.equal(overlays['run-prep']?.toolPreparing?.active, true);
  overlays = applyRunEventToOverlayMap(overlays, {
    runId: 'run-prep',
    type: 'run.reasoning',
    seq: 6,
    payload: { text: 'Plan...' },
  });
  assert.equal(overlays['run-prep']?.toolPreparing, undefined);

  overlays = applyRunEventToOverlayMap(overlays, {
    runId: 'run-prep',
    type: 'run.toolPreparing',
    seq: 6,
    payload: { active: true, toolName: 'write_file' },
  });
  overlays = applyRunEventToOverlayMap(overlays, {
    runId: 'run-prep',
    type: 'run.step',
    seq: 7,
    payload: { stepId: 'st-1', name: 'write_file', label: 'Write file', status: 'running' },
  });
  assert.equal(overlays['run-prep']?.toolPreparing, undefined);

  overlays = applyRunEventToOverlayMap(overlays, {
    runId: 'run-prep',
    type: 'run.toolPreparing',
    seq: 7,
    payload: { active: true, toolName: 'edit_file' },
  });
  overlays = applyRunEventToOverlayMap(overlays, {
    runId: 'run-prep',
    type: 'run.settled',
    seq: 8,
    payload: { status: 'succeeded' },
  });
  assert.equal(overlays['run-prep']?.toolPreparing, undefined);
});
