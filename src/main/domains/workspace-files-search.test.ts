import { equal, ok } from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openWorkspace } from '../storage/sqlite';
import { createWorkspaceFiles, resolveEntriesConcurrently, type WorkspaceFileEntry } from './workspace-files';

test('workspace.listFiles, workspace.tree, and listMentionEntries normalize Unicode NFC/NFD when matching', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'tidehand-ws-nfc-data-'));
  const wsRoot = mkdtempSync(join(tmpdir(), 'tidehand-ws-nfc-work-'));
  const store = openWorkspace(dataRoot);
  try {
    // Store NFD filename on disk (`e` + combining acute accent U+0301) and query with NFC (`é` U+00E9).
    const nfdName = 'cafe\u0301-notes.md';
    const nfcQuery = 'caf\u00e9';
    writeFileSync(join(wsRoot, nfdName), 'hello', 'utf8');

    const wf = createWorkspaceFiles(store, () => ({ id: 'bot-1', workspacePath: wsRoot }));

    const listed = (await wf.handlers['workspace.listFiles']!({
      botId: 'bot-1',
      query: nfcQuery,
    })) as { items: WorkspaceFileEntry[] };
    ok(
      listed.items.some((item) => item.name.normalize('NFC') === nfdName.normalize('NFC')),
      `workspace.listFiles missed NFD file when queried with NFC "${nfcQuery}": got ${JSON.stringify(listed.items)}`,
    );

    const tree = (await wf.handlers['workspace.tree']!({
      botId: 'bot-1',
      query: nfcQuery,
    })) as { items: WorkspaceFileEntry[] };
    ok(
      tree.items.some((item) => item.name.normalize('NFC') === nfdName.normalize('NFC')),
      `workspace.tree missed NFD file when queried with NFC "${nfcQuery}": got ${JSON.stringify(tree.items)}`,
    );

    const mentions = await wf.listMentionEntries('bot-1', nfcQuery);
    ok(
      mentions.items.some((item) => item.name.normalize('NFC') === nfdName.normalize('NFC')),
      `listMentionEntries missed NFD file when queried with NFC "${nfcQuery}": got ${JSON.stringify(mentions.items)}`,
    );
  } finally {
    store.close();
    rmSync(wsRoot, { recursive: true, force: true });
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('workspace search prioritizes basename matches over earlier alphabetical directory-path matches', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'tidehand-ws-bucket-data-'));
  const wsRoot = mkdtempSync(join(tmpdir(), 'tidehand-ws-bucket-work-'));
  const store = openWorkspace(dataRoot);
  try {
    const noisyDir = join(wsRoot, 'aaa-report');
    const targetDir = join(wsRoot, 'zzz');
    mkdirSync(noisyDir, { recursive: true });
    mkdirSync(targetDir, { recursive: true });

    for (let i = 0; i < 300; i += 1) {
      writeFileSync(join(noisyDir, `item-${String(i).padStart(3, '0')}.txt`), 'noise', 'utf8');
    }
    writeFileSync(join(targetDir, 'report.md'), 'target', 'utf8');

    const wf = createWorkspaceFiles(store, () => ({ id: 'bot-1', workspacePath: wsRoot }));

    const listed = (await wf.handlers['workspace.listFiles']!({
      botId: 'bot-1',
      query: 'report',
      limit: 20,
    })) as { items: WorkspaceFileEntry[] };
    ok(
      listed.items.some((item) => item.displayPath === 'zzz/report.md'),
      `workspace.listFiles dropped zzz/report.md behind aaa-report/*: got ${listed.items
        .slice(0, 5)
        .map((i) => i.displayPath)
        .join(', ')}`,
    );
    ok(
      listed.items[0]?.displayPath === 'zzz/report.md',
      `Expected basename match zzz/report.md first in listFiles, got ${listed.items[0]?.displayPath}`,
    );

    const tree = (await wf.handlers['workspace.tree']!({
      botId: 'bot-1',
      query: 'report',
      limit: 20,
    })) as { items: WorkspaceFileEntry[] };
    ok(
      tree.items.some((item) => item.displayPath === 'zzz/report.md'),
      `workspace.tree dropped zzz/report.md behind aaa-report/*: got ${tree.items
        .slice(0, 5)
        .map((i) => i.displayPath)
        .join(', ')}`,
    );

    const mentions = await wf.listMentionEntries('bot-1', 'report', 20);
    ok(
      mentions.items.some((item) => item.relPath === 'zzz/report.md'),
      `listMentionEntries dropped zzz/report.md behind aaa-report/*: got ${mentions.items
        .slice(0, 5)
        .map((i) => i.relPath)
        .join(', ')}`,
    );
  } finally {
    store.close();
    rmSync(wsRoot, { recursive: true, force: true });
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('resolveEntriesConcurrently truncates huge flat directories to remainingBudget before realpath/stat I/O', async () => {
  const wsRoot = mkdtempSync(join(tmpdir(), 'tidehand-ws-budget-'));
  try {
    const realRoot = realpathSync(wsRoot);
    const entries: Array<{ name: string }> = [];
    for (let i = 0; i < 40; i += 1) {
      const name = `file-${String(i).padStart(3, '0')}.txt`;
      writeFileSync(join(realRoot, name), 'ok', 'utf8');
      entries.push({ name });
    }
    const { resolved, truncatedByBudget } = await resolveEntriesConcurrently(realRoot, realRoot, entries, 7);
    equal(truncatedByBudget, true);
    equal(resolved.length, 7);
    equal(resolved[0]?.name, 'file-000.txt');
    equal(resolved[6]?.name, 'file-006.txt');

    const zero = await resolveEntriesConcurrently(realRoot, realRoot, entries, 0);
    equal(zero.truncatedByBudget, true);
    equal(zero.resolved.length, 0);
  } finally {
    rmSync(wsRoot, { recursive: true, force: true });
  }
});

test('workspace search normalizes backslash queries and avoids prematurely dropping exact basename matches in listFiles', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'tidehand-ws-exact-data-'));
  const wsRoot = mkdtempSync(join(tmpdir(), 'tidehand-ws-exact-work-'));
  const store = openWorkspace(dataRoot);
  try {
    const earlierDir = join(wsRoot, 'aaa');
    const laterDir = join(wsRoot, 'zzz');
    mkdirSync(earlierDir, { recursive: true });
    mkdirSync(laterDir, { recursive: true });

    // Create 30 earlier substring basename matches before the exact match in `zzz/report.md`.
    for (let i = 0; i < 30; i += 1) {
      writeFileSync(join(earlierDir, `prefix-report-${String(i).padStart(2, '0')}.md`), 'noise', 'utf8');
    }
    writeFileSync(join(laterDir, 'report.md'), 'exact', 'utf8');

    const wf = createWorkspaceFiles(store, () => ({ id: 'bot-1', workspacePath: wsRoot }));

    const exactNameListed = (await wf.handlers['workspace.listFiles']!({
      botId: 'bot-1',
      query: 'report.md',
      limit: 10,
    })) as { items: WorkspaceFileEntry[] };
    equal(
      exactNameListed.items[0]?.displayPath,
      'zzz/report.md',
      'Exact basename match must not be truncated by earlier substring matches and must rank first',
    );

    const exactStemListed = (await wf.handlers['workspace.listFiles']!({
      botId: 'bot-1',
      query: 'report',
      limit: 10,
    })) as { items: WorkspaceFileEntry[] };
    equal(
      exactStemListed.items[0]?.displayPath,
      'zzz/report.md',
      'Exact basename stem match must not be dropped behind >limit earlier substring hits and must rank first',
    );

    // Backslash path query (Windows-style) must normalize to forward slashes across listFiles, tree, and mentions.
    const backslashList = (await wf.handlers['workspace.listFiles']!({
      botId: 'bot-1',
      query: 'zzz\\report.md',
    })) as { items: WorkspaceFileEntry[] };
    equal(backslashList.items[0]?.displayPath, 'zzz/report.md');

    const backslashTree = (await wf.handlers['workspace.tree']!({
      botId: 'bot-1',
      query: 'zzz\\report.md',
    })) as { items: WorkspaceFileEntry[] };
    ok(backslashTree.items.some((item) => item.displayPath === 'zzz/report.md'));

    const backslashMentions = await wf.listMentionEntries('bot-1', 'zzz\\report.md');
    ok(backslashMentions.items.some((item) => item.relPath === 'zzz/report.md'));
  } finally {
    store.close();
    rmSync(wsRoot, { recursive: true, force: true });
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
