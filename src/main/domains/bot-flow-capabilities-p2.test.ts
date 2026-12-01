import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { unzipSync } from 'fflate';
import { HostError, type Data, type Execution, type Item, type Models, type Run } from '../../shared/host';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';
import type { ChannelBridge } from './channel-outbound-tools';
import type { EngineeringCommandRunner } from './engineering-tools';
import type { DomainSecrets } from './mcp';

function makeMemorySecrets(): DomainSecrets {
  const map = new Map<string, string>();
  return {
    async get(key) {
      return map.get(key);
    },
    async set(key, value) {
      map.set(key, value);
    },
    async remove(key) {
      map.delete(key);
    },
  };
}

function makeHarness(options?: {
  channelBridge?: ChannelBridge;
  engineeringCapabilities?: { ssh?: boolean; android?: boolean };
  engineeringCommandRunner?: EngineeringCommandRunner;
}) {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-p2-'));
  const store = openWorkspace(root);
  const secrets = makeMemorySecrets();
  let modelHandler: (execution: Execution, attemptId: string) => Promise<{ text: string; result?: Data }> =
    async () => ({ text: 'ok' });

  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, secrets, undefined, {
    root,
    channelBridge: options?.channelBridge,
    engineeringCapabilities: options?.engineeringCapabilities,
    engineeringCommandRunner: options?.engineeringCommandRunner,
  });

  const models: Models = {
    handlers: {},
    execute: async (execution) => modelHandler(execution, `attempt-${execution.run.id}`),
  };
  runtime.configure(domains, models);
  runtime.resume();

  const cleanup = async () => {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  };

  const waitRun = async (runId: string, timeoutMs = 4000): Promise<Run> => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const current = runtime.runs.get(runId);
      if (current && ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(current.status)) {
        return current;
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw new Error(`Timed out waiting for run ${runId}`);
  };

  const waitAttention = async (runId: string, timeoutMs = 3000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const list = runtime.handlers['attention.list']({}) as Array<{
        id: string;
        version: number;
        runId: string;
        status: string;
        kind: string;
        details: Data;
      }>;
      const found = list.find(
        (item) => item.runId === runId && (item.status === 'pending' || item.status === 'waiting'),
      );
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out waiting for attention on run ${runId}`);
  };

  const setModel = (fn: (execution: Execution, attemptId: string) => Promise<{ text: string; result?: Data }>) => {
    modelHandler = fn;
  };

  return { root, store, secrets, runtime, domains, waitRun, waitAttention, setModel, cleanup };
}

test('P2 progressive discovery keeps eager BOT payload < 12 KB and hides opt-in SSH/Android by default', async () => {
  const sentMessages: Array<{ channelId: string; chatId: string; text: string }> = [];
  const channelBridge: ChannelBridge = {
    listTargets: () => [
      {
        channelId: 'ch-feishu',
        channelName: 'Feishu Team',
        platform: 'feishu',
        status: 'connected',
        chatId: 'dm-owner',
        chatType: 'owner_dm',
        label: 'Feishu Team · Owner DM',
        pushSchedules: true,
      },
    ],
    sendText: async (params) => {
      sentMessages.push(params);
      return { delivered: true, channelId: params.channelId, chatId: params.chatId, messageId: 'msg-1' };
    },
  };
  const h = makeHarness({ channelBridge });
  try {
    const bot = h.domains.handlers['bots.save']({
      name: 'Coordinator',
      role: 'Coordinates work.',
      permissionPolicy: 'workspace_auto',
    }) as { id: string };

    let eagerBytes = 0;
    let foundNames: string[] = [];
    let sshSearchCount = -1;

    h.setModel(async (execution, attemptId) => {
      eagerBytes = Buffer.byteLength(JSON.stringify(execution.prepared.tools ?? []), 'utf8');
      const discovered = (await execution.callTool(attemptId, 'c1', 'tool_search', {
        query: 'ask_user secret mcp group channel docs outline',
      })) as {
        tools: Array<{ name: string }>;
      };
      foundNames = discovered.tools.map((t) => t.name);
      const sshRes = (await execution.callTool(attemptId, 'c2', 'tool_search', { query: 'ssh_exec android_act' })) as {
        tools: Array<{ name: string }>;
      };
      sshSearchCount = sshRes.tools.filter((t) => t.name === 'ssh_exec' || t.name === 'android_act').length;
      return { text: 'checked' };
    });

    const submitted = h.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-p2-disc',
      text: 'Check tools',
    }) as { runId: string };
    const done = await h.waitRun(submitted.runId);
    assert.equal(done.status, 'succeeded');
    assert.ok(eagerBytes < 12_000, `Expected eager tool payload < 12000 bytes, got ${eagerBytes}`);
    assert.equal(sshSearchCount, 0, 'Opt-in SSH/Android tools must stay hidden by default');
    assert.ok(foundNames.length > 0);
    assert.equal(sentMessages.length, 0);
  } finally {
    await h.cleanup();
  }
});

test('P2-1 Flow enhancements: condition, approval checkpoint, sub-flow flow_call, cycle guard, and fromStepId partial rerun', async () => {
  const h = makeHarness();
  try {
    const childFlow = h.domains.handlers['flows.save']({
      name: 'Child Summary Flow',
      goal: 'Summarize an item.',
      output: 'Concise summary.',
      steps: [
        { id: 'child_s1', kind: 'instruction', title: 'Summarize', instruction: 'Summarize the item.', required: true },
      ],
    }) as { id: string };

    const parentFlow = h.domains.handlers['flows.save']({
      name: 'Release Pipeline Flow',
      goal: 'Check, approve, and run child flow.',
      output: 'Release status report.',
      steps: [
        {
          id: 'check',
          kind: 'condition',
          title: 'Evaluate readiness',
          instruction: 'Evaluate readiness condition.',
          conditionExpr: 'ready == true',
          onTrueStepId: 'gate',
          onFalseStepId: 'sub',
          required: true,
        },
        {
          id: 'gate',
          kind: 'approval',
          title: 'Release sign-off',
          instruction: 'Wait for human approval.',
          approvalPrompt: 'Approve production release?',
          required: true,
        },
        {
          id: 'sub',
          kind: 'flow_call',
          title: 'Run child summary',
          instruction: 'Invoke child summary flow.',
          targetFlowId: childFlow.id,
          required: true,
        },
        {
          id: 'cycle',
          kind: 'flow_call',
          title: 'Cycle attempt',
          instruction: 'Attempt recursive flow call.',
          required: false,
        },
      ],
    }) as { id: string };

    let approvalResult: Data | undefined;
    let subFlowResult: Data | undefined;
    let cycleErrorCode: string | undefined;

    h.setModel(async (execution, attemptId) => {
      if (execution.run.request.executor.id === childFlow.id) {
        return { text: 'Child summary complete' };
      }
      approvalResult = (await execution.callTool(attemptId, 'c-approve', 'tool_call', {
        name: 'flow_request_approval',
        arguments: {
          stepId: 'gate',
          prompt: 'Approve production release v2?',
          details: 'All checks green.',
        },
      })) as Data;
      subFlowResult = (await execution.callTool(attemptId, 'c-sub', 'tool_call', {
        name: 'invoke_flow',
        arguments: {
          flowId: childFlow.id,
          stepId: 'sub',
          input: { version: 'v2' },
        },
      })) as Data;
      try {
        await execution.callTool(attemptId, 'c-cycle', 'tool_call', {
          name: 'invoke_flow',
          arguments: {
            flowId: parentFlow.id,
            stepId: 'cycle',
            input: {},
          },
        });
      } catch (err) {
        cycleErrorCode = err instanceof HostError ? err.code : 'UNKNOWN';
      }
      return { text: 'Parent pipeline done' };
    });

    const started = h.domains.handlers['flows.start']({
      flowId: parentFlow.id,
      requestId: 'req-p2-flow-1',
    }) as { runId: string };

    // 1. Approve flow_request_approval checkpoint
    const gateAttn = await h.waitAttention(started.runId);
    assert.equal(gateAttn.details.type, 'flow_approval');
    h.runtime.handlers['attention.respond']({
      attentionId: gateAttn.id,
      expectedVersion: gateAttn.version,
      requestId: 'resp-gate',
      decision: 'allow',
    });

    // 2. Approve invoke_flow child call (parent flow defaults to workspace_auto / ask for cross-calls)
    const subAttn = await h.waitAttention(started.runId);
    h.runtime.handlers['attention.respond']({
      attentionId: subAttn.id,
      expectedVersion: subAttn.version,
      requestId: 'resp-sub',
      decision: 'allow',
    });

    const finished = await h.waitRun(started.runId);
    assert.equal(finished.status, 'succeeded');
    assert.equal(approvalResult?.approved, true);
    assert.equal(approvalResult?.stepId, 'gate');
    assert.ok(String(subFlowResult?.result ?? '').includes('Child summary complete'));
    assert.equal(cycleErrorCode, 'OBJECT_CALL_CYCLE');

    // 3. Partial start from step 'sub' skips 'check' and 'gate'
    let partialStepIds: string[] = [];
    h.setModel(async (execution, attemptId) => {
      if (execution.run.request.executor.id === parentFlow.id) {
        partialStepIds = ((execution.prepared.metadata?.steps as Array<{ id: string }>) ?? []).map((s) => s.id);
        await execution.callTool(attemptId, 'c-sub2', 'tool_call', {
          name: 'invoke_flow',
          arguments: { flowId: childFlow.id, stepId: 'sub', input: {} },
        });
        return { text: 'Partial done' };
      }
      return { text: 'Child rerun ok' };
    });

    const partial = h.domains.handlers['flows.rerun']({
      runId: started.runId,
      fromStepId: 'sub',
      requestId: 'req-p2-flow-partial',
    }) as { runId: string };
    const subAttn2 = await h.waitAttention(partial.runId);
    h.runtime.handlers['attention.respond']({
      attentionId: subAttn2.id,
      expectedVersion: subAttn2.version,
      requestId: 'resp-sub2',
      decision: 'allow',
    });
    const partialDone = await h.waitRun(partial.runId);
    assert.equal(partialDone.status, 'succeeded');
    assert.deepEqual(partialStepIds, ['sub', 'cycle']);
  } finally {
    await h.cleanup();
  }
});

test('P2-2 Multi-BOT async background tasks (start/get/cancel) and manage_group_chat', async () => {
  const h = makeHarness();
  try {
    const boss = h.domains.handlers['bots.save']({
      name: 'Boss',
      role: 'Delegates background work.',
      permissionPolicy: 'trusted',
    }) as { id: string };
    const workerA = h.domains.handlers['bots.save']({
      name: 'Researcher',
      role: 'Researches topics.',
      permissionPolicy: 'workspace_auto',
    }) as { id: string };
    const workerB = h.domains.handlers['bots.save']({
      name: 'Writer',
      role: 'Writes summaries.',
      permissionPolicy: 'workspace_auto',
    }) as { id: string };

    let releaseWorkerA!: () => void;
    const workerAGate = new Promise<void>((resolve) => {
      releaseWorkerA = resolve;
    });
    let cancelResult: Data | undefined;
    let groupCreateResult: Data | undefined;
    let groupListResult: Data | undefined;
    let groupUpdateResult: Data | undefined;

    h.setModel(async (execution, attemptId) => {
      if (execution.run.request.executor.id === workerA.id) {
        await workerAGate;
        return { text: 'Worker A completed research.' };
      }
      if (execution.run.request.executor.id === workerB.id) {
        await new Promise<void>((resolve) => {
          execution.signal.addEventListener('abort', () => resolve(), { once: true });
          setTimeout(resolve, 3000);
        });
        return { text: 'Worker B slow' };
      }

      // Boss starts two background tasks
      const startedA = (await execution.callTool(attemptId, 't1', 'tool_call', {
        name: 'start_bot_task',
        arguments: { botId: workerA.id, request: 'Gather market benchmarks' },
      })) as { taskId: string; childRunId: string };
      releaseWorkerA();
      await h.waitRun(startedA.childRunId);

      const inspectedA = (await execution.callTool(attemptId, 't2', 'tool_call', {
        name: 'get_bot_task',
        arguments: { taskId: startedA.taskId },
      })) as { task: { status: string; result?: string } };
      assert.equal(inspectedA.task.status, 'succeeded');
      assert.ok(inspectedA.task.result?.includes('Worker A completed research'));

      const startedB = (await execution.callTool(attemptId, 't3', 'tool_call', {
        name: 'start_bot_task',
        arguments: { botId: workerB.id, request: 'Long slow draft' },
      })) as { taskId: string };
      cancelResult = (await execution.callTool(attemptId, 't4', 'tool_call', {
        name: 'cancel_bot_task',
        arguments: { taskId: startedB.taskId },
      })) as Data;

      // Group chat create + list + update_members
      groupCreateResult = (await execution.callTool(attemptId, 't5', 'tool_call', {
        name: 'manage_group_chat',
        arguments: {
          action: 'create',
          name: 'Product Squad',
          memberBotIds: [boss.id, workerA.id],
        },
      })) as { groupChatId: string };
      groupListResult = (await execution.callTool(attemptId, 't6', 'tool_call', {
        name: 'manage_group_chat',
        arguments: { action: 'list' },
      })) as Data;
      groupUpdateResult = (await execution.callTool(attemptId, 't7', 'tool_call', {
        name: 'manage_group_chat',
        arguments: {
          action: 'update_members',
          groupChatId: String(groupCreateResult.groupChatId),
          memberBotIds: [boss.id, workerA.id, workerB.id],
        },
      })) as Data;
      return { text: 'All collab done' };
    });

    const submitted = h.domains.handlers['conversations.send']({
      botId: boss.id,
      requestId: 'req-p2-collab',
      text: 'Coordinate team',
    }) as { runId: string };

    // Group create & update_members require F10 approval
    const grpAttn1 = await h.waitAttention(submitted.runId);
    h.runtime.handlers['attention.respond']({
      attentionId: grpAttn1.id,
      expectedVersion: grpAttn1.version,
      requestId: 'resp-grp-1',
      decision: 'allow',
    });
    const grpAttn2 = await h.waitAttention(submitted.runId);
    h.runtime.handlers['attention.respond']({
      attentionId: grpAttn2.id,
      expectedVersion: grpAttn2.version,
      requestId: 'resp-grp-2',
      decision: 'allow',
    });

    const done = await h.waitRun(submitted.runId);
    assert.equal(done.status, 'succeeded');
    assert.equal(cancelResult?.cancelled, true);
    assert.equal(groupListResult?.count, 1);
    assert.equal((groupUpdateResult?.memberBotIds as string[])?.length, 3);
  } finally {
    await h.cleanup();
  }
});

test('P2-3 zero-touch secret handoff redacts attention_responses and blocks leaked URL tokens in request_mcp_setup', async () => {
  const h = makeHarness();
  try {
    const bot = h.domains.handlers['bots.save']({
      name: 'Setup Helper',
      role: 'Helps set up keys and MCP.',
      permissionPolicy: 'workspace_auto',
    }) as { id: string };

    const secretPlaintext = 'sk-proj-ULTRASECRET9876543210';
    let secretToolReturn: Data | undefined;
    let urlLeakError: string | undefined;
    let mcpToolReturn: Data | undefined;

    h.setModel(async (execution, attemptId) => {
      secretToolReturn = (await execution.callTool(attemptId, 's1', 'tool_call', {
        name: 'request_secret_handoff',
        arguments: {
          name: 'LINEAR_API_KEY',
          scope: 'mcp',
          purpose: 'Authenticate Linear MCP requests.',
          placeholder: 'lin_api_...',
        },
      })) as Data;

      try {
        await execution.callTool(attemptId, 's2', 'tool_call', {
          name: 'request_mcp_setup',
          arguments: {
            name: 'Leaky MCP',
            url: 'https://mcp.example.com/sse?api_key=should-be-blocked',
          },
        });
      } catch (err) {
        urlLeakError = err instanceof HostError ? err.code : 'UNKNOWN';
      }

      mcpToolReturn = (await execution.callTool(attemptId, 's3', 'tool_call', {
        name: 'request_mcp_setup',
        arguments: {
          name: 'Docs MCP',
          url: 'https://mcp.example.invalid/mcp',
          transport: 'http',
          headerName: 'Authorization',
        },
      })) as Data;

      return { text: 'Setup completed' };
    });

    const submitted = h.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-p2-secret',
      text: 'Set up Linear secret and Docs MCP',
    }) as { runId: string };

    // 1. User enters secret via zero-touch secret_handoff card
    const secretAttn = await h.waitAttention(submitted.runId);
    assert.equal(secretAttn.details.type, 'secret_handoff');
    assert.equal(secretAttn.details.secretHandoff, true);
    h.runtime.handlers['attention.respond']({
      attentionId: secretAttn.id,
      expectedVersion: secretAttn.version,
      requestId: 'resp-secret-1',
      decision: 'allow',
      answer: secretPlaintext,
    });

    // 2. User submits MCP setup card with empty token (keyless public server)
    const mcpAttn = await h.waitAttention(submitted.runId);
    assert.equal(mcpAttn.details.type, 'mcp_setup');
    h.runtime.handlers['attention.respond']({
      attentionId: mcpAttn.id,
      expectedVersion: mcpAttn.version,
      requestId: 'resp-mcp-1',
      decision: 'allow',
      answer: JSON.stringify({ token: '' }),
    });

    const done = await h.waitRun(submitted.runId);
    assert.equal(done.status, 'succeeded');

    // Verify tool return NEVER exposes plaintext secret
    assert.equal(secretToolReturn?.status, 'saved');
    assert.equal(secretToolReturn?.vaultName, 'LINEAR_API_KEY');
    assert.ok(!JSON.stringify(secretToolReturn).includes(secretPlaintext));

    // Verify SQLite attention_responses table NEVER contains plaintext secret
    const responses = h.store.list<Item>('attention_responses');
    assert.ok(responses.length >= 2);
    assert.ok(
      !JSON.stringify(responses).includes(secretPlaintext),
      'attention_responses must NEVER store plaintext secrets',
    );
    const secretResp = responses.find((r) => r.attentionId === secretAttn.id);
    assert.equal(secretResp?.redacted, true);

    // Verify Vault actually persisted the entry
    const vaultEntries = h.domains.handlers['vault.list']({}) as Array<{ name: string; maskedHint: string }>;
    assert.ok(vaultEntries.some((v) => v.name === 'LINEAR_API_KEY'));

    // Verify URL leak was blocked & MCP server saved cleanly (even if testConnection fails on .invalid domain)
    assert.equal(urlLeakError, 'SETTINGS_SECRET_FIELD_FORBIDDEN');
    assert.ok(mcpToolReturn?.serverId);
    assert.equal(mcpToolReturn?.name, 'Docs MCP');
  } finally {
    await h.cleanup();
  }
});

test('P2-4 ask_user pauses turn for structured answers and blocks secret prompts', async () => {
  const h = makeHarness();
  try {
    const bot = h.domains.handlers['bots.save']({
      name: 'Planner',
      role: 'Asks clarifying questions.',
      permissionPolicy: 'workspace_auto',
    }) as { id: string };

    let askReturn: Data | undefined;
    let secretBlockCode: string | undefined;

    h.setModel(async (execution, attemptId) => {
      try {
        await execution.callTool(attemptId, 'a-bad', 'tool_call', {
          name: 'ask_user',
          arguments: {
            questions: [{ question: 'Please enter your API key password' }],
          },
        });
      } catch (err) {
        secretBlockCode = err instanceof HostError ? err.code : 'UNKNOWN';
      }

      askReturn = (await execution.callTool(attemptId, 'a-good', 'tool_call', {
        name: 'ask_user',
        arguments: {
          title: 'Report Preferences',
          questions: [
            {
              id: 'fmt',
              header: 'Format',
              question: 'Which deliverable format do you prefer?',
              type: 'single_select',
              options: [
                { value: 'xlsx', label: 'Excel (.xlsx)' },
                { value: 'docx', label: 'Word (.docx)' },
              ],
            },
            {
              id: 'audience',
              question: 'Who is the target audience?',
              type: 'text',
            },
          ],
        },
      })) as Data;

      return { text: 'Clarified and finished' };
    });

    const submitted = h.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-p2-ask',
      text: 'Create weekly report',
    }) as { runId: string };

    const attn = await h.waitAttention(submitted.runId);
    assert.equal(attn.details.type, 'ask_user');
    h.runtime.handlers['attention.respond']({
      attentionId: attn.id,
      expectedVersion: attn.version,
      requestId: 'resp-ask-1',
      decision: 'allow',
      answer: JSON.stringify({ answers: { fmt: 'xlsx', audience: 'Exec team' } }),
    });

    const done = await h.waitRun(submitted.runId);
    assert.equal(done.status, 'succeeded');
    assert.equal(secretBlockCode, 'SETTINGS_SECRET_FIELD_FORBIDDEN');
    assert.equal(askReturn?.status, 'answered');
    assert.deepEqual(askReturn?.answers, { fmt: 'xlsx', audience: 'Exec team' });
  } finally {
    await h.cleanup();
  }
});

test('P2-5 External IM outbound: allowlist enforcement, secret redaction, F10 approval, and scheduled push gate', async () => {
  const delivered: Array<{ channelId: string; chatId: string; text: string }> = [];
  const channelBridge: ChannelBridge = {
    listTargets: () => [
      {
        channelId: 'ch-1',
        channelName: 'Feishu Main',
        platform: 'feishu',
        status: 'connected',
        chatId: 'dm-owner',
        chatType: 'owner_dm',
        label: 'Feishu Main · Owner DM',
        pushSchedules: true,
      },
      {
        channelId: 'ch-1',
        channelName: 'Feishu Main',
        platform: 'feishu',
        status: 'connected',
        chatId: 'grp-ops',
        chatType: 'group',
        label: 'Feishu Main · Ops Group',
        pushSchedules: false,
      },
    ],
    sendText: async (params) => {
      delivered.push(params);
      return {
        delivered: true,
        channelId: params.channelId,
        chatId: params.chatId,
        messageId: `m-${delivered.length}`,
      };
    },
  };

  const h = makeHarness({ channelBridge });
  try {
    const bot = h.domains.handlers['bots.save']({
      name: 'Notifier',
      role: 'Sends digests to Feishu.',
      permissionPolicy: 'workspace_auto',
    }) as { id: string };

    let targetsCount = 0;
    let unauthorizedCode: string | undefined;

    h.setModel(async (execution, attemptId) => {
      const list = (await execution.callTool(attemptId, 'im1', 'tool_call', {
        name: 'channel_list_targets',
        arguments: {},
      })) as { count: number };
      targetsCount = list.count;

      try {
        await execution.callTool(attemptId, 'im2', 'tool_call', {
          name: 'channel_send_message',
          arguments: { channelId: 'ch-1', chatId: 'stranger-chat', text: 'Hello' },
        });
      } catch (err) {
        unauthorizedCode = err instanceof HostError ? err.code : 'UNKNOWN';
      }

      await execution.callTool(attemptId, 'im3', 'tool_call', {
        name: 'channel_send_message',
        arguments: {
          channelId: 'ch-1',
          chatId: 'dm-owner',
          text: 'Daily summary ready. Accidental key sk-abcdef1234567890abcdef1234567890',
        },
      });
      return { text: 'Notified' };
    });

    const submitted = h.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-p2-im',
      text: 'Push digest to Feishu',
    }) as { runId: string };

    const attn = await h.waitAttention(submitted.runId);
    h.runtime.handlers['attention.respond']({
      attentionId: attn.id,
      expectedVersion: attn.version,
      requestId: 'resp-im-1',
      decision: 'allow',
    });

    const done = await h.waitRun(submitted.runId);
    assert.equal(done.status, 'succeeded');
    assert.equal(targetsCount, 2);
    assert.equal(unauthorizedCode, 'CHANNEL_TARGET_UNAUTHORIZED');
    assert.equal(delivered.length, 1);
    assert.ok(!delivered[0]!.text.includes('sk-abcdef1234567890'), 'Outbound IM message must redact secrets');

    // Autonomous Flow run can push to owner_dm with pushSchedules=true WITHOUT approval, but is blocked for group chat
    const flow = h.domains.handlers['flows.save']({
      name: 'Digest Push Flow',
      goal: 'Send scheduled digest.',
      output: 'Delivery receipt.',
      steps: [
        {
          id: 's1',
          kind: 'instruction',
          title: 'Notify',
          instruction: 'Send scheduled digest notification.',
          required: true,
        },
      ],
    }) as { id: string };

    let groupBlockedCode: string | undefined;
    h.setModel(async (execution, attemptId) => {
      try {
        await execution.callTool(attemptId, 'fim1', 'tool_call', {
          name: 'channel_send_message',
          arguments: { channelId: 'ch-1', chatId: 'grp-ops', text: 'Auto group push' },
        });
      } catch (err) {
        groupBlockedCode = err instanceof HostError ? err.code : 'UNKNOWN';
      }
      await execution.callTool(attemptId, 'fim2', 'tool_call', {
        name: 'channel_send_message',
        arguments: { channelId: 'ch-1', chatId: 'dm-owner', text: 'Autonomous Flow digest' },
      });
      return { text: 'Flow notified' };
    });

    const flowStarted = h.domains.handlers['flows.start']({
      flowId: flow.id,
      requestId: 'req-p2-flow-im',
    }) as { runId: string };
    const flowDone = await h.waitRun(flowStarted.runId);
    assert.equal(flowDone.status, 'succeeded');
    assert.equal(groupBlockedCode, 'CHANNEL_PUSH_NOT_PERMITTED');
    assert.equal(delivered.length, 2);
    assert.equal(delivered[1]!.text, 'Autonomous Flow digest');
  } finally {
    await h.cleanup();
  }
});

test('P2-6 Native Office Docs: xlsx roundtrip, docx/pptx ZIP validity, csv/pdf reading, and Flow runOutputDir + attach_file', async () => {
  const h = makeHarness();
  try {
    const wsDir = join(h.root, 'office-ws');
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(join(wsDir, 'metrics.csv'), 'Metric,Value\nUsers,1200\nRevenue,45000\n', 'utf8');
    // Minimal valid single-page PDF with text stream
    const minimalPdf = [
      '%PDF-1.4',
      '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
      '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
      '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R >> endobj',
      '4 0 obj << /Length 44 >> stream',
      'BT /F1 12 Tf 10 100 Td (TideHand Quarterly PDF) Tj ET',
      'endstream endobj',
      '%%EOF',
    ].join('\n');
    writeFileSync(join(wsDir, 'brief.pdf'), minimalPdf, 'latin1');

    const bot = h.domains.handlers['bots.save']({
      name: 'Analyst',
      role: 'Produces office reports.',
      workspacePath: wsDir,
      permissionPolicy: 'workspace_auto',
    }) as { id: string };

    let sheetRoundtrip: Data | undefined;
    let csvRead: Data | undefined;
    let pdfRead: Data | undefined;
    let traversalError: string | undefined;

    h.setModel(async (execution, attemptId) => {
      await execution.callTool(attemptId, 'd1', 'tool_call', {
        name: 'docs_make_xlsx',
        arguments: {
          path: 'reports/q4.xlsx',
          sheets: [
            {
              name: 'Summary',
              rows: [
                ['Item', 'Amount'],
                ['Cloud', 1200],
                ['AI', 3400],
              ],
            },
          ],
        },
      });
      sheetRoundtrip = (await execution.callTool(attemptId, 'd2', 'tool_call', {
        name: 'docs_read_sheet',
        arguments: { path: 'reports/q4.xlsx' },
      })) as Data;

      await execution.callTool(attemptId, 'd3', 'tool_call', {
        name: 'docs_make_docx',
        arguments: {
          path: 'reports/memo.docx',
          title: 'Q4 Memo',
          sections: [
            {
              heading: 'Highlights',
              paragraphs: ['Strong growth across desktop and mobile.'],
              bullets: ['Shipped P0+P1', 'Shipped P2'],
              table: [
                ['Quarter', 'Status'],
                ['Q4', 'Green'],
              ],
            },
          ],
        },
      });

      await execution.callTool(attemptId, 'd4', 'tool_call', {
        name: 'docs_make_pptx',
        arguments: {
          path: 'reports/deck.pptx',
          title: 'Q4 Deck',
          slides: [
            { title: 'Overview', bullets: ['Minimalist UX', 'Zero extra dependencies'] },
            { title: 'Next', bullets: ['Ready for review'], notes: 'Speaker notes' },
          ],
        },
      });

      csvRead = (await execution.callTool(attemptId, 'd5', 'tool_call', {
        name: 'docs_read_sheet',
        arguments: { path: 'metrics.csv' },
      })) as Data;

      pdfRead = (await execution.callTool(attemptId, 'd6', 'tool_call', {
        name: 'docs_inspect_pdf',
        arguments: { path: 'brief.pdf' },
      })) as Data;

      try {
        await execution.callTool(attemptId, 'd7', 'tool_call', {
          name: 'docs_make_xlsx',
          arguments: {
            path: '../escape.xlsx',
            sheets: [{ name: 'Bad', rows: [['x']] }],
          },
        });
      } catch (err) {
        traversalError = err instanceof HostError ? err.code : 'UNKNOWN';
      }

      return { text: 'Office docs generated' };
    });

    const submitted = h.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-p2-docs',
      text: 'Generate Q4 office suite',
    }) as { runId: string };
    const done = await h.waitRun(submitted.runId);
    assert.equal(done.status, 'succeeded');

    assert.equal(sheetRoundtrip?.activeSheet, 'Summary');
    assert.deepEqual(sheetRoundtrip?.rows, [
      ['Item', 'Amount'],
      ['Cloud', '1200'],
      ['AI', '3400'],
    ]);
    assert.deepEqual(csvRead?.rows, [
      ['Metric', 'Value'],
      ['Users', '1200'],
      ['Revenue', '45000'],
    ]);
    assert.ok(String(pdfRead?.text ?? '').includes('TideHand Quarterly PDF'));
    assert.equal(traversalError, 'RESOURCE_OUT_OF_SCOPE');

    // Verify docx & pptx are valid OOXML ZIP archives
    const docxZip = unzipSync(
      new Uint8Array(await import('node:fs').then((fs) => fs.readFileSync(join(wsDir, 'reports/memo.docx')))),
    );
    assert.ok(docxZip['word/document.xml']);
    const pptxZip = unzipSync(
      new Uint8Array(await import('node:fs').then((fs) => fs.readFileSync(join(wsDir, 'reports/deck.pptx')))),
    );
    assert.ok(pptxZip['ppt/slides/slide1.xml']);
    assert.ok(pptxZip['ppt/slides/slide2.xml']);

    // Flow without workspacePath can generate .xlsx in isolated runOutputDir and attach it via attach_file!
    const flow = h.domains.handlers['flows.save']({
      name: 'Excel Export Flow',
      goal: 'Generate Excel deliverable.',
      output: 'Attached xlsx file.',
      steps: [
        {
          id: 's1',
          kind: 'instruction',
          title: 'Export',
          instruction: 'Generate and attach Excel file.',
          required: true,
        },
      ],
    }) as { id: string };

    let attachedMeta: Data | undefined;
    h.setModel(async (execution, attemptId) => {
      await execution.callTool(attemptId, 'fd1', 'tool_call', {
        name: 'docs_make_xlsx',
        arguments: {
          path: 'export.xlsx',
          sheets: [
            {
              name: 'Data',
              rows: [
                ['Key', 'Val'],
                ['A', 1],
              ],
            },
          ],
        },
      });
      attachedMeta = (await execution.callTool(attemptId, 'fd2', 'tool_call', {
        name: 'attach_file',
        arguments: { path: 'export.xlsx', name: 'export.xlsx' },
      })) as Data;
      return { text: 'Flow Excel attached' };
    });

    const fStart = h.domains.handlers['flows.start']({
      flowId: flow.id,
      requestId: 'req-p2-flow-xlsx',
    }) as { runId: string };
    const fDone = await h.waitRun(fStart.runId);
    assert.equal(fDone.status, 'succeeded');
    assert.equal(attachedMeta?.name, 'export.xlsx');
    assert.ok(typeof attachedMeta?.attachmentId === 'string');
  } finally {
    await h.cleanup();
  }
});

test('P2-7 Engineering & multi-device controls: code outline/references + opt-in SSH & Android with F10 confirmation', async () => {
  const runnerCalls: Array<{ binary: string; args: string[] }> = [];
  const mockRunner: EngineeringCommandRunner = async (binary, args) => {
    runnerCalls.push({ binary, args });
    if (binary === 'ssh') {
      return { stdout: 'Linux prod-box 6.8.0\n', stderr: '', exitCode: 0 };
    }
    if (args[0] === 'devices') {
      return { stdout: 'List of devices attached\nemulator-5554\tdevice model:Pixel_8\n', stderr: '', exitCode: 0 };
    }
    if (args.includes('wm')) {
      return { stdout: 'Physical size: 1080x2400\n', stderr: '', exitCode: 0 };
    }
    if (args.includes('dumpsys')) {
      return { stdout: '  mCurrentFocus=Window{abc u0 com.android.settings/.Settings}\n', stderr: '', exitCode: 0 };
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  };

  const h = makeHarness({
    engineeringCapabilities: { ssh: true, android: true },
    engineeringCommandRunner: mockRunner,
  });
  try {
    const codeDir = join(h.root, 'repo');
    mkdirSync(codeDir, { recursive: true });
    writeFileSync(
      join(codeDir, 'math.ts'),
      'export function computeTotal(a: number, b: number) {\n  return a + b;\n}\nexport class Ledger {}\n',
      'utf8',
    );
    writeFileSync(
      join(codeDir, 'app.ts'),
      'import { computeTotal } from "./math";\nexport const result = computeTotal(1, 2);\n',
      'utf8',
    );

    const bot = h.domains.handlers['bots.save']({
      name: 'DevOps',
      role: 'Code & remote ops.',
      workspacePath: codeDir,
      permissionPolicy: 'workspace_auto',
    }) as { id: string };

    let outlineRes: Data | undefined;
    let refsRes: Data | undefined;
    let sshExecRes: Data | undefined;
    let androidDevicesRes: Data | undefined;
    let androidStateRes: Data | undefined;
    let androidActRes: Data | undefined;

    h.setModel(async (execution, attemptId) => {
      outlineRes = (await execution.callTool(attemptId, 'e1', 'tool_call', {
        name: 'code_outline',
        arguments: { path: 'math.ts' },
      })) as Data;
      refsRes = (await execution.callTool(attemptId, 'e2', 'tool_call', {
        name: 'code_references',
        arguments: { symbol: 'computeTotal' },
      })) as Data;

      await execution.callTool(attemptId, 'e3', 'tool_call', {
        name: 'ssh_manage_host',
        arguments: { action: 'add', alias: 'prod', host: '10.0.0.10', username: 'deploy', port: 22 },
      });
      sshExecRes = (await execution.callTool(attemptId, 'e4', 'tool_call', {
        name: 'ssh_exec',
        arguments: { alias: 'prod', command: 'uname -a' },
      })) as Data;

      androidDevicesRes = (await execution.callTool(attemptId, 'e5', 'tool_call', {
        name: 'android_list_devices',
        arguments: {},
      })) as Data;
      androidStateRes = (await execution.callTool(attemptId, 'e6', 'tool_call', {
        name: 'android_device_state',
        arguments: { serial: 'emulator-5554' },
      })) as Data;
      androidActRes = (await execution.callTool(attemptId, 'e7', 'tool_call', {
        name: 'android_act',
        arguments: { serial: 'emulator-5554', action: 'tap', x: 105, y: 50 },
      })) as Data;
      return { text: 'Engineering ops finished' };
    });

    const submitted = h.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-p2-eng',
      text: 'Inspect code, check prod, tap Android',
    }) as { runId: string };

    // Approve 3 high-risk F10 prompts: ssh_manage_host, ssh_exec, android_act
    for (let i = 1; i <= 3; i++) {
      const attn = await h.waitAttention(submitted.runId);
      h.runtime.handlers['attention.respond']({
        attentionId: attn.id,
        expectedVersion: attn.version,
        requestId: `resp-eng-${i}`,
        decision: 'allow',
      });
    }

    const done = await h.waitRun(submitted.runId);
    assert.equal(done.status, 'succeeded');

    const symbols = (outlineRes?.symbols as Array<{ name: string }>) ?? [];
    assert.ok(symbols.some((s) => s.name === 'computeTotal'));
    assert.ok(symbols.some((s) => s.name === 'Ledger'));
    assert.equal(refsRes?.count, 3); // math.ts decl + app.ts import + app.ts call

    assert.equal(sshExecRes?.exitCode, 0);
    assert.ok(String(sshExecRes?.stdout ?? '').includes('prod-box'));
    assert.equal(androidDevicesRes?.count, 1);
    assert.ok(String(androidStateRes?.screenSize ?? '').includes('1080x2400'));
    assert.ok(String(androidStateRes?.currentFocus ?? '').includes('com.android.settings'));
    assert.equal(androidActRes?.ok, true);
    assert.ok(runnerCalls.some((c) => c.binary === 'ssh' && c.args.includes('uname -a')));
    assert.ok(runnerCalls.some((c) => c.binary === 'adb' && c.args.includes('tap')));
  } finally {
    await h.cleanup();
  }
});

test('CR regression fixes: ADB injection guard, SSH -- ordering, MCP sse+authKind, secretHandoff retry, Flow mutually-exclusive branches, and update_flow null clear', async () => {
  const runnerCalls: Array<{ binary: string; args: string[] }> = [];
  const mockRunner: EngineeringCommandRunner = async (binary, args) => {
    runnerCalls.push({ binary, args });
    return { stdout: 'ok\n', stderr: '', exitCode: 0 };
  };

  const h = makeHarness({
    engineeringCapabilities: { ssh: true, android: true },
    engineeringCommandRunner: mockRunner,
  });
  try {
    // 1. Flow condition cycle rejection & mutually-exclusive required branch completion
    assert.throws(
      () =>
        h.domains.handlers['flows.save']({
          name: 'Cyclic Condition Flow',
          goal: 'Should fail validation.',
          output: 'n/a',
          steps: [
            { id: 'c1', kind: 'condition', instruction: 'Branch 1', onTrueStepId: 'c2', required: true },
            { id: 'c2', kind: 'condition', instruction: 'Branch 2', onTrueStepId: 'c1', required: true },
          ],
        }),
      (err: unknown) => err instanceof HostError && err.code === 'INVALID_FLOW_STEP',
    );

    const branchChild = h.domains.handlers['flows.save']({
      name: 'Branch Child',
      goal: 'Child.',
      output: 'Out.',
      steps: [{ id: 'cs1', kind: 'instruction', instruction: 'Do child', required: true }],
    }) as { id: string };

    const branchFlow = h.domains.handlers['flows.save']({
      name: 'Exclusive Branch Flow',
      goal: 'Only take one branch.',
      output: 'Done.',
      steps: [
        {
          id: 'cond',
          kind: 'condition',
          instruction: 'Pick gate or sub',
          onTrueStepId: 'gate',
          onFalseStepId: 'sub',
          required: true,
        },
        { id: 'gate', kind: 'approval', instruction: 'Approve branch', approvalPrompt: 'Approve?', required: true },
        { id: 'sub', kind: 'flow_call', instruction: 'Child branch', targetFlowId: branchChild.id, required: true },
      ],
    }) as { id: string };

    // Only execute the 'gate' branch (skip 'sub') — Flow must SUCCEED without FLOW_REQUIRED_STEP_NOT_RUN!
    h.setModel(async (execution, attemptId) => {
      await execution.callTool(attemptId, 'b-gate', 'tool_call', {
        name: 'flow_request_approval',
        arguments: { stepId: 'gate', prompt: 'Approve true branch?' },
      });
      return { text: 'Took true branch only' };
    });
    const branchStart = h.domains.handlers['flows.start']({
      flowId: branchFlow.id,
      requestId: 'req-cr-branch',
    }) as { runId: string };
    const branchAttn = await h.waitAttention(branchStart.runId);
    h.runtime.handlers['attention.respond']({
      attentionId: branchAttn.id,
      expectedVersion: branchAttn.version,
      requestId: 'resp-cr-branch',
      decision: 'allow',
    });
    const branchDone = await h.waitRun(branchStart.runId);
    assert.equal(branchDone.status, 'succeeded');

    // 2. ADB input_text injection blocking + safe single-quoted arg, SSH flag-prefix blocking + `--` before target,
    //    MCP `transport: 'sse'` + token -> `authKind: 'headers'`, and secretHandoff idempotent retry
    const wsDir = join(h.root, 'cr-ws');
    mkdirSync(wsDir, { recursive: true });
    const bot = h.domains.handlers['bots.save']({
      name: 'Security Tester',
      role: 'Verifies CR fixes.',
      workspacePath: wsDir,
      permissionPolicy: 'workspace_auto',
    }) as { id: string };

    // Also create a Flow with workspacePath so we can test clearing it with `null` via `update_flow`
    const clearableFlow = h.domains.handlers['flows.save']({
      name: 'Clearable Flow',
      goal: 'Test null clear.',
      output: 'Done.',
      workspacePath: wsDir,
      steps: [{ id: 's1', kind: 'instruction', instruction: 'Work', required: true }],
    }) as { id: string };

    let adbSemiErr: string | undefined;
    let adbSubshellErr: string | undefined;
    let sshDashUserErr: string | undefined;
    let mcpSseRes: Data | undefined;

    h.setModel(async (execution, attemptId) => {
      // ADB command injection attempts must throw INVALID_FIELD before approval
      try {
        await execution.callTool(attemptId, 'inj1', 'tool_call', {
          name: 'android_act',
          arguments: { serial: 'emu-1', action: 'input_text', text: 'hello; id' },
        });
      } catch (err) {
        adbSemiErr = err instanceof HostError ? err.code : 'UNKNOWN';
      }
      try {
        await execution.callTool(attemptId, 'inj2', 'tool_call', {
          name: 'android_act',
          arguments: { serial: 'emu-1', action: 'input_text', text: '$(whoami)' },
        });
      } catch (err) {
        adbSubshellErr = err instanceof HostError ? err.code : 'UNKNOWN';
      }
      // Safe input_text succeeds with single-quoted arg
      await execution.callTool(attemptId, 'safe-adb', 'tool_call', {
        name: 'android_act',
        arguments: { serial: 'emu-1', action: 'input_text', text: 'hello world' },
      });

      // SSH username starting with '-' must throw INVALID_FIELD
      try {
        await execution.callTool(attemptId, 'ssh-bad', 'tool_call', {
          name: 'ssh_manage_host',
          arguments: { action: 'add', alias: 'evil', host: '10.0.0.1', username: '-Ffoo' },
        });
      } catch (err) {
        sshDashUserErr = err instanceof HostError ? err.code : 'UNKNOWN';
      }
      await execution.callTool(attemptId, 'ssh-add', 'tool_call', {
        name: 'ssh_manage_host',
        arguments: { action: 'add', alias: 'safebox', host: '10.0.0.2', username: 'ops' },
      });
      await execution.callTool(attemptId, 'ssh-run', 'tool_call', {
        name: 'ssh_exec',
        arguments: { alias: 'safebox', command: 'uptime' },
      });

      // request_mcp_setup with transport: 'sse' + token must save as http + authKind: 'headers'
      mcpSseRes = (await execution.callTool(attemptId, 'mcp-sse', 'tool_call', {
        name: 'request_mcp_setup',
        arguments: {
          name: 'SSE Server',
          url: 'https://sse.example.invalid/sse',
          transport: 'sse',
          headerName: 'Authorization',
        },
      })) as Data;

      // update_flow with workspacePath: null must clear workspacePath
      await execution.callTool(attemptId, 'upd-flow-null', 'tool_call', {
        name: 'update_flow',
        arguments: {
          flowId: clearableFlow.id,
          definition: { workspacePath: null },
        },
      });

      return { text: 'CR checks done' };
    });

    const runStart = h.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-cr-main',
      text: 'Run CR security checks',
    }) as { runId: string };

    // 1. Approve safe-adb
    const a1 = await h.waitAttention(runStart.runId);
    h.runtime.handlers['attention.respond']({
      attentionId: a1.id,
      expectedVersion: a1.version,
      requestId: 'cr-r1',
      decision: 'allow',
    });
    // 2. Approve ssh-add
    const a2 = await h.waitAttention(runStart.runId);
    h.runtime.handlers['attention.respond']({
      attentionId: a2.id,
      expectedVersion: a2.version,
      requestId: 'cr-r2',
      decision: 'allow',
    });
    // 3. Approve ssh-run
    const a3 = await h.waitAttention(runStart.runId);
    h.runtime.handlers['attention.respond']({
      attentionId: a3.id,
      expectedVersion: a3.version,
      requestId: 'cr-r3',
      decision: 'allow',
    });
    // 4. Respond to mcp-sse with token AND test idempotent retry with same requestId
    const a4 = await h.waitAttention(runStart.runId);
    h.runtime.handlers['attention.respond']({
      attentionId: a4.id,
      expectedVersion: a4.version,
      requestId: 'cr-r4-secret',
      decision: 'allow',
      answer: JSON.stringify({ token: 'tok-sse-secret-9999' }),
    });
    // Idempotent retry on redacted secretHandoff must NOT throw REQUEST_CONFLICT
    const retryRes = h.runtime.handlers['attention.respond']({
      attentionId: a4.id,
      expectedVersion: a4.version,
      requestId: 'cr-r4-secret',
      decision: 'allow',
      answer: JSON.stringify({ token: 'tok-sse-secret-9999' }),
    }) as { id: string };
    assert.equal(retryRes.id, a4.id);

    // 5. Approve update_flow
    const a5 = await h.waitAttention(runStart.runId);
    h.runtime.handlers['attention.respond']({
      attentionId: a5.id,
      expectedVersion: a5.version,
      requestId: 'cr-r5',
      decision: 'allow',
    });

    const done = await h.waitRun(runStart.runId);
    assert.equal(done.status, 'succeeded');

    assert.equal(adbSemiErr, 'INVALID_FIELD');
    assert.equal(adbSubshellErr, 'INVALID_FIELD');
    assert.equal(sshDashUserErr, 'INVALID_FIELD');

    // Verify ADB wrapped safe text in single quotes
    const adbTextCall = runnerCalls.find((c) => c.binary === 'adb' && c.args.includes('text'));
    assert.ok(adbTextCall);
    assert.equal(adbTextCall!.args[adbTextCall!.args.length - 1], "'hello%sworld'");

    // Verify SSH placed `--` BEFORE `ops@10.0.0.2`
    const sshCall = runnerCalls.find((c) => c.binary === 'ssh');
    assert.ok(sshCall);
    const dashDashIdx = sshCall!.args.indexOf('--');
    const targetIdx = sshCall!.args.indexOf('ops@10.0.0.2');
    assert.ok(
      dashDashIdx >= 0 && targetIdx === dashDashIdx + 1,
      `Expected '--' immediately before target, got ${JSON.stringify(sshCall!.args)}`,
    );

    // Verify MCP server saved with transport='http' and authKind='headers'
    assert.ok(typeof mcpSseRes?.serverId === 'string');
    const savedMcp = h.store.get<Item>('mcp_servers', String(mcpSseRes!.serverId));
    assert.equal(savedMcp?.transport, 'http');
    assert.equal(savedMcp?.authKind, 'headers');

    // Verify update_flow(workspacePath: null) actually cleared workspacePath
    const updatedFlow = h.store.get<Item>('flows', clearableFlow.id);
    assert.equal(updatedFlow?.workspacePath, undefined);
  } finally {
    await h.cleanup();
  }
});
