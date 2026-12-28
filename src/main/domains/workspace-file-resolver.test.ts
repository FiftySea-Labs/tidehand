import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openWorkspace } from '../storage/sqlite';
import { OWNER_PRINCIPAL_ID } from '../remote/acl';
import { recordSessionFileHistory } from './session-file-history';
import {
  clearOwnerExternalFileTokensForTest,
  findUniqueFileByBoundedBfs,
  isHardBlockedPreviewPath,
  resolveOwnerExternalFileToken,
  resolveProjectRelativeFileTarget,
  resolveWorkspaceFileTarget,
} from './workspace-file-resolver';
import { createWorkspaceFiles } from './workspace-files';
import { STORE_TABLES } from '../../shared/store-tables';

test('resolveWorkspaceFileTarget resolves bare filenames via session history, bounded BFS, line anchors, and flags ambiguity', async (t) => {
  clearOwnerExternalFileTokensForTest();
  const root = mkdtempSync(join(tmpdir(), 'tidehand-ws-resolve-'));
  const wsDir = join(root, 'ws');
  const extDir = join(root, 'outside');
  mkdirSync(join(wsDir, 'reports', '2026'), { recursive: true });
  mkdirSync(join(wsDir, 'dup-a'), { recursive: true });
  mkdirSync(join(wsDir, 'dup-b'), { recursive: true });
  mkdirSync(extDir, { recursive: true });

  writeFileSync(join(wsDir, 'reports', '2026', '2026-12-28.md'), '# Daily Report\nLine 2\n', 'utf8');
  writeFileSync(join(wsDir, 'dup-a', 'notes.md'), '# A', 'utf8');
  writeFileSync(join(wsDir, 'dup-b', 'notes.md'), '# B', 'utf8');
  writeFileSync(join(wsDir, '.env'), 'SECRET=123', 'utf8');
  writeFileSync(join(extDir, 'external-brief.md'), '# Outside Workspace', 'utf8');

  const store = openWorkspace(join(root, 'data'));
  t.after(() => {
    clearOwnerExternalFileTokensForTest();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  const roots = [{ root: wsDir, label: 'ws', writable: true }];

  // 1. Bare filename resolved via bounded BFS unique suffix match + :line-endLine preserved
  const bfsHit = await resolveWorkspaceFileTarget({
    store,
    botId: 'bot-1',
    sessionId: 'sess-1',
    query: '2026-12-28.md:10-20',
    principalId: OWNER_PRINCIPAL_ID,
    roots,
    exclusionSets: [],
  });
  assert.equal(bfsHit.found, true);
  assert.equal(bfsHit.source, 'workspace_bfs_unique');
  assert.equal(bfsHit.relativePath, 'reports/2026/2026-12-28.md');
  assert.equal(bfsHit.lineStart, 10);
  assert.equal(bfsHit.lineEnd, 20);
  assert.equal(bfsHit.previewKind, 'markdown');

  // 2. Ambiguous bare filename returns candidates instead of guessing
  const ambig = await resolveWorkspaceFileTarget({
    store,
    botId: 'bot-1',
    sessionId: 'sess-1',
    query: 'notes.md',
    principalId: OWNER_PRINCIPAL_ID,
    roots,
    exclusionSets: [],
  });
  assert.equal(ambig.found, false);
  assert.equal(ambig.ambiguous, true);
  assert.equal(ambig.candidates?.length, 2);

  // 3. Once recorded in session_file_history, current session history disambiguates immediately
  recordSessionFileHistory(store, {
    sessionId: 'sess-1',
    ownerKind: 'bot',
    ownerId: 'bot-1',
    filePaths: ['dup-b/notes.md'],
  });
  const histHit = await resolveWorkspaceFileTarget({
    store,
    botId: 'bot-1',
    sessionId: 'sess-1',
    query: 'notes.md#L2',
    principalId: OWNER_PRINCIPAL_ID,
    roots,
    exclusionSets: [],
  });
  assert.equal(histHit.found, true);
  assert.equal(histHit.source, 'session_history');
  assert.equal(histHit.relativePath, 'dup-b/notes.md');
  assert.equal(histHit.lineStart, 2);

  // 4. Sensitive paths blocked for owner and uniformly masked as NOT_FOUND for non-owner
  const ownerSensitive = await resolveWorkspaceFileTarget({
    store,
    botId: 'bot-1',
    sessionId: 'sess-1',
    query: '.env',
    principalId: OWNER_PRINCIPAL_ID,
    roots,
    exclusionSets: [],
  });
  assert.equal(ownerSensitive.found, false);
  assert.equal(ownerSensitive.reason, 'SENSITIVE_BLOCKED');

  const guestSensitive = await resolveWorkspaceFileTarget({
    store,
    botId: 'bot-1',
    sessionId: 'sess-1',
    query: '.env',
    principalId: 'member-guest',
    roots,
    isRemote: true,
    exclusionSets: [],
  });
  assert.equal(guestSensitive.found, false);
  assert.equal(guestSensitive.reason, 'NOT_FOUND');
  assert.equal(guestSensitive.path, undefined);

  // 5. Owner full_access external file issues read-only token; non-owner is denied
  const extAbs = join(extDir, 'external-brief.md');
  const ownerExt = await resolveWorkspaceFileTarget({
    store,
    botId: 'bot-1',
    sessionId: 'sess-1',
    query: extAbs,
    principalId: OWNER_PRINCIPAL_ID,
    roots,
    permissionMode: 'full_access',
    exclusionSets: [],
  });
  assert.equal(ownerExt.found, true);
  assert.equal(ownerExt.isExternal, true);
  assert.equal(ownerExt.source, 'owner_external_readonly');
  assert.ok(ownerExt.fileToken);
  assert.ok(
    resolveOwnerExternalFileToken({
      token: ownerExt.fileToken!,
      botId: 'bot-1',
      principalId: OWNER_PRINCIPAL_ID,
    }),
  );
  assert.equal(
    resolveOwnerExternalFileToken({
      token: ownerExt.fileToken!,
      botId: 'bot-1',
      principalId: 'member-guest',
    }),
    null,
  );

  const guestExt = await resolveWorkspaceFileTarget({
    store,
    botId: 'bot-1',
    sessionId: 'sess-1',
    query: extAbs,
    principalId: 'member-guest',
    roots,
    permissionMode: 'full_access',
    isRemote: true,
    exclusionSets: [],
  });
  assert.equal(guestExt.found, false);
  assert.equal(guestExt.reason, 'NOT_FOUND');

  // 6. Hard sensitive system/credential paths are always blocked
  assert.equal(isHardBlockedPreviewPath('/etc/passwd'), true);
  assert.equal(isHardBlockedPreviewPath(join(wsDir, '.git', 'config')), true);
});

test('workspace.resolveFile, workspace.previewFile (audio/remote/fileToken), and workspace.downloadInit work end-to-end', async (t) => {
  clearOwnerExternalFileTokensForTest();
  const root = mkdtempSync(join(tmpdir(), 'tidehand-ws-ops-'));
  const wsDir = join(root, 'ws');
  const extDir = join(root, 'ext');
  mkdirSync(join(wsDir, 'sub'), { recursive: true });
  mkdirSync(extDir, { recursive: true });

  writeFileSync(join(wsDir, 'sub', 'brief.md'), '# Hello\nAPI_KEY=sk-12345678901234567890123456', 'utf8');
  writeFileSync(join(wsDir, 'voice.mp3'), Buffer.from('ID3fake-mp3-data'));
  writeFileSync(join(extDir, 'outside.md'), '# External Doc', 'utf8');

  const store = openWorkspace(join(root, 'data'));
  t.after(() => {
    clearOwnerExternalFileTokensForTest();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  store.put(STORE_TABLES.bots, {
    id: 'bot-1',
    name: 'Test BOT',
    workspacePath: wsDir,
    permissionMode: 'full_access',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  const wf = createWorkspaceFiles(store, (id) => {
    const bot = store.get(STORE_TABLES.bots, id);
    if (!bot) throw new Error('BOT_NOT_FOUND');
    return bot as { id: string; workspacePath?: string };
  });
  t.after(() => wf.close());

  // Audio preview local vs remote
  const localAudio = wf.handlers['workspace.previewFile']!({ botId: 'bot-1', path: 'voice.mp3' }) as {
    previewKind: string;
    reason?: string;
  };
  assert.equal(localAudio.previewKind, 'audio');
  assert.equal(localAudio.reason, undefined);

  const remoteAudio = wf.handlers['workspace.previewFile']!({
    botId: 'bot-1',
    path: 'voice.mp3',
    origin: { kind: 'remote_mobile', principalId: OWNER_PRINCIPAL_ID },
  }) as { previewKind: string; reason?: string };
  assert.equal(remoteAudio.previewKind, 'audio');
  assert.equal(remoteAudio.reason, 'TRANSFER_REQUIRED');

  // Resolve + preview external file via fileToken (strictly read-only)
  const resolvedExt = (await wf.handlers['workspace.resolveFile']!({
    botId: 'bot-1',
    query: join(extDir, 'outside.md'),
  })) as { found: boolean; fileToken?: string };
  assert.equal(resolvedExt.found, true);
  assert.ok(resolvedExt.fileToken);

  const extPreview = wf.handlers['workspace.previewFile']!({
    botId: 'bot-1',
    fileToken: resolvedExt.fileToken,
  }) as { previewKind: string; writable: boolean; editable: boolean; isExternal?: boolean; text?: string };
  assert.equal(extPreview.previewKind, 'markdown');
  assert.equal(extPreview.writable, false);
  assert.equal(extPreview.editable, false);
  assert.equal(extPreview.isExternal, true);
  assert.equal(extPreview.text, '# External Doc');

  // workspace.downloadInit returns verified buffer
  const dl = wf.handlers['workspace.downloadInit']!({
    botId: 'bot-1',
    relativePath: 'voice.mp3',
  }) as { name: string; bytes: Buffer };
  assert.equal(dl.name, 'voice.mp3');
  assert.equal(Buffer.isBuffer(dl.bytes), true);
  assert.equal(dl.bytes.toString('utf8'), 'ID3fake-mp3-data');
});

test('resolveProjectRelativeFileTarget finds bare filenames in project subdirectories while honoring excludedSubdirs', async (t) => {
  clearOwnerExternalFileTokensForTest();
  const root = mkdtempSync(join(tmpdir(), 'tidehand-prj-resolve-'));
  const prjDir = join(root, 'project');
  mkdirSync(join(prjDir, '03-Reports'), { recursive: true });
  mkdirSync(join(prjDir, 'private'), { recursive: true });
  writeFileSync(join(prjDir, '03-Reports', '2026-12-28.md'), '# Report', 'utf8');
  writeFileSync(join(prjDir, 'private', 'secret-note.md'), '# Secret', 'utf8');

  const store = openWorkspace(join(root, 'data'));
  t.after(() => {
    clearOwnerExternalFileTokensForTest();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  const found = await resolveProjectRelativeFileTarget({
    store,
    projectId: 'prj-1',
    projectRootReal: prjDir,
    relPath: '2026-12-28.md',
    isOwner: true,
  });
  assert.equal(found.found, true);
  if (found.found) {
    assert.equal(found.relPath, '03-Reports/2026-12-28.md');
  }

  const excluded = await resolveProjectRelativeFileTarget({
    store,
    projectId: 'prj-1',
    projectRootReal: prjDir,
    relPath: 'secret-note.md',
    isOwner: false,
    excludedSubdirs: ['private'],
    isExcluded: (abs) => abs.startsWith(join(prjDir, 'private')),
  });
  assert.equal(excluded.found, false);

  const bfsOnly = await findUniqueFileByBoundedBfs(prjDir, '2026-12-28.md');
  assert.equal(bfsOnly.status, 'unique');
});
