import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyInlineLink } from './inline-links';
import { resolveProjectFileLinkCandidate } from './project-file-links';

test('resolveProjectFileLinkCandidate resolves file:// URLs with spaces and CJK using projectRootPath', () => {
  const root = '/Users/alice/Library/Mobile Documents/com~apple~CloudDocs/笔记';
  const res = resolveProjectFileLinkCandidate({
    rawPath:
      'file:///Users/alice/Library/Mobile%20Documents/com~apple~CloudDocs/%E7%AC%94%E8%AE%B0/%E6%96%B9%E6%A1%88%E8%AE%BE%E8%AE%A1/%E6%A0%B7%E4%BE%8B%E9%A1%B9%E7%9B%AE/README.md',
    projectRootPath: root,
    folderLabel: '笔记',
  });
  assert.deepEqual(res, {
    relPath: '方案设计/样例项目/README.md',
    isExplicitDir: false,
  });
});

test('resolveProjectFileLinkCandidate strips :line:col, :line-end, and #L ranges and preserves explicit directory links', () => {
  const root = '/Users/alice/Projects/Studio';
  const withLine = resolveProjectFileLinkCandidate({
    rawPath: '/Users/alice/Projects/Studio/02-CAD/part.py:42:8',
    projectRootPath: root,
  });
  assert.deepEqual(withLine, {
    relPath: '02-CAD/part.py',
    isExplicitDir: false,
    lineNumber: 42,
  });

  const withHash = resolveProjectFileLinkCandidate({
    rawPath: 'file:///Users/alice/Projects/Studio/README.md#L18-L24',
    projectRootPath: root,
  });
  assert.deepEqual(withHash, {
    relPath: 'README.md',
    isExplicitDir: false,
    lineNumber: 18,
    lineEnd: 24,
  });

  const withColonRange = resolveProjectFileLinkCandidate({
    rawPath: '/Users/alice/Projects/Studio/README.md:18-24',
    projectRootPath: root,
  });
  assert.deepEqual(withColonRange, {
    relPath: 'README.md',
    isExplicitDir: false,
    lineNumber: 18,
    lineEnd: 24,
  });

  // macOS `/var` / `/tmp` symlink aliases match canonical `/private/var` / `/private/tmp` roots
  const macAlias = resolveProjectFileLinkCandidate({
    rawPath: '/var/folders/xx/Studio/README.md:18-24',
    projectRootPath: '/private/var/folders/xx/Studio',
  });
  assert.deepEqual(macAlias, {
    relPath: 'README.md',
    isExplicitDir: false,
    lineNumber: 18,
    lineEnd: 24,
  });

  const explicitDir = resolveProjectFileLinkCandidate({
    rawPath: '/Users/alice/Projects/Studio/02-CAD/export/',
    projectRootPath: root,
  });
  assert.deepEqual(explicitDir, {
    relPath: '02-CAD/export',
    isExplicitDir: true,
  });
});

test('chained classifyInlineLink -> resolveProjectFileLinkCandidate handles #L ranges, :line:col, CJK relative/absolute paths, and literal %20 filenames', () => {
  const root = '/Users/alice/Projects/笔记';

  // P0-2: #L18-L24 normalized by classifyInlineLink to `:18-24`
  const rangeLink = classifyInlineLink('file:///Users/alice/Projects/%E7%AC%94%E8%AE%B0/README.md#L18-L24', 'README');
  assert.equal(rangeLink?.action, 'copy_path');
  assert.equal(rangeLink?.copyPath, '/Users/alice/Projects/笔记/README.md:18-24');
  assert.deepEqual(resolveProjectFileLinkCandidate({ rawPath: rangeLink!.copyPath!, projectRootPath: root }), {
    relPath: 'README.md',
    isExplicitDir: false,
    lineNumber: 18,
    lineEnd: 24,
  });

  // P0-3: CJK relative paths, CJK absolute paths, and :line:col
  const cjkRel = classifyInlineLink('./方案设计/样例项目/README.md', 'README.md');
  assert.equal(cjkRel?.action, 'copy_path');
  assert.deepEqual(resolveProjectFileLinkCandidate({ rawPath: cjkRel!.copyPath!, folderLabel: '笔记' }), {
    relPath: '方案设计/样例项目/README.md',
    isExplicitDir: false,
  });

  const cjkAbs = classifyInlineLink('/Users/alice/Projects/笔记/方案设计/说明.md', '说明.md');
  assert.equal(cjkAbs?.action, 'copy_path');
  assert.deepEqual(resolveProjectFileLinkCandidate({ rawPath: cjkAbs!.copyPath!, projectRootPath: root }), {
    relPath: '方案设计/说明.md',
    isExplicitDir: false,
  });

  const lineCol = classifyInlineLink('02-CAD/part.py:42:8', 'part.py');
  assert.equal(lineCol?.action, 'copy_path');
  assert.deepEqual(resolveProjectFileLinkCandidate({ rawPath: lineCol!.copyPath!, projectRootPath: root }), {
    relPath: '02-CAD/part.py',
    isExplicitDir: false,
    lineNumber: 42,
  });

  // P1-4: Literal `%20` in filename must NOT be double-decoded
  const pctLink = classifyInlineLink('file:///Users/alice/Projects/%E7%AC%94%E8%AE%B0/50%2520off.md', '50%20off.md');
  assert.equal(pctLink?.copyPath, '/Users/alice/Projects/笔记/50%20off.md');
  assert.deepEqual(resolveProjectFileLinkCandidate({ rawPath: pctLink!.copyPath!, projectRootPath: root }), {
    relPath: '50%20off.md',
    isExplicitDir: false,
  });
});

test('resolveProjectFileLinkCandidate supports Windows file:// and backslash paths', () => {
  const res = resolveProjectFileLinkCandidate({
    rawPath: 'file:///C:/Users/Alice/Studio/docs/spec.md#L9',
    projectRootPath: 'C:\\Users\\Alice\\Studio',
  });
  assert.deepEqual(res, {
    relPath: 'docs/spec.md',
    isExplicitDir: false,
    lineNumber: 9,
  });
});

test('resolveProjectFileLinkCandidate falls back to folderLabel for remote clients without projectRootPath', () => {
  const res = resolveProjectFileLinkCandidate({
    rawPath: '/Users/alice/Library/Mobile Documents/com~apple~CloudDocs/笔记/方案设计/样例/README.md',
    folderLabel: '笔记',
  });
  assert.deepEqual(res, {
    relPath: '方案设计/样例/README.md',
    isExplicitDir: false,
  });

  const rootRes = resolveProjectFileLinkCandidate({
    rawPath: '/Users/alice/Library/Mobile Documents/com~apple~CloudDocs/笔记',
    folderLabel: '笔记',
  });
  assert.deepEqual(rootRes, {
    relPath: '',
    isExplicitDir: true,
  });
});

test('resolveProjectFileLinkCandidate rejects external paths, traversal, and internal metadata paths', () => {
  const root = '/Users/alice/Projects/笔记';
  assert.equal(
    resolveProjectFileLinkCandidate({
      rawPath: '/Users/alice/Library/Application Support/TideHand/workspace/bots/bot-1/.venv/bin/python',
      projectRootPath: root,
      folderLabel: '笔记',
    }),
    null,
  );
  assert.equal(
    resolveProjectFileLinkCandidate({
      rawPath: '../secret.txt',
      projectRootPath: root,
    }),
    null,
  );
  assert.equal(
    resolveProjectFileLinkCandidate({
      rawPath: '/Users/alice/Projects/笔记/.tidehand/project.json',
      projectRootPath: root,
    }),
    null,
  );
  assert.equal(
    resolveProjectFileLinkCandidate({
      rawPath: '.git/config',
      folderLabel: '笔记',
    }),
    null,
  );
  assert.deepEqual(
    resolveProjectFileLinkCandidate({
      rawPath: './方案设计/样例/README.md',
      folderLabel: '笔记',
    }),
    {
      relPath: '方案设计/样例/README.md',
      isExplicitDir: false,
    },
  );
});
