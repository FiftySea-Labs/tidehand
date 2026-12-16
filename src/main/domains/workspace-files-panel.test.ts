import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openWorkspace } from '../storage/sqlite';
import { createWorkspaceFiles, validateWorkspaceEntryName, type WorkspaceFileEntry } from './workspace-files';
import { createWorkspaceWatcher } from './workspace-watcher';

test('workspace.listDir lazy-lists entries with mtimeMs, honors includeHidden while blocking .env and symlink escapes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'th-ws-panel-listdir-'));
  const wsRoot = join(root, 'workspace');
  const outsideRoot = join(root, 'outside');
  const readGrantRoot = join(root, 'granted-readonly');
  mkdirSync(join(wsRoot, 'src'), { recursive: true });
  mkdirSync(join(wsRoot, '.hidden-dir'), { recursive: true });
  mkdirSync(outsideRoot, { recursive: true });
  mkdirSync(readGrantRoot, { recursive: true });

  writeFileSync(join(wsRoot, 'README.md'), '# Hello\n', 'utf8');
  writeFileSync(join(wsRoot, 'src', 'app.ts'), 'export const x = 1;\n', 'utf8');
  writeFileSync(join(wsRoot, '.gitignore'), 'dist/\n', 'utf8');
  writeFileSync(join(wsRoot, '.env'), 'SECRET=topsecret\n', 'utf8');
  writeFileSync(join(outsideRoot, 'secret.txt'), 'outside', 'utf8');
  symlinkSync(join(outsideRoot, 'secret.txt'), join(wsRoot, 'escape.txt'));
  writeFileSync(join(readGrantRoot, 'guide.md'), 'readonly guide', 'utf8');

  const store = openWorkspace(join(root, 'data'));
  try {
    const wf = createWorkspaceFiles(store, () => ({ id: 'bot-1', workspacePath: wsRoot }));

    // Default: hides dotfiles and ignored dirs, blocks symlink escape & .env.
    const rootRes = (await wf.handlers['workspace.listDir']!({ botId: 'bot-1' })) as {
      roots: Array<{ label: string; writable: boolean }>;
      entries: WorkspaceFileEntry[];
      truncated: boolean;
    };
    assert.equal(rootRes.truncated, false);
    assert.deepEqual(
      rootRes.entries.map((e) => e.name),
      ['src', 'README.md'],
    );
    assert.ok((rootRes.entries[1]?.mtimeMs ?? 0) > 0);

    // Subdirectory lazy listing.
    const subRes = (await wf.handlers['workspace.listDir']!({
      botId: 'bot-1',
      dirPath: 'src',
    })) as { entries: WorkspaceFileEntry[] };
    assert.deepEqual(
      subRes.entries.map((e) => e.displayPath),
      ['src/app.ts'],
    );

    // includeHidden reveals .gitignore & .hidden-dir, but STILL blocks .env and symlink escape!
    const hiddenRes = (await wf.handlers['workspace.listDir']!({
      botId: 'bot-1',
      includeHidden: true,
    })) as { entries: WorkspaceFileEntry[] };
    const names = hiddenRes.entries.map((e) => e.name);
    assert.ok(names.includes('.gitignore'));
    assert.ok(names.includes('.hidden-dir'));
    assert.ok(!names.includes('.env'), '.env must always remain blocked even with includeHidden');
    assert.ok(!names.includes('escape.txt'), 'symlink escape must always remain blocked');

    // Multi-root with read-only grant surfaces root folders and marks grant read-only.
    store.put('grants', {
      id: 'grant-1',
      executor: { kind: 'bot', id: 'bot-1' },
      toolName: 'read_file',
      resourcePath: readGrantRoot,
    });
    const multiRes = (await wf.handlers['workspace.listDir']!({ botId: 'bot-1' })) as {
      entries: WorkspaceFileEntry[];
    };
    assert.equal(multiRes.entries.length, 2);
    const roRoot = multiRes.entries.find((e) => e.name === 'granted-readonly');
    assert.ok(roRoot && roRoot.isRoot === true && roRoot.writable === false);

    const roChildren = (await wf.handlers['workspace.listDir']!({
      botId: 'bot-1',
      dirPath: 'granted-readonly',
    })) as { entries: WorkspaceFileEntry[] };
    assert.deepEqual(
      roChildren.entries.map((e) => e.displayPath),
      ['granted-readonly/guide.md'],
    );
    assert.equal(roChildren.entries[0]?.writable, false);

    // Duplicate-basename grant gets a deduplicated root label so both roots remain individually browseable.
    const dupWorkspace = join(root, 'other-parent', 'workspace');
    mkdirSync(dupWorkspace, { recursive: true });
    writeFileSync(join(dupWorkspace, 'dup.txt'), 'from duplicate basename root', 'utf8');
    store.put('grants', {
      id: 'grant-dup',
      executor: { kind: 'bot', id: 'bot-1' },
      toolName: 'read_file',
      resourcePath: dupWorkspace,
    });
    const dupRes = (await wf.handlers['workspace.listDir']!({ botId: 'bot-1' })) as {
      roots: Array<{ label: string; writable: boolean }>;
      entries: WorkspaceFileEntry[];
    };
    assert.ok(dupRes.roots.some((r) => r.label === 'workspace'));
    assert.ok(dupRes.roots.some((r) => r.label === 'workspace (2)'));
    const dupChildren = (await wf.handlers['workspace.listDir']!({
      botId: 'bot-1',
      dirPath: 'workspace (2)',
    })) as { entries: WorkspaceFileEntry[] };
    assert.deepEqual(
      dupChildren.entries.map((e) => e.displayPath),
      ['workspace (2)/dup.txt'],
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('workspace.previewFile supports Markdown, CSV sheets, SVG, PDF, binary fallback, and rejects sensitive files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'th-ws-panel-preview-'));
  const wsRoot = join(root, 'workspace');
  mkdirSync(wsRoot, { recursive: true });

  writeFileSync(join(wsRoot, 'notes.md'), '# Title\n\nBody text', 'utf8');
  writeFileSync(join(wsRoot, 'data.csv'), 'Name,Score\nAlice,95\nBob,88\n', 'utf8');
  writeFileSync(join(wsRoot, 'diagram.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8');
  writeFileSync(join(wsRoot, 'doc.pdf'), Buffer.from('%PDF-1.4\n%fake\n', 'utf8'));
  writeFileSync(join(wsRoot, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
  writeFileSync(join(wsRoot, '.env'), 'API_KEY=secret', 'utf8');

  const store = openWorkspace(join(root, 'data'));
  try {
    const wf = createWorkspaceFiles(store, () => ({ id: 'bot-1', workspacePath: wsRoot }));

    const md = wf.handlers['workspace.previewFile']!({ botId: 'bot-1', path: 'notes.md' }) as {
      previewKind: string;
      editable: boolean;
      text?: string;
    };
    assert.equal(md.previewKind, 'markdown');
    assert.equal(md.editable, true);
    assert.equal(md.text, '# Title\n\nBody text');

    const csv = wf.handlers['workspace.previewFile']!({ botId: 'bot-1', path: 'data.csv' }) as {
      previewKind: string;
      editable: boolean;
      sheet?: { rows: string[][] };
    };
    assert.equal(csv.previewKind, 'sheet');
    assert.equal(csv.editable, false);
    assert.equal(csv.sheet?.rows[0]?.[0], 'Name');

    const svg = wf.handlers['workspace.previewFile']!({ botId: 'bot-1', path: 'diagram.svg' }) as {
      previewKind: string;
      editable: boolean;
      dataUrl?: string;
      text?: string;
    };
    assert.equal(svg.previewKind, 'image');
    assert.equal(svg.editable, true);
    assert.ok(svg.dataUrl?.startsWith('data:image/svg+xml;base64,'));

    const pdf = wf.handlers['workspace.previewFile']!({ botId: 'bot-1', path: 'doc.pdf' }) as {
      previewKind: string;
      editable: boolean;
    };
    assert.equal(pdf.previewKind, 'pdf');
    assert.equal(pdf.editable, false);

    const bin = wf.handlers['workspace.previewFile']!({ botId: 'bot-1', path: 'blob.bin' }) as {
      previewKind: string;
      editable: boolean;
    };
    assert.equal(bin.previewKind, 'unsupported');
    assert.equal(bin.editable, false);

    assert.throws(
      () => wf.handlers['workspace.previewFile']!({ botId: 'bot-1', path: '.env' }),
      /SENSITIVE_PATH_BLOCKED/,
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('workspace.createEntry, renameEntry, copyIntoDir, and trashEntry enforce strict boundaries and notify changes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'th-ws-panel-write-'));
  const wsRoot = join(root, 'workspace');
  const roRoot = join(root, 'ro-grant');
  const externalDir = join(root, 'external');
  mkdirSync(wsRoot, { recursive: true });
  mkdirSync(roRoot, { recursive: true });
  mkdirSync(externalDir, { recursive: true });
  writeFileSync(join(externalDir, 'drop.txt'), 'dropped content', 'utf8');

  const trashed: string[] = [];
  let changeNotifications = 0;

  const dataRoot = join(root, 'data');
  const store = openWorkspace(dataRoot);
  store.put('grants', {
    id: 'grant-ro',
    executor: { kind: 'bot', id: 'bot-1' },
    toolName: 'read_file',
    resourcePath: roRoot,
  });

  try {
    const wf = createWorkspaceFiles(store, () => ({ id: 'bot-1', workspacePath: wsRoot }), {
      dataRoot,
      trashItem: async (targetPath) => {
        trashed.push(targetPath);
        rmSync(targetPath, { recursive: true, force: true });
      },
      notifyWorkspaceChanged: () => {
        changeNotifications += 1;
      },
    });

    // Name validator rejects traversal and separators.
    assert.throws(() => validateWorkspaceEntryName('../evil.txt'), /INVALID_FIELD/);
    assert.throws(() => validateWorkspaceEntryName('a/b.txt'), /INVALID_FIELD/);
    assert.throws(() => validateWorkspaceEntryName(''), /INVALID_FIELD/);

    // Create folder and file.
    const createdDir = wf.handlers['workspace.createEntry']!({
      botId: 'bot-1',
      name: 'docs',
      kind: 'directory',
    }) as { ok: boolean; entry: WorkspaceFileEntry };
    assert.equal(createdDir.ok, true);
    assert.equal(createdDir.entry.kind, 'directory');

    const createdFile = wf.handlers['workspace.createEntry']!({
      botId: 'bot-1',
      parentPath: createdDir.entry.displayPath,
      name: 'spec.md',
      kind: 'file',
    }) as { ok: boolean; entry: WorkspaceFileEntry };
    assert.equal(createdFile.ok, true);
    assert.ok(existsSync(createdFile.entry.path));

    // Duplicate create is rejected.
    assert.throws(
      () =>
        wf.handlers['workspace.createEntry']!({
          botId: 'bot-1',
          parentPath: createdDir.entry.displayPath,
          name: 'spec.md',
          kind: 'file',
        }),
      /ALREADY_EXISTS/,
    );

    // Sensitive file creation and read-only grant writes are blocked.
    assert.throws(
      () => wf.handlers['workspace.createEntry']!({ botId: 'bot-1', name: '.env', kind: 'file' }),
      /SENSITIVE_PATH_BLOCKED/,
    );
    assert.throws(
      () =>
        wf.handlers['workspace.createEntry']!({
          botId: 'bot-1',
          parentPath: 'ro-grant',
          name: 'nope.txt',
          kind: 'file',
        }),
      /RESOURCE_OUT_OF_SCOPE/,
    );

    // Rename file.
    const renamed = wf.handlers['workspace.renameEntry']!({
      botId: 'bot-1',
      path: createdFile.entry.path,
      newName: 'design.md',
    }) as { ok: boolean; entry: WorkspaceFileEntry };
    assert.equal(renamed.ok, true);
    assert.equal(renamed.entry.name, 'design.md');
    assert.ok(existsSync(renamed.entry.path));

    // Rename collision is rejected.
    wf.handlers['workspace.createEntry']!({
      botId: 'bot-1',
      parentPath: createdDir.entry.displayPath,
      name: 'other.md',
      kind: 'file',
    });
    assert.throws(
      () =>
        wf.handlers['workspace.renameEntry']!({
          botId: 'bot-1',
          path: renamed.entry.path,
          newName: 'other.md',
        }),
      /ALREADY_EXISTS/,
    );

    // External drag-in copy deduplicates collisions and blocks sensitive files (e.g. dataRoot DB, .aws/credentials).
    const copy1 = (await wf.handlers['workspace.copyIntoDir']!({
      botId: 'bot-1',
      targetDir: createdDir.entry.displayPath,
      sourcePaths: [join(externalDir, 'drop.txt')],
    })) as { ok: boolean; copied: WorkspaceFileEntry[] };
    assert.equal(copy1.copied[0]?.name, 'drop.txt');
    assert.equal(readFileSync(copy1.copied[0]!.path, 'utf8'), 'dropped content');

    const copy2 = (await wf.handlers['workspace.copyIntoDir']!({
      botId: 'bot-1',
      targetDir: createdDir.entry.displayPath,
      sourcePaths: [join(externalDir, 'drop.txt')],
    })) as { ok: boolean; copied: WorkspaceFileEntry[] };
    assert.equal(copy2.copied[0]?.name, 'drop (1).txt');

    // Sensitive source files must be blocked by copyIntoDir (P0-3 security boundary).
    const fakeAwsDir = join(externalDir, '.aws');
    mkdirSync(fakeAwsDir, { recursive: true });
    writeFileSync(join(fakeAwsDir, 'credentials'), 'aws_secret_access_key=nope', 'utf8');
    await assert.rejects(
      async () =>
        wf.handlers['workspace.copyIntoDir']!({
          botId: 'bot-1',
          targetDir: createdDir.entry.displayPath,
          sourcePaths: [join(fakeAwsDir, 'credentials')],
        }),
      /SENSITIVE_PATH_BLOCKED/,
    );
    const fakeDbPath = join(dataRoot, 'tidehand.db');
    if (!existsSync(fakeDbPath)) writeFileSync(fakeDbPath, 'sqlite', 'utf8');
    await assert.rejects(
      async () =>
        wf.handlers['workspace.copyIntoDir']!({
          botId: 'bot-1',
          targetDir: createdDir.entry.displayPath,
          sourcePaths: [fakeDbPath],
        }),
      /SENSITIVE_PATH_BLOCKED/,
    );

    // Trash entry moves item via trashItem and rejects root deletion.
    const trashRes = (await wf.handlers['workspace.trashEntry']!({
      botId: 'bot-1',
      path: renamed.entry.path,
    })) as { ok: boolean };
    assert.equal(trashRes.ok, true);
    assert.equal(trashed.length, 1);
    assert.equal(existsSync(renamed.entry.path), false);

    await assert.rejects(
      async () => wf.handlers['workspace.trashEntry']!({ botId: 'bot-1', path: wsRoot }),
      /SENSITIVE_PATH_BLOCKED|RESOURCE_OUT_OF_SCOPE/,
    );
    assert.ok(changeNotifications >= 5);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('createWorkspaceWatcher ref-counts root watches and cleans up on stop/closeAll', () => {
  const root = mkdtempSync(join(tmpdir(), 'th-ws-panel-watch-'));
  try {
    const watcher = createWorkspaceWatcher(() => {});
    const w1 = watcher.start(root);
    assert.equal(w1.active, true);
    assert.equal(watcher.activeRootCount(), 1);

    const w2 = watcher.start(root);
    assert.equal(w2.active, true);
    assert.equal(watcher.activeRootCount(), 1);

    watcher.stop(w1.watchId);
    assert.equal(watcher.activeRootCount(), 1);

    watcher.stop(w2.watchId);
    assert.equal(watcher.activeRootCount(), 0);

    watcher.closeAll();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
