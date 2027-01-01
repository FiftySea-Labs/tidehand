import assert from 'node:assert/strict';
import test from 'node:test';
import {
  chatWithDocuments,
  isProjectRecentlyDeletedInSession,
  lastActiveProjectStorageKey,
  markProjectDeletedInSession,
  readingChatMode,
  reconcileRecentlyDeletedProjects,
  resolveExpandedProjectChatMode,
} from './project-reading';

test('reading starts minimized for files and folder views, preserves explicit layouts and restores full chat on exit', () => {
  const first = { kind: 'file', relPath: 'a.md' } as const;
  const next = { kind: 'file', relPath: 'b.pdf', pdfPage: 7 } as const;
  const folder = { kind: 'dir', relPath: 'A' } as const;
  assert.equal(readingChatMode('full', first), 'minimized');
  assert.equal(readingChatMode('full', folder), 'minimized');
  assert.equal(readingChatMode('split', next, folder), 'split');
  for (const layout of ['minimized', 'floating', 'split'] as const) {
    assert.equal(readingChatMode(layout, next, first), layout);
    assert.equal(readingChatMode(layout, folder, first), layout);
    assert.equal(readingChatMode(layout, undefined, first), 'full');
  }
  assert.equal(chatWithDocuments('split', true), 'floating');
  assert.equal(chatWithDocuments('minimized', true), 'minimized');
  assert.equal(resolveExpandedProjectChatMode(false), 'split');
  assert.equal(resolveExpandedProjectChatMode(true), 'floating');
});

test('scopes last-active project keys by host and principal and tracks recently deleted projects until list refresh', () => {
  assert.equal(lastActiveProjectStorageKey(), 'tidehand.project.lastActive.v1:local:owner');
  assert.equal(
    lastActiveProjectStorageKey({ hostId: 'host-2', effectiveAcl: { principalId: 'member-7' } }),
    'tidehand.project.lastActive.v1:host-2:member-7',
  );
  markProjectDeletedInSession('prj-del');
  assert.equal(isProjectRecentlyDeletedInSession('prj-del'), true);
  reconcileRecentlyDeletedProjects(new Set(['prj-del', 'prj-keep']));
  assert.equal(isProjectRecentlyDeletedInSession('prj-del'), true);
  reconcileRecentlyDeletedProjects(new Set(['prj-keep']));
  assert.equal(isProjectRecentlyDeletedInSession('prj-del'), false);
});
