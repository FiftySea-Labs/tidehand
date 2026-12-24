import assert from 'node:assert/strict';
import test from 'node:test';
import type { MobileActiveRunStream } from '../features/bots/botChatStore';
import { shouldApplyRunSnapshot } from './remoteStores';

function baseStream(overrides: Partial<MobileActiveRunStream> = {}): MobileActiveRunStream {
  return {
    runId: 'run-1',
    status: 'running',
    text: 'Working...',
    reasoningText: 'Thinking...',
    steps: [
      {
        id: 'step-1',
        name: 'read_file',
        title: 'Read file',
        status: 'running',
      },
    ],
    stepNotes: [{ id: 'note-1', text: 'Checking config', createdAt: 1000, afterStepCount: 0 }],
    stepResults: {
      s1: { status: 'running', required: true },
    },
    uiBlocks: [{ type: 'card', id: 'card-1', title: 'Initial' }],
    startedAt: 1000,
    lastSeq: 12,
    ...overrides,
  };
}

test('shouldApplyRunSnapshot accepts same-lastSeq updates when uiBlocks, stepResults, stepNotes, steps, steeredInputs, error, or errorDetail change', () => {
  const prev = baseStream();

  // Identical deep clone with same lastSeq must still be skipped.
  assert.equal(shouldApplyRunSnapshot(prev, structuredClone(prev)), false);

  // uiBlocks changed at same lastSeq (e.g. post-settle feedback block or hydrated uiBlocks).
  assert.equal(
    shouldApplyRunSnapshot(prev, {
      ...prev,
      uiBlocks: [...(prev.uiBlocks ?? []), { type: 'proactive_feedback', id: 'fb-1' }],
    }),
    true,
  );

  // stepResults changed at same lastSeq.
  assert.equal(
    shouldApplyRunSnapshot(prev, {
      ...prev,
      stepResults: {
        s1: { status: 'succeeded', required: true, output: 'done' },
      },
    }),
    true,
  );

  // stepNotes changed at same lastSeq.
  assert.equal(
    shouldApplyRunSnapshot(prev, {
      ...prev,
      stepNotes: [
        ...(prev.stepNotes ?? []),
        { id: 'note-2', text: 'Finished check', createdAt: 2000, afterStepCount: 1 },
      ],
    }),
    true,
  );

  // In-place steps[i].status / summary / error / finishedAt changed with identical steps.length.
  assert.equal(
    shouldApplyRunSnapshot(prev, {
      ...prev,
      steps: [{ ...prev.steps[0]!, status: 'succeeded', summary: 'Read 12 lines' }],
    }),
    true,
  );
  assert.equal(
    shouldApplyRunSnapshot(prev, {
      ...prev,
      steps: [{ ...prev.steps[0]!, error: 'ENOENT' }],
    }),
    true,
  );
  assert.equal(
    shouldApplyRunSnapshot(prev, {
      ...prev,
      steps: [{ ...prev.steps[0]!, finishedAt: 2500 } as MobileActiveRunStream['steps'][number]],
    }),
    true,
  );

  // steeredInputs changed at same lastSeq.
  assert.equal(
    shouldApplyRunSnapshot(prev, {
      ...prev,
      steeredInputs: [{ id: 'steer-1', text: 'Also check tests' }],
    } as MobileActiveRunStream),
    true,
  );

  // toolPreparing changed at same lastSeq (live run.toolPreparing or mid-run hydration).
  const withPreparing = {
    ...prev,
    toolPreparing: { active: true, toolName: 'write_file', targetPath: '02-复盘笔记.md' },
  };
  assert.equal(shouldApplyRunSnapshot(prev, withPreparing), true);
  assert.equal(shouldApplyRunSnapshot(withPreparing, structuredClone(withPreparing)), false);
  assert.equal(
    shouldApplyRunSnapshot(withPreparing, {
      ...withPreparing,
      toolPreparing: { active: true, toolName: 'write_file', targetPath: '03-summary.md' },
    }),
    true,
  );
  assert.equal(shouldApplyRunSnapshot(withPreparing, { ...withPreparing, toolPreparing: undefined }), true);

  // error / errorDetail changed at same lastSeq.
  assert.equal(
    shouldApplyRunSnapshot(prev, {
      ...prev,
      error: 'MODEL_TIMEOUT',
    }),
    true,
  );
  assert.equal(
    shouldApplyRunSnapshot(prev, {
      ...prev,
      errorDetail: { errRef: 'runtime/MODEL_TIMEOUT', reason: 'Timed out after 60s' },
    }),
    true,
  );
});

test('shouldApplyRunSnapshot still rejects regressions (lower lastSeq or terminal->active at same lastSeq)', () => {
  const prev = baseStream({ status: 'succeeded', lastSeq: 12 });
  assert.equal(shouldApplyRunSnapshot(prev, baseStream({ status: 'running', lastSeq: 12 })), false);
  assert.equal(shouldApplyRunSnapshot(prev, baseStream({ status: 'succeeded', lastSeq: 11, text: 'older' })), false);
});
