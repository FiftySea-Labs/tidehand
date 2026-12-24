import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data, Models, Run } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { computeHarnessSessionKey } from '../../context/session-keys';
import { createRemoteAclEnforcer, createRemoteAclStore, OWNER_PRINCIPAL_ID } from '../../remote/acl';
import { createRuntime } from '../../runtime/runs';
import { openWorkspace } from '../../storage/sqlite';
import { BackgroundPreCompactionManager, isBackgroundPreCompactionEnabled } from './background-pre-compaction';
import {
  BOT_ACTIVE_SESSION_SOFT_CAP,
  createIdleSessionAutoArchiver,
  IDLE_SESSION_ARCHIVE_AFTER_MS,
  MAX_NON_OWNER_FOCUS_SLOTS_PER_PRINCIPAL,
  enforceSoftCapForBot,
  sweepIdleSessions,
} from './session-auto-archive';
import {
  MAX_STREAMED_HISTORY_BYTES,
  STREAMING_HISTORY_YIELD_INTERVAL,
  streamJsonlHistoryRecords,
  streamSessionHistoryRecords,
} from './streaming-history-reader';
import type { Bot, Message, Session } from './types';
import { createDomains } from '../index';

function setupWorkspace(options?: { execute?: Models['execute'] }) {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-p0-3-p12-'));
  const store = openWorkspace(root);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root });
  runtime.configure(domains, {
    handlers: {},
    execute:
      options?.execute ??
      (async (execution) => {
        const attemptId = execution.attempt({ modelId: 'fake' });
        execution.phase(attemptId, 'send_intent');
        execution.phase(attemptId, 'accepted');
        execution.delta('ok');
        execution.phase(attemptId, 'terminal');
        return { text: 'ok' };
      }),
  });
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
    rmSync(root, { recursive: true, force: true });
  };

  return { root, store, runtime, domains, invoke, cleanup };
}

test('streamSessionHistoryRecords streams in 256-record chunks with event-loop yields and exact cutpoint tracking', async () => {
  const { store, invoke, cleanup } = setupWorkspace();
  try {
    const bot = await invoke<Bot>('bots.save', { name: 'StreamBot', role: 'Helpful.' });
    const session = await invoke<Session>('conversations.create', { botId: bot.id, title: 'Big history' });

    const totalRecords = 600;
    store.transaction(() => {
      for (let seq = 1; seq <= totalRecords; seq += 1) {
        store.put<Message>(STORE_TABLES.messages, {
          id: `msg-${seq}`,
          botId: bot.id,
          sessionId: session.id,
          seq,
          role: seq % 2 === 1 ? 'user' : 'assistant',
          text: `Turn content #${seq}`,
          createdAt: 1_000 + seq,
        });
      }
    });

    let manualYields = 0;
    const result = await streamSessionHistoryRecords({
      store,
      botId: bot.id,
      sessionId: session.id,
      yieldEvery: STREAMING_HISTORY_YIELD_INTERVAL,
      yieldFn: async () => {
        manualYields += 1;
      },
    });

    assert.equal(result.aborted, false);
    assert.equal(result.recordCount, totalRecords);
    assert.equal(result.messages.length, totalRecords);
    assert.equal(result.yieldCount, Math.floor(totalRecords / 256));
    assert.equal(manualYields, Math.floor(totalRecords / 256));
    assert.equal(result.cutpointSeq, totalRecords);
    assert.equal(result.cutpointMessageId, `msg-${totalRecords}`);

    // Tail-only incremental read after cutpointSeq = 550 skips earlier records completely.
    const tail = await streamSessionHistoryRecords({
      store,
      botId: bot.id,
      sessionId: session.id,
      afterSeq: 550,
    });
    assert.equal(tail.recordCount, 50);
    assert.equal(tail.messages[0]?.id, 'msg-551');
    assert.equal(tail.cutpointMessageId, 'msg-600');
  } finally {
    await cleanup();
  }
});

test('streamJsonlHistoryRecords yields every 256 records and resumes from exact byte cutpoint offset', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-jsonl-stream-'));
  try {
    const filePath = join(dir, 'history.jsonl');
    const lines: string[] = [];
    for (let i = 1; i <= 520; i += 1) {
      lines.push(JSON.stringify({ id: `rec-${i}`, role: i % 2 ? 'user' : 'assistant', text: `Line ${i}` }));
    }
    writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');

    const firstPassIds: string[] = [];
    let cutpointOffset = 0;
    const first = await streamJsonlHistoryRecords<{ id: string }>({
      filePath,
      yieldEvery: 256,
      onRecord: (rec, meta) => {
        firstPassIds.push(rec.id);
        cutpointOffset = meta.nextByteOffset;
        if (rec.id === 'rec-512') return false;
        return true;
      },
    });

    assert.equal(firstPassIds.length, 512);
    assert.equal(first.yieldCount, 1);
    assert.ok(cutpointOffset > 0);

    // Resume strictly from cutpointOffset: reads ONLY rec-513..rec-520 without touching earlier lines.
    const tailIds: string[] = [];
    const second = await streamJsonlHistoryRecords<{ id: string }>({
      filePath,
      startByteOffset: cutpointOffset,
      onRecord: (rec) => {
        tailIds.push(rec.id);
      },
    });
    assert.equal(second.recordCount, 8);
    assert.deepEqual(tailIds, ['rec-513', 'rec-514', 'rec-515', 'rec-516', 'rec-517', 'rec-518', 'rec-519', 'rec-520']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BackgroundPreCompactionManager defaults OFF, uses auxiliary model when enabled at >=65% idle, skips busy/attention sessions, invalidates, and consumes instantaneously with tail append', async () => {
  const { store, invoke, cleanup } = setupWorkspace();
  try {
    const bot = await invoke<Bot>('bots.save', {
      name: 'PreCompactBot',
      role: 'Assistant.',
      selection: { kind: 'direct', connectionId: 'conn-main', modelId: 'main-model' },
    });
    const session = await invoke<Session>('conversations.create', { botId: bot.id, title: 'Long thread' });

    // Seed small context window (20_000 tokens) so 65% watermark is 13_000 tokens.
    store.put(STORE_TABLES.model_connections, { id: 'conn-main', kind: 'pi', enabled: true });
    store.put(STORE_TABLES.model_connections, { id: 'conn-aux', kind: 'pi', enabled: true });
    store.put(STORE_TABLES.models, {
      id: 'm-main',
      connectionId: 'conn-main',
      modelId: 'main-model',
      contextWindow: 20_000,
    });
    store.put(STORE_TABLES.settings, {
      id: 'role-defaults',
      auxiliary: [{ kind: 'direct', connectionId: 'conn-aux', modelId: 'aux-light' }],
    });

    // Populate 6 messages (eligible cutpoint with keepRecent=2 is msg-4).
    const messages: Message[] = [];
    for (let seq = 1; seq <= 6; seq += 1) {
      const m = store.put<Message>(STORE_TABLES.messages, {
        id: `pc-msg-${seq}`,
        botId: bot.id,
        sessionId: session.id,
        seq,
        role: seq % 2 === 1 ? 'user' : 'assistant',
        text: `Substantive message #${seq} with technical decisions and constraints.`,
        createdAt: 10_000 + seq,
      });
      messages.push(m);
    }

    // Default OFF check.
    assert.equal(isBackgroundPreCompactionEnabled(store), false);

    const summarizerCalls: Array<{ selection?: unknown; count: number }> = [];
    const armedTimers: Array<{ fn: () => void; ms: number }> = [];
    const manager = new BackgroundPreCompactionManager({
      store,
      memory: () => ({ items: [], essentialItems: [], searchableCount: 0, epoch: 1 }),
      sessionMessages: () => messages,
      latestSessionReportedTokens: () => 14_000, // 70% >= 65%
      isSessionCompacting: () => false,
      getCompactionSummarizer: () => async (params) => {
        summarizerCalls.push({ selection: params.selection, count: params.messages.length });
        return 'Prepared structured handoff summary covering messages 1 through 4 cleanly.';
      },
      setTimer: (fn, ms) => {
        armedTimers.push({ fn, ms });
        return { unref() {} } as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: () => {},
    });

    // When OFF, sessionIdle does not arm timer and prepareNow returns undefined.
    manager.sessionIdle(bot.id, session.id);
    assert.equal(armedTimers.length, 0);
    assert.equal(await manager.prepareNow(bot.id, session.id), undefined);
    assert.equal(summarizerCalls.length, 0);

    // Enable opt-in backgroundPreCompaction.
    store.put(STORE_TABLES.settings, {
      id: 'desktop',
      version: 1,
      behavior: { backgroundPreCompaction: true },
    });
    assert.equal(isBackgroundPreCompactionEnabled(store), true);

    // Pending attention blocks background pre-compaction.
    store.put(STORE_TABLES.attention_requests, {
      id: 'att-pending-1',
      runId: 'r-att',
      kind: 'input',
      status: 'pending',
      details: { sessionId: session.id, type: 'ask_user' },
      createdAt: Date.now(),
    });
    assert.equal(await manager.prepareNow(bot.id, session.id), undefined);
    store.remove(STORE_TABLES.attention_requests, 'att-pending-1');

    // sessionIdle arms 20_000ms timer.
    manager.sessionIdle(bot.id, session.id);
    assert.equal(armedTimers.length, 1);
    assert.equal(armedTimers[0]?.ms, 20_000);

    // Prepare executes with configured auxiliary model and exact cutpoint msg-4.
    const prepared = await manager.prepareNow(bot.id, session.id);
    assert.ok(prepared);
    assert.equal(prepared.cutpointMessageId, 'pc-msg-4');
    assert.equal(prepared.cutpointSeq, 4);
    assert.equal(summarizerCalls.length, 1);
    assert.deepEqual(summarizerCalls[0]?.selection, {
      kind: 'direct',
      connectionId: 'conn-aux',
      modelId: 'aux-light',
    });

    // Consuming when newer tail message (msg-5) became eligible appends ONLY post-cutpoint tail without re-summarizing.
    const freshBot = store.get<Bot>(STORE_TABLES.bots, bot.id)!;
    const freshSession = store.get<Session>(STORE_TABLES.bot_sessions, session.id)!;
    const consumed = manager.consumePrepared({
      bot: freshBot,
      session: freshSession,
      eligible: messages.slice(0, 5),
    });
    assert.ok(consumed);
    assert.equal(consumed.tailCount, 1);
    assert.ok(consumed.summary.includes('Prepared structured handoff summary'));
    assert.ok(consumed.summary.includes('Substantive message #5'));
    // Evicted after consumption.
    assert.equal(manager.getPrepared(session.id), undefined);

    // Re-prepare and verify invalidation on historyEpoch bump (rewind/clear).
    assert.ok(await manager.prepareNow(bot.id, session.id));
    assert.equal(
      manager.consumePrepared({
        bot: freshBot,
        session: { ...freshSession, historyEpoch: (freshSession.historyEpoch ?? 0) + 1 },
        eligible: messages.slice(0, 4),
      }),
      undefined,
    );
    manager.dispose();
  } finally {
    await cleanup();
  }
});

test('Idle session auto-archive archives >14d idle and >50 soft-cap oldest settled sessions while strictly preserving all protected sessions', async () => {
  const { store, invoke, cleanup } = setupWorkspace();
  try {
    const bot = await invoke<Bot>('bots.save', { name: 'ArchiveBot', role: 'Organizer.' });
    const now = 2_000_000_000_000;
    const oldTs = now - IDLE_SESSION_ARCHIVE_AFTER_MS - 3_600_000; // 14d + 1h ago
    const recentTs = now - 60_000;

    const putSess = (id: string, overrides: Partial<Session> = {}) =>
      store.put<Session>(STORE_TABLES.bot_sessions, {
        id,
        version: 1,
        botId: bot.id,
        title: `Chat ${id}`,
        purpose: 'chat',
        archived: false,
        createdAt: oldTs,
        updatedAt: oldTs,
        nextSeq: 3,
        completedSeq: 1,
        ...overrides,
      });

    // 1. Eligible idle session (> 14d) -> SHOULD be archived.
    putSess('s-idle-eligible');
    // 2. Pinned old session -> PROTECTED.
    putSess('s-pinned', { pinned: true });
    // 3. Focused old session -> PROTECTED.
    putSess('s-focused');
    // 4. Running old session -> PROTECTED.
    putSess('s-running');
    store.put<Run>(STORE_TABLES.runs, {
      id: 'run-active-1',
      status: 'running',
      lastSeq: 1,
      createdAt: now,
      text: '',
      request: {
        requestId: 'req-r1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: 's-running' },
        input: { text: 'working' },
      },
    });
    // 5. Pending attention old session -> PROTECTED.
    putSess('s-attention');
    store.put(STORE_TABLES.attention_requests, {
      id: 'att-1',
      runId: 'run-old-att',
      kind: 'approval',
      status: 'pending',
      details: { sessionId: 's-attention' },
      createdAt: now,
    });
    // 6. Active follow-up old session -> PROTECTED.
    putSess('s-followup');
    store.put(STORE_TABLES.follow_ups, {
      id: 'fu-1',
      botId: bot.id,
      sessionId: 's-followup',
      status: 'awaiting',
      createdAt: now,
    });
    // 7. Fork source of a live recent child -> PROTECTED.
    putSess('s-fork-source');
    putSess('s-fork-child', {
      forkedFromSessionId: 's-fork-source',
      createdAt: recentTs,
      updatedAt: recentTs,
    });
    // 8. Enabled recurring schedule bound session -> PROTECTED.
    putSess('s-schedule');
    store.put(STORE_TABLES.schedules, {
      id: 'sched-1',
      botId: bot.id,
      sessionId: 's-schedule',
      enabled: true,
      deleted: false,
    });

    const sweep = sweepIdleSessions(store, {
      now,
      focusedSessionIds: new Set(['s-focused']),
    });
    assert.deepEqual(sweep.idleArchivedIds, ['s-idle-eligible']);
    assert.equal(store.get<Session>(STORE_TABLES.bot_sessions, 's-idle-eligible')?.archived, true);
    assert.equal(store.get<Session>(STORE_TABLES.bot_sessions, 's-idle-eligible')?.autoArchiveReason, 'idle_14d');

    for (const protectedId of [
      's-pinned',
      's-focused',
      's-running',
      's-attention',
      's-followup',
      's-fork-source',
      's-fork-child',
      's-schedule',
    ]) {
      assert.equal(
        store.get<Session>(STORE_TABLES.bot_sessions, protectedId)?.archived,
        false,
        `Protected session ${protectedId} must NEVER be auto-archived`,
      );
    }

    // Restoring an auto-archived session clears autoArchive metadata and refreshes updatedAt.
    const archivedRow = store.get<Session>(STORE_TABLES.bot_sessions, 's-idle-eligible')!;
    const restored = await invoke<Session>('conversations.restore', {
      botId: bot.id,
      sessionId: archivedRow.id,
      expectedVersion: archivedRow.version,
    });
    assert.equal(restored.archived, false);
    assert.equal(restored.autoArchivedAt, undefined);
    assert.equal(restored.autoArchiveReason, undefined);

    // Soft cap (> 50 active conversations) archives oldest settled unprotected sessions instead of blocking.
    const capBot = await invoke<Bot>('bots.save', { name: 'CapBot', role: 'High volume.' });
    for (let i = 1; i <= BOT_ACTIVE_SESSION_SOFT_CAP + 3; i += 1) {
      store.put<Session>(STORE_TABLES.bot_sessions, {
        id: `cap-${String(i).padStart(2, '0')}`,
        version: 1,
        botId: capBot.id,
        title: `Cap ${i}`,
        purpose: 'chat',
        pinned: i === 1, // Oldest #1 is pinned -> must be skipped!
        archived: false,
        createdAt: recentTs + i * 1000,
        updatedAt: recentTs + i * 1000,
        nextSeq: 1,
        completedSeq: 0,
      });
    }
    const trimmed = enforceSoftCapForBot(store, capBot.id, { now });
    assert.equal(trimmed.length, 3);
    // #1 is pinned, so #2, #3, #4 (oldest unprotected) should be archived.
    assert.deepEqual(
      trimmed.map((s) => s.id),
      ['cap-02', 'cap-03', 'cap-04'],
    );
    assert.equal(store.get<Session>(STORE_TABLES.bot_sessions, 'cap-01')?.archived, false);
    assert.equal(store.get<Session>(STORE_TABLES.bot_sessions, 'cap-02')?.autoArchiveReason, 'soft_cap_50');

    // Creating a new conversation via RPC never blocks even when 50 sessions already exist.
    const created = await invoke<Session>('conversations.create', { botId: capBot.id, title: 'Chat #51' });
    assert.equal(created.archived, false);
    const activeCount = store
      .list<Session>(STORE_TABLES.bot_sessions)
      .filter((s) => s.botId === capBot.id && !s.archived).length;
    assert.equal(activeCount, BOT_ACTIVE_SESSION_SOFT_CAP);
  } finally {
    await cleanup();
  }
});

test('[P0-2/P2] Auto-archive strictly partitions soft-cap by (botId, ownerPrincipalId, projectId ?? null) and emits onSessionChanged', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-p0-2-acl-'));
  const store = openWorkspace(root);
  const runtime = createRuntime(store);
  const changedSessions: Array<{ botId: string; sessionId: string }> = [];
  const domains = createDomains(store, runtime.runs, undefined, undefined, {
    root,
    onSessionChanged: (botId, sessionId) => changedSessions.push({ botId, sessionId }),
  });
  runtime.configure(domains, { handlers: {}, execute: async () => ({ text: 'ok' }) });
  runtime.resume();
  const invoke = async <T = unknown>(action: string, input: Data = {}): Promise<T> =>
    (await (runtime.handlers[action] ?? domains.handlers[action])!(input)) as T;

  try {
    const bot = await invoke<Bot>('bots.save', { name: 'SharedBot', role: 'Shared.' });
    const now = Date.now();
    // Seed 50 active Owner private non-project chats.
    for (let i = 1; i <= BOT_ACTIVE_SESSION_SOFT_CAP; i += 1) {
      store.put<Session>(STORE_TABLES.bot_sessions, {
        id: `owner-priv-${String(i).padStart(2, '0')}`,
        version: 1,
        botId: bot.id,
        title: `Owner Private ${i}`,
        purpose: 'chat',
        ownerPrincipalId: OWNER_PRINCIPAL_ID,
        visibility: 'private',
        archived: false,
        createdAt: now - 100_000 + i * 100,
        updatedAt: now - 100_000 + i * 100,
        nextSeq: 1,
        completedSeq: 0,
      });
    }
    // Seed 5 active Owner project chats on the same BOT (distinct projectId pool).
    for (let i = 1; i <= 5; i += 1) {
      store.put<Session>(STORE_TABLES.bot_sessions, {
        id: `owner-proj-${i}`,
        version: 1,
        botId: bot.id,
        projectId: 'proj-alpha',
        title: `Project Chat ${i}`,
        purpose: 'chat',
        ownerPrincipalId: OWNER_PRINCIPAL_ID,
        visibility: 'private',
        archived: false,
        createdAt: now - 50_000 + i * 100,
        updatedAt: now - 50_000 + i * 100,
        nextSeq: 1,
        completedSeq: 0,
      });
    }

    // Adversarial non-owner principal creates 3 chats -> must NEVER archive ANY Owner private or project chat!
    for (let i = 1; i <= 3; i += 1) {
      const guestCreated = await invoke<Session>('conversations.create', {
        botId: bot.id,
        title: `Guest Chat ${i}`,
        origin: { principalId: 'principal-guest' },
      });
      assert.equal(guestCreated.ownerPrincipalId, 'principal-guest');
    }
    const ownerPrivateActive = store
      .list<Session>(STORE_TABLES.bot_sessions)
      .filter((s) => s.botId === bot.id && s.ownerPrincipalId === OWNER_PRINCIPAL_ID && !s.projectId && !s.archived);
    assert.equal(ownerPrivateActive.length, BOT_ACTIVE_SESSION_SOFT_CAP);

    // Host-wide sweep respects (botId, ownerPrincipalId, projectId ?? null) pool separation:
    // 50 Owner non-project + 5 Owner project + 3 Guest chats ALL survive!
    const sweep = sweepIdleSessions(store, { now });
    assert.deepEqual(sweep.archivedIds, []);

    // Creating a 51st Owner non-project chat archives ONLY the oldest Owner non-project chat and emits onSessionChanged.
    changedSessions.length = 0;
    await invoke<Session>('conversations.create', { botId: bot.id, title: 'Owner Private 51' });
    assert.equal(store.get<Session>(STORE_TABLES.bot_sessions, 'owner-priv-01')?.archived, true);
    assert.equal(store.get<Session>(STORE_TABLES.bot_sessions, 'owner-proj-1')?.archived, false);
    assert.ok(
      changedSessions.some((e) => e.botId === bot.id && e.sessionId === 'owner-priv-01'),
      'Auto-archive must broadcast onSessionChanged for archived session',
    );
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('[P0-3] conversations.setFocused derives authoritative origin namespace, isolates owner slots, caps non-owner to <= 4 slots, and enforces ACL', async () => {
  const { store, invoke, cleanup } = setupWorkspace();
  try {
    const bot = await invoke<Bot>('bots.save', { name: 'FocusBot', role: 'Helpful.' });
    const ownerSession = await invoke<Session>('conversations.create', { botId: bot.id, title: 'Owner Focus' });
    const archiver = createIdleSessionAutoArchiver({ store });

    // Owner focuses ownerSession from desktop-main.
    archiver.handleSetFocusedInput({
      sessionId: ownerSession.id,
      clientId: 'desktop-main',
    });
    assert.equal(archiver.focusedSessionIds().has(ownerSession.id), true);

    // Adversarial non-owner tries to clear/overwrite owner's slot by spoofing clientId='desktop-main' and 'owner:desktop'.
    archiver.handleSetFocusedInput({
      sessionId: null,
      clientId: 'desktop-main',
      origin: { principalId: 'principal-attacker', deviceId: 'dev-1' },
    });
    archiver.handleSetFocusedInput({
      sessionId: 'guest-sess-0',
      clientId: 'owner:client:desktop-main',
      origin: { principalId: 'principal-attacker', deviceId: 'dev-1' },
    });
    assert.equal(
      archiver.focusedSessionIds().has(ownerSession.id),
      true,
      'Non-owner must NEVER clear or overwrite owner focus slots',
    );

    // Non-owner floods 20 device IDs -> capped strictly at MAX_NON_OWNER_FOCUS_SLOTS_PER_PRINCIPAL (4),
    // and Owner's focus slot is NEVER evicted!
    for (let i = 1; i <= 20; i += 1) {
      archiver.handleSetFocusedInput({
        sessionId: `guest-sess-${i}`,
        clientId: `spoof-client-${i}`,
        origin: { principalId: 'principal-attacker', deviceId: `dev-${i}` },
      });
    }
    const focused = archiver.focusedSessionIds();
    assert.equal(focused.has(ownerSession.id), true, 'Owner focus slot must survive non-owner flood');
    const attackerSlots = [...focused].filter((id) => id.startsWith('guest-sess-'));
    assert.equal(attackerSlots.length, MAX_NON_OWNER_FOCUS_SLOTS_PER_PRINCIPAL);
    assert.deepEqual(attackerSlots, ['guest-sess-17', 'guest-sess-18', 'guest-sess-19', 'guest-sess-20']);

    // ACL check: non-owner cannot call conversations.setFocused on Owner's private session or non-existent session.
    const aclStore = createRemoteAclStore(store);
    const guest = aclStore.savePrincipal({
      displayName: 'Guest',
      preset: 'collaborator',
      bots: { grants: { [bot.id]: 'chat_isolated' } },
    });
    const enforcer = createRemoteAclEnforcer({ store, aclStore });
    const guestPolicy = aclStore.resolvePolicy(guest.id);
    const deniedOwner = enforcer.authorizeRpc(guestPolicy, 'conversations.setFocused', {
      botId: bot.id,
      sessionId: ownerSession.id,
    });
    assert.equal(deniedOwner.allowed, false);
    const deniedMissing = enforcer.authorizeRpc(guestPolicy, 'conversations.setFocused', {
      botId: bot.id,
      sessionId: 'non-existent-session',
    });
    assert.equal(deniedMissing.allowed, false);
  } finally {
    await cleanup();
  }
});

test('[P0-4] Background pre-compaction skips non-owner/shared, enforces privacyIsolated loopback-only, aligns with native CLI ownership, and aborts/clears on toggle OFF', async () => {
  const { store, invoke, cleanup } = setupWorkspace();
  try {
    store.put(STORE_TABLES.settings, {
      id: 'desktop',
      behavior: { backgroundPreCompaction: true },
    });
    // Seed cloud main, cloud aux, local loopback aux, and native Claude connection.
    store.put(STORE_TABLES.model_connections, {
      id: 'conn-cloud',
      kind: 'pi',
      baseUrl: 'https://api.openai.com/v1',
      enabled: true,
    });
    store.put(STORE_TABLES.model_connections, {
      id: 'conn-cloud-aux',
      kind: 'pi',
      baseUrl: 'https://api.openai.com/v1',
      enabled: true,
    });
    store.put(STORE_TABLES.model_connections, {
      id: 'conn-local-aux',
      kind: 'pi',
      baseUrl: 'http://127.0.0.1:11434/v1',
      presetId: 'ollama',
      enabled: true,
    });
    store.put(STORE_TABLES.model_connections, {
      id: 'conn-claude',
      kind: 'claude',
      enabled: true,
    });
    for (const [id, connectionId, modelId] of [
      ['m-cloud', 'conn-cloud', 'gpt-cloud'],
      ['m-claude', 'conn-claude', 'claude-sonnet'],
    ] as const) {
      store.put(STORE_TABLES.models, { id, connectionId, modelId, contextWindow: 20_000 });
    }
    store.put(STORE_TABLES.settings, {
      id: 'role-defaults',
      auxiliary: [{ kind: 'direct', connectionId: 'conn-cloud-aux', modelId: 'gpt-mini' }],
    });

    const bot = await invoke<Bot>('bots.save', {
      name: 'FenceBot',
      role: 'Assistant.',
      selection: { kind: 'direct', connectionId: 'conn-cloud', modelId: 'gpt-cloud' },
    });

    const seedMessages = (sessionId: string) => {
      for (let seq = 1; seq <= 6; seq += 1) {
        store.put<Message>(STORE_TABLES.messages, {
          id: `${sessionId}-m-${seq}`,
          botId: bot.id,
          sessionId,
          seq,
          role: seq % 2 === 1 ? 'user' : 'assistant',
          text: `Long context message #${seq} for pre-compaction evaluation.`,
          createdAt: 10_000 + seq,
        });
      }
    };

    const calls: Array<{ sessionId?: string; selection?: unknown }> = [];
    let releaseSlowSummarizer: (() => void) | undefined;
    let slowStarted = false;
    const manager = new BackgroundPreCompactionManager({
      store,
      memory: () => ({ items: [], essentialItems: [], searchableCount: 0, epoch: 1 }),
      sessionMessages: (_b, sid) =>
        store
          .list<Message>(STORE_TABLES.messages)
          .filter((m) => m.sessionId === sid)
          .sort((a, b) => a.seq - b.seq),
      latestSessionReportedTokens: () => 14_000, // 70% >= 65%
      isSessionCompacting: () => false,
      getCompactionSummarizer: () => async (req) => {
        calls.push({ sessionId: req.sessionId, selection: req.selection });
        if (req.sessionId === 'sess-abort-toggle') {
          slowStarted = true;
          await new Promise<void>((resolve) => {
            releaseSlowSummarizer = resolve;
          });
        }
        return 'Goals: verify pre-compaction fences and immediate abort behavior cleanly.';
      },
    });

    // (a1) Shared / non-owner sessions are strictly skipped.
    store.put<Session>(STORE_TABLES.bot_sessions, {
      id: 'sess-shared',
      version: 1,
      botId: bot.id,
      title: 'Shared',
      purpose: 'chat',
      ownerPrincipalId: OWNER_PRINCIPAL_ID,
      visibility: 'shared',
      archived: false,
      createdAt: 1_000,
      updatedAt: 1_000,
      nextSeq: 7,
      completedSeq: 3,
    });
    seedMessages('sess-shared');
    assert.equal(await manager.prepareNow(bot.id, 'sess-shared'), undefined);

    store.put<Session>(STORE_TABLES.bot_sessions, {
      id: 'sess-guest',
      version: 1,
      botId: bot.id,
      title: 'Guest',
      purpose: 'chat',
      ownerPrincipalId: 'principal-guest',
      visibility: 'private',
      archived: false,
      createdAt: 1_000,
      updatedAt: 1_000,
      nextSeq: 7,
      completedSeq: 3,
    });
    seedMessages('sess-guest');
    assert.equal(await manager.prepareNow(bot.id, 'sess-guest'), undefined);
    assert.equal(calls.length, 0);

    // (a2) privacyIsolated: true project NEVER routes to cloud auxiliary/session models.
    store.put(STORE_TABLES.projects, {
      id: 'proj-diary',
      version: 1,
      name: 'Private Diary',
      privacyIsolated: true,
      archived: false,
      createdAt: 1_000,
      updatedAt: 1_000,
    });
    store.put<Session>(STORE_TABLES.bot_sessions, {
      id: 'sess-isolated',
      version: 1,
      botId: bot.id,
      projectId: 'proj-diary',
      title: 'Diary Entry',
      purpose: 'chat',
      ownerPrincipalId: OWNER_PRINCIPAL_ID,
      visibility: 'private',
      archived: false,
      createdAt: 1_000,
      updatedAt: 1_000,
      nextSeq: 7,
      completedSeq: 3,
    });
    seedMessages('sess-isolated');
    assert.equal(await manager.prepareNow(bot.id, 'sess-isolated'), undefined);
    assert.equal(calls.length, 0, 'Cloud auxiliary model must NEVER be invoked for privacyIsolated project');

    // Adding a loopback auxiliary model allows privacyIsolated pre-compaction strictly via loopback.
    store.put(STORE_TABLES.settings, {
      id: 'role-defaults',
      auxiliary: [
        { kind: 'direct', connectionId: 'conn-cloud-aux', modelId: 'gpt-mini' },
        { kind: 'direct', connectionId: 'conn-local-aux', modelId: 'qwen2.5:3b' },
      ],
    });
    const isolatedPrepared = await manager.prepareNow(bot.id, 'sess-isolated');
    assert.ok(isolatedPrepared);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]?.selection, {
      kind: 'direct',
      connectionId: 'conn-local-aux',
      modelId: 'qwen2.5:3b',
    });

    // (b) Native CLI (claude) and warm pi (ownedFingerprint) sessions are skipped -> 0 wasted tokens & no false Ready badge.
    const claudeBot = await invoke<Bot>('bots.save', {
      name: 'ClaudeBot',
      role: 'Native.',
      selection: { kind: 'direct', connectionId: 'conn-claude', modelId: 'claude-sonnet' },
    });
    const claudeSession = await invoke<Session>('conversations.create', { botId: claudeBot.id, title: 'Claude Chat' });
    seedMessages(claudeSession.id);
    assert.equal(await manager.prepareNow(claudeBot.id, claudeSession.id), undefined);
    assert.equal(manager.hasPrepared(claudeSession.id), false);

    const warmPiSession = await invoke<Session>('conversations.create', { botId: bot.id, title: 'Warm Pi' });
    seedMessages(warmPiSession.id);
    store.put(STORE_TABLES.harness_sessions, {
      id: computeHarnessSessionKey(bot.id, warmPiSession.id),
      connectionId: 'conn-cloud',
      fingerprint: 'fp-warm-1',
    });
    assert.equal(await manager.prepareNow(bot.id, warmPiSession.id), undefined);
    assert.equal(manager.hasPrepared(warmPiSession.id), false);

    // (c) Toggling behavior.backgroundPreCompaction OFF aborts in-flight, clears cache, and gates hasPrepared/consumePrepared.
    store.put<Session>(STORE_TABLES.bot_sessions, {
      id: 'sess-abort-toggle',
      version: 1,
      botId: bot.id,
      title: 'Abort Toggle',
      purpose: 'chat',
      ownerPrincipalId: OWNER_PRINCIPAL_ID,
      visibility: 'private',
      archived: false,
      createdAt: 1_000,
      updatedAt: 1_000,
      nextSeq: 7,
      completedSeq: 3,
    });
    seedMessages('sess-abort-toggle');
    const inFlightPromise = manager.prepareNow(bot.id, 'sess-abort-toggle');
    for (let i = 0; i < 20 && !slowStarted; i += 1) {
      await new Promise((r) => setImmediate(r));
    }
    assert.equal(slowStarted, true);

    // Toggle OFF + dispose (as host.ts onBehaviorChange does).
    store.put(STORE_TABLES.settings, {
      id: 'desktop',
      behavior: { backgroundPreCompaction: false },
    });
    manager.dispose();
    releaseSlowSummarizer?.();
    const abortedRes = await inFlightPromise;
    assert.equal(abortedRes, undefined);
    assert.equal(manager.hasPrepared('sess-isolated'), false);
    assert.equal(manager.hasPrepared('sess-abort-toggle'), false);
    assert.equal(
      manager.consumePrepared({
        bot,
        session: store.get<Session>(STORE_TABLES.bot_sessions, 'sess-isolated')!,
        eligible: [],
      }),
      undefined,
    );
  } finally {
    await cleanup();
  }
});

test('[P0-5/P1-3] SQLite streaming query uses idx_records_messages_session_seq without TEMP B-TREE, enforces 48 KiB cap, and JSONL reader handles partial EOF + truncation', async () => {
  const { store, invoke, cleanup } = setupWorkspace();
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p05-p13-'));
  try {
    // P0-5a: Verify EXPLAIN QUERY PLAN uses partial index idx_records_messages_session_seq with zero TEMP B-TREE.
    const db = (store as typeof store & { db: import('node:sqlite').DatabaseSync }).db;
    const planRows = db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT body FROM records
         WHERE scope = 'messages'
           AND json_extract(body, '$.botId') = ?
           AND json_extract(body, '$.sessionId') = ?
           AND json_extract(body, '$.seq') > ?
           AND json_extract(body, '$.seq') <= ?
         ORDER BY json_extract(body, '$.seq') ASC
         LIMIT ?`,
      )
      .all('b1', 's1', 0, 999999, 256) as Array<{ detail?: string }>;
    const planText = planRows.map((r) => r.detail ?? '').join(' | ');
    assert.ok(
      planText.includes('USING INDEX idx_records_messages_session_seq'),
      `Expected query plan to use idx_records_messages_session_seq, got: ${planText}`,
    );
    assert.ok(
      !planText.toUpperCase().includes('TEMP B-TREE'),
      `Expected zero TEMP B-TREE in query plan, got: ${planText}`,
    );

    // P0-5b: Verify bounded 48 KiB output cap when streaming large messages.
    const bot = await invoke<Bot>('bots.save', { name: 'CapStreamBot', role: 'Helpful.' });
    const session = await invoke<Session>('conversations.create', { botId: bot.id, title: 'Large' });
    const chunkText = 'A'.repeat(4096);
    store.transaction(() => {
      for (let seq = 1; seq <= 30; seq += 1) {
        store.put<Message>(STORE_TABLES.messages, {
          id: `big-${seq}`,
          botId: bot.id,
          sessionId: session.id,
          seq,
          role: seq % 2 === 1 ? 'user' : 'assistant',
          text: `${seq}:${chunkText}`,
          createdAt: 1_000 + seq,
        });
      }
    });
    const capped = await streamSessionHistoryRecords({
      store,
      botId: bot.id,
      sessionId: session.id,
    });
    assert.equal(capped.recordCount, 30);
    assert.equal(capped.truncated, true);
    assert.ok(capped.retainedBytes <= MAX_STREAMED_HISTORY_BYTES);
    assert.equal(capped.cutpointMessageId, 'big-30');
    assert.equal(capped.messages.at(-1)?.id, 'big-30');

    // P1-3a: Partial unterminated JSON line at EOF must NOT advance cutpointByteOffset past the partial line.
    const jsonlPath = join(dir, 'partial.jsonl');
    const line1 = `${JSON.stringify({ id: 'l1', text: 'first' })}\n`;
    const partialLine2 = '{"id":"l2","text":"incomp';
    writeFileSync(jsonlPath, `${line1}${partialLine2}`, 'utf8');

    const seen1: string[] = [];
    const pass1 = await streamJsonlHistoryRecords<{ id: string }>({
      filePath: jsonlPath,
      onRecord: (rec) => {
        seen1.push(rec.id);
      },
    });
    assert.deepEqual(seen1, ['l1']);
    assert.equal(
      pass1.cutpointByteOffset,
      Buffer.byteLength(line1, 'utf8'),
      'cutpointByteOffset must stop before unterminated partial EOF line',
    );

    // Writer finishes flushing line 2 -> incremental resume reads l2 cleanly with zero data loss.
    appendFileSync(jsonlPath, 'lete-now-complete"}\n', 'utf8');
    const seen2: string[] = [];
    const pass2 = await streamJsonlHistoryRecords<{ id: string }>({
      filePath: jsonlPath,
      startByteOffset: pass1.cutpointByteOffset,
      onRecord: (rec) => {
        seen2.push(rec.id);
      },
    });
    assert.deepEqual(seen2, ['l2']);

    // P1-3b: File truncated smaller than startByteOffset resets to 0 and reads new content.
    writeFileSync(jsonlPath, `${JSON.stringify({ id: 'rotated-1' })}\n`, 'utf8');
    const seen3: string[] = [];
    const pass3 = await streamJsonlHistoryRecords<{ id: string }>({
      filePath: jsonlPath,
      startByteOffset: pass2.cutpointByteOffset + 500,
      onRecord: (rec) => {
        seen3.push(rec.id);
      },
    });
    assert.equal(pass3.truncatedReset, true);
    assert.deepEqual(seen3, ['rotated-1']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await cleanup();
  }
});
