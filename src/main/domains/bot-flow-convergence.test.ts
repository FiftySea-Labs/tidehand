import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data, Execution, Item, Models, Run } from '../../shared/host';
import { createRemoteAclEnforcer, createRemoteAclStore } from '../remote/acl';
import { createRuntime } from '../runtime/runs';
import { createScheduler } from '../schedules/index';
import { openWorkspace } from '../storage/sqlite';
import type { AsyncBotTaskRecord } from './bot-collab-tools';
import type { Message, Session } from './bots';
import { createDomains } from './index';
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

function makeHarness() {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-convergence-'));
  const store = openWorkspace(root);
  const secrets = makeMemorySecrets();
  const aclStore = createRemoteAclStore(store);
  let modelHandler: (execution: Execution, attemptId: string) => Promise<{ text: string; result?: Data }> =
    async () => ({ text: 'ok' });

  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, secrets, undefined, {
    root,
    aclStore,
  });
  const scheduler = createScheduler(store, runtime, domains);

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

  return {
    root,
    store,
    aclStore,
    runtime,
    domains,
    scheduler,
    setModelHandler: (fn: typeof modelHandler) => {
      modelHandler = fn;
    },
    waitRun,
    cleanup,
  };
}

test('bots.deletePreview counts real messages and bots.delete cascades dependent scopes cleanly', async () => {
  const h = makeHarness();
  try {
    const bot = h.domains.handlers['bots.save']({
      name: 'Cleanup Bot',
      role: 'Helps verify cascade deletion',
    }) as Item & { id: string; version: number };
    const sent = h.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-cleanup-1',
      text: 'Hello cleanup test',
    }) as { sessionId: string; runId: string };
    await h.waitRun(sent.runId);

    // Seed dependent scopes that previously suffered from wrong scope names or missing cleanup.
    h.store.put('session_compactions', { id: 'cmp_1', botId: bot.id, sessionId: sent.sessionId, summary: 's' });
    h.store.put('capability_refs', {
      id: `skill_1:bot:${bot.id}`,
      skillId: 'skill_1',
      executor: { kind: 'bot', id: bot.id },
    });
    h.store.put('sidebar_prefs', {
      id: 'default',
      pins: [{ kind: 'bot', id: bot.id }],
      itemOrder: [{ kind: 'bot', id: bot.id }],
    });
    h.store.put('async_bot_tasks', {
      id: 'task_cleanup_1',
      parentBotId: bot.id,
      parentRunId: sent.runId,
      targetBotId: 'other',
      targetBotName: 'Other',
      childRunId: 'run_other',
      requestSummary: 'work',
      status: 'running',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    h.store.put('inbound_webhooks', {
      id: 'wh_cleanup_1',
      version: 1,
      name: 'Hook',
      target: { kind: 'bot', id: bot.id },
      enabled: true,
      secretRef: 'webhook-secret:wh_cleanup_1',
      secretHint: '••••1234',
      triggerCount: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const preview = h.domains.handlers['bots.deletePreview']({ botId: bot.id }) as {
      sessionCount: number;
      messageCount: number;
    };
    assert.equal(preview.sessionCount, 1);
    assert.ok(preview.messageCount >= 2, 'deletePreview must count real messages scope rows');

    const latestBot = h.domains.handlers['bots.get']({ botId: bot.id }) as { version: number };
    h.domains.handlers['bots.delete']({
      botId: bot.id,
      expectedVersion: latestBot.version,
      confirmName: 'Cleanup Bot',
    });

    assert.equal(h.store.list<Message>('messages').filter((m) => m.botId === bot.id).length, 0);
    assert.equal(
      h.store.list<Item & { botId?: string }>('session_compactions').filter((c) => c.botId === bot.id).length,
      0,
    );
    assert.equal(h.store.list('capability_refs').length, 0);
    assert.equal(h.store.list('async_bot_tasks').length, 0);
    assert.equal(h.store.list('inbound_webhooks').length, 0);
    const prefs = h.store.get<Item & { pins?: Array<{ id: string }>; itemOrder?: Array<{ id: string }> }>(
      'sidebar_prefs',
      'default',
    );
    assert.equal(prefs?.pins?.length, 0);
    assert.equal(prefs?.itemOrder?.length, 0);
  } finally {
    await h.cleanup();
  }
});

test('cross-bot schedule enforces owner === target + createdBy and survives creator deletion', async () => {
  const h = makeHarness();
  try {
    const creator = h.domains.handlers['bots.save']({
      name: 'Coordinator',
      role: 'Coordinates specialists',
      permissionPolicy: 'trusted',
    }) as Item & { id: string; version: number };
    const specialist = h.domains.handlers['bots.save']({
      name: 'Researcher',
      role: 'Runs daily research',
      permissionPolicy: 'trusted',
    }) as Item & { id: string; version: number };

    // Simulate a cross-bot schedule saved via schedules.save with strict owner === target and createdBy audit.
    const saved = h.scheduler.handlers['schedules.save']({
      name: 'Daily Digest',
      owner: { kind: 'bot', id: specialist.id },
      createdBy: { kind: 'bot', id: creator.id },
      mode: 'bot',
      targetId: specialist.id,
      instruction: 'Summarize updates',
      frequency: 'daily',
      time: '09:00',
      timeZone: 'UTC',
      enabled: true,
    }) as Item & {
      id: string;
      version: number;
      owner: { kind: string; id: string };
      createdBy?: { kind: string; id: string };
      targetId: string;
    };

    assert.equal(saved.owner.kind, 'bot');
    assert.equal(saved.owner.id, specialist.id);
    assert.equal(saved.targetId, specialist.id);
    assert.equal(saved.createdBy?.id, creator.id);

    // Editing through schedules.save succeeds cleanly without INVALID_SCHEDULE_TARGET.
    const edited = h.scheduler.handlers['schedules.save']({
      id: saved.id,
      expectedVersion: saved.version,
      name: 'Daily Digest v2',
      owner: { kind: 'bot', id: specialist.id },
      mode: 'bot',
      targetId: specialist.id,
      instruction: 'Summarize updates briefly',
      frequency: 'daily',
      time: '10:00',
      timeZone: 'UTC',
      enabled: true,
    }) as Item & { name: string; createdBy?: { kind: string; id: string } };
    assert.equal(edited.name, 'Daily Digest v2');
    assert.equal(edited.createdBy?.id, creator.id);

    // Deleting the creator bot must NOT delete the specialist's schedule.
    const latestCreator = h.domains.handlers['bots.get']({ botId: creator.id }) as { version: number };
    h.domains.handlers['bots.delete']({
      botId: creator.id,
      expectedVersion: latestCreator.version,
      confirmName: 'Coordinator',
    });
    const surviving = h.store.get<Item & { deleted?: boolean }>('schedules', saved.id);
    assert.ok(surviving && !surviving.deleted, 'Target bot schedule must survive deleting creator bot');
  } finally {
    await h.cleanup();
  }
});

test('ensureSession writes descriptive titles and upgrades legacy system titles', async () => {
  const h = makeHarness();
  try {
    const bot = h.domains.handlers['bots.save']({
      name: 'Helper',
      role: 'Assistant',
    }) as Item & { id: string };

    const sid = h.domains.ensureSession(bot.id, 'schedule', 'sched_1', 'Schedule · Morning Check');
    const created = h.store.get<Session>('bot_sessions', sid);
    assert.equal(created?.title, 'Schedule · Morning Check');

    // Simulate legacy hardcoded title and verify upgrade on next ensureSession call.
    h.store.put<Session>('bot_sessions', { ...created!, title: 'Scheduled conversation' });
    h.domains.ensureSession(bot.id, 'schedule', 'sched_1', 'Schedule · Morning Check');
    const upgraded = h.store.get<Session>('bot_sessions', sid);
    assert.equal(upgraded?.title, 'Schedule · Morning Check');
  } finally {
    await h.cleanup();
  }
});

test('start_bot_task settles back into parent conversation as idempotent delegation_result card with ACL', async () => {
  const h = makeHarness();
  try {
    const parentBot = h.domains.handlers['bots.save']({
      name: 'Lead Assistant',
      role: 'Delegates background research',
      permissionPolicy: 'trusted',
    }) as Item & { id: string };
    const childBot = h.domains.handlers['bots.save']({
      name: 'Analyst Assistant',
      role: 'Performs deep analysis',
      permissionPolicy: 'trusted',
    }) as Item & { id: string };

    let spawnedTaskId = '';
    let spawnedChildRunId = '';
    h.setModelHandler(async (execution, attemptId) => {
      if (execution.run.request.executor.id === parentBot.id) {
        if (execution.run.request.origin?.delegationWakeup === true) {
          return { text: 'Analyst completed Q4 revenue analysis: +24% from enterprise renewals.' };
        }
        const res = (await h.domains.callTool(execution, attemptId, 'call-async-1', 'start_bot_task', {
          botId: childBot.id,
          request: 'Analyze Q4 revenue drivers',
        })) as { taskId: string; childRunId: string };
        spawnedTaskId = res.taskId;
        spawnedChildRunId = res.childRunId;
        return { text: 'Started Analyst Assistant in background.' };
      }
      return { text: 'Q4 revenue grew 24% driven by enterprise renewals.' };
    });

    const sent = h.domains.handlers['conversations.send']({
      botId: parentBot.id,
      requestId: 'req-delegation-1',
      text: 'Have the analyst check Q4 revenue in the background',
    }) as { sessionId: string; runId: string };
    await h.waitRun(sent.runId);
    assert.ok(spawnedTaskId, 'start_bot_task should return taskId');
    assert.ok(spawnedChildRunId, 'start_bot_task should return childRunId');

    await h.waitRun(spawnedChildRunId);

    // Check task record stored parentSessionId and settled metadata.
    const taskRecord = h.store.get<AsyncBotTaskRecord>('async_bot_tasks', spawnedTaskId);
    assert.equal(taskRecord?.parentSessionId, sent.sessionId);
    assert.equal(taskRecord?.status, 'succeeded');
    assert.equal(taskRecord?.reportedToSession, true);

    // Check parent conversation received exactly one delegation_result card.
    const page = h.domains.handlers['conversations.page']({
      botId: parentBot.id,
      sessionId: sent.sessionId,
      limit: 20,
    }) as { items: Message[] };
    const resultCards = page.items.filter((m) => m.kind === 'delegation_result');
    assert.equal(resultCards.length, 1);
    assert.equal(resultCards[0]!.delegation?.targetBotName, 'Analyst Assistant');
    assert.equal(resultCards[0]!.delegation?.status, 'succeeded');
    assert.ok(resultCards[0]!.delegation?.resultExcerpt?.includes('Q4 revenue grew 24%'));

    // Check botTasks.list respects includeTerminal flag.
    const activeOnly = h.domains.handlers['botTasks.list']({
      botId: parentBot.id,
      sessionId: sent.sessionId,
      includeTerminal: false,
    }) as AsyncBotTaskRecord[];
    assert.equal(activeOnly.length, 0);
    const withTerminal = h.domains.handlers['botTasks.list']({
      botId: parentBot.id,
      sessionId: sent.sessionId,
      includeTerminal: true,
    }) as AsyncBotTaskRecord[];
    assert.equal(withTerminal.length, 1);

    // Check M18 ACL blocks unauthorized principal from botTasks.list and botTasks.cancel.
    const enforcer = createRemoteAclEnforcer({ store: h.store, aclStore: h.aclStore });
    const family = h.aclStore.savePrincipal({
      displayName: 'Family Member',
      preset: 'family',
    });
    const listCheck = enforcer.authorizeRpc(family, 'botTasks.list', { botId: parentBot.id });
    assert.equal(listCheck.allowed, false);
    const cancelCheck = enforcer.authorizeRpc(family, 'botTasks.cancel', { taskId: spawnedTaskId });
    assert.equal(cancelCheck.allowed, false);
  } finally {
    await h.cleanup();
  }
});

test('group chat exposes flow discovery tools and Migration 9 FTS5 indexes group messages with ACL', async () => {
  const h = makeHarness();
  try {
    const botA = h.domains.handlers['bots.save']({ name: 'Alpha', role: 'Planner' }) as Item & { id: string };
    const botB = h.domains.handlers['bots.save']({ name: 'Beta', role: 'Reviewer' }) as Item & { id: string };
    h.domains.handlers['flows.save']({
      name: 'Release Checklist',
      goal: 'Verify release readiness',
      steps: [{ id: 's1', instruction: 'Check changelog', required: true }],
      output: 'Release readiness summary',
    });

    const gc = h.domains.handlers['groupChats.save']({
      name: 'Launch Squad',
      instructions: 'Coordinate quarterly launch milestones',
      memberBotIds: [botA.id, botB.id],
    }) as Item & { id: string };

    let discoveredFlowNames: string[] = [];
    let discoveredFlowGoal = '';
    h.setModelHandler(async (execution, attemptId) => {
      if (discoveredFlowNames.length === 0) {
        const listed = (await h.domains.callTool(execution, attemptId, 'call-gc-list-flows', 'list_flows', {})) as {
          flows?: Array<{ id: string; name: string }>;
        };
        discoveredFlowNames = (listed.flows ?? []).map((f) => f.name);
        if (listed.flows?.[0]?.id) {
          const detail = (await h.domains.callTool(execution, attemptId, 'call-gc-get-flow', 'get_flow', {
            flowId: listed.flows[0].id,
          })) as { flow?: { goal?: string } };
          discoveredFlowGoal = detail.flow?.goal ?? '';
        }
      }
      return { text: 'Launch telemetry milestone zebra-9942 confirmed.' };
    });

    const sendRes = h.domains.handlers['groupChats.send']({
      groupChatId: gc.id,
      requestId: 'req-gc-1',
      text: 'Please review telemetry milestone zebra-9942',
    }) as { groupSessionId: string; runIds: string[] };
    for (const runId of sendRes.runIds) {
      await h.waitRun(runId);
    }

    assert.ok(discoveredFlowNames.includes('Release Checklist'), 'Group chat must be able to call list_flows');
    assert.equal(discoveredFlowGoal, 'Verify release readiness', 'Group chat must be able to call get_flow');

    // Global FTS5 search should find the group message for owner.
    const ownerSearch = h.domains.handlers['search.global']({
      query: 'zebra-9942',
      limit: 20,
    }) as { items: Array<{ kind: string; groupChatId?: string; path: string }> };
    const gcMsgHit = ownerSearch.items.find((item) => item.kind === 'message' && item.groupChatId === gc.id);
    assert.ok(gcMsgHit, 'search.global must find indexed group_messages via Migration 9 FTS5');
    assert.equal(gcMsgHit!.path, `groups/${gc.id}/${sendRes.groupSessionId}`);

    // Non-owner without group grant must NOT see group_messages hits.
    const viewer = h.aclStore.savePrincipal({ displayName: 'Viewer', preset: 'viewer' });
    const viewerSearch = h.domains.handlers['search.global']({
      query: 'zebra-9942',
      principalId: viewer.id,
      limit: 20,
    }) as { items: Array<{ groupChatId?: string }> };
    assert.equal(
      viewerSearch.items.filter((item) => item.groupChatId === gc.id).length,
      0,
      'Unauthorized principal must not see group chat search hits',
    );
  } finally {
    await h.cleanup();
  }
});

test('flows.handoffToBot supports sessionMode latest, group chat targets, and persists handoff backlinks', async () => {
  const h = makeHarness();
  try {
    const botA = h.domains.handlers['bots.save']({ name: 'Ops Bot', role: 'Ops' }) as Item & { id: string };
    const botB = h.domains.handlers['bots.save']({ name: 'Dev Bot', role: 'Dev' }) as Item & { id: string };
    const gc = h.domains.handlers['groupChats.save']({
      name: 'Incident Room',
      memberBotIds: [botA.id, botB.id],
    }) as Item & { id: string };

    // Create an existing chat session for botA first.
    const initialChat = h.domains.handlers['conversations.send']({
      botId: botA.id,
      requestId: 'req-init-chat',
      text: 'Standing by for alerts',
    }) as { sessionId: string; runId: string };
    await h.waitRun(initialChat.runId);

    const flow = h.domains.handlers['flows.save']({
      name: 'Health Check',
      goal: 'Inspect service health',
      steps: [{ id: 's1', instruction: 'Check status', required: true }],
      output: 'Health report',
    }) as Item & { id: string };

    h.setModelHandler(async () => ({ text: 'All core endpoints healthy (99.98% SLA).' }));
    const flowRun = h.domains.handlers['flows.start']({
      flowId: flow.id,
      requestId: 'req-flow-1',
    }) as { runId: string };
    await h.waitRun(flowRun.runId);

    // 1. Handoff to botA with sessionMode: 'latest' should reuse initialChat.sessionId.
    const botHandoff = h.domains.handlers['flows.handoffToBot']({
      runId: flowRun.runId,
      targetKind: 'bot',
      botId: botA.id,
      sessionMode: 'latest',
      requestId: 'req-ho-1',
    }) as { sessionId: string; runId: string };
    assert.equal(botHandoff.sessionId, initialChat.sessionId);
    await h.waitRun(botHandoff.runId);

    // 2. Handoff to group chat with sessionMode: 'new' must create a distinct new group session.
    const existingGroupSend = h.domains.handlers['groupChats.send']({
      groupChatId: gc.id,
      requestId: 'req-gc-pre-handoff',
      text: 'Existing group discussion',
    }) as { groupSessionId: string; runIds: string[] };
    for (const runId of existingGroupSend.runIds) {
      await h.waitRun(runId);
    }

    const groupHandoff = h.domains.handlers['flows.handoffToBot']({
      runId: flowRun.runId,
      targetKind: 'group',
      groupChatId: gc.id,
      sessionMode: 'new',
      requestId: 'req-ho-2',
    }) as { targetKind: string; groupChatId: string; sessionId: string; runIds?: string[] };
    assert.equal(groupHandoff.targetKind, 'group');
    assert.equal(groupHandoff.groupChatId, gc.id);
    assert.ok(groupHandoff.sessionId);
    assert.notEqual(
      groupHandoff.sessionId,
      existingGroupSend.groupSessionId,
      'sessionMode: new for group handoff must create a new group session instead of reusing the prior one',
    );
    for (const runId of groupHandoff.runIds ?? []) {
      await h.waitRun(runId);
    }

    // Verify backlinks were persisted onto the Flow run.
    const updatedFlowRun = h.runtime.runs.get(flowRun.runId);
    const handoffs = (updatedFlowRun?.result?.handoffs ?? []) as Array<{
      targetKind: string;
      targetId: string;
      sessionId: string;
    }>;
    assert.equal(handoffs.length, 2);
    assert.equal(handoffs[0]!.targetKind, 'bot');
    assert.equal(handoffs[0]!.sessionId, initialChat.sessionId);
    assert.equal(handoffs[1]!.targetKind, 'group');
    assert.equal(handoffs[1]!.targetId, gc.id);
    assert.equal(handoffs[1]!.sessionId, groupHandoff.sessionId);
  } finally {
    await h.cleanup();
  }
});

test('M18 chat_isolated member calling flows.handoffToBot(sessionMode: latest) cannot inject into owner shared sessions', async () => {
  const h = makeHarness();
  try {
    const botA = h.domains.handlers['bots.save']({ name: 'Shared Ops', role: 'Ops' }) as Item & { id: string };
    const botB = h.domains.handlers['bots.save']({ name: 'Shared Dev', role: 'Dev' }) as Item & { id: string };
    const gc = h.domains.handlers['groupChats.save']({
      name: 'Shared Room',
      memberBotIds: [botA.id, botB.id],
    }) as Item & { id: string };
    const flow = h.domains.handlers['flows.save']({
      name: 'Daily Audit',
      goal: 'Audit workspace',
      steps: [{ id: 's1', instruction: 'Inspect', required: true }],
      output: 'Audit report',
    }) as Item & { id: string };

    // Owner creates shared sessions on botA and gc.
    const ownerBotChat = h.domains.handlers['conversations.send']({
      botId: botA.id,
      requestId: 'req-owner-shared-bot',
      text: 'Owner private/shared context',
      visibility: 'shared',
    }) as { sessionId: string; runId: string };
    await h.waitRun(ownerBotChat.runId);

    const ownerGroupChat = h.domains.handlers['groupChats.send']({
      groupChatId: gc.id,
      requestId: 'req-owner-shared-gc',
      text: 'Owner shared group context',
    }) as { groupSessionId: string; runIds: string[] };
    for (const rid of ownerGroupChat.runIds) await h.waitRun(rid);

    const flowRun = h.domains.handlers['flows.start']({
      flowId: flow.id,
      requestId: 'req-flow-m18',
    }) as { runId: string };
    await h.waitRun(flowRun.runId);

    const isolatedMember = h.aclStore.savePrincipal({
      displayName: 'Isolated Member',
      preset: 'family',
      bots: { defaultMode: 'none', grants: { [botA.id]: 'chat_isolated', [botB.id]: 'chat_isolated' } },
      groups: { defaultMode: 'none', grants: { [gc.id]: 'chat_isolated' } },
      flows: { defaultMode: 'none', grants: { [flow.id]: 'run' } },
    });

    const botHandoff = h.domains.handlers['flows.handoffToBot']({
      runId: flowRun.runId,
      targetKind: 'bot',
      botId: botA.id,
      sessionMode: 'latest',
      requestId: 'req-iso-ho-bot',
      origin: { kind: 'remote_mobile', principalId: isolatedMember.id },
    }) as { sessionId: string; runId: string };
    await h.waitRun(botHandoff.runId);
    assert.notEqual(
      botHandoff.sessionId,
      ownerBotChat.sessionId,
      'chat_isolated member must not write into owner shared BOT session',
    );
    const createdBotSess = h.store.get<Session>('bot_sessions', botHandoff.sessionId);
    assert.equal(createdBotSess?.ownerPrincipalId, isolatedMember.id);

    const groupHandoff = h.domains.handlers['flows.handoffToBot']({
      runId: flowRun.runId,
      targetKind: 'group',
      groupChatId: gc.id,
      sessionMode: 'latest',
      requestId: 'req-iso-ho-gc',
      origin: { kind: 'remote_mobile', principalId: isolatedMember.id },
    }) as { sessionId: string; runIds?: string[] };
    for (const rid of groupHandoff.runIds ?? []) await h.waitRun(rid);
    assert.notEqual(
      groupHandoff.sessionId,
      ownerGroupChat.groupSessionId,
      'chat_isolated member must not write into owner shared group session',
    );
    const createdGroupSess = h.store.get<Item & { ownerPrincipalId?: string }>(
      'group_sessions',
      groupHandoff.sessionId,
    );
    assert.equal(createdGroupSess?.ownerPrincipalId, isolatedMember.id);
  } finally {
    await h.cleanup();
  }
});

test('M18 botTasks ACL: fail-closed when parentSessionId is absent, and members can inspect/cancel own delegations only', async () => {
  const h = makeHarness();
  try {
    const parentBot = h.domains.handlers['bots.save']({
      name: 'Coordinator',
      role: 'Delegates work',
      permissionPolicy: 'trusted',
    }) as Item & { id: string };
    const childBot = h.domains.handlers['bots.save']({
      name: 'Specialist',
      role: 'Does specialist work',
      permissionPolicy: 'trusted',
    }) as Item & { id: string; name: string };

    const enforcer = createRemoteAclEnforcer({ store: h.store, aclStore: h.aclStore });
    const memberA = h.aclStore.savePrincipal({
      displayName: 'Member A',
      preset: 'family',
      bots: { defaultMode: 'none', grants: { [parentBot.id]: 'chat_isolated', [childBot.id]: 'chat_isolated' } },
    });
    const memberB = h.aclStore.savePrincipal({
      displayName: 'Member B',
      preset: 'family',
      bots: { defaultMode: 'none', grants: { [parentBot.id]: 'chat_isolated', [childBot.id]: 'chat_isolated' } },
    });

    // 1. Fail-closed check for legacy owner task missing parentSessionId.
    const ownerLegacyTask = h.store.put<AsyncBotTaskRecord>('async_bot_tasks', {
      id: 'task_legacy_owner',
      parentBotId: parentBot.id,
      parentRunId: 'run_missing_legacy',
      targetBotId: childBot.id,
      targetBotName: childBot.name,
      childRunId: 'run_child_missing_legacy',
      requestSummary: 'Owner confidential summary',
      status: 'succeeded',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const filteredList = enforcer.filterRpcResult(memberA, 'botTasks.list', { botId: parentBot.id }, [
      ownerLegacyTask,
    ]) as AsyncBotTaskRecord[];
    assert.equal(filteredList.length, 0, 'botTasks.list must fail-closed when parentSessionId is absent');
    assert.equal(
      enforcer.authorizeRpc(memberA, 'botTasks.cancel', { taskId: ownerLegacyTask.id }).allowed,
      false,
      'botTasks.cancel must fail-closed when parentSessionId is absent and ownership cannot be verified',
    );

    // 2. Member A launches a real async delegation via start_bot_task.
    let memberTaskId = '';
    let memberChildRunId = '';
    h.setModelHandler(async (execution, attemptId) => {
      if (execution.run.request.executor.id === parentBot.id) {
        const res = (await h.domains.callTool(execution, attemptId, 'call-member-async-1', 'start_bot_task', {
          botId: childBot.id,
          request: 'Member A background task',
        })) as { taskId: string; childRunId: string };
        memberTaskId = res.taskId;
        memberChildRunId = res.childRunId;
        return { text: 'Delegated for Member A.' };
      }
      return { text: 'Member A specialist result.' };
    });

    const sentA = h.domains.handlers['conversations.send']({
      botId: parentBot.id,
      requestId: 'req-member-a-del',
      text: 'Delegate this for me',
      origin: { kind: 'remote_mobile', principalId: memberA.id },
    }) as { sessionId: string; runId: string };
    // Non-owner start_bot_task requires approval; approve once it enters waiting_approval.
    const approvalStart = Date.now();
    while (Date.now() - approvalStart < 3000) {
      const pending = (
        h.runtime.handlers['attention.list']({}) as Array<{
          id: string;
          version: number;
          runId: string;
          status: string;
        }>
      ).find((item) => item.runId === sentA.runId && (item.status === 'pending' || item.status === 'waiting'));
      if (pending) {
        h.runtime.handlers['attention.respond']({
          attentionId: pending.id,
          requestId: 'approve-member-a-del',
          expectedVersion: pending.version,
          decision: 'allow',
        });
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    await h.waitRun(sentA.runId);
    await h.waitRun(memberChildRunId);

    // Member A must be allowed to inspect child run and cancel their own delegation.
    assert.equal(
      enforcer.authorizeRpc(memberA, 'runs.get', { runId: memberChildRunId }).allowed,
      true,
      'Member A must be able to view their own delegated child run',
    );
    assert.equal(
      enforcer.authorizeRpc(memberA, 'botTasks.cancel', { taskId: memberTaskId }).allowed,
      true,
      'Member A must be able to cancel their own background delegation',
    );

    // Member B must NOT be allowed to inspect or cancel Member A's delegation.
    assert.equal(
      enforcer.authorizeRpc(memberB, 'runs.get', { runId: memberChildRunId }).allowed,
      false,
      'Member B must not view Member A delegated child run',
    );
    assert.equal(
      enforcer.authorizeRpc(memberB, 'botTasks.cancel', { taskId: memberTaskId }).allowed,
      false,
      'Member B must not cancel Member A background delegation',
    );
  } finally {
    await h.cleanup();
  }
});

test('bots.deletePreview and bots.delete preserve legacy BOT-owned Flow schedules by migrating owner to Flow', async () => {
  const h = makeHarness();
  try {
    const bot = h.domains.handlers['bots.save']({ name: 'Old Creator Bot', role: 'Helper' }) as Item & {
      id: string;
      version: number;
    };
    const flow = h.domains.handlers['flows.save']({
      name: 'Morning Flow',
      goal: 'Run morning check',
      steps: [{ id: 's1', instruction: 'Check', required: true }],
      output: 'Summary',
    }) as Item & { id: string };

    // Seed a legacy schedule where owner was the BOT but mode/targetId points to the Flow.
    h.store.put('schedules', {
      id: 'sched_legacy_bot_owned_flow',
      version: 1,
      name: 'Legacy Flow Schedule',
      owner: { kind: 'bot', id: bot.id },
      mode: 'flow',
      targetId: flow.id,
      frequency: 'daily',
      time: '09:00',
      timeZone: 'UTC',
      enabled: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const preview = h.domains.handlers['bots.deletePreview']({ botId: bot.id }) as { scheduleCount: number };
    assert.equal(preview.scheduleCount, 0, 'deletePreview must not count Flow schedules owned by legacy BOT');

    h.domains.handlers['bots.delete']({
      botId: bot.id,
      expectedVersion: bot.version,
      confirmName: 'Old Creator Bot',
    });

    const migrated = h.store.get<
      Item & { owner?: { kind: string; id: string }; createdBy?: { kind: string; id: string } }
    >('schedules', 'sched_legacy_bot_owned_flow');
    assert.ok(migrated, 'Legacy BOT-owned Flow schedule must not be deleted when BOT is deleted');
    assert.deepEqual(migrated?.owner, { kind: 'flow', id: flow.id });
    assert.deepEqual(migrated?.createdBy, { kind: 'bot', id: bot.id });
  } finally {
    await h.cleanup();
  }
});
