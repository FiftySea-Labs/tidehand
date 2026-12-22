import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { FlowEdge, FlowStepExecutionState } from '@tidehand/remote-protocol';
import {
  buildAddStepGraphOps,
  filterFlowRuns,
  formatDuration,
  formatRunStatusLabel,
  formatTriggerLabel,
  resolveFlowEntityStatus,
  resolveLatestFlowStepResults,
  STEP_KIND_CHOICES,
  stepKindLabel,
  summarizeInput,
} from './flow-detail-helpers';
import type { MobileFlowRunRecord, MobileFlowStepSummary } from './flowStore';

function makeRun(
  id: string,
  status: string,
  stepResults?: Record<string, FlowStepExecutionState>,
): MobileFlowRunRecord {
  return {
    id,
    status,
    createdAt: 1_700_000_000_000,
    ...(stepResults ? { result: { stepResults } } : {}),
  } as MobileFlowRunRecord;
}

describe('flow-detail-helpers', () => {
  it('formats durations and summarizes non-secret inputs', () => {
    assert.equal(formatDuration(undefined, undefined), '');
    assert.equal(formatDuration(1_000, 1_200), '1s');
    assert.equal(formatDuration(1_000, 46_000), '45s');
    assert.equal(formatDuration(1_000, 126_000), '2m 5s');

    assert.equal(
      summarizeInput({
        apiKey: 'secret-value',
        password: 'pw',
        repo: 'tidehand',
        count: 3,
        extra: 'ignored',
      }),
      'repo: tidehand · count: 3',
    );
    assert.equal(summarizeInput(undefined), '');
  });

  it('filters runs by active and attention states', () => {
    const runs = [
      makeRun('r1', 'succeeded'),
      makeRun('r2', 'running'),
      makeRun('r3', 'waiting_approval'),
      makeRun('r4', 'failed'),
      makeRun('r5', 'cancelled'),
    ];
    assert.deepEqual(
      filterFlowRuns(runs, 'all').map((r) => r.id),
      ['r1', 'r2', 'r3', 'r4', 'r5'],
    );
    assert.deepEqual(
      filterFlowRuns(runs, 'active').map((r) => r.id),
      ['r2', 'r3'],
    );
    assert.deepEqual(
      filterFlowRuns(runs, 'attention').map((r) => r.id),
      ['r3', 'r4', 'r5'],
    );
  });

  it('builds add-step graph ops with yes/no dual-branch wiring for condition/approval steps', () => {
    const emptyOps = buildAddStepGraphOps({ steps: [], edges: [], kind: 'instruction', language: 'en' });
    assert.equal(emptyOps.length, 2);
    assert.equal(emptyOps[0]?.op, 'add');
    assert.equal(emptyOps[1]?.op, 'tidy');

    const condStep: MobileFlowStepSummary = {
      id: 's1',
      kind: 'condition',
      title: 'Check',
      instruction: 'Check score',
      required: true,
    };
    const yesOps = buildAddStepGraphOps({ steps: [condStep], edges: [], kind: 'tool', language: 'en' });
    assert.deepEqual(yesOps[1], { op: 'connect', from: 's1', to: 'new_step', branch: 'yes' });

    const yesEdge: FlowEdge = { id: 'e1', from: 's1', to: 's2', branch: 'yes' };
    const noOps = buildAddStepGraphOps({ steps: [condStep], edges: [yesEdge], kind: 'approval', language: 'en' });
    assert.deepEqual(noOps[1], { op: 'connect', from: 's1', to: 'new_step', branch: 'no' });
    assert.equal(noOps[0]?.op, 'add');
    assert.ok('approvalPrompt' in (noOps[0] ?? {}));

    const noEdge: FlowEdge = { id: 'e2', from: 's1', to: 's3', branch: 'no' };
    const fullOps = buildAddStepGraphOps({
      steps: [condStep],
      edges: [yesEdge, noEdge],
      kind: 'instruction',
      language: 'en',
    });
    assert.equal(fullOps.length, 2);
  });

  it('prefers live step results when active and falls back to latest history run', () => {
    const liveMap = { s1: { stepId: 's1', status: 'running' } } as unknown as Record<string, FlowStepExecutionState>;
    const histMap = { s1: { stepId: 's1', status: 'succeeded' } } as unknown as Record<string, FlowStepExecutionState>;
    const history = [makeRun('r1', 'succeeded', histMap)];

    assert.equal(resolveLatestFlowStepResults(true, liveMap, history), liveMap);
    assert.equal(resolveLatestFlowStepResults(false, liveMap, history), histMap);
    assert.equal(resolveLatestFlowStepResults(false, undefined, []), undefined);
  });

  it('provides localized status, trigger, and step kind labels', () => {
    assert.equal(STEP_KIND_CHOICES.length, 7);
    assert.ok(formatRunStatusLabel('succeeded', 'en').length > 0);
    assert.ok(formatRunStatusLabel('waiting_approval', 'zh-CN').length > 0);
    assert.ok(formatTriggerLabel('schedule', 'en').length > 0);
    assert.ok(formatTriggerLabel('manual', 'en').length > 0);
    assert.ok(stepKindLabel('condition', 'en').length > 0);
    assert.ok(stepKindLabel('flow_call', 'zh-CN').length > 0);
    assert.ok(stepKindLabel('map', 'en').length > 0);
    assert.ok(stepKindLabel('map', 'zh-CN').length > 0);
  });

  it('resolves flow entity live status consistently including waiting_approval and waiting_input', () => {
    assert.equal(resolveFlowEntityStatus({ latestRunStatus: 'waiting_approval' }), 'waiting');
    assert.equal(resolveFlowEntityStatus({ latestRunStatus: 'waiting_input' }), 'waiting');
    assert.equal(resolveFlowEntityStatus({ latestRunStatus: 'running' }), 'working');
    assert.equal(resolveFlowEntityStatus({ latestRunStatus: 'preparing' }), 'working');
    assert.equal(resolveFlowEntityStatus({ latestRunStatus: 'dispatching' }), 'working');
    assert.equal(resolveFlowEntityStatus({ latestRunStatus: 'queued' }), 'working');
    assert.equal(resolveFlowEntityStatus({ latestRunStatus: 'succeeded' }, true), 'working');
    assert.equal(resolveFlowEntityStatus({ latestRunStatus: 'succeeded' }), 'idle');
    assert.equal(resolveFlowEntityStatus({ latestRunStatus: 'failed' }), 'idle');
    assert.equal(resolveFlowEntityStatus({ paused: true, latestRunStatus: 'waiting_approval' }), 'offline');
    assert.equal(resolveFlowEntityStatus({ archived: true, latestRunStatus: 'running' }), 'offline');
  });
});
