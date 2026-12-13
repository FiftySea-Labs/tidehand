import assert from 'node:assert/strict';
import test from 'node:test';
import type { MobileAttentionItem } from '../attention/attentionStore';
import { resolveMobileAttentionActorSubtitle, resolveMobileBotActiveStreamState } from '../attention/lineageHelpers';
import { createBotChatController } from './botChatStore';
import {
  createDurableOutboxStore,
  DURABLE_OUTBOX_KEY_PREFIX,
  isTransientOutboxError,
  mergeOutboxWithProjectedMessages,
  reconcileMessagesBySessionWithOutbox,
} from './durableOutbox';

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    async getItem(key: string) {
      return map.get(key) ?? null;
    },
    async setItem(key: string, value: string) {
      map.set(key, value);
    },
    async removeItem(key: string) {
      map.delete(key);
    },
    async listKeys() {
      return [...map.keys()];
    },
  };
}

test('R5-17②③: durableOutbox.retainHosts prunes orphan hosts and supports streaming offline enqueue/retry/cancel', async () => {
  const storage = makeMemoryStorage();
  const outbox = createDurableOutboxStore({ storage });

  await outbox.enqueue({ hostId: 'host-active', botId: 'bot-1', sessionId: 'sess-1', text: 'Keep me' });
  await outbox.enqueue({ hostId: 'host-orphan', botId: 'bot-2', sessionId: 'sess-2', text: 'Prune me' });
  assert.equal(storage.map.has(`${DURABLE_OUTBOX_KEY_PREFIX}host-active`), true);
  assert.equal(storage.map.has(`${DURABLE_OUTBOX_KEY_PREFIX}host-orphan`), true);

  await outbox.retainHosts(['host-active']);
  assert.equal(storage.map.has(`${DURABLE_OUTBOX_KEY_PREFIX}host-active`), true);
  assert.equal(storage.map.has(`${DURABLE_OUTBOX_KEY_PREFIX}host-orphan`), false);
  assert.equal(outbox.listHost('host-orphan').length, 0);
  assert.equal(outbox.listHost('host-active').length, 1);

  // Simulate offline streaming send -> deterministic failure -> retry -> cancel lifecycle.
  assert.equal(isTransientOutboxError(Object.assign(new Error('Host offline'), { code: 'NOT_CONNECTED' })), true);

  const entry = await outbox.enqueue({
    hostId: 'host-active',
    botId: 'bot-1',
    sessionId: 'sess-1',
    text: 'Follow-up sent while streaming offline',
  });
  const projectedOffline = mergeOutboxWithProjectedMessages([], outbox.listSession('host-active', 'bot-1', 'sess-1'));
  const offlineMsg = projectedOffline.find((m) => m.outboxEntryId === entry.id);
  assert.equal(offlineMsg?.outboxStatus, 'queued_offline');

  await outbox.markFailed(entry.id, 'Permission denied', 'ACL_FORBIDDEN');
  const projectedFailed = mergeOutboxWithProjectedMessages([], outbox.listSession('host-active', 'bot-1', 'sess-1'));
  const failedMsg = projectedFailed.find((m) => m.outboxEntryId === entry.id);
  assert.equal(failedMsg?.outboxStatus, 'failed');
  assert.equal(failedMsg?.outboxError, 'Permission denied');

  await outbox.retryEntry(entry.id);
  assert.equal(outbox.getEntry(entry.id)?.status, 'queued_offline');
  assert.equal(outbox.getEntry(entry.id)?.lastError, undefined);

  await outbox.cancelEntry(entry.id);
  assert.equal(outbox.getEntry(entry.id), undefined);

  // P1-4a: retryEntry strictly requires status === 'failed' && deliveryAcceptedAt === undefined.
  const queued = await outbox.enqueue({ hostId: 'host-active', botId: 'bot-1', sessionId: 'sess-1', text: 'Queued' });
  assert.equal(await outbox.retryEntry(queued.id), undefined);
  await outbox.markSending(queued.id);
  assert.equal(await outbox.retryEntry(queued.id), undefined);
  await outbox.markAccepted(queued.id, { messageId: 'msg-acc-1', runId: 'run-acc-1' });
  assert.equal(await outbox.retryEntry(queued.id), undefined);
  assert.equal(outbox.getEntry(queued.id)?.status, 'sending');
  assert.notEqual(outbox.getEntry(queued.id)?.deliveryAcceptedAt, undefined);

  // P1-4b: reconcileMessagesBySessionWithOutbox strips stale outbox bubbles when the last entry clears.
  const staleBubble = mergeOutboxWithProjectedMessages(
    [{ id: 'hist-1', role: 'user', text: 'Earlier', createdAt: 1 }],
    [queued],
  );
  assert.equal(
    staleBubble.some((m) => m.outboxEntryId === queued.id),
    true,
  );
  const reconciledEmpty = reconcileMessagesBySessionWithOutbox({ 'sess-1': staleBubble }, []);
  assert.equal(
    reconciledEmpty['sess-1']?.some((m) => Boolean(m.outboxEntryId)),
    false,
  );
  assert.equal(reconciledEmpty['sess-1']?.length, 1);
  assert.equal(reconciledEmpty['sess-1']?.[0]?.id, 'hist-1');

  // Also works when another session still has entries while sess-1 cleared.
  const otherEntry = await outbox.enqueue({
    hostId: 'host-active',
    botId: 'bot-1',
    sessionId: 'sess-2',
    text: 'Other',
  });
  const reconciledPartial = reconcileMessagesBySessionWithOutbox({ 'sess-1': staleBubble, 'sess-2': [] }, [otherEntry]);
  assert.equal(
    reconciledPartial['sess-1']?.some((m) => Boolean(m.outboxEntryId)),
    false,
  );
  assert.equal(
    reconciledPartial['sess-2']?.some((m) => m.outboxEntryId === otherEntry.id),
    true,
  );

  // P1-4c: retainHosts([]) cleans up all remaining persisted outbox storage when the final host is unpaired.
  await outbox.retainHosts([]);
  assert.equal(storage.map.has(`${DURABLE_OUTBOX_KEY_PREFIX}host-active`), false);
  assert.equal(outbox.listHost('host-active').length, 0);
});

test('R5-18: Mobile botChatController propagates resolvedAttentionId for queue-only and native-steer models', async () => {
  const makeFakeClient = (handlers: Record<string, (params: Record<string, unknown>) => unknown>) => ({
    async invoke<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      const fn = handlers[method];
      if (!fn) throw new Error(`Unexpected RPC ${method}`);
      return fn(params) as T;
    },
    onEvent() {
      return () => {};
    },
    onTopicEvent() {
      return () => {};
    },
    hasNegotiatedCapability() {
      return true;
    },
    async subscribe() {},
  });

  // 1. Queue-only model: steerOrQueue falls back to conversations.send and returns answered_input when resolvedAttentionId is returned.
  const queueOnlyCtrl = createBotChatController(
    makeFakeClient({
      'runs.steerCapability': () => ({ mode: 'queue-only', supported: false }),
      'conversations.send': () => ({
        sessionId: 'sess-1',
        messageId: 'msg-1',
        runId: 'run-parent-1',
        resolvedAttentionId: 'att-ask-1',
      }),
    }) as never,
  );
  const directSend = await queueOnlyCtrl.sendMessage({
    botId: 'bot-1',
    sessionId: 'sess-1',
    text: 'Option A',
  });
  assert.equal(directSend.resolvedAttentionId, 'att-ask-1');
  assert.equal(directSend.runId, 'run-parent-1');

  const queueOnlyRes = await queueOnlyCtrl.steerOrQueue({
    botId: 'bot-1',
    sessionId: 'sess-1',
    runId: 'run-parent-1',
    text: 'Option A',
  });
  assert.equal(queueOnlyRes.delivery, 'answered_input');
  assert.equal(queueOnlyRes.resolvedAttentionId, 'att-ask-1');
  assert.equal(queueOnlyRes.runId, 'run-parent-1');

  // 2. Queue-only model without pending ask_user returns queued normally.
  const normalQueueCtrl = createBotChatController(
    makeFakeClient({
      'runs.steerCapability': () => ({ mode: 'queue-only', supported: false }),
      'conversations.send': () => ({
        sessionId: 'sess-1',
        messageId: 'msg-2',
        runId: 'run-queued-2',
      }),
    }) as never,
  );
  const normalQueueRes = await normalQueueCtrl.steerOrQueue({
    botId: 'bot-1',
    sessionId: 'sess-1',
    runId: 'run-parent-1',
    text: 'Next task',
  });
  assert.equal(normalQueueRes.delivery, 'queued');
  assert.equal(normalQueueRes.resolvedAttentionId, undefined);
  assert.equal(normalQueueRes.runId, 'run-queued-2');

  // 3. Native-steer model answering ask_user returns answered_input with resolvedAttentionId.
  const nativeSteerCtrl = createBotChatController(
    makeFakeClient({
      'runs.steerCapability': () => ({ mode: 'native', supported: true }),
      'runs.steerActive': () => ({
        delivery: 'answered_input',
        runId: 'run-parent-1',
        resolvedAttentionId: 'att-ask-2',
      }),
    }) as never,
  );
  const nativeRes = await nativeSteerCtrl.steerOrQueue({
    botId: 'bot-1',
    sessionId: 'sess-1',
    runId: 'run-parent-1',
    text: 'Confirm',
  });
  assert.equal(nativeRes.delivery, 'answered_input');
  assert.equal(nativeRes.resolvedAttentionId, 'att-ask-2');

  // 4. P1-3: steerOrQueue preserves steerOutbox requestId across transient error retries and clears it only on success.
  const seenSteerReqIds: string[] = [];
  let failNextSteer = true;
  let seq = 0;
  const idempotentSteerCtrl = createBotChatController(
    makeFakeClient({
      'runs.steerCapability': () => ({ mode: 'native', supported: true }),
      'runs.steerActive': (params) => {
        seenSteerReqIds.push(String(params.requestId));
        if (failNextSteer) {
          failNextSteer = false;
          throw Object.assign(new Error('socket closed'), { code: 'TRANSPORT_CLOSED' });
        }
        return { delivery: 'steered', runId: 'run-parent-1' };
      },
    }) as never,
    () => `gen-id-${++seq}`,
  );
  // Without explicit requestId, retry after transient error reuses the same steerOutbox requestId;
  // only after success is steerOutbox cleared so a subsequent distinct steer gets a fresh id.
  await assert.rejects(() =>
    idempotentSteerCtrl.steerOrQueue({ botId: 'bot-1', sessionId: 'sess-1', text: 'Retry fresh' }),
  );
  await idempotentSteerCtrl.steerOrQueue({ botId: 'bot-1', sessionId: 'sess-1', text: 'Retry fresh' });
  await idempotentSteerCtrl.steerOrQueue({ botId: 'bot-1', sessionId: 'sess-1', text: 'Retry fresh' });
  assert.equal(seenSteerReqIds.length, 3);
  assert.equal(seenSteerReqIds[0], seenSteerReqIds[1]);
  assert.notEqual(seenSteerReqIds[1], seenSteerReqIds[2]);

  // With explicit clientRequestId, failed live steer + outbox flush reuse the exact same requestId.
  const explicitClientReqId = 'req-fixed-steer-1';
  const storage = makeMemoryStorage();
  const outbox = createDurableOutboxStore({ storage });
  const flushedReqIds: string[] = [];
  failNextSteer = true;
  await assert.rejects(() =>
    idempotentSteerCtrl.steerOrQueue({
      botId: 'bot-1',
      sessionId: 'sess-1',
      text: 'Idempotent follow-up',
      requestId: explicitClientReqId,
    }),
  );
  assert.equal(seenSteerReqIds.at(-1), explicitClientReqId);
  await outbox.enqueue({
    hostId: 'host-1',
    botId: 'bot-1',
    sessionId: 'sess-1',
    text: 'Idempotent follow-up',
    clientRequestId: explicitClientReqId,
  });
  await outbox.flushHost('host-1', async (entry) => {
    flushedReqIds.push(entry.clientRequestId);
    return { runId: 'run-dedup-1' };
  });
  assert.deepEqual(flushedReqIds, [explicitClientReqId]);

  // Queue-only fallback also forwards caller-provided requestId to conversations.send.
  const sentFallbackReqIds: string[] = [];
  const queueOnlyIdempotentCtrl = createBotChatController(
    makeFakeClient({
      'runs.steerCapability': () => ({ mode: 'queue-only', supported: false }),
      'conversations.send': (params) => {
        sentFallbackReqIds.push(String(params.requestId));
        return { sessionId: 'sess-1', messageId: 'msg-q1', runId: 'run-q1' };
      },
    }) as never,
  );
  await queueOnlyIdempotentCtrl.steerOrQueue({
    botId: 'bot-1',
    sessionId: 'sess-1',
    text: 'Queue-only idempotent',
    requestId: 'req-queue-only-1',
  });
  assert.deepEqual(sentFallbackReqIds, ['req-queue-only-1']);
});

test('R5-31②: Mobile 3-level delegation subtitles omitThroughRunIds and child waiting projection keeps Stop visible', () => {
  const grandchildAttention: MobileAttentionItem = {
    id: 'att-gc-1',
    version: 1,
    runId: 'run-gc-1',
    kind: 'approval',
    status: 'pending',
    createdAt: 1_700_000_000_000,
    details: {
      rootRunId: 'run-root-1',
      parentRunId: 'run-flow-1',
      ancestorRunIds: ['run-root-1', 'run-flow-1'],
      delegationChain: [
        { kind: 'bot', id: 'bot-root', name: 'Coordinator', runId: 'run-root-1' },
        { kind: 'flow', id: 'flow-mid', name: 'Deploy Flow', runId: 'run-flow-1' },
        { kind: 'bot', id: 'bot-leaf', name: 'Verifier BOT', runId: 'run-gc-1' },
      ],
    },
  };

  const tr = (key: string, params?: Record<string, string | number>) =>
    key === 'attention.ui.delegatedFrom' ? `From ${params?.chain}` : key;

  // Root BOT view omits Coordinator and shows Deploy Flow → Verifier BOT.
  assert.equal(
    resolveMobileAttentionActorSubtitle(grandchildAttention, 'Fallback', tr, {
      omitThroughRunIds: new Set(['run-root-1']),
    }),
    'From Deploy Flow → Verifier BOT',
  );
  // Child Flow view omits Coordinator & Deploy Flow and shows Verifier BOT.
  assert.equal(
    resolveMobileAttentionActorSubtitle(grandchildAttention, 'Fallback', tr, {
      omitThroughRunIds: ['run-flow-1'],
    }),
    'From Verifier BOT',
  );

  // Parent BOT running while delegated child awaits approval projects waiting_approval & keeps Stop visible.
  const projectedChildWait = resolveMobileBotActiveStreamState({
    streamStatus: 'running',
    inlineAttentions: [grandchildAttention],
  });
  assert.equal(projectedChildWait.isStreaming, true);
  assert.equal(projectedChildWait.isWaiting, true);
  assert.equal(projectedChildWait.effectiveStatus, 'waiting_approval');

  // Direct waiting_input keeps isStreaming: true so composer Stop button stays visible.
  const directInputWait = resolveMobileBotActiveStreamState({
    streamStatus: 'waiting_input',
    inlineAttentions: [],
  });
  assert.equal(directInputWait.isStreaming, true);
  assert.equal(directInputWait.isWaiting, true);
  assert.equal(directInputWait.effectiveStatus, 'waiting_input');

  // Idle without attentions is neither streaming nor waiting.
  const idleState = resolveMobileBotActiveStreamState({
    streamStatus: undefined,
    inlineAttentions: [],
  });
  assert.equal(idleState.isStreaming, false);
  assert.equal(idleState.isWaiting, false);
});
