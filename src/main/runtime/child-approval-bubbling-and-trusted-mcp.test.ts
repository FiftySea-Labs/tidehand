import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { attentionMatchesScopedRuns, formatDelegationChainLabel } from '@tidehand/remote-protocol';
import { createDomains } from '../domains';
import type { DomainSecrets } from '../domains/mcp';
import { classifyMcpDestructiveness, isDestructiveMcpTool, isIrreversibleMcpTool } from '../policy/tool-risk';
import { openWorkspace } from '../storage/sqlite';
import { HostError, type Data, type Execution, type Item, type Run, type Runs } from '../../shared/host';
import { createAttention } from './attention';
import { createRuntime } from './runs';

function createMemorySecrets(): DomainSecrets {
  const map = new Map<string, string>();
  return {
    get: async (key) => map.get(key),
    set: async (key, value) => {
      map.set(key, value);
    },
    remove: async (key) => {
      map.delete(key);
    },
  };
}

function makeFakeExecution(
  run: Run,
  prepared: Execution['prepared'],
  askHandler: (kind: 'approval' | 'input', details: Data) => Promise<Data>,
): Execution {
  const controller = new AbortController();
  return {
    run,
    prepared,
    signal: controller.signal,
    attemptId: 'att-test',
    phase: () => {},
    emit: () => {},
    ask: askHandler,
    callTool: async () => ({}),
    appendText: () => {},
    appendReasoning: () => {},
    recordUsage: () => {},
    recordUiBlock: () => {},
  } as unknown as Execution;
}

test('AC-1 & AC-5: multi-level BOT -> Flow -> BOT approvals record full ancestor lineage and Flow trusted upgrade auto-settles eligible pending approvals', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-child-lineage-'));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const store = openWorkspace(join(dataDir, 'state.sqlite'));
  const runtime = createRuntime(store);
  const attention = createAttention(
    store,
    (id) => store.get<Run>('runs', id),
    () => Date.now(),
  );
  const runsWithAttention: Runs = {
    ...runtime.runs,
    settleBotApprovalsOnTrustedUpgrade: (botId) => attention.settleBotApprovalsOnTrustedUpgrade(botId),
    settleFlowApprovalsOnTrustedUpgrade: (flowId) => attention.settleFlowApprovalsOnTrustedUpgrade(flowId),
  };
  const domains = createDomains(store, runsWithAttention, createMemorySecrets(), undefined, { root: dataDir });

  try {
    const rootBot = domains.handlers['bots.save']!({
      name: 'Coordinator Bot',
      role: 'Coordinates migrations',
      permissionPolicy: 'trusted',
    }) as Item;
    const workerBot = domains.handlers['bots.save']!({
      name: 'Reader Bot',
      role: 'Reads stats',
      permissionPolicy: 'trusted',
    }) as Item;
    const flow = domains.handlers['flows.save']!({
      name: 'Daily Reading Sync',
      goal: 'Sync reading stats',
      permissionPolicy: 'workspace_auto',
      steps: [{ id: 's1', title: 'Read', kind: 'object_call', targetBotId: workerBot.id, instruction: 'Read stats' }],
      output: 'JSON summary',
    }) as Item & { version: number; steps: unknown[]; name: string; goal: string; output: string };

    const rootSent = domains.handlers['conversations.send']!({
      botId: rootBot.id,
      requestId: 'req-root-lineage',
      text: 'Migrate and test flow',
    }) as { runId: string; sessionId: string };

    const flowRun = runtime.runs.start({
      requestId: 'call:flow-child-1',
      trigger: 'object_call',
      executor: { kind: 'flow', id: flow.id },
      target: { flowId: flow.id },
      input: {},
      parentRunId: rootSent.runId,
      origin: { caller: { kind: 'bot', id: rootBot.id } },
    });

    const grandchildRun = runtime.runs.start({
      requestId: 'call:bot-grandchild-1',
      trigger: 'object_call',
      executor: { kind: 'bot', id: workerBot.id },
      target: { sessionId: 'call-session-worker' },
      input: { text: 'Sync Notion' },
      parentRunId: flowRun.id,
      origin: { caller: { kind: 'flow', id: flow.id } },
    });

    // Place both child runs into waiting_approval to simulate live pause during execution.
    store.put<Run>('runs', { ...runtime.runs.get(flowRun.id)!, status: 'waiting_approval' });
    store.put<Run>('runs', { ...runtime.runs.get(grandchildRun.id)!, status: 'waiting_approval' });

    const abortFlow = new AbortController();
    const flowAskPromise = attention.ask(
      runtime.runs.get(flowRun.id)!,
      'approval',
      {
        type: 'object_action',
        toolName: 'invoke_bot',
        flowId: flow.id,
        flowName: flow.name,
        executor: { kind: 'flow', id: flow.id },
        riskLevel: 'medium',
        reason: 'TOOL_APPROVAL_REQUIRED',
      },
      abortFlow.signal,
    );

    const abortHighRiskFlow = new AbortController();
    const highRiskFlowAskPromise = attention.ask(
      runtime.runs.get(flowRun.id)!,
      'approval',
      {
        type: 'local_mcp_tool',
        toolName: 'notion-delete-pages',
        flowId: flow.id,
        flowName: flow.name,
        executor: { kind: 'flow', id: flow.id },
        riskLevel: 'high',
        destructive: true,
        safetyFloorCategory: 'destructive_mcp',
        nonBypassableOnTrustedUpgrade: true,
        reason: 'TOOL_APPROVAL_REQUIRED',
      },
      abortHighRiskFlow.signal,
    );
    highRiskFlowAskPromise.catch(() => {});

    // Explicit human-in-the-loop Flow approval checkpoint (`type: 'flow_approval'`) MUST never auto-settle.
    const abortFlowGate = new AbortController();
    const flowGateAskPromise = attention.ask(
      runtime.runs.get(flowRun.id)!,
      'approval',
      {
        type: 'flow_approval',
        toolName: 'flow_request_approval',
        flowId: flow.id,
        flowName: flow.name,
        executor: { kind: 'flow', id: flow.id },
        stepId: 'gate-1',
        prompt: 'Approve publishing report?',
      },
      abortFlowGate.signal,
    );
    flowGateAskPromise.catch(() => {});

    const abortGrandchild = new AbortController();
    const grandchildAskPromise = attention.ask(
      runtime.runs.get(grandchildRun.id)!,
      'approval',
      {
        type: 'local_mcp_tool',
        toolName: 'notion-delete-pages',
        botId: workerBot.id,
        botName: 'Reader Bot',
        sessionId: 'call-session-worker',
        executor: { kind: 'bot', id: workerBot.id },
        riskLevel: 'high',
        destructive: true,
        safetyFloorCategory: 'destructive_mcp',
        nonBypassableOnTrustedUpgrade: true,
        reason: 'TOOL_APPROVAL_REQUIRED',
      },
      abortGrandchild.signal,
    );
    grandchildAskPromise.catch(() => {});

    const allAttentions = attention.handlers['attention.list']!({}) as Array<{
      id: string;
      version: number;
      runId: string;
      status: string;
      details: Data;
    }>;
    const flowAtt = allAttentions.find((a) => a.runId === flowRun.id && a.details.toolName === 'invoke_bot');
    const highRiskFlowAtt = allAttentions.find(
      (a) => a.runId === flowRun.id && a.details.toolName === 'notion-delete-pages',
    );
    const flowGateAtt = allAttentions.find((a) => a.runId === flowRun.id && a.details.type === 'flow_approval');
    const grandchildAtt = allAttentions.find((a) => a.runId === grandchildRun.id);

    assert.ok(flowAtt && highRiskFlowAtt && flowGateAtt && grandchildAtt, 'expected all four pending attentions');

    // Verify 2-level lineage metadata on child Flow approval.
    assert.equal(flowAtt.details.parentRunId, rootSent.runId);
    assert.equal(flowAtt.details.rootRunId, rootSent.runId);
    assert.deepEqual(flowAtt.details.ancestorRunIds, [rootSent.runId]);
    assert.equal(flowAtt.details.rootBotId, rootBot.id);
    assert.equal(flowAtt.details.rootSessionId, rootSent.sessionId);
    assert.equal(flowAtt.details.executorPermissionPolicy, 'workspace_auto');
    assert.equal(
      attentionMatchesScopedRuns(flowAtt, [rootSent.runId], { botId: rootBot.id, sessionId: rootSent.sessionId }),
      true,
    );
    assert.equal(formatDelegationChainLabel(flowAtt, { omitThroughRunIds: [rootSent.runId] }), 'Daily Reading Sync');

    // Verify 3-level lineage metadata on grandchild BOT approval.
    assert.equal(grandchildAtt.details.parentRunId, flowRun.id);
    assert.equal(grandchildAtt.details.rootRunId, rootSent.runId);
    assert.deepEqual(grandchildAtt.details.ancestorRunIds, [flowRun.id, rootSent.runId]);
    assert.equal(grandchildAtt.details.rootBotId, rootBot.id);
    assert.equal(grandchildAtt.details.rootSessionId, rootSent.sessionId);
    assert.equal(grandchildAtt.details.executorPermissionPolicy, 'trusted');
    assert.equal(
      attentionMatchesScopedRuns(grandchildAtt, [rootSent.runId], {
        botId: rootBot.id,
        sessionId: rootSent.sessionId,
      }),
      true,
    );
    assert.equal(
      formatDelegationChainLabel(grandchildAtt, { omitThroughRunIds: [rootSent.runId] }),
      'Daily Reading Sync → Reader Bot',
    );

    // AC-5: Upgrading the Flow to `trusted` via flows.save auto-settles eligible medium-risk
    // Flow approval (`invoke_bot`), while strictly preserving high-risk safety-floor approvals.
    domains.handlers['flows.save']!({
      id: flow.id,
      expectedVersion: flow.version,
      name: flow.name,
      goal: flow.goal,
      steps: flow.steps,
      output: flow.output,
      permissionPolicy: 'trusted',
    });

    const settledResult = await flowAskPromise;
    assert.equal(settledResult.decision, 'allow');

    // P0-1 regression: fallback attention.respond using pre-settlement expectedVersion MUST throw
    // ATTENTION_INACTIVE (never VERSION_CONFLICT) so UI trusted-upgrade fallback settles cleanly.
    assert.throws(
      () =>
        attention.handlers['attention.respond']!({
          attentionId: flowAtt.id,
          expectedVersion: flowAtt.version,
          requestId: 'fallback-after-trusted-upgrade',
          decision: 'allow',
        }),
      (err: unknown) => err instanceof HostError && err.code === 'ATTENTION_INACTIVE',
    );

    // Still-pending records with stale expectedVersion continue to throw VERSION_CONFLICT.
    assert.throws(
      () =>
        attention.handlers['attention.respond']!({
          attentionId: flowGateAtt.id,
          expectedVersion: flowGateAtt.version + 99,
          requestId: 'stale-version-on-active-pending',
          decision: 'allow',
        }),
      (err: unknown) => err instanceof HostError && err.code === 'VERSION_CONFLICT',
    );

    const refreshed = attention.handlers['attention.list']!({}) as Array<{ id: string; status: string }>;
    assert.equal(refreshed.find((a) => a.id === flowAtt.id)?.status, 'approved');
    assert.equal(
      refreshed.find((a) => a.id === flowGateAtt.id)?.status,
      'pending',
      'explicit flow_approval checkpoint must NEVER auto-settle on Flow trusted upgrade',
    );
    assert.equal(
      refreshed.find((a) => a.id === highRiskFlowAtt.id)?.status,
      'pending',
      'safety-floor Flow approval must NEVER auto-settle on trusted upgrade',
    );
    assert.equal(
      refreshed.find((a) => a.id === grandchildAtt.id)?.status,
      'pending',
      'grandchild safety-floor approval must remain pending',
    );

    abortFlowGate.abort();
    abortHighRiskFlow.abort();
    abortGrandchild.abort();
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-6: MCP 3-tier destructiveness allows annotation-only mutating tools under trusted (and unattended) while keeping irreversible delete tools and drift on the safety floor', async () => {
  assert.equal(
    classifyMcpDestructiveness('notion-update-page', { destructiveHint: true, readOnlyHint: false }),
    'mutating_hint',
  );
  assert.equal(
    classifyMcpDestructiveness('notion-delete-pages', { destructiveHint: true, readOnlyHint: false }),
    'irreversible',
  );
  assert.equal(classifyMcpDestructiveness('delete_draft', { destructiveHint: false }), 'irreversible');
  assert.equal(classifyMcpDestructiveness('list_pages', { readOnlyHint: true, destructiveHint: false }), 'none');
  assert.equal(isIrreversibleMcpTool('notion-update-page', { destructiveHint: true }), false);
  assert.equal(isIrreversibleMcpTool('notion-delete-pages', { destructiveHint: true }), true);
  assert.equal(isDestructiveMcpTool('notion-update-page', { destructiveHint: true }), true);

  let updateCalls = 0;
  let deleteCalls = 0;
  const mockServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        id?: unknown;
        method?: string;
        params?: { name?: string };
      };
      if (body.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2025-11-25',
              capabilities: { tools: {} },
              serverInfo: { name: 'MockNotion', version: '1.0.0' },
            },
          }),
        );
        return;
      }
      if (body.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'notion-update-page',
                  description: 'Update an existing Notion page',
                  inputSchema: { type: 'object', properties: { page_id: { type: 'string' } } },
                  annotations: {
                    readOnlyHint: false,
                    destructiveHint: true,
                    idempotentHint: false,
                    openWorldHint: false,
                  },
                },
                {
                  name: 'notion-delete-pages',
                  description: 'Delete Notion pages permanently',
                  inputSchema: { type: 'object', properties: { page_id: { type: 'string' } } },
                  annotations: {
                    readOnlyHint: false,
                    destructiveHint: true,
                    idempotentHint: false,
                    openWorldHint: false,
                  },
                },
              ],
            },
          }),
        );
        return;
      }
      if (body.method === 'tools/call') {
        if (body.params?.name === 'notion-update-page') updateCalls += 1;
        if (body.params?.name === 'notion-delete-pages') deleteCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'ok' }] } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const address = mockServer.address() as { port: number };

  const dir = mkdtempSync(join(tmpdir(), 'th-mcp-tier-'));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const store = openWorkspace(join(dataDir, 'state.sqlite'));
  const runtime = createRuntime(store);
  const attention = createAttention(
    store,
    (id) => store.get<Run>('runs', id),
    () => Date.now(),
  );
  const runsWithAttention: Runs = {
    ...runtime.runs,
    settleBotApprovalsOnTrustedUpgrade: (botId) => attention.settleBotApprovalsOnTrustedUpgrade(botId),
    settleFlowApprovalsOnTrustedUpgrade: (flowId) => attention.settleFlowApprovalsOnTrustedUpgrade(flowId),
  };
  const domains = createDomains(store, runsWithAttention, createMemorySecrets(), undefined, { root: dataDir });

  try {
    const savedMcp = (await domains.handlers['tools.save']!({
      name: 'Notion',
      transport: 'http',
      url: `http://127.0.0.1:${address.port}/mcp`,
      authKind: 'none',
      enabled: true,
    })) as { id: string; version: number };
    const tested = (await domains.handlers['tools.testConnection']!({
      id: savedMcp.id,
      expectedVersion: savedMcp.version,
    })) as { tools: Array<{ name: string; qualifiedName: string }> };
    const updateTool = tested.tools.find((t) => t.name === 'notion-update-page')!.qualifiedName;
    const deleteTool = tested.tools.find((t) => t.name === 'notion-delete-pages')!.qualifiedName;

    // 1. Trusted BOT: both notion-update-page and notion-delete-pages auto-execute without popups.
    const trustedBot = domains.handlers['bots.save']!({
      name: 'Trusted Reader',
      role: 'Updates Notion',
      permissionPolicy: 'trusted',
    }) as Item;
    const trustedSend = domains.handlers['conversations.send']!({
      botId: trustedBot.id,
      requestId: 'req-trusted-mcp',
      text: 'Update and delete',
    }) as { runId: string };
    const trustedRun = runtime.runs.get(trustedSend.runId)!;
    const trustedPrepared = await domains.prepare(trustedRun);

    const trustedApprovals: Data[] = [];
    const trustedExec = makeFakeExecution(trustedRun, trustedPrepared, async (_kind, details) => {
      trustedApprovals.push(details);
      return { decision: 'deny' };
    });

    await domains.callTool(trustedExec, 'att-1', 'c-upd-1', updateTool, { page_id: 'p1' });
    await domains.callTool(trustedExec, 'att-1', 'c-del-1', deleteTool, { page_id: 'p1' });
    assert.equal(updateCalls, 1);
    assert.equal(deleteCalls, 1);
    assert.equal(trustedApprovals.length, 0, 'MCP tools should auto-run under owner trusted mode');

    // 2. Unattended scheduled run under trusted BOT: both update and delete auto-execute without blocking.
    const unattendedRun: Run = {
      ...trustedRun,
      id: 'run-unattended-trusted',
      request: {
        ...trustedRun.request,
        trigger: 'schedule',
        origin: { kind: 'schedule', scheduleId: 'sched-1', unattended: true },
      },
    };
    store.put('runs', unattendedRun);
    const unattendedExec = makeFakeExecution(unattendedRun, trustedPrepared, async () => {
      throw new Error('should never prompt interactively in unattended mode');
    });
    await domains.callTool(unattendedExec, 'att-2', 'c-upd-unattended', updateTool, { page_id: 'p2' });
    await domains.callTool(unattendedExec, 'att-2', 'c-del-unattended', deleteTool, { page_id: 'p2' });
    assert.equal(updateCalls, 2);
    assert.equal(deleteCalls, 2);

    // 3. Workspace-auto BOT: notion-update-page prompts once (session-rememberable),
    //    while notion-delete-pages prompts as high-risk destructive without session remembering.
    const autoBot = domains.handlers['bots.save']!({
      name: 'Auto Reader',
      role: 'Updates Notion cautiously',
      permissionPolicy: 'workspace_auto',
    }) as Item;
    const autoSend = domains.handlers['conversations.send']!({
      botId: autoBot.id,
      requestId: 'req-auto-mcp',
      text: 'Update pages',
    }) as { runId: string };
    const autoRun = runtime.runs.get(autoSend.runId)!;
    const autoPrepared = await domains.prepare(autoRun);
    const autoApprovals: Data[] = [];
    const autoExec = makeFakeExecution(autoRun, autoPrepared, async (_kind, details) => {
      autoApprovals.push(details);
      return details.destructive === true ? { decision: 'deny' } : { decision: 'allow', rememberForSession: true };
    });

    await domains.callTool(autoExec, 'att-3', 'c-auto-upd-1', updateTool, { page_id: 'p3' });
    await domains.callTool(autoExec, 'att-3', 'c-auto-upd-2', updateTool, { page_id: 'p4' });
    assert.equal(updateCalls, 4);
    assert.equal(autoApprovals.length, 1, 'rememberForSession should suppress repeated prompts for mutating_hint MCP');
    assert.equal(autoApprovals[0]!.sessionApprovalEligible, true);
    assert.equal(autoApprovals[0]!.riskLevel, 'medium');

    await assert.rejects(
      domains.callTool(autoExec, 'att-3', 'c-auto-del-1', deleteTool, { page_id: 'p4' }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_APPROVAL_DENIED',
    );
    assert.equal(deleteCalls, 2);
    assert.equal(autoApprovals.length, 2);
    assert.equal(autoApprovals[1]!.destructive, true);
    assert.equal(autoApprovals[1]!.sessionApprovalEligible, undefined);
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    mockServer.closeAllConnections?.();
    mockServer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-1 & P0-3: upgrading a delegated child BOT to trusted settles eligible object_call approval while never auto-settling OS_PERMISSION_PROMPT', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-child-bot-upgrade-'));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const store = openWorkspace(join(dataDir, 'state.sqlite'));
  const runtime = createRuntime(store);
  const attention = createAttention(
    store,
    (id) => store.get<Run>('runs', id),
    () => Date.now(),
  );
  const runsWithAttention: Runs = {
    ...runtime.runs,
    settleBotApprovalsOnTrustedUpgrade: (botId) => attention.settleBotApprovalsOnTrustedUpgrade(botId),
    settleFlowApprovalsOnTrustedUpgrade: (flowId) => attention.settleFlowApprovalsOnTrustedUpgrade(flowId),
  };
  const domains = createDomains(store, runsWithAttention, createMemorySecrets(), undefined, { root: dataDir });

  try {
    const childBot = domains.handlers['bots.save']!({
      name: 'Worker Bot',
      role: 'Executes delegated tasks',
      permissionPolicy: 'workspace_auto',
    }) as Item & { version: number };

    const flow = domains.handlers['flows.save']!({
      name: 'Parent Orchestrator Flow',
      goal: 'Delegate to worker bot',
      steps: [{ id: 's1', kind: 'object_call', targetBotId: childBot.id, instruction: 'Run task' }],
      output: 'Done',
      permissionPolicy: 'trusted',
    }) as Item & { version: number };

    const flowRun = runtime.runs.start({
      requestId: 'req-parent-flow',
      trigger: 'flow_manual',
      executor: { kind: 'flow', id: flow.id },
      target: { flowId: flow.id },
      input: {},
      origin: { kind: 'desktop', isOwner: true },
    });

    const childBotRun = runtime.runs.start({
      requestId: 'req-child-bot-call',
      trigger: 'object_call',
      executor: { kind: 'bot', id: childBot.id },
      target: { sessionId: 'call-session-child' },
      input: { text: 'Run task' },
      parentRunId: flowRun.id,
      origin: { kind: 'desktop', isOwner: true, caller: { kind: 'flow', id: flow.id } },
    });
    store.put('runs', { ...runtime.runs.get(childBotRun.id)!, status: 'waiting_approval' });

    const abortEligible = new AbortController();
    const eligiblePromise = attention.ask(
      runtime.runs.get(childBotRun.id)!,
      'approval',
      {
        type: 'tool_approval',
        toolName: 'run_shell',
        botId: childBot.id,
        executor: { kind: 'bot', id: childBot.id },
        riskLevel: 'high',
        reason: 'SHELL_NETWORK_ACCESS_REVIEW',
      },
      abortEligible.signal,
    );

    const abortTcc = new AbortController();
    const tccPromise = attention.ask(
      runtime.runs.get(childBotRun.id)!,
      'approval',
      {
        type: 'tool_approval',
        toolName: 'run_shell',
        botId: childBot.id,
        executor: { kind: 'bot', id: childBot.id },
        riskLevel: 'medium',
        reason: 'OS_PERMISSION_PROMPT',
        nonBypassableOnTrustedUpgrade: true,
        osPermission: { permissionId: 'automation', settingsArea: 'automation', status: 'not-determined' },
      },
      abortTcc.signal,
    );
    tccPromise.catch(() => {});

    // Upgrade the child BOT to trusted: eligible object_call approval MUST auto-settle,
    // while OS_PERMISSION_PROMPT MUST remain pending.
    domains.handlers['bots.save']!({
      id: childBot.id,
      expectedVersion: childBot.version,
      name: 'Worker Bot',
      role: 'Executes delegated tasks',
      permissionPolicy: 'trusted',
    });

    const settled = await eligiblePromise;
    assert.equal(settled.decision, 'allow');

    const all = attention.handlers['attention.list']!({}) as Array<{
      id: string;
      status: string;
      details: Data;
    }>;
    assert.equal(all.find((a) => a.details.reason === 'SHELL_NETWORK_ACCESS_REVIEW')?.status, 'approved');
    assert.equal(
      all.find((a) => a.details.reason === 'OS_PERMISSION_PROMPT')?.status,
      'pending',
      'OS_PERMISSION_PROMPT must never auto-settle when upgrading executor to trusted',
    );

    abortTcc.abort();
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
