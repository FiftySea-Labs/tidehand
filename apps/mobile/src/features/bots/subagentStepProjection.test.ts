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
});
