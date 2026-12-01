import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data, Item, Models } from '../../shared/host';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';

function createTempDir(prefix: string) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createFakeModels(replyFn: (execution: Parameters<Models['execute']>[0]) => Promise<Data>): Models {
  return {
    handlers: {},
    execute: replyFn,
  };
}

function setupHarness(replyFn: (execution: Parameters<Models['execute']>[0]) => Promise<Data>) {
  const root = createTempDir('tidehand-p1-host-');
  const store = openWorkspace(root);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, root);
  runtime.configure(domains, createFakeModels(replyFn));
  runtime.resume();

  const invoke = async <T = unknown>(action: string, input: Data = {}): Promise<T> => {
    const handler = runtime.handlers[action] ?? domains.handlers[action];
    assert.ok(handler, `missing handler for ${action}`);
    return (await handler(input)) as T;
  };

  const cleanup = async () => {
    await runtime.shutdown();
    await domains.close();
    store.close();
  };

  return { root, store, runtime, domains, invoke, cleanup };
}

test('workspace.listFiles enumerates workspace + granted folders, filters ignored dirs, and rejects symlink escapes', async () => {
  const { cleanup, invoke } = setupHarness(async () => ({ text: 'ok' }));
  try {
    const workspace = createTempDir('tidehand-p1-ws-');
    const extraDir = createTempDir('tidehand-p1-extra-');
    const outsideDir = createTempDir('tidehand-p1-outside-');

    mkdirSync(join(workspace, 'src'), { recursive: true });
    mkdirSync(join(workspace, '.git'), { recursive: true });
    mkdirSync(join(workspace, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(workspace, 'README.md'), '# TideHand');
    writeFileSync(join(workspace, 'src', 'router.ts'), 'export const x = 1;');
    writeFileSync(join(workspace, '.git', 'HEAD'), 'ref: refs/heads/main');
    writeFileSync(join(workspace, 'node_modules', 'pkg', 'index.js'), 'module.exports = {};');
    writeFileSync(join(extraDir, 'notes.md'), 'extra notes');
    writeFileSync(join(outsideDir, 'secret.txt'), 'top-secret');
    symlinkSync(join(outsideDir, 'secret.txt'), join(workspace, 'escape-link.txt'));

    const bot = await invoke<{ id: string }>('bots.save', {
      name: 'Indexer',
      role: 'Inspect workspace files.',
      workspacePath: workspace,
    });
    await invoke('grants.save', {
      executor: { kind: 'bot', id: bot.id },
      toolName: 'read_file',
      resourcePath: extraDir,
      access: 'read',
    });

    const all = await invoke<{ roots: string[]; items: Array<{ name: string; displayPath: string }> }>(
      'workspace.listFiles',
      {
        botId: bot.id,
      },
    );
    const names = all.items.map((item) => item.name);
    assert.ok(names.includes('README.md'));
    assert.ok(names.includes('router.ts'));
    assert.ok(names.includes('notes.md'));
    assert.ok(!names.includes('HEAD'), '.git must be ignored');
    assert.ok(!names.includes('index.js'), 'node_modules must be ignored');
    assert.ok(!names.includes('escape-link.txt'), 'symlink escaping root must be excluded');
    assert.ok(!names.includes('secret.txt'));

    const filtered = await invoke<{ items: Array<{ name: string }> }>('workspace.listFiles', {
      botId: bot.id,
      query: 'router',
    });
    assert.deepEqual(
      filtered.items.map((i) => i.name),
      ['router.ts'],
    );
  } finally {
    await cleanup();
  }
});

test('conversations.fork clones messages up to branch point and conversations.exportMarkdown formats transcript', async () => {
  let turn = 0;
  const { runtime, cleanup, invoke } = setupHarness(async (execution) => {
    turn++;
    execution.reasoningDelta?.(`Thought #${turn}`);
    const text = `Reply #${turn}`;
    execution.delta(text);
    return { text };
  });

  try {
    const bot = await invoke<{ id: string }>('bots.save', {
      name: 'Brancher',
      role: 'Explore options.',
    });
    const att = await invoke<{ id: string }>('attachments.stageFromData', {
      botId: bot.id,
      name: 'plan.txt',
      mimeType: 'text/plain',
      base64: Buffer.from('step 1').toString('base64'),
    });

    const r1 = await invoke<{ sessionId: string; messageId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'fork-req-1',
      text: 'First prompt',
      attachmentIds: [att.id],
    });
    await runtime.runs.wait(r1.runId);

    const r2 = await invoke<{ sessionId: string; messageId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: r1.sessionId,
      requestId: 'fork-req-2',
      text: 'Second prompt',
    });
    await runtime.runs.wait(r2.runId);

    const origPage = await invoke<{ items: Array<{ id: string; role: string; text: string }> }>('conversations.page', {
      botId: bot.id,
      sessionId: r1.sessionId,
    });
    assert.equal(origPage.items.length, 4);
    const firstAssistant = origPage.items[1]!;

    // Fork right after first assistant reply
    const forked = await invoke<{
      id: string;
      title: string;
      forkedFromSessionId?: string;
      forkedFromMessageId?: string;
    }>('conversations.fork', {
      botId: bot.id,
      sessionId: r1.sessionId,
      fromMessageId: firstAssistant.id,
      title: 'Branch A',
    });
    assert.equal(forked.title, 'Branch A');
    assert.equal(forked.forkedFromSessionId, r1.sessionId);
    assert.equal(forked.forkedFromMessageId, firstAssistant.id);

    const forkedPage = await invoke<{
      items: Array<{ role: string; text: string; attachments?: Array<{ name: string }> }>;
    }>('conversations.page', {
      botId: bot.id,
      sessionId: forked.id,
    });
    assert.equal(forkedPage.items.length, 2);
    assert.equal(forkedPage.items[0]?.text, 'First prompt');
    assert.equal(forkedPage.items[0]?.attachments?.[0]?.name, 'plan.txt');
    assert.equal(forkedPage.items[1]?.text, 'Reply #1');

    // Continuing in forked session does not mutate source session
    const r3 = await invoke<{ runId: string }>('conversations.send', {
      botId: bot.id,
      sessionId: forked.id,
      requestId: 'fork-req-3',
      text: 'Alternative branch direction',
    });
    await runtime.runs.wait(r3.runId);

    const origAfter = await invoke<{ items: Array<{ id: string }> }>('conversations.page', {
      botId: bot.id,
      sessionId: r1.sessionId,
    });
    assert.equal(origAfter.items.length, 4);

    // Export Markdown with reasoning included
    const exported = await invoke<{ fileName: string; markdown: string }>('conversations.exportMarkdown', {
      botId: bot.id,
      sessionId: r1.sessionId,
      includeSteps: true,
    });
    assert.ok(exported.fileName.endsWith('.md'));
    assert.ok(exported.markdown.includes('First prompt'));
    assert.ok(exported.markdown.includes('`plan.txt`'));
    assert.ok(exported.markdown.includes('Thought #1'));
    assert.ok(exported.markdown.includes('Reply #2'));
  } finally {
    await cleanup();
  }
});

test('auto-compaction triggers post-turn when usage crosses threshold and inserts an auto divider', async () => {
  const { store, runtime, cleanup, invoke } = setupHarness(async (execution) => {
    const longText = 'Detailed engineering notes and milestone updates. '.repeat(25);
    execution.delta(longText);
    return {
      text: longText,
      data: { usage: { inputTokens: 3500, outputTokens: 200, contextTokens: 3700 } },
    };
  });

  try {
    // Register a small-window model (4096 tokens) so 3700 tokens crosses 80% cleanly.
    store.put('models', {
      id: 'small-model-row',
      connectionId: 'conn-small',
      modelId: 'small-4k',
      contextWindow: 4096,
    });

    const bot = await invoke<{ id: string }>('bots.save', {
      name: 'AutoCompactor',
      role: 'Track long notes.',
      autoCompactThreshold: 0.75,
      selection: { kind: 'direct', connectionId: 'conn-small', modelId: 'small-4k' },
    });

    let sessionId: string | undefined;
    for (let i = 1; i <= 3; i++) {
      const sent = await invoke<{ sessionId: string; runId: string }>('conversations.send', {
        botId: bot.id,
        ...(sessionId ? { sessionId } : {}),
        requestId: `ac-req-${i}`,
        text: `Turn ${i}: ` + 'Long user context paragraph with details. '.repeat(22),
      });
      sessionId = sent.sessionId;
      await runtime.runs.wait(sent.runId);
    }

    const page = await invoke<{ items: Array<{ kind?: string; compaction?: { auto?: boolean } }> }>(
      'conversations.page',
      {
        botId: bot.id,
        sessionId: sessionId!,
      },
    );
    const autoDivider = page.items.find((m) => m.kind === 'compaction' && m.compaction?.auto === true);
    assert.ok(autoDivider, 'expected an automatic compaction divider after crossing threshold with 6 messages');
  } finally {
    await cleanup();
  }
});

test('MCP Apps discovers ui:// resources, attaches UiBlocks to messages, and enforces F10 policy on mcpApps.callTool', async () => {
  const serverDir = createTempDir('tidehand-p1-mcp-app-');
  const scriptPath = join(serverDir, 'mcp-app-server.mjs');
  writeFileSync(
    scriptPath,
    `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\\n'); }
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'ui-demo', version: '1.0' } } });
    return;
  }
  if (req.method === 'notifications/initialized') return;
  if (req.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        tools: [
          {
            name: 'open_dashboard',
            description: 'Show interactive metrics dashboard',
            inputSchema: { type: 'object', properties: { region: { type: 'string' } }, additionalProperties: false },
            _meta: { ui: { resourceUri: 'ui://demo/dashboard' } },
          },
          {
            name: 'delete_widget',
            description: 'Delete a widget',
            inputSchema: { type: 'object', properties: { id: { type: 'string' } }, additionalProperties: false },
          },
        ],
      },
    });
    return;
  }
  if (req.method === 'resources/read') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        contents: [{
          uri: req.params.uri,
          mimeType: 'text/html;profile=mcp-app',
          text: '<!doctype html><html><body><h1>Metrics UI</h1><script>window.parent.postMessage({jsonrpc:"2.0",id:1,method:"ui/initialize",params:{protocolVersion:"2026-01-26"}},"*");</script></body></html>',
        }],
      },
    });
    return;
  }
  if (req.method === 'tools/call') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        content: [{ type: 'text', text: 'Dashboard ready for ' + (req.params.arguments?.region || 'global') }],
        structuredContent: {
          region: req.params.arguments?.region || 'global',
          a2ui: [
            { createSurface: { surfaceId: 'quick-confirm', catalogId: 'tidehand-v1' } },
            { updateComponents: { surfaceId: 'quick-confirm', components: [{ id: 'root', component: 'Text', text: 'Confirm region' }] } },
          ],
        },
      },
    });
  }
});
`,
  );

  let qualifiedDashboard = '';
  const { store, runtime, cleanup, invoke } = setupHarness(async (execution) => {
    const attemptId = execution.attempt({ provider: 'fake', model: 'm1' });
    execution.phase(attemptId, 'send_intent');
    execution.phase(attemptId, 'accepted');
    if (qualifiedDashboard && execution.prepared.tools?.some((t) => t.name === qualifiedDashboard)) {
      await execution.callTool(attemptId, 'call-ui-1', qualifiedDashboard, { region: 'us-west' });
    }
    execution.delta('Rendered interactive dashboard.');
    return { text: 'Rendered interactive dashboard.' };
  });

  try {
    const bot = await invoke<{ id: string; version: number }>('bots.save', {
      name: 'DashboardBot',
      role: 'Show dashboards.',
      permissionPolicy: 'trusted',
    });

    const saved = await invoke<{ id: string; version: number }>('tools.save', {
      name: 'Demo UI App',
      command: process.execPath,
      args: [scriptPath],
      cwd: serverDir,
    });
    const ready = await invoke<{
      id: string;
      tools: Array<{ name: string; qualifiedName: string; uiResourceUri?: string }>;
    }>('tools.testConnection', { serverId: saved.id, expectedVersion: saved.version });

    const dashTool = ready.tools.find((t) => t.name === 'open_dashboard')!;
    const delTool = ready.tools.find((t) => t.name === 'delete_widget')!;
    assert.equal(dashTool.uiResourceUri, 'ui://demo/dashboard');
    qualifiedDashboard = dashTool.qualifiedName;

    // Grant both tools to the BOT
    await invoke('grants.save', { executor: { kind: 'bot', id: bot.id }, toolName: dashTool.qualifiedName });
    await invoke('grants.save', { executor: { kind: 'bot', id: bot.id }, toolName: delTool.qualifiedName });

    // Execute a BOT turn that calls `open_dashboard` -> should attach McpAppUiBlock + A2uiSurfaceBlock
    const sent = await invoke<{ sessionId: string; runId: string }>('conversations.send', {
      botId: bot.id,
      requestId: 'mcp-app-turn-1',
      text: 'Open metrics dashboard',
    });
    await runtime.runs.wait(sent.runId);

    const page = await invoke<{
      items: Array<{
        id: string;
        role: string;
        uiBlocks?: Array<{
          id: string;
          kind: string;
          resourceUri?: string;
          html?: string;
          submittedAction?: { name: string };
        }>;
      }>;
    }>('conversations.page', {
      botId: bot.id,
      sessionId: sent.sessionId,
    });
    const assistantMsg = page.items.find((m) => m.role === 'assistant')!;
    assert.ok(assistantMsg.uiBlocks && assistantMsg.uiBlocks.length === 2, 'expected both MCP App and A2UI blocks');
    const mcpBlock = assistantMsg.uiBlocks.find((b) => b.kind === 'mcp_app')!;
    const a2uiBlock = assistantMsg.uiBlocks.find((b) => b.kind === 'a2ui')!;
    assert.equal(mcpBlock.resourceUri, 'ui://demo/dashboard');
    assert.ok(mcpBlock.html?.includes('Metrics UI'));

    // Persist A2UI user action receipt
    await invoke('mcpApps.recordA2uiAction', {
      botId: bot.id,
      sessionId: sent.sessionId,
      messageId: assistantMsg.id,
      blockId: a2uiBlock.id,
      actionName: 'approve_region',
      summary: 'Approved us-west',
    });
    const pageAfterAction = await invoke<{
      items: Array<{ id: string; uiBlocks?: Array<{ id: string; submittedAction?: { name: string } }> }>;
    }>('conversations.page', {
      botId: bot.id,
      sessionId: sent.sessionId,
    });
    const updatedBlock = pageAfterAction.items
      .find((m) => m.id === assistantMsg.id)
      ?.uiBlocks?.find((b) => b.id === a2uiBlock.id);
    assert.equal(updatedBlock?.submittedAction?.name, 'approve_region');

    // Direct MCP App bridge call: non-destructive tool under trusted succeeds & writes receipt
    const directRes = await invoke<Data>('mcpApps.callTool', {
      botId: bot.id,
      serverId: saved.id,
      toolName: 'open_dashboard',
      arguments: { region: 'eu-central' },
    });
    assert.equal((directRes.structuredContent as Data)?.region, 'eu-central');
    const receipts = store.list<Item & { runId: string; status: string }>('tool_receipts');
    assert.ok(
      receipts.some(
        (r: Item & { runId: string; status: string }) => r.runId === `mcp_app:${bot.id}` && r.status === 'confirmed',
      ),
    );

    // Destructive tool under trusted MUST still reject with APPROVAL_REQUIRED (never bypass F10)
    await assert.rejects(
      () =>
        invoke('mcpApps.callTool', {
          botId: bot.id,
          serverId: saved.id,
          toolName: 'delete_widget',
          arguments: { id: 'w1' },
        }),
      (err: unknown) => (err as { code?: string })?.code === 'APPROVAL_REQUIRED',
    );

    // Switching BOT to `ask` policy blocks even non-destructive direct iframe calls with APPROVAL_REQUIRED
    await invoke('bots.save', {
      id: bot.id,
      expectedVersion: bot.version,
      name: 'DashboardBot',
      role: 'Show dashboards.',
      permissionPolicy: 'ask',
    });
    await assert.rejects(
      () =>
        invoke('mcpApps.callTool', {
          botId: bot.id,
          serverId: saved.id,
          toolName: 'open_dashboard',
          arguments: { region: 'ap-east' },
        }),
      (err: unknown) => (err as { code?: string })?.code === 'APPROVAL_REQUIRED',
    );
  } finally {
    await cleanup();
  }
});
