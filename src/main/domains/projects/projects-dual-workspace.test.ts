import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { HostError, type Execution, type PreparedRun, type Run, type Runs } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { createSystemSegments } from '../../context/segments';
import { evaluateNativeToolDecision, type ToolExecutionProfile } from '../../models/execution-profile';
import { shellReferencesHostStateDir } from '../../policy/host-state-guard';
import { isZeroFloorProtectedPath } from '../../policy/sensitive-paths';
import { resolveExecutorWorkspace } from '../../policy/workspace-scope';
import { createRemoteAclEnforcer, createRemoteAclStore, OWNER_PRINCIPAL_ID } from '../../remote/acl';
import { openWorkspace } from '../../storage/sqlite';
import { createBots } from '../bots';
import { ensureDefaultBotWorkspace } from '../bot-workspace';
import { CODE_OUTLINE_SPEC, CODE_REFERENCES_SPEC, executeEngineeringTool } from '../engineering-tools';
import { createGroupChats } from '../group-chats';
import { buildMacosSeatbeltProfile } from '../process-sandbox';
import { prepareShellExecution } from '../shell-tool';
import { isProtectedExternalPath } from '../workspace/path-policy';
import { executeReadFile } from '../workspace/read-ops';
import { executeListFiles } from '../workspace/search-ops';
import { executeWorkspaceWrite } from '../workspace/write-ops';
import { createProjectsDomain } from './index';
import { listProjectConversations } from './lifecycle';
import { writeProjectMemoryFile } from './memory';
import {
  executeProjectMemoryTool,
  PROJECT_MEMORY_READ_SPEC,
  PROJECT_MEMORY_WRITE_SPEC,
  resolveProjectMemoryRunPrivilege,
} from './memory-tools';
import { executeProjectSearchTool, resolveProjectSearchRunAccess } from './search-tool';

function createTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeBotRun(params: {
  id: string;
  botId: string;
  sessionId?: string;
  principalId?: string;
  origin?: Record<string, unknown>;
  trigger?: Run['request']['trigger'];
}): Run {
  return {
    id: params.id,
    lastSeq: 0,
    status: 'running',
    createdAt: Date.now(),
    text: '',
    steps: [],
    request: {
      requestId: `req-${params.id}`,
      trigger: params.trigger ?? 'bot_message',
      executor: { kind: 'bot', id: params.botId },
      target: params.sessionId ? { sessionId: params.sessionId } : {},
      origin: {
        source: params.principalId && params.principalId !== OWNER_PRINCIPAL_ID ? 'remote' : 'local',
        principalId: params.principalId ?? OWNER_PRINCIPAL_ID,
        ...(params.origin ?? {}),
      },
      input: { text: 'test' },
    },
  } as unknown as Run;
}

function makeFakeRuns(store: ReturnType<typeof openWorkspace>): Runs {
  let seq = 0;
  const start = (request: Run['request']) => {
    const run: Run = {
      id: `run_${++seq}`,
      lastSeq: 0,
      status: 'queued',
      createdAt: Date.now(),
      text: '',
      steps: [],
      request,
    };
    store.put('runs', run);
    return run;
  };
  return {
    start,
    create: start,
    get(id: string) {
      return store.get<Run>('runs', id)!;
    },
    list() {
      return store.list<Run>('runs');
    },
    cancel() {},
  } as unknown as Runs;
}

test('Session-scoped dual workspace: Project session (default sandbox BOT) uses project as primary and BOT sandbox as secondary with strict dataRoot isolation', async () => {
  const dataRoot = createTempDir('th-dual-data-');
  const projectDir = createTempDir('th-dual-prj-');
  try {
    const store = openWorkspace(dataRoot);
    const aclStore = createRemoteAclStore(store);
    const ownerPolicy = aclStore.resolvePolicy(OWNER_PRINCIPAL_ID);
    const projects = createProjectsDomain(store, { dataRoot });

    const botId = 'bot_default_dual';
    const otherBotId = 'bot_sibling_secret';
    const botSandbox = ensureDefaultBotWorkspace(dataRoot, botId).path;
    const siblingSandbox = ensureDefaultBotWorkspace(dataRoot, otherBotId).path;

    writeFileSync(join(botSandbox, 'bot-note.md'), 'BOT personal template content', 'utf8');
    writeFileSync(join(siblingSandbox, 'sibling.txt'), 'SIBLING_SECRET', 'utf8');
    writeFileSync(join(dataRoot, 'host.sqlite'), 'SQLITE_BYTES', 'utf8');
    writeFileSync(join(projectDir, 'project-doc.md'), 'Project primary content', 'utf8');
    writeFileSync(join(projectDir, 'PROJECT.md'), '# Project Rules\nAlways cite sources.', 'utf8');

    // Create a symlink inside BOT's own sandbox pointing at sibling BOT's secret (must stay blocked!).
    const escapeLink = join(botSandbox, 'escape-to-sibling.txt');
    symlinkSync(join(siblingSandbox, 'sibling.txt'), escapeLink);

    store.put(STORE_TABLES.bots, {
      id: botId,
      name: 'Analyst',
      workspacePath: botSandbox,
      permissionPolicy: 'workspace_auto',
      archived: false,
    });
    const project = projects.createProject({ name: 'Alpha Project', rootPath: projectDir, leadBotId: botId });

    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-proj',
      botId,
      projectId: project.id,
      title: 'Project Chat',
      purpose: 'chat',
      archived: false,
      createdAt: 100,
      updatedAt: 100,
    });

    const projRun = makeBotRun({ id: 'r-proj', botId, sessionId: 'sess-proj' });
    const ws = resolveExecutorWorkspace(store, projRun, ownerPolicy, dataRoot);
    assert.equal(ws.workspacePath, project.rootPath);
    assert.equal(ws.projectId, project.id);
    assert.equal(ws.ownBotSandboxPath, botSandbox);
    assert.equal(ws.secondaryWorkspaces?.length, 1);
    assert.equal(ws.secondaryWorkspaces?.[0]?.kind, 'bot_workspace');
    assert.equal(ws.secondaryWorkspaces?.[0]?.rootPath, botSandbox);

    const exec = {
      run: projRun,
      prepared: { metadata: { projectId: project.id, workspacePath: project.rootPath } },
      signal: new AbortController().signal,
    } as unknown as Execution;

    // 1. Relative read resolves against Primary (Project root).
    const relRead = await executeReadFile(store, exec, [], { path: 'project-doc.md' }, ownerPolicy, dataRoot);
    assert.match(String(relRead.text), /Project primary content/);

    // 2. Direct read of BOT's own default sandbox by absolute path succeeds with zero approval.
    const secRead = await executeReadFile(
      store,
      exec,
      [],
      { path: join(botSandbox, 'bot-note.md') },
      ownerPolicy,
      dataRoot,
    );
    assert.match(String(secRead.text), /BOT personal template content/);

    // 3. Symlink escape from BOT's own sandbox to sibling BOT sandbox is HARD-BLOCKED (never readable).
    await assert.rejects(
      () => executeReadFile(store, exec, [], { path: escapeLink }, ownerPolicy, dataRoot),
      (err: unknown) =>
        err instanceof HostError && (err.code === 'SENSITIVE_PATH_BLOCKED' || err.code === 'TOOL_PERMISSION_REQUIRED'),
    );

    // 4. Write to BOT's own sandbox by absolute path prompts for approval under `workspace_auto`.
    let approveCount = 0;
    await executeWorkspaceWrite(
      store,
      exec,
      'write_file',
      { path: join(botSandbox, 'from-project.md'), content: 'saved from project' },
      () => {},
      async () => {
        approveCount += 1;
      },
      undefined,
      ownerPolicy,
      dataRoot,
    );
    assert.equal(approveCount, 1);
    assert.equal(readFileSync(join(botSandbox, 'from-project.md'), 'utf8'), 'saved from project');

    // 5. Under `trusted`, write to BOT's own sandbox auto-succeeds without prompt, while sibling/DB stay blocked.
    store.put(STORE_TABLES.bots, {
      id: botId,
      name: 'Analyst',
      workspacePath: botSandbox,
      permissionPolicy: 'trusted',
      archived: false,
    });
    let trustedApproveCount = 0;
    await executeWorkspaceWrite(
      store,
      exec,
      'write_file',
      { path: join(botSandbox, 'trusted-write.md'), content: 'trusted ok' },
      () => {},
      async () => {
        trustedApproveCount += 1;
      },
      undefined,
      ownerPolicy,
      dataRoot,
    );
    assert.equal(trustedApproveCount, 0);
    assert.equal(readFileSync(join(botSandbox, 'trusted-write.md'), 'utf8'), 'trusted ok');

    // Under interactive Owner `trusted`, passthrough applies; under unattended schedule or `workspace_auto`,
    // reading via symlink into sibling BOT sandbox and writing to sibling sandbox remain HARD-BLOCKED.
    const unattendedSchedExec = {
      run: {
        ...projRun,
        id: 'run-sched-dual',
        request: {
          ...projRun.request,
          trigger: 'schedule',
          origin: { kind: 'schedule', unattended: true },
        },
      },
      prepared: { metadata: { projectId: project.id, workspacePath: project.rootPath } },
      signal: new AbortController().signal,
    } as unknown as Execution;
    await assert.rejects(
      () => executeReadFile(store, unattendedSchedExec, [], { path: escapeLink }, ownerPolicy, dataRoot),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );

    await assert.rejects(
      () =>
        executeWorkspaceWrite(
          store,
          unattendedSchedExec,
          'write_file',
          { path: join(siblingSandbox, 'pwn.txt'), content: 'nope' },
          () => {},
          async () => {},
          undefined,
          ownerPolicy,
          dataRoot,
        ),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );

    // 6. Seatbelt & data-root shell guard: read-only carve-out for ownBotSandboxPath, sibling/DB stay blocked.
    const sbpl = buildMacosSeatbeltProfile({
      workspacePath: project.rootPath,
      extraReadDirs: [botSandbox],
      dataRoot,
    });
    assert.ok(sbpl.includes(botSandbox), 'Seatbelt must carve out read access for ownBotSandboxPath');
    assert.equal(
      shellReferencesHostStateDir(
        `cat "${join(botSandbox, 'bot-note.md')}"`,
        dataRoot,
        project.rootPath,
        project.rootPath,
        {
          allowedReadDirs: [botSandbox],
        },
      ),
      false,
    );
    assert.equal(
      shellReferencesHostStateDir(`cat "${join(siblingSandbox, 'sibling.txt')}"`, dataRoot, project.rootPath, [
        project.rootPath,
        botSandbox,
      ]),
      true,
    );
    assert.equal(
      shellReferencesHostStateDir(`cat "${join(dataRoot, 'host.sqlite')}"`, dataRoot, project.rootPath, [
        project.rootPath,
        botSandbox,
      ]),
      true,
    );

    // 7. decorateProjectRun injects full Project context + secondary BOT workspace pointer.
    const prepared: PreparedRun = {
      messages: [{ role: 'system', content: 'base' }],
      systemSegments: createSystemSegments({ stable: [{ id: 's', source: 'identity', content: 'base' }] }),
      metadata: {},
      sessionMode: 'resume_owned',
    };
    projects.decorate(projRun, prepared);
    assert.equal(prepared.metadata?.projectId, project.id);
    assert.equal(prepared.metadata?.workspacePath, project.rootPath);
    const sysText = String(prepared.messages[0]?.content ?? '');
    assert.match(sysText, /Active project: Alpha Project/);
    assert.match(sysText, /Always cite sources/);
    assert.match(sysText, /Secondary workspace \(BOT's own directory/);
    assert.ok(sysText.includes(botSandbox));
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});

test('Session-scoped dual workspace: Custom-directory BOT inside Project uses Project as Primary and custom dir as Secondary', async () => {
  const dataRoot = createTempDir('th-custom-data-');
  const customBotDir = createTempDir('th-custom-bot-');
  const projectDir = createTempDir('th-custom-prj-');
  try {
    const store = openWorkspace(dataRoot);
    const aclStore = createRemoteAclStore(store);
    const ownerPolicy = aclStore.resolvePolicy(OWNER_PRINCIPAL_ID);
    const projects = createProjectsDomain(store, { dataRoot });

    const botId = 'bot_custom';
    writeFileSync(join(customBotDir, 'custom-guide.md'), 'Custom BOT guide', 'utf8');
    writeFileSync(join(projectDir, 'README.md'), 'Project readme', 'utf8');

    store.put(STORE_TABLES.bots, {
      id: botId,
      name: 'Custom BOT',
      workspacePath: customBotDir,
      permissionPolicy: 'workspace_auto',
      archived: false,
    });
    const project = projects.createProject({ name: 'Beta Project', rootPath: projectDir, leadBotId: botId });

    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-beta',
      botId,
      projectId: project.id,
      title: 'Beta Chat',
      purpose: 'chat',
      archived: false,
      createdAt: 100,
      updatedAt: 100,
    });

    const run = makeBotRun({ id: 'r-custom-prj', botId, sessionId: 'sess-beta' });
    const ws = resolveExecutorWorkspace(store, run, ownerPolicy, dataRoot);
    assert.equal(ws.workspacePath, project.rootPath);
    assert.equal(ws.ownBotSandboxPath, undefined);
    assert.equal(ws.secondaryWorkspaces?.length, 1);
    assert.equal(ws.secondaryWorkspaces?.[0]?.rootPath, customBotDir);

    const exec = {
      run,
      prepared: { metadata: { projectId: project.id, workspacePath: project.rootPath } },
      signal: new AbortController().signal,
    } as unknown as Execution;

    const readCustom = await executeReadFile(
      store,
      exec,
      [],
      { path: join(customBotDir, 'custom-guide.md') },
      ownerPolicy,
      dataRoot,
    );
    assert.match(String(readCustom.text), /Custom BOT guide/);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
    rmSync(customBotDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});

test('Session-scoped dual workspace: Multi-project BOT list session keeps BOT workspace primary, exposes bound projects as secondary, isolates conversations, and enforces immutableDirs/.tidehand', async () => {
  const dataRoot = createTempDir('th-multi-data-');
  const projADir = createTempDir('th-multi-a-');
  const projBDir = createTempDir('th-multi-b-');
  try {
    const store = openWorkspace(dataRoot);
    const aclStore = createRemoteAclStore(store);
    const ownerPolicy = aclStore.resolvePolicy(OWNER_PRINCIPAL_ID);
    const runs = makeFakeRuns(store);
    const bots = createBots(
      store,
      runs,
      () => ({ epoch: 1, items: [] }),
      () => {},
      undefined,
      {
        dataRoot,
        aclStore,
      },
    );
    const projects = createProjectsDomain(store, { dataRoot });

    const createdBot = bots.handlers['bots.save']({
      name: 'Generalist',
      role: 'Generalist assistant',
      permissionPolicy: 'workspace_auto',
    }) as { id: string; workspacePath: string };
    const botId = createdBot.id;
    const botWs = createdBot.workspacePath;

    mkdirSync(join(projADir, '04-Research'), { recursive: true });
    writeFileSync(join(botWs, 'scratch.md'), 'BOT scratchpad', 'utf8');
    writeFileSync(join(projADir, 'PROJECT.md'), '# Project A Rules\nAlpha only rule.', 'utf8');
    writeFileSync(join(projADir, 'alpha.md'), 'Alpha unique keyword QUASAR_A', 'utf8');
    writeFileSync(join(projADir, '04-Research', 'filing.md'), 'Immutable source filing', 'utf8');
    writeFileSync(join(projBDir, 'PROJECT.md'), '# Project B Rules\nBeta only rule.', 'utf8');
    writeFileSync(join(projBDir, 'beta.md'), 'Beta unique keyword PULSAR_B', 'utf8');

    const projA = projects.createProject({
      name: 'Project A',
      rootPath: projADir,
      leadBotId: botId,
      immutableDirs: ['04-Research'],
    });
    const projB = projects.createProject({
      name: 'Project B',
      rootPath: projBDir,
      leadBotId: botId,
    });
    writeProjectMemoryFile(projA, {
      content: '# Memory A\nRemember Alpha constraint.',
      auth: { isOwnerUiEdit: true },
    });
    writeProjectMemoryFile(projB, {
      content: '# Memory B\nRemember Beta constraint.',
      auth: { isOwnerUiEdit: true },
    });

    // 1. conversations.send without projectId (BOT list) creates an UNSCOPED session (`projectId: undefined`).
    const sentBotList = (await bots.handlers['conversations.send']({
      botId,
      text: 'casual chat in bot list',
      requestId: 'req-bot-list-1',
    })) as { sessionId: string };
    const botListSess = store.get<{ id: string; projectId?: string }>(
      STORE_TABLES.bot_sessions,
      sentBotList.sessionId,
    )!;
    assert.equal(botListSess.projectId, undefined);

    // 2. conversations.send WITH explicit projectId creates a session scoped strictly to Project B.
    const sentProjB = (await bots.handlers['conversations.send']({
      botId,
      projectId: projB.id,
      text: 'work on project B',
      requestId: 'req-proj-b-1',
    })) as { sessionId: string };
    const projBSess = store.get<{ id: string; projectId?: string }>(STORE_TABLES.bot_sessions, sentProjB.sessionId)!;
    assert.equal(projBSess.projectId, projB.id);

    const createdProjA = bots.handlers['conversations.create']({
      botId,
      title: 'Work on A',
      projectId: projA.id,
    }) as { id: string };

    // 3. listProjectConversations strictly isolates sessions per project (no BOT-list bleed).
    const convsA = listProjectConversations(store, projA);
    assert.deepEqual(
      convsA.map((c) => c.sessionId),
      [createdProjA.id],
    );
    const convsB = listProjectConversations(store, projB);
    assert.deepEqual(
      convsB.map((c) => c.sessionId),
      [sentProjB.sessionId],
    );

    // 4. Unscoped BOT-list run: Primary = botWs, Secondary = [projA, projB]
    const botListRun = makeBotRun({ id: 'r-botlist', botId, sessionId: sentBotList.sessionId });
    const wsBotList = resolveExecutorWorkspace(store, botListRun, ownerPolicy, dataRoot);
    assert.equal(wsBotList.workspacePath, botWs);
    assert.equal(wsBotList.projectId, undefined);
    assert.equal(wsBotList.secondaryWorkspaces?.length, 2);

    const botListExec = {
      run: botListRun,
      prepared: { metadata: { workspacePath: botWs } },
      signal: new AbortController().signal,
    } as unknown as Execution;

    // Default `list_files({})` scans ONLY Primary workspace (`scratch.md`), not secondary projects.
    const defaultList = (await executeListFiles(store, botListExec, [], {}, ownerPolicy, dataRoot)) as {
      entries: Array<{ path: string }>;
    };
    assert.deepEqual(
      defaultList.entries.map((e) => e.path),
      ['scratch.md'],
    );

    // Explicit `read_file` into secondary Project A and Project B succeeds directly with zero approval.
    const readA = await executeReadFile(
      store,
      botListExec,
      [],
      { path: join(projA.rootPath, 'alpha.md') },
      ownerPolicy,
      dataRoot,
    );
    assert.match(String(readA.text), /QUASAR_A/);
    const readB = await executeReadFile(
      store,
      botListExec,
      [],
      { path: join(projB.rootPath, 'beta.md') },
      ownerPolicy,
      dataRoot,
    );
    assert.match(String(readB.text), /PULSAR_B/);

    // Writing to secondary Project A's `immutableDirs` or `.tidehand/` is HARD-BLOCKED even under `trusted`!
    store.put(STORE_TABLES.bots, {
      ...store.get(STORE_TABLES.bots, botId)!,
      permissionPolicy: 'trusted',
    });
    await assert.rejects(
      () =>
        executeWorkspaceWrite(
          store,
          botListExec,
          'write_file',
          { path: join(projA.rootPath, '04-Research', 'filing.md'), content: 'overwrite' },
          () => {},
          async () => {},
          undefined,
          ownerPolicy,
          dataRoot,
        ),
      (err: unknown) => err instanceof HostError && err.code === 'IMMUTABLE_SOURCE_DIR',
    );
    await assert.rejects(
      () =>
        executeWorkspaceWrite(
          store,
          botListExec,
          'write_file',
          { path: join(projA.rootPath, '.tidehand', 'project.json'), content: '{}' },
          () => {},
          async () => {},
          undefined,
          ownerPolicy,
          dataRoot,
        ),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );

    // 5. Prompt decoration in BOT-list session injects `<linked_projects>` manifest ONLY (no full PROJECT.md / memory).
    const botListPrepared: PreparedRun = {
      messages: [{ role: 'system', content: 'base' }],
      systemSegments: createSystemSegments({ stable: [{ id: 's', source: 'identity', content: 'base' }] }),
      metadata: {},
      sessionMode: 'resume_owned',
    };
    projects.decorate(botListRun, botListPrepared);
    assert.equal(botListPrepared.metadata?.projectId, undefined);
    const botListPrompt = String(botListPrepared.messages[0]?.content ?? '');
    assert.match(botListPrompt, /<linked_projects>/);
    assert.match(botListPrompt, /Project A/);
    assert.match(botListPrompt, /Project B/);
    assert.doesNotMatch(botListPrompt, /Alpha only rule/);
    assert.doesNotMatch(botListPrompt, /Remember Alpha constraint/);

    // 6. Project B session decorates strictly Project B (never Project A).
    const projBRun = makeBotRun({ id: 'r-projb', botId, sessionId: sentProjB.sessionId });
    const projBPrepared: PreparedRun = {
      messages: [{ role: 'system', content: 'base' }],
      systemSegments: createSystemSegments({ stable: [{ id: 's', source: 'identity', content: 'base' }] }),
      metadata: {},
      sessionMode: 'resume_owned',
    };
    projects.decorate(projBRun, projBPrepared);
    assert.equal(projBPrepared.metadata?.projectId, projB.id);
    const projBPrompt = String(projBPrepared.messages[0]?.content ?? '');
    assert.match(projBPrompt, /Active project: Project B/);
    assert.match(projBPrompt, /Beta only rule/);
    assert.doesNotMatch(projBPrompt, /Alpha only rule/);

    // 7. `project_search` and `project_memory_read` work on demand from unscoped BOT-list session.
    const searchAccess = resolveProjectSearchRunAccess(store, botListRun, undefined, ownerPolicy);
    assert.equal(searchAccess?.isUnscopedBotSession, true);
    assert.equal(searchAccess?.boundProjects.length, 2);

    const searchAll = (await executeProjectSearchTool({
      store,
      execution: botListExec,
      ctx: { nonOwnerRun: false, principalPolicy: ownerPolicy } as never,
      input: { query: 'PULSAR_B' },
      intent: () => {},
      indexer: projects.indexer,
    })) as { hits: Array<{ projectId?: string; relPath?: string }> };
    assert.ok(searchAll.hits.some((h) => h.projectId === projB.id));

    const memPriv = resolveProjectMemoryRunPrivilege(store, botListRun, undefined, ownerPolicy);
    assert.equal(memPriv?.canRead, true);
    assert.equal(memPriv?.canDirectWrite, false);
    assert.equal(memPriv?.canPropose, false);

    // Without projectId when bound to 2 projects, returns disambiguation list.
    const memAmbig = executeProjectMemoryTool({
      store,
      execution: botListExec,
      ctx: { nonOwnerRun: false, principalPolicy: ownerPolicy } as never,
      name: PROJECT_MEMORY_READ_SPEC.name,
      input: {},
      intent: () => {},
    }) as { needsProjectId?: boolean; boundProjects?: Array<{ projectId: string }> };
    assert.equal(memAmbig.needsProjectId, true);
    assert.equal(memAmbig.boundProjects?.length, 2);

    // With explicit projectId, reads Project A's memory cleanly.
    const memReadA = executeProjectMemoryTool({
      store,
      execution: botListExec,
      ctx: { nonOwnerRun: false, principalPolicy: ownerPolicy } as never,
      name: PROJECT_MEMORY_READ_SPEC.name,
      input: { projectId: projA.id },
      intent: () => {},
    }) as { content: string; projectId: string };
    assert.equal(memReadA.projectId, projA.id);
    assert.match(memReadA.content, /Remember Alpha constraint/);

    // Direct write from unscoped BOT-list session is rejected.
    assert.throws(
      () =>
        executeProjectMemoryTool({
          store,
          execution: botListExec,
          ctx: { nonOwnerRun: false, principalPolicy: ownerPolicy } as never,
          name: PROJECT_MEMORY_WRITE_SPEC.name,
          input: { content: 'hack' },
          intent: () => {},
        }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
    rmSync(projADir, { recursive: true, force: true });
    rmSync(projBDir, { recursive: true, force: true });
  }
});

test('Session-scoped dual workspace security: non-owner and external group turns NEVER receive secondary workspaces and enforce excludedSubdirs even on unscoped sessions', async () => {
  const dataRoot = createTempDir('th-sec-data-');
  const projDir = createTempDir('th-sec-prj-');
  try {
    const store = openWorkspace(dataRoot);
    const aclStore = createRemoteAclStore(store);
    const projects = createProjectsDomain(store, { dataRoot });

    const botId = 'bot_shared_sec';
    const botSandbox = ensureDefaultBotWorkspace(dataRoot, botId).path;
    writeFileSync(join(botSandbox, 'owner-private.md'), 'OWNER_PRIVATE_SANDBOX', 'utf8');
    mkdirSync(join(projDir, '05-Private'), { recursive: true });
    writeFileSync(join(projDir, 'public.md'), 'public', 'utf8');
    writeFileSync(join(projDir, '05-Private', 'secret.md'), 'secret', 'utf8');

    store.put(STORE_TABLES.bots, {
      id: botId,
      name: 'Shared BOT',
      workspacePath: botSandbox,
      permissionPolicy: 'workspace_auto',
      archived: false,
    });
    const proj = projects.createProject({ name: 'Shared Prj', rootPath: projDir, leadBotId: botId });

    const collaborator = aclStore.savePrincipal({
      displayName: 'Collab',
      preset: 'family',
      bots: { grants: { [botId]: 'chat_shared' } },
      projects: {
        grants: { [proj.id]: 'collaborate' },
        scopes: { [proj.id]: { conversationMode: 'shared', excludedSubdirs: ['05-Private'] } },
      },
    });

    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-collab-prj',
      botId,
      projectId: proj.id,
      title: 'Shared Project Session',
      purpose: 'chat',
      visibility: 'shared',
      archived: false,
      createdAt: 100,
      updatedAt: 100,
    });

    // 1. Non-owner in a Project session gets zero secondary workspaces and cannot read Owner's BOT sandbox.
    const collabPrjRun = makeBotRun({
      id: 'r-collab-prj',
      botId,
      sessionId: 'sess-collab-prj',
      principalId: collaborator.id,
    });
    const wsCollab = resolveExecutorWorkspace(store, collabPrjRun, collaborator, dataRoot);
    assert.equal(wsCollab.workspacePath, proj.rootPath);
    assert.equal(wsCollab.secondaryWorkspaces, undefined);
    assert.equal(wsCollab.ownBotSandboxPath, undefined);
    assert.deepEqual(wsCollab.excludedSubdirs, ['05-Private']);

    const collabExec = {
      run: collabPrjRun,
      prepared: { metadata: { nonOwner: true, projectId: proj.id } },
      signal: new AbortController().signal,
    } as unknown as Execution;
    await assert.rejects(() =>
      executeReadFile(store, collabExec, [], { path: join(botSandbox, 'owner-private.md') }, collaborator, dataRoot),
    );

    // 2. Non-owner in an unscoped session on a BOT whose workspacePath === proj.rootPath STILL enforces excludedSubdirs.
    store.put(STORE_TABLES.bots, {
      id: botId,
      name: 'Shared BOT',
      workspacePath: proj.rootPath,
      permissionPolicy: 'workspace_auto',
      archived: false,
    });
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess-collab-unscoped',
      botId,
      title: 'Unscoped Session',
      purpose: 'chat',
      visibility: 'private',
      ownerPrincipalId: collaborator.id,
      archived: false,
      createdAt: 100,
      updatedAt: 100,
    });
    const unscopedCollabRun = makeBotRun({
      id: 'r-collab-unscoped',
      botId,
      sessionId: 'sess-collab-unscoped',
      principalId: collaborator.id,
    });
    const wsUnscopedCollab = resolveExecutorWorkspace(store, unscopedCollabRun, collaborator, dataRoot);
    assert.equal(wsUnscopedCollab.secondaryWorkspaces, undefined);
    assert.deepEqual(wsUnscopedCollab.excludedSubdirs, ['05-Private']);

    // 3. External IM group owner turn NEVER receives secondary workspaces.
    const extGroupRun = makeBotRun({
      id: 'r-ext-group',
      botId,
      sessionId: 'sess-collab-prj',
      origin: { kind: 'channel', chatType: 'group', isOwner: true },
    });
    const wsExtGroup = resolveExecutorWorkspace(store, extGroupRun, undefined, dataRoot);
    assert.equal(wsExtGroup.secondaryWorkspaces, undefined);
    assert.equal(wsExtGroup.ownBotSandboxPath, undefined);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
    rmSync(projDir, { recursive: true, force: true });
  }
});

test('CR P0/P1 regressions: trusted shell zero-floor escapes, ancestor dataRoot, unattended isolation, native runtime guards, engineering-tools excludedSubdirs, groupChats.send projectId, fork inheritance, and .tidehand dataRoot', async () => {
  const outerTemp = createTempDir('th-cr-outer-');
  // Intentionally place dataRoot under a `.tidehand` segment (P1-4 regression: ~/.tidehand/bots/<id>).
  const dataRoot = join(outerTemp, '.tidehand');
  mkdirSync(dataRoot, { recursive: true });
  const projADir = createTempDir('th-cr-prja-');
  const projBDir = createTempDir('th-cr-prjb-');
  try {
    const store = openWorkspace(dataRoot);
    const aclStore = createRemoteAclStore(store);
    const enforcer = createRemoteAclEnforcer({ store, aclStore });
    const ownerPolicy = aclStore.resolvePolicy(OWNER_PRINCIPAL_ID);
    const runs = makeFakeRuns(store);
    const bots = createBots(
      store,
      runs,
      () => ({ epoch: 1, items: [] }),
      () => {},
      undefined,
      {
        dataRoot,
        aclStore,
      },
    );
    const groupChats = createGroupChats(store, runs, () => ({ epoch: 1, items: [] }), undefined, { aclStore });
    const projects = createProjectsDomain(store, { dataRoot });

    const createdBot = bots.handlers['bots.save']({
      name: 'CR Guard BOT',
      role: 'Tester',
      permissionPolicy: 'trusted',
      allowShell: true,
    }) as { id: string; workspacePath: string };
    const botId = createdBot.id;
    const botSandbox = createdBot.workspacePath;

    mkdirSync(join(projADir, '04-Research'), { recursive: true });
    mkdirSync(join(projADir, '05-Private'), { recursive: true });
    writeFileSync(join(botSandbox, 'sandbox-note.md'), 'SANDBOX_UNDER_DOT_TIDEHAND', 'utf8');
    writeFileSync(join(projADir, '04-Research', 'source.md'), 'IMMUTABLE_SOURCE', 'utf8');
    writeFileSync(join(projADir, '05-Private', 'hr.ts'), 'export function secretSalary() { return 999; }\n', 'utf8');
    writeFileSync(join(projADir, 'public.ts'), 'export function publicHelper() { return 1; }\n', 'utf8');
    writeFileSync(join(projBDir, 'b.ts'), 'export function betaOnly() { return 2; }\n', 'utf8');

    const projA = projects.createProject({
      name: 'CR Project A',
      rootPath: projADir,
      leadBotId: botId,
      immutableDirs: ['04-Research'],
    });
    const projB = projects.createProject({
      name: 'CR Project B',
      rootPath: projBDir,
      leadBotId: botId,
    });

    const prjASess = bots.handlers['conversations.create']({
      botId,
      title: 'Proj A Chat',
      projectId: projA.id,
    }) as { id: string };
    const prjARun = makeBotRun({ id: 'r-cr-prja', botId, sessionId: prjASess.id });
    const prjAExec = {
      run: prjARun,
      prepared: { metadata: { projectId: projA.id, workspacePath: projA.rootPath } },
      signal: new AbortController().signal,
    } as unknown as Execution;

    // P1-4: Reading ownBotSandboxPath under a `.../.tidehand` dataRoot works cleanly.
    const dotTidehandRead = await executeReadFile(
      store,
      prjAExec,
      [],
      { path: join(botSandbox, 'sandbox-note.md') },
      ownerPolicy,
      dataRoot,
    );
    assert.match(String(dotTidehandRead.text), /SANDBOX_UNDER_DOT_TIDEHAND/);

    // P0-1 #3: Ancestor of dataRoot (dirname(dataRoot)) MUST NEVER exempt dataRoot.
    const dbTarget = join(dataRoot, 'vault', 'keys.json');
    assert.equal(isZeroFloorProtectedPath(dbTarget, dataRoot, projA.rootPath, [], [dirname(dataRoot)]), true);
    assert.equal(
      await isProtectedExternalPath(dbTarget, dataRoot, projA.rootPath, [], undefined, {
        allowedDataRootDirs: [dirname(dataRoot)],
      }),
      true,
    );
    assert.equal(shellReferencesHostStateDir(`cat "${dbTarget}"`, dataRoot, projA.rootPath, dirname(dataRoot)), true);

    // P0-1 #1 & #2: Interactive Owner `trusted` shell passes straight through without application-layer
    // path/shell blacklists, while unattended `schedule` (`trusted`) STILL hard-blocks sibling BOTs,
    // `ln -s ../..` symlink pivots, Vault, and DB access.
    const ownSandboxSetupPrep = await prepareShellExecution({
      store,
      execution: prjAExec,
      toolName: 'run_shell',
      command: `mkdir -p "${join(botSandbox, 'bambu-env')}"`,
      principalPolicy: ownerPolicy,
      dataRoot,
    });
    assert.equal(ownSandboxSetupPrep.mustApprove, false);
    const prjASchedExec = {
      run: {
        ...prjAExec.run,
        id: 'run-prja-sched',
        request: {
          ...prjAExec.run.request,
          trigger: 'schedule',
          origin: { kind: 'schedule', unattended: true },
        },
      },
      prepared: prjAExec.prepared,
      signal: new AbortController().signal,
    } as unknown as Execution;
    await assert.rejects(
      () =>
        prepareShellExecution({
          store,
          execution: prjASchedExec,
          toolName: 'run_shell',
          command: `cat "${join(dataRoot, 'bots', 'other-bot-id', 'secret.txt')}"`,
          principalPolicy: ownerPolicy,
          dataRoot,
        }),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );
    await assert.rejects(
      () =>
        prepareShellExecution({
          store,
          execution: prjASchedExec,
          toolName: 'run_shell',
          command: `ln -s ../.. "${join(botSandbox, 'pivot')}"`,
          principalPolicy: ownerPolicy,
          dataRoot,
        }),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );
    const readonlyShellPrep = await prepareShellExecution({
      store,
      execution: prjAExec,
      toolName: 'run_shell',
      command: `cat "${join(botSandbox, 'sandbox-note.md')}"`,
      principalPolicy: ownerPolicy,
      dataRoot,
    });
    assert.equal(readonlyShellPrep.mustApprove, false);

    // P0-4: Even under `trusted`, mutating shell commands targeting `.tidehand/` or `immutableDirs` MUST require approval.
    const mutateImmutablePrep = await prepareShellExecution({
      store,
      execution: prjAExec,
      toolName: 'run_shell',
      command: `echo hacked > 04-Research/source.md`,
      principalPolicy: ownerPolicy,
      dataRoot,
    });
    assert.equal(mutateImmutablePrep.mustApprove, true);
    const mutateTidehandPrep = await prepareShellExecution({
      store,
      execution: prjAExec,
      toolName: 'run_shell',
      command: `rm -rf .tidehand`,
      principalPolicy: ownerPolicy,
      dataRoot,
    });
    assert.equal(mutateTidehandPrep.mustApprove, true);

    // P1-4 pre-approval check: under `workspace_auto`, writing to secondary project's immutableDirs rejects BEFORE calling approveWrite.
    store.put(STORE_TABLES.bots, { ...store.get(STORE_TABLES.bots, botId)!, permissionPolicy: 'workspace_auto' });
    const unscopedSess = bots.handlers['conversations.create']({ botId, title: 'BOT List' }) as { id: string };
    const unscopedRun = makeBotRun({ id: 'r-cr-unscoped', botId, sessionId: unscopedSess.id });
    const unscopedExec = {
      run: unscopedRun,
      prepared: { metadata: { workspacePath: botSandbox } },
      signal: new AbortController().signal,
    } as unknown as Execution;
    let promptedBeforeImmutableBlock = false;
    await assert.rejects(
      () =>
        executeWorkspaceWrite(
          store,
          unscopedExec,
          'write_file',
          { path: join(projA.rootPath, '04-Research', 'source.md'), content: 'blocked before approval' },
          () => {},
          async () => {
            promptedBeforeImmutableBlock = true;
          },
          undefined,
          ownerPolicy,
          dataRoot,
        ),
      (err: unknown) => err instanceof HostError && err.code === 'IMMUTABLE_SOURCE_DIR',
    );
    assert.equal(promptedBeforeImmutableBlock, false);

    // P0-2: Unattended / automated / subagent runs NEVER receive secondaryWorkspaces or ownBotSandboxPath.
    for (const automatedRun of [
      makeBotRun({ id: 'r-sched', botId, sessionId: prjASess.id, trigger: 'schedule' }),
      makeBotRun({
        id: 'r-proact',
        botId,
        sessionId: unscopedSess.id,
        trigger: 'proactive',
        origin: { kind: 'watcher', unattended: true },
      }),
      makeBotRun({ id: 'r-webhook', botId, sessionId: unscopedSess.id, origin: { kind: 'webhook', unattended: true } }),
      makeBotRun({
        id: 'r-sub',
        botId,
        sessionId: prjASess.id,
        trigger: 'object_call',
        origin: { ephemeralSubagent: true, mountWorkspace: true, projectId: projA.id },
      }),
    ]) {
      const autoWs = resolveExecutorWorkspace(store, automatedRun, ownerPolicy, dataRoot);
      assert.equal(
        autoWs.secondaryWorkspaces,
        undefined,
        `Automated run ${automatedRun.id} must not mount secondary workspaces`,
      );
      assert.equal(
        autoWs.ownBotSandboxPath,
        undefined,
        `Automated run ${automatedRun.id} must not expose ownBotSandboxPath`,
      );
    }

    // P0-3: Native CLI `evaluateNativeToolDecision` enforces `.tidehand/` and `immutableDirs` even under `trusted`,
    // and permits Owner 1:1 reads into `ownBotSandboxPath`.
    const trustedNativeProfile: ToolExecutionProfile = {
      mode: 'native_owner',
      nonOwner: false,
      allowNativeFileTools: true,
      allowNativeFileWrites: true,
      allowNativeShell: true,
      allowNativeWeb: true,
      workspacePath: projA.rootPath,
      permissionPolicy: 'trusted',
      planMode: false,
      denySensitivePaths: true,
      requireHostApprovalForExternalWrite: true,
      failClosedOnApproval: false,
      dataRoot,
      ownBotSandboxPath: botSandbox,
      readOnlyDirs: [botSandbox],
      projectProtections: [{ rootPath: projA.rootPath, immutableDirs: ['04-Research'] }],
    };
    assert.equal(
      evaluateNativeToolDecision({
        profile: trustedNativeProfile,
        toolName: 'Read',
        isWrite: false,
        isShell: false,
        input: { file_path: join(botSandbox, 'sandbox-note.md') },
      }).action,
      'allow',
    );
    assert.equal(
      evaluateNativeToolDecision({
        profile: trustedNativeProfile,
        toolName: 'Write',
        isWrite: true,
        isShell: false,
        input: { file_path: join(projA.rootPath, '.tidehand', 'project.json') },
      }).action,
      'deny',
    );
    assert.equal(
      evaluateNativeToolDecision({
        profile: trustedNativeProfile,
        toolName: 'Edit',
        isWrite: true,
        isShell: false,
        input: { file_path: join(projA.rootPath, '04-Research', 'source.md') },
      }).action,
      'deny',
    );
    assert.equal(
      evaluateNativeToolDecision({
        profile: trustedNativeProfile,
        toolName: 'Bash',
        isWrite: false,
        isShell: true,
        input: { command: 'echo x > 04-Research/source.md' },
      }).action,
      'ask',
    );

    // P0-5: `engineering-tools` enforces `excludedSubdirs` for non-owners and skips secondary roots when path is omitted.
    const member = aclStore.savePrincipal({
      displayName: 'Guest Dev',
      preset: 'family',
      bots: { grants: { [botId]: 'chat_shared' } },
      projects: {
        grants: { [projA.id]: 'collaborate' },
        scopes: { [projA.id]: { conversationMode: 'shared', excludedSubdirs: ['05-Private'] } },
      },
    });
    const memberPrjRun = makeBotRun({
      id: 'r-eng-member',
      botId,
      sessionId: prjASess.id,
      principalId: member.id,
    });
    const memberPrjExec = {
      run: memberPrjRun,
      prepared: { metadata: { projectId: projA.id, nonOwner: true } },
      signal: new AbortController().signal,
    } as unknown as Execution;
    await assert.rejects(
      () =>
        executeEngineeringTool({
          store,
          execution: memberPrjExec,
          activeGrants: [],
          name: CODE_OUTLINE_SPEC.name,
          input: { path: '05-Private/hr.ts' },
          intent: () => {},
          principalPolicy: member,
          nonOwnerRun: true,
          approve: async () => {},
          dataRoot,
        }),
      (err: unknown) => err instanceof HostError && err.code === 'FILE_NOT_FOUND',
    );
    const memberRefs = (await executeEngineeringTool({
      store,
      execution: memberPrjExec,
      activeGrants: [],
      name: CODE_REFERENCES_SPEC.name,
      input: { symbol: 'secretSalary' },
      intent: () => {},
      principalPolicy: member,
      nonOwnerRun: true,
      approve: async () => {},
      dataRoot,
    })) as { references: Array<{ path: string }> };
    assert.equal(memberRefs.references.length, 0);

    // Unscoped owner `code_references` without explicit path does NOT scan secondary Project B (`betaOnly`).
    const ownerRefs = (await executeEngineeringTool({
      store,
      execution: unscopedExec,
      activeGrants: [],
      name: CODE_REFERENCES_SPEC.name,
      input: { symbol: 'betaOnly' },
      intent: () => {},
      principalPolicy: ownerPolicy,
      nonOwnerRun: false,
      approve: async () => {},
      dataRoot,
    })) as { references: Array<{ path: string }> };
    assert.equal(ownerRefs.references.length, 0);

    // P1-1: `groupChats.send({ groupChatId, projectId: projB.id })` creates a dedicated Project B session
    // even when an unscoped initial group session already exists!
    const createdBot2 = bots.handlers['bots.save']({ name: 'Peer BOT', role: 'Peer' }) as { id: string };
    const createdGroup = groupChats.handlers['groupChats.save']({
      name: 'Dual Group',
      memberBotIds: [botId, createdBot2.id],
      leadBotId: botId,
    }) as { id: string };
    projects.handlers['projects.linkEntity']({
      projectId: projB.id,
      entityKind: 'group',
      entityId: createdGroup.id,
    });
    const sentGroupB = (await groupChats.handlers['groupChats.send']({
      groupChatId: createdGroup.id,
      projectId: projB.id,
      text: 'Hello Project B group',
      requestId: 'req-grp-b-1',
    })) as { groupSessionId: string };
    const grpBSess = store.get<{ id: string; projectId?: string }>(
      STORE_TABLES.group_sessions,
      sentGroupB.groupSessionId,
    )!;
    assert.equal(grpBSess.projectId, projB.id);

    // P1-2: `conversations.fork` preserves `source.projectId`.
    const sentForFork = (await bots.handlers['conversations.send']({
      botId,
      sessionId: prjASess.id,
      text: 'First turn in Project A',
      requestId: 'req-fork-src-1',
    })) as { messageId: string };
    const forked = bots.handlers['conversations.fork']({
      botId,
      sessionId: prjASess.id,
      fromMessageId: sentForFork.messageId,
      title: 'Forked A',
    }) as { id: string; projectId?: string };
    assert.equal(forked.projectId, projA.id);

    // P1-3: ACL `conversations.create` / `conversations.send` follow `botMode` when unscoped and `project.conversationMode` when explicit.
    const isoProjMember = aclStore.savePrincipal({
      displayName: 'Unscoped Shared Guest',
      preset: 'family',
      bots: { grants: { [botId]: 'chat_shared' } },
      projects: {
        grants: { [projA.id]: 'collaborate' },
        scopes: { [projA.id]: { conversationMode: 'isolated' } },
      },
    });
    // Unscoped BOT-list shared chat is allowed because botMode === 'chat_shared'.
    assert.equal(
      enforcer.authorizeRpc(isoProjMember, 'conversations.create', { botId, visibility: 'shared' }).allowed,
      true,
    );
    assert.equal(
      enforcer.authorizeRpc(isoProjMember, 'conversations.send', { botId, text: 'hi', visibility: 'shared' }).allowed,
      true,
    );
    // Project-scoped shared chat is denied because project conversationMode === 'isolated'.
    assert.equal(
      enforcer.authorizeRpc(isoProjMember, 'conversations.send', {
        botId,
        projectId: projA.id,
        text: 'hi',
        visibility: 'shared',
      }).allowed,
      false,
    );
    // Project-scoped send to an unauthorized project (projB has no grant) is denied at ACL layer.
    assert.equal(
      enforcer.authorizeRpc(isoProjMember, 'conversations.send', {
        botId,
        projectId: projB.id,
        text: 'hi',
      }).allowed,
      false,
    );
  } finally {
    rmSync(outerTemp, { recursive: true, force: true });
    rmSync(projADir, { recursive: true, force: true });
    rmSync(projBDir, { recursive: true, force: true });
  }
});
