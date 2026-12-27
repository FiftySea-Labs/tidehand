import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildDisplayBotMessages,
  buildDisplayGroupMessages,
  extractSettledRunActivity,
  isMobileDeliverableSettledStream,
  orderMobileBotMessagesByTurnAnchor,
  upsertOptimisticSettledBotMessage,
  upsertOptimisticSettledGroupMessage,
} from './streamSettleProjection';
import { projectGroupMessages, projectStreamMessages } from './streamProjection';
import type { MobileActiveRunStream, MobileChatMessage } from './botChatStore';
import type { MobileGroupMessage } from '../groups/groupChatStore';
import {
  handleGroupSessionsChangedTopicEvent,
  handleSettledRunTargetRefresh,
  materializeOptimisticSettledTarget,
  type HostTopicEventContext,
} from '../../context/remote-app/hostTopicHandlers';
import { resetAllRemoteStores, useChatStore, useRosterStore, useRunStreamStore } from '../../stores/remoteStores';

function makeStream(overrides: Partial<MobileActiveRunStream> = {}): MobileActiveRunStream {
  return {
    runId: 'run-mob-1',
    status: 'running',
    text: 'Mobile streamed reply',
    reasoningText: 'Thinking through the options',
    steps: [{ id: 'st-1', title: 'Read workspace', status: 'running' }],
    startedAt: 1_700_000_000_000,
    lastSeq: 5,
    ...overrides,
  };
}

test('extractSettledRunActivity normalizes trailing running steps and skips empty activity', () => {
  const empty = extractSettledRunActivity(makeStream({ reasoningText: '  ', steps: [], stepNotes: [] }));
  assert.equal(empty, null);

  const activity = extractSettledRunActivity(makeStream());
  assert.ok(activity);
  assert.equal(activity.runId, 'run-mob-1');
  assert.equal(activity.reasoningText, 'Thinking through the options');
  assert.equal(activity.steps[0]?.status, 'confirmed');
});

test('isMobileDeliverableSettledStream accepts deliverable outputs and rejects failed or NO_REPLY turns', () => {
  assert.equal(isMobileDeliverableSettledStream('succeeded', makeStream()), true);
  assert.equal(isMobileDeliverableSettledStream('partial', makeStream({ text: 'Partial answer' })), true);
  assert.equal(
    isMobileDeliverableSettledStream('succeeded', makeStream({ text: '', uiBlocks: [{ id: 'b1', kind: 'a2ui' }] })),
    true,
  );
  assert.equal(isMobileDeliverableSettledStream('failed', makeStream()), false);
  assert.equal(isMobileDeliverableSettledStream('interrupted', makeStream()), false);
  assert.equal(isMobileDeliverableSettledStream('succeeded', makeStream({ text: '   ' })), false);
  assert.equal(isMobileDeliverableSettledStream('succeeded', makeStream({ text: 'NO_REPLY' })), false);
  assert.equal(isMobileDeliverableSettledStream('succeeded', makeStream({ text: '[NO_REPLY]' })), false);
});

test('buildDisplayBotMessages + upsertOptimisticSettledBotMessage + loadPage keep stable key run:<runId> with zero gap', () => {
  const userMsg: MobileChatMessage = {
    id: 'msg-u-1',
    seq: 1,
    role: 'user',
    text: 'Hi',
    createdAt: 1_700_000_000_000,
  };

  // 1. Live streaming row appended under deterministic id run:run-mob-1
  const duringStream = buildDisplayBotMessages([userMsg], {
    runId: 'run-mob-1',
    startedAt: 1_700_000_000_100,
  });
  assert.equal(duringStream.length, 2);
  assert.equal(duringStream[1]?.id, 'run:run-mob-1');
  assert.equal(duringStream[1]?.streaming, true);

  // 2. On run.settled (before loadPage resolves), optimistic settled row replaces in place under same id
  const snap = makeStream({ status: 'succeeded', text: 'Final answer', endedAt: 1_700_000_002_000 });
  const afterOptimistic = upsertOptimisticSettledBotMessage([userMsg], { runId: 'run-mob-1', snap });
  assert.equal(afterOptimistic.length, 2);
  assert.equal(afterOptimistic[1]?.id, 'run:run-mob-1');
  assert.equal(afterOptimistic[1]?.streaming, false);
  assert.equal(afterOptimistic[1]?.text, 'Final answer');

  // Even if liveMeta briefly lingered, buildDisplayBotMessages never duplicates run:run-mob-1.
  assert.equal(buildDisplayBotMessages(afterOptimistic, { runId: 'run-mob-1' }), afterOptimistic);

  // 3. Authoritative loadPage returns with real seq and identical id run:run-mob-1
  const serverPage: MobileChatMessage[] = [
    { ...userMsg },
    {
      id: 'run:run-mob-1',
      seq: 2,
      role: 'assistant',
      runId: 'run-mob-1',
      text: 'Final answer',
      createdAt: 1_700_000_002_000,
    },
  ];
  const reconciled = projectStreamMessages(afterOptimistic, serverPage);
  assert.equal(reconciled.length, 2);
  assert.equal(reconciled[0], afterOptimistic[0], 'untouched historical row must preserve object reference');
  assert.equal(reconciled[1]?.id, 'run:run-mob-1');
  assert.equal(reconciled[1]?.seq, 2);

  // 4. Late run.settled arriving AFTER authoritative loadPage must not overwrite seq.
  const lateUpsert = upsertOptimisticSettledBotMessage(reconciled, { runId: 'run-mob-1', snap });
  assert.equal(lateUpsert, reconciled);
});

test('orderMobileBotMessagesByTurnAnchor and buildDisplayBotMessages keep replies anchored to their turn on legacy interleaved history', () => {
  const clean: MobileChatMessage[] = [
    { id: 'u1', seq: 1, role: 'user', text: 'First', runId: 'r1', createdAt: 1_000 },
    { id: 'run:r1', seq: 2, role: 'assistant', text: 'Reply 1', runId: 'r1', userMessageId: 'u1', createdAt: 1_500 },
    { id: 'u2', seq: 3, role: 'user', text: 'Second', runId: 'r2', createdAt: 2_000 },
  ];
  assert.equal(orderMobileBotMessagesByTurnAnchor(clean), clean);

  // Legacy interleaved persisted history: U1(1), U2(2), S1(3, steered on r1), A1(4, userMessageId=u1)
  const legacy: MobileChatMessage[] = [
    { id: 'u1', seq: 1, role: 'user', text: 'First', runId: 'r1', createdAt: 1_000 },
    { id: 'u2', seq: 2, role: 'user', text: 'Queued second', runId: 'r2', createdAt: 1_200 },
    { id: 's1', seq: 3, role: 'user', text: 'Steer first', runId: 'r1', steered: true, createdAt: 1_300 },
    { id: 'run:r1', seq: 4, role: 'assistant', text: 'Reply 1', runId: 'r1', userMessageId: 'u1', createdAt: 1_500 },
  ];
  assert.deepEqual(
    orderMobileBotMessagesByTurnAnchor(legacy).map((m) => m.id),
    ['u1', 's1', 'run:r1', 'u2'],
  );

  // Legacy Host streaming: U2 already exists in messages while r1 is still live -> placeholder anchors after U1, before U2.
  const liveLegacy = buildDisplayBotMessages(
    [
      { id: 'u1', seq: 1, role: 'user', text: 'First', runId: 'r1', createdAt: 1_000 },
      { id: 'u2', seq: 2, role: 'user', text: 'Queued second', runId: 'r2', createdAt: 1_200 },
    ],
    { runId: 'r1', startedAt: 1_100 },
  );
  assert.deepEqual(
    liveLegacy.map((m) => m.id),
    ['u1', 'run:r1', 'u2'],
  );
});

test('buildDisplayGroupMessages + upsertOptimisticSettledGroupMessage keep stable key run:<runId>', () => {
  const base: MobileGroupMessage[] = [
    {
      id: 'gm-u-1',
      seq: 1,
      sender: { kind: 'user', displayName: 'Alex' },
      text: 'Any updates?',
      createdAt: 1_000,
    },
  ];
  const live = buildDisplayGroupMessages(base, [{ runId: 'grun-1', botId: 'b1', botName: 'Alpha', roundId: 'rd-1' }]);
  assert.equal(live.length, 2);
  assert.equal(live[1]?.id, 'run:grun-1');
  assert.equal(live[1]?.streaming, true);

  const settled = upsertOptimisticSettledGroupMessage(base, {
    runId: 'grun-1',
    botId: 'b1',
    botName: 'Alpha',
    roundId: 'rd-1',
    snap: makeStream({ runId: 'grun-1', status: 'succeeded', text: 'Ready to ship.' }),
  });
  assert.equal(settled.length, 2);
  assert.equal(settled[1]?.id, 'run:grun-1');
  assert.equal(settled[1]?.streaming, false);
  assert.equal(settled[1]?.text, 'Ready to ship.');

  const serverGroupPage: MobileGroupMessage[] = [
    { ...base[0]! },
    {
      id: 'run:grun-1',
      seq: 2,
      roundId: 'rd-1',
      sender: { kind: 'bot', botId: 'b1', displayName: 'Alpha' },
      text: 'Ready to ship.',
      runId: 'grun-1',
      createdAt: 2_000,
    },
  ];
  const reconciled = projectGroupMessages(settled, serverGroupPage);
  assert.equal(reconciled[0], settled[0], 'historical group row must keep object reference');
  assert.equal(reconciled[1]?.id, 'run:grun-1');
});

test('materializeOptimisticSettledTarget populates stores synchronously for both BOT and Group targets', () => {
  resetAllRemoteStores();
  try {
    useRosterStore.setState({
      bots: [{ id: 'bot-alpha', name: 'Alpha' }],
    });
    const botSnap = makeStream({ runId: 'run-sync-1', status: 'succeeded', text: 'Instant bot settle' });
    materializeOptimisticSettledTarget({
      runId: 'run-sync-1',
      target: { kind: 'bot', botId: 'bot-alpha', sessionId: 'sess-sync' },
      settledStatus: 'succeeded',
      snap: botSnap,
      setProjectedSessionMessages: (sid, incoming) => useChatStore.getState().setSessionMessages(sid, incoming),
      setProjectedGroupMessages: (sid, incoming) =>
        useChatStore.setState((s) => ({
          groupMessagesBySession: { ...s.groupMessagesBySession, [sid]: [...incoming] },
        })),
    });

    const botMsgs = useChatStore.getState().messagesBySession['sess-sync'] ?? [];
    assert.equal(botMsgs.length, 1);
    assert.equal(botMsgs[0]?.id, 'run:run-sync-1');
    assert.equal(botMsgs[0]?.text, 'Instant bot settle');
    assert.ok(useRunStreamStore.getState().settledRunActivityByRunId['run-sync-1']);

    const groupSnap = makeStream({ runId: 'grun-sync-2', status: 'succeeded', text: 'Instant group settle' });
    materializeOptimisticSettledTarget({
      runId: 'grun-sync-2',
      target: { kind: 'group', groupChatId: 'g-1', groupSessionId: 'gs-sync', botId: 'bot-alpha', roundId: 'rd-1' },
      settledStatus: 'succeeded',
      snap: groupSnap,
      setProjectedSessionMessages: (sid, incoming) => useChatStore.getState().setSessionMessages(sid, incoming),
      setProjectedGroupMessages: (sid, incoming) =>
        useChatStore.setState((s) => ({
          groupMessagesBySession: { ...s.groupMessagesBySession, [sid]: [...incoming] },
        })),
    });

    const groupMsgs = useChatStore.getState().groupMessagesBySession['gs-sync'] ?? [];
    assert.equal(groupMsgs.length, 1);
    assert.equal(groupMsgs[0]?.id, 'run:grun-sync-2');
    assert.equal(groupMsgs[0]?.sender.displayName, 'Alpha');
    assert.ok(useRunStreamStore.getState().settledRunActivityByRunId['grun-sync-2']);
  } finally {
    resetAllRemoteStores();
  }
});

test('handleSettledRunTargetRefresh rolls back unconfirmed optimistic ghost when loadPage returns unchanged: true', async () => {
  resetAllRemoteStores();
  try {
    const persistedUser: MobileChatMessage = {
      id: 'u-1',
      seq: 1,
      role: 'user',
      text: 'Check in silently',
      createdAt: 1_000,
    };
    useChatStore.getState().setSessionMessages('sess-silent', [persistedUser]);

    const clearedRuns: string[] = [];
    const ctx = {
      hostId: 'host-1',
      activeHostRef: { current: { hostId: 'host-1' } },
      pageEtagBySessionRef: { current: new Map([['sess-silent', 'etag-1']]) },
      nextBeforeSeqRef: { current: {} },
      setHasMoreBySession: () => {},
      setProjectedSessionMessages: (sid: string, incoming: readonly MobileChatMessage[]) =>
        useChatStore.getState().setSessionMessages(sid, incoming),
      setProjectedGroupMessages: () => {},
      runPageCacheWrite: () => {},
      workspaceCache: { saveSessionSnapshot: async () => {}, saveGroupSessionSnapshot: async () => {} },
      chatCtrl: {
        loadPage: async () => ({ unchanged: true, etag: 'etag-1', messages: [], hasMore: false }),
      },
    } as unknown as HostTopicEventContext;

    // Host streamed draft text then silently suppressed persistence (noUpdate/deferredToBriefing).
    handleSettledRunTargetRefresh({
      ctx,
      runId: 'run-silent-ghost',
      target: { kind: 'bot', botId: 'bot-1', sessionId: 'sess-silent' },
      payload: { status: 'succeeded' },
      snap: makeStream({ runId: 'run-silent-ghost', status: 'succeeded', text: 'Draft text suppressed by host' }),
      clearRunTarget: (id) => clearedRuns.push(id),
    });

    // Optimistically materialized before loadPage settles, and clearRunTarget fired immediately.
    assert.equal(clearedRuns.length, 1);
    assert.equal(useChatStore.getState().messagesBySession['sess-silent']?.length, 2);

    // Once loadPage resolves with unchanged: true, the unconfirmed ghost message (seq === undefined) is rolled back.
    await new Promise((resolve) => setTimeout(resolve, 10));
    const afterRollback = useChatStore.getState().messagesBySession['sess-silent'] ?? [];
    assert.equal(afterRollback.length, 1);
    assert.equal(afterRollback[0]?.id, 'u-1');
  } finally {
    resetAllRemoteStores();
  }
});

test('handleSettledRunTargetRefresh defers clearRunTarget for empty-text attachment-only succeeded runs until loadPage completes', async () => {
  resetAllRemoteStores();
  try {
    let resolveLoadPage!: () => void;
    const clearedRuns: string[] = [];
    const ctx = {
      hostId: 'host-1',
      activeHostRef: { current: { hostId: 'host-1' } },
      pageEtagBySessionRef: { current: new Map() },
      nextBeforeSeqRef: { current: {} },
      setHasMoreBySession: () => {},
      setProjectedSessionMessages: (sid: string, incoming: readonly MobileChatMessage[]) =>
        useChatStore.getState().setSessionMessages(sid, incoming),
      setProjectedGroupMessages: () => {},
      runPageCacheWrite: () => {},
      workspaceCache: { saveSessionSnapshot: async () => {}, saveGroupSessionSnapshot: async () => {} },
      chatCtrl: {
        loadPage: () =>
          new Promise((resolve) => {
            resolveLoadPage = () =>
              resolve({
                unchanged: false,
                messages: [
                  {
                    id: 'run:run-att-only',
                    seq: 2,
                    role: 'assistant',
                    runId: 'run-att-only',
                    text: '',
                    attachments: [{ id: 'a-1', name: 'report.pdf', mimeType: 'application/pdf', size: 1024 }],
                    createdAt: 2_000,
                  },
                ],
                hasMore: false,
              });
          }),
      },
    } as unknown as HostTopicEventContext;

    handleSettledRunTargetRefresh({
      ctx,
      runId: 'run-att-only',
      target: { kind: 'bot', botId: 'bot-1', sessionId: 'sess-att' },
      payload: { status: 'succeeded' },
      snap: makeStream({ runId: 'run-att-only', status: 'succeeded', text: '' }),
      clearRunTarget: (id) => clearedRuns.push(id),
    });

    assert.equal(clearedRuns.length, 0, 'clearRunTarget must be deferred until loadPage finishes');
    resolveLoadPage();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(clearedRuns, ['run-att-only']);
    assert.equal(useChatStore.getState().messagesBySession['sess-att']?.[0]?.id, 'run:run-att-only');
  } finally {
    resetAllRemoteStores();
  }
});

test('projectStreamMessages and projectGroupMessages detect same-length uiBlocks content transitions', () => {
  const prevBot: MobileChatMessage[] = [
    {
      id: 'run:run-img',
      seq: 2,
      role: 'assistant',
      runId: 'run-img',
      text: 'Generating...',
      uiBlocks: [
        { kind: 'image_generation', id: 'img-1', status: 'generating', prompt: 'cat' },
      ] as MobileChatMessage['uiBlocks'],
      createdAt: 1_000,
    },
  ];
  const nextBot: MobileChatMessage[] = [
    {
      ...prevBot[0]!,
      uiBlocks: [
        { kind: 'image_generation', id: 'img-1', status: 'completed', prompt: 'cat' },
      ] as MobileChatMessage['uiBlocks'],
    },
  ];
  const projectedBot = projectStreamMessages(prevBot, nextBot);
  assert.notEqual(projectedBot[0], prevBot[0], 'same-length uiBlocks status change must not be dropped');
  assert.equal((projectedBot[0]!.uiBlocks?.[0] as { status?: string })?.status, 'completed');

  const prevGroup: MobileGroupMessage[] = [
    {
      id: 'run:grun-a2ui',
      seq: 3,
      sender: { kind: 'bot', botId: 'b1', displayName: 'Alpha' },
      text: 'Pick one',
      runId: 'grun-a2ui',
      uiBlocks: [{ kind: 'a2ui', id: 'card-1', surface: {} }] as MobileGroupMessage['uiBlocks'],
      createdAt: 2_000,
    },
  ];
  const nextGroup: MobileGroupMessage[] = [
    {
      ...prevGroup[0]!,
      uiBlocks: [
        { kind: 'a2ui', id: 'card-1', surface: {}, recordedAction: { actionId: 'confirm', summary: 'Confirmed' } },
      ] as MobileGroupMessage['uiBlocks'],
    },
  ];
  const projectedGroup = projectGroupMessages(prevGroup, nextGroup);
  assert.notEqual(
    projectedGroup[0],
    prevGroup[0],
    'same-length group uiBlocks recordedAction update must not be dropped',
  );
});

test('orderMobileBotMessagesByTurnAnchor keeps no-seq pending and settled messages at tail on paged high-seq sessions', () => {
  const pagedBase: MobileChatMessage[] = [
    { id: 'u51', seq: 51, role: 'user', runId: 'r51', text: 'Turn 51', createdAt: 51_000 },
    {
      id: 'run:r51',
      seq: 52,
      role: 'assistant',
      runId: 'r51',
      userMessageId: 'u51',
      text: 'Reply 51',
      createdAt: 52_000,
    },
    { id: 'u52', seq: 53, role: 'user', runId: 'r52', text: 'Turn 52', createdAt: 53_000 },
  ];

  // 1) Pending user bubble (seq === undefined) on a paged session (seq 51..53) must stay at tail, never jump to index 0.
  const withPendingUser: MobileChatMessage[] = [
    ...pagedBase,
    { id: 'local-new', role: 'user', text: 'Brand new prompt', pending: true, createdAt: 54_000 },
  ];
  const orderedWithPending = orderMobileBotMessagesByTurnAnchor(withPendingUser);
  assert.equal(orderedWithPending, withPendingUser, 'ordered paged session with pending user preserves identity');
  assert.deepEqual(
    orderedWithPending.map((m) => m.id),
    ['u51', 'run:r51', 'u52', 'local-new'],
  );

  // 2) Optimistically settled assistant reply (seq === undefined) on a paged session must anchor after u52 at tail.
  const withSettledAssistant: MobileChatMessage[] = [
    ...pagedBase,
    { id: 'run:r52', role: 'assistant', runId: 'r52', text: 'Reply 52', createdAt: 54_000 },
  ];
  const orderedWithSettled = orderMobileBotMessagesByTurnAnchor(withSettledAssistant);
  assert.equal(orderedWithSettled, withSettledAssistant, 'ordered paged session with settled reply preserves identity');
  assert.deepEqual(
    orderedWithSettled.map((m) => m.id),
    ['u51', 'run:r51', 'u52', 'run:r52'],
  );

  // 3) Legacy interleaved high-seq history + trailing unpersisted pending message still reorders legacy turn cleanly.
  const legacyInterleavedWithPending: MobileChatMessage[] = [
    { id: 'u51', seq: 51, role: 'user', runId: 'r51', text: 'Turn 51', createdAt: 51_000 },
    { id: 'u52', seq: 52, role: 'user', runId: 'r52', text: 'Queued 52', createdAt: 52_000 },
    {
      id: 'run:r51',
      seq: 53,
      role: 'assistant',
      runId: 'r51',
      userMessageId: 'u51',
      text: 'Reply 51',
      createdAt: 53_000,
    },
    { id: 'local-u53', role: 'user', text: 'Turn 53', pending: true, createdAt: 54_000 },
  ];
  const reordered = orderMobileBotMessagesByTurnAnchor(legacyInterleavedWithPending);
  assert.deepEqual(
    reordered.map((m) => m.id),
    ['u51', 'run:r51', 'u52', 'local-u53'],
  );
});

test('P1-2: handleSettledRunTargetRefresh and handleGroupSessionsChangedTopicEvent subscribe to sequential Hop 2 streams', async () => {
  resetAllRemoteStores();
  try {
    const registeredCalls: Array<{
      groupChatId: string;
      groupSessionId: string;
      runIds: string[];
      roundId?: string;
      runBotIds?: Record<string, string>;
    }> = [];
    const roundHop2 = {
      id: 'round-seq-1',
      groupChatId: 'gc-1',
      groupSessionId: 'gs-1',
      status: 'running',
      dispatchMode: 'sequential' as const,
      targetBotIds: ['bot-a', 'bot-b'],
      activeRunIds: ['run-hop-2'],
      completedRunIds: ['run-hop-1'],
      runBotIds: { 'run-hop-1': 'bot-a', 'run-hop-2': 'bot-b' },
      visitedBotIds: ['bot-a', 'bot-b'],
      pendingBotIds: [],
      hopCount: 2,
      maxHops: 4,
    };
    const ctx = {
      hostId: 'host-1',
      activeHostRef: { current: { hostId: 'host-1' } },
      activeGroupSessionRef: { current: new Map([['gc-1', 'gs-1']]) },
      pageEtagBySessionRef: { current: new Map() },
      nextBeforeSeqRef: { current: {} },
      setHasMoreBySession: () => {},
      setGroupChats: () => {},
      setProjectedGroupSessions: () => {},
      setProjectedSessionMessages: () => {},
      setProjectedGroupMessages: () => {},
      runPageCacheWrite: () => {},
      workspaceCache: { saveSessionSnapshot: async () => {}, saveGroupSessionSnapshot: async () => {} },
      rpc: {
        invoke: async (action: string) => {
          if (action === 'groupChats.rounds.get') return roundHop2;
          if (action === 'groupChats.messages.page') {
            return {
              items: [
                {
                  id: 'run:run-hop-1',
                  seq: 2,
                  roundId: 'round-seq-1',
                  sender: { kind: 'bot', botId: 'bot-a', displayName: 'Bot A' },
                  text: 'Hop 1 done',
                  createdAt: 1000,
                },
              ],
            };
          }
          if (action === 'groupChats.list') return [];
          if (action === 'groupChats.sessions.list') {
            return [
              {
                id: 'gs-1',
                groupChatId: 'gc-1',
                title: 'Seq Session',
                runtimeSummary: { state: 'running' },
              },
            ];
          }
          return null;
        },
      },
      registerGroupRunStreams: async (
        _rpc: unknown,
        groupChatId: string,
        groupSessionId: string,
        runIds: string[],
        roundId?: string,
        preloadedRound?: { runBotIds?: Record<string, string> } | null,
      ) => {
        registeredCalls.push({
          groupChatId,
          groupSessionId,
          runIds,
          roundId,
          runBotIds: preloadedRound?.runBotIds,
        });
      },
    } as unknown as HostTopicEventContext;

    // 1. Hop 1 settles -> discovers Hop 2 via groupChats.rounds.get and registers its stream.
    handleSettledRunTargetRefresh({
      ctx,
      runId: 'run-hop-1',
      target: {
        kind: 'group',
        groupChatId: 'gc-1',
        groupSessionId: 'gs-1',
        roundId: 'round-seq-1',
        botId: 'bot-a',
      },
      payload: { status: 'succeeded' },
      snap: makeStream({ runId: 'run-hop-1', status: 'succeeded', text: 'Hop 1 done' }),
      clearRunTarget: () => {},
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(registeredCalls.length, 1);
    assert.deepEqual(registeredCalls[0], {
      groupChatId: 'gc-1',
      groupSessionId: 'gs-1',
      runIds: ['run-hop-2'],
      roundId: 'round-seq-1',
      runBotIds: { 'run-hop-1': 'bot-a', 'run-hop-2': 'bot-b' },
    });

    // 2. group.sessions.changed with running session also catches up untracked Hop 2.
    handleGroupSessionsChangedTopicEvent(ctx, {
      topic: 'group:gc-1:sessions',
      type: 'group.sessions.changed',
      payload: { groupChatId: 'gc-1', sessionIds: ['gs-1'] },
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(registeredCalls.length, 2);
    assert.deepEqual(registeredCalls[1]?.runIds, ['run-hop-2']);
  } finally {
    resetAllRemoteStores();
  }
});

test('buildDisplayGroupMessages anchors failed member runs beneath trigger message and handleSettledRunTargetRefresh preserves live steps on failure', async () => {
  resetAllRemoteStores();
  try {
    useRosterStore.getState().patch({
      bots: [{ id: 'bot-a', name: 'Alpha', role: 'Analyst', version: 1, archived: false } as never],
    });
    const baseMsgs: MobileGroupMessage[] = [
      {
        id: 'gm-u1',
        seq: 1,
        sender: { kind: 'user', displayName: 'You' },
        text: 'Check holdings',
        createdAt: 1000,
      },
      {
        id: 'gm-u2',
        seq: 2,
        sender: { kind: 'user', displayName: 'You' },
        text: 'Follow-up question',
        createdAt: 3000,
      },
    ];
    const display = buildDisplayGroupMessages(
      baseMsgs,
      [],
      [
        {
          runId: 'grun-fail-1',
          status: 'failed',
          error: 'MODEL_TOOL_DENIED',
          botId: 'bot-a',
          botName: 'Alpha',
          triggerMessageId: 'gm-u1',
          groupRoundId: 'rd-1',
          retryable: true,
          endedAt: 1500,
        },
      ],
    );
    assert.deepEqual(
      display.map((m) => m.id),
      ['gm-u1', 'failed-run:grun-fail-1', 'gm-u2'],
    );
    assert.equal(display[1]?.failedRun?.botName, 'Alpha');

    // Settling a live streaming group run as failed atomically populates failedRunsByGroupSession with steps before clearRunTarget.
    const ctx = {
      hostId: 'host-1',
      activeHostRef: { current: { hostId: 'host-1' } },
      pageEtagBySessionRef: { current: new Map() },
      nextBeforeSeqRef: { current: {} },
      setHasMoreBySession: () => {},
      setProjectedSessionMessages: () => {},
      setProjectedGroupMessages: () => {},
      runPageCacheWrite: () => {},
      workspaceCache: { saveSessionSnapshot: async () => {}, saveGroupSessionSnapshot: async () => {} },
      rpc: {
        invoke: async () => ({ items: baseMsgs, failedRuns: [] }),
      },
    } as unknown as HostTopicEventContext;

    handleSettledRunTargetRefresh({
      ctx,
      runId: 'grun-live-fail',
      target: {
        kind: 'group',
        groupChatId: 'gc-1',
        groupSessionId: 'gs-live-fail',
        roundId: 'rd-live',
        botId: 'bot-a',
      },
      payload: { status: 'failed', error: 'MODEL_TOOL_DENIED' },
      snap: makeStream({
        runId: 'grun-live-fail',
        status: 'failed',
        error: 'MODEL_TOOL_DENIED',
        reasoningText: 'Checked 10 API pages.',
        steps: [
          {
            id: 'st-1',
            kind: 'tool',
            name: 'http_request',
            label: 'GET invest.example.com',
            status: 'confirmed',
          } as never,
        ],
      }),
      clearRunTarget: () => {},
    });

    const recorded = useRunStreamStore.getState().failedRunsByGroupSession['gs-live-fail'];
    assert.equal(recorded?.length, 1);
    assert.equal(recorded?.[0]?.runId, 'grun-live-fail');
    assert.equal(recorded?.[0]?.steps?.length, 1);
    assert.equal(recorded?.[0]?.reasoningText, 'Checked 10 API pages.');
  } finally {
    resetAllRemoteStores();
  }
});
