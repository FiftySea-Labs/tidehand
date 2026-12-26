import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveProjectFileLinkCandidate } from './project-file-links';

test('resolveProjectFileLinkCandidate resolves file:// URLs with spaces and CJK using projectRootPath', () => {
  const root = '/Users/alice/Library/Mobile Documents/com~apple~CloudDocs/创客';
  const res = resolveProjectFileLinkCandidate({
    rawPath:
      'file:///Users/alice/Library/Mobile%20Documents/com~apple~CloudDocs/%E5%88%9B%E5%AE%A2/%E9%A1%B9%E7%9B%AE/Playmobil%E8%BD%A6%E8%BD%AE%E5%8D%A1%E6%89%A3%E8%BF%98%E5%8E%9F/README.md',
    projectRootPath: root,
    folderLabel: '创客',
  });
  assert.deepEqual(res, {
    relPath: '项目/Playmobil车轮卡扣还原/README.md',
    isExplicitDir: false,
  });
});

test('resolveProjectFileLinkCandidate strips :line:col and #L suffixes and preserves explicit directory links', () => {
  const root = '/Users/alice/Projects/Maker';
  const withLine = resolveProjectFileLinkCandidate({
    rawPath: '/Users/alice/Projects/Maker/02-CAD/clip.py:42:8',
    projectRootPath: root,
  });
  assert.deepEqual(withLine, {
    relPath: '02-CAD/clip.py',
    isExplicitDir: false,
    lineNumber: 42,
  });

  const withHash = resolveProjectFileLinkCandidate({
    rawPath: 'file:///Users/alice/Projects/Maker/README.md#L18-L24',
    projectRootPath: root,
  });
  assert.deepEqual(withHash, {
    relPath: 'README.md',
    isExplicitDir: false,
    lineNumber: 18,
  });

  const explicitDir = resolveProjectFileLinkCandidate({
    rawPath: '/Users/alice/Projects/Maker/02-CAD/export/',
    projectRootPath: root,
  });
  assert.deepEqual(explicitDir, {
    relPath: '02-CAD/export',
    isExplicitDir: true,
  });
});

test('resolveProjectFileLinkCandidate supports Windows file:// and backslash paths', () => {
  const res = resolveProjectFileLinkCandidate({
    rawPath: 'file:///C:/Users/Alice/Maker/docs/spec.md#L9',
    projectRootPath: 'C:\\Users\\Alice\\Maker',
  });
  assert.deepEqual(res, {
    relPath: 'docs/spec.md',
    isExplicitDir: false,
    lineNumber: 9,
  });
});

test('resolveProjectFileLinkCandidate falls back to folderLabel for remote clients without projectRootPath', () => {
  const res = resolveProjectFileLinkCandidate({
    rawPath: '/Users/alice/Library/Mobile Documents/com~apple~CloudDocs/创客/项目/Playmobil/README.md',
    folderLabel: '创客',
  });
  assert.deepEqual(res, {
    relPath: '项目/Playmobil/README.md',
    isExplicitDir: false,
  });

  const rootRes = resolveProjectFileLinkCandidate({
    rawPath: '/Users/alice/Library/Mobile Documents/com~apple~CloudDocs/创客',
    folderLabel: '创客',
  });
  assert.deepEqual(rootRes, {
    relPath: '',
    isExplicitDir: true,
  });
});

test('resolveProjectFileLinkCandidate rejects external paths, traversal, and internal metadata paths', () => {
  const root = '/Users/alice/Projects/创客';
  // Strictly outside known projectRootPath (even if folderLabel appeared elsewhere)
  assert.equal(
    resolveProjectFileLinkCandidate({
      rawPath: '/Users/alice/Library/Application Support/TideHand/workspace/bots/bot-1/.venv-bambu/bin/python',
      projectRootPath: root,
      folderLabel: '创客',
    }),
    null,
  );
  // Path traversal
  assert.equal(
    resolveProjectFileLinkCandidate({
      rawPath: '../secret.txt',
      projectRootPath: root,
    }),
    null,
  );
  // Internal .tidehand / .git
  assert.equal(
    resolveProjectFileLinkCandidate({
      rawPath: '/Users/alice/Projects/创客/.tidehand/project.json',
      projectRootPath: root,
    }),
    null,
  );
  assert.equal(
    resolveProjectFileLinkCandidate({
      rawPath: '.git/config',
      folderLabel: '创客',
    }),
    null,
  );
  // Relative path works cleanly
  assert.deepEqual(
    resolveProjectFileLinkCandidate({
      rawPath: './项目/Playmobil/README.md',
      folderLabel: '创客',
    }),
    {
      relPath: '项目/Playmobil/README.md',
      isExplicitDir: false,
    },
  );
});
