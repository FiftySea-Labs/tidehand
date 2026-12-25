import assert from 'node:assert/strict';
import test from 'node:test';
import type { Data, Execution, Item, Run, Runs, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import type { Bots } from './bots';
import { createControlActions } from './control-actions';
import { createMemory } from './memory';
import { createMemoryCuration } from './memory-curation';
import { MEMORY_USER_REJECT_GUARD_TTL_MS, type Memory } from './memory-model';
import { createAutoReviewReceiptAttacher } from './memory-review-receipts';
import { createReviews } from './memory-reviews';
import { executeMemoryOrHistoryTool, PROPOSE_MEMORY_SPEC } from './tools/memory-tools';

function createMemoryStore(): Store {
  const tables = new Map<string, Map<string, Item>>();
  const ensure = (table: string) => {
    let map = tables.get(table);
    if (!map) {
      map = new Map();
      tables.set(table, map);
    }
    return map;
  };
  return {
    get<T extends Item>(table: string, id: string): T | undefined {
      const found = ensure(table).get(id);
      return found ? (structuredClone(found) as T) : undefined;
    },
    put<T extends Item>(table: string, item: T): T {
      const copy = structuredClone(item);
      ensure(table).set(copy.id, copy);
      return structuredClone(copy);
    },
    list<T extends Item>(table: string): T[] {
      return [...ensure(table).values()].map((item) => structuredClone(item) as T);
    },
    remove(table: string, id: string): void {
      ensure(table).delete(id);
    },
    transaction<T>(fn: () => T): T {
      return fn();
    },
  };
}

function setupMemoryOptOutHarness(initialNow: number) {
  let currentNow = initialNow;
  const store = createMemoryStore();
  store.put(STORE_TABLES.bots, {
    id: 'bot_1',
    version: 1,
    name: 'Coder',
    permissionPolicy: 'ask',
    archived: false,
    updatedAt: currentNow,
  });
  store.put(STORE_TABLES.bot_sessions, {
    id: 'sess_1',
    botId: 'bot_1',
    version: 1,
    title: 'Main',
    purpose: 'chat',
    archived: false,
    lastAssistantMessageAt: currentNow - 10_000,
    updatedAt: currentNow,
  });
  store.put(STORE_TABLES.messages, {
    id: 'msg_u1',
    botId: 'bot_1',
    sessionId: 'sess_1',
    seq: 1,
    role: 'user',
    text: 'Please always write code comments in English.',
    createdAt: currentNow - 20_000,
  });
  store.put(STORE_TABLES.messages, {
    id: 'msg_a1',
    botId: 'bot_1',
    sessionId: 'sess_1',
    seq: 2,
    role: 'assistant',
    runId: 'run_chat_1',
    text: 'Sure, I will write comments in English.',
    createdAt: currentNow - 10_000,
  });

  const bots = {
    active: (id: string) => store.get(STORE_TABLES.bots, id)!,
    get: (id: string) => store.get(STORE_TABLES.bots, id)!,
  } as unknown as Bots;

  const runs = {
    start: () => ({ id: 'run_rev_1' }),
    get: (id: string) => store.get(STORE_TABLES.runs, id),
  } as unknown as Runs;

  const changedEvents: Array<{ botId: string; epoch: number }> = [];
  const memory = createMemory(store, () => bots, {
    now: () => currentNow,
    onMemoryChanged: (botId, epoch) => changedEvents.push({ botId, epoch }),
  });
  const curation = createMemoryCuration(store, runs, bots, memory, { now: () => currentNow });
  memory.setReaddGuardHooks({
    matches: (botId, candidateText, nowMs, sourceRefs) =>
      curation.matchesReaddGuard(botId, candidateText, nowMs ?? currentNow, undefined, sourceRefs),
    record: (botId, sourceMemoryId, rawText, reason, nowMs, sourceMessageIds) =>
      curation.addReaddGuard(botId, sourceMemoryId, rawText, reason, nowMs, undefined, sourceMessageIds),
    clearMatching: (botId, rawText, nowMs) => curation.clearMatchingReaddGuards(botId, rawText, nowMs ?? currentNow),
  });
  const controlActions = createControlActions(store, {
    undoDirectMemory: (botId, memoryId, expectedVersion, beforeSnapshot) => {
      memory.undoDirectSave(botId, memoryId, expectedVersion, beforeSnapshot);
    },
  });
  const autoReviewReceipts = createAutoReviewReceiptAttacher({
    store,
    getControlActions: () => controlActions,
    memories: memory,
  });
  const reviews = createReviews(store, runs, bots, memory, {
    isReaddBlocked: (botId, candidateText, sourceRefs) =>
      Boolean(curation.matchesReaddGuard(botId, candidateText, currentNow, undefined, sourceRefs)),
    recordAutoSettleBatch: (params) => curation.recordReviewAutoSettleBatch(params),
    onAutoSettledMemories: (info) => autoReviewReceipts.onAutoSettled(info),
    now: () => currentNow,
  });

  return {
    store,
    bots,
    memory,
    curation,
    controlActions,
    reviews,
    autoReviewReceipts,
    changedEvents,
    setNow(ms: number) {
      currentNow = ms;
    },
  };
}

test('propose_memory auto-persists under ask policy, protects userEdited targets, and suppresses re-extraction after dismiss', async () => {
  const baseMs = Date.parse('2026-12-25T10:00:00Z');
  const h = setupMemoryOptOutHarness(baseMs);

  const execution = {
    run: {
      id: 'run_chat_1',
      request: {
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot_1' },
        target: { sessionId: 'sess_1' },
        origin: {},
      },
    } as unknown as Run,
    prepared: {
      metadata: {
        userMessageId: 'msg_u1',
        historyIds: ['msg_u1'],
      },
    },
  } as unknown as Execution;

  // 1. Even under `ask` policy (`directApplyAllowed: false`), owner 1:1 propose_memory persists directly.
  const firstRes = (await executeMemoryOrHistoryTool({
    store: h.store,
    execution,
    ctx: { directApplyAllowed: false, permissionPolicy: 'ask' } as never,
    name: PROPOSE_MEMORY_SPEC.name,
    input: { text: 'Always write code comments in English.' },
    intent: () => {},
    approve: async () => {},
    countConfirmedProposalsInRun: () => 0,
    memory: h.memory,
    bots: () => h.bots,
    controlActions: h.controlActions,
  })) as Data;

  assert.equal(firstRes.saved, true);
  assert.equal(firstRes.directApplied, true);
  assert.ok(typeof firstRes.controlActionId === 'string');
  assert.ok(h.changedEvents.length > 0);

  const savedMem = h.memory.get('bot_1', String(firstRes.memoryId));
  assert.equal(savedMem.sourceKind, 'auto_chat');
  assert.equal(savedMem.status, 'active');

  // 2. Dismiss via controlActions.undo -> retires as rejected_by_user and writes user_reject guard.
  h.controlActions.handlers['controlActions.undo']({ actionId: firstRes.controlActionId });
  const dismissedMem = h.memory.get('bot_1', savedMem.id);
  assert.equal(dismissedMem.status, 'retired');
  assert.equal(dismissedMem.retiredReason, 'rejected_by_user');

  // 3. Re-attempting saveDirect from the same message exchange > 120 days later is STILL permanently blocked!
  h.setNow(baseMs + 120 * 86_400_000);
  const sameSourceRetry = (await executeMemoryOrHistoryTool({
    store: h.store,
    execution,
    ctx: { directApplyAllowed: true, permissionPolicy: 'workspace_auto' } as never,
    name: PROPOSE_MEMORY_SPEC.name,
    input: { text: 'Write code comments in English' },
    intent: () => {},
    approve: async () => {},
    countConfirmedProposalsInRun: () => 0,
    memory: h.memory,
    bots: () => h.bots,
    controlActions: h.controlActions,
  })) as Data;
  assert.equal(sameSourceRetry.saved, false);
  assert.equal(sameSourceRetry.reason, 'previously_rejected');

  // 4. Cross-session retry inside 90-day window is blocked, while explicitUserRequest: true clears guard and saves.
  h.setNow(baseMs + 30 * 86_400_000);
  h.store.put(STORE_TABLES.messages, {
    id: 'msg_u2',
    botId: 'bot_1',
    sessionId: 'sess_1',
    seq: 3,
    role: 'user',
    text: 'Actually please remember to write code comments in English.',
    createdAt: baseMs + 30 * 86_400_000,
  });
  const newTurnExec = {
    ...execution,
    prepared: { metadata: { userMessageId: 'msg_u2', historyIds: ['msg_u2'] } },
  } as unknown as Execution;

  const crossSessionBlocked = (await executeMemoryOrHistoryTool({
    store: h.store,
    execution: newTurnExec,
    ctx: { directApplyAllowed: true, permissionPolicy: 'workspace_auto' } as never,
    name: PROPOSE_MEMORY_SPEC.name,
    input: { text: 'Always write code comments in English.' },
    intent: () => {},
    approve: async () => {},
    countConfirmedProposalsInRun: () => 0,
    memory: h.memory,
    bots: () => h.bots,
    controlActions: h.controlActions,
  })) as Data;
  assert.equal(crossSessionBlocked.saved, false);
  assert.equal(crossSessionBlocked.reason, 'previously_rejected');

  const explicitSaved = (await executeMemoryOrHistoryTool({
    store: h.store,
    execution: newTurnExec,
    ctx: { directApplyAllowed: true, permissionPolicy: 'workspace_auto' } as never,
    name: PROPOSE_MEMORY_SPEC.name,
    input: { text: 'Always write code comments in English.', explicitUserRequest: true },
    intent: () => {},
    approve: async () => {},
    countConfirmedProposalsInRun: () => 0,
    memory: h.memory,
    bots: () => h.bots,
    controlActions: h.controlActions,
  })) as Data;
  assert.equal(explicitSaved.saved, true);

  // 5. Protected userEdited memory still routes to pending proposal instead of silent overwrite.
  const manualMem = h.memory.handlers['memory.save']({
    botId: 'bot_1',
    text: 'Use strict TypeScript everywhere.',
    tier: 'essential',
  }) as Memory;
  assert.equal(manualMem.userEdited, true);

  const protectedRes = (await executeMemoryOrHistoryTool({
    store: h.store,
    execution: newTurnExec,
    ctx: { directApplyAllowed: true, permissionPolicy: 'workspace_auto' } as never,
    name: PROPOSE_MEMORY_SPEC.name,
    input: { text: 'Use relaxed JS.', targetMemoryId: manualMem.id },
    intent: () => {},
    approve: async () => {},
    countConfirmedProposalsInRun: () => 0,
    memory: h.memory,
    bots: () => h.bots,
    controlActions: h.controlActions,
  })) as Data;
  assert.equal(protectedRes.pendingApproval, true);
  assert.equal(h.memory.get('bot_1', manualMem.id).text, 'Use strict TypeScript everywhere.');
});

test('memory.revertAutoUpdate restores previous revision and suppresses re-applying rejected new text', () => {
  const baseMs = Date.parse('2026-12-25T10:00:00Z');
  const h = setupMemoryOptOutHarness(baseMs);

  const created = h.memory.saveDirect('bot_1', { text: 'Weekly report is on Friday 16:00.' }, ['msg_u1']);
  assert.ok(created.memory);

  const updated = h.memory.saveDirect(
    'bot_1',
    { text: 'Weekly report is on Monday 09:00.', targetMemoryId: created.memory!.id },
    ['msg_u1'],
  );
  assert.ok(updated.memory);
  assert.equal(updated.memory!.lastAutoUpdate?.previousText, 'Weekly report is on Friday 16:00.');
  assert.equal(updated.memory!.lastAutoUpdate?.previousVersion, created.memory!.version);

  const reverted = h.memory.handlers['memory.revertAutoUpdate']({
    botId: 'bot_1',
    id: updated.memory!.id,
    expectedVersion: updated.memory!.version,
  }) as Memory;
  assert.equal(reverted.text, 'Weekly report is on Friday 16:00.');
  assert.equal(reverted.lastAutoUpdate, undefined);

  // Attempting to auto-save the rejected updated text within 90 days is blocked.
  h.setNow(baseMs + MEMORY_USER_REJECT_GUARD_TTL_MS - 1_000);
  const reattempt = h.memory.saveDirect(
    'bot_1',
    { text: 'Weekly report is on Monday 09:00.', targetMemoryId: reverted.id },
    ['msg_u1'],
  );
  assert.equal(reattempt.suppressed, true);
});

test('background memory_review auto-settles medium confidence under ask policy and attaches quiet receipt without bumping unread', () => {
  const baseMs = Date.parse('2026-12-25T10:00:00Z');
  const h = setupMemoryOptOutHarness(baseMs);

  const beforeLastAssistantAt = h.store.get<Item & { lastAssistantMessageAt?: number }>(
    STORE_TABLES.bot_sessions,
    'sess_1',
  )?.lastAssistantMessageAt;

  // Stage a review run with medium confidence on an `ask`-policy BOT.
  const reviewId = 'bot_1:2026-12-25:event:idle_flush:1';
  const reviewRun: Run = {
    id: 'run_rev_1',
    version: 1,
    status: 'succeeded',
    request: {
      requestId: 'req_rev_1',
      trigger: 'memory_review',
      executor: { kind: 'bot', id: 'bot_1' },
      target: { reviewId },
      origin: { reviewId, eventDriven: true },
    },
    steps: [],
    events: [],
    timing: { createdAt: baseMs, startedAt: baseMs, endedAt: baseMs + 1000 },
  } as unknown as Run;
  h.store.put(STORE_TABLES.memory_reviews, {
    id: reviewId,
    botId: 'bot_1',
    version: 1,
    date: '2026-12-25',
    settingsVersion: 0,
    status: 'queued',
    sessionIds: ['sess_1'],
    runId: reviewRun.id,
    createdAt: baseMs,
  });

  const prepared = {
    metadata: {
      botId: 'bot_1',
      reviewId,
      memoryEpoch: h.memory.snapshot('bot_1').epoch,
      localDate: '2026-12-25',
      sourceIds: ['msg_u1', 'msg_a1'],
      cursorUpdates: { sess_1: 2 },
    },
  };

  const staged = h.reviews.stage(reviewRun, prepared as never, {
    text: 'Prefers concise bullet summaries for code reviews.',
    sourceRefs: ['msg_u1'],
    confidence: 'medium',
  });
  assert.equal(staged.proposed, true);

  h.reviews.settle(reviewRun, prepared as never);

  // Should be auto-settled into active searchable memory (not pending candidate).
  const active = h.memory.snapshot('bot_1').items;
  assert.equal(active.length, 1);
  assert.equal(active[0]!.tier, 'searchable');
  assert.equal(active[0]!.sourceKind, 'auto_review');

  const pendingCands = h.memory.handlers['memory.candidates']({ botId: 'bot_1' }) as Item[];
  assert.equal(pendingCands.length, 0);

  // Quiet inline receipt attached to latest settled assistant run without bumping unread timestamp!
  const receipts = h.controlActions.handlers['controlActions.list']({ botId: 'bot_1', sessionId: 'sess_1' }) as Data[];
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0]!.kind, 'save_memory');
  assert.equal((receipts[0]!.summaryMeta as Data)?.source, 'auto_review');

  const afterLastAssistantAt = h.store.get<Item & { lastAssistantMessageAt?: number }>(
    STORE_TABLES.bot_sessions,
    'sess_1',
  )?.lastAssistantMessageAt;
  assert.equal(afterLastAssistantAt, beforeLastAssistantAt);
});

test('member_isolated user_reject guard does not poison owner scope, same-source guard survives >90d unrelated manual save, and propose_memory respects writeMode', async () => {
  const baseMs = Date.parse('2026-12-25T10:00:00Z');
  const h = setupMemoryOptOutHarness(baseMs);
  h.memory.setReaddGuardHooks({
    matches: (botId, candidateText, nowMs, sourceRefs, ownerPrincipalId) =>
      h.curation.matchesReaddGuard(botId, candidateText, nowMs ?? baseMs, undefined, sourceRefs, ownerPrincipalId),
    record: (botId, sourceMemoryId, rawText, reason, nowMs, sourceMessageIds, ownerPrincipalId) =>
      h.curation.addReaddGuard(
        botId,
        sourceMemoryId,
        rawText,
        reason,
        nowMs,
        undefined,
        sourceMessageIds,
        ownerPrincipalId,
      ),
    clearMatching: (botId, rawText, nowMs, ownerPrincipalId) =>
      h.curation.clearMatchingReaddGuards(botId, rawText, nowMs ?? baseMs, ownerPrincipalId),
  });

  // 1. P0-3: Non-owner member dismisses their own memory -> suppresses member's own repeat saveDirect
  //    but MUST NOT suppress Owner's saveDirect on the same text.
  h.store.put(STORE_TABLES.messages, {
    id: 'msg_m1',
    botId: 'bot_1',
    sessionId: 'sess_1',
    seq: 10,
    role: 'user',
    text: 'Always format SQL keywords in uppercase.',
    createdAt: baseMs - 5_000,
  });
  h.store.put(STORE_TABLES.messages, {
    id: 'msg_m2',
    botId: 'bot_1',
    sessionId: 'sess_1',
    seq: 11,
    role: 'user',
    text: 'Uppercase SQL keywords please.',
    createdAt: baseMs - 1_000,
  });
  const memberSaved = h.memory.saveDirect(
    'bot_1',
    { text: 'Always format SQL keywords in uppercase.' },
    ['msg_m1'],
    'member_alice',
  );
  assert.ok(memberSaved.memory);
  h.memory.handlers['memory.dismiss']({
    botId: 'bot_1',
    id: memberSaved.memory!.id,
    expectedVersion: memberSaved.memory!.version,
  });

  const memberRetry = h.memory.saveDirect(
    'bot_1',
    { text: 'Always format SQL keywords in uppercase.' },
    ['msg_m2'],
    'member_alice',
  );
  assert.equal(memberRetry.suppressed, true);

  const ownerSave = h.memory.saveDirect('bot_1', { text: 'Always format SQL keywords in uppercase.' }, ['msg_u1']);
  assert.ok(ownerSave.memory);
  assert.equal(ownerSave.suppressed, undefined);

  // 2. P0-4: Same-source user_reject guard survives >90 days even after an unrelated manual memory save.
  h.memory.handlers['memory.dismiss']({
    botId: 'bot_1',
    id: ownerSave.memory!.id,
    expectedVersion: ownerSave.memory!.version,
  });
  h.setNow(baseMs + 95 * 86_400_000);
  // Saving an unrelated manual memory calls clearMatchingReaddGuards -> must NOT prune permanent same-source guard.
  h.memory.handlers['memory.save']({
    botId: 'bot_1',
    text: 'Unrelated manual note about deployment.',
  });
  const sameSourceAfter95d = h.memory.saveDirect('bot_1', { text: 'Always format SQL keywords in uppercase.' }, [
    'msg_u1',
  ]);
  assert.equal(sameSourceAfter95d.suppressed, true);

  // 3. P0-5: propose_memory respects explicit writeMode: 'suggest_only' and 'off' (with explicitUserRequest override).
  const execution = {
    run: {
      id: 'run_chat_wm',
      request: {
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot_1' },
        target: { sessionId: 'sess_1' },
        origin: {},
      },
    } as unknown as Run,
    prepared: {
      metadata: { userMessageId: 'msg_u1', historyIds: ['msg_u1'] },
    },
  } as unknown as Execution;

  h.reviews.handlers['memory.saveReviewSettings']({ botId: 'bot_1', writeMode: 'suggest_only' });
  const suggestRes = (await executeMemoryOrHistoryTool({
    store: h.store,
    execution,
    ctx: { directApplyAllowed: true, permissionPolicy: 'workspace_auto' } as never,
    name: PROPOSE_MEMORY_SPEC.name,
    input: { text: 'Prefer pnpm over npm.' },
    intent: () => {},
    approve: async () => {},
    countConfirmedProposalsInRun: () => 0,
    memory: h.memory,
    bots: () => h.bots,
    controlActions: h.controlActions,
  })) as Data;
  assert.equal(suggestRes.pendingApproval, true);
  assert.equal(suggestRes.proposed, true);

  h.reviews.handlers['memory.saveReviewSettings']({ botId: 'bot_1', writeMode: 'off', expectedVersion: 1 });
  const offRes = (await executeMemoryOrHistoryTool({
    store: h.store,
    execution,
    ctx: { directApplyAllowed: true, permissionPolicy: 'workspace_auto' } as never,
    name: PROPOSE_MEMORY_SPEC.name,
    input: { text: 'Prefer dark theme in IDE.' },
    intent: () => {},
    approve: async () => {},
    countConfirmedProposalsInRun: () => 0,
    memory: h.memory,
    bots: () => h.bots,
    controlActions: h.controlActions,
  })) as Data;
  assert.equal(offRes.saved, false);
  assert.equal(offRes.reason, 'memory_auto_record_off');

  const offExplicitRes = (await executeMemoryOrHistoryTool({
    store: h.store,
    execution,
    ctx: { directApplyAllowed: true, permissionPolicy: 'workspace_auto' } as never,
    name: PROPOSE_MEMORY_SPEC.name,
    input: { text: 'Prefer dark theme in IDE.', explicitUserRequest: true },
    intent: () => {},
    approve: async () => {},
    countConfirmedProposalsInRun: () => 0,
    memory: h.memory,
    bots: () => h.bots,
    controlActions: h.controlActions,
  })) as Data;
  assert.equal(offExplicitRes.saved, true);
});
