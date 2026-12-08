import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  encodeBase64Url,
  openPushNotification,
  type ProactiveConfigPublic,
  type UnifiedInboxItem,
} from '@tidehand/remote-protocol';
import { nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import type { FlowEdge, FlowGraphStep } from '../../shared/flow-graph';
import type {
  Data,
  Execution,
  ExecutionResult,
  Item,
  Models,
  PreparedRun,
  Run,
  SteerDeliveryResult,
} from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { computeHarnessSessionKey } from '../context/session-keys';
import { createRemoteAclStore, OWNER_PRINCIPAL_ID } from '../remote/acl';
import { REMOTE_DEVICES_TABLE } from '../remote/devices';
import { SYNC_AND_OPEN_HANDLERS } from '../remote/gateway-handlers/sync-and-open';
import type { GatewayNativeActionContext } from '../remote/gateway-handlers/types';
import { createRemotePushService, REMOTE_PUSH_TABLE } from '../remote/push';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createBots, type Message, type Session } from './bots';
import { resolveLatestSettledSessionTokens } from './bots/session-context-usage';
import { recordAutoCompactionFailure, readCompactionGuard } from './compaction-guard';
import { collectActiveEntityRuns } from './entity-list-enrichment';
import {
  buildStepContext,
  executeStepNode,
  MAX_STEP_OUTPUT_CHARS,
  type StepRuntimeEntry,
} from './flow-dag-step-executor';
import { evaluateStageAFastPath } from './flow-retrospective-gate';
import { createFlowRetrospective } from './flow-retrospective';
import type { Flow } from './flows';
import { collectGroupAndScheduleRunFailures } from './inbox-group-and-flow-failures';
import { runsAndFailuresSourceProvider } from './inbox-sources';
import type { InboxSourceContext } from './inbox-types';
import { createDomains } from './index';
import { mcpAuthRequiredSourceProvider } from './mcp-auth-inbox-source';
import { createSkills } from './skills';
import { createToolResultCache } from './tool-result-cache';
import { clearWorkspaceSkillCache, discoverLocalSkills, discoverWorkspaceSkills } from './skill-files';
import { TOOL_CALL_NAME, TOOL_DESCRIBE_NAME } from './tool-registry';
import { executeWorkspaceWrite } from './workspace/write-ops';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeFakeModels(
  executeImpl: (execution: Execution) => Promise<ExecutionResult>,
  steerImpl?: (
    runId: string,
    msg: { role: 'user'; content: string },
  ) => Promise<'steered' | 'unsupported' | 'no_active_turn'>,
): Models {
  return {
    handlers: {},
    async execute(execution: Execution) {
      const attemptId = execution.attempt({ kind: 'fake' });
      execution.phase(attemptId, 'accepted');
      return executeImpl(execution);
    },
    ...(steerImpl ? { steer: steerImpl } : {}),
    steerCapability: () => (steerImpl ? 'native' : 'queue-only'),
  };
}

test('R8-P1-2: deleteMessage, rewindCommit, and editAndResend stamp historyResetAt, clear harness_sessions, and reset compaction failures', async () => {
  const dir = makeTempDir('tidehand-r8-p1-2-');
  const store = openWorkspace(dir);
  let clock = 1_700_000_000_000;
  const runtime = createRuntime(store, () => clock);
  const bots = createBots(
    store,
    runtime.runs,
    () => ({ items: [], essentialItems: [], epoch: 1, searchableCount: 0 }),
    () => {},
    undefined,
    { dataRoot: dir, now: () => clock },
  );

  try {
    const bot = bots.handlers['bots.save']!({ name: 'Context Bot', role: 'Helpful assistant' }) as { id: string };
    const session = bots.handlers['conversations.create']!({ botId: bot.id, title: 'Reset test' }) as Session;
    const harnessKey = computeHarnessSessionKey(bot.id, session.id);

    const seedState = (runId: string, endedAt: number, tokens: number) => {
      store.put<Run>(STORE_TABLES.runs, {
        id: runId,
        request: {
          requestId: `req-${runId}`,
          trigger: 'bot_message',
          executor: { kind: 'bot', id: bot.id },
          target: { sessionId: session.id },
          input: { text: 'hello' },
        },
        status: 'succeeded',
        lastSeq: 1,
        createdAt: endedAt - 100,
        endedAt,
        text: 'ok',
        usage: { contextTokens: tokens, inputTokens: tokens, outputTokens: 100 },
      });
      store.put(STORE_TABLES.harness_sessions, {
        id: harnessKey,
        handle: `handle-${runId}`,
        connectionId: 'conn-1',
        updatedAt: endedAt,
      });
      recordAutoCompactionFailure(store, session.id);
      recordAutoCompactionFailure(store, session.id);
    };

    const seedMessages = (baseSeq: number) => {
      const u1: Message = {
        id: `m-u1-${baseSeq}`,
        botId: bot.id,
        sessionId: session.id,
        seq: baseSeq,
        role: 'user',
        text: 'first question',
        createdAt: clock - 500,
      };
      const a1: Message = {
        id: `m-a1-${baseSeq}`,
        botId: bot.id,
        sessionId: session.id,
        seq: baseSeq + 1,
        role: 'assistant',
        text: 'first answer',
        userMessageId: u1.id,
        completedSeq: 1,
        createdAt: clock - 400,
      };
      store.put(STORE_TABLES.messages, u1);
      store.put(STORE_TABLES.messages, a1);
      const current = store.get<Session>(STORE_TABLES.bot_sessions, session.id)!;
      store.put<Session>(STORE_TABLES.bot_sessions, {
        ...current,
        nextSeq: baseSeq + 2,
        completedSeq: 1,
      });
      return { u1, a1 };
    };

    // 1. conversations.deleteMessage
    const msgs1 = seedMessages(1);
    seedState('run-before-del', clock - 1_000, 92_000);
    assert.equal(resolveLatestSettledSessionTokens(store, bot.id, session.id), 92_000);
    assert.ok(store.get(STORE_TABLES.harness_sessions, harnessKey));
    assert.equal(readCompactionGuard(store, session.id).failedCompactions, 2);

    bots.handlers['conversations.deleteMessage']!({
      botId: bot.id,
      sessionId: session.id,
      messageId: msgs1.a1.id,
    });
    const afterDel = store.get<Session>(STORE_TABLES.bot_sessions, session.id)!;
    assert.equal(afterDel.historyResetAt, clock);
    assert.equal(resolveLatestSettledSessionTokens(store, bot.id, session.id), undefined);
    assert.equal(store.get(STORE_TABLES.harness_sessions, harnessKey), undefined);
    assert.equal(readCompactionGuard(store, session.id).failedCompactions, 0);

    // Newer run settled after historyResetAt is picked up again
    clock += 5_000;
    seedState('run-after-del', clock, 24_000);
    assert.equal(resolveLatestSettledSessionTokens(store, bot.id, session.id), 24_000);

    // 2. conversations.rewindCommit
    clock += 5_000;
    const msgs2 = seedMessages(10);
    await bots.handlers['conversations.rewindCommit']!({
      botId: bot.id,
      sessionId: session.id,
      targetMessageId: msgs2.u1.id,
      restoreFiles: false,
    });
    const afterRewind = store.get<Session>(STORE_TABLES.bot_sessions, session.id)!;
    assert.equal(afterRewind.historyResetAt, clock);
    assert.equal(resolveLatestSettledSessionTokens(store, bot.id, session.id), undefined);
    assert.equal(store.get(STORE_TABLES.harness_sessions, harnessKey), undefined);
    assert.equal(readCompactionGuard(store, session.id).failedCompactions, 0);

    // 3. conversations.editAndResend
    clock += 5_000;
    const msgs3 = seedMessages(20);
    seedState('run-before-edit', clock - 1_000, 77_000);
    assert.equal(resolveLatestSettledSessionTokens(store, bot.id, session.id), 77_000);
    bots.handlers['conversations.editAndResend']!({
      botId: bot.id,
      sessionId: session.id,
      messageId: msgs3.u1.id,
      requestId: 'edit-req-1',
      text: 'edited prompt',
    });
    const afterEdit = store.get<Session>(STORE_TABLES.bot_sessions, session.id)!;
    assert.equal(afterEdit.historyResetAt, clock);
    assert.equal(resolveLatestSettledSessionTokens(store, bot.id, session.id), undefined);
    assert.equal(store.get(STORE_TABLES.harness_sessions, harnessKey), undefined);
    assert.equal(readCompactionGuard(store, session.id).failedCompactions, 0);
  } finally {
    bots.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R8-P1-3: appendSystemChatNotice writes at session.nextSeq and increments nextSeq without off-by-one collision', async () => {
  const dir = makeTempDir('tidehand-r8-p1-3-');
  const store = openWorkspace(dir);
  const clock = Date.parse('2026-12-08T10:00:00Z');
  const runtime = createRuntime(store, () => clock);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir, now: () => clock });
  domains.bindRuntimePorts?.({
    getGlobalQuietHours: () => ({ enabled: false, start: '22:30', end: '08:00', timeZone: 'UTC', allowUrgent: true }),
  });
  runtime.configure(
    domains,
    makeFakeModels(async () => ({ text: 'ok' })),
  );
  runtime.resume();

  try {
    const bot = domains.handlers['bots.save']!({ name: 'Budget Bot', role: 'Monitors tasks' }) as { id: string };
    const session = domains.handlers['conversations.create']!({ botId: bot.id, title: 'Main' }) as Session;

    // Seed 2 prior messages so nextSeq === 3
    store.put<Message>(STORE_TABLES.messages, {
      id: 'm1',
      botId: bot.id,
      sessionId: session.id,
      seq: 1,
      role: 'user',
      text: 'Hi',
      createdAt: clock - 10_000,
    });
    store.put<Message>(STORE_TABLES.messages, {
      id: 'm2',
      botId: bot.id,
      sessionId: session.id,
      seq: 2,
      role: 'assistant',
      text: 'Hello',
      createdAt: clock - 9_000,
    });
    store.put<Session>(STORE_TABLES.bot_sessions, {
      ...session,
      nextSeq: 3,
      completedSeq: 1,
      updatedAt: clock - 9_000,
    });

    const cfg0 = domains.handlers['proactive.getConfig']!({ botId: bot.id }) as ProactiveConfigPublic;
    domains.handlers['proactive.saveConfig']!({
      botId: bot.id,
      expectedVersion: cfg0.version,
      enabled: true,
      dailyTokenBudget: 10_000,
      checklistItems: [{ text: 'Watch build', enabled: true }],
    });

    // Set nextCheckAt due and user message older than cooldown so tick() triggers automatic budget check
    const cfg1 = store.get<Item>(STORE_TABLES.proactive_configs, bot.id)!;
    store.put(STORE_TABLES.proactive_configs, {
      ...cfg1,
      nextCheckAt: clock - 1_000,
      chatCooldownMinutes: 0,
    });

    // Exhaust today's proactive token budget via audit log
    store.put('proactive_audit_logs', {
      id: 'audit-budget-1',
      botId: bot.id,
      triggerKind: 'heartbeat',
      sourceLabel: 'Initiative',
      outcome: 'silent',
      toolsUsed: [],
      dataSources: [],
      tokensUsed: 15_000,
      createdAt: clock - 1_000,
    });

    // Tick hits budget pause and calls appendSystemChatNotice
    domains.tick?.(clock);

    const notices = store
      .list<Message>(STORE_TABLES.messages)
      .filter((m) => m.sessionId === session.id && m.trigger?.kind === 'proactive_notice');
    assert.equal(notices.length, 1);
    assert.equal(notices[0]!.seq, 3, 'notice must occupy session.nextSeq (3)');

    const updatedSession = store.get<Session>(STORE_TABLES.bot_sessions, session.id)!;
    assert.equal(updatedSession.nextSeq, 4, 'session.nextSeq must advance to 4');

    // Sending a normal message next must get seq 4 (no collision with seq 3)
    const sent = domains.handlers['conversations.send']!({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'after-notice-1',
      text: 'Follow up',
    }) as { messageId: string; runId: string };
    await runtime.runs.wait(sent.runId);

    const userMsg = store.get<Message>(STORE_TABLES.messages, sent.messageId)!;
    assert.equal(userMsg.seq, 4);
    const seqs = store
      .list<Message>(STORE_TABLES.messages)
      .filter((m) => m.sessionId === session.id)
      .map((m) => m.seq)
      .sort((a, b) => a - b);
    assert.equal(new Set(seqs).size, seqs.length, 'message seq values must be strictly unique');
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R8-P1-4: heartbeat_bootstrap/loop_capture use isolated targets, live steer rejects non-interactive/silent runs, and UI/inbox feeds filter reflection runs', async () => {
  const dir = makeTempDir('tidehand-r8-p1-4-');
  const store = openWorkspace(dir);
  let clock = Date.parse('2026-12-08T10:00:00Z');
  const runtime = createRuntime(store, () => clock);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir, now: () => clock });

  const steerCalls: string[] = [];
  let releaseHold: (() => void) | undefined;
  let holdActiveRun = false;

  runtime.configure(
    domains,
    makeFakeModels(
      async (execution) => {
        if (execution.run.request.origin?.kind === 'heartbeat_bootstrap') {
          return {
            text: JSON.stringify({
              focusItems: [{ text: 'Track release blockers' }],
              openLoops: [],
              innerNote: 'Bootstrapped',
            }),
          };
        }
        if (execution.run.request.origin?.kind === 'loop_capture') {
          return {
            text: JSON.stringify({
              add: [{ title: 'Follow up on invoice', context: 'User asked to check invoice', revisitHours: 6 }],
              resolve: [],
              summary: 'Captured 1 loop',
            }),
          };
        }
        if (holdActiveRun) {
          await new Promise<void>((resolve) => {
            releaseHold = resolve;
          });
        }
        return { text: 'Done.' };
      },
      async (runId) => {
        steerCalls.push(runId);
        return 'steered';
      },
    ),
  );
  runtime.resume();

  try {
    const bot = domains.handlers['bots.save']!({ name: 'Reflect Bot', role: 'Ops helper' }) as { id: string };
    const session = domains.handlers['conversations.create']!({ botId: bot.id, title: 'Chat' }) as Session;

    // 1. Bootstrap uses isolated target (no target.sessionId) and still prepares & settles cleanly
    const cfg0 = domains.handlers['proactive.getConfig']!({ botId: bot.id }) as ProactiveConfigPublic;
    domains.handlers['proactive.saveConfig']!({
      botId: bot.id,
      expectedVersion: cfg0.version,
      enabled: true,
    });
    const bootRun = await new Promise<Run>((resolve, reject) => {
      const deadline = Date.now() + 5_000;
      const poll = () => {
        const hit = store.list<Run>(STORE_TABLES.runs).find((r) => r.request.origin?.kind === 'heartbeat_bootstrap');
        if (hit && hit.status === 'succeeded') return resolve(hit);
        if (Date.now() > deadline) return reject(new Error('timeout waiting for bootstrap run'));
        setTimeout(poll, 20);
      };
      poll();
    });
    assert.equal(bootRun.request.target.sessionId, undefined);
    assert.ok(bootRun.request.target.reviewId?.startsWith(`proactive:heartbeat_bootstrap:${bot.id}`));
    assert.equal(bootRun.request.input?.sessionId, session.id);

    // 2. Loop capture uses isolated target and settles open loop with sourceSessionId
    const chatTurn = domains.handlers['conversations.send']!({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'chat-for-loop-1',
      text: 'Remind me to check the invoice later.',
    }) as { runId: string };
    await runtime.runs.wait(chatTurn.runId);
    clock += 12 * 60_000;
    domains.tick?.(clock);
    const loopRun = await new Promise<Run>((resolve, reject) => {
      const deadline = Date.now() + 5_000;
      const poll = () => {
        const hit = store.list<Run>(STORE_TABLES.runs).find((r) => r.request.origin?.kind === 'loop_capture');
        if (hit && hit.status === 'succeeded') return resolve(hit);
        if (Date.now() > deadline) return reject(new Error('timeout waiting for loop_capture run'));
        setTimeout(poll, 20);
      };
      poll();
    });
    assert.equal(loopRun.request.target.sessionId, undefined);
    assert.ok(loopRun.request.target.reviewId?.startsWith(`proactive:loop_capture:${bot.id}`));
    assert.equal(loopRun.request.input?.sessionId, session.id);
    const afterCfg = domains.handlers['proactive.getConfig']!({ botId: bot.id }) as ProactiveConfigPublic;
    assert.equal(
      afterCfg.openLoops?.some((l) => l.title === 'Follow up on invoice'),
      true,
    );

    // 3. Live steer guard: active silentByDefault bot_message must NOT accept models.steer
    holdActiveRun = true;
    const silentRun = runtime.runs.start({
      requestId: `silent-active:${Date.now()}`,
      trigger: 'bot_message',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: session.id },
      input: { text: 'silent channel turn', silentByDefault: true },
    });
    await new Promise<void>((resolve) => {
      const waitRunning = () => {
        if (runtime.runs.get(silentRun.id)?.status === 'running') return resolve();
        setTimeout(waitRunning, 10);
      };
      waitRunning();
    });

    const steerRes = (await runtime.handlers['runs.steerActive']!({
      botId: bot.id,
      sessionId: session.id,
      requestId: 'steer-blocked-1',
      text: 'Please prioritize this',
    })) as SteerDeliveryResult;
    assert.equal(steerRes.delivery, 'queued');
    assert.equal(steerRes.reason, 'INPUT_BOUNDARY_BUSY');
    assert.equal(steerCalls.length, 0, 'models.steer must not be invoked on silentByDefault run');

    const promoteRes = (await runtime.handlers['runs.promoteQueuedToSteer']!({
      runId: steerRes.runId,
    })) as SteerDeliveryResult;
    assert.equal(promoteRes.delivery, 'queued');
    assert.equal(promoteRes.reason, 'INPUT_BOUNDARY_BUSY');
    assert.equal(steerCalls.length, 0, 'promoteQueuedToSteer must not call models.steer on silentByDefault run');

    holdActiveRun = false;
    releaseHold?.();
    await runtime.runs.wait(silentRun.id);
    await runtime.runs.wait(steerRes.runId);

    // 4. Defense-in-depth filtering even if a legacy reflection run carries target.sessionId
    const legacyFailedReflection: Run = {
      id: 'legacy-reflect-fail',
      request: {
        requestId: 'legacy-reflect-fail-req',
        trigger: 'proactive',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: session.id },
        origin: { kind: 'heartbeat_bootstrap' },
      },
      status: 'failed',
      error: 'Legacy bootstrap failed',
      lastSeq: 1,
      createdAt: clock + 50_000,
      endedAt: clock + 50_100,
      text: '',
    };
    const legacyActiveReflection: Run = {
      id: 'legacy-reflect-active',
      request: {
        requestId: 'legacy-reflect-active-req',
        trigger: 'proactive',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: session.id },
        origin: { kind: 'loop_capture' },
      },
      status: 'running',
      lastSeq: 1,
      createdAt: clock + 60_000,
      text: '',
    };
    store.put(STORE_TABLES.runs, legacyFailedReflection);
    store.put(STORE_TABLES.runs, legacyActiveReflection);

    const convList = domains.handlers['conversations.list']!({ botId: bot.id }) as Array<{
      id: string;
      runtimeSummary?: { state: string };
    }>;
    const convRow = convList.find((s) => s.id === session.id);
    assert.notEqual(convRow?.runtimeSummary?.state, 'error');
    assert.notEqual(convRow?.runtimeSummary?.state, 'running');

    const inboxCtx: InboxSourceContext = {
      store,
      principalId: OWNER_PRINCIPAL_ID,
      nowMs: clock + 70_000,
      adapters: {},
      botNames: new Map([[bot.id, 'Reflect Bot']]),
      flowNames: new Map(),
      groupNames: new Map(),
      activeBotIds: new Set([bot.id]),
      activeFlowIds: new Set(),
      activeGroupIds: new Set(),
      browserHandoffProfiles: new Set(),
    };
    const inboxItems = runsAndFailuresSourceProvider.collect(inboxCtx);
    assert.equal(
      inboxItems.some((item) => item.payload.runId === legacyFailedReflection.id),
      false,
      'inbox must exclude internal proactive reflection failures',
    );

    const activeEntityRuns = collectActiveEntityRuns(store);
    assert.equal(
      activeEntityRuns.some((r) => r.runId === legacyActiveReflection.id),
      false,
      'collectActiveEntityRuns must exclude internal proactive reflection runs',
    );

    const aclStore = createRemoteAclStore(store);
    const ownerPolicy = aclStore.resolvePolicy(OWNER_PRINCIPAL_ID);
    const fakeGatewayCtx = {
      store,
      aclEnforcer: { filterRpcResult: (_p: unknown, _a: string, _i: unknown, v: unknown) => v },
      eventBus: { flushDeviceRunDeltas: () => {}, subscribeIfRoom: () => {} },
      buildAuthoritativeOrigin: () => ({ principalId: OWNER_PRINCIPAL_ID }),
      buildEnrichedHostSummary: () => ({}),
      computePayloadEtag: () => 'etag-1',
      getSyncRevision: () => 2,
      negotiatedCapabilities: () => new Set<string>(),
      invokeHostAction: async (action: string, payload: Data) => {
        if (action === 'runs.list') {
          return { ok: true as const, value: [legacyFailedReflection, legacyActiveReflection] };
        }
        const handler = domains.handlers[action];
        if (!handler) return { ok: false as const, error: { code: 'NOT_FOUND' } };
        return { ok: true as const, value: await handler(payload) };
      },
    } as unknown as GatewayNativeActionContext;

    const openBotRes = await SYNC_AND_OPEN_HANDLERS['conversations.openBot']!(
      fakeGatewayCtx,
      { botId: bot.id, sessionId: session.id },
      { deviceId: 'dev-1' } as never,
      ownerPolicy,
      'conversations.openBot',
    );
    assert.ok(openBotRes?.ok);
    const openBotVal = openBotRes.value as { activeRuns: Run[]; latestFailedRun: Run | null };
    assert.equal(openBotVal.activeRuns.length, 0);
    assert.equal(openBotVal.latestFailedRun, null);

    const syncRes = await SYNC_AND_OPEN_HANDLERS['remote.syncSnapshot']!(
      fakeGatewayCtx,
      {},
      { deviceId: 'dev-1' } as never,
      ownerPolicy,
      'remote.syncSnapshot',
    );
    assert.ok(syncRes?.ok);
    const syncVal = syncRes.value as { activeEntityRuns: Array<{ runId: string }> };
    assert.equal(
      syncVal.activeEntityRuns.some((r) => r.runId === legacyActiveReflection.id),
      false,
    );
  } finally {
    holdActiveRun = false;
    releaseHold?.();
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R8-P1-5 & R8-P2-6: conversations.delete clears stepNotes, DAG buffers interim notes on retry/silentWhenNoUpdate, and Join fairly budgets branches', async () => {
  const dir = makeTempDir('tidehand-r8-p1-5-');
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const bots = createBots(
    store,
    runtime.runs,
    () => ({ items: [], essentialItems: [], epoch: 1, searchableCount: 0 }),
    () => {},
    undefined,
    { dataRoot: dir },
  );

  try {
    // 1. conversations.delete clears stepNotes
    const bot = bots.handlers['bots.save']!({ name: 'Delete Bot', role: 'Helper' }) as { id: string };
    const session = bots.handlers['conversations.create']!({ botId: bot.id, title: 'To delete' }) as Session;
    store.put<Run>(STORE_TABLES.runs, {
      id: 'run-with-notes',
      request: {
        requestId: 'req-notes',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: session.id },
        input: { text: 'sensitive' },
      },
      status: 'succeeded',
      lastSeq: 1,
      createdAt: 1000,
      endedAt: 2000,
      text: 'final',
      stepNotes: [{ id: 'n1', text: 'sensitive intermediate note', createdAt: 1500, afterStepCount: 0 }],
    });
    bots.handlers['conversations.delete']!({
      botId: bot.id,
      sessionId: session.id,
      expectedVersion: session.version,
      confirmed: true,
    });
    const redacted = store.get<Run>(STORE_TABLES.runs, 'run-with-notes')!;
    assert.equal(redacted.text, '');
    assert.equal(redacted.stepNotes, undefined);

    // 2. Flow DAG Join fair per-branch budget & safe UTF-16 slicing
    const joinStep: FlowGraphStep = {
      id: 'join',
      title: 'Join',
      kind: 'instruction',
      instruction: 'Combine inputs',
      required: true,
    };
    const edges: FlowEdge[] = [
      { id: 'e1', from: 'branchA', to: 'join' },
      { id: 'e2', from: 'branchB', to: 'join' },
    ];
    const incomingAll = new Map<string, readonly FlowEdge[]>([['join', edges]]);
    const branchAText = '😀'.repeat(18_000); // 36,000 UTF-16 code units (surrogate pairs)
    const branchBText = 'CRITICAL_BRANCH_B_SIGNAL_PAYLOAD';
    const entries = new Map<string, StepRuntimeEntry>([
      [
        'branchA',
        { state: { status: 'succeeded', required: true, output: branchAText, iteration: 1 }, seq: 1, iterations: 1 },
      ],
      [
        'branchB',
        { state: { status: 'succeeded', required: true, output: branchBText, iteration: 1 }, seq: 2, iterations: 1 },
      ],
    ]);
    const built = buildStepContext(joinStep, edges, incomingAll, new Set(), entries, {});
    assert.ok(built.upstreamText.length <= MAX_STEP_OUTPUT_CHARS);
    assert.ok(built.upstreamText.includes('[Input from step "branchA"]'));
    assert.ok(built.upstreamText.includes('... [truncated '));
    assert.ok(built.upstreamText.includes('[Input from step "branchB"]'));
    assert.ok(built.upstreamText.includes(branchBText), 'Branch B must never be starved by oversized Branch A');
    // Verify no lone surrogate at the end
    const lastCode = built.upstreamText.charCodeAt(built.upstreamText.length - 1);
    assert.equal(lastCode >= 0xd800 && lastCode <= 0xdbff, false);

    // 3. Flow DAG archiveInterimText buffering under requiresAnswerValidation
    const archivedNotes: string[] = [];
    const basePrepared: PreparedRun = {
      messages: [{ role: 'system', content: 'sys' }],
      sessionMode: 'new_ephemeral',
      tools: [],
      metadata: {},
    };
    const baseExecution: Execution = {
      run: {
        id: 'dag-run-1',
        request: {
          requestId: 'dag-req-1',
          trigger: 'flow_manual',
          executor: { kind: 'flow', id: 'flow-1' },
          target: { flowId: 'flow-1' },
        },
        status: 'running',
        lastSeq: 1,
        createdAt: 1000,
        text: '',
      },
      prepared: basePrepared,
      attempt: () => 'att-1',
      delta: () => {},
      archiveInterimText: (txt) => {
        if (txt) archivedNotes.push(txt);
      },
      callTool: async () => ({}),
      ask: async () => ({ decision: 'allow' }),
      recordStep: () => {},
      phase: () => {},
      signal: new AbortController().signal,
    };

    const typedStep: FlowGraphStep = {
      id: 'typed',
      title: 'Typed',
      kind: 'instruction',
      instruction: 'Return count',
      required: true,
      answerSpec: 'count: number',
    };
    let attempt = 0;
    const typedOutcome = await executeStepNode({
      store,
      step: typedStep,
      iteration: 1,
      incomingEdges: [],
      incomingAll: new Map(),
      outgoingEdges: [],
      loopEdgeIds: new Set(),
      entries: new Map(),
      flowInput: {},
      flowAttachments: undefined,
      execution: baseExecution,
      executeModelStep: async (subExec) => {
        attempt += 1;
        if (attempt === 1) {
          subExec.archiveInterimText?.('Rejected draft 0 note');
          return { text: 'not valid json' };
        }
        subExec.archiveInterimText?.('Accepted draft 1 note');
        return { text: '{"count": 42}' };
      },
      onDirectModelUsage: () => {},
      onWaitingApproval: () => {},
    });
    assert.equal(typedOutcome.status, 'succeeded');
    assert.deepEqual(archivedNotes, ['Accepted draft 1 note']);

    // 4. Flow DAG archiveInterimText buffering under silentWhenNoUpdate
    archivedNotes.length = 0;
    const quietExecution: Execution = {
      ...baseExecution,
      prepared: { ...basePrepared, metadata: { silentWhenNoUpdate: true } },
    };
    const quietStep: FlowGraphStep = {
      id: 'quiet',
      title: 'Quiet Check',
      kind: 'instruction',
      instruction: 'Check for changes',
      required: true,
    };
    const noUpdateOutcome = await executeStepNode({
      store,
      step: quietStep,
      iteration: 1,
      incomingEdges: [],
      incomingAll: new Map(),
      outgoingEdges: [],
      loopEdgeIds: new Set(),
      entries: new Map(),
      flowInput: {},
      flowAttachments: undefined,
      execution: quietExecution,
      executeModelStep: async (subExec) => {
        subExec.archiveInterimText?.('Checking silently...');
        return { text: '[[no-update]]' };
      },
      onDirectModelUsage: () => {},
      onWaitingApproval: () => {},
    });
    assert.equal(noUpdateOutcome.status, 'succeeded');
    assert.deepEqual(archivedNotes, [], 'silentWhenNoUpdate [[no-update]] step must not emit interim notes');

    const updateOutcome = await executeStepNode({
      store,
      step: quietStep,
      iteration: 1,
      incomingEdges: [],
      incomingAll: new Map(),
      outgoingEdges: [],
      loopEdgeIds: new Set(),
      entries: new Map(),
      flowInput: {},
      flowAttachments: undefined,
      execution: quietExecution,
      executeModelStep: async (subExec) => {
        subExec.archiveInterimText?.('Found an important change');
        return { text: 'Alert: service degraded' };
      },
      onDirectModelUsage: () => {},
      onWaitingApproval: () => {},
    });
    assert.equal(updateOutcome.status, 'succeeded');
    assert.deepEqual(archivedNotes, ['Found an important change']);
  } finally {
    bots.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R8-P1-7: Group Chat multi-BOT round failures surface per-BOT attributed inbox items and session hasRecentError', async () => {
  const dir = makeTempDir('tidehand-r8-p1-7-');
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });

  try {
    const botA = domains.handlers['bots.save']!({ name: 'Atlas', role: 'Analyst' }) as { id: string };
    const botB = domains.handlers['bots.save']!({ name: 'Beacon', role: 'Reviewer' }) as { id: string };
    const botC = domains.handlers['bots.save']!({ name: 'Cipher', role: 'Coder' }) as { id: string };
    const group = domains.handlers['groupChats.save']!({
      name: 'Release Room',
      memberBotIds: [botA.id, botB.id, botC.id],
    }) as { id: string };
    const groupSess = domains.handlers['groupChats.sessions.create']!({
      groupChatId: group.id,
      title: 'Round check',
    }) as { id: string };

    // Latest round: botA failed (with switch_offer), botB interrupted, botC succeeded LATER!
    const runA: Run = {
      id: 'grun-a',
      request: {
        requestId: 'greq-a',
        trigger: 'group_message',
        executor: { kind: 'bot', id: botA.id },
        target: { groupChatId: group.id, groupSessionId: groupSess.id, groupRoundId: 'round-2' },
      },
      status: 'failed',
      error: 'Rate limited',
      switchOffer: {
        routeId: 'route-1',
        routeName: 'Fast',
        reason: 'Quota exceeded',
        candidate: {
          connectionId: 'c1',
          connectionName: 'Conn',
          modelId: 'm2',
          modelName: 'Backup Model',
          harness: 'pi',
          selection: { kind: 'direct', connectionId: 'c1', modelId: 'm2' },
          crossConnection: false,
          requiresHandoff: false,
        },
      },
      lastSeq: 1,
      createdAt: 2_000,
      endedAt: 2_100,
      text: '',
    };
    const runB: Run = {
      id: 'grun-b',
      request: {
        requestId: 'greq-b',
        trigger: 'group_message',
        executor: { kind: 'bot', id: botB.id },
        target: { groupChatId: group.id, groupSessionId: groupSess.id, groupRoundId: 'round-2' },
      },
      status: 'interrupted',
      error: 'Host restarted mid-turn',
      lastSeq: 1,
      createdAt: 2_050,
      endedAt: 2_150,
      text: '',
    };
    const runC: Run = {
      id: 'grun-c',
      request: {
        requestId: 'greq-c',
        trigger: 'group_message',
        executor: { kind: 'bot', id: botC.id },
        target: { groupChatId: group.id, groupSessionId: groupSess.id, groupRoundId: 'round-2' },
      },
      status: 'succeeded',
      lastSeq: 1,
      createdAt: 2_200,
      endedAt: 2_300,
      text: 'All good from Cipher',
    };
    store.put(STORE_TABLES.runs, runA);
    store.put(STORE_TABLES.runs, runB);
    store.put(STORE_TABLES.runs, runC);

    const ctx: InboxSourceContext = {
      store,
      principalId: OWNER_PRINCIPAL_ID,
      nowMs: 5_000,
      adapters: {},
      botNames: new Map([
        [botA.id, 'Atlas'],
        [botB.id, 'Beacon'],
        [botC.id, 'Cipher'],
      ]),
      flowNames: new Map(),
      groupNames: new Map([[group.id, 'Release Room']]),
      activeBotIds: new Set([botA.id, botB.id, botC.id]),
      activeFlowIds: new Set(),
      activeGroupIds: new Set([group.id]),
      browserHandoffProfiles: new Set(),
    };
    const items: UnifiedInboxItem[] = collectGroupAndScheduleRunFailures(ctx, [runA, runB, runC]);
    assert.equal(items.length, 2, 'Both failing/interrupted member BOTs in the latest round must surface');

    const switchItem = items.find((i) => i.kind === 'switch_offer');
    assert.ok(switchItem);
    assert.equal(switchItem.payload.botId, botA.id);
    assert.ok(switchItem.summary.startsWith('Atlas: '));

    const interruptedItem = items.find((i) => i.kind === 'failed_bot_turn');
    assert.ok(interruptedItem);
    assert.equal(interruptedItem.payload.botId, botB.id);
    assert.ok(interruptedItem.summary.startsWith('Beacon: '));
    assert.equal(interruptedItem.id, `failed_bot_turn:group:${groupSess.id}:${botB.id}`);

    // groupChats.sessions.list must report error state even though botC succeeded later
    const sessionsList = domains.handlers['groupChats.sessions.list']!({ groupChatId: group.id }) as Array<{
      id: string;
      runtimeSummary?: { state: string; lastError?: string };
    }>;
    const listed = sessionsList.find((s) => s.id === groupSess.id);
    assert.equal(listed?.runtimeSummary?.state, 'error');
    assert.ok(listed?.runtimeSummary?.lastError);

    // Also verify interrupted-only round (no 'failed', only 'interrupted' + 'succeeded') sets state === 'error'
    store.put(STORE_TABLES.runs, { ...runA, status: 'succeeded', error: undefined, switchOffer: undefined });
    const sessionsAfterRetryA = domains.handlers['groupChats.sessions.list']!({ groupChatId: group.id }) as Array<{
      id: string;
      runtimeSummary?: { state: string; lastError?: string };
    }>;
    const listed2 = sessionsAfterRetryA.find((s) => s.id === groupSess.id);
    assert.equal(listed2?.runtimeSummary?.state, 'error');
    assert.equal(listed2?.runtimeSummary?.lastError, 'Host restarted mid-turn');
  } finally {
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R8-P1-10a: trusted policy does not bypass skill config write approval for non-owner or native group chat runs', async () => {
  const dir = makeTempDir('tidehand-r8-p1-10a-');
  const workspaceDir = join(dir, 'ws');
  mkdirSync(workspaceDir, { recursive: true });
  const store = openWorkspace(dir);

  try {
    const botId = 'bot-trusted';
    store.put(STORE_TABLES.bots, {
      id: botId,
      version: 1,
      name: 'Trusted Bot',
      role: 'Helper',
      workspacePath: workspaceDir,
      permissionPolicy: 'trusted',
      archived: false,
      historyEpoch: 0,
      createdAt: 1000,
      updatedAt: 1000,
    });

    const makeExec = (overrides: Partial<Run['request']>): Execution => ({
      run: {
        id: `run-${Math.random().toString(36).slice(2)}`,
        request: {
          requestId: 'req-w',
          trigger: 'bot_message',
          executor: { kind: 'bot', id: botId },
          target: { sessionId: 's1' },
          ...overrides,
        },
        status: 'running',
        lastSeq: 1,
        createdAt: 1000,
        text: '',
      },
      prepared: { messages: [], sessionMode: 'new_ephemeral', tools: [], metadata: {} },
      attempt: () => 'att-1',
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'allow' }),
      recordStep: () => {},
      phase: () => {},
      signal: new AbortController().signal,
    });

    // 1. Native group chat run -> must require approval for .agents/skills write even under trusted
    let nativeGroupApprovals = 0;
    await executeWorkspaceWrite(
      store,
      makeExec({ trigger: 'group_message', target: { groupChatId: 'gc1', groupSessionId: 'gs1' } }),
      'write_file',
      { path: '.agents/skills/demo/SKILL.md', content: '# Demo skill\n' },
      () => {},
      async () => {
        nativeGroupApprovals += 1;
      },
      undefined,
      undefined,
      dir,
    );
    assert.equal(nativeGroupApprovals, 1, 'native group chat must require approval for skill config write');

    // 2. Non-owner run -> must require approval for .agents/skills write even under trusted
    let nonOwnerApprovals = 0;
    const memberPolicy = {
      id: 'member-1',
      version: 1,
      role: 'member' as const,
      displayName: 'Member',
      botGrants: { [botId]: 'chat_private' as const },
      flowGrants: {},
      groupGrants: {},
      capabilities: {
        workspaceBrowseAndDiff: true,
        allowHostMcpAndCua: false,
      },
      flows: { canRun: false, canToggleSchedules: false },
    };
    await executeWorkspaceWrite(
      store,
      makeExec({ origin: { principalId: 'member-1' } }),
      'write_file',
      { path: '.agents/skills/demo2/SKILL.md', content: '# Demo 2\n' },
      () => {},
      async () => {
        nonOwnerApprovals += 1;
      },
      undefined,
      memberPolicy as never,
      dir,
    );
    assert.equal(nonOwnerApprovals, 1, 'non-owner must require approval for skill config write');

    // 3. Interactive 1-on-1 owner trusted run -> bypasses approval
    let ownerApprovals = 0;
    await executeWorkspaceWrite(
      store,
      makeExec({}),
      'write_file',
      { path: '.agents/skills/demo3/SKILL.md', content: '# Demo 3\n' },
      () => {},
      async () => {
        ownerApprovals += 1;
      },
      undefined,
      undefined,
      dir,
    );
    assert.equal(ownerApprovals, 0, 'owner 1-on-1 trusted run bypasses skill config approval');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R8-P1-12: direct MCP tools format [server · tool] description, avoid duplicate tools entries, and resolve via tool_describe & tool_call', async () => {
  const dir = makeTempDir('tidehand-r8-p1-12-');
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });

  try {
    const bot = domains.handlers['bots.save']!({ name: 'MCP Bot', role: 'Helper' }) as { id: string };
    const session = domains.handlers['conversations.create']!({ botId: bot.id, title: 'MCP Chat' }) as Session;

    store.put(STORE_TABLES.mcp_servers, {
      id: 'srv-github',
      version: 1,
      name: 'GitHub',
      transport: 'http',
      url: 'https://mcp.example.com/github',
      enabled: true,
      status: 'ready',
      progressiveDiscovery: 'never',
      tools: [
        {
          name: 'list_issues',
          qualifiedName: 'mcp_github_list_issues',
          description: 'List repository issues',
          inputSchema: {
            type: 'object',
            properties: { repo: { type: 'string', description: 'Repository slug' } },
            required: ['repo'],
          },
          annotations: { readOnlyHint: true },
        },
      ],
      createdAt: 1000,
      updatedAt: 1000,
    });

    const run: Run = {
      id: 'run-mcp-direct',
      request: {
        requestId: 'req-mcp-direct',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: session.id },
        input: { text: 'List issues' },
      },
      status: 'running',
      lastSeq: 1,
      createdAt: 1000,
      text: '',
    };
    store.put(STORE_TABLES.runs, run);
    const prepared = await domains.prepare(run);
    const matches = (prepared.tools ?? []).filter((t) => t.name === 'mcp_github_list_issues');
    assert.equal(matches.length, 1, 'direct MCP tool must appear exactly once in prepared.tools');
    assert.equal(matches[0]!.description, '[GitHub · list_issues] List repository issues');

    const exec: Execution = {
      run,
      prepared,
      attempt: () => 'att-1',
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'allow' }),
      recordStep: () => {},
      phase: () => {},
      signal: new AbortController().signal,
    };

    const described = (await domains.callTool(exec, 'att-1', 'call-desc-1', TOOL_DESCRIBE_NAME, {
      names: ['mcp_github_list_issues'],
    })) as { tools?: Array<{ name: string; description: string }> };
    assert.equal(described.tools?.length, 1);
    assert.equal(described.tools?.[0]?.name, 'mcp_github_list_issues');
    assert.equal(described.tools?.[0]?.description, '[GitHub · list_issues] List repository issues');

    // tool_call must resolve the direct MCP tool from PreparedToolIndex.all (reaching MCP execution rather than TOOL_NOT_AVAILABLE)
    let callErrCode = '';
    try {
      await domains.callTool(exec, 'att-1', 'call-direct-1', TOOL_CALL_NAME, {
        name: 'mcp_github_list_issues',
        arguments: { repo: 'org/repo' },
      });
    } catch (err) {
      callErrCode = (err as { code?: string })?.code ?? String(err);
    }
    assert.notEqual(
      callErrCode,
      'TOOL_NOT_AVAILABLE',
      'tool_call must recognize direct MCP tool in PreparedToolIndex.all',
    );
  } finally {
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R8-P1-13: MCP auth inbox, Flow retrospective gate/settle, and push fallback emit settings/mcp', async () => {
  const dir = makeTempDir('tidehand-r8-p1-13-');
  const store = openWorkspace(dir);

  try {
    // 1. mcpAuthRequiredSourceProvider
    store.put(STORE_TABLES.mcp_servers, {
      id: 'srv-oauth',
      version: 1,
      name: 'Linear',
      transport: 'http',
      url: 'https://mcp.linear.app',
      authKind: 'oauth',
      oauthStatus: 'expired',
      enabled: true,
      status: 'MCP_AUTH_EXPIRED',
      mcpAuthRequired: { code: 'MCP_AUTH_EXPIRED', serverName: 'Linear', detectedAt: 2000 },
      tools: [],
      createdAt: 1000,
      updatedAt: 2000,
    });
    const mcpItems = mcpAuthRequiredSourceProvider.collect({
      store,
      principalId: OWNER_PRINCIPAL_ID,
      nowMs: 3000,
      adapters: {},
      botNames: new Map(),
      flowNames: new Map(),
      groupNames: new Map(),
      activeBotIds: new Set(),
      activeFlowIds: new Set(),
      activeGroupIds: new Set(),
      browserHandoffProfiles: new Set(),
    });
    assert.equal(mcpItems.length, 1);
    assert.equal(mcpItems[0]!.payload.settingsRoute, 'settings/mcp');

    // 2. flow-retrospective-gate Stage A disabled MCP server
    const fakeFlow = {
      id: 'flow-mcp',
      version: 1,
      name: 'MCP Flow',
      goal: 'Use MCP',
      steps: [
        { id: 's1', title: 'Fetch', kind: 'tool', toolName: 'mcp_linear_list', instruction: 'List', required: true },
      ],
    } as unknown as Flow;
    const failRun = {
      id: 'rf-1',
      status: 'failed',
      error: 'TOOL_NOT_AVAILABLE',
      createdAt: 1000,
      request: { requestId: 'rq1', trigger: 'flow_manual', executor: { kind: 'flow', id: 'flow-mcp' }, target: {} },
    } as unknown as Run;
    const stageA = evaluateStageAFastPath(fakeFlow, [failRun], {
      isBotActive: () => true,
      isFlowActive: () => true,
      lookupBoundToolStatus: () => ({ exists: true, serverName: 'Linear', serverDisabled: true }),
      language: 'en',
    });
    assert.equal(stageA?.repairContext?.settingsRoute, 'settings/mcp');

    // 3. flow-retrospective settle external_dependency
    const runtime = createRuntime(store);
    store.put(STORE_TABLES.flows, {
      ...fakeFlow,
      archived: false,
      createdAt: 1000,
      updatedAt: 1000,
    });
    const retro = createFlowRetrospective({
      store,
      runs: runtime.runs,
      flows: () => ({ get: () => fakeFlow }) as never,
    });
    retro.settle(
      {
        id: 'diag-run-1',
        request: {
          requestId: 'diag-req-1',
          trigger: 'flow_retrospective',
          executor: { kind: 'flow', id: 'flow-mcp' },
          target: { flowId: 'flow-mcp', retrospectiveId: 'retro-1' },
        },
        status: 'succeeded',
        lastSeq: 1,
        createdAt: 2000,
        endedAt: 2100,
        text: JSON.stringify({
          rootCauseCategory: 'external_dependency',
          confidence: 'high',
          title: 'MCP dependency failed',
          summary: 'External MCP returned 401',
          evidence: [{ runId: 'rf-1', detail: '401 Unauthorized' }],
          recommendations: [
            { title: 'Reconnect MCP', detail: 'Re-authorize in settings', actionHint: 'open_mcp_settings' },
          ],
        }),
      },
      {
        messages: [],
        sessionMode: 'new_ephemeral',
        tools: [],
        metadata: {
          flowId: 'flow-mcp',
          triggeringRunIds: ['rf-1'],
          triggerReason: 'consecutive_failures',
          failureSignature: 'sig-1',
        },
      },
    );
    const suggestions = store.list<Item & { repairContext?: { settingsRoute?: string } }>(
      'flow_optimization_suggestions',
    );
    assert.equal(suggestions.length, 1);
    assert.equal(suggestions[0]!.repairContext?.settingsRoute, 'settings/mcp');

    // 4. push.ts onMcpAuthRequired fallback deepLink uses settings/mcp
    const pushKeyBytes = nodeCryptoProvider.randomBytes(32);
    const pushKeyB64 = encodeBase64Url(pushKeyBytes);
    const vaultMap = new Map<string, string>([['remote-push-seal-dev-owner', pushKeyB64]]);
    store.put(REMOTE_DEVICES_TABLE, {
      id: 'dev-owner',
      version: 1,
      deviceId: 'dev-owner',
      deviceName: 'Phone',
      platform: 'ios',
      status: 'active',
      principalId: OWNER_PRINCIPAL_ID,
      publicKey: 'pk',
      revoked: false,
      createdAt: 1000,
      updatedAt: 1000,
    });
    store.put(REMOTE_PUSH_TABLE, {
      id: 'dev-owner',
      version: 1,
      platform: 'ios',
      pushToken: 'tok-1',
      categories: ['attention'],
      updatedAt: 1000,
    });
    const dispatched: Array<{ deepLink?: string }> = [];
    const push = createRemotePushService({
      store,
      secrets: {
        get: async (k) => vaultMap.get(k),
        set: async (k, v) => {
          vaultMap.set(k, v);
        },
      },
      getHostIdentity: async () => ({ hostId: 'host-abc', hostName: 'Mac' }),
      deliverToGateway: async (payload) => {
        const unsealed = openPushNotification(nodeCryptoProvider, pushKeyBytes, payload.sealedPayload);
        dispatched.push({ deepLink: unsealed.deepLink });
        return { forwarded: true };
      },
    });
    const count = await push.onMcpAuthRequired({
      serverId: 'srv-oauth',
      serverName: 'Linear',
      code: 'MCP_AUTH_EXPIRED',
    });
    assert.equal(count, 1);
    assert.equal(dispatched[0]?.deepLink, 'tidehand://host/host-abc/settings/mcp');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R8-P1-14: flows.delete and bots.delete clean up capability_refs, skill_optouts, mcp_server_optouts, and computer_use_optouts', async () => {
  const dir = makeTempDir('tidehand-r8-p1-14-');
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });

  try {
    const bot1 = domains.handlers['bots.save']!({ name: 'Delete Me BOT', role: 'Helper' }) as {
      id: string;
      version: number;
    };
    const bot2 = domains.handlers['bots.save']!({ name: 'Keep BOT', role: 'Helper' }) as { id: string };
    const flow1 = domains.handlers['flows.save']!({
      name: 'Delete Me Flow',
      goal: 'Test cleanup',
      output: 'Summary',
      completion: 'Done',
      steps: [{ id: 's1', title: 'S1', kind: 'instruction', instruction: 'Do it', required: true }],
    }) as { id: string; version: number };
    const flow2 = domains.handlers['flows.save']!({
      name: 'Keep Flow',
      goal: 'Keep',
      output: 'Summary',
      completion: 'Done',
      steps: [{ id: 's1', title: 'S1', kind: 'instruction', instruction: 'Do it', required: true }],
    }) as { id: string };

    // Seed optout & capability_ref records for flow1, flow2, bot1, bot2
    const seedExecutorRows = (kind: 'bot' | 'flow', id: string) => {
      store.put(STORE_TABLES.capability_refs, {
        id: `skill-1:${kind}:${id}`,
        skillId: 'skill-1',
        executor: { kind, id },
      });
      store.put(STORE_TABLES.skill_optouts, {
        id: `${kind}:${id}:skill-2`,
        skillId: 'skill-2',
        executor: { kind, id },
      });
      store.put(STORE_TABLES.mcp_server_optouts, {
        id: `${kind}:${id}:srv-1`,
        serverId: 'srv-1',
        executor: { kind, id },
      });
      store.put('computer_use_optouts', { id: `${kind}:${id}`, executor: { kind, id } });
    };
    seedExecutorRows('flow', flow1.id);
    seedExecutorRows('flow', flow2.id);
    seedExecutorRows('bot', bot1.id);
    seedExecutorRows('bot', bot2.id);

    domains.handlers['flows.delete']!({ flowId: flow1.id, expectedVersion: flow1.version });
    assert.equal(store.get(STORE_TABLES.capability_refs, `skill-1:flow:${flow1.id}`), undefined);
    assert.equal(store.get(STORE_TABLES.skill_optouts, `flow:${flow1.id}:skill-2`), undefined);
    assert.equal(store.get(STORE_TABLES.mcp_server_optouts, `flow:${flow1.id}:srv-1`), undefined);
    assert.equal(store.get('computer_use_optouts', `flow:${flow1.id}`), undefined);
    // Unrelated flow2 rows untouched
    assert.ok(store.get(STORE_TABLES.capability_refs, `skill-1:flow:${flow2.id}`));
    assert.ok(store.get(STORE_TABLES.skill_optouts, `flow:${flow2.id}:skill-2`));
    assert.ok(store.get(STORE_TABLES.mcp_server_optouts, `flow:${flow2.id}:srv-1`));
    assert.ok(store.get('computer_use_optouts', `flow:${flow2.id}`));

    domains.handlers['bots.delete']!({ botId: bot1.id, expectedVersion: bot1.version, confirmed: true });
    assert.equal(store.get(STORE_TABLES.capability_refs, `skill-1:bot:${bot1.id}`), undefined);
    assert.equal(store.get(STORE_TABLES.skill_optouts, `bot:${bot1.id}:skill-2`), undefined);
    assert.equal(store.get(STORE_TABLES.mcp_server_optouts, `bot:${bot1.id}:srv-1`), undefined);
    assert.equal(store.get('computer_use_optouts', `bot:${bot1.id}`), undefined);
    // Unrelated bot2 rows untouched
    assert.ok(store.get(STORE_TABLES.capability_refs, `skill-1:bot:${bot2.id}`));
    assert.ok(store.get(STORE_TABLES.skill_optouts, `bot:${bot2.id}:skill-2`));
    assert.ok(store.get(STORE_TABLES.mcp_server_optouts, `bot:${bot2.id}:srv-1`));
    assert.ok(store.get('computer_use_optouts', `bot:${bot2.id}`));
  } finally {
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R8-P2-6 (Skills): discoverWorkspaceSkills & discoverImportableSkills support lowercase skill.md and 1-level namespaced folders with mtime cache invalidation', async () => {
  const dir = makeTempDir('tidehand-r8-p2-6-skills-');
  const wsDir = join(dir, 'workspace');
  const homeDir = join(dir, 'home');
  clearWorkspaceSkillCache();

  try {
    // Workspace skills:
    // 1. Top-level lowercase skill.md
    const lowerDir = join(wsDir, '.agents', 'skills', 'lower-helper');
    mkdirSync(lowerDir, { recursive: true });
    writeFileSync(join(lowerDir, 'skill.md'), '---\nname: Lower Helper\ndescription: Lowercase manifest\n---\nBody\n');

    // 2. Top-level SKILL.md with a nested folder inside (should NOT descend into nested folder because parent has manifest)
    const parentSkillDir = join(wsDir, '.agents', 'skills', 'top-skill');
    const ignoredNestedDir = join(parentSkillDir, 'sub-ignored');
    mkdirSync(ignoredNestedDir, { recursive: true });
    writeFileSync(join(parentSkillDir, 'SKILL.md'), '---\nname: Top Skill\n---\nTop body\n');
    writeFileSync(join(ignoredNestedDir, 'SKILL.md'), '---\nname: Should Not Appear\n---\nNested\n');

    // 3. 1-level namespaced directory (.agents/skills/acme/deploy/SKILL.md and .agents/skills/acme/audit/skill.md)
    const nsDeployDir = join(wsDir, '.agents', 'skills', 'acme', 'deploy');
    const nsAuditDir = join(wsDir, '.agents', 'skills', 'acme', 'audit');
    mkdirSync(nsDeployDir, { recursive: true });
    mkdirSync(nsAuditDir, { recursive: true });
    writeFileSync(join(nsDeployDir, 'SKILL.md'), '---\nname: Acme Deploy\ndescription: Deploy app\n---\nDeploy\n');
    writeFileSync(join(nsAuditDir, 'skill.md'), '---\nname: Acme Audit\ndescription: Audit app\n---\nAudit\n');

    const first = discoverWorkspaceSkills(wsDir);
    const slugs = first.map((s) => s.slug).sort();
    assert.deepEqual(slugs, ['acme-audit', 'acme-deploy', 'lower-helper', 'top-skill']);
    assert.equal(
      first.some((s) => s.name === 'Should Not Appear'),
      false,
    );

    // Update nested skill.md content & bump mtime -> cache signature MUST invalidate and reflect new description
    const auditPath = join(nsAuditDir, 'skill.md');
    writeFileSync(auditPath, '---\nname: Acme Audit\ndescription: Updated audit description\n---\nAudit v2\n');
    const future = new Date(Date.now() + 5_000);
    utimesSync(auditPath, future, future);

    const second = discoverWorkspaceSkills(wsDir);
    const updatedAudit = second.find((s) => s.slug === 'acme-audit');
    assert.equal(updatedAudit?.description, 'Updated audit description');

    // discoverImportableSkills: lowercase skill.md & 1-level namespaced folder in ~/.agents/skills
    const importLower = join(homeDir, '.agents', 'skills', 'quick-note');
    const importNs = join(homeDir, '.agents', 'skills', 'cloud', 'dns');
    mkdirSync(importLower, { recursive: true });
    mkdirSync(importNs, { recursive: true });
    writeFileSync(join(importLower, 'skill.md'), '---\nname: Quick Note\ndescription: Fast notes\n---\nBody\n');
    writeFileSync(join(importNs, 'skill.md'), '---\nname: Cloud DNS\ndescription: Manage DNS\n---\nBody\n');

    const importable = discoverLocalSkills([], new Set(), undefined, homeDir);
    const names = importable.map((s) => s.name).sort();
    assert.deepEqual(names, ['Cloud DNS', 'Quick Note']);

    // End-to-end skills.discover -> skills.add and skills.list shared-home auto-sync
    const sharedSkillsDir = join(homeDir, '.agents', 'skills');
    const store = openWorkspace(join(dir, 'skills-db'));
    try {
      const skillsApi = createSkills(store, {} as never, {
        sharedHomeDir: sharedSkillsDir,
        homeDir,
        watchEnabled: false,
      });
      await skillsApi.handlers['skills.setSyncSettings']!({ sharedHomeSync: true });
      // Auto-sync via skills.list picks up both top-level lowercase skill.md and 1-level namespaced skill.md
      const listed = (await skillsApi.handlers['skills.list']!({})) as Array<{ name: string; path: string }>;
      assert.deepEqual(listed.map((s) => s.name).sort(), ['Cloud DNS', 'Quick Note']);

      // Explicit skills.add accepts a direct lowercase skill.md file AND a folder containing lowercase skill.md
      const directFolder = join(dir, 'manual-import-lower');
      const folderImport = join(dir, 'manual-import-dir');
      mkdirSync(directFolder, { recursive: true });
      mkdirSync(folderImport, { recursive: true });
      const directFile = join(directFolder, 'skill.md');
      writeFileSync(directFile, '---\nname: Direct Lower\ndescription: Imported by file\n---\nBody\n');
      writeFileSync(
        join(folderImport, 'skill.md'),
        '---\nname: Folder Lower\ndescription: Imported by folder\n---\nBody\n',
      );

      const addedDirect = (await skillsApi.handlers['skills.add']!({ path: directFile })) as { name: string };
      const addedFolder = (await skillsApi.handlers['skills.add']!({ path: folderImport })) as { name: string };
      assert.equal(addedDirect.name, 'Direct Lower');
      assert.equal(addedFolder.name, 'Folder Lower');
    } finally {
      store.close();
    }
  } finally {
    clearWorkspaceSkillCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR regression: toolResultCache.spillIfNeeded preserves >24 KiB MCP image items intact and only spills oversized text', () => {
  const cache = createToolResultCache();
  const largePngBase64 = Buffer.alloc(32 * 1024, 0x41).toString('base64');

  // 1. Pure image + short text (>32 KiB total due to base64 image) -> returned intact without overflowTruncated wrapper
  const imagePayload = {
    content: [
      { type: 'text', text: 'Captured browser screenshot' },
      { type: 'image', data: largePngBase64, mimeType: 'image/png' },
    ],
  };
  const preserved = cache.spillIfNeeded('run-img-1', 'mcp_0123456789abcdef0123456789abcdef', imagePayload, true);
  assert.deepEqual(preserved, imagePayload);

  // 2. Oversized text (>24 KiB) + large image -> spills only text while preserving the image content item
  const hugeLog = 'L'.repeat(30_000);
  const mixedPayload = {
    content: [
      { type: 'text', text: hugeLog },
      { type: 'image', data: largePngBase64, mimeType: 'image/png' },
    ],
  };
  const mixedOut = cache.spillIfNeeded('run-img-1', 'mcp_0123456789abcdef0123456789abcdef', mixedPayload, true) as {
    content?: Array<Record<string, unknown>>;
  };
  assert.ok(Array.isArray(mixedOut.content));
  assert.equal(mixedOut.content.length, 2);
  assert.equal(mixedOut.content[0]?.type, 'text');
  assert.match(String(mixedOut.content[0]?.text ?? ''), /read_tool_result/);
  assert.deepEqual(mixedOut.content[1], { type: 'image', data: largePngBase64, mimeType: 'image/png' });
});
