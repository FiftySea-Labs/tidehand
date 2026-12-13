import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Data, Item, ModelSelection } from '../../shared/host';
import { createModels } from '../models';
import { createClaude } from '../models/claude';
import { ChildProcesses } from '../models/process';
import { TABLE } from '../models/routes';
import type { Runtime, RuntimeInput } from '../models/types';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { defaultBotWorkspacePath } from './bot-workspace';
import { createDomains } from './index';

function createHarness(options: { root: string; runtimes?: Partial<Record<'codex' | 'pi', Runtime>> }) {
  const store = openWorkspace(options.root);
  const runtime = createRuntime(store);
  const secrets = new Map<string, string>();
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: options.root });
  const models = createModels(
    store,
    {
      get: async (id) => secrets.get(id),
      set: async (id, value) => {
        secrets.set(id, value);
      },
      remove: async (id) => {
        secrets.delete(id);
      },
    },
    {
      runtimeRoot: join(options.root, 'model-runtimes'),
      runtimes: options.runtimes,
    },
  );
  runtime.configure(domains, models);
  runtime.resume();
  const invoke = async <T = Data>(action: string, input: Data = {}): Promise<T> => {
    const handler = domains.handlers[action] ?? models.handlers[action] ?? runtime.handlers[action];
    if (!handler) throw new Error('Missing handler: ' + action);
    return (await handler(input)) as T;
  };
  const close = async () => {
    await runtime.shutdown();
    await domains.close();
    models.close?.();
    store.close();
  };
  return { store, runtime, domains, models, invoke, close };
}

test('new BOT auto-provisions <dataRoot>/bots/<botId>, preserves custom workspacePath, survives archive, and heals legacy bots', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-default-ws-'));
  const customDir = mkdtempSync(join(tmpdir(), 'tidehand-custom-ws-'));
  const h = createHarness({ root });
  try {
    // 1. Default workspace is automatically created and bound on new BOT creation.
    const autoBot = await h.invoke<{ id: string; version: number; workspacePath?: string }>('bots.save', {
      name: 'AutoBot',
      role: 'Manage files in your workspace.',
    });
    const expectedPath = realpathSync(defaultBotWorkspacePath(root, autoBot.id));
    equal(autoBot.workspacePath, expectedPath);
    ok(existsSync(expectedPath));

    // Write a user file inside the default workspace and verify archive/restore preserves it.
    const noteFile = join(expectedPath, 'keep.md');
    writeFileSync(noteFile, 'important content', 'utf8');
    const archived = await h.invoke<{ version: number; archived: boolean }>('bots.archive', {
      botId: autoBot.id,
      expectedVersion: autoBot.version,
    });
    equal(archived.archived, true);
    ok(existsSync(noteFile));
    equal(readFileSync(noteFile, 'utf8'), 'important content');

    const restored = await h.invoke<{ version: number; archived: boolean }>('bots.restore', {
      botId: autoBot.id,
      expectedVersion: archived.version,
    });
    equal(restored.archived, false);
    ok(existsSync(noteFile));

    // 2. Custom workspacePath specified at creation is preserved and default folder is NOT created.
    const customBot = await h.invoke<{ id: string; workspacePath?: string }>('bots.save', {
      name: 'CustomBot',
      role: 'Work in custom dir.',
      workspacePath: customDir,
    });
    equal(customBot.workspacePath, realpathSync(customDir));
    equal(existsSync(defaultBotWorkspacePath(root, customBot.id)), false);

    // 3. Clearing workspacePath on an existing bot works and does not overwrite selection.
    const selection: ModelSelection = { kind: 'direct', connectionId: 'conn-1', modelId: 'model-1' };
    const withSelection = await h.invoke<{ version: number; selection?: ModelSelection }>('bots.save', {
      id: autoBot.id,
      expectedVersion: restored.version,
      name: 'AutoBot',
      role: 'Manage files in your workspace.',
      selection,
    });
    const cleared = await h.invoke<{ version: number; workspacePath?: string; selection?: ModelSelection }>(
      'bots.save',
      {
        id: autoBot.id,
        expectedVersion: withSelection.version,
        name: 'AutoBot',
        role: 'Manage files in your workspace.',
        workspacePath: '',
      },
    );
    equal(cleared.workspacePath, undefined);
    deepEqual(cleared.selection, selection);

    // 4. Legacy / unbound BOT smoothly provisions default workspace via bots.ensureDefaultWorkspace.
    const ensured = await h.invoke<{ version: number; workspacePath?: string }>('bots.ensureDefaultWorkspace', {
      botId: autoBot.id,
      expectedVersion: cleared.version,
    });
    equal(ensured.workspacePath, expectedPath);
    equal(ensured.version, cleared.version + 1);

    // 5. If the default workspace folder is removed externally, prepare() self-heals it and injects it into system prompt.
    rmSync(expectedPath, { recursive: true, force: true });
    equal(existsSync(expectedPath), false);
    const sent = await h.invoke<{ runId: string }>('conversations.send', {
      botId: autoBot.id,
      requestId: 'heal-1',
      text: 'Hello workspace',
    });
    const prepared = await h.domains.prepare(h.runtime.runs.get(sent.runId)!);
    ok(existsSync(expectedPath));
    match(prepared.messages[0]!.content, new RegExp(expectedPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  } finally {
    await h.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(customDir, { recursive: true, force: true });
  }
});

test('binding workspace and adding read-only authorized folder does not trigger MODEL_NO_ELIGIBLE_CANDIDATE', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-folder-route-'));
  const extraDir = mkdtempSync(join(tmpdir(), 'tidehand-extra-ro-'));
  const captured: RuntimeInput[] = [];
  const h = createHarness({
    root,
    runtimes: {
      pi: {
        tools: true,
        catalog: async () => [{ modelId: 'text-only-1', name: 'Text Only 1' }],
        run: async (input) => {
          if (input.messages[0]?.content === 'Reply with OK.') {
            input.sent();
            input.accepted();
            return { text: 'OK' };
          }
          captured.push(input);
          input.sent();
          input.accepted();
          input.delta('Done');
          return { text: 'Done' };
        },
      },
    },
  });
  try {
    const conn = await h.invoke<{ id: string }>('models.saveConnection', {
      kind: 'pi',
      name: 'API Provider',
      baseUrl: 'http://127.0.0.1:5999/v1',
      apiKey: 'secret-key',
    });
    await h.invoke('models.saveManualModel', { connectionId: conn.id, modelId: 'text-only-1', name: 'Text Only 1' });
    await h.invoke('models.test', { connectionId: conn.id, modelId: 'text-only-1' });
    const selection: ModelSelection = { kind: 'direct', connectionId: conn.id, modelId: 'text-only-1' };

    const bot = await h.invoke<{ id: string; version: number; workspacePath?: string }>('bots.save', {
      name: 'FolderBot',
      role: 'Assistant',
      selection,
      permissionPolicy: 'trusted',
    });
    ok(bot.workspacePath);

    // Add a read-only authorized folder grant (exact repro of clicking "+ 授权目录").
    await h.invoke('grants.save', {
      executor: { kind: 'bot', id: bot.id },
      toolName: 'read_file',
      resourcePath: extraDir,
      access: 'read',
    });

    const sent = await h.invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'msg-after-folder',
      text: 'Summarize my workspace',
    });
    const finished = await h.runtime.runs.wait(sent.runId);
    equal(finished.status, 'succeeded');
    equal(finished.error, undefined);
    equal(finished.text, 'Done');
    equal(captured.length, 1);
  } finally {
    await h.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(extraDir, { recursive: true, force: true });
  }
});

test('Codex dynamicTools bridge executes controlled write_file/edit_file inside default workspace and rejects unknown tools', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-codex-tools-'));
  const exe = join(root, 'codex-stub');
  const rejectedLog = join(root, 'rejected.json');
  await writeFile(
    exe,
    [
      '#!/usr/bin/env node',
      'const fs = require("node:fs");',
      'const rl = require("node:readline").createInterface({input:process.stdin});',
      'const emit = data => process.stdout.write(JSON.stringify(data) + "\\n");',
      'const pending = new Map();',
      'let seq = 100;',
      'const ask = (method, params) => new Promise(resolve => {',
      '  const id = ++seq;',
      '  pending.set(id, resolve);',
      '  emit({ id, method, params });',
      '});',
      'let registeredTools = [];',
      'rl.on("line", async line => {',
      '  const frame = JSON.parse(line);',
      '  if (frame.id && !frame.method && pending.has(frame.id)) {',
      '    const resolve = pending.get(frame.id);',
      '    pending.delete(frame.id);',
      '    resolve(frame.result);',
      '    return;',
      '  }',
      '  const { id, method, params } = frame;',
      '  const ok = result => emit({ id, result });',
      '  if (method === "initialize") return ok({});',
      '  if (method === "account/read") return ok({ account: { type: "chatgpt", email: "user@example.test" } });',
      '  if (method === "model/list") return ok({ data: [{ model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", supportedReasoningEfforts: [] }] });',
      '  if (method === "thread/start") {',
      '    registeredTools = (params.dynamicTools || []).map(t => t.name);',
      '    return ok({ thread: { id: "thread-1", ephemeral: params.ephemeral }, activePermissionProfile: { id: params.permissions } });',
      '  }',
      '  if (method === "turn/start") {',
      '    ok({ turn: { id: "turn-1" } });',
      '    const unauthorized = await ask("item/tool/call", { threadId: "thread-1", turnId: "turn-1", callId: "c-bad", namespace: null, tool: "shell_exec", arguments: {} });',
      '    fs.writeFileSync(' + JSON.stringify(rejectedLog) + ', JSON.stringify({ registeredTools, unauthorized }));',
      '    await ask("item/tool/call", {',
      '      threadId: "thread-1", turnId: "turn-1", callId: "c-write", namespace: null, tool: "write_file",',
      '      arguments: { path: "hello-test.md", content: "Line 1\\nLine 2\\nLine 3\\nLine 4\\nLine 5\\n" },',
      '    });',
      '    await ask("item/tool/call", {',
      '      threadId: "thread-1", turnId: "turn-1", callId: "c-edit", namespace: null, tool: "edit_file",',
      '      arguments: { path: "hello-test.md", oldText: "Line 2", newText: "已更新测试内容" },',
      '    });',
      '    emit({ method: "item/agentMessage/delta", params: { threadId: "thread-1", turnId: "turn-1", delta: "Created and updated hello-test.md" } });',
      '    emit({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } });',
      '  }',
      '});',
    ].join('\n'),
    { mode: 0o700 },
  );

  const h = createHarness({ root });
  try {
    const conn = await h.invoke<{ id: string }>('models.saveConnection', {
      kind: 'codex',
      name: 'OpenAI · Codex',
      executable: exe,
    });
    const models = await h.invoke<Array<{ id: string; tools: boolean }>>('models.refreshCatalog', {
      connectionId: conn.id,
    });
    equal(models[0]?.id, 'gpt-6.2-sol');
    equal(models[0]?.tools, true);

    // Simulate a pre-upgrade stored model record with `tools: false` to verify backward compatibility.
    const storedModel = h.store
      .list<Item & { tools: boolean }>(TABLE.model)
      .find((row) => row.connectionId === conn.id)!;
    h.store.put(TABLE.model, { ...storedModel, tools: false });

    const bot = await h.invoke<{ id: string; workspacePath?: string }>('bots.save', {
      name: '大总管',
      role: 'Workspace assistant',
      permissionPolicy: 'trusted',
      selection: { kind: 'direct', connectionId: conn.id, modelId: 'gpt-6.2-sol' },
    });
    ok(bot.workspacePath);

    const sent = await h.invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'codex-ws-write',
      text: 'Create hello-test.md and update line 2',
      origin: { toolExecutionMode: 'host_controlled_strict' },
    });
    const run = await h.runtime.runs.wait(sent.runId);
    equal(run.status, 'succeeded');
    equal(run.text, 'Created and updated hello-test.md');

    const helloPath = join(bot.workspacePath!, 'hello-test.md');
    ok(existsSync(helloPath));
    equal(readFileSync(helloPath, 'utf8'), 'Line 1\n已更新测试内容\nLine 3\nLine 4\nLine 5\n');

    const probe = JSON.parse(readFileSync(rejectedLog, 'utf8')) as {
      registeredTools: string[];
      unauthorized: { success: boolean; contentItems: Array<{ text: string }> };
    };
    ok(probe.registeredTools.includes('write_file'));
    ok(probe.registeredTools.includes('edit_file'));
    equal(probe.unauthorized.success, false);
    equal(probe.unauthorized.contentItems[0]?.text, 'MODEL_TOOL_DENIED');
  } finally {
    await h.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('MODEL_NO_ELIGIBLE_CANDIDATE preserves structured errorDetail reason on failed Runs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-err-detail-'));
  const h = createHarness({
    root,
    runtimes: {
      pi: {
        tools: true,
        run: async (input) => {
          input.sent();
          input.accepted();
          return { text: 'OK' };
        },
      },
    },
  });
  try {
    const conn = await h.invoke<{ id: string; version: number }>('models.saveConnection', {
      kind: 'pi',
      name: 'Disabled Provider',
      baseUrl: 'http://127.0.0.1:5998/v1',
      apiKey: 'secret-key',
    });
    await h.invoke('models.saveManualModel', { connectionId: conn.id, modelId: 'm-1', name: 'Model 1' });
    await h.invoke('models.test', { connectionId: conn.id, modelId: 'm-1' });
    await h.invoke('models.setEnabled', { connectionId: conn.id, expectedVersion: conn.version, enabled: false });

    const bot = await h.invoke<{ id: string }>('bots.save', {
      name: 'ErrBot',
      role: 'Test',
      selection: { kind: 'direct', connectionId: conn.id, modelId: 'm-1' },
    });
    const sent = await h.invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'err-1',
      text: 'Hello',
    });
    const run = await h.runtime.runs.wait(sent.runId);
    equal(run.status, 'failed');
    equal(run.error, 'MODEL_NO_ELIGIBLE_CANDIDATE');
    equal(run.errorDetail?.reason, 'MODEL_CONNECTION_DISABLED');
    equal(run.errorDetail?.candidates?.[0]?.connectionName, 'Disabled Provider');
    equal(run.errorDetail?.candidates?.[0]?.modelId, 'm-1');
  } finally {
    await h.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Codex passes developerInstructions on start/resume, migrates legacy handles, supports relative workspace read_file, and preserves approval/boundary gates', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-codex-dev-instr-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'tidehand-codex-outside-'));
  const outsideFile = join(outsideDir, 'secret.txt');
  writeFileSync(outsideFile, 'TOP_SECRET', 'utf8');
  const exe = join(root, 'codex-stub');
  const tracePath = join(root, 'trace.jsonl');
  await writeFile(
    exe,
    [
      '#!/usr/bin/env node',
      'const fs = require("node:fs");',
      'const rl = require("node:readline").createInterface({input:process.stdin});',
      'const emit = data => process.stdout.write(JSON.stringify(data) + "\\n");',
      'const log = entry => fs.appendFileSync(' + JSON.stringify(tracePath) + ', JSON.stringify(entry) + "\\n");',
      'const pending = new Map();',
      'let seq = 100;',
      'const ask = (method, params) => new Promise(resolve => {',
      '  const id = ++seq;',
      '  pending.set(id, resolve);',
      '  emit({ id, method, params });',
      '});',
      'let activeThreadId = "thread-v2";',
      'rl.on("line", async line => {',
      '  const frame = JSON.parse(line);',
      '  if (frame.id && !frame.method && pending.has(frame.id)) {',
      '    const resolve = pending.get(frame.id);',
      '    pending.delete(frame.id);',
      '    resolve(frame.result);',
      '    return;',
      '  }',
      '  const { id, method, params } = frame;',
      '  const ok = result => emit({ id, result });',
      '  if (method === "initialize") return ok({});',
      '  if (method === "account/read") return ok({ account: { type: "chatgpt", email: "dev@example.test" } });',
      '  if (method === "model/list") return ok({ data: [{ model: "gpt-6.2-sol", displayName: "GPT-6.2 Sol", supportedReasoningEfforts: [] }] });',
      '  if (method === "thread/start" || method === "thread/resume") {',
      '    if (method === "thread/resume") activeThreadId = params.threadId;',
      '    log({ method, threadId: params.threadId || null, permissions: params.permissions, hasDev: typeof params.developerInstructions === "string", developerInstructions: params.developerInstructions || "", dynamicToolCount: (params.dynamicTools || []).length });',
      '    return ok({ thread: { id: activeThreadId, ephemeral: params.ephemeral }, activePermissionProfile: { id: params.permissions } });',
      '  }',
      '  if (method === "turn/start") {',
      '    const text = params.input?.[0]?.text || "";',
      '    log({ method, threadId: params.threadId, text });',
      '    ok({ turn: { id: "turn-1" } });',
      '    if (text.includes("CREATE_FILE")) {',
      '      const escapeRead = await ask("item/tool/call", { threadId: activeThreadId, turnId: "turn-1", callId: "c-esc-read", namespace: null, tool: "read_file", arguments: { path: "../outside.txt" } });',
      '      const symlinkRead = await ask("item/tool/call", { threadId: activeThreadId, turnId: "turn-1", callId: "c-sym-read", namespace: null, tool: "read_file", arguments: { path: "escape-link.txt" } });',
      '      const writeRes = await ask("item/tool/call", { threadId: activeThreadId, turnId: "turn-1", callId: "c-write", namespace: null, tool: "write_file", arguments: { path: "hello-test.md", content: "Line 1\\nLine 2\\n" } });',
      '      const relRead = await ask("item/tool/call", { threadId: activeThreadId, turnId: "turn-1", callId: "c-rel-read", namespace: null, tool: "read_file", arguments: { path: "hello-test.md" } });',
      '      log({ method: "turn1_results", escapeRead, symlinkRead, writeRes, relRead });',
      '      emit({ method: "item/agentMessage/delta", params: { threadId: activeThreadId, turnId: "turn-1", delta: "Created hello-test.md" } });',
      '    } else if (text.includes("EDIT_FILE")) {',
      '      const editRes = await ask("item/tool/call", { threadId: activeThreadId, turnId: "turn-1", callId: "c-edit", namespace: null, tool: "edit_file", arguments: { path: "hello-test.md", oldText: "Line 2", newText: "Updated line 2" } });',
      '      log({ method: "turn2_results", editRes });',
      '      emit({ method: "item/agentMessage/delta", params: { threadId: activeThreadId, turnId: "turn-1", delta: "Edited hello-test.md" } });',
      '    } else if (text.includes("ASK_WRITE")) {',
      '      const askRes = await ask("item/tool/call", { threadId: activeThreadId, turnId: "turn-1", callId: "c-ask-write", namespace: null, tool: "write_file", arguments: { path: "ask-file.md", content: "approved" } });',
      '      log({ method: "ask_results", askRes });',
      '      emit({ method: "item/agentMessage/delta", params: { threadId: activeThreadId, turnId: "turn-1", delta: "Ask handled" } });',
      '    }',
      '    emit({ method: "turn/completed", params: { threadId: activeThreadId, turn: { id: "turn-1", status: "completed" } } });',
      '  }',
      '});',
    ].join('\n'),
    { mode: 0o700 },
  );

  const h = createHarness({ root });
  try {
    const conn = await h.invoke<{ id: string }>('models.saveConnection', {
      kind: 'codex',
      name: 'OpenAI · Codex',
      executable: exe,
    });
    await h.invoke('models.refreshCatalog', { connectionId: conn.id });

    // 1. Trusted BOT: verify legacy pre-v2 handle is NOT resumed, developerInstructions are sent on both start and resume,
    // relative read_file works strictly inside workspace, and symlink/traversal escapes are blocked.
    const trustedBot = await h.invoke<{ id: string; workspacePath?: string }>('bots.save', {
      name: '大总管',
      role: 'Workspace assistant',
      permissionPolicy: 'trusted',
      selection: { kind: 'direct', connectionId: conn.id, modelId: 'gpt-6.2-sol' },
    });
    ok(trustedBot.workspacePath);
    symlinkSync(outsideFile, join(trustedBot.workspacePath!, 'escape-link.txt'));

    const session = await h.invoke<{ id: string }>('conversations.create', {
      botId: trustedBot.id,
      title: 'Workspace test',
    });
    // Seed a legacy unversioned owned handle to verify automatic v2 migration rebuilds cleanly.
    const { createHash } = await import('node:crypto');
    const ownedSessionId = createHash('sha256')
      .update(JSON.stringify([trustedBot.id, session.id]))
      .digest('hex');
    const accountHash = createHash('sha256').update('dev@example.test').digest('hex');
    h.store.put(TABLE.session, {
      id: ownedSessionId,
      connectionId: conn.id,
      identityEpoch: 1,
      modelId: 'gpt-6.2-sol',
      fingerprint: 'legacy',
      handle: `${accountHash}:legacy-thread-without-dev-instructions`,
    });

    const sent1 = await h.invoke<{ runId: string }>('conversations.send', {
      botId: trustedBot.id,
      sessionId: session.id,
      requestId: 'req-create-1',
      text: 'CREATE_FILE',
      origin: { toolExecutionMode: 'host_controlled_strict' },
    });
    const run1 = await h.runtime.runs.wait(sent1.runId);
    equal(run1.status, 'succeeded');
    equal(readFileSync(join(trustedBot.workspacePath!, 'hello-test.md'), 'utf8'), 'Line 1\nLine 2\n');

    // Verify TurnChanges recorded the created file.
    const changes1 = await h.invoke<Array<{ files: Array<{ path: string }> }>>('turnChanges.list', {
      botId: trustedBot.id,
      sessionId: session.id,
    });
    ok(changes1.some((cs) => cs.files.some((f) => f.path === 'hello-test.md')));

    // Turn 2 on same session must resume the v2 handle and continue passing developerInstructions.
    const sent2 = await h.invoke<{ runId: string }>('conversations.send', {
      botId: trustedBot.id,
      sessionId: session.id,
      requestId: 'req-edit-2',
      text: 'EDIT_FILE',
      origin: { toolExecutionMode: 'host_controlled_strict' },
    });
    const run2 = await h.runtime.runs.wait(sent2.runId);
    equal(run2.status, 'succeeded');
    equal(readFileSync(join(trustedBot.workspacePath!, 'hello-test.md'), 'utf8'), 'Line 1\nUpdated line 2\n');

    // 2. Ask-policy BOT: write_file must trigger F10 approval before writing.
    const askBot = await h.invoke<{ id: string; workspacePath?: string }>('bots.save', {
      name: 'AskBot',
      role: 'Careful assistant',
      permissionPolicy: 'ask',
      selection: { kind: 'direct', connectionId: conn.id, modelId: 'gpt-6.2-sol' },
    });
    ok(askBot.workspacePath);
    const sentAsk = await h.invoke<{ runId: string }>('conversations.send', {
      botId: askBot.id,
      requestId: 'req-ask-1',
      text: 'ASK_WRITE',
      origin: { toolExecutionMode: 'host_controlled_strict' },
    });
    // Wait until approval request appears.
    let approval: { id: string; version: number; status: string } | undefined;
    for (let i = 0; i < 60; i++) {
      const list =
        await h.invoke<Array<{ id: string; version: number; status: string; runId: string }>>('attention.list');
      approval = list.find((item) => item.runId === sentAsk.runId && item.status === 'pending');
      if (approval) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    ok(approval, 'ask policy must create a pending approval before write_file');
    equal(existsSync(join(askBot.workspacePath!, 'ask-file.md')), false);
    await h.invoke('attention.respond', {
      attentionId: approval.id,
      expectedVersion: approval.version,
      requestId: 'approve-ask-1',
      decision: 'allow',
    });
    const runAsk = await h.runtime.runs.wait(sentAsk.runId);
    equal(runAsk.status, 'succeeded');
    equal(readFileSync(join(askBot.workspacePath!, 'ask-file.md'), 'utf8'), 'approved');

    const trace = readFileSync(tracePath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Data);
    const threadStarts = trace.filter((entry) => entry.method === 'thread/start');
    const threadResumes = trace.filter((entry) => entry.method === 'thread/resume');
    equal(threadStarts.length, 2); // trustedBot turn 1 (rebuilt from legacy handle) + askBot turn 1
    equal(threadResumes.length, 1); // trustedBot turn 2 resumed v2 handle
    for (const opened of [...threadStarts, ...threadResumes]) {
      equal(opened.permissions, 'tidehand-restricted');
      equal(opened.hasDev, true);
      match(String(opened.developerInstructions), /Bound workspace directory:/);
      match(String(opened.developerInstructions), /write_file/);
      match(String(opened.developerInstructions), /does NOT make the BOT bound workspace read-only/);
    }
    const turnStarts = trace.filter((entry) => entry.method === 'turn/start');
    equal(turnStarts[0]?.text, 'CREATE_FILE');
    equal(turnStarts[1]?.text, 'EDIT_FILE');
    const turn1Res = trace.find((entry) => entry.method === 'turn1_results') as Data;
    equal((turn1Res.escapeRead as Data).success, false);
    equal((turn1Res.symlinkRead as Data).success, false);
    equal((turn1Res.writeRes as Data).success, true);
    equal((turn1Res.relRead as Data).success, true);
    match(String(((turn1Res.relRead as Data).contentItems as Data[])[0]?.text), /Line 1/);
  } finally {
    await h.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('Claude harness forwards system messages via systemPrompt and controlled MCP bridge annotates original tool names', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-claude-sys-'));
  const processes = new ChildProcesses();
  const capturedPath = join(dir, 'captured.json');
  try {
    const fakeSdk = join(dir, 'fake-claude-sdk.mjs');
    await writeFile(
      fakeSdk,
      `
import { writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export async function* query({ prompt, options }) {
  const userMessages = [];
  for await (const chunk of prompt) {
    userMessages.push(chunk.message.content);
    break;
  }
  const server = options.mcpServers.tidehand;
  let listed;
  if (server.type === 'http') {
    const rpc = async (id, method, params) => {
      const res = await fetch(server.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(server.headers ?? {}) },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      });
      const text = await res.text();
      if (res.headers.get('content-type')?.includes('text/event-stream')) {
        const dataLines = text.split(/\\r?\\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
        return JSON.parse(dataLines[dataLines.length - 1]);
      }
      return JSON.parse(text);
    };
    await rpc(1, 'initialize', {});
    listed = await rpc(2, 'tools/list', {});
  } else {
    const child = spawn(server.command, server.args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const lines = createInterface({ input: child.stdout });
    const pending = new Map();
    lines.on('line', line => {
      const msg = JSON.parse(line);
      pending.get(msg.id)?.(msg);
    });
    const rpc = (id, method, params) => new Promise(resolve => {
      pending.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n');
    });
    await rpc(1, 'initialize', {});
    listed = await rpc(2, 'tools/list', {});
    child.kill();
  }
  writeFileSync(${JSON.stringify(capturedPath)}, JSON.stringify({
    systemPrompt: options.systemPrompt,
    userMessages,
    listedTools: listed.result.tools,
  }));
  yield { type: 'system', subtype: 'init', session_id: 'claude-sys-1' };
  yield { type: 'stream_event', event: { delta: { type: 'text_delta', text: 'OK' } } };
  yield { type: 'result', subtype: 'success', is_error: false, result: 'OK' };
}
`,
    );
    const claude = createClaude(processes, join(dir, 'profiles'));
    const output = await claude.run({
      connection: {
        id: 'conn-claude-sys',
        version: 1,
        name: 'Claude',
        kind: 'claude',
        enabled: true,
        identityEpoch: 1,
        executable: fakeSdk,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
      },
      modelId: 'claude-sonnet-5',
      credentials: { apiKey: 'sk-ant-test' },
      messages: [
        { role: 'system', content: 'Bound workspace directory: /tmp/ws\nUse write_file directly.' },
        { role: 'user', content: 'Create hello-test.md' },
      ],
      tools: [{ name: 'write_file', description: 'Create a file in workspace.', inputSchema: { type: 'object' } }],
      sessionMode: 'new_owned',
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({ ok: true }),
      ask: async () => ({}),
    });
    equal(output.text, 'OK');
    const captured = JSON.parse(readFileSync(capturedPath, 'utf8')) as {
      systemPrompt?: { type?: string; preset?: string; append?: string };
      userMessages: string[];
      listedTools: Array<{ name: string; description: string }>;
    };
    equal(captured.systemPrompt?.type, 'preset');
    equal(captured.systemPrompt?.preset, 'claude_code');
    match(captured.systemPrompt?.append ?? '', /Bound workspace directory/);
    ok(!captured.userMessages[0]?.includes('Bound workspace directory'));
    equal(captured.listedTools[0]?.name, 'tidehand_0');
    match(captured.listedTools[0]?.description ?? '', /^\[write_file\]/);
  } finally {
    await processes.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
