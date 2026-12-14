import {
  computeUnifiedInboxCounts,
  type KeyValueStorage,
  type UnifiedInboxItem,
  type UnifiedInboxSnapshot,
} from '@tidehand/remote-protocol';
import { isTransientOutboxError } from '../bots/durableOutbox';

export const DURABLE_READ_QUEUE_KEY_PREFIX = 'tidehand:durable-read-queue:v1:';
const MAX_RECEIPTS_PER_HOST = 300;

export type DurableReadEntityKind = 'bot' | 'group';

export interface DurableReadReceipt {
  hostId: string;
  entityKind: DurableReadEntityKind;
  entityId: string;
  sessionId: string;
  readWatermarkMs: number;
  updatedAt: number;
}

export interface EnqueueReadReceiptInput {
  hostId: string;
  entityKind: DurableReadEntityKind;
  entityId: string;
  sessionId: string;
  readWatermarkMs: number;
}

export interface DurableReadQueueFlushResult {
  flushed: number;
  droppedStale: number;
  droppedDeterministic: number;
  deferred: number;
}

interface PersistedHostReadQueue {
  version: 1;
  receipts: DurableReadReceipt[];
}

interface ActiveHostReadFlush {
  promise: Promise<DurableReadQueueFlushResult>;
  sendFn: (receipt: DurableReadReceipt) => Promise<void>;
  latestSnapshot: UnifiedInboxSnapshot | null | undefined;
  reFlushRequested: boolean;
}

export interface DurableReadQueueStoreOptions {
  storage: Pick<KeyValueStorage, 'getItem' | 'setItem' | 'removeItem'> & {
    listKeys?: () => string[] | Promise<string[]>;
  };
  now?: () => number;
}

export interface DurableReadQueueStore {
  loadHost: (hostId: string) => Promise<DurableReadReceipt[]>;
  listHost: (hostId: string) => DurableReadReceipt[];
  enqueue: (input: EnqueueReadReceiptInput) => Promise<DurableReadReceipt>;
  remove: (
    hostId: string,
    entityKind: DurableReadEntityKind,
    entityId: string,
    sessionId: string,
    maxWatermarkMs?: number,
  ) => Promise<void>;
  flushHost: (
    hostId: string,
    sendFn: (receipt: DurableReadReceipt) => Promise<void>,
    latestSnapshot?: UnifiedInboxSnapshot | null,
  ) => Promise<DurableReadQueueFlushResult>;
  clearHost: (hostId: string) => Promise<void>;
  retainHosts: (validHostIds: readonly string[]) => Promise<void>;
  subscribe: (listener: (hostId: string) => void) => () => void;
}

function readQueueStorageKey(hostId: string): string {
  return `${DURABLE_READ_QUEUE_KEY_PREFIX}${hostId}`;
}

function receiptCompositeKey(entityKind: DurableReadEntityKind, entityId: string, sessionId: string): string {
  return `${entityKind}:${entityId}:${sessionId}`;
}

function isValidReceipt(raw: unknown): raw is DurableReadReceipt {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const item = raw as Partial<DurableReadReceipt>;
  return (
    typeof item.hostId === 'string' &&
    item.hostId.length > 0 &&
    (item.entityKind === 'bot' || item.entityKind === 'group') &&
    typeof item.entityId === 'string' &&
    item.entityId.length > 0 &&
    typeof item.sessionId === 'string' &&
    item.sessionId.length > 0 &&
    typeof item.readWatermarkMs === 'number' &&
    Number.isFinite(item.readWatermarkMs) &&
    item.readWatermarkMs > 0
  );
}

function parsePersistedReadQueue(raw: string | null): DurableReadReceipt[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedHostReadQueue> | null;
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.receipts)) return [];
    const deduped = new Map<string, DurableReadReceipt>();
    for (const item of parsed.receipts) {
      if (!isValidReceipt(item)) continue;
      const key = receiptCompositeKey(item.entityKind, item.entityId, item.sessionId);
      const existing = deduped.get(key);
      if (!existing || item.readWatermarkMs > existing.readWatermarkMs) {
        deduped.set(key, {
          ...item,
          updatedAt:
            typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt)
              ? item.updatedAt
              : item.readWatermarkMs,
        });
      }
    }
    return [...deduped.values()].sort((a, b) => a.updatedAt - b.updatedAt).slice(-MAX_RECEIPTS_PER_HOST);
  } catch {
    // Corrupted read queue payload falls back cleanly to an empty queue.
    return [];
  }
}

function isPureInformationalProactiveBlockForWatermark(
  item: UnifiedInboxItem,
  botId: string,
  sessionId: string,
  readWatermarkMs: number,
): boolean {
  if (item.kind !== 'proactive_feedback' || item.payload?.subkind !== 'feedback_block') return false;
  if (item.entity.kind !== 'bot' || item.entity.id !== botId || item.entity.sessionId !== sessionId) return false;
  const block = item.payload?.block as { actions?: unknown } | undefined;
  if (Array.isArray(block?.actions) && block.actions.length > 0) return false;
  return item.createdAt <= readWatermarkMs;
}

/**
 * Overlays queued offline read receipts onto a cached or freshly hydrated `UnifiedInboxSnapshot`.
 *
 * Suppresses unread conversation entries whose `lastMessageAt <= receipt.readWatermarkMs` while
 * preserving genuinely newer server replies (`lastMessageAt > receipt.readWatermarkMs`).
 */
export function applyPendingReadQueueToSnapshot(
  snapshot: UnifiedInboxSnapshot | null,
  pending: readonly DurableReadReceipt[],
): { snapshot: UnifiedInboxSnapshot | null; changed: boolean } {
  if (!snapshot || pending.length === 0) {
    return { snapshot, changed: false };
  }
  const watermarkByKey = new Map<string, DurableReadReceipt>();
  for (const receipt of pending) {
    const key = receiptCompositeKey(receipt.entityKind, receipt.entityId, receipt.sessionId);
    const existing = watermarkByKey.get(key);
    if (!existing || receipt.readWatermarkMs > existing.readWatermarkMs) {
      watermarkByKey.set(key, receipt);
    }
  }
  if (watermarkByKey.size === 0) {
    return { snapshot, changed: false };
  }

  const nextUnread = snapshot.unreadConversations.filter((entry) => {
    const key = receiptCompositeKey(entry.entityKind, entry.entityId, entry.sessionId);
    const receipt = watermarkByKey.get(key);
    if (!receipt) return true;
    return entry.lastMessageAt > receipt.readWatermarkMs;
  });

  const nextItems = snapshot.items.filter((item) => {
    if (item.entity.kind !== 'bot' || !item.entity.sessionId) return true;
    const key = receiptCompositeKey('bot', item.entity.id, item.entity.sessionId);
    const receipt = watermarkByKey.get(key);
    if (!receipt) return true;
    return !isPureInformationalProactiveBlockForWatermark(
      item,
      item.entity.id,
      item.entity.sessionId,
      receipt.readWatermarkMs,
    );
  });

  if (nextUnread.length === snapshot.unreadConversations.length && nextItems.length === snapshot.items.length) {
    return { snapshot, changed: false };
  }

  return {
    snapshot: {
      ...snapshot,
      items: nextItems,
      unreadConversations: nextUnread,
      counts: computeUnifiedInboxCounts(nextItems, nextUnread),
    },
    changed: true,
  };
}

/**
 * Creates an encrypted-MMKV-backed durable read receipt queue for offline optimistic mark-read.
 */
export function createDurableReadQueueStore(options: DurableReadQueueStoreOptions): DurableReadQueueStore {
  const { storage } = options;
  const now = options.now ?? Date.now;
  const byHost = new Map<string, DurableReadReceipt[]>();
  const loadedHosts = new Set<string>();
  const activeFlushes = new Map<string, ActiveHostReadFlush>();
  const listeners = new Set<(hostId: string) => void>();

  const emit = (hostId: string): void => {
    for (const listener of listeners) {
      try {
        listener(hostId);
      } catch {
        // Isolate subscriber errors from queue persistence.
      }
    }
  };

  const persistHost = async (hostId: string): Promise<void> => {
    const list = byHost.get(hostId) ?? [];
    const key = readQueueStorageKey(hostId);
    if (list.length === 0) {
      byHost.delete(hostId);
      await Promise.resolve(storage.removeItem(key)).catch(() => {
        // Best-effort storage cleanup when queue becomes empty.
      });
      return;
    }
    const payload: PersistedHostReadQueue = {
      version: 1,
      receipts: list.slice(-MAX_RECEIPTS_PER_HOST),
    };
    await storage.setItem(key, JSON.stringify(payload));
  };

  const loadHost = async (hostId: string): Promise<DurableReadReceipt[]> => {
    if (!hostId) return [];
    if (loadedHosts.has(hostId)) {
      return [...(byHost.get(hostId) ?? [])];
    }
    const raw = await Promise.resolve(storage.getItem(readQueueStorageKey(hostId))).catch(() => null);
    const parsed = parsePersistedReadQueue(raw);
    // Merge with any in-memory receipts enqueued concurrently before load finished.
    const existing = byHost.get(hostId) ?? [];
    const merged = new Map<string, DurableReadReceipt>();
    for (const item of [...parsed, ...existing]) {
      const key = receiptCompositeKey(item.entityKind, item.entityId, item.sessionId);
      const prev = merged.get(key);
      if (!prev || item.readWatermarkMs > prev.readWatermarkMs) {
        merged.set(key, item);
      }
    }
    const finalList = [...merged.values()].sort((a, b) => a.updatedAt - b.updatedAt).slice(-MAX_RECEIPTS_PER_HOST);
    loadedHosts.add(hostId);
    if (finalList.length > 0) {
      byHost.set(hostId, finalList);
    } else {
      byHost.delete(hostId);
    }
    return [...finalList];
  };

  const listHost = (hostId: string): DurableReadReceipt[] => {
    if (!hostId) return [];
    return [...(byHost.get(hostId) ?? [])];
  };

  const enqueue = async (input: EnqueueReadReceiptInput): Promise<DurableReadReceipt> => {
    await loadHost(input.hostId);
    const ts = now();
    const list = [...(byHost.get(input.hostId) ?? [])];
    const key = receiptCompositeKey(input.entityKind, input.entityId, input.sessionId);
    const idx = list.findIndex((item) => receiptCompositeKey(item.entityKind, item.entityId, item.sessionId) === key);
    const nextWatermark = Math.max(
      Number.isFinite(input.readWatermarkMs) ? input.readWatermarkMs : ts,
      idx >= 0 ? list[idx]!.readWatermarkMs : 0,
    );
    const nextReceipt: DurableReadReceipt = {
      hostId: input.hostId,
      entityKind: input.entityKind,
      entityId: input.entityId,
      sessionId: input.sessionId,
      readWatermarkMs: nextWatermark,
      updatedAt: ts,
    };
    if (idx >= 0) {
      list[idx] = nextReceipt;
    } else {
      list.push(nextReceipt);
    }
    byHost.set(input.hostId, list.slice(-MAX_RECEIPTS_PER_HOST));
    await persistHost(input.hostId);
    emit(input.hostId);
    return nextReceipt;
  };

  const remove = async (
    hostId: string,
    entityKind: DurableReadEntityKind,
    entityId: string,
    sessionId: string,
    maxWatermarkMs?: number,
  ): Promise<void> => {
    await loadHost(hostId);
    const list = byHost.get(hostId);
    if (!list || list.length === 0) return;
    const key = receiptCompositeKey(entityKind, entityId, sessionId);
    const next = list.filter((item) => {
      if (receiptCompositeKey(item.entityKind, item.entityId, item.sessionId) !== key) return true;
      if (typeof maxWatermarkMs === 'number' && item.readWatermarkMs > maxWatermarkMs) return true;
      return false;
    });
    if (next.length === list.length) return;
    if (next.length > 0) {
      byHost.set(hostId, next);
    } else {
      byHost.delete(hostId);
    }
    await persistHost(hostId);
    emit(hostId);
  };

  const flushHost = (
    hostId: string,
    sendFn: (receipt: DurableReadReceipt) => Promise<void>,
    latestSnapshot?: UnifiedInboxSnapshot | null,
  ): Promise<DurableReadQueueFlushResult> => {
    if (!hostId) {
      return Promise.resolve({ flushed: 0, droppedStale: 0, droppedDeterministic: 0, deferred: 0 });
    }
    const existingFlush = activeFlushes.get(hostId);
    if (existingFlush) {
      existingFlush.sendFn = sendFn;
      existingFlush.latestSnapshot = latestSnapshot;
      existingFlush.reFlushRequested = true;
      return existingFlush.promise;
    }

    const state: ActiveHostReadFlush = {
      promise: Promise.resolve({ flushed: 0, droppedStale: 0, droppedDeterministic: 0, deferred: 0 }),
      sendFn,
      latestSnapshot,
      reFlushRequested: false,
    };

    const run = async (): Promise<DurableReadQueueFlushResult> => {
      const totals: DurableReadQueueFlushResult = {
        flushed: 0,
        droppedStale: 0,
        droppedDeterministic: 0,
        deferred: 0,
      };
      try {
        do {
          state.reFlushRequested = false;
          const pending = await loadHost(hostId);
          if (pending.length === 0) break;

          const latestUnreadByKey = new Map<string, number>();
          if (state.latestSnapshot) {
            for (const entry of state.latestSnapshot.unreadConversations) {
              const key = receiptCompositeKey(entry.entityKind, entry.entityId, entry.sessionId);
              const prev = latestUnreadByKey.get(key) ?? 0;
              if (entry.lastMessageAt > prev) {
                latestUnreadByKey.set(key, entry.lastMessageAt);
              }
            }
          }

          let hitTransientError = false;
          for (const receipt of pending) {
            const key = receiptCompositeKey(receipt.entityKind, receipt.entityId, receipt.sessionId);
            const serverLatestAt = latestUnreadByKey.get(key);
            // Staleness safeguard: if the freshly fetched server snapshot already has a newer unseen
            // reply than our offline read watermark, drop this stale receipt rather than marking the
            // new reply read by mistake.
            if (typeof serverLatestAt === 'number' && serverLatestAt > receipt.readWatermarkMs) {
              await remove(hostId, receipt.entityKind, receipt.entityId, receipt.sessionId, receipt.readWatermarkMs);
              totals.droppedStale += 1;
              continue;
            }

            try {
              await state.sendFn(receipt);
              await remove(hostId, receipt.entityKind, receipt.entityId, receipt.sessionId, receipt.readWatermarkMs);
              totals.flushed += 1;
            } catch (err) {
              if (isTransientOutboxError(err)) {
                totals.deferred += 1;
                hitTransientError = true;
                break;
              }
              await remove(hostId, receipt.entityKind, receipt.entityId, receipt.sessionId, receipt.readWatermarkMs);
              totals.droppedDeterministic += 1;
            }
          }

          if (hitTransientError) {
            state.reFlushRequested = false;
          }
        } while (state.reFlushRequested);
      } finally {
        activeFlushes.delete(hostId);
      }
      return totals;
    };

    state.promise = run();
    activeFlushes.set(hostId, state);
    return state.promise;
  };

  const clearHost = async (hostId: string): Promise<void> => {
    if (!hostId) return;
    byHost.delete(hostId);
    loadedHosts.add(hostId);
    await Promise.resolve(storage.removeItem(readQueueStorageKey(hostId))).catch(() => {
      // Best-effort clear when host is removed.
    });
    emit(hostId);
  };

  const retainHosts = async (validHostIds: readonly string[]): Promise<void> => {
    const valid = new Set(validHostIds);
    for (const hostId of [...byHost.keys()]) {
      if (!valid.has(hostId)) {
        byHost.delete(hostId);
        loadedHosts.delete(hostId);
      }
    }
    if (typeof storage.listKeys === 'function') {
      const keys = await Promise.resolve(storage.listKeys()).catch(() => [] as string[]);
      for (const key of keys) {
        if (!key.startsWith(DURABLE_READ_QUEUE_KEY_PREFIX)) continue;
        const hostId = key.slice(DURABLE_READ_QUEUE_KEY_PREFIX.length);
        if (!valid.has(hostId)) {
          await Promise.resolve(storage.removeItem(key)).catch(() => {
            // Best-effort orphan cleanup.
          });
        }
      }
    }
  };

  const subscribe = (listener: (hostId: string) => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  return {
    loadHost,
    listHost,
    enqueue,
    remove,
    flushHost,
    clearHost,
    retainHosts,
    subscribe,
  };
}
