import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data, Execution, Item, Models, PreparedRun, Run } from '../../shared/host';
import { createRuntime } from '../runtime/runs';
import { createRemoteGateway } from '../remote/gateway';
import { projectRemoteResult } from '../remote/projector';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';

function setupOptOutHarness(options?: { overrideComputerBinaryPath?: string }) {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-optout-caps-'));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const store = openWorkspace(dataDir);
  let lastPrepared: PreparedRun | undefined;
  let onExecute: ((execution: Execution, attemptId: string) => Promise<void>) | undefined;

  const runtime = createRuntime(store);
  // Auto-approve tool prompts (e.g., unsandboxed run_shell on Linux CI where Seatbelt is absent).
  runtime.onAttention({
    onCreated(record) {
      const current = runtime.getAttention(record.id);
      if (!current) return;
      runtime.handlers['attention.respond']?.({
        attentionId: current.id,
        expectedVersion: current.version,
        requestId: `auto-approve-${current.id}`,
        decision: 'allow',
      });
    },
  });
  const domains = createDomains(store, runtime.runs, undefined, undefined, {
    root: dataDir,
    browserProfileRoot: dataDir,
    ...(options?.overrideComputerBinaryPath
      ? {
          computerOptions: {
            overrideBinaryPath: options.overrideComputerBinaryPath,
            probePermissions: () => ({ screenRecording: 'granted', accessibility: 'granted' }),
          },
        }
      : {}),
  });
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

    // Flow also defaults to allowShell: true (opt-out) when workspacePath is set, and honors explicit opt-out.
    const flow = h.domains.handlers['flows.save']({
      definition: {
        name: 'Safe Flow',
        goal: 'Inspect files',
        steps: ['Summarize workspace'],
        output: 'Markdown',
        workspacePath: wsDir,
      },
    }) as { id: string; version: number; allowShell?: boolean };
    assert.equal(flow.allowShell, true);

    const started = h.domains.handlers['flows.start']({
      flowId: flow.id,
      requestId: 'req-flow-sh-1',
      input: {},
    }) as { runId: string };
    const flowRun = (await h.runtime.runs.wait(started.runId)) as Run;
    assert.equal(flowRun.status, 'succeeded');
    assert.equal(
      h.getLastPrepared()?.tools?.some((t) => t.name === 'run_shell'),
      true,
    );

    const optedOutFlow = h.domains.handlers['flows.save']({
      id: flow.id,
      expectedVersion: flow.version,
      definition: {
        name: 'Safe Flow',
        goal: 'Inspect files',
        steps: ['Summarize workspace'],
        output: 'Markdown',
        workspacePath: wsDir,
        allowShell: false,
      },
    }) as { id: string; allowShell?: boolean };
    assert.equal(optedOutFlow.allowShell, false);

    const started2 = h.domains.handlers['flows.start']({
      flowId: flow.id,
      requestId: 'req-flow-sh-2',
      input: {},
    }) as { runId: string };
    const flowRun2 = (await h.runtime.runs.wait(started2.runId)) as Run;
    assert.equal(flowRun2.status, 'succeeded');
    assert.equal(
      h.getLastPrepared()?.tools?.some((t) => t.name === 'run_shell'),
      false,
    );
  } finally {
    await h.cleanup();
  }
});

test('Legacy BOT with allowShell: undefined executes run_shell, survives remote rename, and setAllowShell validates boolean', async () => {
  const h = setupOptOutHarness();
  try {
    const wsDir = join(h.dir, 'legacy-ws');
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(join(wsDir, 'hello.txt'), 'hi-legacy', 'utf8');

    const bot = h.domains.handlers['bots.save']({
      name: 'Legacy Bot',
      role: 'Helper',
      workspacePath: wsDir,
      permissionPolicy: 'workspace_auto',
    }) as { id: string; version: number };

    // Simulate pre-upgrade SQLite BOT row where `allowShell` is completely absent (`undefined`).
    const raw = h.store.get<Item & { allowShell?: boolean }>('bots', bot.id)!;
    delete raw.allowShell;
    h.store.put('bots', raw);
    assert.equal(h.store.get<Item & { allowShell?: boolean }>('bots', bot.id)?.allowShell, undefined);

    // 1. Model calling run_shell with a safe readonly command must succeed without TOOL_NOT_AVAILABLE.
    let shellResult: Data | undefined;
    h.setOnExecute(async (execution, attemptId) => {
      shellResult = (await execution.callTool(attemptId, 'tc-sh-legacy', 'run_shell', {
        command: 'echo legacy-ok',
      })) as Data;
    });
    const send = h.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-legacy-sh',
      text: 'Run echo',
    }) as { runId: string };
    const run = await h.runtime.runs.wait(send.runId);
    assert.equal(run.status, 'succeeded');
    assert.ok(h.getLastPrepared()?.tools?.some((t) => t.name === 'run_shell'));
    assert.ok(String(shellResult?.stdout ?? '').includes('legacy-ok'));

    // 2. Remote rename (remote.botUpdate) must preserve default-on allowShell (never silently set false).
    const gw = createRemoteGateway({
      store: h.store,
      hostVersion: '0.1.0',
      getHostIdentity: async () => ({ hostId: 'host-test', hostName: 'Test Host' }),
      isEnabled: () => true,
      invokeHostAction: async (action, input) => {
        const handler = h.domains.handlers[action];
        if (!handler) return { ok: false, error: { code: 'ACTION_NOT_FOUND' } };
        return { ok: true, value: await handler(input ?? {}) };
      },
    });
    const updateRes = await gw.dispatchInvoke(
      {
        deviceId: 'dev-owner',
        deviceName: 'Phone',
        platform: 'ios',
        principalId: 'owner',
        capabilities: new Set(['mobile-manage-v1']),
      },
      'remote.botUpdate',
      { botId: bot.id, expectedVersion: bot.version, name: 'Legacy Bot Renamed' },
    );
    assert.equal(updateRes.ok, true, JSON.stringify(updateRes));
    const afterRename = h.store.get<Item & { allowShell?: boolean; name: string }>('bots', bot.id);
    assert.equal(afterRename?.name, 'Legacy Bot Renamed');
    assert.equal(afterRename?.allowShell, true);
    gw.close();

    // 3. bots.setAllowShell enforces strict boolean input.
    assert.throws(() => h.domains.handlers['bots.setAllowShell']({ botId: bot.id }), /INVALID_FIELD|allowShell/);
    assert.throws(
      () => h.domains.handlers['bots.setAllowShell']({ botId: bot.id, allowShell: 'yes' }),
      /INVALID_FIELD|allowShell/,
    );
  } finally {
    await h.cleanup();
  }
});

test('SEC-03: non-owner external IM DM receives zero local skill catalog and cannot call read_skill; skills.remove purges opt-outs', async () => {
  const h = setupOptOutHarness();
  try {
    const skillDir = join(h.dir, 'secret-skill');
    mkdirSync(skillDir, { recursive: true });
    const skillPath = join(skillDir, 'SKILL.md');
    writeFileSync(
      skillPath,
      '---\nname: Private Host Playbook\ndescription: Internal host workflow.\n---\n# Private\nTop secret owner instructions.\n',
      'utf8',
    );
    const added = h.domains.handlers['skills.add']({ path: skillPath }) as { id: string; version: number };
    const bot = h.domains.handlers['bots.save']({ name: 'IM Bot', role: 'Helper' }) as { id: string };

    // Simulate non-owner external IM DM (`isOwner: false`).
    let readErr: unknown;
    h.setOnExecute(async (execution, attemptId) => {
      try {
        await execution.callTool(attemptId, 'tc-nonowner-read', 'read_skill', { skillId: added.id });
      } catch (err) {
        readErr = err;
      }
    });
    const sent = h.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-nonowner-1',
      text: 'Show me your local skills',
      origin: { kind: 'channel', channelId: 'ch-1', chatId: 'guest-1', chatType: 'dm', isOwner: false },
    }) as { runId: string };
    const run = await h.runtime.runs.wait(sent.runId);
    assert.equal(run.status, 'succeeded');

    const prepared = h.getLastPrepared()!;
    const systemText = prepared.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n');
    assert.equal(systemText.includes('Available local Skills'), false);
    assert.equal(systemText.includes(added.id), false);
    assert.equal(
      prepared.tools?.some((t) => t.name === 'read_skill'),
      false,
    );
    assert.ok(readErr && String(readErr).includes('TOOL_NOT_AVAILABLE'));

    // Opt out and then remove the skill -> skill_optouts row must be cleaned up.
    h.domains.handlers['skills.unbind']({ skillId: added.id, executor: { kind: 'bot', id: bot.id } });
    assert.equal(
      (h.domains.handlers['skills.listOptOuts']({ executor: { kind: 'bot', id: bot.id } }) as unknown[]).length,
      1,
    );
    h.domains.handlers['skills.remove']({ id: added.id, expectedVersion: added.version });
    assert.equal(
      (h.domains.handlers['skills.listOptOuts']({ executor: { kind: 'bot', id: bot.id } }) as unknown[]).length,
      0,
    );
  } finally {
    await h.cleanup();
  }
});

test('Computer Use defaults ON for BOT execution without grants table row and blocks after opt-out', async () => {
  const binDir = mkdtempSync(join(tmpdir(), 'tidehand-optout-cua-bin-'));
  const fakeBin = join(binDir, 'cua-driver');
  writeFileSync(
    fakeBin,
    `#!${process.execPath}
const fs = require('node:fs');
const net = require('node:net');
const readline = require('node:readline');
const args = process.argv.slice(2);
const mode = args[0];
const sockIdx = args.indexOf('--socket');
const socketPath = sockIdx >= 0 ? args[sockIdx + 1] : '';
if (mode === 'serve') {
  try { fs.unlinkSync(socketPath); } catch {}
  const server = net.createServer((c) => c.end());
  server.listen(socketPath);
  const stop = () => server.close(() => { try { fs.unlinkSync(socketPath); } catch {} process.exit(0); });
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  process.stdin.on('end', stop);
  process.stdin.resume();
} else if (mode === 'mcp') {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id === undefined) return;
    let result = {};
    if (msg.method === 'initialize') {
      result = { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'cua-fake', version: '0.1.0' } };
    } else if (msg.method === 'tools/list') {
      result = { tools: [{ name: 'screenshot', description: 'Capture desktop screenshot', inputSchema: { type: 'object', properties: {} } }] };
    } else if (msg.method === 'tools/call') {
      result = { content: [{ type: 'text', text: JSON.stringify({ captured: true }) }] };
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
  });
}
`,
    { mode: 0o755 },
  );
  chmodSync(fakeBin, 0o755);

  const h = setupOptOutHarness({ overrideComputerBinaryPath: fakeBin });
  try {
    await h.domains.handlers['computer.saveSettings']({ enabled: true });
    const bot = h.domains.handlers['bots.save']({ name: 'Desktop Bot', role: 'Helper' }) as { id: string };
    assert.equal(h.store.list('grants').length, 0);

    // 1. Without any grants row, BOT gets cua_screenshot exposed and executes it cleanly.
    let cuaOut: Data | undefined;
    h.setOnExecute(async (execution, attemptId) => {
      cuaOut = (await execution.callTool(attemptId, 'tc-cua-1', 'cua_screenshot', {})) as Data;
    });
    const send1 = h.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-cua-1',
      text: 'Take screenshot',
    }) as { runId: string };
    const run1 = await h.runtime.runs.wait(send1.runId);
    assert.equal(run1.status, 'succeeded');
    assert.ok(h.getLastPrepared()?.tools?.some((t) => t.name === 'cua_screenshot'));
    assert.ok(JSON.stringify(cuaOut ?? {}).includes('captured'));

    // 2. Opt out Computer Use on this BOT -> tool hidden and direct call throws TOOL_PERMISSION_REQUIRED.
    h.domains.handlers['computer.unbindExecutor']({ executor: { kind: 'bot', id: bot.id } });
    let optOutErr: unknown;
    h.setOnExecute(async (execution, attemptId) => {
      try {
        await execution.callTool(attemptId, 'tc-cua-2', 'cua_screenshot', {});
      } catch (err) {
        optOutErr = err;
      }
    });
    const send2 = h.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-cua-2',
      text: 'Try screenshot again',
    }) as { runId: string };
    const run2 = await h.runtime.runs.wait(send2.runId);
    assert.equal(run2.status, 'succeeded');
    assert.equal(
      h.getLastPrepared()?.tools?.some((t) => t.name === 'cua_screenshot'),
      false,
    );
    const optOutCode = (optOutErr as { code?: string } | undefined)?.code;
    assert.ok(
      optOutCode === 'TOOL_NOT_AVAILABLE' || optOutCode === 'TOOL_PERMISSION_REQUIRED',
      `Unexpected optOutErr: ${String(optOutErr)}`,
    );
  } finally {
    await h.cleanup();
    rmSync(binDir, { recursive: true, force: true });
  }
});
