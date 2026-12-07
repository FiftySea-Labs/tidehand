import assert from 'node:assert/strict';
import test from 'node:test';
import type { Run } from '../../../../shared/host';
import {
  buildExportFlowFileName,
  computeActiveRunProgress,
  formatFlowStepBackLabel,
  hasFlowRetrospectiveCandidate,
  needsRequiredFlowInputPrompt,
} from './flow-page-helpers';

test('buildExportFlowFileName normalizes names and falls back to flow.flow.json', () => {
  assert.equal(buildExportFlowFileName('Weekly Sync Report!'), 'weekly-sync-report-.flow.json');
  assert.equal(buildExportFlowFileName('My_Flow-01'), 'my_flow-01.flow.json');
  assert.equal(buildExportFlowFileName(''), 'flow.flow.json');
});

test('computeActiveRunProgress counts succeeded, cached, and skipped steps only', () => {
  assert.deepEqual(computeActiveRunProgress(undefined, 4), { done: 0, total: 4 });
  assert.deepEqual(
    computeActiveRunProgress(
      {
        s1: { status: 'succeeded' } as never,
        s2: { status: 'cached' } as never,
        s3: { status: 'skipped' } as never,
        s4: { status: 'running' } as never,
        s5: { status: 'failed' } as never,
        s6: { status: 'cancelled' } as never,
      },
      6,
    ),
    { done: 3, total: 6 },
  );
});

test('hasFlowRetrospectiveCandidate matches failures and blocked runs on the active flow version', () => {
  const makeRun = (overrides: Partial<Run>): Run =>
    ({
      id: 'run-1',
      status: 'succeeded',
      createdAt: 1,
      request: { executor: { kind: 'flow', id: 'f1' }, trigger: 'manual', target: {}, input: {} },
      result: {},
      ...overrides,
    }) as Run;

  assert.equal(hasFlowRetrospectiveCandidate([makeRun({ status: 'succeeded' })], 3), false);
  assert.equal(
    hasFlowRetrospectiveCandidate([makeRun({ status: 'cancelled', result: { definitionVersion: 3 } })], 3),
    false,
  );
  assert.equal(
    hasFlowRetrospectiveCandidate([makeRun({ status: 'failed', result: { definitionVersion: 2 } })], 3),
    false,
  );
  assert.equal(
    hasFlowRetrospectiveCandidate([makeRun({ status: 'failed', result: { definitionVersion: 3 } })], 3),
    true,
  );
  assert.equal(
    hasFlowRetrospectiveCandidate(
      [makeRun({ status: 'succeeded', result: { definitionVersion: 3, browserAuthRequired: true } })],
      3,
    ),
    true,
  );
  assert.equal(
    hasFlowRetrospectiveCandidate([makeRun({ status: 'succeeded', result: { unattendedBlocked: true } })], 3),
    true,
  );
});

test('formatFlowStepBackLabel formats numbered step titles with instruction fallback', () => {
  const steps = [
    { id: 'a', title: ' Fetch Metrics ', instruction: 'fetch' },
    { id: 'b', title: '   ', instruction: 'Summarize output' },
  ];
  assert.equal(formatFlowStepBackLabel(steps, 'a', 'Overview'), '1. Fetch Metrics');
  assert.equal(formatFlowStepBackLabel(steps, 'b', 'Overview'), '2. Summarize output');
  assert.equal(formatFlowStepBackLabel(steps, 'missing', 'Overview'), 'Overview');
});

test('needsRequiredFlowInputPrompt prompts only for required fields missing both defaults and prior values', () => {
  const fields = [
    { name: 'repo', required: true },
    { name: 'branch', required: true, defaultValue: 'main' },
    { name: 'tags', required: true },
    { name: 'note', required: false },
  ];
  assert.equal(needsRequiredFlowInputPrompt(fields, undefined), true);
  assert.equal(needsRequiredFlowInputPrompt(fields, { repo: 'tidehand', tags: [] }), true);
  assert.equal(needsRequiredFlowInputPrompt(fields, { repo: 'tidehand', tags: ['v1'] }), false);
});
