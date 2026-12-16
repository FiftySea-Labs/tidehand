import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isRemoteActionAllowed } from '@tidehand/remote-protocol';
import type { Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createRemoteAclEnforcer, createRemoteAclStore } from '../remote/acl';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createBots } from './bots';
import { createUnifiedInbox } from './inbox';
import { createMemory } from './memory';
import { createMemoryCuration } from './memory-curation';
import {
  MEMORY_CANDIDATE_TTL_MS,
  MEMORY_READD_GUARDS_TABLE,
  type Candidate,
  type MemoryReaddGuard,
} from './memory-model';
import {
  createReviews,
  MEMORY_EVENT_COOLDOWN_MS,
  MEMORY_EVENT_IDLE_MIN_TURNS,
  MEMORY_EVENT_IDLE_MS,
  MEMORY_EVENT_MIN_BOUNDARY_TURNS,
  MEMORY_PENDING_CANDIDATES_SOFT_CAP,
  MEMORY_REVIEW_MAX_CANDIDATES_PER_RUN,
} from './memory-reviews';

function seedCompletedTurns(
  store: ReturnType<typeof openWorkspace>,
  botId: string,
  sessionId: string,
  count: number,
  createdAt: number,
  startSeq = 1,
): string[] {
  const userIds: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const idx = startSeq + i;
    const uId = `${sessionId}:u-${idx}`;
    const aId = `${sessionId}:a-${idx}`;
    userIds.push(uId);
    store.put(STORE_TABLES.messages, {
      id: uId,
      botId,
      sessionId,
      seq: idx * 2 - 1,
      role: 'user',
      text: `Preference note ${idx}`,
      createdAt,
    });
    store.put(STORE_TABLES.messages, {
      id: aId,
      botId,
      sessionId,
      seq: idx * 2,
      role: 'assistant',
      text: `Noted ${idx}`,
      userMessageId: uId,
      completedSeq: idx,
      createdAt,
    });
  }
  return userIds;
}

test('auto_searchable settles high-confidence review items to searchable with one-click batch undo and conflict protection', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-mem-auto-settle-'));
  const store = openWorkspace(dir);
  try {
    let fakeNow = Date.parse('2026-12-16T08:00:00Z');
    const runs = createRuntime(store).runs;
    let bots!: ReturnType<typeof createBots>;
    const memories = createMemory(store, () => bots, { now: () => fakeNow });
    bots = createBots(store, runs, memories.snapshot, () => {}, undefined, { now: () => fakeNow });
    const curation = createMemoryCuration(store, runs, bots, memories, { now: () => fakeNow });
    memories.setLatestUndoableBatchReader((botId) => curation.latestUndoableBatch(botId));
    memories.setReaddGuardHooks({
      matches: (botId, text, nowMs) => curation.matchesReaddGuard(botId, text, nowMs ?? fakeNow),
      record: (botId, sourceMemoryId, rawText, reason, nowMs) =>
        curation.addReaddGuard(botId, sourceMemoryId, rawText, reason, nowMs),
      clearMatching: (botId, rawText, nowMs) => curation.clearMatchingReaddGuards(botId, rawText, nowMs),
      removeBySource: (botId, sourceId) => curation.removeReaddGuardsBySource(botId, sourceId),
    });
    const reviews = createReviews(store, runs, bots, memories, {
      now: () => fakeNow,
      isReaddBlocked: (botId, text) => Boolean(curation.matchesReaddGuard(botId, text, fakeNow)),
      recordAutoSettleBatch: (params) => curation.recordReviewAutoSettleBatch(params),
    });

    const bot = bots.handlers['bots.save']({
      name: 'Studio Helper',
      role: 'Assistant',
      permissionPolicy: 'workspace_auto',
    }) as { id: string };
    const sess = bots.handlers['conversations.create']({ botId: bot.id, title: 'Main' }) as { id: string };

    // Seed user-edited existing memory to verify protected updates route to Inbox instead of auto-settling.
    const userEdited = memories.handlers['memory.save']({
      botId: bot.id,
      text: 'Always write release changelogs in English.',
      tier: 'essential',
    }) as { id: string; version: number };

    const userMsgIds = seedCompletedTurns(store, bot.id, sess.id, MEMORY_EVENT_IDLE_MIN_TURNS, fakeNow);
    fakeNow += MEMORY_EVENT_IDLE_MS + 5_000;

    const triggered = reviews.maybeTriggerEventReview(bot.id, 'idle_flush', fakeNow);
    assert.equal(triggered.queued, true);
    const run = runs.get(triggered.runId!)!;
    const prepared = reviews.prepare(run);

    // 1) High-confidence new memory -> auto-settles to searchable (not Inbox).
    const r1 = reviews.stage(run, prepared, {
      text: 'User prefers dark themes in local developer tools.',
      sourceRefs: [userMsgIds[0]!],
      confidence: 'high',
    });
    assert.equal(r1.proposed, true);

    // 2) Duplicate phrasing in same batch -> deterministically skipped.
    const dup = reviews.stage(run, prepared, {
      text: 'User prefers dark themes in local developer tools',
      sourceRefs: [userMsgIds[1]!],
    });
    assert.equal(dup.proposed, false);
    assert.equal(dup.reason, 'duplicate_in_batch');

    // 3) Medium-confidence new memory -> routes to Inbox pending candidates.
    const r2 = reviews.stage(run, prepared, {
      text: 'User might want weekly digest emails on Fridays.',
      sourceRefs: [userMsgIds[2]!],
      confidence: 'medium',
    });
    assert.equal(r2.proposed, true);

    // 4) Update targeting userEdited memory -> routes to Inbox pending candidates.
    const r3 = reviews.stage(run, prepared, {
      text: 'Write release changelogs in bilingual Chinese and English.',
      sourceRefs: [userMsgIds[3]!],
      targetMemoryId: userEdited.id,
      confidence: 'high',
    });
    assert.equal(r3.proposed, true);

    reviews.settle(store.put<Run>('runs', { ...run, status: 'succeeded' }), prepared);

    // Verify auto-settled memory went straight to `searchable`, zero essential budget consumed.
    const activeMemories = memories.handlers['memory.list']({ botId: bot.id }) as Array<{
      id: string;
      text: string;
      tier: string;
      version: number;
    }>;
    const autoSaved = activeMemories.find((m) => m.text.includes('dark themes'));
    assert.ok(autoSaved, 'high-confidence memory should be auto-saved');
    assert.equal(autoSaved.tier, 'searchable');

    // Verify only medium-confidence and userEdited-update went to pending candidates.
    const pendingCands = memories.handlers['memory.candidates']({ botId: bot.id }) as Candidate[];
    assert.equal(pendingCands.length, 2);
    assert.ok(pendingCands.some((c) => c.text.includes('weekly digest')));
    assert.ok(pendingCands.some((c) => c.targetMemoryId === userEdited.id));

    // Verify undoable batch exists and one-click undo retires the auto-saved item + adds re-add guard.
    const budget = memories.handlers['memory.budget']({ botId: bot.id }) as {
      latestUndoableBatch?: { id: string; trigger: string; counts: { added?: number } } | null;
    };
    assert.equal(budget.latestUndoableBatch?.trigger, 'review_auto_settle');
    assert.equal(budget.latestUndoableBatch?.counts.added, 1);

    const undoRes = curation.undoCurationBatch(bot.id, budget.latestUndoableBatch!.id, 'strict');
    assert.equal(undoRes.ok, true);
    assert.equal(undoRes.restoredCount, 1);

    const activeAfterUndo = memories.handlers['memory.list']({ botId: bot.id }) as Array<{ id: string }>;
    assert.ok(!activeAfterUndo.some((m) => m.id === autoSaved.id), 'undone auto-saved memory should be retired');
    assert.ok(
      curation.matchesReaddGuard(bot.id, autoSaved.text, fakeNow),
      'undone auto-saved memory should add a re-add guard',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('noise controls enforce turn thresholds, 4h cooldown, run cap (5), pending cap (5), writeMode=off, and 14-day TTL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-mem-noise-'));
  const store = openWorkspace(dir);
  try {
    let fakeNow = Date.parse('2026-12-16T08:00:00Z');
    const runs = createRuntime(store).runs;
    let bots!: ReturnType<typeof createBots>;
    const memories = createMemory(store, () => bots, { now: () => fakeNow });
    bots = createBots(store, runs, memories.snapshot, () => {}, undefined, { now: () => fakeNow });
    const curation = createMemoryCuration(store, runs, bots, memories, { now: () => fakeNow });
    memories.setReaddGuardHooks({
      matches: (botId, text, nowMs) => curation.matchesReaddGuard(botId, text, nowMs ?? fakeNow),
      record: (botId, sourceMemoryId, rawText, reason, nowMs) =>
        curation.addReaddGuard(botId, sourceMemoryId, rawText, reason, nowMs),
      clearMatching: (botId, rawText, nowMs) => curation.clearMatchingReaddGuards(botId, rawText, nowMs),
      removeBySource: (botId, sourceId) => curation.removeReaddGuardsBySource(botId, sourceId),
    });
    const reviews = createReviews(store, runs, bots, memories, {
      now: () => fakeNow,
      isReaddBlocked: (botId, text) => Boolean(curation.matchesReaddGuard(botId, text, fakeNow)),
    });

    const bot = bots.handlers['bots.save']({ name: 'Game Bot', role: 'Dev', permissionPolicy: 'workspace_auto' }) as {
      id: string;
    };
    const sess = bots.handlers['conversations.create']({ botId: bot.id, title: 'Maze' }) as { id: string };

    // Below threshold (5 < 6 for boundary, 5 < 8 for idle_flush).
    const firstFive = seedCompletedTurns(store, bot.id, sess.id, MEMORY_EVENT_MIN_BOUNDARY_TURNS - 1, fakeNow);
    fakeNow += MEMORY_EVENT_IDLE_MS + 1_000;
    assert.equal(reviews.maybeTriggerEventReview(bot.id, 'session_boundary', fakeNow).skipReason, 'below_threshold');
    assert.equal(reviews.maybeTriggerEventReview(bot.id, 'idle_flush', fakeNow).skipReason, 'below_threshold');

    // Switch to suggest_only and top up to 8 turns.
    reviews.handlers['memory.saveReviewSettings']({ botId: bot.id, writeMode: 'suggest_only' });
    const moreIds = seedCompletedTurns(store, bot.id, sess.id, 3, fakeNow, 6);
    const allMsgIds = [...firstFive, ...moreIds];
    fakeNow += MEMORY_EVENT_IDLE_MS + 1_000;

    const queued = reviews.maybeTriggerEventReview(bot.id, 'idle_flush', fakeNow);
    assert.equal(queued.queued, true);
    const run = runs.get(queued.runId!)!;
    const prepared = reviews.prepare(run);

    // Stage 6 distinct candidates -> first 5 succeed, 6th returns skipped=limit_reached (no throw).
    const distinctFacts = [
      'Use TypeScript strict mode across packages.',
      'Prefer minimalist editorial layouts without nested boxes.',
      'Keep release notes concise with bullet points.',
      'Default timezone is Asia/Shanghai for schedules.',
      'Write code comments in English for public repositories.',
      'Sixth item should be capped gracefully.',
    ];
    for (let i = 0; i < distinctFacts.length; i += 1) {
      const res = reviews.stage(run, prepared, {
        text: distinctFacts[i]!,
        sourceRefs: [allMsgIds[i % allMsgIds.length]!],
      });
      if (i < MEMORY_REVIEW_MAX_CANDIDATES_PER_RUN) {
        assert.equal(res.proposed, true);
      } else {
        assert.equal(res.proposed, false);
        assert.equal(res.reason, 'limit_reached');
      }
    }
    reviews.settle(store.put<Run>('runs', { ...run, status: 'succeeded' }), prepared);

    // Cooldown check (within 4h -> skipped).
    seedCompletedTurns(store, bot.id, sess.id, 8, fakeNow, 20);
    fakeNow += 60 * 60_000;
    assert.equal(reviews.maybeTriggerEventReview(bot.id, 'idle_flush', fakeNow).skipReason, 'cooldown');

    // After 4h cooldown, suggest_only is still paused because 5 pending candidates hit soft cap.
    fakeNow += MEMORY_EVENT_COOLDOWN_MS;
    assert.equal(reviews.maybeTriggerEventReview(bot.id, 'idle_flush', fakeNow).skipReason, 'pending_cap_reached');

    // Rejecting a candidate records a candidate_reject guard; Inbox 5s undo restores candidate and removes guard.
    const inbox = createUnifiedInbox({
      store,
      now: () => fakeNow,
      adapters: {
        invokeAction: async (action, input) => {
          if (action === 'memory.rejectCandidate') return memories.handlers['memory.rejectCandidate'](input);
          if (action === 'memory.applyCandidate') return memories.handlers['memory.applyCandidate'](input);
          return undefined;
        },
      },
    });
    const snapBefore = inbox.collectSnapshot();
    const memItems = snapBefore.items.filter((i) => i.kind === 'memory_candidate');
    assert.equal(memItems.length, MEMORY_PENDING_CANDIDATES_SOFT_CAP);

    const firstItem = memItems[0]!;
    const firstText = String(firstItem.payload.text);
    const firstCandId = String(firstItem.payload.candidateId);

    const batchRes = (await inbox.handlers['inbox.batchAction']({
      action: 'reject_memory',
      targets: [{ itemId: firstItem.id, expectedVersion: firstItem.version }],
    })) as { appliedCount: number; undoToken?: string };
    assert.equal(batchRes.appliedCount, 1);
    assert.ok(batchRes.undoToken);
    assert.ok(curation.matchesReaddGuard(bot.id, firstText, fakeNow), 'rejected candidate must record re-add guard');

    // Undo rejection via Inbox 5s undo -> restores candidate and clears candidate_reject guard.
    const undoRes = inbox.handlers['inbox.undo']({ undoToken: batchRes.undoToken }) as { restoredCount: number };
    assert.equal(undoRes.restoredCount, 1);
    const remainingRejectGuards = store
      .list<MemoryReaddGuard>(MEMORY_READD_GUARDS_TABLE)
      .filter((g) => g.sourceMemoryId === firstCandId && g.reason === 'candidate_reject');
    assert.equal(remainingRejectGuards.length, 0);

    // Advance 14 days -> pending candidates expire from Inbox, memory.candidates, and tick() marks them expired.
    fakeNow += MEMORY_CANDIDATE_TTL_MS + 1_000;
    assert.equal((memories.handlers['memory.candidates']({ botId: bot.id }) as Candidate[]).length, 0);
    assert.equal(inbox.collectSnapshot().items.filter((i) => i.kind === 'memory_candidate').length, 0);
    reviews.tick(fakeNow);
    const storedCands = store.list<Candidate>(STORE_TABLES.memory_candidates).filter((c) => c.botId === bot.id);
    assert.ok(storedCands.every((c) => c.status === 'expired'));

    // Switching writeMode to 'off' disables event-driven reviews cleanly.
    const savedOff = reviews.handlers['memory.saveReviewSettings']({
      botId: bot.id,
      expectedVersion: 1,
      writeMode: 'off',
    }) as { writeMode: string; eventDriven: boolean };
    assert.equal(savedOff.writeMode, 'off');
    assert.equal(savedOff.eventDriven, false);
    assert.equal(reviews.maybeTriggerEventReview(bot.id, 'idle_flush', fakeNow).skipReason, 'disabled');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('remote protocol and M18 ACL enforce owner-only access to memory.reviewSettings and memory.saveReviewSettings', () => {
  const lifecycleCaps = new Set(['memory-lifecycle-v1']);
  assert.equal(isRemoteActionAllowed('memory.reviewSettings', lifecycleCaps), true);
  assert.equal(isRemoteActionAllowed('memory.saveReviewSettings', lifecycleCaps), true);
  assert.equal(isRemoteActionAllowed('memory.reviewSettings', new Set()), false);
  assert.equal(isRemoteActionAllowed('memory.saveReviewSettings', new Set()), false);

  const dir = mkdtempSync(join(tmpdir(), 'tidehand-mem-acl-'));
  const store = openWorkspace(dir);
  try {
    const aclStore = createRemoteAclStore(store);
    const enforcer = createRemoteAclEnforcer({ store, aclStore });
    const owner = aclStore.ensureOwnerPrincipal();
    const member = aclStore.savePrincipal({ displayName: 'Alice', preset: 'viewer' });

    const ownerRead = enforcer.authorizeRpc(owner, 'memory.reviewSettings', { botId: 'b1' });
    assert.equal(ownerRead.allowed, true);

    const ownerWrite = enforcer.authorizeRpc(owner, 'memory.saveReviewSettings', { botId: 'b1', writeMode: 'off' });
    assert.equal(ownerWrite.allowed, true);

    const memberRead = enforcer.authorizeRpc(member, 'memory.reviewSettings', { botId: 'b1' });
    assert.equal(memberRead.allowed, false);

    const memberWrite = enforcer.authorizeRpc(member, 'memory.saveReviewSettings', { botId: 'b1', writeMode: 'off' });
    assert.equal(memberWrite.allowed, false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
