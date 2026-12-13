import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HostError, type Item, type Run, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createBotAutoCompactor } from '../domains/bots/auto-compaction';
import { createBotRunLifecycle } from '../domains/bots/run-lifecycle';
import { createScheduleDigestStore } from '../domains/bots/schedule-digests';
import type { Bot, Message, Session, SessionSyncWatermark } from '../domains/bots/types';
import type { ProactiveConfigRecord } from '../domains/proactive';
import { settleProactiveRun, type SettlementDeps } from '../domains/proactive/settlement';
import { openWorkspace } from '../storage/sqlite';
import { createTurnContextSessionStore, type TurnContextSessionStore } from './turn-context';

function makeBotAndSession(store: Store, now = 1_700_000_000_000) {
  const bot: Bot = {
    id: 'bot-1',
    version: 1,
    name: 'Watcher Bot',
    role: 'Monitors repositories and schedules.',
    permissionPolicy: 'workspace_auto',
    archived: false,
    historyEpoch: 1,
    createdAt: now,
    updatedAt: now,
  };
  const session: Session = {
    id: 'sess-1',
    version: 1,
    botId: bot.id,
    title: 'Main Chat',
    purpose: 'chat',
    archived: false,
    historyEpoch: 1,
    createdAt: now,
    updatedAt: now,
    nextSeq: 1,
    completedSeq: 0,
  };
  store.put<Bot>(STORE_TABLES.bots, bot);
  store.put<Session>(STORE_TABLES.bot_sessions, session);
  return { bot, session };
}

function makeLifecycleHarness(store: Store, options?: { turnContextSessions?: TurnContextSessionStore }) {
  const sessionMessages = (botId: string, sessionId: string): Message[] =>
    store
      .list<Message>(STORE_TABLES.messages)
      .filter((m) => m.botId === botId && m.sessionId === sessionId)
      .sort((a, b) => a.seq - b.seq);

  const writeMessage = (session: Session, role: Message['role'], body: string, fields?: Partial<Message>): Message => {
    const fresh = store.get<Session>(STORE_TABLES.bot_sessions, session.id) ?? session;
    const seq = fresh.nextSeq;
    const msg: Message = {
      id: fields?.id ?? `msg-${seq}`,
      botId: fresh.botId,
      sessionId: fresh.id,
      seq,
      role,
      text: body,
      createdAt: fields?.createdAt ?? Date.now(),
      ...fields,
    };
    store.put<Message>(STORE_TABLES.messages, msg);
    store.put<Session>(STORE_TABLES.bot_sessions, {
      ...fresh,
      nextSeq: seq + 1,
      completedSeq: fields?.completedSeq ?? fresh.completedSeq,
      updatedAt: Date.now(),
    });
    return msg;
  };

  const memory = () => ({ items: [], essentialItems: [], epoch: 1, searchableCount: 0 });
  const autoCompactor = createBotAutoCompactor({
    store,
    memory,
    sessionMessages,
    latestSessionReportedTokens: () => undefined,
    writeMessage,
  });
  const scheduleDigests = createScheduleDigestStore(store);

  const audits: Array<{ outcome: string; reason?: string; runId?: string }> = [];
  const proactiveDeps: SettlementDeps = {
    store,
    nowFn: () => Date.UTC(2026, 11, 10, 1, 8, 0),
    proactiveConfigsTable: STORE_TABLES.proactive_configs,
    getConfig: (botId) =>
      store.get<ProactiveConfigRecord>(STORE_TABLES.proactive_configs, botId) ?? {
        id: botId,
        version: 1,
        botId,
        enabled: true,
        cadence: 'twice_daily' as const,
        checklistItems: [],
        openLoops: [],
        consecutiveFailures: 0,
        dailyNotificationCap: 5,
        dailyTokenBudget: 200_000,
        updatedAt: Date.UTC(2026, 11, 10, 1, 0, 0),
      },
    effectiveQuietHours: () => ({
      enabled: false,
      start: '23:00',
      end: '08:00',
      timeZone: 'Asia/Shanghai',
      allowUrgent: true,
    }),
    ensurePrimaryChatSession: (botId) => store.list<Session>(STORE_TABLES.bot_sessions).find((s) => s.botId === botId)!,
    computeNextWake: () => Date.UTC(2026, 11, 10, 5, 0, 0),
    recordAudit: (entry) => {
      audits.push({ outcome: entry.outcome, reason: entry.reason, runId: entry.runId });
    },
    consumeStagedFeedback: () => undefined,
    consumeStagedBriefingQueue: () => undefined,
    deferToBriefing: () => {},
  };

  const turnContextSessions = options?.turnContextSessions ?? createTurnContextSessionStore({ store });
  const lifecycle = createBotRunLifecycle({
    store,
    memory,
    getActiveBot: (botId) => store.get<Bot>(STORE_TABLES.bots, botId)!,
    getSession: (_botId, sessionId) => store.get<Session>(STORE_TABLES.bot_sessions, sessionId)!,
    sessionMessages,
    writeMessage,
    autoCompactor,
    scheduleDigests,
    turnContextSessions,
    onProactiveSettle: (run, opts) => settleProactiveRun(proactiveDeps, run, opts),
  });

  return { lifecycle, writeMessage, sessionMessages, turnContextSessions, proactiveDeps, audits };
}

test('createBotRunLifecycle.prepare accepts 25,000-char instruction (up to 100,000) and rejects >100,000', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-instr-limit-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  try {
    const { bot, session } = makeBotAndSession(store);
    const { lifecycle, writeMessage } = makeLifecycleHarness(store);

    const longText = 'x'.repeat(25_000);
    const userMsg = writeMessage(session, 'user', longText, { id: 'u-long', runId: 'run-long' });
    const run: Run = {
      id: 'run-long',
      status: 'running',
      createdAt: 1_700_000_000_100,
      lastSeq: 1,
      text: '',
      request: {
        requestId: 'req-long',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: session.id },
        input: { text: longText, messageId: userMsg.id },
      },
    };

    const prepared = await lifecycle.prepare(run);
    assert.equal(prepared.messages.at(-1)?.content, longText);

    const tooLongRun: Run = {
      ...run,
      id: 'run-too-long',
      request: {
        ...run.request,
        requestId: 'req-too-long',
        input: { text: 'y'.repeat(100_001) },
      },
    };
    await assert.rejects(
      () => lifecycle.prepare(tooLongRun),
      (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('TurnContextSessionStore persists, migrates legacy fallback, and atomically resets syncWatermark', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-wm-store-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  try {
    const sessionsA = createTurnContextSessionStore({ store });
    const legacyWatermark: SessionSyncWatermark = {
      memoryEpoch: 1,
      compactionId: 'root',
      lastSchedulePushSeq: 7,
      rosterFingerprint: 'legacy-fp',
    };

    // Seamless fallback read from legacy session.syncWatermark before migration.
    assert.deepEqual(sessionsA.getSyncWatermark('sess-wm-1', legacyWatermark), legacyWatermark);

    // Persisting syncWatermark via setSyncWatermark overrides legacy fallback and survives restart.
    const nextWm: SessionSyncWatermark = {
      memoryEpoch: 2,
      compactionId: 'root',
      lastSchedulePushSeq: 15,
      rosterFingerprint: 'fp-v2',
    };
    sessionsA.setSyncWatermark('sess-wm-1', nextWm);
    assert.deepEqual(sessionsA.getSyncWatermark('sess-wm-1', legacyWatermark), nextWm);

    // Atomic commit alongside delivered deltas in a single write.
    let putCalls = 0;
    const origPut = store.put.bind(store);
    store.put = (<T extends Item>(table: string, item: T): T => {
      if (table === STORE_TABLES.turn_context_states) putCalls += 1;
      return origPut(table, item);
    }) as typeof store.put;

    const prepared = sessionsA.prepare('sess-wm-1', {
      sameCompactionSegment: true,
      memoryDeltaLines: ['Prefer compact diffs.'],
    });
    assert.equal(prepared.sections.length, 1);
    const committedWm: SessionSyncWatermark = {
      ...nextWm,
      memoryEpoch: 3,
      lastSchedulePushSeq: 22,
    };
    prepared.commit(committedWm);
    assert.equal(putCalls, 1, 'commit(syncWatermark) must persist delivered + syncWatermark atomically in one write');

    // Simulate process restart.
    const sessionsB = createTurnContextSessionStore({ store });
    assert.deepEqual(sessionsB.getSyncWatermark('sess-wm-1', legacyWatermark), committedWm);
    const repeat = sessionsB.prepare('sess-wm-1', {
      sameCompactionSegment: true,
      memoryDeltaLines: ['Prefer compact diffs.'],
    });
    assert.equal(repeat.sections.length, 0);

    // Reset clears both delivered deltas and syncWatermark, and does not resurrect stale legacy fallback
    // even across a process restart before the next turn completes.
    sessionsB.reset('sess-wm-1');
    assert.equal(sessionsB.getSyncWatermark('sess-wm-1', legacyWatermark), undefined);
    const sessionsC = createTurnContextSessionStore({ store });
    assert.equal(
      sessionsC.getSyncWatermark('sess-wm-1', legacyWatermark),
      undefined,
      'reset must persist across restart so legacyFallback is never resurrected',
    );
    // Deleting the session must still remove the persisted reset record completely.
    sessionsC.delete('sess-wm-1');
    assert.equal(store.get(STORE_TABLES.turn_context_states, 'sess-wm-1'), undefined);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createBotRunLifecycle uses TurnContextSessionStore as single authoritative syncWatermark store', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-lifecycle-wm-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  try {
    const { bot, session } = makeBotAndSession(store);
    const { lifecycle, writeMessage, turnContextSessions } = makeLifecycleHarness(store);

    // Seed an answered Turn 0 so mirrored schedule pushes are not leading assistant history.
    const u0 = writeMessage(session, 'user', 'Initial check-in', { id: 'u-0', runId: 'run-0' });
    writeMessage(session, 'assistant', 'Ready.', {
      id: 'a-0',
      runId: 'run-0',
      userMessageId: u0.id,
      completedSeq: 1,
    });
    // Mirrored schedule push at seq 3 (already covered by legacy watermark) and seq 4 (fresh).
    const push1 = writeMessage(session, 'assistant', 'Old push', {
      id: 'push-1',
      trigger: { kind: 'schedule_push', label: 'Daily' },
    });
    const push2 = writeMessage(session, 'assistant', 'Fresh push after watermark', {
      id: 'push-2',
      trigger: { kind: 'schedule_push', label: 'Daily' },
    });
    // Seed a legacy syncWatermark on bot_sessions to verify migration & cleanup on settle.
    const seededSession = store.get<Session>(STORE_TABLES.bot_sessions, session.id)!;
    store.put<Session>(STORE_TABLES.bot_sessions, {
      ...seededSession,
      syncWatermark: { compactionId: 'root', lastSchedulePushSeq: push1.seq },
    });

    const u1 = writeMessage(session, 'user', 'Check updates', { id: 'u-1', runId: 'run-1' });
    const run1: Run = {
      id: 'run-1',
      status: 'running',
      createdAt: 1_700_000_001_000,
      lastSeq: 1,
      text: '',
      request: {
        requestId: 'req-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: session.id },
        input: { text: 'Check updates', messageId: u1.id },
      },
    };
    const prep1 = await lifecycle.prepare(run1);
    const prompt1 = prep1.messages.at(-1)?.content ?? '';
    assert.ok(prompt1.includes('Fresh push after watermark'), 'legacy watermark fallback must surface seq > 3 pushes');
    assert.equal(prompt1.includes('Old push'), false, 'seq <= legacy lastSchedulePushSeq must not be re-injected');

    lifecycle.settle({ ...run1, status: 'succeeded', text: 'All caught up.' }, prep1);

    // Authoritative watermark now lives in TurnContextSessionStore, NOT bot_sessions.
    const storedSession = store.get<Session>(STORE_TABLES.bot_sessions, session.id)!;
    assert.equal(storedSession.syncWatermark, undefined, 'bot_sessions must no longer store syncWatermark');
    const persistedWm = turnContextSessions.getSyncWatermark(session.id);
    assert.equal(persistedWm?.lastSchedulePushSeq, push2.seq);

    // Restarted store + lifecycle must read lastSchedulePushSeq from SQLite turn_context_states.
    const restartedStore = createTurnContextSessionStore({ store });
    const { lifecycle: lifecycle2 } = makeLifecycleHarness(store, { turnContextSessions: restartedStore });
    writeMessage(session, 'assistant', 'Newer push after restart', {
      id: 'push-3',
      trigger: { kind: 'schedule_push', label: 'Daily' },
    });
    const u2 = writeMessage(session, 'user', 'Anything new?', { id: 'u-2', runId: 'run-2' });
    const run2: Run = {
      ...run1,
      id: 'run-2',
      createdAt: 1_700_000_002_000,
      request: {
        ...run1.request,
        requestId: 'req-2',
        input: { text: 'Anything new?', messageId: u2.id },
      },
    };
    const prep2 = await lifecycle2.prepare(run2);
    const prompt2 = prep2.messages.at(-1)?.content ?? '';
    assert.ok(prompt2.includes('Newer push after restart'));
    assert.equal(prompt2.includes('Fresh push after watermark'), false);

    // Resetting TurnContextSessionStore clears syncWatermark cleanly.
    restartedStore.reset(session.id);
    assert.equal(restartedStore.getSyncWatermark(session.id), undefined);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('settleProactiveRun treats scheduled/proactive MODEL_TOOL_LOOP_DETECTED after explicit noUpdate (with zero steers) as quiet success', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-quiet-loop-proactive-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  try {
    makeBotAndSession(store);
    const { proactiveDeps, audits } = makeLifecycleHarness(store);

    // 1. Scheduled run called schedule_report_no_update, then hit MODEL_TOOL_LOOP_DETECTED with zero steers.
    const schedRun: Run = {
      id: 'run-sched-loop',
      status: 'failed',
      error: 'MODEL_TOOL_LOOP_DETECTED',
      errorDetail: { reason: 'MODEL_TOOL_LOOP_DETECTED' },
      needsVerification: true,
      modelRetryAt: 1_700_000_010_000,
      createdAt: 1_700_000_000_000,
      endedAt: 1_700_000_005_000,
      lastSeq: 3,
      text: '',
      steps: [
        {
          id: 'step-1',
          kind: 'tool',
          name: 'schedule_report_no_update',
          label: 'Report no update',
          status: 'confirmed',
          startedAt: 1_700_000_001_000,
          endedAt: 1_700_000_001_100,
        },
      ],
      request: {
        requestId: 'sched:1',
        trigger: 'schedule',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
        origin: { scheduleId: 'sched-1', sourceLabel: 'Hourly Check' },
        input: { instruction: 'Check status', silentByDefault: true },
      },
    };
    store.put<Run>(STORE_TABLES.runs, schedRun);
    store.put(STORE_TABLES.flow_no_update_stage, { id: schedRun.id, reason: 'Nothing changed since last check' });

    const schedOutcome = settleProactiveRun(proactiveDeps, schedRun);
    assert.equal(schedOutcome.suppressChatMessage, true);
    assert.notEqual(schedOutcome.urgent, true);
    assert.equal(audits.at(-1)?.outcome, 'silent');
    assert.equal(audits.at(-1)?.reason, 'Nothing changed since last check');
    // settleProactiveRun must NOT directly mutate STORE_TABLES.runs out-of-band; it returns runPatch instead.
    assert.equal(store.get<Run>(STORE_TABLES.runs, schedRun.id)?.status, 'failed');
    assert.ok(schedOutcome.runPatch, 'quietTrailingLoop must return runPatch on ProactiveSettleOutcome');
    assert.equal(schedOutcome.runPatch?.status, 'succeeded');
    assert.equal(schedOutcome.runPatch?.error, undefined);
    assert.equal(schedOutcome.runPatch?.errorDetail, undefined);
    assert.equal(schedOutcome.runPatch?.switchOffer, undefined);
    assert.equal(schedOutcome.runPatch?.needsVerification, undefined);
    assert.equal(schedOutcome.runPatch?.modelRetryAt, undefined);
    assert.equal(schedOutcome.runPatch?.result?.noUpdate, true);
    assert.equal(schedOutcome.runPatch?.result?.noUpdateReason, 'Nothing changed since last check');

    // 2. Heartbeat run called proactive_stay_silent with innerJournal, then hit MODEL_TOOL_LOOP_DETECTED.
    const hbRun: Run = {
      ...schedRun,
      id: 'run-hb-loop',
      steps: [
        {
          id: 'step-hb-1',
          kind: 'tool',
          name: 'proactive_stay_silent',
          label: 'Stay silent (no update)',
          status: 'confirmed',
          startedAt: 1_700_000_001_000,
          endedAt: 1_700_000_001_100,
        },
      ],
      request: {
        requestId: 'hb:1',
        trigger: 'proactive',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
        origin: { kind: 'heartbeat', sourceLabel: 'Initiative' },
        input: { instruction: 'Reflect quietly', silentByDefault: true },
      },
    };
    store.put<Run>(STORE_TABLES.runs, hbRun);
    store.put(STORE_TABLES.flow_no_update_stage, {
      id: hbRun.id,
      reason: 'All quiet on open loops',
      innerJournal: 'Checked repo; still clean.',
    });

    const hbOutcome = settleProactiveRun(proactiveDeps, hbRun);
    assert.equal(hbOutcome.suppressChatMessage, true);
    assert.notEqual(hbOutcome.urgent, true);
    assert.equal(audits.at(-1)?.outcome, 'silent');
    const cfg = proactiveDeps.getConfig('bot-1');
    assert.equal(cfg.consecutiveFailures ?? 0, 0);
    assert.equal(cfg.innerJournal, 'Checked repo; still clean.');
    assert.equal(store.get<Run>(STORE_TABLES.runs, hbRun.id)?.status, 'failed');
    assert.equal(hbOutcome.runPatch?.status, 'succeeded');
    assert.equal(hbOutcome.runPatch?.needsVerification, undefined);
    assert.equal(hbOutcome.runPatch?.modelRetryAt, undefined);
    assert.equal(hbOutcome.runPatch?.result?.noUpdate, true);
    assert.equal(hbOutcome.runPatch?.result?.proactiveInnerJournal, 'Checked repo; still clean.');

    // 3. Guardrail: if user steered the run, MODEL_TOOL_LOOP_DETECTED MUST still settle as failed.
    const steeredRun: Run = {
      ...schedRun,
      id: 'run-steered-loop',
      steeredInputs: [{ id: 'steer-1', text: 'Actually send me the logs', createdAt: 1_700_000_002_000 }],
    };
    store.put<Run>(STORE_TABLES.runs, steeredRun);
    store.put(STORE_TABLES.flow_no_update_stage, { id: steeredRun.id, reason: 'Initial quiet' });

    const steeredOutcome = settleProactiveRun(proactiveDeps, steeredRun);
    assert.equal(steeredOutcome.urgent, true);
    assert.equal(audits.at(-1)?.outcome, 'failed');
    assert.equal(store.get<Run>(STORE_TABLES.runs, steeredRun.id)?.status, 'failed');

    // 4. Guardrail: if proactive_stay_silent FAILED (never succeeded / never staged), MUST remain failed.
    const unrecordedRun: Run = {
      ...schedRun,
      id: 'run-unrecorded-loop',
      steps: [
        {
          id: 'step-bad',
          kind: 'tool',
          name: 'proactive_stay_silent',
          label: 'Stay silent',
          status: 'failed',
          error: 'INVALID_FIELD',
          startedAt: 1_700_000_001_000,
          endedAt: 1_700_000_001_100,
        },
      ],
    };
    store.put<Run>(STORE_TABLES.runs, unrecordedRun);
    const unrecordedOutcome = settleProactiveRun(proactiveDeps, unrecordedRun);
    assert.equal(unrecordedOutcome.urgent, true);
    assert.equal(audits.at(-1)?.outcome, 'failed');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createBotRunLifecycle.settle promotes trailing MODEL_TOOL_LOOP_DETECTED after schedule_report_no_update to quiet success without writing a chat turn', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-quiet-loop-lifecycle-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  try {
    makeBotAndSession(store);
    const { lifecycle, audits, sessionMessages } = makeLifecycleHarness(store);

    const run: Run = {
      id: 'run-lifecycle-quiet-loop',
      status: 'failed',
      error: 'MODEL_TOOL_LOOP_DETECTED',
      errorDetail: { reason: 'MODEL_TOOL_LOOP_DETECTED' },
      needsVerification: true,
      modelRetryAt: 1_700_000_009_000,
      switchOffer: {
        routeId: 'route-1',
        routeName: 'Default Route',
        reason: 'MODEL_TOOL_LOOP_DETECTED',
        candidate: {
          connectionId: 'conn-2',
          connectionName: 'Fallback',
          modelId: 'model-2',
          modelName: 'Fallback Model',
          harness: 'pi',
          selection: { kind: 'direct', connectionId: 'conn-2', modelId: 'model-2' },
          crossConnection: true,
          requiresHandoff: false,
        },
      },
      createdAt: 1_700_000_000_000,
      endedAt: 1_700_000_004_000,
      lastSeq: 2,
      text: 'Checking again...',
      steps: [
        {
          id: 's1',
          kind: 'tool',
          name: 'schedule_report_no_update',
          label: 'Report no update',
          status: 'confirmed',
          startedAt: 1_700_000_001_000,
          endedAt: 1_700_000_001_050,
        },
      ],
      request: {
        requestId: 'sched:quiet-loop',
        trigger: 'schedule',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
        origin: { scheduleId: 'sched-q1', sourceLabel: 'Nightly Watch' },
        input: { instruction: 'Check nightly status', silentByDefault: true },
      },
    };
    store.put<Run>(STORE_TABLES.runs, run);
    store.put(STORE_TABLES.flow_no_update_stage, { id: run.id, reason: 'No changes found' });

    const patch = lifecycle.settle(run, undefined);
    const settled: Run = { ...run, ...(patch ?? {}) };
    assert.equal(settled.status, 'succeeded');
    assert.equal(settled.error, undefined);
    assert.equal(settled.errorDetail, undefined);
    assert.equal(settled.switchOffer, undefined);
    assert.equal(settled.needsVerification, undefined);
    assert.equal(settled.modelRetryAt, undefined);
    assert.equal(settled.result?.noUpdate, true);
    assert.equal(settled.result?.noUpdateReason, 'No changes found');
    assert.equal(audits.at(-1)?.outcome, 'silent');
    assert.equal(sessionMessages('bot-1', 'sess-1').length, 0, 'quiet loop must not write any chat message');

    // Guardrail: steered scheduled run hitting MODEL_TOOL_LOOP_DETECTED MUST remain failed.
    const steeredRun: Run = {
      ...run,
      id: 'run-lifecycle-steered-loop',
      steeredInputs: [{ id: 'steer-1', text: 'Send full summary anyway', createdAt: 1_700_000_002_000 }],
    };
    store.put<Run>(STORE_TABLES.runs, steeredRun);
    store.put(STORE_TABLES.flow_no_update_stage, { id: steeredRun.id, reason: 'Initial quiet' });

    const steeredPatch = lifecycle.settle(steeredRun, undefined);
    const settledSteered: Run = { ...steeredRun, ...(steeredPatch ?? {}) };
    assert.equal(settledSteered.status, 'failed');
    assert.equal(settledSteered.error, 'MODEL_TOOL_LOOP_DETECTED');
    assert.equal(audits.at(-1)?.outcome, 'failed');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createBotRunLifecycle.prepare honors explicitSelection (subagent slot and per-turn modelOverride) for windowTokens', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-window-explicit-sel-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  try {
    const now = 1_700_000_000_000;
    store.put(STORE_TABLES.model_connections, {
      id: 'conn-1',
      name: 'Primary',
      kind: 'pi',
      enabled: true,
      version: 1,
      identityEpoch: 1,
      createdAt: now,
    });
    store.put(STORE_TABLES.models, {
      id: 'conn-1:large',
      connectionId: 'conn-1',
      identityEpoch: 1,
      modelId: 'model-large',
      modelKey: 'primary/model-large',
      name: 'Large 1M',
      available: true,
      verified: true,
      contextWindow: 1_000_000,
    });
    store.put(STORE_TABLES.models, {
      id: 'conn-1:small',
      connectionId: 'conn-1',
      identityEpoch: 1,
      modelId: 'model-small',
      modelKey: 'primary/model-small',
      name: 'Small 16K',
      available: true,
      verified: true,
      contextWindow: 16_000,
    });

    const { bot, session } = makeBotAndSession(store, now);
    store.put<Bot>(STORE_TABLES.bots, {
      ...bot,
      selection: { kind: 'direct', connectionId: 'conn-1', modelId: 'model-large' },
    });
    store.put(STORE_TABLES.model_settings, {
      id: 'role-defaults',
      subagent: { kind: 'direct', connectionId: 'conn-1', modelId: 'model-small' },
    });

    const { lifecycle, writeMessage } = makeLifecycleHarness(store);

    // Seed 6 prior turns (~12,000 chars each ≈ 3,000 tokens each -> ~18,000 tokens total).
    // Fits easily inside 1M window, but exceeds the 16K subagent/override window (~12,800 usable tokens).
    for (let i = 1; i <= 6; i += 1) {
      const u = writeMessage(session, 'user', `Turn ${i} user: ${'a'.repeat(6_000)}`, {
        id: `u-${i}`,
        runId: `run-hist-${i}`,
        createdAt: now + i * 1000,
      });
      writeMessage(session, 'assistant', `Turn ${i} reply: ${'b'.repeat(6_000)}`, {
        id: `a-${i}`,
        runId: `run-hist-${i}`,
        userMessageId: u.id,
        completedSeq: i,
        createdAt: now + i * 1000 + 500,
      });
    }

    // 1. object_call without modelOverride must honor role-defaults.subagent (16K window), trimming old history.
    const subagentRun: Run = {
      id: 'run-subagent-window',
      status: 'running',
      createdAt: now + 20_000,
      lastSeq: 1,
      text: '',
      request: {
        requestId: 'req-subagent-window',
        trigger: 'object_call',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: session.id },
        input: { text: 'Summarize recent progress', historyScope: 20 },
      },
    };
    const subagentPrepared = await lifecycle.prepare(subagentRun);
    const subagentHistoryCount = (subagentPrepared.metadata?.historyIds as string[] | undefined)?.length ?? 0;
    assert.ok(
      subagentHistoryCount < 12,
      `object_call using 16K subagent slot must trim 18K-token history (got ${subagentHistoryCount} messages)`,
    );

    // 2. object_call WITH explicit 1M modelOverride must override the 16K subagent slot and retain full history.
    const overrideLargeRun: Run = {
      ...subagentRun,
      id: 'run-subagent-override-large',
      request: {
        ...subagentRun.request,
        requestId: 'req-subagent-override-large',
        modelOverride: { kind: 'direct', connectionId: 'conn-1', modelId: 'model-large' },
      },
    };
    const overrideLargePrepared = await lifecycle.prepare(overrideLargeRun);
    const overrideLargeHistoryCount = (overrideLargePrepared.metadata?.historyIds as string[] | undefined)?.length ?? 0;
    assert.equal(
      overrideLargeHistoryCount,
      12,
      'object_call with explicit 1M modelOverride must retain all 12 prior messages',
    );

    // 3. Interactive bot_message with explicit 16K modelOverride must trim history even though bot.selection is 1M.
    const uOverride = writeMessage(session, 'user', 'Quick question', {
      id: 'u-override',
      runId: 'run-msg-override-small',
      createdAt: now + 30_000,
    });
    const smallOverrideRun: Run = {
      id: 'run-msg-override-small',
      status: 'running',
      createdAt: now + 30_000,
      lastSeq: 1,
      text: '',
      request: {
        requestId: 'req-msg-override-small',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: session.id },
        modelOverride: { kind: 'direct', connectionId: 'conn-1', modelId: 'model-small' },
        input: { text: 'Quick question', messageId: uOverride.id },
      },
    };
    const smallOverridePrepared = await lifecycle.prepare(smallOverrideRun);
    const smallOverrideHistoryCount = (smallOverridePrepared.metadata?.historyIds as string[] | undefined)?.length ?? 0;
    assert.ok(
      smallOverrideHistoryCount < 12,
      `bot_message with 16K modelOverride must trim history (got ${smallOverrideHistoryCount} messages)`,
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
