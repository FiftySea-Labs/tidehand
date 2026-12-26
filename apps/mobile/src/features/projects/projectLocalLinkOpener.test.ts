import assert from 'node:assert/strict';
import test from 'node:test';
import { openProjectLocalLink } from './projectLocalLinkOpener';
import type { MobileProjectDirResponse, MobileProjectFileReadResult } from './projectClient';

function makeFileResult(relPath: string): MobileProjectFileReadResult {
  return {
    relPath,
    name: relPath.split('/').pop() ?? relPath,
    ext: '.md',
    size: 42,
    mtimeMs: 1000,
    content: '# Hello',
    sha256: 'abc',
    capability: {
      relPath,
      tier: 'editable',
      editable: true,
      aiReadOnly: false,
    },
  };
}

function makeDirResult(relDir: string): MobileProjectDirResponse {
  return {
    relDir,
    entries: [],
    pinnedEntries: [],
    aiReadOnlyDir: false,
    truncated: false,
  };
}

test('openProjectLocalLink opens a file:// project link in-app via folderLabel fallback', async () => {
  let openedRelPath = '';
  const handled = await openProjectLocalLink({
    rawPath:
      'file:///Users/alice/Library/Mobile%20Documents/com~apple~CloudDocs/%E7%AC%94%E8%AE%B0/%E6%96%B9%E6%A1%88%E8%AE%BE%E8%AE%A1/%E6%A0%B7%E4%BE%8B/README.md',
    projectId: 'prj-1',
    folderLabel: '笔记',
    isOnline: true,
    supportsV2: true,
    readProjectFile: async (_pid, relPath) => makeFileResult(relPath),
    listProjectDir: async () => makeDirResult(''),
    listProjectConversations: async () => [],
    listProjectBacklinks: async () => [],
    onOpenedFile: ({ file }) => {
      openedRelPath = file.relPath;
    },
    onOpenedDir: () => {
      assert.fail('should not open dir for file link');
    },
  });

  assert.equal(handled, true);
  assert.equal(openedRelPath, '方案设计/样例/README.md');
});

test('openProjectLocalLink opens dotted directories when host readProjectFile throws INVALID_FIELD and preserves dir query opts', async () => {
  let openedDir = '';
  let capturedListInput: Record<string, unknown> | null = null;
  const handled = await openProjectLocalLink({
    rawPath: '/Users/alice/CloudDocs/笔记/releases/v1.0',
    projectId: 'prj-1',
    folderLabel: '笔记',
    isOnline: true,
    supportsV2: true,
    dirFilter: 'md',
    dirSort: 'recent',
    includeFrontmatter: true,
    readProjectFile: async () => {
      throw new Error('INVALID_FIELD');
    },
    listProjectDir: async (input) => {
      capturedListInput = input as unknown as Record<string, unknown>;
      return makeDirResult(input.relDir ?? '');
    },
    listProjectConversations: async () => [],
    listProjectBacklinks: async () => [],
    onOpenedFile: () => {
      assert.fail('should not open file');
    },
    onOpenedDir: (relDir) => {
      openedDir = relDir;
    },
  });

  assert.equal(handled, true);
  assert.equal(openedDir, 'releases/v1.0');
  assert.deepEqual(capturedListInput, {
    projectId: 'prj-1',
    relDir: 'releases/v1.0',
    filter: 'md',
    sort: 'recent',
    includeFrontmatter: true,
  });
});

test('openProjectLocalLink returns false cleanly for external or missing paths', async () => {
  let readCalls = 0;
  const external = await openProjectLocalLink({
    rawPath: '/Users/alice/Library/Application Support/TideHand/workspace/bots/bot-1/.venv/bin/python',
    projectId: 'prj-1',
    folderLabel: '笔记',
    isOnline: true,
    supportsV2: true,
    readProjectFile: async () => {
      readCalls += 1;
      return makeFileResult('');
    },
    listProjectDir: async () => makeDirResult(''),
    listProjectConversations: async () => [],
    listProjectBacklinks: async () => [],
    onOpenedFile: () => {},
    onOpenedDir: () => {},
  });
  assert.equal(external, false);
  assert.equal(readCalls, 0);

  const missing = await openProjectLocalLink({
    rawPath: '方案设计/nonexistent.stl',
    projectId: 'prj-1',
    folderLabel: '笔记',
    isOnline: true,
    supportsV2: true,
    readProjectFile: async () => {
      throw new Error('FILE_NOT_FOUND');
    },
    listProjectDir: async () => {
      throw new Error('INVALID_DIRECTORY');
    },
    listProjectConversations: async () => [],
    listProjectBacklinks: async () => [],
    onOpenedFile: () => {},
    onOpenedDir: () => {},
  });
  assert.equal(missing, false);
});
