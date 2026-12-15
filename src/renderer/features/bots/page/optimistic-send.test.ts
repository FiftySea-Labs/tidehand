import assert from 'node:assert/strict';
import test from 'node:test';
import type { GroupMessage } from '../../groups/live-types';
import type { ConversationMessage } from '../live-types';
import {
  buildOptimisticBotRunStub,
  createOptimisticBotMessageEntry,
  createOptimisticGroupMessageEntry,
  createReconciledOptimisticIdTracker,
  isOptimisticMessageId,
  mergeOptimisticBotMessages,
  mergeOptimisticGroupMessages,
  mergeOptimisticRunStubs,
  OPTIMISTIC_ACK_TTL_MS,
  OPTIMISTIC_RUN_TTL_MS,
  shouldRollbackComposerDraft,
} from './optimistic-send';

test('mergeOptimisticBotMessages appends pending messages, deduplicates by serverMessageId/runId, and expires stale acks', () => {
  const persisted: ConversationMessage[] = [
    { id: 'msg-1', seq: 1, role: 'user', text: 'Earlier', createdAt: 1_000 },
    { id: 'msg-2', seq: 2, role: 'assistant', text: 'Reply', createdAt: 1_500 },
  ];

  const entry = createOptimisticBotMessageEntry({
    botId: 'bot-1',
    sessionId: 'sess-1',
    requestId: 'req-1',
    text: 'Hello over relay',
    nowMs: 2_000,
  });
  assert.equal(isOptimisticMessageId(entry.localId), true);

  // Before RPC ack: optimistic bubble renders at tail seq = 3.
  const mergedPending = mergeOptimisticBotMessages({
    persisted,
    optimistic: [entry],
    botId: 'bot-1',
    sessionId: 'sess-1',
    nowMs: 2_100,
  });
  assert.equal(mergedPending.length, 3);
  assert.equal(mergedPending[2]?.id, entry.localId);
  assert.equal(mergedPending[2]?.seq, 3);
  assert.equal(mergedPending[2]?.text, 'Hello over relay');

  // After RPC ack with serverMessageId & serverRunId, before page arrives: still rendered once.
  const acked = {
    ...entry,
    status: 'accepted' as const,
    serverMessageId: 'msg-3',
    serverRunId: 'run-3',
    acceptedAt: 2_200,
  };
  const mergedAcked = mergeOptimisticBotMessages({
    persisted,
    optimistic: [acked],
    botId: 'bot-1',
    sessionId: 'sess-1',
    nowMs: 2_300,
  });
  assert.equal(mergedAcked.length, 3);
  assert.equal(mergedAcked[2]?.runId, 'run-3');

  // Once authoritative page contains msg-3: optimistic copy is deduplicated cleanly.
  const withServerMsg: ConversationMessage[] = [
    ...persisted,
    { id: 'msg-3', seq: 3, role: 'user', text: 'Hello over relay', runId: 'run-3', createdAt: 2_150 },
  ];
  const mergedReconciled = mergeOptimisticBotMessages({
    persisted: withServerMsg,
    optimistic: [acked],
    botId: 'bot-1',
    sessionId: 'sess-1',
    nowMs: 2_400,
  });
  assert.equal(mergedReconciled.length, 3);
  assert.equal(mergedReconciled[2]?.id, 'msg-3');

  // Legacy host fallback (no serverMessageId, only serverRunId): deduplicates by user runId too.
  const legacyAcked = { ...acked, serverMessageId: undefined };
  const mergedLegacy = mergeOptimisticBotMessages({
    persisted: withServerMsg,
    optimistic: [legacyAcked],
    botId: 'bot-1',
    sessionId: 'sess-1',
    nowMs: 2_400,
  });
  assert.equal(mergedLegacy.length, 3);

  // Stale accepted entry beyond OPTIMISTIC_ACK_TTL_MS expires without leaking ghost rows.
  const mergedExpired = mergeOptimisticBotMessages({
    persisted,
    optimistic: [acked],
    botId: 'bot-1',
    sessionId: 'sess-1',
    nowMs: 2_200 + OPTIMISTIC_ACK_TTL_MS + 1,
  });
  assert.equal(mergedExpired.length, 2);
});

test('mergeOptimisticBotMessages handles brand-new session sends before and after sessionId binding', () => {
  const newEntry = createOptimisticBotMessageEntry({
    botId: 'bot-1',
    sessionId: undefined,
    requestId: 'req-new',
    text: 'Start a fresh chat',
    nowMs: 5_000,
  });

  // Visible when viewing empty new session (`sessionId === undefined`)
  const onNew = mergeOptimisticBotMessages({
    persisted: [],
    optimistic: [newEntry],
    botId: 'bot-1',
    sessionId: undefined,
    nowMs: 5_010,
  });
  assert.equal(onNew.length, 1);
  assert.equal(onNew[0]?.text, 'Start a fresh chat');

  // Does not leak into another existing session
  const onOther = mergeOptimisticBotMessages({
    persisted: [],
    optimistic: [newEntry],
    botId: 'bot-1',
    sessionId: 'sess-existing',
    nowMs: 5_010,
  });
  assert.equal(onOther.length, 0);

  // Once bound to the newly created sessionId, appears in that session until persisted
  const bound = { ...newEntry, sessionId: 'sess-created', status: 'accepted' as const, acceptedAt: 5_100 };
  const onCreated = mergeOptimisticBotMessages({
    persisted: [],
    optimistic: [bound],
    botId: 'bot-1',
    sessionId: 'sess-created',
    nowMs: 5_150,
  });
  assert.equal(onCreated.length, 1);
});

test('mergeOptimisticGroupMessages renders and deduplicates group user messages', () => {
  const persisted: GroupMessage[] = [
    {
      id: 'gmsg-1',
      groupChatId: 'gc-1',
      groupSessionId: 'gs-1',
      seq: 1,
      sender: { kind: 'user', displayName: 'You' },
      text: 'First',
      createdAt: 1_000,
    },
  ];
  const optimistic = createOptimisticGroupMessageEntry({
    groupChatId: 'gc-1',
    groupSessionId: 'gs-1',
    requestId: 'greq-1',
    text: 'Second message',
    displayName: 'You',
    nowMs: 2_000,
  });

  const beforeAck = mergeOptimisticGroupMessages({
    persisted,
    optimistic: [optimistic],
    groupChatId: 'gc-1',
    groupSessionId: 'gs-1',
    nowMs: 2_050,
  });
  assert.equal(beforeAck.length, 2);
  assert.equal(beforeAck[1]?.seq, 2);
  assert.equal(beforeAck[1]?.text, 'Second message');

  const acked = { ...optimistic, status: 'accepted' as const, serverMessageId: 'gmsg-2', acceptedAt: 2_100 };
  const afterPersist = mergeOptimisticGroupMessages({
    persisted: [
      ...persisted,
      {
        id: 'gmsg-2',
        groupChatId: 'gc-1',
        groupSessionId: 'gs-1',
        seq: 2,
        sender: { kind: 'user', displayName: 'You' },
        text: 'Second message',
        createdAt: 2_080,
      },
    ],
    optimistic: [acked],
    groupChatId: 'gc-1',
    groupSessionId: 'gs-1',
    nowMs: 2_200,
  });
  assert.equal(afterPersist.length, 2);
  assert.equal(afterPersist[1]?.id, 'gmsg-2');
});

test('reconciled optimistic tracker, run stub merger, and guarded composer rollback enforce safety boundaries', () => {
  let clock = 1_000;
  const tracker = createReconciledOptimisticIdTracker(() => clock);
  tracker.mark('msg-reconciled');
  assert.equal(tracker.has('msg-reconciled'), true);
  clock += 9_000;
  assert.equal(tracker.has('msg-reconciled'), false);

  const stub = buildOptimisticBotRunStub({
    botId: 'bot-1',
    sessionId: 'sess-1',
    runId: 'run-opt-1',
    requestId: 'req-1',
    text: 'Ping',
    queued: false,
    nowMs: 10_000,
  });
  const withStub = mergeOptimisticRunStubs([], [stub], 10_100);
  assert.equal(withStub.length, 1);
  assert.equal(withStub[0]?.status, 'preparing');
  // Deduplicates when authoritative runs.list arrives
  assert.equal(mergeOptimisticRunStubs([stub.run], [stub], 10_200).length, 1);
  // Expires cleanly past OPTIMISTIC_RUN_TTL_MS
  assert.equal(mergeOptimisticRunStubs([], [stub], 10_000 + OPTIMISTIC_RUN_TTL_MS + 1).length, 0);

  // Guarded composer rollback
  assert.equal(
    shouldRollbackComposerDraft({
      sessionKeyAtSend: 'bot-1:sess-1',
      currentSessionKey: 'bot-1:sess-1',
      currentDraft: '',
    }),
    true,
  );
  assert.equal(
    shouldRollbackComposerDraft({
      sessionKeyAtSend: 'bot-1:sess-1',
      currentSessionKey: 'bot-1:sess-2',
      currentDraft: '',
    }),
    false,
  );
  assert.equal(
    shouldRollbackComposerDraft({
      sessionKeyAtSend: 'bot-1:sess-1',
      currentSessionKey: 'bot-1:sess-1',
      currentDraft: 'User already typed something new',
    }),
    false,
  );
});
