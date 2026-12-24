import assert from 'node:assert/strict';
import test from 'node:test';
import type { RunStep } from '../../../shared/host';
import { summarizeSettledStepCategories } from './step-rail-summary';

function makeStep(overrides: Partial<RunStep>): RunStep {
  return {
    id: 's1',
    kind: 'tool',
    name: 'generic_step',
    label: 'Step',
    status: 'confirmed',
    startedAt: 1000,
    ...overrides,
  };
}

test('summarizeSettledStepCategories groups recognized tool categories in stable order', () => {
  const steps: RunStep[] = [
    makeStep({ id: '1', name: 'read_file', label: 'Read CSS' }),
    makeStep({ id: '2', name: 'grep_search', label: 'Search classes' }),
    makeStep({ id: '3', name: 'run_shell', label: 'Run build' }),
  ];
  assert.deepEqual(summarizeSettledStepCategories(steps), [
    { category: 'read', count: 2 },
    { category: 'shell', count: 1 },
  ]);
});

test('summarizeSettledStepCategories prioritizes step.name and classifies web_search accurately', () => {
  const steps: RunStep[] = [
    makeStep({ id: '1', name: 'web_search', label: 'Search docs' }),
    makeStep({ id: '2', name: 'read_file', label: 'Read shell-tool.ts' }),
    makeStep({ id: '3', name: 'read_file', label: 'Read write-ops.ts' }),
  ];
  assert.deepEqual(summarizeSettledStepCategories(steps), [
    { category: 'read', count: 2 },
    { category: 'web', count: 1 },
  ]);
});

test('summarizeSettledStepCategories returns empty array for empty or generic steps', () => {
  assert.deepEqual(summarizeSettledStepCategories([]), []);
  assert.deepEqual(summarizeSettledStepCategories([makeStep({ label: 'Summarize output' })]), []);
});
