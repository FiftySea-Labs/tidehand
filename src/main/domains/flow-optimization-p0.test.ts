import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data, Models, Run } from '../../shared/host';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';
import { createMcpApps } from './mcp-apps';

function createTempDir(prefix: string) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function setupHarness(replyFn: (execution: Parameters<Models['execute']>[0]) => Promise<Data>) {
  const root = createTempDir('tidehand-task-p0-host-');
  const store = openWorkspace(root);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, root);
  runtime.configure(domains, { handlers: {}, execute: replyFn });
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

test('Task workspacePath and three-tier permissionPolicy persist across versions and enforce F10 read_file bounds', async () => {
  const workspace = createTempDir('tidehand-task-ws-');
  const outside = createTempDir('tidehand-task-outside-');
  writeFileSync(join(workspace, 'report.md'), 'Quarterly metrics: 99.8% uptime');
  writeFileSync(join(outside, 'secret.txt'), 'TOP_SECRET_DATA');
  symlinkSync(join(outside, 'secret.txt'), join(workspace, 'escape.txt'));

  let readPath = join(workspace, 'report.md');
  let lastToolResult: unknown;
  let lastToolError: unknown;

  const { cleanup, invoke, runtime } = setupHarness(async (execution) => {
    const attemptId = execution.attempt({ kind: 'fake' });
    execution.phase(attemptId, 'accepted');
    if (execution.prepared.tools?.some((t) => t.name === 'read_file')) {
      try {
        lastToolResult = await execution.callTool(attemptId, 'call-read', 'read_file', { path: readPath });
        lastToolError = undefined;
      } catch (err) {
        lastToolResult = undefined;
        lastToolError = err;
      }
    } else {
      lastToolResult = 'NO_READ_TOOL';
    }
    return { text: 'Done reading' };
  });

  try {
    // 1. Default policy is `workspace_auto` (DEC-01): allows bounded read inside task.workspacePath and blocks symlink escape.
    const created = await invoke<{ id: string; version: number; permissionPolicy: string; workspacePath?: string }>(
      'flows.save',
      {
        name: 'Workspace Auditor',
        goal: 'Audit workspace documents',
        steps: [{ id: 's1', instruction: 'Read target report', required: true, kind: 'instruction' }],
        inputFields: [],
        output: 'Audit summary',
        workspacePath: workspace,
      },
    );
    assert.equal(created.version, 1);
    assert.equal(created.permissionPolicy, 'workspace_auto');
    assert.equal(created.workspacePath, realpathSync(workspace));

    const r1 = await invoke<{ runId: string }>('flows.start', { flowId: created.id, requestId: 'req-1', input: {} });
    await runtime.runs.wait(r1.runId);
    assert.deepEqual(lastToolResult, { text: 'Quarterly metrics: 99.8% uptime' });

    // Symlink escape outside workspace must be rejected by F10 path guard.
    readPath = join(workspace, 'escape.txt');
    const r2 = await invoke<{ runId: string }>('flows.start', { flowId: created.id, requestId: 'req-2', input: {} });
    await runtime.runs.wait(r2.runId);
    assert.equal(lastToolResult, undefined);
    assert.ok(lastToolError instanceof Error);
    assert.equal((lastToolError as Error).message, 'TOOL_PERMISSION_REQUIRED');

    // 2. Switch to explicit `ask`: bound workspacePath retains read-only read_file in parity with ask BOT.
    readPath = join(workspace, 'report.md');
    const updated = await invoke<{ id: string; version: number; permissionPolicy: string }>('flows.save', {
      id: created.id,
      expectedVersion: created.version,
      name: 'Workspace Auditor',
      goal: 'Audit workspace documents',
      steps: [{ id: 's1', instruction: 'Read target report', required: true, kind: 'instruction' }],
      inputFields: [],
      output: 'Audit summary',
      permissionPolicy: 'ask',
    });
    assert.equal(updated.version, 2);
    assert.equal(updated.permissionPolicy, 'ask');

    // Historical version v1 remains immutable.
    const v1 = await invoke<{ permissionPolicy: string }>('flows.version', { flowId: created.id, version: 1 });
    assert.equal(v1.permissionPolicy, 'workspace_auto');

    const r3 = await invoke<{ runId: string }>('flows.start', { flowId: created.id, requestId: 'req-3', input: {} });
    await runtime.runs.wait(r3.runId);
    assert.deepEqual(lastToolResult, { text: 'Quarterly metrics: 99.8% uptime' });
  } finally {
    await cleanup();
  }
});

test('Generalized attachments enforce cross-executor isolation across Tasks and BOTs', async () => {
  const { cleanup, invoke } = setupHarness(async () => ({ text: 'ok' }));
  try {
    const taskA = await invoke<{ id: string }>('flows.save', {
      name: 'Task A',
      goal: 'A',
      steps: ['Step 1'],
      inputFields: [],
      output: 'Out',
    });
    const taskB = await invoke<{ id: string }>('flows.save', {
      name: 'Task B',
      goal: 'B',
      steps: ['Step 1'],
      inputFields: [],
      output: 'Out',
    });
    const bot = await invoke<{ id: string }>('bots.save', { name: 'Helper', role: 'Assist' });

    const staged = await invoke<{ id: string; owner: { kind: string; id: string }; kind: string }>(
      'attachments.stageFromData',
      {
        owner: { kind: 'flow', id: taskA.id },
        name: 'notes.md',
        base64: Buffer.from('# Task A Notes').toString('base64'),
      },
    );
    assert.deepEqual(staged.owner, { kind: 'flow', id: taskA.id });
    assert.equal(staged.kind, 'text');

    const readOk = await invoke<{ text: string }>('attachments.read', {
      owner: { kind: 'flow', id: taskA.id },
      attachmentId: staged.id,
    });
    assert.equal(readOk.text, '# Task A Notes');

    await assert.rejects(
      () => invoke('attachments.read', { owner: { kind: 'flow', id: taskB.id }, attachmentId: staged.id }),
      /ATTACHMENT_NOT_FOUND/,
    );
    await assert.rejects(
      () => invoke('attachments.read', { botId: bot.id, attachmentId: staged.id }),
      /ATTACHMENT_NOT_FOUND/,
    );
  } finally {
    await cleanup();
  }
});

test('MCP Apps callTool and recordA2uiAction support Task executors under strict F10 policy', async () => {
  const root = createTempDir('tidehand-task-mcpapp-');
  const store = openWorkspace(root);
  try {
    const server = {
      id: 'srv-1',
      name: 'Metrics',
      environmentIdentity: 'env-1',
    };
    const safeTool = { name: 'query_metrics', qualifiedName: 'mcp_srv1_query_metrics', schemaDigest: 'dig-1' };
    const dangerTool = { name: 'delete_metrics', qualifiedName: 'mcp_srv1_delete_metrics', schemaDigest: 'dig-2' };
    let invokedCount = 0;

    const entries = [
      { server, tool: safeTool },
      { server, tool: dangerTool },
    ];
    const fakeMcp = {
      listTools: () => entries as never,
      find: (name: string) => entries.find((item) => item.tool.qualifiedName === name) as never,
      readResource: async () => ({ uri: 'ui://metrics', mimeType: 'text/html', html: '<html></html>' }),
      invoke: async (_found: unknown, args: Data, _signal: AbortSignal, revalidate: () => void) => {
        revalidate();
        invokedCount++;
        return { ok: true, args };
      },
    };

    const mcpApps = createMcpApps(store, fakeMcp);
    const flowId = 'task-1';
    store.put('flows', { id: flowId, version: 1, archived: false, permissionPolicy: 'ask' });
    store.put('grants', {
      id: 'g-1',
      version: 1,
      executor: { kind: 'flow', id: flowId },
      toolName: safeTool.qualifiedName,
      schemaDigest: safeTool.schemaDigest,
      serverIdentity: server.environmentIdentity,
      revoked: false,
    });
    store.put('grants', {
      id: 'g-2',
      version: 1,
      executor: { kind: 'flow', id: flowId },
      toolName: dangerTool.qualifiedName,
      schemaDigest: dangerTool.schemaDigest,
      serverIdentity: server.environmentIdentity,
      revoked: false,
    });

    // Under `ask`, safe tool fails closed with APPROVAL_REQUIRED.
    await assert.rejects(
      () =>
        Promise.resolve(
          mcpApps.handlers['mcpApps.callTool']({
            executor: { kind: 'flow', id: flowId },
            serverId: server.id,
            toolName: safeTool.name,
            arguments: { window: '7d' },
          }),
        ),
      /APPROVAL_REQUIRED/,
    );
    assert.equal(invokedCount, 0);

    // Under `trusted`, granted non-destructive tool executes and records a confirmed F10 receipt.
    store.put('flows', { id: flowId, version: 2, archived: false, permissionPolicy: 'trusted' });
    const res = (await mcpApps.handlers['mcpApps.callTool']({
      executor: { kind: 'flow', id: flowId },
      serverId: server.id,
      toolName: safeTool.name,
      arguments: { window: '7d' },
    })) as Data;
    assert.equal(res.ok, true);
    assert.equal(invokedCount, 1);
    const receipts = store.list<{ id: string; status: string; toolName: string }>('tool_receipts');
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].status, 'confirmed');
    assert.equal(receipts[0].toolName, safeTool.qualifiedName);

    // Even under `trusted`, destructive tools remain strictly gated.
    await assert.rejects(
      () =>
        Promise.resolve(
          mcpApps.handlers['mcpApps.callTool']({
            executor: { kind: 'flow', id: flowId },
            serverId: server.id,
            toolName: dangerTool.name,
            arguments: {},
          }),
        ),
      /APPROVAL_REQUIRED/,
    );
    assert.equal(invokedCount, 1);

    // recordA2uiAction persists submitted state on Task runs (`runs` table).
    store.put('runs', {
      id: 'run-a2ui-1',
      status: 'succeeded',
      lastSeq: 1,
      createdAt: Date.now(),
      text: 'Summary',
      request: { requestId: 'r', trigger: 'flow_manual', executor: { kind: 'flow', id: flowId }, target: { flowId } },
      uiBlocks: [{ id: 'a2ui:b1', kind: 'a2ui', surfaceId: 's1', messages: [] }],
    });
    const rec = mcpApps.handlers['mcpApps.recordA2uiAction']({
      runId: 'run-a2ui-1',
      blockId: 'a2ui:b1',
      actionName: 'approve_summary',
      summary: 'approve_summary (ok=true)',
    }) as Data;
    assert.equal(rec.runId, 'run-a2ui-1');
    const savedRun = store.get<Run>('runs', 'run-a2ui-1');
    const block = savedRun?.uiBlocks?.[0];
    assert.equal(block?.kind, 'a2ui');
    if (block?.kind === 'a2ui') {
      assert.equal(block.submittedAction?.name, 'approve_summary');
    }
  } finally {
    store.close();
  }
});

test('flows.exportMarkdown and flows.handoffToBot redact secrets, preserve stateless isolation, and open a BOT session', async () => {
  const seenPrompts: string[] = [];
  const { cleanup, invoke, runtime, store } = setupHarness(async (execution) => {
    const attemptId = execution.attempt({ kind: 'fake' });
    execution.phase(attemptId, 'accepted');
    const userMsg = execution.prepared.messages.find((m) => m.role === 'user')?.content ?? '';
    seenPrompts.push(userMsg);
    if (execution.run.request.executor.kind === 'flow') {
      execution.reasoningDelta?.('Checking service latency and error budget.');
      execution.recordStep?.({
        id: 'step-1',
        kind: 'tool',
        name: 'check_health',
        label: 'Check health',
        status: 'confirmed',
        startedAt: Date.now() - 2000,
        endedAt: Date.now(),
        summary: '200 OK',
      });
      return { text: '## Daily Health Report\n\nAll checks green, p95 latency 42ms.' };
    }
    return { text: 'Received your Task handoff. Let us investigate p95 spikes.' };
  });

  try {
    const task = await invoke<{ id: string }>('flows.save', {
      name: 'Daily Health Check',
      goal: 'Verify core endpoints and summarize latency.',
      steps: [{ id: 's1', instruction: 'Inspect latency', required: true, kind: 'instruction' }],
      inputFields: [
        { name: 'env', type: 'text', required: true },
        { name: 'apiToken', type: 'text', required: false },
      ],
      output: 'Markdown health report',
    });
    const bot = await invoke<{ id: string }>('bots.save', {
      name: 'SRE Partner',
      role: 'Investigate incidents with the user.',
    });

    const started = await invoke<{ runId: string }>('flows.start', {
      flowId: task.id,
      requestId: 'health-1',
      input: { env: 'production', apiToken: 'sk-super-secret-value' },
    });
    const completedRun = await runtime.runs.wait(started.runId);
    assert.equal(completedRun.status, 'succeeded');

    // Export Markdown masks secret fields and includes reasoning/steps + result.
    const exported = await invoke<{ fileName: string; markdown: string }>('flows.exportMarkdown', {
      runId: started.runId,
      includeSteps: true,
    });
    assert.ok(exported.fileName.endsWith('.md'));
    assert.ok(exported.markdown.includes('# Daily Health Check'));
    assert.ok(exported.markdown.includes('"env": "production"'));
    assert.ok(exported.markdown.includes('[REDACTED]'));
    assert.ok(!exported.markdown.includes('sk-super-secret-value'));
    assert.ok(exported.markdown.includes('Check health'));
    assert.ok(exported.markdown.includes('All checks green, p95 latency 42ms.'));

    // Hand off to BOT creates a new BOT session carrying redacted Task context & user note.
    const handoff = await invoke<{ botId: string; sessionId: string; runId: string }>('flows.handoffToBot', {
      runId: started.runId,
      botId: bot.id,
      requestId: 'handoff-1',
      note: 'Why was latency 42ms instead of 20ms?',
    });
    assert.equal(handoff.botId, bot.id);
    assert.ok(handoff.sessionId);
    const botRun = await runtime.runs.wait(handoff.runId);
    assert.equal(botRun.status, 'succeeded');
    assert.equal(botRun.request.origin?.kind, 'flow_handoff');
    assert.equal(botRun.request.origin?.handoffFromRunId, started.runId);

    const botMessages = store
      .list<{ id: string; sessionId: string; role: string; text: string }>('messages')
      .filter((m) => m.sessionId === handoff.sessionId);
    const userHandoff = botMessages.find((m) => m.role === 'user');
    assert.ok(userHandoff?.text.includes('[Flow Handoff] Daily Health Check'));
    assert.ok(userHandoff?.text.includes('All checks green, p95 latency 42ms.'));
    assert.ok(userHandoff?.text.includes('Why was latency 42ms instead of 20ms?'));
    assert.ok(!userHandoff?.text.includes('sk-super-secret-value'), 'Handoff must redact sensitive inputs');

    // Source Task run remains untouched and a subsequent Task run has fresh isolated context.
    const secondTaskRun = await invoke<{ runId: string }>('flows.start', {
      flowId: task.id,
      requestId: 'health-2',
      input: { env: 'staging' },
    });
    await runtime.runs.wait(secondTaskRun.runId);
    const secondPrompt = seenPrompts.at(-1) ?? '';
    assert.ok(secondPrompt.includes('staging'));
    assert.ok(!secondPrompt.includes('Why was latency 42ms'));
  } finally {
    await cleanup();
  }
});
