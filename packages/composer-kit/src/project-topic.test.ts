import { offlineProjectSession } from './session-status';
import assert from 'node:assert/strict';
import test from 'node:test';
import { projectTopicSuggestion, projectTopicKey, projectTopicLabels } from './project-topic';

test('folder suggestions need a clear prior focus and an unseen target', () => {
  const refs = ['Notes/A/one.md', 'Notes/A/two.md', 'Notes/B/one.md'];
  const evaluate = (file?: string, paths = refs, count = 8) =>
    projectTopicSuggestion({ messageCount: count, referencedRelPaths: paths }, file);
  assert.equal(evaluate('Daily/2026/Dec/a.md')?.newTargetDir, 'Daily/2026');
  assert.equal(evaluate('Daily/next.md')?.currentFocusDir, 'Notes/A');
  assert.equal(evaluate('A/a.md', refs, 7), undefined);
  for (const file of [undefined, 'root.md', 'Notes/A/sub/x.md', 'notes/b/file.md', '../escape.md'])
    assert.equal(evaluate(file), undefined);
  for (const paths of [[], refs.slice(0, 1), [refs[0]!, refs[0]!], [...refs, 'Notes/B/two.md'], [...refs, 'C/c.md']]) {
    assert.equal(evaluate('Daily/new.md', paths), undefined);
  }
});

test('dismissals stay scoped to the visit, conversation and two-level target', () => {
  const first = projectTopicKey('scope', 's1', 'Daily/2026');
  assert.equal(first, projectTopicKey('scope', 's1', 'daily/2026'));
  assert.notEqual(first, projectTopicKey('scope', 's1', 'Daily/2027'));
  assert.notEqual(first, projectTopicKey('scope', 's2', 'Daily/2026'));
  assert.notEqual(first, projectTopicKey('another', 's1', 'Daily/2026'));
});

test('offline metadata drops live indicators without mutating the verified row', () => {
  for (const state of ['running', 'awaiting', 'unread_done', 'error'] as const) {
    const row = { runtimeSummary: { state, pendingAttentionCount: 0, queuedCount: 0, unreadDone: false } };
    assert.equal(
      offlineProjectSession(row).runtimeSummary?.state,
      ['running', 'awaiting'].includes(state) ? undefined : state,
    );
    assert.equal(row.runtimeSummary.state, state);
  }
});

test('topic labels retain distinct parents for same-named directories and bound long names', () => {
  assert.deepEqual(projectTopicLabels('East/Week', 'West/Week'), { dir: 'East/Week', target: 'West/Week' });
  assert.deepEqual(projectTopicLabels('East/This', 'West/Last'), { dir: 'This', target: 'Last' });
  assert.equal(projectTopicLabels('A', '1234567890abcdefghij').target, '1234567…cdefghij');
});
