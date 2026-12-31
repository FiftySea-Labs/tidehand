import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data } from '../../../shared/host';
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
