import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AttachmentMeta, Execution, PreparedRun, Run } from '../../../shared/host';
import type { ProjectFsDeltaEvent } from '../../../shared/projects';
import { STORE_TABLES, type StoredSessionRecord } from '../../../shared/store-tables';
import { createSystemSegments, promptBlock } from '../../context/segments';
import { createRemoteAclStore, OWNER_PRINCIPAL_ID } from '../../remote/acl';
import { openWorkspace } from '../../storage/sqlite';
import { executeAttachFile } from '../attach-file-tool';
import { ensureDefaultBotWorkspace } from '../bot-workspace';
import { listProjectDir, readProjectFile } from './files';
import { createProjectsDomain } from './index';

function makeRun(params: {
  id: string;
  botId: string;
  sessionId?: string;
  trigger?: Run['request']['trigger'];
  status?: Run['status'];
  startedAt?: number;
}): Run {
  return {
    id: params.id,
    lastSeq: 1,
    status: params.status ?? 'succeeded',
    createdAt: Date.now(),
    ...(params.startedAt !== undefined ? { startedAt: params.startedAt } : {}),
    text: 'done',
    steps: [],
    request: {
      requestId: `req-${params.id}`,
      trigger: params.trigger ?? 'bot_message',
      executor: { kind: 'bot', id: params.botId },
      target: params.sessionId ? { sessionId: params.sessionId } : {},
      origin: { source: 'local', principalId: OWNER_PRINCIPAL_ID },
      input: { text: 'build model' },
    },
  } as unknown as Run;
}

test('projects.notifyRunSettled indexes externally written project files and broadcasts fullRefresh delta without active watcher', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'th-settle-data-'));
  const projectDir = mkdtempSync(join(tmpdir(), 'th-settle-prj-'));
  const fsEvents: ProjectFsDeltaEvent[] = [];

  try {
    const store = openWorkspace(dataRoot);
    const projects = createProjectsDomain(store, {
      dataRoot,
      indexerDebounceMs: 15,
      onProjectFsChanged: (ev) => fsEvents.push(ev),
    });

    const botId = 'bot_studio_sync';
    const botWs = ensureDefaultBotWorkspace(dataRoot, botId).path;
    store.put(STORE_TABLES.bots, {
      id: botId,
      version: 1,
      name: 'Studio Bot',
      workspacePath: botWs,
      permissionPolicy: 'trusted',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const created = projects.createProject({
      name: 'Studio',
      rootPath: projectDir,
      leadBotId: botId,
    });
    const sessionId = 'sess-studio-1';
    store.put(STORE_TABLES.bot_sessions, {
      id: sessionId,
      version: 1,
      botId,
      projectId: created.id,
      title: 'Part reconstruction',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    // Simulate an ACP/CLI run writing a brand-new file directly to disk while no FSWatcher is active.
    mkdirSync(join(projectDir, 'projects', 'sample-part'), { recursive: true });
    writeFileSync(
      join(projectDir, 'projects', 'sample-part', 'README.md'),
      '# Sample Part Spec\n\nReconstructed item-1001 assembly.',
      'utf8',
    );

    const settledRun = makeRun({
      id: 'run-acp-1',
      botId,
      sessionId,
      status: 'succeeded',
      startedAt: Date.now(),
    });
    projects.notifyRunSettled(settledRun, {
      system: '',
      messages: [],
      metadata: { projectId: created.id },
    } as unknown as PreparedRun);

    assert.equal(fsEvents.length, 1);
    assert.equal(fsEvents[0]?.projectId, created.id);
    assert.equal(fsEvents[0]?.fullRefresh, true);

    // Poll briefly until the 15ms debounced incremental indexer writes the newly created file record.
    let indexedRow: unknown;
    for (let i = 0; i < 40; i += 1) {
      indexedRow = store.get(STORE_TABLES.project_file_index, `${created.id}:projects/sample-part/README.md`);
      if (indexedRow) break;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.ok(
      indexedRow,
      'expected notifyRunSettled to incrementally index newly created project file without watcher',
    );
    const searchRes = projects.indexer.search({
      project: created,
      query: 'item-1001',
      limit: 10,
    });
    assert.ok(
      searchRes.files.some((hit) => hit.relPath === 'projects/sample-part/README.md'),
      `expected newly created file to be searchable after run settle, got: ${JSON.stringify(searchRes)}`,
    );

    // Real dotted directory readProjectFile throws INVALID_FIELD -> listProjectDir succeeds (P1-2 contract)
    mkdirSync(join(projectDir, 'releases', 'v1.0'), { recursive: true });
    writeFileSync(join(projectDir, 'releases', 'v1.0', 'notes.md'), '# Release v1.0', 'utf8');
    assert.throws(
      () => readProjectFile(created, 'releases/v1.0'),
      (err: unknown) => err instanceof Error && /INVALID_FIELD/.test(err.message),
    );
    const listedDotted = listProjectDir(created, { relDir: 'releases/v1.0' });
    assert.equal(listedDotted.relDir, 'releases/v1.0');
    assert.ok(listedDotted.entries.some((e) => e.name === 'notes.md'));

    // Internal reflection triggers and unstarted cancelled runs must NOT emit spurious refreshes.
    const countBefore = fsEvents.length;
    projects.notifyRunSettled(
      makeRun({ id: 'run-mem', botId, sessionId, trigger: 'memory_review', startedAt: Date.now() }),
      { system: '', messages: [], metadata: { projectId: created.id } } as unknown as PreparedRun,
    );
    projects.notifyRunSettled(makeRun({ id: 'run-unstarted', botId, sessionId, status: 'cancelled' }), {
      system: '',
      messages: [],
      metadata: { projectId: created.id },
    } as unknown as PreparedRun);
    assert.equal(fsEvents.length, countBefore);

    projects.closeWatchers();
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});

test('executeAttachFile records project file reference on project session and decorateProjectRun clarifies project folder wording', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'th-attach-ref-data-'));
  const projectDir = mkdtempSync(join(tmpdir(), 'th-attach-ref-prj-'));
  try {
    const store = openWorkspace(dataRoot);
    const aclStore = createRemoteAclStore(store);
    const ownerPolicy = aclStore.resolvePolicy(OWNER_PRINCIPAL_ID);
    const projects = createProjectsDomain(store, { dataRoot });

    const botId = 'bot_studio_ref';
    const botWs = ensureDefaultBotWorkspace(dataRoot, botId).path;
    store.put(STORE_TABLES.bots, {
      id: botId,
      version: 1,
      name: 'Studio Bot',
      workspacePath: botWs,
      permissionPolicy: 'trusted',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const project = projects.createProject({
      name: 'Studio',
      rootPath: projectDir,
      leadBotId: botId,
    });
    const sessionId = 'sess-attach-ref';
    store.put(STORE_TABLES.bot_sessions, {
      id: sessionId,
      version: 1,
      botId,
      projectId: project.id,
      title: 'Export test',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    mkdirSync(join(projectDir, 'export'), { recursive: true });
    const stlPath = join(projectDir, 'export', 'part.stl');
    writeFileSync(stlPath, 'solid part\nendsolid part\n', 'utf8');

    const run = makeRun({ id: 'run-attach-1', botId, sessionId, status: 'running', startedAt: Date.now() });
    const prepared: PreparedRun = {
      sessionMode: 'resume_owned',
      systemSegments: createSystemSegments({ stable: [promptBlock('base', 'identity', 'Base')] }),
      messages: [{ role: 'system', content: 'Base system prompt' }],
      metadata: {},
    };
    projects.decorate(run, prepared, { aclStore });

    const sysText = String(prepared.messages[0]?.content ?? '');
    assert.match(sysText, /Project folder \(primary workspace for this project/);
    assert.match(sysText, /refer to it as the project folder rather than the BOT's own workspace/);
    assert.match(sysText, /Secondary workspace \(BOT's own directory/);

    const execution: Execution = {
      run,
      prepared,
      signal: new AbortController().signal,
    } as unknown as Execution;

    await executeAttachFile({
      store,
      execution,
      activeGrants: [],
      rawInput: { path: 'export/part.stl', caption: 'Part STL' },
      principalPolicy: ownerPolicy,
      dataRoot,
      stageRunAttachment: (_r, params): AttachmentMeta => ({
        id: 'att-1',
        botId,
        name: params.name,
        mimeType: params.mimeType ?? 'application/octet-stream',
        bytes: params.bytes.byteLength,
        kind: 'file',
        sha256: 'deadbeef',
        createdAt: Date.now(),
      }),
    });

    const updatedSession = store.get<StoredSessionRecord>(STORE_TABLES.bot_sessions, sessionId);
    assert.ok(
      updatedSession?.referencedRelPaths?.includes('export/part.stl'),
      `expected export/part.stl in referencedRelPaths, got ${JSON.stringify(updatedSession?.referencedRelPaths)}`,
    );

    projects.closeWatchers();
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});
