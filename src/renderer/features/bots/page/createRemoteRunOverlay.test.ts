import assert from 'node:assert/strict';
import test from 'node:test';
import type { Run } from '../../../../shared/host';
import { mergeRemoteRunOverlay } from './createRemoteRunOverlay';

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
