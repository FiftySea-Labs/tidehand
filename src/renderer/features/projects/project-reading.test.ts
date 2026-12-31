import assert from 'node:assert/strict';
import test from 'node:test';
import { chatWithDocuments, readingChatMode } from './project-reading';

test('reading starts minimized, preserves explicit layouts and restores full chat on exit', () => {
  const first = { kind: 'file', relPath: 'a.md' } as const;
  const next = { kind: 'file', relPath: 'b.pdf', pdfPage: 7 } as const;
  const folder = { kind: 'dir', relPath: 'A' } as const;
  assert.equal(readingChatMode('full', first), 'minimized');
  assert.equal(readingChatMode('full', folder), 'split');
  assert.equal(readingChatMode('split', next, folder), 'minimized');
  for (const layout of ['minimized', 'floating', 'split'] as const) {
    assert.equal(readingChatMode(layout, next, first), layout);
    assert.equal(readingChatMode(layout, undefined, first), 'full');
  }
  assert.equal(chatWithDocuments('split', true), 'floating');
  assert.equal(chatWithDocuments('minimized', true), 'minimized');
});
