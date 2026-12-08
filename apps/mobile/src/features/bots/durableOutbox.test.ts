import assert from 'node:assert/strict';
import test from 'node:test';
import type { KeyValueStorage } from '@tidehand/remote-protocol';
import { createHostAccessRevisionTracker } from '../../context/remote-app/helpers';
import type { MobileChatMessage, MobileModelCatalog } from './botChatStore';
import {
  createDurableOutboxStore,
  formatOutboxFailureText,
  isTransientOutboxError,
  mergeOutboxWithProjectedMessages,
  projectSessionMessagesWithOutbox,
  type DurableOutboxEntry,
} from './durableOutbox';

function createMemoryStorage(): KeyValueStorage & { dump: () => Map<string, string> } {
  const backing = new Map<string, string>();
  return {
    async getItem(key: string) {
      return backing.get(key) ?? null;
    },
    async setItem(key: string, value: string) {
      backing.set(key, value);
    },
    async removeItem(key: string) {
      backing.delete(key);
    },
    dump: () => backing,
  };
}

test('offline enqueue persists across reload with monotonic seq and recovers interrupted sending state', async () => {
  const storage = createMemoryStorage();
  let clock = 1_000;
  const storeA = createDurableOutboxStore({
    storage,
    now: () => {
      clock += 100;
      return clock;
    },
  });

  const first = await storeA.enqueue({
    hostId: 'host-1',
    botId: 'bot-a',
    sessionId: 'sess-1',
    text: 'First offline message',
  });
  const second = await storeA.enqueue({
    hostId: 'host-1',
    botId: 'bot-a',
    sessionId: 'sess-1',
    text: 'Second offline message',
    replyToMessageId: 'msg-prev',
  });
  // Simulate an app kill right after transitioning entry #1 to `'sending'` before ACK.
  await storeA.markSending(first.id);

  assert.equal(first.seq, 1);
  assert.equal(second.seq, 2);
  assert.equal(second.replyToMessageId, 'msg-prev');

  // Reload from persistent storage in a brand-new store instance.
  const storeB = createDurableOutboxStore({ storage, now: () => 5_000 });
  const reloaded = await storeB.loadHost('host-1');
  assert.equal(reloaded.length, 2);
  assert.equal(reloaded[0]!.id, first.id);
  assert.equal(reloaded[0]!.clientRequestId, first.clientRequestId);
  assert.equal(reloaded[0]!.status, 'queued_offline');
  assert.equal(reloaded[1]!.id, second.id);
  assert.equal(reloaded[1]!.seq, 2);

  // Subsequent enqueue continues monotonic seq strictly above reloaded entries.
  const third = await storeB.enqueue({
    hostId: 'host-1',
    botId: 'bot-a',
    sessionId: 'sess-1',
    text: 'Third message after reload',
  });
  assert.equal(third.seq, 3);
});

test('reconnect flushes FIFO per (hostId, botId, sessionId) and reuses identical clientRequestId on retries', async () => {
  const storage = createMemoryStorage();
  const outbox = createDurableOutboxStore({ storage, now: () => 2_000 });

  const s1First = await outbox.enqueue({
    hostId: 'host-1',
    botId: 'bot-a',
    sessionId: 'sess-1',
    text: 'msg-1',
  });
  const s1Second = await outbox.enqueue({
    hostId: 'host-1',
    botId: 'bot-a',
    sessionId: 'sess-1',
    text: 'msg-2',
  });
  const s2First = await outbox.enqueue({
    hostId: 'host-1',
    botId: 'bot-b',
    sessionId: 'sess-2',
    text: 'other-session-msg',
  });

  // First flush: transient transport drop on sess-1 head halts sess-1 tail while sess-2 still succeeds.
  const attemptsByReqId = new Map<string, number>();
  const deliveredOrder: string[] = [];
  let failSess1HeadOnce = true;

  const firstPass = await outbox.flushHost('host-1', async (entry) => {
    attemptsByReqId.set(entry.clientRequestId, (attemptsByReqId.get(entry.clientRequestId) ?? 0) + 1);
    if (entry.id === s1First.id && failSess1HeadOnce) {
      failSess1HeadOnce = false;
      throw Object.assign(new Error('Socket disconnected'), { code: 'TRANSPORT_CLOSED' });
    }
    deliveredOrder.push(`${entry.sessionId}:${entry.text}:${entry.clientRequestId}`);
    return { messageId: `server-${entry.seq}`, runId: `run-${entry.seq}`, requestId: entry.clientRequestId };
  });

  assert.deepEqual(firstPass, { sent: 1, failed: 0, deferred: 1 });
  // sess-1's second message was NEVER attempted while head was deferred (strict FIFO!).
  assert.equal(attemptsByReqId.get(s1Second.clientRequestId) ?? 0, 0);
  assert.equal(outbox.getEntry(s1First.id)?.status, 'queued_offline');
  assert.equal(outbox.getEntry(s1First.id)?.attempts, 1);
  assert.ok(outbox.getEntry(s2First.id)?.deliveryAcceptedAt !== undefined);

  // Second flush on reconnect replays sess-1 FIFO with the EXACT same clientRequestId.
  const secondPass = await outbox.flushHost('host-1', async (entry) => {
    attemptsByReqId.set(entry.clientRequestId, (attemptsByReqId.get(entry.clientRequestId) ?? 0) + 1);
    deliveredOrder.push(`${entry.sessionId}:${entry.text}:${entry.clientRequestId}`);
    return { messageId: `server-${entry.seq}`, runId: `run-${entry.seq}`, requestId: entry.clientRequestId };
  });

  assert.deepEqual(secondPass, { sent: 2, failed: 0, deferred: 0 });
  assert.equal(attemptsByReqId.get(s1First.clientRequestId), 2);
  assert.equal(attemptsByReqId.get(s1Second.clientRequestId), 1);
  // Already accepted s2First was NOT re-sent!
  assert.equal(attemptsByReqId.get(s2First.clientRequestId), 1);
  assert.deepEqual(deliveredOrder, [
    `sess-2:other-session-msg:${s2First.clientRequestId}`,
    `sess-1:msg-1:${s1First.clientRequestId}`,
    `sess-1:msg-2:${s1Second.clientRequestId}`,
  ]);
});

test('transient vs deterministic classification prevents infinite retry loops and supports retry/cancel', async () => {
  assert.equal(isTransientOutboxError(Object.assign(new Error('timeout'), { code: 'RPC_TIMEOUT' })), true);
  assert.equal(isTransientOutboxError(Object.assign(new Error('host offline'), { code: 'HOST_OFFLINE' })), true);
  assert.equal(isTransientOutboxError(new Error('WebSocket disconnected while reconnecting')), true);
  assert.equal(isTransientOutboxError(Object.assign(new Error('forbidden'), { code: 'ACL_FORBIDDEN' })), false);
  assert.equal(isTransientOutboxError(Object.assign(new Error('invalid'), { code: 'INVALID_INPUT' })), false);
  assert.equal(isTransientOutboxError(Object.assign(new Error('bad request'), { status: 400 })), false);
  assert.match(formatOutboxFailureText({ code: 'ACL_FORBIDDEN' }, 'zh-CN'), /权限/);
  assert.match(formatOutboxFailureText({ code: 'PAYLOAD_TOO_LARGE' }, 'en'), /too large/i);

  const storage = createMemoryStorage();
  const outbox = createDurableOutboxStore({ storage, now: () => 3_000 });
  const entry = await outbox.enqueue({
    hostId: 'host-1',
    botId: 'bot-a',
    sessionId: 'sess-1',
    text: 'Blocked message',
  });

  let sendCalls = 0;
  const pass1 = await outbox.flushHost(
    'host-1',
    async () => {
      sendCalls += 1;
      throw Object.assign(new Error('ACL rejected'), { code: 'ACL_FORBIDDEN' });
    },
    { language: 'en' },
  );
  assert.deepEqual(pass1, { sent: 0, failed: 1, deferred: 0 });
  const failed = outbox.getEntry(entry.id);
  assert.equal(failed?.status, 'failed');
  assert.equal(failed?.lastErrorCode, 'ACL_FORBIDDEN');
  assert.match(failed?.lastError ?? '', /permission/i);

  // Subsequent automatic reconnect flush does NOT re-attempt failed deterministic entries.
  const pass2 = await outbox.flushHost('host-1', async () => {
    sendCalls += 1;
    return { messageId: 'm-never' };
  });
  assert.deepEqual(pass2, { sent: 0, failed: 0, deferred: 0 });
  assert.equal(sendCalls, 1);

  // Explicit user retry transitions back to queued_offline and delivers using same clientRequestId.
  await outbox.retryEntry(entry.id);
  assert.equal(outbox.getEntry(entry.id)?.status, 'queued_offline');
  let retriedRequestId: string | undefined;
  const pass3 = await outbox.flushHost('host-1', async (item) => {
    sendCalls += 1;
    retriedRequestId = item.clientRequestId;
    return { messageId: 'm-ok', runId: 'r-ok' };
  });
  assert.deepEqual(pass3, { sent: 1, failed: 0, deferred: 0 });
  assert.equal(retriedRequestId, entry.clientRequestId);

  // Cancel removes an entry from both memory and persistent storage.
  const toCancel = await outbox.enqueue({
    hostId: 'host-1',
    botId: 'bot-a',
    sessionId: 'sess-1',
    text: 'Cancel me',
  });
  const cancelled = await outbox.cancelEntry(toCancel.id);
  assert.equal(cancelled?.id, toCancel.id);
  assert.equal(outbox.getEntry(toCancel.id), undefined);
});

test('ordering guard preserves monotonic send order when earlier ACK arrives before history projection', async () => {
  const storage = createMemoryStorage();
  const outbox = createDurableOutboxStore({ storage, now: () => 1_000 });

  const earlier: DurableOutboxEntry = {
    id: 'obx-1',
    hostId: 'host-1',
    botId: 'bot-a',
    sessionId: 'sess-1',
    clientRequestId: 'req-1',
    text: 'Earlier accepted message',
    createdAt: 1_000,
    seq: 1,
    status: 'sending',
    attempts: 0,
    deliveryAcceptedAt: 1_050,
    acceptedMessageId: 'srv-1',
  };
  const laterPendingProjected: MobileChatMessage = {
    id: 'local-2',
    role: 'user',
    text: 'Later optimistic message',
    createdAt: 2_000,
    pending: true,
    requestId: 'req-2',
  };
  const historyBase: MobileChatMessage = {
    id: 'srv-0',
    seq: 1,
    role: 'assistant',
    text: 'Hello',
    createdAt: 500,
  };
  const newestQueued: DurableOutboxEntry = {
    id: 'obx-3',
    hostId: 'host-1',
    botId: 'bot-a',
    sessionId: 'sess-1',
    clientRequestId: 'req-3',
    text: 'Newest queued offline',
    createdAt: 3_000,
    seq: 3,
    status: 'queued_offline',
    attempts: 0,
  };

  // Even though `earlier` has NOT yet appeared in host history while `laterPendingProjected` is in the list,
  // `earlier` MUST stay strictly before `laterPendingProjected`, and `newestQueued` stays at the tail.
  const merged = mergeOutboxWithProjectedMessages([historyBase, laterPendingProjected], [newestQueued, earlier]);
  assert.deepEqual(
    merged.map((m) => m.text),
    ['Hello', 'Earlier accepted message', 'Later optimistic message', 'Newest queued offline'],
  );

  // Once host history projects `srv-1` (matching `req-1`), it deduplicates cleanly and prunes storage.
  const persisted = await outbox.enqueue({
    hostId: 'host-1',
    botId: 'bot-a',
    sessionId: 'sess-1',
    text: 'Persisted message',
    clientRequestId: 'req-echo',
  });
  await outbox.markAccepted(persisted.id, { messageId: 'srv-echo' });
  const projectedWithEcho = projectSessionMessagesWithOutbox(outbox, 'host-1', 'sess-1', [
    historyBase,
    { id: 'srv-echo', seq: 2, role: 'user', text: 'Persisted message', createdAt: 1_100, requestId: 'req-echo' },
  ]);
  assert.equal(projectedWithEcho.length, 2);
  // Allow background prune microtask to settle.
  await Promise.resolve();
  assert.equal(outbox.listHost('host-1').length, 0);
});

test('host removal/revocation clears pending outbox entries and bumps mobile host access revision cache', async () => {
  const storage = createMemoryStorage();
  const outbox = createDurableOutboxStore({ storage });

  await outbox.enqueue({ hostId: 'host-revoked', botId: 'b1', sessionId: 's1', text: 'Drop me' });
  await outbox.enqueue({ hostId: 'host-healthy', botId: 'b2', sessionId: 's2', text: 'Keep me' });
  assert.equal(outbox.listHost('host-revoked').length, 1);

  await outbox.clearHost('host-revoked');
  assert.equal(outbox.listHost('host-revoked').length, 0);
  assert.equal(await storage.getItem('tidehand:durable-outbox:v1:host-revoked'), null);
  assert.equal(outbox.listHost('host-healthy').length, 1);

  // Verify Mobile HostAccessRevisionTracker isolates model catalog cache across revocation & slow in-flight reads.
  const tracker = createHostAccessRevisionTracker();
  const catalogCache = tracker.createCatalogCache<MobileModelCatalog>();
  const captured = tracker.getRevision('host-revoked');
  const sampleCatalog: MobileModelCatalog = {
    connections: [{ id: 'c1', name: 'Primary', enabled: true }],
    models: [{ id: 'm1', modelId: 'gpt-5', connectionId: 'c1', available: true }],
    routes: [],
  };

  assert.equal(catalogCache.set('host-revoked', sampleCatalog, captured), true);
  assert.deepEqual(catalogCache.get('host-revoked'), sampleCatalog);

  // Revoking host immediately invalidates cached catalog and rejects stale in-flight writes!
  tracker.markRevoked('host-revoked');
  assert.equal(tracker.isRevoked('host-revoked'), true);
  assert.equal(tracker.isCurrent('host-revoked', captured), false);
  assert.equal(catalogCache.get('host-revoked'), undefined);
  assert.equal(catalogCache.set('host-revoked', sampleCatalog, captured), false);
  assert.equal(catalogCache.get('host-revoked'), undefined);

  // Host switch / disconnect bump also invalidates stale revision captures.
  const revHealthy = tracker.getRevision('host-healthy');
  assert.equal(catalogCache.set('host-healthy', sampleCatalog, revHealthy), true);
  tracker.bumpHost('host-healthy');
  assert.equal(catalogCache.get('host-healthy'), undefined);
  assert.equal(catalogCache.set('host-healthy', sampleCatalog, revHealthy), false);
});
