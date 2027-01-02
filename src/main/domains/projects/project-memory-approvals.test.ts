import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Execution } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { createRemoteAclStore, OWNER_PRINCIPAL_ID } from '../../remote/acl';
import { openWorkspace } from '../../storage/sqlite';
import { createProjectsDomain } from './index';
import { executeReadFile } from '../workspace/read-ops';
import { executeRunShell } from '../shell-tool';
import { readWorkspaceInstructions } from '../context';
import { resolveProjectSearchRunAccess } from './search-tool';
import { resolveExecutorWorkspace } from '../../policy/workspace-scope';
import { executeProjectMemoryTool, readScopedProjectMemory, resolveProjectMemoryRunPrivilege } from './memory-tools';
import { readProjectMemoryFile, renderProjectMemoryPromptBlock, writeProjectMemoryFile } from './memory';

function fixture(t: TestContext) {
  const tmp = mkdtempSync(join(tmpdir(), 'th-memory-read-'));
  const [dataRoot, rootPath, workspacePath] = ['data', 'project folder', 'bot'].map((part) => join(tmp, part));
  for (const path of [rootPath, workspacePath, dataRoot]) mkdirSync(path);
  const store = openWorkspace(dataRoot);
  t.after(() => {
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  });
  const principalPolicy = createRemoteAclStore(store).resolvePolicy(OWNER_PRINCIPAL_ID);
  const projects = createProjectsDomain(store, { dataRoot });
  const botId = 'reader',
    sessionId = 'session';
  store.put(STORE_TABLES.bots, {
    id: botId,
    name: 'Reader',
    workspacePath,
    permissionPolicy: 'trusted',
    allowShell: true,
    archived: false,
  });
  const project = projects.createProject({ name: 'Fixture', rootPath, leadBotId: botId });
  const session = {
    id: sessionId,
    botId,
    projectId: project.id,
    title: 'Fixture',
    purpose: 'chat',
    archived: false,
    createdAt: 100,
    updatedAt: 100,
  };
  store.put(STORE_TABLES.bot_sessions, session);
  const run = {
    id: 'demo',
    lastSeq: 0,
    status: 'running',
    createdAt: Date.now(),
    text: '',
    steps: [],
    request: {
      requestId: 'request',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: botId },
      target: { sessionId },
      origin: { source: 'local', principalId: OWNER_PRINCIPAL_ID },
      input: { text: 'fixture' },
    },
  };
  const execution = {
    run,
    prepared: {
      tools: [{ name: 'project_memory_read' }, { name: 'read_file' }],
      metadata: { projectId: project.id, workspacePath: project.rootPath },
    },
    signal: new AbortController().signal,
  } as unknown as Execution;
  const dir = join(rootPath, '.tidehand/memory');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(rootPath, 'PROJECT.md'), 'Test rules');
  const approve = async () => {
    throw new Error('approval requested');
  };
  const invoke = (command: string, extra = {}, beforeExecute?: () => Promise<void>) =>
    executeRunShell(store, execution, { command, ...extra }, () => {}, approve, principalPolicy, dataRoot, undefined, {
      beforeExecute,
    });
  return { dir, project, store, session, execution, invoke, rootPath };
}

const read = 'cat .tidehand/memory/MEMORY.md';
const list = 'ls -la .tidehand/memory/';
test('owner project context requests avoid shell approval and return current scoped data', async (t) => {
  const { invoke, dir, project } = fixture(t);
  const command =
    'cd "' +
    project.rootPath +
    '" && cat PROJECT.md && echo "########## MEMORY" && ' +
    read +
    ' && echo "##### ls memory" && ' +
    list;
  writeFileSync(join(dir, 'topic.md'), 'Unrelated body');
  for (let i = 0; i < 10; i++) {
    writeFileSync(join(dir, 'MEMORY.md'), 'revision ' + i);
    const result = await invoke(command);
    assert.equal(result.shellExecuted, false);
    assert.equal(result.exitCode, undefined);
    assert.equal(result.instructions, 'Test rules');
    assert.equal(result.content, 'revision ' + i);
    assert.deepEqual(
      (result.files as { fileName: string }[]).map((f) => f.fileName),
      ['MEMORY.md', 'topic.md'],
    );
    assert.doesNotMatch(JSON.stringify(result), /Unrelated body/);
  }
});
test('memory listing is metadata-only and a missing index is not created', async (t) => {
  const { invoke, dir } = fixture(t);
  assert.equal((await invoke(read)).exists, false);
  writeFileSync(join(dir, 'topic.md'), 'private body');
  const result = await invoke(list);
  assert.equal(result.content, undefined);
  assert.equal((result.files as unknown[]).length, 1);
  assert.doesNotMatch(JSON.stringify(result), /private body/);
  assert.equal((await invoke('cat .tidehand/memory/topic.md')).content, 'private body');
});
test('a linked memory file is never read or injected', async (t) => {
  const { invoke, dir, project, rootPath } = fixture(t);
  symlinkSync(join(rootPath, 'PROJECT.md'), join(dir, 'MEMORY.md'));
  assert.throws(() => readProjectMemoryFile(rootPath));
  assert.equal(renderProjectMemoryPromptBlock(project, { writable: true }), undefined);
  await assert.rejects(invoke(read), (err) => !String(err).includes('approval requested'));
});

test('mixed mutations and explicit networking keep approval while pure read-only trusted commands skip scoped conversion', async (t) => {
  const { invoke, execution, dir } = fixture(t);
  writeFileSync(join(dir, 'MEMORY.md'), 'hello');
  // Mutating, redirecting, or network-mixed commands touching `.tidehand/` MUST still require approval.
  for (const command of [
    read + ' && echo sample > .tidehand/project.json',
    read + ' && curl https://example.invalid',
    read + ' > /tmp/th-memory-export.txt',
  ]) {
    await assert.rejects(invoke(command), /approval requested/, command);
  }
  await assert.rejects(invoke(read, { allowNetwork: true }), /approval requested/);

  // Under interactive private Owner `trusted`, pure read-only commands outside the narrow
  // `prepareProjectContextRead` grammar run directly via shell instead of falsely converting or blocking.
  for (const command of [
    read + ' | wc -c',
    read + ' && pwd',
    read + '; pwd',
    read + ' && echo "$PWD"',
    'cat .tidehand/project.json',
    'cat .tidehand/memory/../project.json',
  ]) {
    const res = await invoke(command);
    assert.equal(res.shellExecuted, undefined, command);
    assert.equal(res.exitCode, 0, command);
  }
  const exactShell = await invoke(read, { requireShell: true });
  assert.equal(exactShell.shellExecuted, undefined);
  assert.equal(exactShell.exitCode, 0);

  const withoutMemory = { ...execution.prepared, tools: [] };
  Object.assign(execution, { prepared: withoutMemory });
  const directWithoutTool = await invoke(read);
  assert.equal(directWithoutTool.shellExecuted, undefined);
  assert.equal(directWithoutTool.exitCode, 0);
});
test('an archived session during preflight cannot receive scoped data', async (t) => {
  const { invoke, store, session } = fixture(t);
  await assert.rejects(
    invoke(read, {}, async () => {
      store.put(STORE_TABLES.bot_sessions, { ...session, archived: true });
    }),
    { code: 'RESOURCE_OUT_OF_SCOPE' },
  );
});
test('the project context reader rejects links on a memory directory and instructions', async (t) => {
  const { invoke, dir, rootPath, project } = fixture(t);
  renameSync(dir, dir + '-other');
  symlinkSync(dir + '-other', dir, 'junction');
  await assert.rejects(invoke(list), { code: 'SENSITIVE_PATH_BLOCKED' });
  assert.equal(renderProjectMemoryPromptBlock(project, { writable: true }), undefined);
  renameSync(join(rootPath, 'PROJECT.md'), join(rootPath, 'other.md'));
  symlinkSync(join(rootPath, 'other.md'), join(rootPath, 'PROJECT.md'));
  await assert.rejects(invoke('cat PROJECT.md && ' + read), { code: 'SENSITIVE_PATH_BLOCKED' });
});
test('directory-only tool output excludes bodies, excluded topics and protected directories', (t) => {
  const { project, dir } = fixture(t);
  writeFileSync(join(dir, 'topic.md'), 'Hidden');
  writeFileSync(join(dir, 'MEMORY.md'), 'Index');
  const result = readScopedProjectMemory(project, { listOnly: true }, false, ['.tidehand/memory/topic.md']);
  assert.deepEqual(
    result.files?.map((f) => f.fileName),
    ['MEMORY.md'],
  );
  assert.equal(result.content, undefined);
  assert.throws(
    () => readScopedProjectMemory(project, { fileName: 'topic.md' }, false, ['.tidehand/memory/topic.md']),
    { code: 'FILE_NOT_FOUND' },
  );
  assert.throws(() => readScopedProjectMemory(project, { listOnly: true }, false, ['.tidehand/memory']), {
    code: 'TOOL_NOT_AVAILABLE',
  });
});
test('background, non-trusted and shared contexts never get automatic shell conversion', async (t) => {
  const { invoke, execution, store, session } = fixture(t);
  const request = execution.run.request;
  Object.assign(request, { origin: { source: 'remote', principalId: 'member' } });
  await assert.rejects(invoke(read), /approval requested/);
  Object.assign(request, { origin: { source: 'local', principalId: OWNER_PRINCIPAL_ID } });
  Object.assign(request, { trigger: 'schedule' });
  await assert.rejects(invoke(read), /approval requested/);
  Object.assign(request, { trigger: 'bot_message', origin: { ...request.origin, ephemeralSubagent: true } });
  await assert.rejects(invoke(read), /approval requested/);
  Object.assign(request, { origin: { source: 'local', principalId: OWNER_PRINCIPAL_ID } });
  const bot = store.get(STORE_TABLES.bots, session.botId)!;
  for (const permissionPolicy of ['ask', 'workspace_auto']) {
    store.put(STORE_TABLES.bots, { ...bot, permissionPolicy });
    await assert.rejects(invoke(read), /approval requested/);
  }
});

test('tightening the permission policy while awaiting preflight prevents the read', async (t) => {
  const { invoke, store, session } = fixture(t);
  await assert.rejects(
    invoke(read, {}, async () => {
      const bot = store.get(STORE_TABLES.bots, session.botId)!;
      store.put(STORE_TABLES.bots, { ...bot, permissionPolicy: 'ask' });
    }),
    { code: 'RESOURCE_OUT_OF_SCOPE' },
  );
});

test('direct metadata request honors binding changes and does not expose memory bodies', (t) => {
  const { execution, store, dir, session } = fixture(t);
  writeFileSync(join(dir, 'MEMORY.md'), 'project content');
  const call = () =>
    executeProjectMemoryTool({
      execution,
      store,
      name: 'project_memory_read',
      ctx: { principalPolicy: createRemoteAclStore(store).resolvePolicy(OWNER_PRINCIPAL_ID) } as Parameters<
        typeof executeProjectMemoryTool
      >[0]['ctx'],
      intent: () => {},
      input: { listOnly: true },
    });
  assert.match(JSON.stringify(call()), /MEMORY.md/);
  assert.doesNotMatch(JSON.stringify(call()), /project content/);
  store.put(STORE_TABLES.bot_sessions, { ...session, projectId: 'another-project' });
  assert.throws(call, { code: 'TOOL_NOT_AVAILABLE' });
});

test('shared chats, non-owner sessions and delegation wakeups keep the approval gate', async (t) => {
  const { invoke, execution, store, session } = fixture(t);
  for (const patch of [{ visibility: 'shared' }, { ownerPrincipalId: 'guest' }, { purpose: 'schedule' }]) {
    store.put(STORE_TABLES.bot_sessions, { ...session, ...patch });
    await assert.rejects(invoke(read), /approval requested/);
  }
  store.put(STORE_TABLES.bot_sessions, session);
  Object.assign(execution.run.request.origin!, { delegationWakeup: true });
  await assert.rejects(invoke(read), /approval requested/);
});

test('plan mode or sharing enabled during preflight stops the read', async (t) => {
  const { invoke, store, session } = fixture(t);
  await assert.rejects(
    invoke(read, {}, async () => {
      store.put(STORE_TABLES.bot_sessions, { ...session, planMode: true });
    }),
    { code: 'PLAN_MODE_READ_ONLY' },
  );
  store.put(STORE_TABLES.bot_sessions, session);
  await assert.rejects(
    invoke(read, {}, async () => {
      store.put(STORE_TABLES.bot_sessions, { ...session, visibility: 'shared' });
    }),
    { code: 'RESOURCE_OUT_OF_SCOPE' },
  );
});

test('a lost binding cannot attach a different project or use its memory or search', async (t) => {
  const { invoke, store, session, execution, project, rootPath } = fixture(t);
  const other = join(rootPath, '..', 'second');
  mkdirSync(other);
  const next = createProjectsDomain(store).createProject({ name: 'Second', rootPath: other, leadBotId: session.botId });
  store.put(STORE_TABLES.bot_sessions, { ...session, projectId: next.id });
  await assert.rejects(invoke(read), { code: 'RESOURCE_OUT_OF_SCOPE' });
  store.put(STORE_TABLES.bot_sessions, session);
  store.put(STORE_TABLES.projects, { ...project, archived: true });
  assert.equal(resolveProjectMemoryRunPrivilege(store, execution.run, undefined), undefined);
  assert.equal(resolveProjectSearchRunAccess(store, execution.run, undefined), undefined);
  assert.equal(resolveExecutorWorkspace(store, execution.run).workspacePath, undefined);
});

test('project instructions and index reject replaced ancestors and hard links', (t) => {
  const { project, rootPath, dir } = fixture(t);
  renameSync(join(rootPath, 'PROJECT.md'), join(rootPath, 'old.md'));
  writeFileSync(join(dir, 'topic.md'), 'private');
  linkSync(join(dir, 'topic.md'), join(rootPath, 'PROJECT.md'));
  assert.equal(readWorkspaceInstructions(project.rootPath, 'PROJECT.md', { requireCanonicalPath: true }), undefined);
  const parent = join(rootPath, 'nested');
  mkdirSync(parent);
  symlinkSync(rootPath, join(parent, 'alias'), 'dir');
  assert.throws(() => readProjectMemoryFile(join(parent, 'alias', '.tidehand')), { code: 'SENSITIVE_PATH_BLOCKED' });
});

test('UTF-8 BOM index bytes and optimistic save use the same file representation', (t) => {
  const { dir, project } = fixture(t);
  writeFileSync(join(dir, 'MEMORY.md'), '\uFEFFhello');
  const file = readProjectMemoryFile(project.rootPath);
  assert.equal(file.bytes, 8);
  assert.equal(file.content, '\uFEFFhello');
  writeProjectMemoryFile(project, { content: 'saved', auth: { isOwnerUiEdit: true }, expectedSha256: file.sha256 });
  assert.equal(readProjectMemoryFile(project.rootPath).content, 'saved');
});

test('project instruction refresh rejects hard links for full and sliced reads', async (t) => {
  const { rootPath, dir, store, execution } = fixture(t);
  const request = (path: string, extra = {}) => executeReadFile(store, execution, [], { path, ...extra });
  assert.equal((await request('PROJECT.md')).text, 'Test rules');
  const rule = join(rootPath, 'PROJECT.md');
  renameSync(rule, rule + '.old');
  writeFileSync(join(dir, 'linked.md'), 'Hidden');
  linkSync(join(dir, 'linked.md'), rule);
  await assert.rejects(request('PROJECT.md'), { code: 'SENSITIVE_PATH_BLOCKED' });
  await assert.rejects(request(rule, { startLine: 1 }), { code: 'SENSITIVE_PATH_BLOCKED' });
});

test('an unscoped turn cannot inherit a new project and an active read cannot change folders', async (t) => {
  const { project, store, execution, session } = fixture(t);
  Object.assign(execution.prepared.metadata!, { sessionId: session.id, sessionProjectId: null });
  await assert.rejects(executeReadFile(store, execution, [], { path: 'PROJECT.md' }), {
    code: 'RESOURCE_OUT_OF_SCOPE',
  });
  Object.assign(execution.prepared.metadata!, { sessionProjectId: project.id });
  assert.equal((await executeReadFile(store, execution, [], { path: 'PROJECT.md' })).text, 'Test rules');
  store.put(STORE_TABLES.bot_sessions, { ...session, projectId: 'different' });
  await assert.rejects(executeReadFile(store, execution, [], { path: 'PROJECT.md' }), {
    code: 'RESOURCE_OUT_OF_SCOPE',
  });
});

test('approval cannot authorize a replacement directory at the same path', async (t) => {
  const { rootPath, store, execution } = fixture(t);
  let asked = false;
  await assert.rejects(
    executeRunShell(
      store,
      execution,
      { command: "echo '{}' > .tidehand/project.json", requireShell: true },
      () => {},
      async () => {
        asked = true;
        renameSync(rootPath, rootPath + '-old');
        mkdirSync(rootPath);
      },
    ),
    { code: 'SENSITIVE_PATH_BLOCKED' },
  );
  assert.equal(asked, true);
});
