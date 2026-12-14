import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeUnifiedInboxCounts,
  type UnifiedInboxSnapshot,
  type UnreadConversationItem,
} from '@tidehand/remote-protocol';
import {
  applyPendingReadQueueToSnapshot,
  createDurableReadQueueStore,
  DURABLE_READ_QUEUE_KEY_PREFIX,
  type DurableReadReceipt,
} from './durableReadQueue';

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: async (k: string) => map.get(k) ?? null,
    setItem: async (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: async (k: string) => {
      map.delete(k);
    },
    listKeys: () => [...map.keys()],
  };
}

function makeSnapshot(unreadConversations: UnreadConversationItem[]): UnifiedInboxSnapshot {
  return {
    schemaVersion: 1,
    revision: 1,
    generatedAt: 5_000,
    items: [],
    resolved: [],
    unreadConversations,
    counts: computeUnifiedInboxCounts([], unreadConversations),
  };
}

describe('durableReadQueue', () => {
  it('deduplicates receipts monotonically and persists across store restarts', async () => {
    const storage = createMemoryStorage();
    const store1 = createDurableReadQueueStore({ storage, now: () => 2_000 });

    await store1.enqueue({
      hostId: 'host-1',
      entityKind: 'bot',
      entityId: 'bot-a',
      sessionId: 'sess-1',
      readWatermarkMs: 1_500,
    });
    // Older watermark must not regress the stored watermark.
    await store1.enqueue({
      hostId: 'host-1',
      entityKind: 'bot',
      entityId: 'bot-a',
      sessionId: 'sess-1',
      readWatermarkMs: 1_200,
    });
    // Newer watermark advances monotonically.
    await store1.enqueue({
      hostId: 'host-1',
      entityKind: 'bot',
      entityId: 'bot-a',
      sessionId: 'sess-1',
      readWatermarkMs: 2_500,
    });

    const store2 = createDurableReadQueueStore({ storage, now: () => 3_000 });
    const loaded = await store2.loadHost('host-1');
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0]!.readWatermarkMs, 2_500);
  });

  it('overlays pending receipts onto snapshots without hiding newer server messages', () => {
    const snapshot = makeSnapshot([
      {
        id: 'u-old',
        entityKind: 'bot',
        entityId: 'bot-a',
        entityName: 'Bot A',
        sessionId: 'sess-old',
        sessionTitle: 'Old session',
        unreadCount: 1,
        lastMessageAt: 1_500,
        preview: 'Old message',
      },
      {
        id: 'u-newer',
        entityKind: 'bot',
        entityId: 'bot-a',
        entityName: 'Bot A',
        sessionId: 'sess-newer',
        sessionTitle: 'Newer session',
        unreadCount: 1,
        lastMessageAt: 3_500,
        preview: 'Fresh reply arrived while offline',
      },
    ]);
    const pending: DurableReadReceipt[] = [
      {
        hostId: 'host-1',
        entityKind: 'bot',
        entityId: 'bot-a',
        sessionId: 'sess-old',
        readWatermarkMs: 2_000,
        updatedAt: 2_000,
      },
      {
        hostId: 'host-1',
        entityKind: 'bot',
        entityId: 'bot-a',
        sessionId: 'sess-newer',
        readWatermarkMs: 2_000,
        updatedAt: 2_000,
      },
    ];

    const { snapshot: overlaid, changed } = applyPendingReadQueueToSnapshot(snapshot, pending);
    assert.equal(changed, true);
    assert.equal(overlaid?.unreadConversations.length, 1);
    assert.equal(overlaid?.unreadConversations[0]?.sessionId, 'sess-newer');
    assert.equal(overlaid?.counts.unread, 1);
  });

  it('drops stale receipts on flush when fresh snapshot has newer replies, retries transient errors, and drops deterministic errors', async () => {
    const storage = createMemoryStorage();
    const store = createDurableReadQueueStore({ storage, now: () => 2_000 });

    await store.enqueue({
      hostId: 'host-1',
      entityKind: 'bot',
      entityId: 'bot-1',
      sessionId: 'sess-stale',
      readWatermarkMs: 2_000,
    });
    await store.enqueue({
      hostId: 'host-1',
      entityKind: 'group',
      entityId: 'grp-1',
      sessionId: 'sess-ok',
      readWatermarkMs: 2_000,
    });
    await store.enqueue({
      hostId: 'host-1',
      entityKind: 'bot',
      entityId: 'bot-2',
      sessionId: 'sess-404',
      readWatermarkMs: 2_000,
    });
    await store.enqueue({
      hostId: 'host-1',
      entityKind: 'bot',
      entityId: 'bot-3',
      sessionId: 'sess-transient',
      readWatermarkMs: 2_000,
    });

    const latestSnapshot = makeSnapshot([
      {
        id: 'u-stale',
        entityKind: 'bot',
        entityId: 'bot-1',
        entityName: 'Bot 1',
        sessionId: 'sess-stale',
        sessionTitle: 'Stale session',
        unreadCount: 1,
        lastMessageAt: 4_000,
        preview: 'Newer unseen reply',
      },
    ]);

    const sent: string[] = [];
    const result = await store.flushHost(
      'host-1',
      async (receipt) => {
        sent.push(receipt.sessionId);
        if (receipt.sessionId === 'sess-404') {
          throw Object.assign(new Error('Not found'), { code: 'SESSION_NOT_FOUND' });
        }
        if (receipt.sessionId === 'sess-transient') {
          throw Object.assign(new Error('Socket closed'), { code: 'TRANSPORT_CLOSED' });
        }
      },
      latestSnapshot,
    );

    assert.deepEqual(sent, ['sess-ok', 'sess-404', 'sess-transient']);
    assert.equal(result.droppedStale, 1);
    assert.equal(result.flushed, 1);
    assert.equal(result.droppedDeterministic, 1);
    assert.equal(result.deferred, 1);

    const remaining = store.listHost('host-1');
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0]!.sessionId, 'sess-transient');
  });

  it('prunes orphaned hosts via retainHosts and clears host data on unpair', async () => {
    const storage = createMemoryStorage();
    const store = createDurableReadQueueStore({ storage });

    await store.enqueue({
      hostId: 'host-keep',
      entityKind: 'bot',
      entityId: 'b1',
      sessionId: 's1',
      readWatermarkMs: 1_000,
    });
    await store.enqueue({
      hostId: 'host-orphan',
      entityKind: 'group',
      entityId: 'g1',
      sessionId: 's2',
      readWatermarkMs: 1_000,
    });

    await store.retainHosts(['host-keep']);
    assert.equal(storage.map.has(`${DURABLE_READ_QUEUE_KEY_PREFIX}host-keep`), true);
    assert.equal(storage.map.has(`${DURABLE_READ_QUEUE_KEY_PREFIX}host-orphan`), false);

    await store.clearHost('host-keep');
    assert.equal(store.listHost('host-keep').length, 0);
    assert.equal(storage.map.has(`${DURABLE_READ_QUEUE_KEY_PREFIX}host-keep`), false);
  });
});
