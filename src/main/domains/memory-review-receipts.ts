import type { Item, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { queryActiveRuns } from '../storage/indexed-queries';
import type { ControlActions } from './control-actions';
import type { AutoSettledMemoryEntry } from './memory-reviews';
import type { Memories } from './memory';

const ACTIVE_RUN_STATUSES = new Set([
  'queued',
  'preparing',
  'dispatching',
  'running',
  'waiting_input',
  'waiting_approval',
  'cancelling',
]);

interface StoredMessageLike extends Item {
  botId?: string;
  sessionId?: string;
  role?: string;
  runId?: string;
  seq?: number;
  createdAt?: number;
}

/**
 * Attaches quiet L1 `save_memory` control-action receipts for background `memory_review`
 * auto-settled memories onto the originating session's latest settled assistant run.
 *
 * - Never modifies `lastAssistantMessageAt`, unread badges, or push notifications.
 * - Defers attachment if the target session currently has an active streaming run and
 *   flushes automatically once that turn settles.
 */
export function createAutoReviewReceiptAttacher(deps: {
  store: Store;
  getControlActions: () => ControlActions | undefined;
  memories: Memories;
}) {
  const deferredBySession = new Map<string, { botId: string; entries: AutoSettledMemoryEntry[] }>();

  function resolveSourceSessionId(botId: string, sourceRefs: readonly string[]): string | undefined {
    let bestSessionId: string | undefined;
    let bestTs = -1;
    for (const refId of sourceRefs) {
      const msg = deps.store.get<StoredMessageLike>(STORE_TABLES.messages, refId);
      if (msg && msg.botId === botId && typeof msg.sessionId === 'string' && msg.sessionId) {
        const ts = msg.createdAt ?? 0;
        if (ts >= bestTs) {
          bestTs = ts;
          bestSessionId = msg.sessionId;
        }
        continue;
      }
      const sess = deps.store.get<Item & { botId?: string }>(STORE_TABLES.bot_sessions, refId);
      if (sess && sess.botId === botId && !bestSessionId) {
        bestSessionId = sess.id;
      }
    }
    return bestSessionId;
  }

  function hasActiveRunInSession(botId: string, sessionId: string): boolean {
    for (const run of queryActiveRuns(deps.store)) {
      if (
        ACTIVE_RUN_STATUSES.has(run.status) &&
        run.request.executor.kind === 'bot' &&
        run.request.executor.id === botId &&
        run.request.target.sessionId === sessionId
      ) {
        return true;
      }
    }
    return false;
  }

  function findLatestSettledAssistantRunId(botId: string, sessionId: string): string | undefined {
    let latestRunId: string | undefined;
    let latestSeq = -1;
    for (const msg of deps.store.list<StoredMessageLike>(STORE_TABLES.messages)) {
      if (
        msg.botId === botId &&
        msg.sessionId === sessionId &&
        msg.role === 'assistant' &&
        typeof msg.runId === 'string' &&
        msg.runId
      ) {
        const seq = typeof msg.seq === 'number' ? msg.seq : (msg.createdAt ?? 0);
        if (seq >= latestSeq) {
          latestSeq = seq;
          latestRunId = msg.runId;
        }
      }
    }
    return latestRunId;
  }

  function attachEntriesToSession(botId: string, sessionId: string, entries: readonly AutoSettledMemoryEntry[]): void {
    const controlActions = deps.getControlActions();
    if (!controlActions || entries.length === 0) return;

    const session = deps.store.get<Item & { botId?: string; archived?: boolean; deleted?: boolean }>(
      STORE_TABLES.bot_sessions,
      sessionId,
    );
    if (!session || session.botId !== botId || session.archived || session.deleted) return;

    const targetRunId = findLatestSettledAssistantRunId(botId, sessionId);
    if (!targetRunId) return;

    for (const entry of entries) {
      const mem = entry.memory;
      const prevText =
        !entry.created && entry.beforeState?.text?.trim() ? entry.beforeState.text.trim().slice(0, 120) : undefined;
      const beforeSnapshot =
        !entry.created && entry.beforeState
          ? {
              id: entry.beforeState.id,
              version: entry.beforeState.version,
              text: entry.beforeState.text,
              tier: entry.beforeState.tier ?? 'searchable',
              enabled: entry.beforeState.enabled,
              status: entry.beforeState.status ?? (entry.beforeState.enabled ? 'active' : 'paused'),
            }
          : undefined;
      const action = controlActions.record({
        runId: targetRunId,
        botId,
        sessionId,
        kind: 'save_memory',
        targetId: mem.id,
        targetName: mem.text.slice(0, 60),
        summary: entry.created
          ? `Saved memory "${mem.text.slice(0, 60)}"`
          : `Updated memory "${mem.text.slice(0, 60)}"`,
        summaryMeta: {
          op: entry.created ? 'created' : 'updated',
          source: 'auto_review',
          ...(prevText ? { previousText: prevText } : {}),
        },
        ...(beforeSnapshot ? { beforeSnapshot } : {}),
        afterSnapshot: {
          id: mem.id,
          version: mem.version,
          text: mem.text,
          tier: mem.tier ?? 'searchable',
          enabled: mem.enabled,
        },
        afterVersion: mem.version,
      });
      if (!entry.created) {
        deps.memories.linkAutoUpdateControlAction(botId, mem.id, action.id);
      }
    }
  }

  function onAutoSettled(info: { botId: string; entries: AutoSettledMemoryEntry[] }): void {
    const grouped = new Map<string, AutoSettledMemoryEntry[]>();
    for (const entry of info.entries) {
      const sessionId = resolveSourceSessionId(info.botId, entry.sourceRefs);
      if (!sessionId) continue;
      const bucket = grouped.get(sessionId) ?? [];
      bucket.push(entry);
      grouped.set(sessionId, bucket);
    }
    for (const [sessionId, entries] of grouped) {
      if (hasActiveRunInSession(info.botId, sessionId)) {
        const key = `${info.botId}:${sessionId}`;
        const existing = deferredBySession.get(key);
        if (existing) {
          existing.entries.push(...entries);
        } else {
          deferredBySession.set(key, { botId: info.botId, entries: [...entries] });
        }
      } else {
        attachEntriesToSession(info.botId, sessionId, entries);
      }
    }
  }

  function flushSession(botId: string, sessionId: string): void {
    const key = `${botId}:${sessionId}`;
    const pending = deferredBySession.get(key);
    if (!pending) return;
    deferredBySession.delete(key);
    attachEntriesToSession(botId, sessionId, pending.entries);
  }

  function clearBot(botId: string): void {
    for (const [key, value] of deferredBySession) {
      if (value.botId === botId) deferredBySession.delete(key);
    }
  }

  return { onAutoSettled, flushSession, clearBot };
}
