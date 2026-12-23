import assert from 'node:assert/strict';
import test from 'node:test';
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
});
