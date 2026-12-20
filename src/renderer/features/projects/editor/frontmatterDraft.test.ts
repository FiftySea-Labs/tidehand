import assert from 'node:assert/strict';
import test from 'node:test';
import { applyFrontmatterPatchToDraft, parseDraftFrontmatter } from './frontmatterDraft';

test('applyFrontmatterPatchToDraft patches YAML in place without altering body text or comments', () => {
  const original = [
    '---',
    '# Keep this comment',
    'title: NVDA Thesis',
    'status: watching',
    'tags:',
    '  - AI',
    '---',
    '# Unsaved Body Edit',
    '',
    'Important draft paragraph.',
  ].join('\n');

  const updated = applyFrontmatterPatchToDraft(original, {
    status: 'holding',
    tags: ['AI', 'Compute'],
    conviction: 5,
  });

  assert.ok(updated.includes('# Keep this comment'));
  assert.ok(updated.includes('# Unsaved Body Edit'));
  assert.ok(updated.includes('Important draft paragraph.'));

  const parsed = parseDraftFrontmatter(updated);
  assert.deepEqual(parsed, {
    title: 'NVDA Thesis',
    status: 'holding',
    tags: ['AI', 'Compute'],
    conviction: 5,
  });

  // Removing all keys strips frontmatter delimiter cleanly while preserving body
  const stripped = applyFrontmatterPatchToDraft(updated, {
    title: null,
    status: null,
    tags: null,
    conviction: null,
  });
  assert.equal(stripped, '# Unsaved Body Edit\n\nImportant draft paragraph.');
  assert.equal(parseDraftFrontmatter(stripped), undefined);
});
