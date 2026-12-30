import assert from 'node:assert/strict';
import test from 'node:test';
import type { KeyValueStorage } from '@tidehand/remote-protocol';
import { createHostAccessRevisionTracker, DEFAULT_MODEL_CATALOG_CACHE_TTL_MS } from '../../context/remote-app/helpers';
import type { MobileChatMessage, MobileModelCatalog } from './botChatStore';
import {
  createDurableOutboxStore,
  formatOutboxFailureText,
  isTransientOutboxError,
  mergeOutboxWithProjectedMessages,
  projectSessionMessagesWithOutbox,
  type DurableOutboxEntry,
} from './durableOutbox';
import { projectStreamMessages } from './streamProjection';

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

test('serialized persistHost/clearHost and clearEpochByHost prevent lost parallel writes and post-clear resurrection', async () => {
  const backing = new Map<string, string>();
  let releaseDelayedGet: (() => void) | undefined;
  let onDelayedGetEntered: (() => void) | undefined;
  let delayNextGet = false;
  let releaseDelayedSet: (() => void) | undefined;
  let onDelayedSetEntered: (() => void) | undefined;
  let delayNextSet = false;

  const storage: KeyValueStorage = {
    async getItem(key) {
      if (delayNextGet) {
        delayNextGet = false;
        const wait = new Promise<void>((r) => {
          releaseDelayedGet = r;
        });
        onDelayedGetEntered?.();
        await wait;
      }
      return backing.get(key) ?? null;
    },
    async setItem(key, value) {
      if (delayNextSet) {
        delayNextSet = false;
        const wait = new Promise<void>((r) => {
          releaseDelayedSet = r;
        });
        onDelayedSetEntered?.();
        await wait;
      }
      backing.set(key, value);
    },
    async removeItem(key) {
      backing.delete(key);
    },
  };

  // 1. Rapid parallel enqueues serialize cleanly with zero lost writes and strictly monotonic seq.
  const outbox = createDurableOutboxStore({ storage, now: () => 1_000 });
  const [e1, e2, e3] = await Promise.all([
    outbox.enqueue({ hostId: 'host-par', botId: 'b1', sessionId: 's1', text: 'A' }),
    outbox.enqueue({ hostId: 'host-par', botId: 'b1', sessionId: 's1', text: 'B' }),
    outbox.enqueue({ hostId: 'host-par', botId: 'b1', sessionId: 's1', text: 'C' }),
  ]);
  assert.deepEqual([e1.seq, e2.seq, e3.seq], [1, 2, 3]);
  const reloaded = createDurableOutboxStore({ storage, now: () => 2_000 });
  assert.deepEqual(
    (await reloaded.loadHost('host-par')).map((e) => e.text),
    ['A', 'B', 'C'],
  );

  // 2. clearHost racing with an in-flight loadHost discards stale persisted payload (no resurrection).
  const storeRaceLoad = createDurableOutboxStore({ storage, now: () => 3_000 });
  delayNextGet = true;
  const getEntered = new Promise<void>((r) => {
    onDelayedGetEntered = r;
  });
  const inflightLoad = storeRaceLoad.loadHost('host-par');
  await getEntered;
  const clearPromise = storeRaceLoad.clearHost('host-par');
  releaseDelayedGet?.();
  await Promise.all([inflightLoad, clearPromise]);
  assert.equal(storeRaceLoad.listHost('host-par').length, 0);
  assert.equal(backing.get('tidehand:durable-outbox:v1:host-par'), undefined);

  // 3. clearHost racing with an in-flight persistHost leaves storage cleanly deleted.
  const storeRaceWrite = createDurableOutboxStore({ storage, now: () => 4_000 });
  delayNextSet = true;
  const setEntered = new Promise<void>((r) => {
    onDelayedSetEntered = r;
  });
  const inflightEnqueue = storeRaceWrite.enqueue({
    hostId: 'host-write-race',
    botId: 'b1',
    sessionId: 's1',
    text: 'Stale write',
  });
  await setEntered;
  const clearAfterEnqueue = storeRaceWrite.clearHost('host-write-race');
  releaseDelayedSet?.();
  await Promise.all([inflightEnqueue, clearAfterEnqueue]);
  assert.equal(storeRaceWrite.listHost('host-write-race').length, 0);
  assert.equal(backing.get('tidehand:durable-outbox:v1:host-write-race'), undefined);
});

test('reconnect flushHost adopts fresh sendFn during a dying pass without spinning and preserves session FIFO guard', async () => {
  const storage = createMemoryStorage();
  const outbox = createDurableOutboxStore({ storage, now: () => 1_000 });
  const msg1 = await outbox.enqueue({ hostId: 'host-1', botId: 'b1', sessionId: 's1', text: 'First' });
  assert.equal(outbox.hasPendingSessionEntries('host-1', 'b1', 's1'), true);

  let releaseDyingSend!: () => void;
  let dyingCalls = 0;
  let freshCalls = 0;
  const dyingFlush = outbox.flushHost('host-1', async () => {
    dyingCalls += 1;
    await new Promise<void>((r) => {
      releaseDyingSend = r;
    });
    throw Object.assign(new Error('Old socket closed'), { code: 'TRANSPORT_CLOSED' });
  });

  // Wait until the dying sendFn is actively in flight.
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(dyingCalls, 1);

  // Reconnect triggers a new flushHost with a healthy sendFn while the dying pass is still running!
  const reconnectFlush = outbox.flushHost('host-1', async (entry) => {
    freshCalls += 1;
    return { messageId: `srv-${entry.seq}`, runId: `run-${entry.seq}`, requestId: entry.clientRequestId };
  });

  // Complete the dying pass -> must automatically trigger ONE follow-up pass with the fresh sendFn!
  releaseDyingSend();
  const result = await Promise.all([dyingFlush, reconnectFlush]);
  assert.equal(dyingCalls, 1);
  assert.equal(freshCalls, 1);
  assert.deepEqual(result[0], { sent: 1, failed: 0, deferred: 1 });
  assert.ok(outbox.getEntry(msg1.id)?.deliveryAcceptedAt !== undefined);
  assert.equal(outbox.hasPendingSessionEntries('host-1', 'b1', 's1'), false);

  // Standalone dying flush with NO reconnect caller runs once and exits cleanly without spinning.
  const msg2 = await outbox.enqueue({ hostId: 'host-1', botId: 'b1', sessionId: 's1', text: 'Second' });
  let soloCalls = 0;
  const soloRes = await outbox.flushHost('host-1', async () => {
    soloCalls += 1;
    throw Object.assign(new Error('Still offline'), { code: 'HOST_OFFLINE' });
  });
  assert.equal(soloCalls, 1);
  assert.deepEqual(soloRes, { sent: 0, failed: 0, deferred: 1 });
  assert.equal(outbox.getEntry(msg2.id)?.status, 'queued_offline');
});

test('HostAccessRevisionCache enforces bounded 45s TTL and projectStreamMessages propagates outbox status updates', () => {
  let clock = 10_000;
  const tracker = createHostAccessRevisionTracker(() => clock);
  const cache = tracker.createCatalogCache<MobileModelCatalog>();
  const rev = tracker.getRevision('host-ttl');
  const catalog: MobileModelCatalog = {
    connections: [{ id: 'c1', name: 'Primary', enabled: true }],
    models: [{ id: 'm1', modelId: 'gpt-5', connectionId: 'c1', available: true }],
    routes: [],
  };

  assert.equal(cache.set('host-ttl', catalog, rev), true);
  assert.deepEqual(cache.get('host-ttl'), catalog);

  clock += DEFAULT_MODEL_CATALOG_CACHE_TTL_MS - 1;
  assert.deepEqual(cache.get('host-ttl'), catalog);

  clock += 1;
  assert.equal(cache.get('host-ttl'), undefined);

  // projectStreamMessages preserves untouched rows while updating outboxStatus/outboxError/pending changes.
  const untouched: MobileChatMessage = { id: 'h-1', role: 'assistant', text: 'Hi', createdAt: 100 };
  const queued: MobileChatMessage = {
    id: 'outbox-1',
    role: 'user',
    text: 'Hello',
    createdAt: 200,
    pending: true,
    outboxEntryId: '1',
    outboxStatus: 'queued_offline',
  };
  const sending: MobileChatMessage = { ...queued, outboxStatus: 'sending' };
  const failed: MobileChatMessage = {
    ...queued,
    pending: false,
    outboxStatus: 'failed',
    outboxError: 'Permission denied',
  };

  const step1 = projectStreamMessages([untouched, queued], [untouched, sending]);
  assert.equal(step1[0], untouched);
  assert.equal(step1[1]?.outboxStatus, 'sending');

  const step2 = projectStreamMessages(step1, [untouched, failed]);
  assert.equal(step2[0], untouched);
  assert.equal(step2[1]?.outboxStatus, 'failed');
  assert.equal(step2[1]?.outboxError, 'Permission denied');
  assert.equal(step2[1]?.pending, false);
});

test('accepted outbox entries are pruned after TTL or once older than loaded history page', async () => {
  let clock = 1_000;
  const storage = createMemoryStorage();
  const outbox = createDurableOutboxStore({
    storage,
    now: () => clock,
    acceptedEntryTtlMs: 60_000,
  });

  const entry = await outbox.enqueue({ hostId: 'host-1', botId: 'b1', sessionId: 's1', text: 'Old accepted' });
  await outbox.markAccepted(entry.id, { messageId: 'srv-old' });
  assert.equal(outbox.listHost('host-1').length, 1);

  // Older than oldest history message -> pruned cleanly even if server deleted/trimmed it.
  const prunedByAge = await outbox.reconcileSession('host-1', 's1', [
    { id: 'srv-newer', seq: 10, role: 'user', text: 'Newer turn', createdAt: 5_000 },
  ]);
  assert.equal(prunedByAge, true);
  assert.equal(outbox.listHost('host-1').length, 0);

  // Accepted entry exceeding TTL -> pruned on reload.
  const entry2 = await outbox.enqueue({ hostId: 'host-1', botId: 'b1', sessionId: 's1', text: 'Expired accepted' });
  await outbox.markAccepted(entry2.id, { messageId: 'srv-exp' });
  clock += 60_001;
  const reloaded = createDurableOutboxStore({
    storage,
    now: () => clock,
    acceptedEntryTtlMs: 60_000,
  });
  assert.equal((await reloaded.loadHost('host-1')).length, 0);
});

test('failed outbox entries (pending: false) never self-deduplicate across repeated merges, retryEntry, or reconcileSession', async () => {
  const storage = createMemoryStorage();
  const outbox = createDurableOutboxStore({ storage, now: () => 2_000 });
  const entry = await outbox.enqueue({
    hostId: 'host-1',
    botId: 'b1',
    sessionId: 's1',
    text: 'Deterministic failure message',
  });
  const failed = (await outbox.markFailed(entry.id, 'Permission denied', 'ACL_FORBIDDEN'))!;
  assert.equal(failed.status, 'failed');

  const history: MobileChatMessage[] = [{ id: 'srv-0', seq: 1, role: 'assistant', text: 'Welcome', createdAt: 1_000 }];

  // First merge renders the failed outbox row with `pending: false` and `outboxEntryId`.
  const pass1 = mergeOutboxWithProjectedMessages(history, [failed]);
  assert.equal(pass1.length, 2);
  assert.equal(pass1[1]?.pending, false);
  assert.equal(pass1[1]?.outboxEntryId, failed.id);
  assert.equal(pass1[1]?.outboxStatus, 'failed');

  // Repeated merge fed its own projected list MUST retain the failed row without self-deduplicating.
  const pass2 = mergeOutboxWithProjectedMessages(pass1, [failed]);
  assert.equal(pass2.length, 2);
  assert.equal(pass2[1]?.outboxEntryId, failed.id);
  assert.equal(pass2[1]?.outboxStatus, 'failed');

  // reconcileSession fed a list containing the failed row's own `outboxEntryId` MUST NOT delete it.
  const pruned = await outbox.reconcileSession('host-1', 's1', pass2);
  assert.equal(pruned, false);
  assert.equal(outbox.getEntry(failed.id)?.status, 'failed');

  // After retryEntry transitions failed -> queued_offline, merging over pass2 retains the entry as queued_offline.
  const retried = (await outbox.retryEntry(failed.id))!;
  const pass3 = mergeOutboxWithProjectedMessages(pass2, [retried]);
  assert.equal(pass3.length, 2);
  assert.equal(pass3[1]?.pending, true);
  assert.equal(pass3[1]?.outboxEntryId, failed.id);
  assert.equal(pass3[1]?.outboxStatus, 'queued_offline');
});

test('hasQueuedHostEntries tracks only unaccepted queued_offline entries while retryEntry preserves failed-only contract', async () => {
  const storage = createMemoryStorage();
  const outbox = createDurableOutboxStore({ storage, now: () => 5_000 });
  const entry = await outbox.enqueue({
    hostId: 'host-1',
    botId: 'b1',
    sessionId: 's1',
    text: 'Stuck after RPC_TIMEOUT',
  });
  assert.equal(outbox.hasQueuedHostEntries('host-1'), true);
  assert.equal(outbox.hasQueuedHostEntries('host-other'), false);

  await outbox.markSending(entry.id);
  assert.equal(outbox.hasQueuedHostEntries('host-1'), false);

  await outbox.markQueuedOffline(entry.id, 'RPC_TIMEOUT', 'RPC_TIMEOUT');
  assert.equal(outbox.hasQueuedHostEntries('host-1'), true);
  // retryEntry remains strictly scoped to failed -> queued_offline; manual retry of queued_offline flushes directly.
  assert.equal(await outbox.retryEntry(entry.id), undefined);

  // Accepted entries are no longer queued for flush.
  await outbox.markAccepted(entry.id, { messageId: 'srv-1' });
  assert.equal(outbox.hasQueuedHostEntries('host-1'), false);
});

test('chat admission refuses row 201 and protects queued messages across restart and failed writes', async () => {
  const storage = createMemoryStorage();
  const outbox = createDurableOutboxStore({ storage });
  const row = (i: number) => ({
    hostId: 'host',
    botId: 'bot',
    sessionId: 's' + (i % 3),
    text: String(i),
    clientRequestId: 'req-' + i,
  });
  const pending = Array.from({ length: 199 }, (_, i) => row(i + 1));
  await Promise.all(pending.map((input) => outbox.enqueue(input)));
  assert.equal(outbox.listHost('host').length, 199);
  const write = storage.setItem;
  storage.setItem = async () => {
    throw new Error('write failed');
  };
  await assert.rejects(outbox.enqueue(row(200)), /write failed/);
  assert.equal(outbox.listHost('host').length, 199);
  storage.setItem = write;
  const last = await outbox.enqueue(row(200));
  assert.equal((await outbox.enqueue(row(200))).id, last.id);
  await assert.rejects(outbox.enqueue(row(201)), { code: 'OUTBOX_FULL' });
  const reloaded = await createDurableOutboxStore({ storage }).loadHost('host');
  assert.deepEqual(
    reloaded.map((e) => e.text),
    [...pending, row(200)].map((e) => e.text),
  );
});

test('sending and steering see a pending enqueue before storage accepts it, scoped by session', async () => {
  for (const rejectFirst of [false, true]) {
    const storage = createMemoryStorage();
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const save = storage.setItem;
    let first = true;
    storage.setItem = async (key, value) => {
      if (first) {
        first = false;
        await paused;
        if (rejectFirst) throw new Error('storage full');
      }
      return save(key, value);
    };
    const outbox = createDurableOutboxStore({ storage });
    const target = { hostId: 'h', botId: 'b', sessionId: 's' };
    const earlier = outbox.enqueue({ ...target, text: 'first' });
    assert.ok(outbox.hasPendingSessionEntries('h', 'b', 's'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.ok(outbox.hasPendingSessionEntries('h', 'b', 's'));
    assert.equal(outbox.hasPendingSessionEntries('h', 'b', 'other'), false);
    assert.equal(outbox.hasPendingSessionEntries('h', 'other', 's'), false);
    assert.equal(outbox.hasPendingSessionEntries('other', 'b', 's'), false);
    assert.equal(outbox.listHost('h').length, 0);
    const later = outbox.enqueue({ ...target, text: 'second' });
    resume();
    if (rejectFirst) await assert.rejects(earlier, /storage full/);
    else await earlier;
    await later;
    const sent: string[] = [];
    await outbox.flushHost('h', async (entry) => {
      sent.push(entry.text);
      return { messageId: entry.id, runId: 'run', requestId: entry.clientRequestId };
    });
    assert.deepEqual(sent, rejectFirst ? ['second'] : ['first', 'second']);
    assert.equal(outbox.hasPendingSessionEntries('h', 'b', 's'), false);
  }
});
