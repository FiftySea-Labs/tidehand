import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data, Execution, Models, PreparedRun, Run } from '../../shared/host';
import { createRuntime } from '../runtime/runs';
import { projectRemoteResult } from '../remote/projector';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';

function setupOptOutHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-optout-caps-'));
  const store = openWorkspace(dir);
  let lastPrepared: PreparedRun | undefined;
  let onExecute: ((execution: Execution, attemptId: string) => Promise<void>) | undefined;

  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });
  const models: Models = {
    handlers: {},
    execute: async (execution) => {
      lastPrepared = execution.prepared;
      const attemptId = execution.attempt({ model: 'stub' });
      if (onExecute) {
        await onExecute(execution, attemptId);
      }
      return { text: 'done' };
    },
  };
  runtime.configure(domains, models);
  runtime.resume();

  return {
    dir,
    store,
    runtime,
    domains,
    getLastPrepared: () => lastPrepared,
    setOnExecute: (fn: ((execution: Execution, attemptId: string) => Promise<void>) | undefined) => {
      onExecute = fn;
    },
    cleanup: async () => {
      await runtime.shutdown();
      await domains.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('Skills default to active (opt-out) with progressive catalog index and on-demand read_skill', async () => {
  const h = setupOptOutHarness();
  try {
    const skillDir = join(h.dir, 'my-skill');
    mkdirSync(skillDir, { recursive: true });
    const skillPath = join(skillDir, 'SKILL.md');
    writeFileSync(
      skillPath,
      [
        '---',
        'name: Notion Clipper',
        'description: Archive web pages cleanly into Notion.',
        '---',
        '# Notion Clipper',
        'Full detailed instruction body that should load on demand.',
      ].join('\n'),
      'utf8',
    );

    const added = h.domains.handlers['skills.add']({ path: skillPath }) as {
      id: string;
      name: string;
      description?: string;
    };
    assert.equal(added.name, 'Notion Clipper');
    assert.equal(added.description, 'Archive web pages cleanly into Notion.');

    const botA = h.domains.handlers['bots.save']({ name: 'Bot A', role: 'Helper A' }) as { id: string };
    const botB = h.domains.handlers['bots.save']({ name: 'Bot B', role: 'Helper B' }) as { id: string };

    // 1. Without calling skills.bind, Bot A sees the compact catalog index and direct read_skill tool.
    let readResult: Data | undefined;
    h.setOnExecute(async (execution, attemptId) => {
      readResult = (await execution.callTool(attemptId, 'tc-read', 'read_skill', { skillId: added.id })) as Data;
    });
    const sendA = h.domains.handlers['conversations.send']({
      botId: botA.id,
      requestId: 'req-a1',
      text: 'Clip this article',
    }) as { runId: string };
    const runA = await h.runtime.runs.wait(sendA.runId);
    assert.equal(runA.status, 'succeeded');

    const preparedA = h.getLastPrepared()!;
    const systemBlobA = preparedA.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n');
    assert.ok(systemBlobA.includes('Available local Skills'));
    assert.ok(systemBlobA.includes(added.id));
    assert.ok(systemBlobA.includes('Archive web pages cleanly into Notion.'));
    // Full body must NOT be eagerly injected in catalog mode.
    assert.equal(systemBlobA.includes('Full detailed instruction body'), false);
    assert.ok(preparedA.tools?.some((t) => t.name === 'read_skill'));
    assert.ok(
      String((readResult?.skill as Data | undefined)?.content ?? '').includes('Full detailed instruction body'),
    );

    // 2. Opt out the skill on Bot A via skills.unbind -> Bot A no longer receives it, while Bot B still does.
    h.domains.handlers['skills.unbind']({ skillId: added.id, executor: { kind: 'bot', id: botA.id } });
    const optOuts = h.domains.handlers['skills.listOptOuts']({
      executor: { kind: 'bot', id: botA.id },
    }) as Array<{ skillId: string }>;
    assert.equal(optOuts.length, 1);
    assert.equal(optOuts[0]?.skillId, added.id);

    // Remote projection preserves description & optOuts while stripping local host path.
    const listed = h.domains.handlers['skills.list']({}) as Array<Record<string, unknown>>;
    const projected = projectRemoteResult('skills.list', listed) as Array<Record<string, unknown>>;
    assert.equal(projected[0]?.path, undefined);
    assert.equal(projected[0]?.description, 'Archive web pages cleanly into Notion.');
    assert.equal((projected[0]?.optOuts as unknown[])?.length, 1);

    h.setOnExecute(undefined);
    const sendA2 = h.domains.handlers['conversations.send']({
      botId: botA.id,
      requestId: 'req-a2',
      text: 'Second turn after opt-out',
    }) as { runId: string };
    await h.runtime.runs.wait(sendA2.runId);
    const systemBlobA2 = h
      .getLastPrepared()!
      .messages.filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n');
    assert.equal(systemBlobA2.includes(added.id), false);

    const sendB = h.domains.handlers['conversations.send']({
      botId: botB.id,
      requestId: 'req-b1',
      text: 'Bot B still gets skill by default',
    }) as { runId: string };
    await h.runtime.runs.wait(sendB.runId);
    const systemBlobB = h
      .getLastPrepared()!
      .messages.filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n');
    assert.ok(systemBlobB.includes(added.id));

    // 3. Clearing opt-outs restores default active behavior on Bot A.
    const cleared = h.domains.handlers['skills.clearOptOuts']({
      executor: { kind: 'bot', id: botA.id },
    }) as { cleared: number };
    assert.equal(cleared.cleared, 1);
  } finally {
    await h.cleanup();
  }
});

test('Controlled Shell defaults ON (opt-out) for BOTs with workspace and defaults OFF (opt-in) for Flows', async () => {
  const h = setupOptOutHarness();
  try {
    const wsDir = join(h.dir, 'ws');
    mkdirSync(wsDir, { recursive: true });

    // BOT defaults to allowShell: true when workspace is bound.
    const bot = h.domains.handlers['bots.save']({
      name: 'Shell Bot',
      role: 'Engineer',
      workspacePath: wsDir,
    }) as { id: string; version: number; allowShell?: boolean };
    assert.equal(bot.allowShell, true);

    const send1 = h.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-sh-1',
      text: 'Check tools',
    }) as { runId: string };
    await h.runtime.runs.wait(send1.runId);
    assert.ok(h.getLastPrepared()?.tools?.some((t) => t.name === 'run_shell'));

    // Explicitly opting out persists allowShell: false and hides run_shell.
    const optedOut = h.domains.handlers['bots.save']({
      id: bot.id,
      expectedVersion: bot.version,
      name: 'Shell Bot',
      role: 'Engineer',
      allowShell: false,
    }) as { allowShell?: boolean };
    assert.equal(optedOut.allowShell, false);

    const send2 = h.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-sh-2',
      text: 'Check tools after opt-out',
    }) as { runId: string };
    await h.runtime.runs.wait(send2.runId);
    assert.equal(
      h.getLastPrepared()?.tools?.some((t) => t.name === 'run_shell'),
      false,
    );

    // Flow defaults to allowShell: false (opt-in) even when workspacePath is set.
    const flow = h.domains.handlers['flows.save']({
      definition: {
        name: 'Safe Flow',
        goal: 'Inspect files',
        steps: ['Summarize workspace'],
        output: 'Markdown',
        workspacePath: wsDir,
      },
    }) as { id: string; allowShell?: boolean };
    assert.notEqual(flow.allowShell, true);

    const started = h.domains.handlers['flows.start']({
      flowId: flow.id,
      requestId: 'req-flow-sh-1',
      input: {},
    }) as { runId: string };
    const flowRun = (await h.runtime.runs.wait(started.runId)) as Run;
    assert.equal(flowRun.status, 'succeeded');
    assert.equal(
      h.getLastPrepared()?.tools?.some((t) => t.name === 'run_shell'),
      false,
    );
  } finally {
    await h.cleanup();
  }
});
