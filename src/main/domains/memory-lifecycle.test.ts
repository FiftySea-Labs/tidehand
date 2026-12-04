import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isRemoteActionAllowed } from '@tidehand/remote-protocol';
import { HostError, type Item, type Run, type Runs, type Store } from '../../shared/host';
import { createRemoteAclEnforcer, createRemoteAclStore } from '../remote/acl';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';
import {
  ESSENTIAL_MEMORY_BUDGET_BYTES,
  isMemoryEffectiveForPrompt,
  localDateString,
  PINNED_MEMORY_CAP_BYTES,
  readdSimilarityMatch,
  tokenizeForReaddGuard,
  type Memory,
  type MemoryCurationBatchPublicView,
  type MemoryUndoPreview,
  type MemoryUndoResult,
} from './memory-model';
import { planEssentialOverflow } from './memory-overflow';

function makeRuns(
  store: Store,
  getNow: () => number,
): Runs & {
  finish: (id: string, status: Run['status'], patch?: Partial<Run>) => Run;
} {
  let seq = 0;
  return {
    start(request) {
      const existing = store.list<Run>('runs').find((row) => row.request.requestId === request.requestId);
      return (
        existing ??
        store.put<Run>('runs', {
          id: randomUUID(),
          request,
          status: 'queued',
          lastSeq: 0,
          createdAt: getNow() + ++seq,
          text: '',
        })
      );
    },
    get(id) {
      return store.get<Run>('runs', id);
    },
    events() {
      return [];
    },
    async wait(id) {
      return store.get<Run>('runs', id)!;
    },
    cancel(id) {
      return store.put<Run>('runs', { ...store.get<Run>('runs', id)!, status: 'cancelled' });
    },
    finish(id, status, patch = {}) {
      const existing = store.get<Run>('runs', id)!;
      return store.put<Run>('runs', { ...existing, ...patch, status });
    },
  };
}

function makeHarness(initialNow?: number) {
  let currentNow = initialNow ?? Date.parse('2026-12-04T10:00:00Z');
  const root = mkdtempSync(join(tmpdir(), 'tidehand-mem-life-'));
  const store = openWorkspace(root);
  const runs = makeRuns(store, () => currentNow);
  const aclStore = createRemoteAclStore(store);
  const domains = createDomains(store, runs, undefined, undefined, {
    root,
    aclStore,
    now: () => currentNow,
  });
  const aclEnforcer = createRemoteAclEnforcer({ store, aclStore });

  const bot = domains.handlers['bots.save']({
    name: 'MemoryBot',
    role: 'Helpful assistant.',
  }) as { id: string; version: number };

  return {
    root,
    store,
    runs,
    aclStore,
    aclEnforcer,
    domains,
    bot,
    getNow: () => currentNow,
    setNow: (ms: number) => {
      currentNow = ms;
    },
    cleanup: () => {
      store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('Overflow planner enforces strict priority order, 6 KB pinned cap, and never fails normal writes', () => {
  const h = makeHarness();
  try {
    const today = localDateString(h.getNow());
    // 1) Pure unit check of eviction priority: expired -> oldest unpinned AI -> oldest unpinned userEdited; pinned immune.
    const sample: Memory[] = [
      {
        id: 'pinned-1',
        version: 1,
        botId: h.bot.id,
        text: 'P'.repeat(2_000),
        tier: 'essential',
        status: 'active',
        enabled: true,
        pinned: true,
        sourceRefs: [],
        createdAt: 100,
        updatedAt: 100,
      },
      {
        id: 'user-edited-old',
        version: 1,
        botId: h.bot.id,
        text: 'U'.repeat(2_000),
        tier: 'essential',
        status: 'active',
        enabled: true,
        userEdited: true,
        sourceRefs: [],
        createdAt: 200,
        updatedAt: 200,
      },
      {
        id: 'ai-old',
        version: 1,
        botId: h.bot.id,
        text: 'A'.repeat(2_000),
        tier: 'essential',
        status: 'active',
        enabled: true,
        sourceRefs: [],
        createdAt: 300,
        updatedAt: 300,
      },
      {
        id: 'expired-1',
        version: 1,
        botId: h.bot.id,
        text: 'E'.repeat(2_000),
        tier: 'essential',
        status: 'active',
        enabled: true,
        until: '2026-12-01',
        sourceRefs: [],
        createdAt: 400,
        updatedAt: 400,
      },
    ];

    const plan = planEssentialOverflow({
      existingActiveEssentials: sample,
      incoming: { text: 'N'.repeat(1_800), pinned: false },
      localToday: today,
    });
    assert.equal(plan.incomingFitsEssential, true);
    assert.deepEqual(
      plan.victims.map((v) => v.id),
      ['expired-1'],
    );

    const biggerPlan = planEssentialOverflow({
      existingActiveEssentials: sample,
      incoming: { text: 'N'.repeat(2_000), pinned: false },
      localToday: today,
    });
    assert.deepEqual(
      biggerPlan.victims.map((v) => v.id),
      ['expired-1'],
    );

    // Fill 3 pinned entries (3 x 2,000 B = 6,000 B <= 6,144 B cap).
    for (let i = 0; i < 3; i++) {
      const saved = h.domains.handlers['memory.save']({
        botId: h.bot.id,
        text: `Pin#${i}:${'x'.repeat(1_990)}`,
        tier: 'essential',
        pinned: true,
      }) as Memory;
      assert.equal(saved.pinned, true);
      assert.equal(saved.tier, 'essential');
    }

    // 4th pinned entry exceeds 6,144 B cap -> throws PINNED_BUDGET_EXCEEDED without losing existing data.
    assert.throws(
      () =>
        h.domains.handlers['memory.save']({
          botId: h.bot.id,
          text: `Pin#3:${'x'.repeat(500)}`,
          tier: 'essential',
          pinned: true,
        }),
      (err: unknown) => err instanceof HostError && err.code === 'PINNED_BUDGET_EXCEEDED',
    );

    // Stress test: 40 consecutive non-pinned essential writes (up to 1,800 B each) NEVER fail and always land in essential!
    for (let i = 0; i < 40; i++) {
      h.setNow(h.getNow() + 1_000);
      const saved = h.domains.handlers['memory.save']({
        botId: h.bot.id,
        text: `Dynamic#${i}:${'d'.repeat(1_400)}`,
        tier: 'essential',
      }) as Memory & { overflowed?: Array<{ id: string }> };
      assert.equal(saved.tier, 'essential');
      const budget = h.domains.handlers['memory.budget']({ botId: h.bot.id }) as {
        essentialBytes: number;
        pinnedBytes: number;
        pinnedLimit: number;
      };
      assert.ok(budget.essentialBytes <= ESSENTIAL_MEMORY_BUDGET_BYTES);
      assert.ok(budget.pinnedBytes <= PINNED_MEMORY_CAP_BYTES);
      assert.equal(budget.pinnedLimit, PINNED_MEMORY_CAP_BYTES);
    }

    // Promoting a searchable entry to essential also auto-overflows instead of throwing.
    const allMemories = h.domains.handlers['memory.list']({ botId: h.bot.id }) as Memory[];
    const searchable = allMemories.find((row) => row.tier === 'searchable');
    assert.ok(searchable);
    const promoted = h.domains.handlers['memory.setTier']({
      botId: h.bot.id,
      id: searchable.id,
      expectedVersion: searchable.version,
      tier: 'essential',
    }) as Memory & { overflowed?: Array<{ id: string }> };
    assert.equal(promoted.tier, 'essential');
    assert.ok((promoted.overflowed?.length ?? 0) >= 1);
  } finally {
    h.cleanup();
  }
});

test('Prefix-cache frozen snapshot keeps system prompt byte-identical across memory changes, midnight expiry, and group chats', async () => {
  const h = makeHarness(Date.parse('2026-12-04T10:00:00Z'));
  try {
    const initialMem = h.domains.handlers['memory.save']({
      botId: h.bot.id,
      text: 'Always write tests in TypeScript.',
      tier: 'essential',
      pinned: true,
    }) as Memory;
    const tempMem = h.domains.handlers['memory.save']({
      botId: h.bot.id,
      text: 'Traveling in Kyoto this week.',
      tier: 'essential',
      until: '2026-12-04',
    }) as Memory;

    // Turn 1 freezes the segment's system prompt.
    const turn1 = h.domains.handlers['conversations.send']({
      botId: h.bot.id,
      requestId: 'req-pc-1',
      text: 'Hello',
    }) as { sessionId: string; runId: string };
    const prep1 = await h.domains.prepare(h.runs.get(turn1.runId)!);
    const system1 = prep1.messages[0]!.content;
    assert.ok(system1.includes('Always write tests in TypeScript.'));
    assert.ok(system1.includes('Traveling in Kyoto this week.'));
    h.runs.finish(turn1.runId, 'succeeded', { text: 'Hi!' });
    h.domains.settle(h.runs.get(turn1.runId)!, prep1);

    // Mutate memory mid-session (add new essential + demote tempMem).
    h.domains.handlers['memory.save']({
      botId: h.bot.id,
      text: 'Prefer concise bullet points.',
      tier: 'essential',
    });
    h.domains.handlers['memory.setTier']({
      botId: h.bot.id,
      id: tempMem.id,
      expectedVersion: tempMem.version,
      tier: 'searchable',
    });

    // Turn 2: system prompt MUST stay strictly byte-identical; changes arrive in <turn-context><memory-delta>.
    const turn2 = h.domains.handlers['conversations.send']({
      botId: h.bot.id,
      sessionId: turn1.sessionId,
      requestId: 'req-pc-2',
      text: 'Next question',
    }) as { runId: string };
    const prep2 = await h.domains.prepare(h.runs.get(turn2.runId)!);
    assert.equal(prep2.messages[0]!.content, system1);
    assert.equal(prep2.contextFingerprint, prep1.contextFingerprint);
    const user2 = prep2.messages.at(-1)!.content;
    assert.ok(user2.includes('<memory-delta'));
    assert.ok(user2.includes('Prefer concise bullet points.'));
    h.runs.finish(turn2.runId, 'succeeded', { text: 'Sure!' });
    h.domains.settle(h.runs.get(turn2.runId)!, prep2);

    // Turn 3 with NO memory changes: zero delta overhead.
    const turn3 = h.domains.handlers['conversations.send']({
      botId: h.bot.id,
      sessionId: turn1.sessionId,
      requestId: 'req-pc-3',
      text: 'Third question',
    }) as { runId: string };
    const prep3 = await h.domains.prepare(h.runs.get(turn3.runId)!);
    assert.equal(prep3.messages[0]!.content, system1);
    assert.equal(prep3.messages.at(-1)!.content.includes('<memory-delta'), false);
    h.runs.finish(turn3.runId, 'succeeded', { text: 'Done!' });
    h.domains.settle(h.runs.get(turn3.runId)!, prep3);

    // Turn 4 after crossing midnight: frozen system prompt remains byte-identical while <turn-context>
    // notifies the model about the new local date and newly expired essential memories.
    const midnightMem = h.domains.handlers['memory.save']({
      botId: h.bot.id,
      text: 'Today only deployment freeze.',
      tier: 'essential',
      until: '2026-12-04',
    }) as Memory;
    const turn3b = h.domains.handlers['conversations.send']({
      botId: h.bot.id,
      sessionId: turn1.sessionId,
      requestId: 'req-pc-3b',
      text: 'Confirm freeze',
    }) as { runId: string };
    const prep3b = await h.domains.prepare(h.runs.get(turn3b.runId)!);
    h.runs.finish(turn3b.runId, 'succeeded', { text: 'Confirmed.' });
    h.domains.settle(h.runs.get(turn3b.runId)!, prep3b);

    h.setNow(Date.parse('2026-12-05T10:00:00Z'));
    const turn4 = h.domains.handlers['conversations.send']({
      botId: h.bot.id,
      sessionId: turn1.sessionId,
      requestId: 'req-pc-4',
      text: 'Next morning check',
    }) as { runId: string };
    const prep4 = await h.domains.prepare(h.runs.get(turn4.runId)!);
    assert.equal(prep4.messages[0]!.content, system1);
    const user4 = prep4.messages.at(-1)!.content;
    assert.ok(user4.includes('2026-12-05'));
    assert.ok(user4.includes(midnightMem.id.slice(0, 8)));
    assert.ok(user4.includes('expired 2026-12-04'));
    h.runs.finish(turn4.runId, 'succeeded', { text: 'Freeze expired!' });
    h.domains.settle(h.runs.get(turn4.runId)!, prep4);

    // Group chat: memory mutation MUST NOT invalidate group contextFingerprint.
    const bot2 = h.domains.handlers['bots.save']({ name: 'PeerBot', role: 'Reviewer.' }) as { id: string };
    const group = h.domains.handlers['groupChats.save']({
      name: 'Design Room',
      memberBotIds: [h.bot.id, bot2.id],
      leadBotId: h.bot.id,
      defaultResponder: 'lead',
    }) as { id: string };
    const groupSess = h.domains.handlers['groupChats.sessions.create']({
      groupChatId: group.id,
      title: 'Sync',
    }) as { id: string };
    const g1 = h.domains.handlers['groupChats.send']({
      groupChatId: group.id,
      groupSessionId: groupSess.id,
      requestId: 'g-req-1',
      text: 'First group msg',
    }) as { runIds: string[] };
    const gp1 = await h.domains.prepare(h.runs.get(g1.runIds[0]!)!);
    h.runs.finish(g1.runIds[0]!, 'succeeded', { text: 'Noted.' });
    h.domains.settle(h.runs.get(g1.runIds[0]!)!, gp1);

    h.domains.handlers['memory.save']({
      botId: h.bot.id,
      id: initialMem.id,
      expectedVersion: initialMem.version,
      text: 'Always write strict TypeScript tests.',
      tier: 'essential',
      pinned: true,
    });
    const g2 = h.domains.handlers['groupChats.send']({
      groupChatId: group.id,
      groupSessionId: groupSess.id,
      requestId: 'g-req-2',
      text: 'Second group msg',
    }) as { runIds: string[] };
    const gp2 = await h.domains.prepare(h.runs.get(g2.runIds[0]!)!);
    assert.equal(gp2.contextFingerprint, gp1.contextFingerprint);
    assert.equal(gp2.messages[0]!.content, gp1.messages[0]!.content);
    assert.ok(gp2.messages.at(-1)!.content.includes('Always write strict TypeScript tests.'));
  } finally {
    h.cleanup();
  }
});

test('Curation Stage A/B, D2 pinned+expired, D3 userEdited merge, re-add guard, and D5 whole-batch & partial undo', async () => {
  const h = makeHarness(Date.parse('2026-12-04T10:00:00Z'));
  try {
    // Seed a real user message so we can test F17 source deletion protection during undo.
    const sess = h.domains.handlers['conversations.send']({
      botId: h.bot.id,
      requestId: 'seed-msg',
      text: 'Use pnpm for all builds',
    }) as { sessionId: string; runId: string };
    const msgs = h.store
      .list<Item & { botId?: string; sessionId?: string }>('messages')
      .filter((m) => m.sessionId === sess.sessionId);
    const seedMsgId = msgs[0]!.id;

    const pinnedExpired = h.domains.handlers['memory.save']({
      botId: h.bot.id,
      text: 'Pinned sprint freeze note',
      tier: 'essential',
      pinned: true,
      until: '2026-12-01',
    }) as Memory;

    const unpinnedExpired = h.domains.handlers['memory.save']({
      botId: h.bot.id,
      text: 'Temporary hotel Wi-Fi note',
      tier: 'essential',
      until: '2026-12-01',
    }) as Memory;

    // D2 = A: pinned + expired is excluded from prompts, but NEVER auto-retired by Stage A.
    assert.equal(isMemoryEffectiveForPrompt(pinnedExpired, '2026-12-04'), false);

    // Seed 10 unpinned memories (including userEdited duplicates) for Stage B 1/5 cap + D3 merge test.
    const dupA = h.domains.handlers['memory.save']({
      botId: h.bot.id,
      text: 'Always use pnpm instead of npm',
      tier: 'essential',
      sourceRefs: [seedMsgId],
    }) as Memory;
    const dupB = h.domains.handlers['memory.save']({
      botId: h.bot.id,
      text: 'Use pnpm for package management',
      tier: 'essential',
    }) as Memory;
    const toRetire = h.domains.handlers['memory.save']({
      botId: h.bot.id,
      text: 'Legacy webpack 4 config quirk',
      tier: 'essential',
    }) as Memory;
    const toDemote = h.domains.handlers['memory.save']({
      botId: h.bot.id,
      text: 'Verbose one-module debug port 9229 flag',
      tier: 'essential',
    }) as Memory;
    for (let i = 0; i < 16; i++) {
      h.domains.handlers['memory.save']({
        botId: h.bot.id,
        text: `Filler durable preference item #${i}`,
        tier: 'searchable',
      });
    }

    // Trigger manual curation run and simulate structured JSON response from auxiliary model.
    const triggered = h.domains.handlers['memory.curateNow']({ botId: h.bot.id }) as { queued: boolean; runId: string };
    assert.equal(triggered.queued, true);
    const run = h.runs.get(triggered.runId)!;
    const prepared = await h.domains.prepare(run);
    const editable = prepared.metadata?.preparedEditable as Array<{ index: number; id: string }>;
    const idx = (idVal: string) => editable.find((e) => e.id === idVal)!.index;

    const modelJson = JSON.stringify({
      ops: [
        {
          op: 'merge',
          entries: [idx(dupA.id), idx(dupB.id)],
          text: 'Always use pnpm for package management',
          reason: 'Merged duplicate pnpm rules',
        },
        {
          op: 'retire',
          entry: idx(toRetire.id),
          why: 'obsolete',
          reason: 'Migrated off webpack 4',
        },
        {
          op: 'demote',
          entry: idx(toDemote.id),
          reason: 'Narrow debug flag',
        },
      ],
    });
    h.runs.finish(run.id, 'succeeded', { text: modelJson });
    h.domains.settle(h.runs.get(run.id)!, prepared);

    // Verify outcomes:
    // 1) pinnedExpired was NOT retired (D2 = A), unpinnedExpired WAS soft-retired.
    const activeList = h.domains.handlers['memory.list']({ botId: h.bot.id }) as Memory[];
    const retiredList = h.domains.handlers['memory.list']({ botId: h.bot.id, statusFilter: 'retired' }) as Memory[];
    assert.ok(activeList.some((m) => m.id === pinnedExpired.id && m.pinned === true));
    assert.ok(retiredList.some((m) => m.id === unpinnedExpired.id && m.retiredReason === 'expired'));
    // 2) D3 = B: unpinned userEdited duplicates were merged!
    assert.ok(activeList.some((m) => m.id === dupA.id && m.text === 'Always use pnpm for package management'));
    assert.ok(retiredList.some((m) => m.id === dupB.id && m.retiredReason === 'merged'));
    assert.ok(retiredList.some((m) => m.id === toRetire.id && m.retiredReason === 'obsolete'));
    assert.ok(activeList.some((m) => m.id === toDemote.id && m.tier === 'searchable'));

    // 3) Re-add guard blocks similar CJK/English text.
    const zhTokens = tokenizeForReaddGuard('平时沟通一律使用中文并把结论放最前面');
    assert.equal(
      readdSimilarityMatch('沟通一律使用中文结论放最前面', '平时沟通一律使用中文并把结论放最前面', zhTokens),
      true,
    );

    // 4) Adding an unrelated new memory after curation MUST NOT block strict whole-batch undo!
    h.domains.handlers['memory.save']({
      botId: h.bot.id,
      text: 'Brand new unrelated preference added after tidy',
      tier: 'essential',
    });

    const history = h.domains.handlers['memory.curationHistory']({
      botId: h.bot.id,
    }) as MemoryCurationBatchPublicView[];
    assert.equal(history.length, 1);
    const batch = history[0]!;
    assert.equal(batch.undoable, true);

    const cleanPreview = h.domains.handlers['memory.previewUndoCurationBatch']({
      botId: h.bot.id,
      batchId: batch.id,
    }) as MemoryUndoPreview;
    assert.equal(cleanPreview.canStrictUndo, true);
    assert.equal(cleanPreview.conflicts.length, 0);

    // 5) Now simulate a post-batch user edit to dupA (part of merge group [dupA, dupB]):
    const liveDupA = activeList.find((m) => m.id === dupA.id)!;
    h.domains.handlers['memory.save']({
      botId: h.bot.id,
      id: liveDupA.id,
      expectedVersion: liveDupA.version,
      text: 'Always use pnpm 10 strictly',
      tier: 'essential',
    });

    // Strict undo rejects with CURATION_UNDO_CONFLICT; merge group [dupA, dupB] is skipped atomically.
    const conflictPreview = h.domains.handlers['memory.previewUndoCurationBatch']({
      botId: h.bot.id,
      batchId: batch.id,
    }) as MemoryUndoPreview;
    assert.equal(conflictPreview.canStrictUndo, false);
    assert.equal(conflictPreview.conflicts.length, 1);
    assert.equal(conflictPreview.restorableCount, 3); // unpinnedExpired + toRetire + toDemote

    assert.throws(
      () =>
        h.domains.handlers['memory.undoCurationBatch']({
          botId: h.bot.id,
          batchId: batch.id,
          mode: 'strict',
        }),
      (err: unknown) => err instanceof HostError && err.code === 'CURATION_UNDO_CONFLICT',
    );

    // Partial undo (`skip_conflicts`) restores the 3 unconflicted rows, keeps user's edited dupA,
    // keeps dupB retired (atomic merge group), and clears expired `until` on unpinnedExpired!
    const undoRes = h.domains.handlers['memory.undoCurationBatch']({
      botId: h.bot.id,
      batchId: batch.id,
      mode: 'skip_conflicts',
    }) as MemoryUndoResult;
    assert.equal(undoRes.ok, true);
    assert.equal(undoRes.partiallyUndone, true);
    assert.equal(undoRes.restoredCount, 3);
    assert.ok(undoRes.clearedExpiredUntilIds?.includes(unpinnedExpired.id));

    const afterUndoActive = h.domains.handlers['memory.list']({ botId: h.bot.id }) as Memory[];
    const restoredExp = afterUndoActive.find((m) => m.id === unpinnedExpired.id);
    assert.ok(restoredExp);
    assert.equal(restoredExp.until, undefined);
    assert.ok(afterUndoActive.some((m) => m.id === toRetire.id));
    assert.ok(afterUndoActive.some((m) => m.id === toDemote.id && m.tier === 'essential'));
    assert.ok(afterUndoActive.some((m) => m.id === dupA.id && m.text === 'Always use pnpm 10 strictly'));
    assert.equal(
      afterUndoActive.some((m) => m.id === dupB.id),
      false,
    );

    // Repeated undo on an already-undone batch is strictly idempotent.
    const repeatUndo = h.domains.handlers['memory.undoCurationBatch']({
      botId: h.bot.id,
      batchId: batch.id,
      mode: 'strict',
    }) as MemoryUndoResult;
    assert.equal(repeatUndo.ok, true);
    assert.equal(repeatUndo.alreadyUndone, true);
  } finally {
    h.cleanup();
  }
});

test('Whole-batch undo enforces F17 source deletion boundary even under skip_conflicts', async () => {
  const h = makeHarness(Date.parse('2026-12-04T10:00:00Z'));
  try {
    const sess = h.domains.handlers['conversations.send']({
      botId: h.bot.id,
      requestId: 'f17-seed',
      text: 'Private note from session to be deleted',
    }) as { sessionId: string; runId: string };
    const msg = h.store.list<Item & { sessionId?: string }>('messages').find((m) => m.sessionId === sess.sessionId)!;

    const sourcedExpired = h.domains.handlers['memory.save']({
      botId: h.bot.id,
      text: 'Temporary private note',
      tier: 'essential',
      until: '2026-12-01',
      sourceRefs: [msg.id],
    }) as Memory;

    // Trigger manual curateNow: with only 1 expired entry (< 2 editable open entries), Stage A
    // runs synchronously with zero LLM calls and produces an undoable expiry_sweep batch immediately.
    const triggered = h.domains.handlers['memory.curateNow']({ botId: h.bot.id }) as {
      queued: boolean;
      expiryOnly?: boolean;
      batch?: MemoryCurationBatchPublicView;
    };
    assert.equal(triggered.queued, false);
    assert.equal(triggered.expiryOnly, true);
    assert.ok(triggered.batch);

    const history = h.domains.handlers['memory.curationHistory']({
      botId: h.bot.id,
    }) as MemoryCurationBatchPublicView[];
    assert.equal(history.length, 1);
    const batch = history[0]!;

    // Delete the source message afterwards -> F17 must block resurrecting sourcedExpired.
    h.store.remove('messages', msg.id);

    const preview = h.domains.handlers['memory.previewUndoCurationBatch']({
      botId: h.bot.id,
      batchId: batch.id,
    }) as MemoryUndoPreview;
    assert.equal(preview.canStrictUndo, false);
    assert.equal(preview.conflicts.length, 1);
    assert.equal(preview.conflicts[0]!.kind, 'source_deleted');
    assert.equal(preview.restorableCount, 0);

    // When zero entries are restorable (all blocked by F17), even skip_conflicts refuses resurrection.
    assert.throws(
      () =>
        h.domains.handlers['memory.undoCurationBatch']({
          botId: h.bot.id,
          batchId: batch.id,
          mode: 'skip_conflicts',
        }),
      (err: unknown) => err instanceof HostError && err.code === 'CURATION_UNDO_CONFLICT',
    );
    const activeAfter = h.domains.handlers['memory.list']({ botId: h.bot.id }) as Memory[];
    assert.equal(
      activeAfter.some((m) => m.id === sourcedExpired.id),
      false,
    );
  } finally {
    h.cleanup();
  }
});

test('Remote protocol capability memory-lifecycle-v1 enforces M18 ACL and hides retired memories from legacy list calls', async () => {
  const h = makeHarness(Date.parse('2026-12-04T10:00:00Z'));
  try {
    const capsWithout = new Set(['mobile-manage-v1']);
    const capsWith = new Set(['mobile-manage-v1', 'memory-lifecycle-v1']);
    assert.equal(isRemoteActionAllowed('memory.setPinned', capsWithout), false);
    assert.equal(isRemoteActionAllowed('memory.setPinned', capsWith), true);
    assert.equal(isRemoteActionAllowed('memory.undoCurationBatch', capsWith), true);

    const viewer = h.aclStore.savePrincipal({ displayName: 'Viewer', preset: 'viewer' });
    const family = h.aclStore.savePrincipal({
      displayName: 'Family',
      preset: 'family',
      bots: { defaultMode: 'chat_shared', grants: {}, canCreateDedicatedBot: false },
    });

    const ownerPolicy = h.aclStore.ensureOwnerPrincipal();
    assert.equal(h.aclEnforcer.authorizeRpc(viewer, 'memory.curationHistory', { botId: h.bot.id }).allowed, false);
    assert.equal(
      h.aclEnforcer.authorizeRpc(family, 'memory.setPinned', { botId: h.bot.id, id: 'm1', pinned: true }).allowed,
      false,
    );
    assert.equal(
      h.aclEnforcer.authorizeRpc(ownerPolicy, 'memory.undoCurationBatch', { botId: h.bot.id, batchId: 'b1' }).allowed,
      true,
    );

    // Verify legacy memory.list (no statusFilter) excludes retired entries while statusFilter='retired' returns them.
    const expired = h.domains.handlers['memory.save']({
      botId: h.bot.id,
      text: 'Old temp rule',
      tier: 'essential',
      until: '2026-12-01',
    }) as Memory;
    const swept = h.domains.handlers['memory.curateNow']({ botId: h.bot.id }) as {
      queued: boolean;
      expiryOnly?: boolean;
    };
    assert.equal(swept.queued, false);
    assert.equal(swept.expiryOnly, true);

    const legacyList = h.domains.handlers['memory.list']({ botId: h.bot.id }) as Memory[];
    const retiredList = h.domains.handlers['memory.list']({ botId: h.bot.id, statusFilter: 'retired' }) as Memory[];
    assert.equal(
      legacyList.some((m) => m.id === expired.id),
      false,
    );
    assert.equal(
      retiredList.some((m) => m.id === expired.id),
      true,
    );
  } finally {
    h.cleanup();
  }
});
