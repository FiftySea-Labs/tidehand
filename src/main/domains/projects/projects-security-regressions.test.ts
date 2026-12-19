import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { REMOTE_PROTOCOL_VERSION, type RemoteMessage } from '@tidehand/remote-protocol';
import type { HostResponse, Run } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { createRemoteAclEnforcer, createRemoteAclStore } from '../../remote/acl';
import { createRemoteEventBus } from '../../remote/event-bus';
import { createRemoteGateway, type RemoteDeviceContext } from '../../remote/gateway';
import { readSafeWorkspaceFile, readSafeWorkspaceImage } from '../../remote/workspace-read';
import { openWorkspace } from '../../storage/sqlite';
import { createTurnChanges } from '../turn-changes';
import { createProjectsDomain } from './index';

const VALID_1X1_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';

function seedBot(store: ReturnType<typeof openWorkspace>, id: string, workspacePath: string) {
  store.put(STORE_TABLES.bots, {
    id,
    name: id,
    role: 'assistant',
    workspacePath,
    version: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
}

test('[P0-1] projects.files.move rejects ancestor directories containing excludedSubdirs with FILE_NOT_FOUND', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'th-p01-move-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'th-p01-data-'));
  const store = openWorkspace(dataDir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  });

  const projectDir = join(dir, 'vault');
  mkdirSync(join(projectDir, 'parent', 'secret'), { recursive: true });
  mkdirSync(join(projectDir, 'dest'), { recursive: true });
  writeFileSync(join(projectDir, 'parent', 'public.md'), '# Public\n', 'utf8');
  writeFileSync(join(projectDir, 'parent', 'secret', 'hidden.md'), '# Hidden\n', 'utf8');

  seedBot(store, 'bot-lead', projectDir);
  const aclStore = createRemoteAclStore(store);
  const projects = createProjectsDomain(store, { dataRoot: dataDir, aclStore });
  const project = projects.createProject({ name: 'Move Vault', rootPath: projectDir, leadBotId: 'bot-lead' });

  const collab = aclStore.savePrincipal({
    displayName: 'Collab',
    preset: 'custom',
    projects: {
      defaultMode: 'none',
      grants: { [project.id]: 'collaborate' },
      scopes: { [project.id]: { excludedSubdirs: ['parent/secret'], conversationMode: 'isolated' } },
    },
  });

  // Moving ancestor folder `parent` (which contains excluded `parent/secret`) must be rejected with FILE_NOT_FOUND.
  assert.throws(
    () =>
      projects.handlers['projects.files.move']!({
        projectId: project.id,
        relPath: 'parent',
        targetParentRelDir: 'dest',
        origin: { principalId: collab.id, source: 'remote' },
      }),
    (err: { code?: string }) => err?.code === 'FILE_NOT_FOUND',
  );

  // Moving a sibling non-excluded file inside `parent` into `dest` succeeds.
  const moved = projects.handlers['projects.files.move']!({
    projectId: project.id,
    relPath: 'parent/public.md',
    targetParentRelDir: 'dest',
    origin: { principalId: collab.id, source: 'remote' },
  }) as { oldRelPath: string; newRelPath: string };
  assert.equal(moved.oldRelPath, 'parent/public.md');
  assert.equal(moved.newRelPath, 'dest/public.md');
});

test('[P0-2] remote.workspaceReadFile & remote.workspaceReadImage enforce excludedSubdirs, .tidehand/, and confused-deputy project grant', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'th-p02-wsread-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'th-p02-data-'));
  const store = openWorkspace(dataDir);
  let gatewayToClose: ReturnType<typeof createRemoteGateway> | undefined;
  t.after(() => {
    gatewayToClose?.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  });

  const projectDir = join(dir, 'vault');
  mkdirSync(join(projectDir, 'public'), { recursive: true });
  mkdirSync(join(projectDir, 'private'), { recursive: true });
  writeFileSync(join(projectDir, 'public', 'readme.md'), 'hello public', 'utf8');
  writeFileSync(join(projectDir, 'private', 'budget.md'), 'top budget', 'utf8');
  writeFileSync(join(projectDir, 'public', 'ok.png'), Buffer.from(VALID_1X1_PNG_BASE64, 'base64'));
  writeFileSync(join(projectDir, 'private', 'budget.png'), Buffer.from(VALID_1X1_PNG_BASE64, 'base64'));
  symlinkSync(join(projectDir, 'private', 'budget.md'), join(projectDir, 'public', 'link-budget.md'));
  symlinkSync(join(projectDir, 'private', 'budget.png'), join(projectDir, 'public', 'link-budget.png'));

  seedBot(store, 'bot-lead', projectDir);
  const aclStore = createRemoteAclStore(store);
  const projects = createProjectsDomain(store, { dataRoot: dataDir, aclStore });
  const project = projects.createProject({ name: 'Read Vault', rootPath: projectDir, leadBotId: 'bot-lead' });

  const collabWithExcl = aclStore.savePrincipal({
    displayName: 'Collab Excl',
    preset: 'custom',
    bots: { defaultMode: 'none', grants: { 'bot-lead': 'chat_shared' } },
    projects: {
      defaultMode: 'none',
      grants: { [project.id]: 'collaborate' },
      scopes: { [project.id]: { excludedSubdirs: ['private'], conversationMode: 'shared' } },
    },
    capabilities: { workspaceBrowseAndDiff: true },
  });

  const confusedDeputyGuest = aclStore.savePrincipal({
    displayName: 'Bot Only Guest',
    preset: 'custom',
    bots: { defaultMode: 'none', grants: { 'bot-lead': 'chat_shared' } },
    projects: { defaultMode: 'none', grants: {} },
    capabilities: { workspaceBrowseAndDiff: true },
  });

  // 1. `.tidehand/` is always blocked (even without policy / for owner).
  assert.throws(
    () => readSafeWorkspaceFile(store, 'bot-lead', '.tidehand/project.json'),
    (err: { code?: string }) => err?.code === 'WORKSPACE_PATH_BLOCKED',
  );
  await assert.rejects(
    () => readSafeWorkspaceImage(store, 'bot-lead', '.tidehand/project.json'),
    (err: { code?: string }) => err?.code === 'WORKSPACE_PATH_BLOCKED',
  );

  // 2. Non-owner with excludedSubdirs can read public files & images, but cannot read private or symlinks to private.
  const pubFile = readSafeWorkspaceFile(store, 'bot-lead', 'public/readme.md', collabWithExcl);
  assert.equal(pubFile.text, 'hello public');
  const pubImg = await readSafeWorkspaceImage(store, 'bot-lead', 'public/ok.png', collabWithExcl);
  assert.equal(pubImg.mimeType, 'image/png');

  assert.throws(
    () => readSafeWorkspaceFile(store, 'bot-lead', 'private/budget.md', collabWithExcl),
    (err: { code?: string }) => err?.code === 'FILE_NOT_FOUND',
  );
  assert.throws(
    () => readSafeWorkspaceFile(store, 'bot-lead', 'public/link-budget.md', collabWithExcl),
    (err: { code?: string }) => err?.code === 'FILE_NOT_FOUND',
  );
  await assert.rejects(
    () => readSafeWorkspaceImage(store, 'bot-lead', 'private/budget.png', collabWithExcl),
    (err: { code?: string }) => err?.code === 'FILE_NOT_FOUND',
  );
  await assert.rejects(
    () => readSafeWorkspaceImage(store, 'bot-lead', 'public/link-budget.png', collabWithExcl),
    (err: { code?: string }) => err?.code === 'FILE_NOT_FOUND',
  );

  // 3. Confused-deputy BOT-only guest (no project grant) is denied even on public files & images via gateway RPC.
  const gateway = createRemoteGateway({
    store,
    aclStore,
    hostVersion: '0.2.0',
    getHostIdentity: async () => ({ hostId: 'h-1', hostName: 'Host' }),
    isEnabled: () => true,
    invokeHostAction: async () => ({ ok: false, error: { code: 'UNKNOWN_ACTION' } }),
  });
  gatewayToClose = gateway;

  const guestDev: RemoteDeviceContext = {
    deviceId: 'dev-guest',
    deviceName: 'Guest Phone',
    platform: 'ios',
    principalId: confusedDeputyGuest.id,
  };
  await gateway.handleMessage(
    guestDev,
    {
      kind: 'session.hello',
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      appVersion: '0.2.0',
      allowlistHash: '',
      capabilities: ['diff-v1'],
    },
    () => {},
  );
  const fileRes = await gateway.dispatchInvoke(guestDev, 'remote.workspaceReadFile', {
    botId: 'bot-lead',
    relativePath: 'public/readme.md',
  });
  assert.equal(fileRes.ok, false);
  if (!fileRes.ok) assert.equal(fileRes.error.code, 'FILE_NOT_FOUND');

  const imgRes = await gateway.dispatchInvoke(guestDev, 'remote.workspaceReadImage', {
    botId: 'bot-lead',
    relativePath: 'public/ok.png',
  });
  assert.equal(imgRes.ok, false);
  if (!imgRes.ok) assert.equal(imgRes.error.code, 'FILE_NOT_FOUND');
});

test('[P0-3] turnChanges.list/get redact excludedSubdirs and turnChanges.applyAction blocks excludedSubdirs & immutableDirs', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'th-p03-tc-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'th-p03-data-'));
  const store = openWorkspace(dataDir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  });

  const projectDir = join(dir, 'vault');
  mkdirSync(join(projectDir, 'Private'), { recursive: true });
  mkdirSync(join(projectDir, 'Sources'), { recursive: true });
  writeFileSync(join(projectDir, 'report.md'), 'before\n', 'utf8');
  writeFileSync(join(projectDir, 'Private', 'tax.md'), 'before-secret\n', 'utf8');
  writeFileSync(join(projectDir, 'Sources', 'filing.md'), 'before-source\n', 'utf8');
  writeFileSync(join(projectDir, 'Sources', 'filing.notes.md'), 'before-notes\n', 'utf8');

  seedBot(store, 'bot-lead', projectDir);
  store.put(STORE_TABLES.bot_sessions, {
    id: 'sess-shared',
    botId: 'bot-lead',
    visibility: 'shared',
    ownerPrincipalId: 'owner',
    projectId: undefined,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  const aclStore = createRemoteAclStore(store);
  const turnChanges = createTurnChanges(store, dataDir);
  const projects = createProjectsDomain(store, { dataRoot: dataDir, aclStore, turnChanges });
  const project = projects.createProject({
    name: 'TurnChanges Vault',
    rootPath: projectDir,
    leadBotId: 'bot-lead',
    immutableDirs: ['Sources'],
  });
  store.put(STORE_TABLES.bot_sessions, {
    id: 'sess-shared',
    botId: 'bot-lead',
    visibility: 'shared',
    ownerPrincipalId: 'owner',
    projectId: project.id,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  const collab = aclStore.savePrincipal({
    displayName: 'Collab',
    preset: 'custom',
    bots: { defaultMode: 'none', grants: { 'bot-lead': 'chat_shared' } },
    projects: {
      defaultMode: 'none',
      grants: { [project.id]: 'collaborate' },
      scopes: { [project.id]: { excludedSubdirs: ['Private'], conversationMode: 'shared' } },
    },
    capabilities: { workspaceBrowseAndDiff: true, workspaceApplyUndo: true },
  });

  const enforcer = createRemoteAclEnforcer({ store, aclStore });

  // Mixed change set: report.md + Private/tax.md
  const runMixed = { id: 'run-mixed', status: 'succeeded' } as Run;
  turnChanges.beginTurn({
    botId: 'bot-lead',
    sessionId: 'sess-shared',
    runId: runMixed.id,
    anchorMessageId: 'msg-1',
    workspacePath: project.rootPath,
    projectId: project.id,
  });
  turnChanges.capturePreimage(runMixed.id, join(project.rootPath, 'report.md'));
  turnChanges.capturePreimage(runMixed.id, join(project.rootPath, 'Private', 'tax.md'));
  writeFileSync(join(project.rootPath, 'report.md'), 'after\n', 'utf8');
  writeFileSync(join(project.rootPath, 'Private', 'tax.md'), 'after-secret\n', 'utf8');
  const mixedCs = turnChanges.finalizeTurn(runMixed)!;

  // Excluded-only change set: Private/tax.md only
  const runPrivateOnly = { id: 'run-priv', status: 'succeeded' } as Run;
  turnChanges.beginTurn({
    botId: 'bot-lead',
    sessionId: 'sess-shared',
    runId: runPrivateOnly.id,
    anchorMessageId: 'msg-2',
    workspacePath: project.rootPath,
    projectId: project.id,
  });
  turnChanges.capturePreimage(runPrivateOnly.id, join(project.rootPath, 'Private', 'tax.md'));
  writeFileSync(join(project.rootPath, 'Private', 'tax.md'), 'after-secret-2\n', 'utf8');
  const privOnlyCs = turnChanges.finalizeTurn(runPrivateOnly)!;

  // Immutable change set: Sources/filing.md
  const runImm = { id: 'run-imm', status: 'succeeded' } as Run;
  turnChanges.beginTurn({
    botId: 'bot-lead',
    sessionId: 'sess-shared',
    runId: runImm.id,
    anchorMessageId: 'msg-3',
    workspacePath: project.rootPath,
    projectId: project.id,
  });
  turnChanges.capturePreimage(runImm.id, join(project.rootPath, 'Sources', 'filing.md'));
  writeFileSync(join(project.rootPath, 'Sources', 'filing.md'), 'after-source\n', 'utf8');
  const immCs = turnChanges.finalizeTurn(runImm)!;

  // Companion notes change set inside immutableDir: Sources/filing.notes.md (allowed!)
  const runNotes = { id: 'run-notes', status: 'succeeded' } as Run;
  turnChanges.beginTurn({
    botId: 'bot-lead',
    sessionId: 'sess-shared',
    runId: runNotes.id,
    anchorMessageId: 'msg-4',
    workspacePath: project.rootPath,
    projectId: project.id,
  });
  turnChanges.capturePreimage(runNotes.id, join(project.rootPath, 'Sources', 'filing.notes.md'));
  writeFileSync(join(project.rootPath, 'Sources', 'filing.notes.md'), 'after-notes\n', 'utf8');
  const notesCs = turnChanges.finalizeTurn(runNotes)!;

  // 1. turnChanges.list redacts excluded file from mixedCs and omits privOnlyCs completely.
  const filteredList = enforcer.filterRpcResult(
    collab,
    'turnChanges.list',
    { botId: 'bot-lead', sessionId: 'sess-shared' },
    [mixedCs, privOnlyCs],
  ) as Array<{ id: string; files: Array<{ path: string }>; fileCount: number }>;
  assert.equal(filteredList.length, 1);
  assert.equal(filteredList[0]!.id, mixedCs.id);
  assert.deepEqual(
    filteredList[0]!.files.map((f) => f.path),
    ['report.md'],
  );
  assert.equal(filteredList[0]!.fileCount, 1);

  // 2. turnChanges.get redacts excluded file & diff from mixedCs, and returns null for privOnlyCs.
  const mixedDetail = turnChanges.getDetail('bot-lead', 'sess-shared', mixedCs.id);
  const filteredMixedDetail = enforcer.filterRpcResult(
    collab,
    'turnChanges.get',
    { botId: 'bot-lead', sessionId: 'sess-shared', changeSetId: mixedCs.id },
    mixedDetail,
  ) as { files: Array<{ path: string }>; diffs: Array<{ path: string }>; unifiedDiff: string } | null;
  assert.ok(filteredMixedDetail);
  assert.deepEqual(
    filteredMixedDetail.files.map((f) => f.path),
    ['report.md'],
  );
  assert.deepEqual(
    filteredMixedDetail.diffs.map((d) => d.path),
    ['report.md'],
  );
  assert.equal(filteredMixedDetail.unifiedDiff.includes('after-secret'), false);

  const privDetail = turnChanges.getDetail('bot-lead', 'sess-shared', privOnlyCs.id);
  const filteredPrivDetail = enforcer.filterRpcResult(
    collab,
    'turnChanges.get',
    { botId: 'bot-lead', sessionId: 'sess-shared', changeSetId: privOnlyCs.id },
    privDetail,
  );
  assert.equal(filteredPrivDetail, null);

  // 3. turnChanges.applyAction blocks excludedSubdirs with CHANGE_SET_NOT_FOUND (anti-oracle).
  const applyMixed = enforcer.authorizeRpc(collab, 'turnChanges.applyAction', {
    botId: 'bot-lead',
    sessionId: 'sess-shared',
    changeSetId: mixedCs.id,
    action: 'undo',
  });
  assert.equal(applyMixed.allowed, false);
  assert.equal(applyMixed.code, 'CHANGE_SET_NOT_FOUND');

  // 4. turnChanges.applyAction blocks immutableDirs with IMMUTABLE_SOURCE_DIR.
  const applyImm = enforcer.authorizeRpc(collab, 'turnChanges.applyAction', {
    botId: 'bot-lead',
    sessionId: 'sess-shared',
    changeSetId: immCs.id,
    action: 'undo',
  });
  assert.equal(applyImm.allowed, false);
  assert.equal(applyImm.code, 'IMMUTABLE_SOURCE_DIR');

  // 5. Companion `*.notes.md` inside immutableDir remains allowed!
  const applyNotes = enforcer.authorizeRpc(collab, 'turnChanges.applyAction', {
    botId: 'bot-lead',
    sessionId: 'sess-shared',
    changeSetId: notesCs.id,
    action: 'undo',
  });
  assert.equal(applyNotes.allowed, true);
});

test('[P1-1] remote projects.watchStart auto-subscribes project:<id>:fs and delivers project.fs_changed without bumping syncRevision', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'th-p11-watch-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'th-p11-data-'));
  const store = openWorkspace(dataDir);

  const projectDir = join(dir, 'vault');
  mkdirSync(projectDir, { recursive: true });
  seedBot(store, 'bot-lead', projectDir);

  const aclStore = createRemoteAclStore(store);
  let collabId = '';
  const eventBus = createRemoteEventBus({
    store,
    aclStore,
    getDevicePrincipal: () => collabId,
  });
  const projects = createProjectsDomain(store, {
    dataRoot: dataDir,
    aclStore,
    onProjectFsChanged: (event) => eventBus.emitProjectFsChanged(event),
  });

  const project = projects.createProject({ name: 'Watch Vault', rootPath: projectDir, leadBotId: 'bot-lead' });
  const collab = aclStore.savePrincipal({
    displayName: 'Collab Watcher',
    preset: 'custom',
    projects: {
      defaultMode: 'none',
      grants: { [project.id]: 'view_only' },
      scopes: { [project.id]: { excludedSubdirs: ['Private'], conversationMode: 'isolated' } },
    },
  });
  collabId = collab.id;

  const emitted: RemoteMessage[] = [];
  eventBus.registerSink(
    'dev-watch',
    (msg) => emitted.push(msg),
    'lan',
    new Set(['delta-sync-v1', 'projects-v1', 'projects-v2']),
  );

  const gateway = createRemoteGateway({
    store,
    aclStore,
    eventBus,
    hostVersion: '0.2.0',
    getHostIdentity: async () => ({ hostId: 'h-1', hostName: 'Host' }),
    isEnabled: () => true,
    invokeHostAction: async (action, input = {}): Promise<HostResponse> => {
      const handler = projects.handlers[action];
      if (!handler) return { ok: false, error: { code: 'UNKNOWN_ACTION' } };
      return { ok: true, value: await handler(input) };
    },
  });
  t.after(() => {
    gateway.close();
    projects.closeWatchers();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  });

  const device: RemoteDeviceContext = {
    deviceId: 'dev-watch',
    deviceName: 'Collab Phone',
    platform: 'ios',
    principalId: collab.id,
  };

  // Perform session.hello so gateway records delta-sync-v1 + projects-v2 capabilities for dev-watch.
  await gateway.handleMessage(
    device,
    {
      kind: 'session.hello',
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      appVersion: '0.2.0',
      allowlistHash: '',
      capabilities: ['delta-sync-v1', 'projects-v1', 'projects-v2'],
    },
    (msg) => emitted.push(msg),
  );

  const syncRevBefore = (await gateway.dispatchInvoke(device, 'remote.syncStatus', {})) as HostResponse;
  const revBefore =
    syncRevBefore.ok && syncRevBefore.value && typeof syncRevBefore.value === 'object'
      ? (syncRevBefore.value as { syncRevision?: number }).syncRevision
      : undefined;

  const watchRes = await gateway.dispatchInvoke(device, 'projects.watchStart', { projectId: project.id });
  assert.equal(watchRes.ok, true);

  const syncRevAfter = (await gateway.dispatchInvoke(device, 'remote.syncStatus', {})) as HostResponse;
  const revAfter =
    syncRevAfter.ok && syncRevAfter.value && typeof syncRevAfter.value === 'object'
      ? (syncRevAfter.value as { syncRevision?: number }).syncRevision
      : undefined;
  assert.equal(revAfter, revBefore, 'projects.watchStart (read RPC) must not bump syncRevision');

  // Emitting a project FS delta must now be delivered to dev-watch via auto-subscribed topic `project:<id>:fs`!
  eventBus.emitProjectFsChanged({
    projectId: project.id,
    relPaths: ['notes.md', 'Private/hidden.md'],
    fullRefresh: false,
    manifestChanged: false,
    automationsChanged: false,
    memoryChanged: false,
  });

  const fsEvents = emitted.filter(
    (m): m is Extract<RemoteMessage, { kind: 'topic.event' }> =>
      m.kind === 'topic.event' && m.type === 'project.fs_changed',
  );
  assert.equal(fsEvents.length, 1);
  assert.equal(fsEvents[0]!.topic, `project:${project.id}:fs`);
  assert.deepEqual(fsEvents[0]!.payload.relPaths, ['notes.md']);
});

test('[P1-4] projects.search and projects.files.propertiesSummary return visibleRecords.length (no hidden count oracle)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'th-p14-oracle-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'th-p14-data-'));
  const store = openWorkspace(dataDir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  });

  const projectDir = join(dir, 'vault');
  mkdirSync(join(projectDir, 'Public'), { recursive: true });
  mkdirSync(join(projectDir, 'Private'), { recursive: true });
  writeFileSync(join(projectDir, 'Public', 'visible-1.md'), '---\ntags: [alpha]\n---\nHello alpha\n', 'utf8');
  writeFileSync(join(projectDir, 'Public', 'visible-2.md'), '---\ntags: [beta]\n---\nHello beta\n', 'utf8');
  writeFileSync(join(projectDir, 'Private', 'hidden-1.md'), '---\ntags: [secret]\n---\nHidden 1\n', 'utf8');
  writeFileSync(join(projectDir, 'Private', 'hidden-2.md'), '---\ntags: [secret]\n---\nHidden 2\n', 'utf8');
  writeFileSync(join(projectDir, 'Private', 'hidden-3.md'), '---\ntags: [secret]\n---\nHidden 3\n', 'utf8');

  seedBot(store, 'bot-lead', projectDir);
  const aclStore = createRemoteAclStore(store);
  const projects = createProjectsDomain(store, { dataRoot: dataDir, aclStore });
  const project = projects.createProject({ name: 'Oracle Vault', rootPath: projectDir, leadBotId: 'bot-lead' });

  const collab = aclStore.savePrincipal({
    displayName: 'Collab',
    preset: 'custom',
    projects: {
      defaultMode: 'none',
      grants: { [project.id]: 'view_only' },
      scopes: { [project.id]: { excludedSubdirs: ['Private'], conversationMode: 'isolated' } },
    },
  });

  // Owner sees all 5 files.
  const ownerEmptySearch = projects.handlers['projects.search']!({ projectId: project.id, query: '' }) as {
    totalIndexedFiles: number;
    indexedCount: number;
  };
  assert.equal(ownerEmptySearch.totalIndexedFiles, 5);
  assert.equal(ownerEmptySearch.indexedCount, 5);

  const ownerProps = projects.handlers['projects.files.propertiesSummary']!({ projectId: project.id }) as {
    totalIndexedFiles: number;
  };
  assert.equal(ownerProps.totalIndexedFiles, 5);

  // Non-owner with `Private` excluded MUST see only 2 indexed files (never 5!) across empty search, query search, and propertiesSummary.
  const collabEmptySearch = projects.handlers['projects.search']!({
    projectId: project.id,
    query: '',
    origin: { principalId: collab.id, source: 'remote' },
  }) as { totalIndexedFiles: number; indexedCount: number };
  assert.equal(collabEmptySearch.totalIndexedFiles, 2);
  assert.equal(collabEmptySearch.indexedCount, 2);

  const collabQuerySearch = projects.handlers['projects.search']!({
    projectId: project.id,
    query: 'alpha',
    origin: { principalId: collab.id, source: 'remote' },
  }) as { totalIndexedFiles: number; indexedCount: number; files: Array<{ relPath: string }> };
  assert.equal(collabQuerySearch.totalIndexedFiles, 2);
  assert.equal(collabQuerySearch.indexedCount, 2);
  assert.deepEqual(
    collabQuerySearch.files.map((f) => f.relPath),
    ['Public/visible-1.md'],
  );

  const collabProps = projects.handlers['projects.files.propertiesSummary']!({
    projectId: project.id,
    origin: { principalId: collab.id, source: 'remote' },
  }) as { totalIndexedFiles: number; tags: Array<{ tag: string }> };
  assert.equal(collabProps.totalIndexedFiles, 2);
  assert.equal(
    collabProps.tags.some((t) => t.tag === 'secret'),
    false,
  );
});
