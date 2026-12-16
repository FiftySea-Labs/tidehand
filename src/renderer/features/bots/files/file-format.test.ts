import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decodeComposerFileDrag,
  encodeComposerFileDrag,
  formatFileTimestamp,
  renameSelectionRange,
  sortWorkspaceEntries,
  splitDisplayPath,
  validateEntryNameClient,
  type WorkspaceTreeEntry,
} from './file-format';

const sampleEntries: WorkspaceTreeEntry[] = [
  { path: '/w/b.ts', displayPath: 'b.ts', name: 'b.ts', rootLabel: 'w', size: 100, mtimeMs: 1_000, kind: 'file' },
  { path: '/w/a.ts', displayPath: 'a.ts', name: 'a.ts', rootLabel: 'w', size: 500, mtimeMs: 3_000, kind: 'file' },
  { path: '/w/src', displayPath: 'src', name: 'src', rootLabel: 'w', size: 0, mtimeMs: 2_000, kind: 'directory' },
  { path: '/w/docs', displayPath: 'docs', name: 'docs', rootLabel: 'w', size: 0, mtimeMs: 4_000, kind: 'directory' },
];

test('sortWorkspaceEntries always keeps directories first and sorts by name, modified, or size', () => {
  assert.deepEqual(
    sortWorkspaceEntries(sampleEntries, 'name').map((e) => e.name),
    ['docs', 'src', 'a.ts', 'b.ts'],
  );
  assert.deepEqual(
    sortWorkspaceEntries(sampleEntries, 'modified').map((e) => e.name),
    ['docs', 'src', 'a.ts', 'b.ts'],
  );
  assert.deepEqual(
    sortWorkspaceEntries(sampleEntries, 'size').map((e) => e.name),
    ['docs', 'src', 'a.ts', 'b.ts'],
  );

  const reversed = sortWorkspaceEntries(
    [
      { ...sampleEntries[0]!, mtimeMs: 9_000, size: 10 },
      { ...sampleEntries[1]!, mtimeMs: 1_000, size: 900 },
    ],
    'modified',
  );
  assert.deepEqual(
    reversed.map((e) => e.name),
    ['b.ts', 'a.ts'],
  );
});

test('renameSelectionRange highlights only basename stem for regular files and full name for dirs/dotfiles', () => {
  assert.deepEqual(renameSelectionRange('report.final.md', 'file'), [0, 12]);
  assert.deepEqual(renameSelectionRange('.gitignore', 'file'), [0, 10]);
  assert.deepEqual(renameSelectionRange('README', 'file'), [0, 6]);
  assert.deepEqual(renameSelectionRange('v1.2.0', 'directory'), [0, 6]);
});

test('splitDisplayPath, validateEntryNameClient, and composer drag codec handle edge cases cleanly', () => {
  assert.deepEqual(splitDisplayPath('src/features/app.ts'), { base: 'app.ts', parent: 'src/features' });
  assert.deepEqual(splitDisplayPath('README.md'), { base: 'README.md', parent: '' });

  assert.equal(validateEntryNameClient('  '), 'empty');
  assert.equal(validateEntryNameClient('..'), 'invalid');
  assert.equal(validateEntryNameClient('a/b.ts'), 'invalid');
  assert.equal(validateEntryNameClient('notes.md'), null);

  const encoded = encodeComposerFileDrag({ kind: 'file', relPath: 'src/app.ts', name: 'app.ts' });
  assert.deepEqual(decodeComposerFileDrag(encoded), { kind: 'file', relPath: 'src/app.ts', name: 'app.ts' });
  assert.equal(decodeComposerFileDrag('not-json'), undefined);
});

test('formatFileTimestamp formats today, yesterday, same-year, and cross-year concisely', () => {
  const now = new Date(2026, 11, 16, 15, 30, 0).getTime();
  const todayTs = new Date(2026, 11, 16, 9, 5, 0).getTime();
  const yesterdayTs = new Date(2026, 11, 15, 18, 0, 0).getTime();
  const sameYearTs = new Date(2026, 4, 3, 12, 0, 0).getTime();
  const prevYearTs = new Date(2025, 1, 8, 12, 0, 0).getTime();

  assert.equal(formatFileTimestamp(todayTs, 'zh-CN', '昨天', now), '09:05');
  assert.equal(formatFileTimestamp(yesterdayTs, 'zh-CN', '昨天', now), '昨天');
  assert.equal(formatFileTimestamp(yesterdayTs, 'en-US', 'Yesterday', now), 'Yesterday');
  assert.ok(formatFileTimestamp(sameYearTs, 'en-US', 'Yesterday', now).includes('May'));
  assert.ok(formatFileTimestamp(prevYearTs, 'en-US', 'Yesterday', now).includes('2025'));
});
