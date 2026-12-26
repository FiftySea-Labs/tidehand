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
      'file:///Users/alice/Library/Mobile%20Documents/com~apple~CloudDocs/%E5%88%9B%E5%AE%A2/%E9%A1%B9%E7%9B%AE/Playmobil%E8%BD%A6%E8%BD%AE%E5%8D%A1%E6%89%A3%E8%BF%98%E5%8E%9F/README.md',
    projectId: 'prj-1',
    folderLabel: '创客',
    isOnline: true,
    supportsV2: true,
    readProjectFile: async (_pid, relPath) => makeFileResult(relPath),
    listProjectDir: async (_inp) => makeDirResult(''),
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
  assert.equal(openedRelPath, '项目/Playmobil车轮卡扣还原/README.md');
});

test('openProjectLocalLink opens explicit or extensionless directories in the folder browser', async () => {
  let openedDir = '';
  const handled = await openProjectLocalLink({
    rawPath: '/Users/alice/CloudDocs/创客/项目/Playmobil车轮卡扣还原',
    projectId: 'prj-1',
    folderLabel: '创客',
    isOnline: true,
    supportsV2: true,
    readProjectFile: async () => {
      throw new Error('FILE_NOT_FOUND');
    },
    listProjectDir: async ({ relDir }) => makeDirResult(relDir ?? ''),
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
  assert.equal(openedDir, '项目/Playmobil车轮卡扣还原');
});

test('openProjectLocalLink returns false cleanly for external or missing paths', async () => {
  let readCalls = 0;
  const external = await openProjectLocalLink({
    rawPath: '/Users/alice/Library/Application Support/TideHand/workspace/bots/bot-1/.venv-bambu/bin/python',
    projectId: 'prj-1',
    folderLabel: '创客',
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
    rawPath: '项目/nonexistent.stl',
    projectId: 'prj-1',
    folderLabel: '创客',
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
