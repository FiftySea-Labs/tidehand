import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data } from '../../../shared/host';
import { createRemoteAclEnforcer, createRemoteAclStore } from '../../remote/acl';
import { projectRemoteResult } from '../../remote/projector';
import { createRuntime } from '../../runtime/runs';
import { openWorkspace } from '../../storage/sqlite';
import { createDomains } from '../index';

test('large project context stays structured and cannot be paged or replayed after archival', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'project-memory-runtime-'));
  const dataRoot = join(dir, 'data');
  const rootPath = join(dir, 'notes');
  mkdirSync(rootPath);
  mkdirSync(dataRoot);
  const store = openWorkspace(dataRoot);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, dataRoot);
  t.after(async () => {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const bot = domains.handlers['bots.save']({
    name: 'Reader',
    role: 'Read notes',
    permissionPolicy: 'trusted',
    allowShell: true,
  }) as { id: string };
  const { project } = domains.handlers['projects.create']({ name: 'Notes', rootPath, leadBotId: bot.id }) as {
    project: { id: string };
  };
  const path = join(rootPath, '.tidehand/memory');
  mkdirSync(path, { recursive: true });
  const body = 'a'.repeat(25000) + 'memory-tail';
  writeFileSync(join(path, 'topic.md'), body);
  writeFileSync(join(rootPath, 'PROJECT.md'), 'Project notes');
  const input = { command: 'cat PROJECT.md && cat .tidehand/memory/topic.md && ls .tidehand/memory/' };
  let result: Data | undefined;
  const wrapped: Data[] = [];
  let replayError: string | undefined;
  runtime.configure(domains, {
    handlers: {},
    async execute(execution) {
      const attempt = execution.attempt({ modelId: 'offline' });
      execution.phase(attempt, 'send_intent', {});
      execution.phase(attempt, 'accepted', {});
      result = (await execution.callTool(attempt, 'read', 'run_shell', input)) as Data;
      for (const alias of [{ arguments: input }, { input }, { arguments: JSON.stringify(input) }, input]) {
        wrapped.push(
          (await execution.callTool(attempt, 'wrapped-' + wrapped.length, 'tool_call', {
            name: 'run_shell',
            ...alias,
          })) as Data,
        );
      }
      await domains.handlers['projects.archive']({ projectId: project.id });
      try {
        await execution.callTool(attempt, 'read', 'run_shell', input);
      } catch (error) {
        replayError = (error as { code: string }).code;
      }
      execution.phase(attempt, 'terminal');
      return { text: 'Done' };
    },
  });
  runtime.onAttention({
    onCreated: (record) =>
      queueMicrotask(() =>
        runtime.handlers['attention.respond']({
          attentionId: record.id,
          expectedVersion: record.version,
          requestId: 'deny',
          decision: 'deny',
        }),
      ),
  });
  runtime.resume();
  const { runId } = domains.handlers['conversations.send']({
    botId: bot.id,
    text: 'Read notes',
    projectId: project.id,
    requestId: 'read-notes',
  }) as { runId: string };
  const done = await runtime.runs.wait(runId);
  assert.equal(done.status, 'succeeded');
  assert.equal(result?.shellExecuted, false);
  assert.equal(result?.source, 'project_memory_read');
  assert.equal(result?.instructions, 'Project notes');
  assert.equal(result?.content, body);
  assert.ok(Array.isArray(result?.files));
  assert.equal(result?.resultId, undefined);
  assert.equal(wrapped.length, 4);
  for (const value of wrapped) assert.deepEqual(value, result);
  assert.ok(replayError === 'TOOL_RESULT_UNAVAILABLE' || replayError === 'RESOURCE_OUT_OF_SCOPE');
  for (const name of ['runs.get', 'runs.listAllSteps', 'runs.events']) {
    const snapshot = JSON.stringify(await runtime.handlers[name]({ runId }));
    assert.match(snapshot, /project_memory_read/);
    assert.doesNotMatch(snapshot, /memory-tail|topic\.md|\.tidehand\/memory|cat PROJECT/);
  }
});

test('shared run projections hide equivalent memory paths and reject symbolic links', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'project-memory-path-'));
  const rootPath = join(dir, 'project');
  const dataRoot = join(dir, 'data');
  mkdirSync(rootPath);
  mkdirSync(dataRoot);
  const store = openWorkspace(dataRoot);
  const aclStore = createRemoteAclStore(store);
  const enforcer = createRemoteAclEnforcer({ store, aclStore });
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dataRoot, aclStore });
  t.after(async () => {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const bot = domains.handlers['bots.save']({ name: 'Reader', role: 'Read notes', permissionPolicy: 'trusted' }) as {
    id: string;
  };
  const { project } = domains.handlers['projects.create']({ name: 'Notes', rootPath, leadBotId: bot.id }) as {
    project: { id: string };
  };
  const guest = aclStore.savePrincipal({
    displayName: 'Guest',
    preset: 'custom',
    bots: { grants: { [bot.id]: 'chat_shared' } },
    projects: { grants: { [project.id]: 'collaborate' }, scopes: { [project.id]: { conversationMode: 'shared' } } },
    capabilities: { memoryAccess: 'none' },
  });
  const folder = join(rootPath, '.tidehand', 'memory');
  mkdirSync(folder, { recursive: true });
  const topic = join(folder, 'personal.md');
  const marker = 'MEMORY_PRIVATE_BODY';
  writeFileSync(topic, marker);
  symlinkSync(topic, join(rootPath, 'alias.md'));
  const results: Data[] = [];
  let denied: string | undefined;
  runtime.configure(domains, {
    handlers: {},
    async execute(execution) {
      const attempt = execution.attempt({ modelId: 'offline' });
      execution.phase(attempt, 'send_intent', {});
      execution.phase(attempt, 'accepted', {});
      for (const prefix of [
        '.tidehand/memory/',
        '.tidehand/./memory/',
        '.tidehand//memory/',
        '.tidehand/sub/../memory/',
      ]) {
        for (const size of [0, 26000]) {
          writeFileSync(topic, marker + 'a'.repeat(size));
          const input = { path: prefix + 'personal.md', ...(size ? { startLine: 1 } : {}) };
          results.push((await execution.callTool(attempt, 'file-' + results.length, 'read_file', input)) as Data);
        }
      }
      try {
        await execution.callTool(attempt, 'link', 'read_file', { path: 'alias.md' });
      } catch (error) {
        denied = (error as { code: string }).code;
      }
      execution.phase(attempt, 'terminal');
      return { text: 'Done' };
    },
  });
  runtime.resume();
  const { runId } = domains.handlers['conversations.send']({
    botId: bot.id,
    projectId: project.id,
    visibility: 'shared',
    text: 'Read',
    requestId: 'req',
  }) as { runId: string };
  const settled = await runtime.runs.wait(runId);
  assert.equal(settled.status, 'succeeded');
  assert.equal(denied, 'SENSITIVE_PATH_BLOCKED');
  assert.equal(results.length, 8);
  for (const result of results) {
    assert.equal(result.source, 'project_memory_read');
    assert.ok(String(result.text).startsWith(marker));
    assert.equal(result.resultId, undefined);
  }
  for (const name of ['runs.get', 'runs.listAllSteps', 'runs.events']) {
    const args = { runId };
    const raw = await runtime.handlers[name](args);
    assert.equal(enforcer.authorizeRpc(guest, name, args).allowed, true);
    const view = projectRemoteResult(name, enforcer.filterRpcResult(guest, name, args, raw));
    assert.doesNotMatch(JSON.stringify(view), /MEMORY_PRIVATE_BODY|personal\.md|\.tidehand/);
  }
});
