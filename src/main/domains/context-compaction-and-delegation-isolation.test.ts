import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Execution, Item, Models, PreparedRun, Run, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { evaluateCapabilities } from '../capabilities/registry';
import { assembleBotSystemContext } from '../context/assemblers';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { START_BOT_TASK_SPEC } from './bot-collab-tools';
import type { Bot } from './bots';
import { readCompactionGuard } from './compaction-guard';
import { buildCompactionPrompt, buildCompactionSummary, type ContextMessage } from './context';
import {
  createGroupAutoCompactor,
  GROUP_COMPACTION_SOFT_CAP_TOKENS,
  groupCompactionGuardKey,
} from './group-chat-compaction';
import type { GroupMessage, GroupSession } from './group-chats';
import { createDomains } from './index';
import { DELEGATE_TO_BOT_SPEC } from './object-calls';
import { buildHeartbeatInstruction, buildProactiveContextPacket } from './proactive/helpers';
import { TOOL_CALL_NAME } from './tool-registry';

function makeGroupTurn(params: {
  groupChatId: string;
  groupSessionId: string;
  botId: string;
  turnIndex: number;
  userFact: string;
  botReply: string;
  paddingChars?: number;
}): { messages: GroupMessage[]; turn: { messageSeqs: number[]; replySeq: number } } {
  const userSeq = params.turnIndex * 2 - 1;
  const replySeq = params.turnIndex * 2;
  const pad = params.paddingChars ? ` ${'x'.repeat(params.paddingChars)}` : '';
  const now = 1_700_000_000_000 + params.turnIndex * 1000;
  return {
    messages: [
      {
        id: `gm-u-${userSeq}`,
        groupChatId: params.groupChatId,
        groupSessionId: params.groupSessionId,
        seq: userSeq,
        sender: { kind: 'user', displayName: 'Alice' },
        text: `${params.userFact}${pad}`,
        createdAt: now,
      },
      {
        id: `gm-b-${replySeq}`,
        groupChatId: params.groupChatId,
        groupSessionId: params.groupSessionId,
        seq: replySeq,
        sender: { kind: 'bot', botId: params.botId, displayName: 'Planner' },
        text: `${params.botReply}${pad}`,
        createdAt: now + 500,
      },
    ],
    turn: { messageSeqs: [userSeq], replySeq },
  };
}

test('Item 1-2 (A2): rolling Group Chat compaction preserves priorCompaction.summary across 1st -> 2nd -> 3rd compactions (fallback and semantic prompt)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-batch1-a2-'));
  const store = openWorkspace(dir);
  try {
    const groupChatId = 'gc-rolling';
    const groupSessionId = 'gs-rolling';
    const botId = 'bot-planner';
    const allMessages: GroupMessage[] = [];
    const deliveredTurns: Array<{ messageSeqs: number[]; replySeq: number }> = [];

    const addTurns = (specs: Array<{ idx: number; userFact: string; botReply: string }>) => {
      for (const spec of specs) {
        const created = makeGroupTurn({
          groupChatId,
          groupSessionId,
          botId,
          turnIndex: spec.idx,
          userFact: spec.userFact,
          botReply: spec.botReply,
          paddingChars: 3400,
        });
        allMessages.push(...created.messages);
        deliveredTurns.push(created.turn);
      }
      const existing = store.get<GroupSession>(STORE_TABLES.group_sessions, groupSessionId);
      const latestSeq = allMessages.at(-1)!.seq;
      store.put<GroupSession>(STORE_TABLES.group_sessions, {
        id: groupSessionId,
        version: (existing?.version ?? 0) + 1,
        groupChatId,
        title: 'Rolling Compaction Group',
        archived: false,
        nextSeq: latestSeq + 1,
        completedSeq: latestSeq,
        botCursors: {
          [botId]: {
            ...(existing?.botCursors?.[botId] ?? {}),
            lastDeliveredSeq: latestSeq,
            deliveredTurns: [
              ...(existing?.botCursors?.[botId]?.deliveredTurns ?? []),
              ...deliveredTurns.slice(-specs.length),
            ],
            harnessEpoch: existing?.botCursors?.[botId]?.harnessEpoch ?? 0,
            summaryVersion: existing?.botCursors?.[botId]?.summaryVersion ?? 0,
          },
        },
        ...(existing?.botCompactions ? { botCompactions: existing.botCompactions } : {}),
        createdAt: existing?.createdAt ?? 1_700_000_000_000,
        updatedAt: Date.now(),
      });
    };

    // --- Part A: Deterministic fallback path (no semantic summarizer) ---
    assert.equal(GROUP_COMPACTION_SOFT_CAP_TOKENS, 500_000);
    const fallbackCompactor = createGroupAutoCompactor(store);
    const runCompact = (compactor: ReturnType<typeof createGroupAutoCompactor>, priorSummary?: string) =>
      compactor.maybeCompactBeforeTurn({
        groupSessionId,
        botId,
        botName: 'Planner',
        windowTokens: 8192,
        allMessages,
        visibleBotIds: new Set([botId]),
        renderedSystem: priorSummary ? `System\n${priorSummary}` : 'System',
        currentUserText: 'Next turn question',
      });

    // 1st compaction: turns 1..4 -> compacts turns 1..2 (keeps 2 recent turns)
    addTurns([
      { idx: 1, userFact: 'FACT_TURN_1_BUDGET_42K', botReply: 'ACK_BUDGET_42K' },
      { idx: 2, userFact: 'FACT_TURN_2_OWNER_ALICE', botReply: 'ACK_OWNER_ALICE' },
      { idx: 3, userFact: 'FACT_TURN_3_SCOPE_CORE', botReply: 'ACK_SCOPE_CORE' },
      { idx: 4, userFact: 'FACT_TURN_4_MILESTONE_A', botReply: 'ACK_MILESTONE_A' },
    ]);
    const c1 = await runCompact(fallbackCompactor);
    assert.equal(c1.compacted, true, '1st group compaction should run');
    assert.ok(c1.compaction?.summary.includes('FACT_TURN_1_BUDGET_42K'), '1st compaction must retain turn 1 fact');

    // 2nd rolling compaction: add turns 5..6 -> compacts turns 3..4 while merging prior summary
    addTurns([
      { idx: 5, userFact: 'FACT_TURN_5_DATE_NOV15', botReply: 'ACK_DATE_NOV15' },
      { idx: 6, userFact: 'FACT_TURN_6_REVIEW_BOB', botReply: 'ACK_REVIEW_BOB' },
    ]);
    const c2 = await runCompact(fallbackCompactor, c1.compaction?.summary);
    assert.equal(c2.compacted, true, '2nd rolling group compaction should run');
    assert.ok(
      c2.compaction?.summary.includes('FACT_TURN_1_BUDGET_42K'),
      '2nd rolling compaction must preserve turn 1 fact from priorCompaction.summary',
    );
    assert.ok(
      c2.compaction?.summary.includes('FACT_TURN_3_SCOPE_CORE'),
      '2nd rolling compaction must include newly compacted turn 3 fact',
    );

    // 3rd rolling compaction: add turns 7..8 -> compacts turns 5..6 while still preserving turn 1 fact
    addTurns([
      { idx: 7, userFact: 'FACT_TURN_7_SIGN_OFF_OK', botReply: 'ACK_SIGN_OFF_OK' },
      { idx: 8, userFact: 'FACT_TURN_8_FINAL_CHECK', botReply: 'ACK_FINAL_CHECK' },
    ]);
    const c3 = await runCompact(fallbackCompactor, c2.compaction?.summary);
    assert.equal(c3.compacted, true, '3rd rolling group compaction should run');
    assert.ok(
      c3.compaction?.summary.includes('FACT_TURN_1_BUDGET_42K'),
      '3rd rolling compaction must still retain turn 1 fact across consecutive rollovers',
    );
    assert.ok(
      c3.compaction?.summary.includes('FACT_TURN_3_SCOPE_CORE'),
      '3rd rolling compaction must retain turn 3 fact from 2nd compaction',
    );
    assert.ok(
      c3.compaction?.summary.includes('FACT_TURN_5_DATE_NOV15'),
      '3rd rolling compaction must include newly compacted turn 5 fact',
    );

    // --- Part C: Behavioral check for 500K group soft cap on 1M window ---
    const softCapSessionId = 'gs-500k-soft-cap';
    const softCapTurns = [1, 2, 3, 4].map((idx) =>
      makeGroupTurn({
        groupChatId,
        groupSessionId: softCapSessionId,
        botId,
        turnIndex: idx,
        userFact: `TURN_${idx}`,
        botReply: `REPLY_${idx}`,
        paddingChars: 240_000, // ~60K tokens/message -> ~120K/turn; 4 turns ≈ 480K > 400K (500K * 0.8), < 800K (1M * 0.8)
      }),
    );
    const softCapMessages = softCapTurns.flatMap((t) => t.messages);
    store.put<GroupSession>(STORE_TABLES.group_sessions, {
      id: softCapSessionId,
      version: 1,
      groupChatId,
      title: 'Group 500K soft cap check',
      nextSeq: softCapMessages.length + 1,
      completedSeq: softCapMessages.length,
      archived: false,
      botCursors: {
        [botId]: {
          lastDeliveredSeq: softCapMessages[softCapMessages.length - 1]!.seq,
          deliveredTurns: softCapTurns.map((t) => t.turn),
          summaryVersion: 0,
          harnessEpoch: 0,
        },
      },
      createdAt: 1_700_000_000_000,
      updatedAt: Date.now(),
    });
    // 1. With allowExtendedContextWindow=true on a 1M window, ~480K (< 800K) must NOT compact.
    const deferredOn1M = await fallbackCompactor.maybeCompactBeforeTurn({
      groupSessionId: softCapSessionId,
      botId,
      botName: 'Planner',
      allowExtendedContextWindow: true,
      windowTokens: 1_000_000,
      allMessages: softCapMessages,
      visibleBotIds: new Set([botId]),
      renderedSystem: 'System',
      currentUserText: 'Check 1M extended window',
    });
    assert.equal(deferredOn1M.compacted, false, 'allowExtendedContextWindow=true must defer compaction at ~480K on 1M');

    // 2. Under default 500K soft cap, ~240K (2 turns) does NOT compact (> 160K old cap, < 400K new cap).
    const midSessionId = 'gs-500k-mid';
    const midTurns = [1, 2].map((idx) =>
      makeGroupTurn({
        groupChatId,
        groupSessionId: midSessionId,
        botId,
        turnIndex: idx,
        userFact: `MID_${idx}`,
        botReply: `MID_REPLY_${idx}`,
        paddingChars: 240_000,
      }),
    );
    const midMessages = midTurns.flatMap((t) => t.messages);
    store.put<GroupSession>(STORE_TABLES.group_sessions, {
      id: midSessionId,
      version: 1,
      groupChatId,
      title: 'Group 500K mid check',
      nextSeq: midMessages.length + 1,
      completedSeq: midMessages.length,
      archived: false,
      botCursors: {
        [botId]: {
          lastDeliveredSeq: midMessages[midMessages.length - 1]!.seq,
          deliveredTurns: midTurns.map((t) => t.turn),
          summaryVersion: 0,
          harnessEpoch: 0,
        },
      },
      createdAt: 1_700_000_000_000,
      updatedAt: Date.now(),
    });
    const below500kCap = await fallbackCompactor.maybeCompactBeforeTurn({
      groupSessionId: midSessionId,
      botId,
      botName: 'Planner',
      allowExtendedContextWindow: false,
      windowTokens: 1_000_000,
      allMessages: midMessages,
      visibleBotIds: new Set([botId]),
      renderedSystem: 'System',
      currentUserText: 'Check mid usage under 500K cap',
    });
    assert.equal(below500kCap.compacted, false, '~240K must NOT compact under default 500K soft cap (400K threshold)');

    // 3. Under default 500K soft cap, ~480K (>= 400K) DOES trigger group compaction.
    const compactedAt500kCap = await fallbackCompactor.maybeCompactBeforeTurn({
      groupSessionId: softCapSessionId,
      botId,
      botName: 'Planner',
      allowExtendedContextWindow: false,
      windowTokens: 1_000_000,
      allMessages: softCapMessages,
      visibleBotIds: new Set([botId]),
      renderedSystem: 'System',
      currentUserText: 'Check 500K default soft cap trigger',
    });
    assert.equal(compactedAt500kCap.compacted, true, '~480K must trigger compaction under default 500K soft cap');

    // --- Part B: Semantic prompt path (`buildCompactionPrompt` + `buildCompactionSummary` unit checks) ---
    const rollingMessages: ContextMessage[] = [
      {
        id: 'prior-compaction:4',
        seq: 4,
        role: 'system',
        text: 'Earlier group summary (through seq #4):\nGoals:\n- FACT_TURN_1_BUDGET_42K\n- FACT_TURN_3_SCOPE_CORE',
        createdAt: 1_700_000_010_000,
      },
      {
        id: 'm5',
        seq: 5,
        role: 'user',
        text: '[Alice]: FACT_TURN_5_DATE_NOV15',
        createdAt: 1_700_000_020_000,
      },
      {
        id: 'm6',
        seq: 6,
        role: 'assistant',
        text: 'ACK_DATE_NOV15',
        createdAt: 1_700_000_021_000,
      },
    ];
    const promptMsgs = buildCompactionPrompt(rollingMessages, 'Preserve decisions');
    const userPrompt = promptMsgs.find((m) => m.role === 'user')?.content ?? '';
    assert.ok(
      userPrompt.includes('FACT_TURN_1_BUDGET_42K'),
      'buildCompactionPrompt must include prior-compaction summary instead of dropping role:system',
    );
    assert.ok(
      userPrompt.includes('FACT_TURN_5_DATE_NOV15'),
      'buildCompactionPrompt must include newer turns alongside prior summary',
    );

    const directFallback = buildCompactionSummary(rollingMessages, 'Preserve decisions');
    assert.ok(
      directFallback.includes('FACT_TURN_1_BUDGET_42K'),
      'buildCompactionSummary must preserve prior-compaction summary content',
    );
    assert.ok(directFallback.includes('FACT_TURN_5_DATE_NOV15'));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Group Chat auto-compaction wires compaction-guard breaker to stop repeated failing and low-yield retry loops', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-batch1-group-guard-'));
  const store = openWorkspace(dir);
  try {
    const groupChatId = 'gc-guard';
    const groupSessionId = 'gs-guard';
    const botA = 'bot-a';
    const botB = 'bot-b';
    const allMessages: GroupMessage[] = [];
    const turnsA: Array<{ messageSeqs: number[]; replySeq: number }> = [];
    const turnsB: Array<{ messageSeqs: number[]; replySeq: number }> = [];

    for (let idx = 1; idx <= 4; idx += 1) {
      const created = makeGroupTurn({
        groupChatId,
        groupSessionId,
        botId: botA,
        turnIndex: idx,
        userFact: `GUARD_FACT_TURN_${idx}`,
        botReply: `GUARD_ACK_TURN_${idx}`,
        paddingChars: 2400,
      });
      allMessages.push(...created.messages);
      turnsA.push(created.turn);
      turnsB.push(created.turn);
    }

    const latestSeq = allMessages.at(-1)!.seq;
    store.put<GroupSession>(STORE_TABLES.group_sessions, {
      id: groupSessionId,
      version: 1,
      groupChatId,
      title: 'Guard Test Group',
      archived: false,
      nextSeq: latestSeq + 1,
      completedSeq: latestSeq,
      botCursors: {
        [botA]: {
          lastDeliveredSeq: latestSeq,
          deliveredTurns: [...turnsA],
          harnessEpoch: 0,
          summaryVersion: 0,
        },
        [botB]: {
          lastDeliveredSeq: latestSeq,
          deliveredTurns: [...turnsB],
          harnessEpoch: 0,
          summaryVersion: 0,
        },
      },
      createdAt: 1_700_000_000_000,
      updatedAt: Date.now(),
    });

    // --- Part A: Repeated failing compactions trip the failure breaker and prevent futile retry loops ---
    let failCommits = true;
    let summarizerCalls = 0;
    const flakyStore: Store = {
      ...store,
      transaction<T>(write: () => T): T {
        if (failCommits) {
          throw new Error('simulated compaction persist failure');
        }
        return store.transaction(write);
      },
    };
    const failingCompactor = createGroupAutoCompactor(flakyStore, () => async () => {
      summarizerCalls += 1;
      return 'Summary of earlier multi-BOT group chat turns with key decisions.';
    });

    const checkBot = (botId: string, renderedSystem = 'System') =>
      failingCompactor.maybeCompactBeforeTurn({
        groupSessionId,
        botId,
        botName: botId === botA ? 'Planner' : 'Reviewer',
        windowTokens: 4096,
        allMessages,
        visibleBotIds: new Set([botA, botB]),
        renderedSystem,
        currentUserText: 'Follow-up turn',
      });

    const fail1 = await checkBot(botA);
    assert.equal(fail1.compacted, false);
    assert.equal(summarizerCalls, 1);
    const guardAfter1 = readCompactionGuard(store, groupCompactionGuardKey(groupSessionId, botA));
    assert.equal(guardAfter1.failedCompactions, 1);
    assert.equal(guardAfter1.trippedReason, undefined);

    const fail2 = await checkBot(botA);
    assert.equal(fail2.compacted, false);
    assert.equal(summarizerCalls, 2);
    const guardAfter2 = readCompactionGuard(store, groupCompactionGuardKey(groupSessionId, botA));
    assert.equal(guardAfter2.failedCompactions, 2);
    assert.equal(guardAfter2.trippedReason, 'failed');

    // 3rd attempt must be short-circuited by compaction-guard before invoking the summarizer again.
    failCommits = false;
    const blocked3 = await checkBot(botA);
    assert.equal(blocked3.compacted, false);
    assert.equal(
      summarizerCalls,
      2,
      'tripped failure breaker must skip compaction without invoking summarizer in a futile retry loop',
    );

    // Sibling BOT in the same group session has an independent guard key and compacts normally.
    const siblingRes = await checkBot(botB);
    assert.equal(siblingRes.compacted, true);
    assert.equal(summarizerCalls, 3);
    assert.equal(readCompactionGuard(store, groupCompactionGuardKey(groupSessionId, botB)).failedCompactions, 0);

    // --- Part B: Repeated low-yield (still-pressurized) compactions trip the ineffective breaker ---
    const ineffSessionId = 'gs-guard-ineff';
    const ineffMessages: GroupMessage[] = [];
    const ineffTurns: Array<{ messageSeqs: number[]; replySeq: number }> = [];
    const addIneffTurns = (indices: number[]) => {
      for (const idx of indices) {
        const created = makeGroupTurn({
          groupChatId,
          groupSessionId: ineffSessionId,
          botId: botA,
          turnIndex: idx,
          userFact: `INEFF_TURN_${idx}`,
          botReply: `INEFF_ACK_${idx}`,
          paddingChars: 2400,
        });
        ineffMessages.push(...created.messages);
        ineffTurns.push(created.turn);
      }
      const existing = store.get<GroupSession>(STORE_TABLES.group_sessions, ineffSessionId);
      const topSeq = ineffMessages.at(-1)!.seq;
      store.put<GroupSession>(STORE_TABLES.group_sessions, {
        id: ineffSessionId,
        version: (existing?.version ?? 0) + 1,
        groupChatId,
        title: 'Ineffective Guard Group',
        archived: false,
        nextSeq: topSeq + 1,
        completedSeq: topSeq,
        botCursors: {
          [botA]: {
            ...(existing?.botCursors?.[botA] ?? {}),
            lastDeliveredSeq: topSeq,
            deliveredTurns: [
              ...(existing?.botCursors?.[botA]?.deliveredTurns ?? []),
              ...ineffTurns.slice(-indices.length),
            ],
            harnessEpoch: existing?.botCursors?.[botA]?.harnessEpoch ?? 0,
            summaryVersion: existing?.botCursors?.[botA]?.summaryVersion ?? 0,
          },
        },
        ...(existing?.botCompactions ? { botCompactions: existing.botCompactions } : {}),
        createdAt: existing?.createdAt ?? 1_700_000_000_000,
        updatedAt: Date.now(),
      });
    };

    let ineffSummarizerCalls = 0;
    const ineffCompactor = createGroupAutoCompactor(store, () => async () => {
      ineffSummarizerCalls += 1;
      return 'Concise summary that still cannot relieve an oversized system prompt.';
    });
    // System prompt alone occupies ~75% of the 4096-token window, so post-compaction usage stays above the 70% relief share.
    const oversizedSystem = `System ${'s'.repeat(12_000)}`;

    addIneffTurns([1, 2, 3, 4]);
    const ineff1 = await ineffCompactor.maybeCompactBeforeTurn({
      groupSessionId: ineffSessionId,
      botId: botA,
      botName: 'Planner',
      windowTokens: 4096,
      allMessages: ineffMessages,
      visibleBotIds: new Set([botA]),
      renderedSystem: oversizedSystem,
      currentUserText: 'Turn 4 check',
    });
    assert.equal(ineff1.compacted, true);
    assert.equal(ineffSummarizerCalls, 1);
    assert.equal(readCompactionGuard(store, groupCompactionGuardKey(ineffSessionId, botA)).ineffectiveCompactions, 1);

    addIneffTurns([5, 6]);
    const ineff2 = await ineffCompactor.maybeCompactBeforeTurn({
      groupSessionId: ineffSessionId,
      botId: botA,
      botName: 'Planner',
      windowTokens: 4096,
      allMessages: ineffMessages,
      visibleBotIds: new Set([botA]),
      renderedSystem: oversizedSystem,
      currentUserText: 'Turn 6 check',
    });
    assert.equal(ineff2.compacted, true);
    assert.equal(ineffSummarizerCalls, 2);
    const ineffGuard = readCompactionGuard(store, groupCompactionGuardKey(ineffSessionId, botA));
    assert.equal(ineffGuard.ineffectiveCompactions, 2);
    assert.equal(ineffGuard.trippedReason, 'ineffective');

    addIneffTurns([7, 8]);
    const ineff3 = await ineffCompactor.maybeCompactBeforeTurn({
      groupSessionId: ineffSessionId,
      botId: botA,
      botName: 'Planner',
      windowTokens: 4096,
      allMessages: ineffMessages,
      visibleBotIds: new Set([botA]),
      renderedSystem: oversizedSystem,
      currentUserText: 'Turn 8 check',
    });
    assert.equal(ineff3.compacted, false);
    assert.equal(
      ineffSummarizerCalls,
      2,
      'tripped ineffective breaker must skip further futile zero-yield compactions',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Item 1-3 (A3): interactive delegate_to_bot and start_bot_task isolate per-call context (new_ephemeral + historyScope=none) without assistant-only history blobs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-batch1-a3-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const capturedChildPrepared: PreparedRun[] = [];
  let specialistId = '';
  let thirdChildRunId = '';
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });
  const models: Models = {
    handlers: {},
    async execute(execution) {
      const attemptId = execution.attempt({ model: 'stub' });
      if (execution.run.request.trigger === 'object_call') {
        capturedChildPrepared.push(execution.prepared);
        const promptText = execution.prepared.messages.findLast((m) => m.role === 'user')?.content ?? '';
        return { text: `CHILD_REPLY_FOR::${promptText}` };
      }
      // 1st interactive synchronous delegation
      await execution.callTool(attemptId, 'tc-del-1', TOOL_CALL_NAME, {
        name: 'delegate_to_bot',
        arguments: { botId: specialistId, request: 'FIRST_DELEGATION_SECRET_ALPHA' },
      });
      // 2nd interactive synchronous delegation to the same specialist
      await execution.callTool(attemptId, 'tc-del-2', TOOL_CALL_NAME, {
        name: 'delegate_to_bot',
        arguments: { botId: specialistId, request: 'SECOND_DELEGATION_TASK_BETA' },
      });
      // 3rd interactive async delegation via start_bot_task
      const asyncRes = (await execution.callTool(attemptId, 'tc-async-3', TOOL_CALL_NAME, {
        name: 'start_bot_task',
        arguments: { botId: specialistId, request: 'THIRD_ASYNC_TASK_GAMMA', notifyOnComplete: false },
      })) as { childRunId: string };
      thirdChildRunId = asyncRes.childRunId;
      return { text: 'PARENT_OK' };
    },
  };
  runtime.configure(domains, models);
  runtime.resume();

  try {
    const coordinator = domains.handlers['bots.save']!({
      name: 'Coordinator',
      role: 'Delegates specialist subtasks',
      permissionPolicy: 'trusted',
    }) as { id: string };
    const specialist = domains.handlers['bots.save']!({
      name: 'Specialist',
      role: 'Executes focused subtasks',
      permissionPolicy: 'trusted',
    }) as { id: string };
    specialistId = specialist.id;
    const conv = domains.handlers['conversations.create']!({
      botId: coordinator.id,
      title: 'Interactive Delegation Test',
    }) as { id: string };

    const parentRun = runtime.runs.start({
      requestId: 'req-a3-parent',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: coordinator.id },
      target: { sessionId: conv.id },
      input: { text: 'Coordinate two specialist tasks' },
    });
    const parentSettled = await runtime.runs.wait(parentRun.id);
    assert.equal(
      parentSettled.status,
      'succeeded',
      `parentRun failed: ${parentSettled.error} ${JSON.stringify(parentSettled.errorDetail)}`,
    );
    assert.ok(thirdChildRunId, 'Expected start_bot_task to return childRunId');
    const thirdSettled = await runtime.runs.wait(thirdChildRunId);
    assert.equal(thirdSettled.status, 'succeeded');

    assert.equal(capturedChildPrepared.length, 3, 'Expected 3 specialist object_call executions');

    for (const [idx, prep] of capturedChildPrepared.entries()) {
      assert.equal(
        prep.sessionMode,
        'new_ephemeral',
        `object_call #${idx + 1} must use new_ephemeral to prevent unbounded native session bloat`,
      );
      const nonSystem = prep.messages.filter((m) => m.role !== 'system');
      assert.equal(
        nonSystem.length,
        1,
        `object_call #${idx + 1} must contain only the current task prompt (no prior assistant-only history blob)`,
      );
      assert.equal(nonSystem[0]!.role, 'user', `object_call #${idx + 1} first non-system turn must be role:user`);
    }

    const secondDump = capturedChildPrepared[1]!.messages.map((m) => m.content).join('\n');
    assert.equal(
      secondDump.includes('FIRST_DELEGATION_SECRET_ALPHA'),
      false,
      '2nd delegate_to_bot must not carry prior assistant-only reply from 1st delegation',
    );
    const thirdDump = capturedChildPrepared[2]!.messages.map((m) => m.content).join('\n');
    assert.equal(
      thirdDump.includes('SECOND_DELEGATION_TASK_BETA'),
      false,
      'start_bot_task must not carry prior assistant-only reply from earlier delegations',
    );
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Item 1-5 (N2): mirrored schedule_push leading assistant message in IM DM is normalized so prepared.messages starts with role:user and keeps historyIdGroups aligned', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-batch1-n2-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });
  try {
    const bot = domains.handlers['bots.save']!({
      name: 'Channel Digest Bot',
      role: 'Sends scheduled digests and answers follow-ups',
    }) as { id: string };

    // Case 1: Fresh IM DM session seeded with a mirrored `schedule_push` assistant message as seq 1,
    // followed by the user's first reply as seq 2.
    const sessionKey = 'channel:ch-wx-1:dm:user-42';
    const mirroredId = domains.mirrorChannelScheduledPush!({
      botId: bot.id,
      channelId: 'ch-wx-1',
      sessionKey,
      sessionTitle: 'WeChat · Alice',
      text: 'MIRRORED_SCHEDULE_PUSH_BODY: 3 PRs need review today.',
      runId: 'run-sched-push-1',
      trigger: { kind: 'schedule_push', label: 'Daily Digest', sourceId: 'sched-1' },
    });
    assert.ok(mirroredId, 'Expected schedule_push mirror message to be written');

    const channelSession = store
      .list<Item & { botId: string; purpose?: string; purposeRef?: string }>(STORE_TABLES.bot_sessions)
      .find((s) => s.botId === bot.id && s.purpose === 'channel' && s.purposeRef === sessionKey);
    assert.ok(channelSession, 'Expected mirrored channel session');

    const sent1 = domains.handlers['conversations.send']!({
      botId: bot.id,
      sessionId: channelSession.id,
      requestId: 'req-dm-reply-1',
      text: 'Tell me more about PR #2.',
    }) as { runId: string };
    const run1 = runtime.runs.get(sent1.runId)!;
    const prep1 = await domains.prepare(run1);

    const nonSystem1 = prep1.messages.filter((m) => m.role !== 'system');
    assert.ok(nonSystem1.length >= 1, 'Expected at least one non-system message');
    assert.equal(
      nonSystem1[0]!.role,
      'user',
      'First non-system message MUST be role:user so Anthropic /v1/messages never rejects with HTTP 400',
    );
    for (let i = 1; i < nonSystem1.length; i += 1) {
      assert.notEqual(
        nonSystem1[i]!.role,
        nonSystem1[i - 1]!.role,
        'Non-system messages must strictly alternate user/assistant roles',
      );
    }
    const joined1 = nonSystem1.map((m) => m.content).join('\n');
    assert.ok(
      joined1.includes('MIRRORED_SCHEDULE_PUSH_BODY: 3 PRs need review today.'),
      'Mirrored schedule push text must be preserved so the BOT knows what was pushed',
    );
    assert.ok(joined1.includes('Tell me more about PR #2.'), 'Current user prompt must be preserved');

    const prior1 = nonSystem1.slice(0, -1);
    const idGroups1 = prep1.metadata?.historyIdGroups as string[][];
    const maxSeqs1 = prep1.metadata?.historyMaxSeqs as number[];
    assert.equal(idGroups1.length, prior1.length, 'historyIdGroups.length must equal prior.length');
    assert.equal(maxSeqs1.length, prior1.length, 'historyMaxSeqs.length must equal prior.length');

    // Case 2: Multi-turn session starting with leading assistant message (e.g., post-compaction schedule_push
    // followed by an answered user/assistant pair, then a new user reply).
    const multiSess = domains.handlers['conversations.create']!({
      botId: bot.id,
      title: 'Post-Compaction Schedule Push',
    }) as { id: string };
    const now = Date.now();
    store.put(STORE_TABLES.messages, {
      id: 'mp-1',
      botId: bot.id,
      sessionId: multiSess.id,
      seq: 1,
      role: 'assistant',
      text: 'PUSH_BEFORE_MULTI_TURN',
      trigger: { kind: 'schedule_push', label: 'Morning Check' },
      createdAt: now - 4000,
    });
    store.put(STORE_TABLES.messages, {
      id: 'mp-2',
      botId: bot.id,
      sessionId: multiSess.id,
      seq: 2,
      role: 'user',
      text: 'USER_TURN_A',
      createdAt: now - 3000,
    });
    store.put(STORE_TABLES.messages, {
      id: 'mp-3',
      botId: bot.id,
      sessionId: multiSess.id,
      seq: 3,
      role: 'assistant',
      text: 'ASSISTANT_TURN_A',
      userMessageId: 'mp-2',
      createdAt: now - 2000,
    });
    const multiRow = store.get<Item & { nextSeq: number }>(STORE_TABLES.bot_sessions, multiSess.id)!;
    store.put(STORE_TABLES.bot_sessions, { ...multiRow, nextSeq: 4, completedSeq: 3 });

    const sent2 = domains.handlers['conversations.send']!({
      botId: bot.id,
      sessionId: multiSess.id,
      requestId: 'req-multi-reply-2',
      text: 'USER_TURN_B',
    }) as { runId: string };
    const prep2 = await domains.prepare(runtime.runs.get(sent2.runId)!);

    const nonSystem2 = prep2.messages.filter((m) => m.role !== 'system');
    assert.deepEqual(
      nonSystem2.map((m) => m.role),
      ['user', 'assistant', 'user'],
      'Multi-turn history starting with assistant must fold into first user turn and strictly alternate',
    );
    assert.ok(nonSystem2[0]!.content.includes('PUSH_BEFORE_MULTI_TURN'));
    assert.ok(nonSystem2[0]!.content.includes('USER_TURN_A'));
    assert.ok(nonSystem2[1]!.content.includes('ASSISTANT_TURN_A'));
    assert.ok(nonSystem2[2]!.content.includes('USER_TURN_B'));

    const prior2 = nonSystem2.slice(0, -1);
    const idGroups2 = prep2.metadata?.historyIdGroups as string[][];
    const maxSeqs2 = prep2.metadata?.historyMaxSeqs as number[];
    assert.equal(idGroups2.length, prior2.length, 'Multi-turn historyIdGroups.length must equal prior.length');
    assert.equal(maxSeqs2.length, prior2.length, 'Multi-turn historyMaxSeqs.length must equal prior.length');
    assert.deepEqual(
      idGroups2[0],
      ['mp-1', 'mp-2'],
      'Leading assistant message ID must merge into first historyIdGroup',
    );
    assert.equal(maxSeqs2[0], 2);
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Item 1-11 (O1): scheduled BOTs, proactive briefings, and delegation synthesis include concise user-first reporting rule', async () => {
  const snapshot = evaluateCapabilities({
    executorKind: 'bot',
    executorId: 'bot-ops',
    trigger: 'schedule',
    permissionPolicy: 'workspace_auto',
    trustedEffective: false,
    planMode: false,
    nonOwner: false,
    isGroupChannel: false,
    isNativeGroupChat: false,
    isReadOnlyHeartbeat: false,
    workspaceBound: false,
    hasWorkspaceRead: false,
    hasWorkspaceWrite: false,
    hasRunOutputDir: false,
    allowShell: false,
    memoryAllowed: false,
    allowHostMcpAndCua: false,
    browserEnabled: false,
    browserProfileAvailable: false,
  });

  // 1. assembleBotSystemContext for schedule, schedule_trial, proactive includes user-first reporting rule,
  //    while bot_message remains unchanged.
  for (const trigger of ['schedule', 'schedule_trial', 'proactive'] as const) {
    const assembled = assembleBotSystemContext({
      botName: 'Ops Watcher',
      botRole: 'Monitors services',
      trigger,
      planMode: false,
      snapshot,
      runtimeEnvLines: [],
      memoryAllowed: false,
      searchableMemoryCount: 0,
    });
    const combined = assembled.allBlocks.join('\n');
    assert.match(
      combined,
      /decision|action|attention/i,
      `${trigger} prompt must instruct leading with items needing user decision/action/attention`,
    );
    assert.match(combined, /at most 3/i, `${trigger} prompt must cap new items at 3 concise points`);
    assert.match(
      combined,
      /all OK|nothing/i,
      `${trigger} prompt must instruct omitting unchanged / all OK boilerplate`,
    );
  }

  const interactiveAssembled = assembleBotSystemContext({
    botName: 'Ops Watcher',
    botRole: 'Monitors services',
    trigger: 'bot_message',
    planMode: false,
    snapshot,
    runtimeEnvLines: [],
    memoryAllowed: false,
    searchableMemoryCount: 0,
  });
  assert.equal(
    interactiveAssembled.segments.stable.some((b) => b.id === 'cap:reporting_concise'),
    false,
    'bot_message prompt must not inject scheduled/proactive reporting block (preserves cache stability)',
  );

  // 2. proactive/helpers.ts briefing & heartbeat instruction includes user-first reporting rule
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-batch1-o1-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });
  try {
    const bot = domains.handlers['bots.save']!({
      name: 'Briefing Bot',
      role: 'Tracks daily updates',
      permissionPolicy: 'trusted',
    }) as Bot;
    const packet = buildProactiveContextPacket({
      store,
      bot,
      nowMs: Date.now(),
      todayReachOuts: 0,
      dailyCap: 3,
      hasUnreadProactive: false,
    });
    const heartbeat = buildHeartbeatInstruction({
      bot,
      activeItems: [{ id: 'f1', text: 'Check PR queue', enabled: true, updatedAt: Date.now() }],
      activeLoops: [],
      contextPacket: packet,
    });
    assert.match(heartbeat, /decision|action|attention/i, 'Heartbeat/briefing prompt must lead with actionable items');
    assert.match(heartbeat, /at most 3/i, 'Heartbeat/briefing prompt must cap new points at 3');
    assert.match(heartbeat, /all OK/i, 'Heartbeat/briefing prompt must omit unchanged all OK boilerplate');

    // 3. Delegation tool guidance and async wakeup synthesis instruction include user-first reporting rule
    assert.match(DELEGATE_TO_BOT_SPEC.guidance ?? '', /at most 3/i);
    assert.match(DELEGATE_TO_BOT_SPEC.guidance ?? '', /all OK/i);
    assert.match(START_BOT_TASK_SPEC.guidance ?? '', /at most 3/i);
    assert.match(START_BOT_TASK_SPEC.guidance ?? '', /all OK/i);

    const specialist = domains.handlers['bots.save']!({
      name: 'Analyst Bot',
      role: 'Analyzes metrics',
      permissionPolicy: 'trusted',
    }) as { id: string };
    const conv = domains.handlers['conversations.create']!({
      botId: bot.id,
      title: 'Synthesis Check',
    }) as { id: string };
    const parentRun = runtime.runs.start({
      requestId: 'req-o1-parent',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: conv.id },
      input: { text: 'Ask Analyst Bot to check metrics' },
    });
    const parentPrepared = await domains.prepare(parentRun);
    const parentExec: Execution = {
      run: parentRun,
      prepared: parentPrepared,
      signal: new AbortController().signal,
      attempt: () => 'att-o1',
      phase: () => {},
      delta: () => {},
      callTool: () => Promise.resolve(undefined),
      ask: async () => ({ decision: 'allow' }),
    };
    const task = (await domains.callTool(parentExec, 'att-o1', 'tc-o1-start', TOOL_CALL_NAME, {
      name: 'start_bot_task',
      arguments: { botId: specialist.id, request: 'Audit weekly metrics', notifyOnComplete: true },
    })) as { childRunId: string };
    const childRun = runtime.runs.get(task.childRunId)!;
    const childPrepared = await domains.prepare(childRun);
    const settledChild: Run = {
      ...childRun,
      status: 'succeeded',
      text: 'Metric A dropped 12%; all other 14 checks normal.',
      endedAt: Date.now(),
    };
    store.put<Run>(STORE_TABLES.runs, settledChild);
    domains.settle(settledChild, childPrepared);

    const wakeupRun = store
      .list<Run>(STORE_TABLES.runs)
      .find((r) => r.request.origin?.delegationWakeup === true && r.request.origin?.childRunId === childRun.id);
    assert.ok(wakeupRun, 'Expected delegation wakeup run to be queued');
    const wakeupInstruction = String(wakeupRun.request.input?.instruction ?? '');
    assert.match(wakeupInstruction, /decision|action|attention/i);
    assert.match(wakeupInstruction, /at most 3/i);
    assert.match(wakeupInstruction, /all OK/i);
  } finally {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
