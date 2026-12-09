import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  HostError,
  type AttachmentMeta,
  type Data,
  type Execution,
  type Item,
  type Models,
  type Run,
} from '../../shared/host';
import { createRemoteAclStore } from '../remote/acl';
import type { AttentionRecord } from '../runtime/attention';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { recordRunDeliverableAttachment } from './attach-file-tool';
import { createAttachments } from './attachments';
import { buildPendingAttentionSummary, isRunVisibleToPrincipal } from './bot-observability';
import { finalizeStagedHandoffFiles, stageOutboundHandoffFiles } from './delegation-artifacts';
import { createDomains } from './index';
import { formatWorkspaceRosterPrompt } from './object-calls';
import { scheduleSpecsForRun, type ScheduleRuleRecord } from './schedule-tools';
import { TOOL_CALL_NAME } from './tool-registry';

function makeFakeExecution(
  run: Run,
  prepared: Awaited<ReturnType<ReturnType<typeof createDomains>['prepare']>>,
  onAsk: (kind: 'approval' | 'input', details: Data) => Promise<Data>,
): Execution {
  return {
    run,
    prepared,
    signal: new AbortController().signal,
    attempt: () => `att-${run.id}`,
    phase: () => {},
    delta: () => {},
    callTool: () => Promise.resolve(undefined),
    ask: async (kind, details) => onAsk(kind, details),
  };
}

test('P0-1: get_bot_task surfaces pendingAttention (direct & nested), currentStep, guidance; list_bots/get_bot surface live runtime with M18 isolation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p01-obs-'));
  const store = openWorkspace(dir);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir, aclStore });

  try {
    const botCoord = domains.handlers['bots.save']!({
      name: 'Coordinator',
      role: 'Coordinates specialist bots.',
      summary: 'Workspace coordinator',
      permissionPolicy: 'trusted',
    }) as Item & { id: string };
    const botWorker = domains.handlers['bots.save']!({
      name: 'Worker Bot',
      role: 'Runs specialist checks.',
      summary: 'Specialist worker',
      permissionPolicy: 'trusted',
    }) as Item & { id: string };
    const botSecret = domains.handlers['bots.save']!({
      name: 'Private Bot',
      role: 'Owner only secret bot.',
      summary: 'Private only',
      permissionPolicy: 'trusted',
    }) as Item & { id: string };

    const ownerSess = domains.handlers['conversations.create']!({
      botId: botCoord.id,
      title: 'Owner 1:1',
    }) as Item & { id: string };

    const rosterBefore = formatWorkspaceRosterPrompt(store, botCoord.id);

    // Seed a terminal failed run + a maintenance run on Worker Bot so recentRuns filters maintenance out.
    const failedRun = runtime.runs.start({
      requestId: 'req-p01-worker-failed',
      trigger: 'schedule',
      executor: { kind: 'bot', id: botWorker.id },
      target: { sessionId: ownerSess.id },
      input: { text: 'Daily check' },
      origin: { scheduleId: 'sched-demo-1' },
    });
    store.put<Run>('runs', {
      ...failedRun,
      status: 'failed',
      error: 'MODEL_OUTPUT_TRUNCATED',
      startedAt: failedRun.createdAt + 10,
      endedAt: failedRun.createdAt + 510,
    });
    const maintRun = runtime.runs.start({
      requestId: 'req-p01-worker-maint',
      trigger: 'memory_curation',
      executor: { kind: 'bot', id: botWorker.id },
      target: { sessionId: ownerSess.id },
      input: { text: 'Curate' },
    });
    store.put<Run>('runs', { ...maintRun, status: 'succeeded', endedAt: maintRun.createdAt + 100 });

    // Owner launches async task on Worker Bot.
    const ownerRun = runtime.runs.start({
      requestId: 'req-p01-owner-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: botCoord.id },
      target: { sessionId: ownerSess.id },
      input: { text: 'Check worker readiness' },
    });
    const ownerPrepared = await domains.prepare(ownerRun);
    const ownerExec = makeFakeExecution(ownerRun, ownerPrepared, async () => ({ decision: 'allow' }));

    const started = (await domains.callTool(ownerExec, 'att-1', 'tc-start', TOOL_CALL_NAME, {
      name: 'start_bot_task',
      arguments: { botId: botWorker.id, request: 'Run readiness check' },
    })) as { taskId: string; childRunId: string };

    // Simulate child run parked on waiting_approval with an active step (sensitive inputPreview must NOT leak).
    const childRun = runtime.runs.get(started.childRunId)!;
    store.put<Run>('runs', {
      ...childRun,
      status: 'waiting_approval',
      startedAt: childRun.createdAt + 5,
      steps: [
        {
          id: 'st-1',
          kind: 'tool',
          name: 'run_shell',
          label: 'Run shell check',
          status: 'running',
          startedAt: childRun.createdAt + 20,
          summary: 'SECRET_TOKEN=sk-should-never-leak',
          inputPreview: 'echo sk-should-never-leak',
          outputPreview: 'raw output',
        },
      ],
    });
    // Put a pending attention record on a nested grandchild run referencing childRunId in ancestorRunIds.
    const grandchildRun = runtime.runs.start({
      requestId: 'req-p01-grandchild',
      trigger: 'object_call',
      executor: { kind: 'bot', id: botSecret.id },
      target: { sessionId: ownerSess.id },
      input: { text: 'Nested step' },
      parentRunId: childRun.id,
    });
    store.put<AttentionRecord>('attention_requests', {
      id: 'att-p01-nested',
      version: 1,
      runId: grandchildRun.id,
      kind: 'approval',
      status: 'pending',
      createdAt: Date.now() - 2000,
      details: {
        type: 'model_handoff',
        riskLevel: 'low',
        ancestorRunIds: [ownerRun.id, childRun.id],
        title: 'Switch model provider to Codex',
        reason: 'Configured target BOT uses another connection',
      },
    });

    const polled = (await domains.callTool(ownerExec, 'att-1', 'tc-get-task', TOOL_CALL_NAME, {
      name: 'get_bot_task',
      arguments: { taskId: started.taskId },
    })) as {
      task: {
        status: string;
        elapsedMs: number;
        currentStep?: Record<string, unknown>;
        pendingAttention?: {
          attentionId: string;
          kind: string;
          type?: string;
          title: string;
          targetRunId: string;
          targetBotId?: string;
        };
        guidance?: string;
      };
    };

    assert.equal(polled.task.status, 'waiting_approval');
    assert.ok(polled.task.elapsedMs >= 0);
    assert.equal(polled.task.currentStep?.name, 'run_shell');
    assert.equal('inputPreview' in (polled.task.currentStep ?? {}), false);
    assert.equal('summary' in (polled.task.currentStep ?? {}), false);
    assert.equal(polled.task.pendingAttention?.attentionId, 'att-p01-nested');
    assert.equal(polled.task.pendingAttention?.kind, 'approval');
    assert.equal(polled.task.pendingAttention?.type, 'model_handoff');
    assert.equal(polled.task.pendingAttention?.targetRunId, grandchildRun.id);
    assert.match(polled.task.guidance ?? '', /do not sleep-poll/i);

    // list_bots returns live runtime while formatWorkspaceRosterPrompt stays static (prompt cache intact).
    const listed = (await domains.callTool(ownerExec, 'att-1', 'tc-list-bots', TOOL_CALL_NAME, {
      name: 'list_bots',
      arguments: {},
    })) as {
      bots: Array<{
        id: string;
        runtime?: {
          state: string;
          activeRunCount: number;
          waitingFor?: string[];
          lastRun?: { status: string; error?: string; scheduleId?: string };
        };
      }>;
    };
    const workerRow = listed.bots.find((b) => b.id === botWorker.id);
    assert.equal(workerRow?.runtime?.state, 'waiting_approval');
    assert.deepEqual(workerRow?.runtime?.waitingFor, ['approval']);
    assert.equal(workerRow?.runtime?.lastRun?.status, 'failed');
    assert.equal(workerRow?.runtime?.lastRun?.error, 'MODEL_OUTPUT_TRUNCATED');
    assert.equal(workerRow?.runtime?.lastRun?.scheduleId, 'sched-demo-1');

    const rosterAfter = formatWorkspaceRosterPrompt(store, botCoord.id);
    assert.equal(rosterAfter.fingerprint, rosterBefore.fingerprint);

    // get_bot returns runtime + recentRuns (excluding memory_curation).
    const workerDetails = (await domains.callTool(ownerExec, 'att-1', 'tc-get-bot', TOOL_CALL_NAME, {
      name: 'get_bot',
      arguments: { botId: botWorker.id },
    })) as {
      bot: {
        runtime?: { state: string };
        recentRuns?: Array<{ runId: string; trigger: string; status: string; error?: string }>;
      };
    };
    assert.equal(workerDetails.bot.runtime?.state, 'waiting_approval');
    assert.ok(
      workerDetails.bot.recentRuns?.some((r) => r.runId === failedRun.id && r.error === 'MODEL_OUTPUT_TRUNCATED'),
    );
    assert.equal(
      workerDetails.bot.recentRuns?.some((r) => r.trigger === 'memory_curation'),
      false,
    );

    // M18 non-owner member: cannot see botSecret, and cannot see owner's private runs on botWorker.
    const member = aclStore.savePrincipal({
      displayName: 'Member One',
      preset: 'family',
      bots: { grants: { [botCoord.id]: 'chat_isolated', [botWorker.id]: 'read_only' } },
      capabilities: { approvalAuthority: 'delegate_to_owner' },
    });
    const memberSess = domains.handlers['conversations.create']!({
      botId: botCoord.id,
      title: 'Member Chat',
      ownerPrincipalId: member.id,
      visibility: 'private',
    }) as Item & { id: string };
    const memberRun = runtime.runs.start({
      requestId: 'req-p01-member',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: botCoord.id },
      target: { sessionId: memberSess.id },
      input: { text: 'List bots' },
      origin: { kind: 'remote', principalId: member.id },
    });
    const memberPrepared = await domains.prepare(memberRun);
    const memberExec = makeFakeExecution(memberRun, memberPrepared, async () => ({ decision: 'allow' }));
    const memberList = (await domains.callTool(memberExec, 'att-m', 'tc-m-list', TOOL_CALL_NAME, {
      name: 'list_bots',
      arguments: {},
    })) as { bots: Array<{ id: string; runtime?: { state: string; lastRun?: unknown } }> };
    assert.equal(
      memberList.bots.some((b) => b.id === botSecret.id),
      false,
    );
    const memberWorkerRow = memberList.bots.find((b) => b.id === botWorker.id);
    // Owner's private runs MUST NOT leak into non-owner's runtime view.
    assert.equal(memberWorkerRow?.runtime?.state, 'idle');
    assert.equal(memberWorkerRow?.runtime?.lastRun, undefined);
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-2: schedule run outcome join, deleted/prefix disambiguation, object_call self-only and proactive read-only discovery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p02-sched-'));
  const store = openWorkspace(dir);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir, aclStore });

  try {
    const botCoord = domains.handlers['bots.save']!({
      name: 'Coordinator',
      role: 'Coordinates workspace.',
      permissionPolicy: 'trusted',
    }) as Item & { id: string };
    const botTarget = domains.handlers['bots.save']!({
      name: 'Backup Bot',
      role: 'Runs daily backups.',
      permissionPolicy: 'trusted',
    }) as Item & { id: string };

    const flowSaved = domains.handlers['flows.save']!({
      definition: {
        name: 'Archived Backup Flow',
        goal: 'Backup via flow',
        steps: [{ id: 's1', kind: 'instruction', instruction: 'Check status' }],
        output: 'status',
      },
    }) as Item & { id: string; version: number };
    domains.handlers['flows.archive']!({ flowId: flowSaved.id, expectedVersion: flowSaved.version });

    const activeSchedId = '10000001-0000-4000-8000-000000000001';
    const deletedFlowSchedId = '20000002-0000-4000-8000-000000000002';
    const ambigA = 'abcdef12-1111-4000-8000-000000000001';
    const ambigB = 'abcdef12-2222-4000-8000-000000000002';

    const failedSchedRun = runtime.runs.start({
      requestId: 'req-p02-sched-fail',
      trigger: 'schedule',
      executor: { kind: 'bot', id: botTarget.id },
      target: { sessionId: 'sess-x' },
      input: { text: 'Run backup' },
    });
    store.put<Run>('runs', {
      ...failedSchedRun,
      status: 'failed',
      error: 'MODEL_OUTPUT_TRUNCATED',
      startedAt: failedSchedRun.createdAt + 5,
      endedAt: failedSchedRun.createdAt + 1205,
    });

    store.put<ScheduleRuleRecord>('schedules', {
      id: activeSchedId,
      version: 1,
      owner: { kind: 'bot', id: botTarget.id },
      name: 'Daily Backup',
      mode: 'bot',
      targetId: botTarget.id,
      instruction: 'Run backup',
      enabled: true,
      frequency: 'daily',
      time: '04:00',
      timeZone: 'Asia/Shanghai',
    });
    store.put<ScheduleRuleRecord>('schedules', {
      id: deletedFlowSchedId,
      version: 3,
      owner: { kind: 'flow', id: flowSaved.id },
      name: 'Old Flow Backup',
      mode: 'flow',
      targetId: flowSaved.id,
      input: {},
      enabled: false,
      deleted: true,
      frequency: 'daily',
      time: '04:20',
      timeZone: 'Asia/Shanghai',
    });
    store.put<ScheduleRuleRecord>('schedules', {
      id: ambigA,
      version: 1,
      owner: { kind: 'bot', id: botCoord.id },
      name: 'Ambiguous A',
      mode: 'bot',
      targetId: botCoord.id,
      instruction: 'A',
      enabled: true,
      frequency: 'daily',
      time: '08:00',
      timeZone: 'Asia/Shanghai',
    });
    store.put<ScheduleRuleRecord>('schedules', {
      id: ambigB,
      version: 1,
      owner: { kind: 'bot', id: botCoord.id },
      name: 'Ambiguous B',
      mode: 'bot',
      targetId: botCoord.id,
      instruction: 'B',
      enabled: true,
      frequency: 'daily',
      time: '09:00',
      timeZone: 'Asia/Shanghai',
    });

    store.put('schedule_occurrences', {
      id: `${activeSchedId}:2026-12-09T04:00`,
      scheduleId: activeSchedId,
      scheduleVersion: 1,
      nominalLocal: '2026-12-09T04:00',
      status: 'claimed',
      runId: failedSchedRun.id,
    });

    const ownerSess = domains.handlers['conversations.create']!({
      botId: botCoord.id,
      title: 'Owner 1:1',
    }) as Item & { id: string };
    const ownerRun = runtime.runs.start({
      requestId: 'req-p02-owner',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: botCoord.id },
      target: { sessionId: ownerSess.id },
      input: { text: 'Audit schedules' },
    });
    const ownerPrepared = await domains.prepare(ownerRun);
    const ownerExec = makeFakeExecution(ownerRun, ownerPrepared, async () => ({ decision: 'allow' }));

    // 1. schedule_list(scope=all, includeDeleted=true) surfaces linked runStatus/runError and targetArchived.
    const listedAll = (await domains.callTool(ownerExec, 'att-p02', 'tc-list-all', TOOL_CALL_NAME, {
      name: 'schedule_list',
      arguments: { scope: 'all', includeDeleted: true },
    })) as {
      schedules: Array<{
        id: string;
        targetName?: string;
        targetArchived?: boolean;
        deleted?: boolean;
        lastOccurrence?: { status: string; runStatus?: string; runError?: string; durationMs?: number };
      }>;
    };
    const activeItem = listedAll.schedules.find((s) => s.id === activeSchedId);
    assert.equal(activeItem?.targetName, 'Backup Bot');
    assert.equal(activeItem?.lastOccurrence?.status, 'claimed');
    assert.equal(activeItem?.lastOccurrence?.runStatus, 'failed');
    assert.equal(activeItem?.lastOccurrence?.runError, 'MODEL_OUTPUT_TRUNCATED');
    assert.equal(activeItem?.lastOccurrence?.durationMs, 1200);

    const deletedFlowItem = listedAll.schedules.find((s) => s.id === deletedFlowSchedId);
    assert.equal(deletedFlowItem?.deleted, true);
    assert.equal(deletedFlowItem?.targetArchived, true);
    assert.equal(deletedFlowItem?.targetName, 'Archived Backup Flow');

    // Mode filter = 'flow' with includeDeleted=true returns only the flow schedule.
    const flowOnly = (await domains.callTool(ownerExec, 'att-p02', 'tc-list-flow', TOOL_CALL_NAME, {
      name: 'schedule_list',
      arguments: { scope: 'all', mode: 'flow', includeDeleted: true },
    })) as { schedules: Array<{ id: string }> };
    assert.deepEqual(
      flowOnly.schedules.map((s) => s.id),
      [deletedFlowSchedId],
    );

    // 2. schedule_get resolves unique 8-char prefix on deleted rule without throwing SCHEDULE_NOT_FOUND.
    const deletedByPrefix = (await domains.callTool(ownerExec, 'att-p02', 'tc-get-prefix', TOOL_CALL_NAME, {
      name: 'schedule_get',
      arguments: { scheduleId: '20000002' },
    })) as { deleted?: boolean; matchedByPrefix?: boolean; schedule: { id: string; targetArchived?: boolean } };
    assert.equal(deletedByPrefix.deleted, true);
    assert.equal(deletedByPrefix.matchedByPrefix, true);
    assert.equal(deletedByPrefix.schedule.id, deletedFlowSchedId);
    assert.equal(deletedByPrefix.schedule.targetArchived, true);

    // Ambiguous prefix throws SCHEDULE_ID_AMBIGUOUS.
    await assert.rejects(
      () =>
        domains.callTool(ownerExec, 'att-p02', 'tc-get-ambig', TOOL_CALL_NAME, {
          name: 'schedule_get',
          arguments: { scheduleId: 'abcdef12' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'SCHEDULE_ID_AMBIGUOUS',
    );

    // Mutating tool with prefix throws SCHEDULE_PREFIX_NOT_ALLOWED_FOR_MUTATION.
    await assert.rejects(
      () =>
        domains.callTool(ownerExec, 'att-p02', 'tc-mut-prefix', TOOL_CALL_NAME, {
          name: 'schedule_set_enabled',
          arguments: { scheduleId: '10000001', enabled: false },
        }),
      (err: unknown) =>
        err instanceof HostError &&
        err.code === 'SCHEDULE_PREFIX_NOT_ALLOWED_FOR_MUTATION' &&
        err.details?.resolvedScheduleId === activeSchedId,
    );

    // Mutating schedule_update on deleted rule throws SCHEDULE_DELETED; schedule_delete is idempotent.
    await assert.rejects(
      () =>
        domains.callTool(ownerExec, 'att-p02', 'tc-upd-deleted', TOOL_CALL_NAME, {
          name: 'schedule_update',
          arguments: { scheduleId: deletedFlowSchedId, name: 'Nope' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'SCHEDULE_DELETED',
    );
    const idempotentDel = (await domains.callTool(ownerExec, 'att-p02', 'tc-del-deleted', TOOL_CALL_NAME, {
      name: 'schedule_delete',
      arguments: { scheduleId: deletedFlowSchedId },
    })) as { deleted: boolean; alreadyDeleted?: boolean };
    assert.equal(idempotentDel.deleted, true);
    assert.equal(idempotentDel.alreadyDeleted, true);

    // 3. Delegated run (`object_call`) gets read-only schedule_list/schedule_get scoped strictly to self.
    const targetCallSess = domains.handlers['conversations.create']!({
      botId: botTarget.id,
      title: 'Delegation · Coordinator',
    }) as Item & { id: string };
    const delegatedRun = runtime.runs.start({
      requestId: 'req-p02-delegated',
      trigger: 'object_call',
      executor: { kind: 'bot', id: botTarget.id },
      target: { sessionId: targetCallSess.id },
      input: { text: 'Check your own backup schedule' },
      parentRunId: ownerRun.id,
    });
    const delegatedPrepared = await domains.prepare(delegatedRun);
    const delegatedExec = makeFakeExecution(delegatedRun, delegatedPrepared, async () => ({ decision: 'allow' }));
    const delegatedList = (await domains.callTool(delegatedExec, 'att-del', 'tc-del-list', TOOL_CALL_NAME, {
      name: 'schedule_list',
      arguments: { scope: 'all' },
    })) as { schedules: Array<{ id: string }> };
    // Forced self-only scope: sees its own activeSchedId, NOT Coordinator's ambigA/ambigB.
    assert.deepEqual(
      delegatedList.schedules.map((s) => s.id),
      [activeSchedId],
    );
    await assert.rejects(
      () =>
        domains.callTool(delegatedExec, 'att-del', 'tc-del-other', TOOL_CALL_NAME, {
          name: 'schedule_get',
          arguments: { scheduleId: ambigA },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_PERMISSION_REQUIRED',
    );
    await assert.rejects(
      () =>
        domains.callTool(delegatedExec, 'att-del', 'tc-del-write', TOOL_CALL_NAME, {
          name: 'schedule_set_enabled',
          arguments: { scheduleId: activeSchedId, enabled: false },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );

    // 4. Proactive read-only heartbeat gets read-only schedule_list, list_bots, get_bot, list_flows — and NO mutations.
    const proactiveRun = runtime.runs.start({
      requestId: 'req-p02-proactive',
      trigger: 'proactive',
      executor: { kind: 'bot', id: botCoord.id },
      target: { sessionId: ownerSess.id },
      input: { instruction: 'Quietly inspect status' },
      origin: { readOnlyOnly: true },
    });
    const proactivePrepared = await domains.prepare(proactiveRun);
    const proactiveExec = makeFakeExecution(proactiveRun, proactivePrepared, async () => ({ decision: 'allow' }));
    const proactiveSchedules = (await domains.callTool(proactiveExec, 'att-pro', 'tc-pro-sched', TOOL_CALL_NAME, {
      name: 'schedule_list',
      arguments: { scope: 'all' },
    })) as { schedules: Array<{ id: string }> };
    assert.ok(proactiveSchedules.schedules.some((s) => s.id === activeSchedId));
    const proactiveBots = (await domains.callTool(proactiveExec, 'att-pro', 'tc-pro-bots', TOOL_CALL_NAME, {
      name: 'list_bots',
      arguments: {},
    })) as { bots: Array<{ id: string }> };
    assert.ok(proactiveBots.bots.some((b) => b.id === botTarget.id));
    await assert.rejects(
      () =>
        domains.callTool(proactiveExec, 'att-pro', 'tc-pro-del', TOOL_CALL_NAME, {
          name: 'delegate_to_bot',
          arguments: { botId: botTarget.id, request: 'Do work' },
        }),
      (err: unknown) =>
        err instanceof HostError && (err.code === 'TOOL_NOT_AVAILABLE' || err.code === 'PROACTIVE_READ_ONLY_BLOCKED'),
    );

    // 5. M18 non-owner calling schedule_get with an inaccessible deleted/prefix ID MUST get SCHEDULE_NOT_FOUND (zero existence leakage).
    const member = aclStore.savePrincipal({
      displayName: 'Member No Access',
      preset: 'family',
      bots: { grants: { [botCoord.id]: 'chat_isolated' } },
      capabilities: { approvalAuthority: 'delegate_to_owner' },
    });
    const memberSess = domains.handlers['conversations.create']!({
      botId: botCoord.id,
      title: 'Member Chat',
      ownerPrincipalId: member.id,
      visibility: 'private',
    }) as Item & { id: string };
    const memberRun = runtime.runs.start({
      requestId: 'req-p02-member',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: botCoord.id },
      target: { sessionId: memberSess.id },
      input: { text: 'Probe schedule prefix' },
      origin: { kind: 'remote', principalId: member.id },
    });
    const memberPrepared = await domains.prepare(memberRun);
    const memberExec = makeFakeExecution(memberRun, memberPrepared, async () => ({ decision: 'allow' }));
    await assert.rejects(
      () =>
        domains.callTool(memberExec, 'att-m-p02', 'tc-m-prefix', TOOL_CALL_NAME, {
          name: 'schedule_get',
          arguments: { scheduleId: '20000002' },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'SCHEDULE_NOT_FOUND',
    );
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-1: owner 1:1 cross-BOT schedule management enforces mandatory confirmation even in trusted mode and blocks non-1:1', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p11-sched-'));
  const store = openWorkspace(dir);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir, aclStore });

  try {
    const botCoord = domains.handlers['bots.save']!({
      name: 'Coordinator',
      role: 'Manages workspace.',
      permissionPolicy: 'trusted',
    }) as Item & { id: string };
    const botTarget = domains.handlers['bots.save']!({
      name: 'Target Bot',
      role: 'Runs backups.',
      permissionPolicy: 'trusted',
    }) as Item & { id: string };

    // UI-created schedule on Target Bot (createdBy is undefined!).
    const targetSchedId = '10000001-0000-4000-8000-000000000001';
    store.put<ScheduleRuleRecord>('schedules', {
      id: targetSchedId,
      version: 1,
      owner: { kind: 'bot', id: botTarget.id },
      name: 'Target Daily Job',
      mode: 'bot',
      targetId: botTarget.id,
      instruction: 'Run daily check',
      enabled: true,
      frequency: 'daily',
      time: '04:00',
      timeZone: 'Asia/Shanghai',
    });

    const ownerSess = domains.handlers['conversations.create']!({
      botId: botCoord.id,
      title: 'Owner 1:1',
    }) as Item & { id: string };
    const ownerRun = runtime.runs.start({
      requestId: 'req-p11-owner',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: botCoord.id },
      target: { sessionId: ownerSess.id },
      input: { text: 'Pause and update Target Daily Job' },
    });
    const ownerPrepared = await domains.prepare(ownerRun);
    const approvals: Data[] = [];
    const ownerExec = makeFakeExecution(ownerRun, ownerPrepared, async (_kind, details) => {
      approvals.push(details);
      return { decision: 'allow' };
    });

    // 1. Pausing another BOT's UI-created schedule MUST require confirmation even under trusted mode!
    const paused = (await domains.callTool(ownerExec, 'att-p11', 'tc-pause', TOOL_CALL_NAME, {
      name: 'schedule_set_enabled',
      arguments: { scheduleId: targetSchedId, enabled: false },
    })) as { enabled: boolean; changed: boolean };
    assert.equal(paused.enabled, false);
    assert.equal(paused.changed, true);
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]?.safetyFloorCategory, 'privilege_escalation');
    assert.equal(approvals[0]?.nonBypassableOnTrustedUpgrade, true);

    // 2. Updating another BOT's schedule with bindToCurrentSession=true is rejected.
    await assert.rejects(
      () =>
        domains.callTool(ownerExec, 'att-p11', 'tc-bind-hijack', TOOL_CALL_NAME, {
          name: 'schedule_update',
          arguments: { scheduleId: targetSchedId, bindToCurrentSession: true },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
    );

    // 3. Updating another BOT's schedule time requires mandatory confirmation and succeeds.
    const updated = (await domains.callTool(ownerExec, 'att-p11', 'tc-update', TOOL_CALL_NAME, {
      name: 'schedule_update',
      arguments: { scheduleId: targetSchedId, time: '04:30' },
    })) as { updated: boolean };
    assert.equal(updated.updated, true);
    assert.equal(approvals.length, 2);
    assert.equal(approvals[1]?.safetyFloorCategory, 'privilege_escalation');

    // 4. Native group chat turn MUST NOT mutate another BOT's schedule.
    const groupRun = runtime.runs.start({
      requestId: 'req-p11-group',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: botCoord.id },
      target: { sessionId: ownerSess.id },
      input: { text: 'Delete target schedule' },
      origin: { isGroupChat: true },
    });
    const groupPrepared = await domains.prepare(groupRun);
    const groupExec = makeFakeExecution(groupRun, groupPrepared, async () => ({ decision: 'allow' }));
    await assert.rejects(
      () =>
        domains.callTool(groupExec, 'att-g', 'tc-g-del', TOOL_CALL_NAME, {
          name: 'schedule_delete',
          arguments: { scheduleId: targetSchedId },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_PERMISSION_REQUIRED',
    );

    // 5. Deleting another BOT's schedule in owner 1:1 requires mandatory privilege_escalation confirmation.
    const deleted = (await domains.callTool(ownerExec, 'att-p11', 'tc-delete', TOOL_CALL_NAME, {
      name: 'schedule_delete',
      arguments: { scheduleId: targetSchedId },
    })) as { deleted: boolean };
    assert.equal(deleted.deleted, true);
    assert.equal(approvals.length, 3);
    assert.equal(approvals[2]?.safetyFloorCategory, 'privilege_escalation');
    assert.equal(approvals[2]?.nonBypassableOnTrustedUpgrade, true);
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-2: controlled cross-BOT outbound attachmentPaths & idempotent inbound deliverable artifact mirroring', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p12-handoff-'));
  const store = openWorkspace(dir);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir, aclStore });

  try {
    const botCoord = domains.handlers['bots.save']!({
      name: 'Coordinator',
      role: 'Delegates with files.',
      permissionPolicy: 'trusted',
    }) as Item & { id: string; workspacePath: string };
    const botAnalyst = domains.handlers['bots.save']!({
      name: 'Analyst Bot',
      role: 'Analyzes attached files and outputs reports.',
      permissionPolicy: 'trusted',
    }) as Item & { id: string; workspacePath: string };

    mkdirSync(botCoord.workspacePath, { recursive: true });
    writeFileSync(join(botCoord.workspacePath, 'brief.md'), '# Q4 Metrics\nRevenue: 120M\n', 'utf8');
    writeFileSync(join(botCoord.workspacePath, '.env'), 'SECRET_KEY=topsecret\n', 'utf8');

    const ownerSess = domains.handlers['conversations.create']!({
      botId: botCoord.id,
      title: 'Owner 1:1',
    }) as Item & { id: string };
    const ownerRun = runtime.runs.start({
      requestId: 'req-p12-owner',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: botCoord.id },
      target: { sessionId: ownerSess.id },
      input: { text: 'Hand off brief.md to Analyst Bot' },
    });
    const ownerPrepared = await domains.prepare(ownerRun);
    const ownerExec = makeFakeExecution(ownerRun, ownerPrepared, async () => ({ decision: 'allow' }));

    // 1. Sensitive path (.env) MUST fail fast before staging.
    await assert.rejects(
      () =>
        domains.callTool(ownerExec, 'att-p12', 'tc-start-env', TOOL_CALL_NAME, {
          name: 'start_bot_task',
          arguments: { botId: botAnalyst.id, request: 'Read env', attachmentPaths: ['.env'] },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );

    // 2. Valid workspace file is staged into target BOT's inputRefs and materialized in attachment-views.
    const task = (await domains.callTool(ownerExec, 'att-p12', 'tc-start-ok', TOOL_CALL_NAME, {
      name: 'start_bot_task',
      arguments: { botId: botAnalyst.id, request: 'Analyze brief.md', attachmentPaths: ['brief.md'] },
    })) as { taskId: string; childRunId: string };

    const childRun = runtime.runs.get(task.childRunId)!;
    assert.equal(childRun.request.inputRefs?.length, 1);
    const childPrepared = await domains.prepare(childRun);
    const childReadPaths = (childPrepared.metadata?.runReadFilePaths as string[] | undefined) ?? [];
    assert.ok(childReadPaths.some((p) => p.includes('attachment-views') && p.endsWith('brief.md')));

    // 3. Simulate child BOT producing a deliverable via attach_file + a dangerous file (which must be skipped).
    const reportMeta = domains.stageRunAttachment!(childRun, {
      name: 'q4-summary.csv',
      mimeType: 'text/csv',
      bytes: Buffer.from('metric,value\nrevenue,120M\n', 'utf8'),
      origin: 'deliverable',
    });
    const dangerousMeta = domains.stageRunAttachment!(childRun, {
      name: 'evil.sh',
      mimeType: 'text/x-shellscript',
      bytes: Buffer.from('#!/bin/sh\necho hi\n', 'utf8'),
      origin: 'deliverable',
    });
    recordRunDeliverableAttachment(store, childRun.id, reportMeta);
    recordRunDeliverableAttachment(store, childRun.id, dangerousMeta);

    const settledChild: Run = {
      ...childRun,
      status: 'succeeded',
      text: 'Summary report attached.',
      endedAt: Date.now(),
    };
    store.put<Run>('runs', settledChild);
    domains.settle(settledChild, childPrepared);

    // 4. Repeated get_bot_task calls return mirrored artifact with readablePath (skipping dangerous .sh) without duplicating blobs.
    const poll1 = (await domains.callTool(ownerExec, 'att-p12', 'tc-poll-1', TOOL_CALL_NAME, {
      name: 'get_bot_task',
      arguments: { taskId: task.taskId },
    })) as {
      task: {
        artifacts?: Array<{ attachmentId: string; name: string; readablePath?: string }>;
      };
    };
    assert.equal(poll1.task.artifacts?.length, 1);
    assert.equal(poll1.task.artifacts?.[0]?.name, 'q4-summary.csv');
    assert.ok(poll1.task.artifacts?.[0]?.readablePath?.includes('attachment-views'));

    // Caller's active execution now has the mirrored artifact path registered in runReadFilePaths!
    const callerReadPaths = (ownerExec.prepared.metadata?.runReadFilePaths as string[] | undefined) ?? [];
    assert.ok(callerReadPaths.includes(poll1.task.artifacts![0]!.readablePath!));

    const poll2 = (await domains.callTool(ownerExec, 'att-p12', 'tc-poll-2', TOOL_CALL_NAME, {
      name: 'get_bot_task',
      arguments: { taskId: task.taskId },
    })) as { task: { artifacts?: Array<{ attachmentId: string }> } };
    assert.equal(poll2.task.artifacts?.[0]?.attachmentId, poll1.task.artifacts?.[0]?.attachmentId);

    // Verify no duplicate mirrored attachment rows were created.
    const mirroredRows = store
      .list<AttachmentMeta>('attachments')
      .filter((a) => a.botId === botCoord.id && a.runId === childRun.id);
    assert.equal(mirroredRows.length, 1);

    // Verify delegation_result system message carries the mirrored attachment for subsequent turns.
    const delMsg = store
      .list<Item & { sessionId?: string; kind?: string; attachments?: AttachmentMeta[] }>('messages')
      .find((m) => m.sessionId === ownerSess.id && m.kind === 'delegation_result');
    assert.equal(delMsg?.attachments?.length, 1);
    assert.equal(delMsg?.attachments?.[0]?.name, 'q4-summary.csv');
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-2b: synchronous delegate_to_bot hands off outbound attachmentPaths and returns readable inbound artifacts in the same turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p12b-sync-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });

  let childReceivedBriefText = '';
  let parentReadMirroredArtifact = '';

  const models: Models = {
    handlers: {},
    execute: async (execution) => {
      const attemptId = execution.attempt({});
      if (execution.run.request.trigger === 'object_call') {
        const readPaths = (execution.prepared.metadata?.runReadFilePaths as string[] | undefined) ?? [];
        const briefPath = readPaths.find((p) => p.endsWith('brief.md'));
        assert.ok(briefPath, 'Target BOT must receive handed-off brief.md in runReadFilePaths');
        const readRes = (await execution.callTool(attemptId, 'child-read', 'read_file', {
          path: briefPath,
        })) as { text: string };
        childReceivedBriefText = readRes.text;

        const targetBot = store.get<Item & { workspacePath: string }>('bots', execution.run.request.executor.id)!;
        mkdirSync(targetBot.workspacePath, { recursive: true });
        writeFileSync(join(targetBot.workspacePath, 'sync-findings.txt'), 'All clear from Analyst\n', 'utf8');
        await execution.callTool(attemptId, 'child-attach', TOOL_CALL_NAME, {
          name: 'attach_file',
          arguments: { path: 'sync-findings.txt' },
        });
        return { text: 'Sync analysis complete.' };
      }

      const targetBotId = String(execution.run.request.input?.text ?? '');
      const delRes = (await execution.callTool(attemptId, 'parent-del', TOOL_CALL_NAME, {
        name: 'delegate_to_bot',
        arguments: {
          botId: targetBotId,
          request: 'Read brief.md and attach findings',
          attachmentPaths: ['brief.md'],
        },
      })) as {
        status: string;
        result: string;
        artifacts?: Array<{ attachmentId: string; name: string; readablePath?: string }>;
      };
      assert.equal(delRes.status, 'succeeded');
      assert.equal(delRes.artifacts?.length, 1);
      assert.equal(delRes.artifacts?.[0]?.name, 'sync-findings.txt');
      assert.ok(delRes.artifacts?.[0]?.readablePath?.includes('attachment-views'));

      // Parent immediately reads the mirrored deliverable in the same turn via read_file!
      const artifactRead = (await execution.callTool(attemptId, 'parent-read-art', 'read_file', {
        path: delRes.artifacts![0]!.readablePath!,
      })) as { text: string };
      parentReadMirroredArtifact = artifactRead.text;

      return { text: 'Delegation and artifact read verified.' };
    },
  };

  runtime.configure(domains, models);
  runtime.resume();

  try {
    const botCoord = domains.handlers['bots.save']!({
      name: 'Coordinator',
      role: 'Delegates synchronously.',
      permissionPolicy: 'trusted',
    }) as Item & { id: string; workspacePath: string };
    const botAnalyst = domains.handlers['bots.save']!({
      name: 'Analyst Bot',
      role: 'Reads brief and attaches findings.',
      permissionPolicy: 'trusted',
    }) as Item & { id: string; workspacePath: string };

    mkdirSync(botCoord.workspacePath, { recursive: true });
    writeFileSync(join(botCoord.workspacePath, 'brief.md'), 'CONFIDENTIAL_BRIEF_PAYLOAD_42\n', 'utf8');

    const sent = domains.handlers['conversations.send']!({
      botId: botCoord.id,
      requestId: 'req-p12b-parent',
      text: botAnalyst.id,
    }) as { runId: string; sessionId: string };

    const settled = await runtime.runs.wait(sent.runId);
    assert.equal(settled.status, 'succeeded');
    assert.match(childReceivedBriefText, /CONFIDENTIAL_BRIEF_PAYLOAD_42/);
    assert.match(parentReadMirroredArtifact, /All clear from Analyst/);

    // Multi-turn persistence (P1-6): mirrored sync deliverable stays readable on a follow-up turn.
    const nextRun = runtime.runs.start({
      requestId: 'req-p12b-turn2',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: botCoord.id },
      target: { sessionId: sent.sessionId },
      input: { text: 'Quote line 1 of sync-findings.txt again' },
    });
    const nextPrepared = await domains.prepare(nextRun);
    const nextReadPaths = (nextPrepared.metadata?.runReadFilePaths as string[] | undefined) ?? [];
    assert.ok(
      nextReadPaths.some((p) => p.includes('attachment-views') && p.endsWith('sync-findings.txt')),
      'Follow-up turn must retain read-only access to mirrored sync delegation deliverables',
    );
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR regressions: cross-object createdBy floor, unbound rollback, M18 principal id, non-owner object_call, update guards, and multi-question attention', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-cr-reg-'));
  const store = openWorkspace(dir);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir, aclStore });

  try {
    const botA = domains.handlers['bots.save']!({
      name: 'Bot A',
      role: 'Trusted coordinator',
      permissionPolicy: 'trusted',
    }) as Item & { id: string; name: string; workspacePath: string };
    const botB = domains.handlers['bots.save']!({
      name: 'Bot B',
      role: 'Target specialist',
      permissionPolicy: 'ask',
    }) as Item & { id: string; name: string; workspacePath: string };
    const lowRiskFlow = domains.handlers['flows.save']!({
      definition: {
        name: 'Quiet Digest Flow',
        goal: 'Summarize notes',
        steps: [{ id: 's1', kind: 'instruction', instruction: 'Summarize' }],
        output: 'summary',
      },
    }) as Item & { id: string };

    const sessA = domains.handlers['conversations.create']!({ botId: botA.id, title: 'Owner 1:1' }) as Item & {
      id: string;
    };
    const sessB = domains.handlers['conversations.create']!({ botId: botB.id, title: 'Bot B Daily' }) as Item & {
      id: string;
    };

    // Seed a schedule targeting Bot B that was CREATED BY Bot A (createdBy === Bot A), plus a Flow schedule created by Bot A.
    const createdByASchedForB = '30000001-0000-4000-8000-000000000001';
    const createdByASchedForFlow = '30000002-0000-4000-8000-000000000002';
    const deletedOtherBotSched = '30000003-0000-4000-8000-000000000003';
    store.put<ScheduleRuleRecord>('schedules', {
      id: createdByASchedForB,
      version: 1,
      owner: { kind: 'bot', id: botB.id },
      createdBy: { kind: 'bot', id: botA.id },
      name: 'Bot B Morning',
      mode: 'bot',
      targetId: botB.id,
      sessionId: sessB.id,
      instruction: 'Check metrics',
      enabled: true,
      silentByDefault: true,
      urgent: true,
      frequency: 'daily',
      time: '08:00',
      timeZone: 'UTC',
      nextAt: Date.now() + 3600_000,
    });
    store.put<ScheduleRuleRecord>('schedules', {
      id: createdByASchedForFlow,
      version: 1,
      owner: { kind: 'bot', id: botA.id },
      createdBy: { kind: 'bot', id: botA.id },
      name: 'Flow Daily',
      mode: 'flow',
      targetId: lowRiskFlow.id,
      input: {},
      enabled: true,
      frequency: 'daily',
      time: '09:00',
      timeZone: 'UTC',
      nextAt: Date.now() + 3600_000,
    });
    store.put<ScheduleRuleRecord>('schedules', {
      id: deletedOtherBotSched,
      version: 2,
      owner: { kind: 'bot', id: botB.id },
      name: 'Secret Deleted Job',
      mode: 'bot',
      targetId: botB.id,
      instruction: 'Secret',
      enabled: false,
      deleted: true,
      frequency: 'daily',
      time: '10:00',
      timeZone: 'UTC',
    });

    const ownerRunA = runtime.runs.start({
      requestId: 'req-cr-owner-a',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: botA.id },
      target: { sessionId: sessA.id },
      input: { text: 'Manage schedules' },
    });
    const ownerPrepA = await domains.prepare(ownerRunA);
    const approvals: Data[] = [];
    const ownerExecA = makeFakeExecution(ownerRunA, ownerPrepA, async (_kind, details) => {
      approvals.push(details);
      return { decision: 'allow' };
    });

    // 1. [P1-5] Cross-BOT schedule_update with bindToCurrentSession: false MUST throw INVALID_FIELD and keep sessionId intact.
    await assert.rejects(
      () =>
        domains.callTool(ownerExecA, 'att-cr', 'tc-unbind-b', TOOL_CALL_NAME, {
          name: 'schedule_update',
          arguments: { scheduleId: createdByASchedForB, bindToCurrentSession: false },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
    );
    assert.equal(store.get<ScheduleRuleRecord>('schedules', createdByASchedForB)?.sessionId, sessB.id);

    // 2. [P0-1 + P1-5] Even in trusted mode with createdBy === Bot A, schedule_update on Bot B MUST require
    //    non-bypassable privilege_escalation approval AND preserve createdBy / silentByDefault / urgent.
    approvals.length = 0;
    await domains.callTool(ownerExecA, 'att-cr', 'tc-upd-b', TOOL_CALL_NAME, {
      name: 'schedule_update',
      arguments: { scheduleId: createdByASchedForB, time: '08:30' },
    });
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]?.safetyFloorCategory, 'privilege_escalation');
    assert.equal(approvals[0]?.nonBypassableOnTrustedUpgrade, true);
    assert.match(String(approvals[0]?.argumentSummary ?? ''), /"crossObject":true/);
    const updatedB = store.get<ScheduleRuleRecord>('schedules', createdByASchedForB)!;
    assert.equal(updatedB.createdBy?.id, botA.id);
    assert.equal(updatedB.silentByDefault, true);
    assert.equal(updatedB.urgent, true);
    assert.equal(updatedB.sessionId, sessB.id);

    // 3. [P0-1] Even in trusted mode with createdBy === Bot A, pausing & deleting Bot B's or Flow's schedule
    //    MUST require non-bypassable privilege_escalation approval (0 silent bypasses).
    approvals.length = 0;
    await domains.callTool(ownerExecA, 'att-cr', 'tc-pause-b', TOOL_CALL_NAME, {
      name: 'schedule_set_enabled',
      arguments: { scheduleId: createdByASchedForB, enabled: false },
    });
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]?.safetyFloorCategory, 'privilege_escalation');
    assert.equal(approvals[0]?.nonBypassableOnTrustedUpgrade, true);

    approvals.length = 0;
    await domains.callTool(ownerExecA, 'att-cr', 'tc-pause-flow', TOOL_CALL_NAME, {
      name: 'schedule_set_enabled',
      arguments: { scheduleId: createdByASchedForFlow, enabled: false },
    });
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]?.safetyFloorCategory, 'privilege_escalation');
    assert.equal(approvals[0]?.nonBypassableOnTrustedUpgrade, true);

    approvals.length = 0;
    await domains.callTool(ownerExecA, 'att-cr', 'tc-del-b', TOOL_CALL_NAME, {
      name: 'schedule_delete',
      arguments: { scheduleId: createdByASchedForB },
    });
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]?.safetyFloorCategory, 'privilege_escalation');
    assert.equal(approvals[0]?.nonBypassableOnTrustedUpgrade, true);

    approvals.length = 0;
    await domains.callTool(ownerExecA, 'att-cr', 'tc-del-flow', TOOL_CALL_NAME, {
      name: 'schedule_delete',
      arguments: { scheduleId: createdByASchedForFlow },
    });
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]?.safetyFloorCategory, 'privilege_escalation');
    assert.equal(approvals[0]?.nonBypassableOnTrustedUpgrade, true);

    // 4. [P0-4] Non-owner with canToggleSchedules=true MUST NOT receive schedule_set_enabled during object_call,
    //    and direct invocation of schedule_set_enabled on object_call MUST fail with TOOL_NOT_AVAILABLE.
    const alicePolicy = aclStore.savePrincipal({
      displayName: 'Alice',
      preset: 'family',
      bots: { grants: { [botA.id]: 'chat_shared', [botB.id]: 'chat_shared' } },
      flows: { defaultMode: 'none', canToggleSchedules: true },
    });
    const nonOwnerObjectCallRun = runtime.runs.start({
      requestId: 'req-cr-nonowner-objcall',
      trigger: 'object_call',
      executor: { kind: 'bot', id: botB.id },
      target: { sessionId: sessB.id },
      input: { text: 'Check schedule' },
      origin: { principalId: alicePolicy.id },
    });
    const nonOwnerObjSpecs = scheduleSpecsForRun(nonOwnerObjectCallRun, alicePolicy).map((s) => s.name);
    assert.deepEqual(nonOwnerObjSpecs, ['schedule_list', 'schedule_get']);
    const nonOwnerObjPrep = await domains.prepare(nonOwnerObjectCallRun);
    const nonOwnerObjExec = makeFakeExecution(nonOwnerObjectCallRun, nonOwnerObjPrep, async () => ({
      decision: 'allow',
    }));
    await assert.rejects(
      () =>
        domains.callTool(nonOwnerObjExec, 'att-cr', 'tc-nonowner-obj-toggle', TOOL_CALL_NAME, {
          name: 'schedule_set_enabled',
          arguments: { scheduleId: deletedOtherBotSched, enabled: true },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'TOOL_NOT_AVAILABLE',
    );

    // 5. [P1-7] Unauthorized caller on a deleted schedule (has canToggleSchedules=true so tool is registered,
    //    but botB is read_only) MUST receive ACL_FORBIDDEN, never SCHEDULE_DELETED.
    const readonlyAlicePolicy = aclStore.savePrincipal({
      displayName: 'Alice RO',
      preset: 'family',
      bots: { grants: { [botB.id]: 'read_only' } },
      flows: { defaultMode: 'none', canToggleSchedules: true },
    });
    const roSess = domains.handlers['conversations.create']!({
      botId: botB.id,
      title: 'Alice RO',
      ownerPrincipalId: readonlyAlicePolicy.id,
      visibility: 'private',
    }) as Item & { id: string };
    const roRun = runtime.runs.start({
      requestId: 'req-cr-ro-del',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: botB.id },
      target: { sessionId: roSess.id },
      input: { text: 'Toggle deleted' },
      origin: { principalId: readonlyAlicePolicy.id },
    });
    const roPrep = await domains.prepare(roRun);
    const roExec = makeFakeExecution(roRun, roPrep, async () => ({ decision: 'allow' }));
    await assert.rejects(
      () =>
        domains.callTool(roExec, 'att-cr', 'tc-ro-del-toggle', TOOL_CALL_NAME, {
          name: 'schedule_set_enabled',
          arguments: { scheduleId: deletedOtherBotSched, enabled: true },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'ACL_FORBIDDEN',
    );

    // 6. [P0-3] isRunVisibleToPrincipal MUST match principalPolicy.id for non-owner group_message runs.
    const aliceGroupRun: Run = {
      id: 'run-alice-group-cr',
      request: {
        requestId: 'req-alice-group-cr',
        trigger: 'group_message',
        executor: { kind: 'bot', id: botA.id },
        target: { groupChatId: 'gc-1', sessionId: 'gs-1' },
        input: { text: 'Hi group' },
        origin: { principalId: alicePolicy.id },
      },
      status: 'running',
      lastSeq: 0,
      text: '',
      steps: [],
      createdAt: Date.now(),
    };
    const ownerGroupRun: Run = {
      ...aliceGroupRun,
      id: 'run-owner-group-cr',
      request: { ...aliceGroupRun.request, origin: { principalId: 'owner' } },
    };
    assert.equal(isRunVisibleToPrincipal(store, aliceGroupRun, alicePolicy), true);
    assert.equal(isRunVisibleToPrincipal(store, ownerGroupRun, alicePolicy), false);

    // 7. [P2-11] buildPendingAttentionSummary falls back to details.questions[0].question for multi-question ask_user.
    const multiQRunId = 'run-multi-q-cr';
    store.put<AttentionRecord>('attention_requests', {
      id: 'att-multi-q-cr',
      version: 1,
      runId: multiQRunId,
      kind: 'input',
      status: 'pending',
      details: {
        type: 'ask_user',
        questions: [{ id: 'q1', question: 'Which environment should we deploy to?' }],
      },
      createdAt: Date.now(),
    });
    const multiQSummary = buildPendingAttentionSummary(store, multiQRunId);
    assert.equal(multiQSummary?.summary, 'Which environment should we deploy to?');

    // 8. [P0-2 + P2-9] Two-phase unbound staging rolls back cleanly on mid-batch failure AND idempotent replay.
    const attachments = createAttachments(store, dir);
    mkdirSync(botA.workspacePath, { recursive: true });
    const goodFile = join(botA.workspacePath, 'good.txt');
    writeFileSync(goodFile, 'hello handoff\n', 'utf8');
    const missingFile = join(botA.workspacePath, 'does-not-exist.txt');

    await assert.rejects(
      () =>
        Promise.resolve().then(() =>
          stageOutboundHandoffFiles({
            attachments,
            files: [
              { requestedPath: 'good.txt', realPath: goodFile, name: 'good.txt', bytes: 14 },
              { requestedPath: 'does-not-exist.txt', realPath: missingFile, name: 'does-not-exist.txt', bytes: 10 },
            ],
            targetBotId: botB.id,
            callerBotName: botA.name,
            principalId: 'owner',
          }),
        ),
      (err: unknown) => err instanceof HostError && err.code === 'RESOURCE_UNREADABLE',
    );
    const remainingAfterPartialFail = store.list<AttachmentMeta>('attachments').filter((a) => a.botId === botB.id);
    assert.equal(remainingAfterPartialFail.length, 0, 'Mid-batch staging failure must leave zero attachment rows');

    // Stage one file, simulate idempotent replay where acceptedInputRefs does NOT contain the new staged ID.
    const stagedReplay = stageOutboundHandoffFiles({
      attachments,
      files: [{ requestedPath: 'good.txt', realPath: goodFile, name: 'good.txt', bytes: 14 }],
      targetBotId: botB.id,
      callerBotName: botA.name,
      principalId: 'owner',
    });
    assert.equal(stagedReplay.length, 1);
    assert.equal(attachments.blobExists(stagedReplay[0]!.id), true);
    finalizeStagedHandoffFiles({
      attachments,
      targetBotId: botB.id,
      staged: stagedReplay,
      acceptedInputRefs: ['some-earlier-run-att-id'],
      sessionId: sessB.id,
      childRunId: 'child-replay-run',
    });
    assert.equal(store.get('attachments', stagedReplay[0]!.id), undefined);
    assert.equal(attachments.blobExists(stagedReplay[0]!.id), false);

    // 9. [P1-6] Failed child run deliverables MUST NOT be mirrored by get_bot_task.
    const failedTask = (await domains.callTool(ownerExecA, 'att-cr', 'tc-start-fail-child', TOOL_CALL_NAME, {
      name: 'start_bot_task',
      arguments: { botId: botB.id, request: 'Will fail after attaching' },
    })) as { taskId: string; childRunId: string };
    const failChildRun = runtime.runs.get(failedTask.childRunId)!;
    const failChildPrep = await domains.prepare(failChildRun);
    const leakedDraft = domains.stageRunAttachment!(failChildRun, {
      name: 'half-baked.csv',
      mimeType: 'text/csv',
      bytes: Buffer.from('partial,data\n', 'utf8'),
      origin: 'deliverable',
    });
    recordRunDeliverableAttachment(store, failChildRun.id, leakedDraft);
    const settledFailed: Run = {
      ...failChildRun,
      status: 'failed',
      error: 'MODEL_ERROR',
      text: 'Partial text',
      endedAt: Date.now(),
    };
    store.put<Run>('runs', settledFailed);
    domains.settle(settledFailed, failChildPrep);
    const pollFailed = (await domains.callTool(ownerExecA, 'att-cr', 'tc-poll-failed', TOOL_CALL_NAME, {
      name: 'get_bot_task',
      arguments: { taskId: failedTask.taskId },
    })) as { task: { status: string; artifacts?: unknown[] } };
    assert.equal(pollFailed.task.status, 'failed');
    assert.equal(pollFailed.task.artifacts, undefined, 'Failed child run must not mirror deliverables');
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
