import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openWorkspace } from '../storage/sqlite';
import { createRemoteAclStore, OWNER_PRINCIPAL_ID } from '../remote/acl';
import { createRemoteTransferManager } from '../remote/transfer';
import { recordSessionFileHistory } from './session-file-history';
import {
  clearOwnerExternalFileTokensForTest,
  expandRedactedHomePath,
  findUniqueFileByBoundedBfs,
  isHardBlockedPreviewPath,
  resolveApprovedExternalTokenPath,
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
  const dataDir = join(root, 'data');
  mkdirSync(join(wsDir, 'reports', '2026'), { recursive: true });
  mkdirSync(join(wsDir, 'dup-a'), { recursive: true });
  mkdirSync(join(wsDir, 'dup-b'), { recursive: true });
  mkdirSync(extDir, { recursive: true });
  mkdirSync(join(dataDir, 'vault'), { recursive: true });
  mkdirSync(join(dataDir, 'bots', 'sibling-bot'), { recursive: true });

  writeFileSync(join(wsDir, 'reports', '2026', '2026-12-28.md'), '# Daily Report\nLine 2\n', 'utf8');
  writeFileSync(join(wsDir, 'dup-a', 'notes.md'), '# A', 'utf8');
  writeFileSync(join(wsDir, 'dup-b', 'notes.md'), '# B', 'utf8');
  writeFileSync(join(wsDir, '.env'), 'SECRET=123', 'utf8');
  writeFileSync(join(extDir, 'external-brief.md'), '# Outside Workspace', 'utf8');
  writeFileSync(join(dataDir, 'vault', 'keystore.json'), '{}', 'utf8');
  writeFileSync(join(dataDir, 'bots', 'sibling-bot', 'private.md'), 'private', 'utf8');

  const store = openWorkspace(dataDir);
  t.after(() => {
    clearOwnerExternalFileTokensForTest();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  const roots = [{ root: wsDir, label: 'ws', writable: true }];

  // 1. Bare filename resolved via bounded BFS unique suffix match + :line-endLine preserved
  const bfsHit = await resolveWorkspaceFileTarget({
    store,
    dataRoot: dataDir,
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
    dataRoot: dataDir,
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
    dataRoot: dataDir,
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
    dataRoot: dataDir,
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
    dataRoot: dataDir,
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

  // 5. Owner trusted external file issues read-only token; non-owner is denied
  const extAbs = join(extDir, 'external-brief.md');
  const ownerExt = await resolveWorkspaceFileTarget({
    store,
    dataRoot: dataDir,
    botId: 'bot-1',
    sessionId: 'sess-1',
    query: extAbs,
    principalId: OWNER_PRINCIPAL_ID,
    roots,
    permissionPolicy: 'trusted',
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
      dataRoot: dataDir,
      workspacePath: wsDir,
    }),
  );
  assert.equal(
    resolveOwnerExternalFileToken({
      token: ownerExt.fileToken!,
      botId: 'bot-1',
      principalId: 'member-guest',
      dataRoot: dataDir,
      workspacePath: wsDir,
    }),
    null,
  );

  const guestExt = await resolveWorkspaceFileTarget({
    store,
    dataRoot: dataDir,
    botId: 'bot-1',
    sessionId: 'sess-1',
    query: extAbs,
    principalId: 'member-guest',
    roots,
    permissionPolicy: 'trusted',
    isRemote: true,
    exclusionSets: [],
  });
  assert.equal(guestExt.found, false);
  assert.equal(guestExt.reason, 'NOT_FOUND');

  // 6. P0-5: Hard sensitive blocklist enforces dataRoot vault/sibling-BOT isolation and case-insensitive .GIT/config & .TideHand/
  assert.equal(isHardBlockedPreviewPath('/etc/passwd'), true);
  assert.equal(isHardBlockedPreviewPath(join(wsDir, '.GIT', 'config')), true);
  assert.equal(isHardBlockedPreviewPath(join(wsDir, '.TideHand', 'manifest.json')), true);
  assert.equal(
    isHardBlockedPreviewPath(join(dataDir, 'vault', 'keystore.json'), undefined, {
      dataRoot: dataDir,
      workspacePath: wsDir,
    }),
    true,
  );
  assert.equal(
    isHardBlockedPreviewPath(join(dataDir, 'bots', 'sibling-bot', 'private.md'), undefined, {
      dataRoot: dataDir,
      workspacePath: wsDir,
    }),
    true,
  );
});

test('workspace.resolveFile, workspace.previewFile (audio/remote/fileToken), and workspace.downloadInit enforce ACL & oracle masking', async (t) => {
  clearOwnerExternalFileTokensForTest();
  const root = mkdtempSync(join(tmpdir(), 'tidehand-ws-ops-'));
  const wsDir = join(root, 'ws');
  const extDir = join(root, 'ext');
  const grantedDir = join(root, 'owner-granted-readonly');
  const secretPrjDir = join(root, 'secret-project');
  const dataDir = join(root, 'data');
  mkdirSync(join(wsDir, 'sub'), { recursive: true });
  mkdirSync(extDir, { recursive: true });
  mkdirSync(grantedDir, { recursive: true });
  mkdirSync(secretPrjDir, { recursive: true });

  writeFileSync(join(wsDir, 'sub', 'brief.md'), '# Hello\nTOKEN=sk-test-fixture-redaction-placeholder', 'utf8');
  writeFileSync(join(wsDir, 'voice.mp3'), Buffer.from('ID3fake-mp3-data'));
  writeFileSync(join(wsDir, '.env'), 'TOP=SECRET', 'utf8');
  writeFileSync(join(extDir, 'outside.md'), '# External Doc', 'utf8');
  writeFileSync(join(grantedDir, 'tax.txt'), 'OWNER_PRIVATE_TAX', 'utf8');
  writeFileSync(join(secretPrjDir, 'budget.md'), 'TOP_SECRET_PROJECT_BUDGET', 'utf8');

  const store = openWorkspace(dataDir);
  const aclStore = createRemoteAclStore(store);
  t.after(() => {
    clearOwnerExternalFileTokensForTest();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  store.put(STORE_TABLES.bots, {
    id: 'bot-1',
    name: 'Test BOT',
    workspacePath: wsDir,
    permissionPolicy: 'trusted',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  store.put(STORE_TABLES.projects, {
    id: 'prj-secret',
    name: 'Secret Project',
    rootPath: secretPrjDir,
    leadBotId: 'bot-1',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  store.put(STORE_TABLES.grants, {
    id: 'grant-1',
    executor: { kind: 'bot', id: 'bot-1' },
    toolName: 'read_file',
    resourcePath: grantedDir,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  store.put(STORE_TABLES.grants, {
    id: 'grant-2',
    executor: { kind: 'bot', id: 'bot-1' },
    toolName: 'read_file',
    resourcePath: secretPrjDir,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  aclStore.savePrincipal({
    id: 'member-guest',
    displayName: 'Guest',
    preset: 'custom',
    bots: { defaultMode: 'none', grants: { 'bot-1': 'chat_isolated' } },
    projects: { defaultMode: 'none', grants: {} },
  });

  const wf = createWorkspaceFiles(
    store,
    (id) => {
      const bot = store.get(STORE_TABLES.bots, id);
      if (!bot) throw new Error('BOT_NOT_FOUND');
      return bot as { id: string; workspacePath?: string; permissionPolicy?: string };
    },
    { dataRoot: dataDir, aclStore },
  );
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

  // P0-4: Resolve + preview external file via real `permissionPolicy: 'trusted'` + `fileToken`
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

  // P0-2: Non-owner CANNOT enumerate, resolve, preview, or download Owner's read_file grants or unauthorized project files
  const guestOrigin = { kind: 'remote_mobile', principalId: 'member-guest' };
  const guestDir = (await wf.handlers['workspace.listDir']!({
    botId: 'bot-1',
    origin: guestOrigin,
  })) as { roots: Array<{ label: string }>; entries: Array<{ name: string }> };
  assert.equal(guestDir.roots.length, 1);
  assert.equal(guestDir.roots[0]?.label, 'ws');

  const guestResolveGrant = (await wf.handlers['workspace.resolveFile']!({
    botId: 'bot-1',
    query: 'tax.txt',
    origin: guestOrigin,
  })) as { found: boolean };
  assert.equal(guestResolveGrant.found, false);

  // P0-6: Non-owner receives uniform FILE_NOT_FOUND across .env, out-of-scope, missing, and invalid inputs
  for (const probePath of ['.env', '/etc/hosts', 'does-not-exist.md', 'secret-project/budget.md', 'bad%2fpath.md']) {
    assert.throws(
      () => wf.handlers['workspace.previewFile']!({ botId: 'bot-1', path: probePath, origin: guestOrigin }),
      (err: unknown) => (err as { code?: string })?.code === 'FILE_NOT_FOUND',
    );
    assert.throws(
      () => wf.handlers['workspace.downloadInit']!({ botId: 'bot-1', relativePath: probePath, origin: guestOrigin }),
      (err: unknown) => (err as { code?: string })?.code === 'FILE_NOT_FOUND',
    );
  }

  // P0-3: Live ACL revocation immediately cancels in-flight `workspace_file` chunked download
  const dl = wf.handlers['workspace.downloadInit']!({
    botId: 'bot-1',
    relativePath: 'voice.mp3',
  }) as { name: string; mimeType: string; bytes: Buffer };
  const transferMgr = createRemoteTransferManager({
    store,
    invokeHostAction: async () => ({ ok: true, value: undefined }),
  });
  t.after(() => transferMgr.close());
  const started = (await transferMgr.initWorkspaceFileDownload('dev-guest', {
    botId: 'bot-1',
    relPath: 'voice.mp3',
    name: dl.name,
    mimeType: dl.mimeType,
    bytes: dl.bytes,
  })) as { transferId: string };
  const cancelledCount = transferMgr.cancelUnauthorizedTransfers('dev-guest', {
    allowUploadOwner: () => false,
    allowDownloadRun: () => false,
    allowDownloadWorkspaceBot: () => false,
  });
  assert.equal(cancelledCount, 1);
  assert.throws(
    () => transferMgr.pullDownloadChunk('dev-guest', { transferId: started.transferId, index: 0 }),
    (err: unknown) => (err as { code?: string })?.code === 'TRANSFER_NOT_FOUND',
  );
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

test('Stage 7 owner_external_readonly issues directory fileToken for Finder reveal', async (t) => {
  clearOwnerExternalFileTokensForTest();
  const root = mkdtempSync(join(tmpdir(), 'tidehand-ext-dir-'));
  const wsDir = join(root, 'ws');
  const extDir = join(root, 'external-reports');
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(extDir, { recursive: true });
  const store = openWorkspace(join(root, 'data'));
  t.after(() => {
    clearOwnerExternalFileTokensForTest();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  const resolved = await resolveWorkspaceFileTarget({
    store,
    botId: 'bot-ext-dir',
    principalId: 'owner',
    isOwner: true,
    isRemote: false,
    permissionPolicy: 'trusted',
    roots: [{ root: wsDir, label: 'ws', writable: true }],
    exclusionSets: [],
    query: extDir,
  });
  assert.equal(resolved.found, true);
  assert.equal(resolved.entryKind, 'directory');
  assert.equal(resolved.source, 'owner_external_readonly');
  assert.ok(resolved.fileToken, 'Stage 7 external directory must issue an inode-bound fileToken');
  const verified = resolveApprovedExternalTokenPath('bot-ext-dir', resolved.fileToken!, 'owner', false);
  assert.equal(verified.realPath, realpathSync(extDir));
});

test('expandRedactedHomePath restores matching OS home placeholders while rejecting traversal and mismatched OS prefixes', () => {
  assert.equal(
    expandRedactedHomePath('/Users/<user>/Documents/Reports/2026-12-28.md', '/Users/alice'),
    join('/Users/alice', 'Documents/Reports/2026-12-28.md'),
  );
  assert.equal(
    expandRedactedHomePath('/home/<user>/work/report.md', '/home/runner'),
    join('/home/runner', 'work/report.md'),
  );
  assert.equal(
    expandRedactedHomePath('C:/Users/<user>/Docs/plan.md', 'C:\\Users\\bob'),
    join('C:\\Users\\bob', 'Docs/plan.md'),
  );
  // Mismatched OS prefix family or drive letter must not expand
  assert.equal(expandRedactedHomePath('/home/<user>/work/report.md', '/Users/alice'), '/home/<user>/work/report.md');
  assert.equal(
    expandRedactedHomePath('D:/Users/<user>/Docs/plan.md', 'C:\\Users\\bob'),
    'D:/Users/<user>/Docs/plan.md',
  );
  // Path traversal segments must not expand
  assert.equal(
    expandRedactedHomePath('/Users/<user>/../../etc/passwd', '/Users/alice'),
    '/Users/<user>/../../etc/passwd',
  );
});

test('resolveWorkspaceFileTarget resolves redacted <user> home paths while preserving sensitive blocklist and non-owner isolation', async (t) => {
  clearOwnerExternalFileTokensForTest();
  const root = mkdtempSync(join(tmpdir(), 'tidehand-redacted-home-'));
  const fakeHome = join(root, 'fake-home');
  const wsDir = join(fakeHome, 'Library', 'Mobile Documents', 'Reports');
  const extDir = join(fakeHome, 'Desktop');
  const grantDir = join(fakeHome, 'PrivateDocs');
  const dataDir = join(root, 'data');

  mkdirSync(join(wsDir, 'risk-assessments'), { recursive: true });
  mkdirSync(extDir, { recursive: true });
  mkdirSync(grantDir, { recursive: true });
  mkdirSync(join(fakeHome, '.ssh'), { recursive: true });
  mkdirSync(join(dataDir, 'vault'), { recursive: true });

  writeFileSync(join(wsDir, 'risk-assessments', '2026-12-28.md'), '# Assessment\n', 'utf8');
  writeFileSync(join(extDir, 'outlook.md'), '# External\n', 'utf8');
  writeFileSync(join(grantDir, 'tax.md'), '# Tax\n', 'utf8');
  writeFileSync(join(fakeHome, '.ssh', 'id_rsa'), 'PRIVATE KEY', 'utf8');

  const store = openWorkspace(dataDir);
  t.after(() => {
    clearOwnerExternalFileTokensForTest();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  const expandTestHome = (p: string) =>
    p.startsWith('/Users/<user>/') ? join(fakeHome, p.slice('/Users/<user>/'.length)) : p;
  const roots = [
    { root: realpathSync(wsDir), label: 'Reports', writable: true },
    { root: realpathSync(grantDir), label: 'PrivateDocs', writable: false },
  ];

  // 1. Owner clicking redacted file:///Users/<user>/... inside workspace resolves cleanly
  const wsHit = await resolveWorkspaceFileTarget({
    store,
    dataRoot: dataDir,
    botId: 'bot-1',
    sessionId: 'sess-1',
    query: 'file:///Users/<user>/Library/Mobile%20Documents/Reports/risk-assessments/2026-12-28.md#L12',
    principalId: OWNER_PRINCIPAL_ID,
    isOwner: true,
    isRemote: true,
    roots,
    exclusionSets: [],
    expandRedactedHome: expandTestHome,
  });
  assert.equal(wsHit.found, true);
  assert.equal(wsHit.source, 'workspace_exact');
  assert.equal(wsHit.relativePath, 'risk-assessments/2026-12-28.md');
  assert.equal(wsHit.lineStart, 12);
  assert.equal(wsHit.path, undefined, 'remote resolve must not leak host absolute path');

  // 2. Owner trusted BOT clicking redacted external path opens Stage 7 read-only with fileToken
  const extHit = await resolveWorkspaceFileTarget({
    store,
    dataRoot: dataDir,
    botId: 'bot-1',
    sessionId: 'sess-1',
    query: 'file:///Users/<user>/Desktop/outlook.md',
    principalId: OWNER_PRINCIPAL_ID,
    isOwner: true,
    isRemote: true,
    permissionPolicy: 'trusted',
    roots,
    exclusionSets: [],
    expandRedactedHome: expandTestHome,
  });
  assert.equal(extHit.found, true);
  assert.equal(extHit.source, 'owner_external_readonly');
  assert.equal(extHit.isExternal, true);
  assert.ok(extHit.fileToken);

  // 3. Redacted sensitive path (~/.ssh/id_rsa) is still hard-blocked
  const sshBlocked = await resolveWorkspaceFileTarget({
    store,
    dataRoot: dataDir,
    botId: 'bot-1',
    sessionId: 'sess-1',
    query: 'file:///Users/<user>/.ssh/id_rsa',
    principalId: OWNER_PRINCIPAL_ID,
    isOwner: true,
    isRemote: true,
    permissionPolicy: 'trusted',
    roots,
    exclusionSets: [],
    expandRedactedHome: expandTestHome,
  });
  assert.equal(sshBlocked.found, false);
  assert.equal(sshBlocked.reason, 'SENSITIVE_BLOCKED');

  // 4. Non-owner passing redacted <user> path to Owner grant or external dir gets uniform NOT_FOUND
  for (const forbiddenQuery of [
    'file:///Users/<user>/PrivateDocs/tax.md',
    'file:///Users/<user>/Desktop/outlook.md',
    'file:///Users/<user>/.ssh/id_rsa',
  ]) {
    const guestRes = await resolveWorkspaceFileTarget({
      store,
      dataRoot: dataDir,
      botId: 'bot-1',
      sessionId: 'sess-1',
      query: forbiddenQuery,
      principalId: 'member-guest',
      isOwner: false,
      isRemote: true,
      permissionPolicy: 'trusted',
      roots,
      exclusionSets: [],
      expandRedactedHome: expandTestHome,
    });
    assert.equal(guestRes.found, false, `guest must not access ${forbiddenQuery}`);
    assert.equal(guestRes.reason, 'NOT_FOUND', `guest must observe uniform NOT_FOUND for ${forbiddenQuery}`);
  }
});
