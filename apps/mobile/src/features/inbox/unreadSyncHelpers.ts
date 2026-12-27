import type { ConversationRuntimeSummary } from '@tidehand/composer-kit';
import {
  computeUnifiedInboxCounts,
  type UnifiedInboxItem,
  type UnifiedInboxSnapshot,
  type UnreadConversationItem,
} from '@tidehand/remote-protocol';
import type { MobileBotSummary, MobileConversationItem } from '../bots/botChatStore';
import type { MobileGroupChat, MobileGroupSession } from '../groups/groupChatStore';

export type UnreadEntityKind = 'bot' | 'group';

/**
 * Returns true when a BOT or Group Chat session currently holds an unread assistant/bot
 * reply for the signed-in principal, even if another run is actively executing.
 */
export function hasUnreadSessionReply(
  session:
    | {
        runtimeSummary?: Partial<Pick<ConversationRuntimeSummary, 'unreadDone' | 'hasUnreadMessage'>>;
        lastAssistantMessageAt?: number;
        lastBotMessageAt?: number;
        lastReadAt?: number;
      }
    | undefined,
): boolean {
  if (!session) return false;
  if (typeof session.runtimeSummary?.hasUnreadMessage === 'boolean') {
    return session.runtimeSummary.hasUnreadMessage;
  }
  if (session.runtimeSummary?.unreadDone) {
    return true;
  }
  const latestReplyAt =
    typeof session.lastAssistantMessageAt === 'number'
      ? session.lastAssistantMessageAt
      : typeof session.lastBotMessageAt === 'number'
        ? session.lastBotMessageAt
        : undefined;
  if (typeof latestReplyAt === 'number' && latestReplyAt > 0) {
    return typeof session.lastReadAt !== 'number' || latestReplyAt > session.lastReadAt;
  }
  return false;
}

/**
 * Returns true when a BOT or Group Chat session should automatically invoke `markRead`
 * upon being viewed in the foreground: either it holds an unread assistant/bot reply
 * OR an unacknowledged recent run error (`runtimeSummary.state === 'error'`).
 */
export function shouldAutoMarkSessionRead(
  session:
    | {
        runtimeSummary?: Partial<Pick<ConversationRuntimeSummary, 'state' | 'unreadDone' | 'hasUnreadMessage'>>;
        lastAssistantMessageAt?: number;
        lastBotMessageAt?: number;
        lastReadAt?: number;
      }
    | undefined,
): boolean {
  if (!session) return false;
  if (session.runtimeSummary?.state === 'error') {
    return true;
  }
  return hasUnreadSessionReply(session);
}

/**
 * Computes the strict local visible read watermark for optimistic/offline `markRead`
 * WITHOUT using `Date.now()` or `inboxSnapshot.generatedAt`.
 *
 * Uses only timestamps of content already known/visible on this device:
 * - session's `lastAssistantMessageAt` / `lastBotMessageAt`
 * - matching Unified Inbox unread entry's `lastMessageAt`
 * - latest server-confirmed cached message `createdAt` (excluding local pending/outbox/streaming rows)
 * - session's existing `lastReadAt`
 *
 * Returns `0` when no visible timestamp is known locally so callers never enqueue
 * a synthetic `Date.now()` watermark that would hide newer replies that arrived while offline.
 */
export function computeLocalVisibleReadWatermark(params: {
  entityKind: UnreadEntityKind;
  entityId: string;
  sessionId: string;
  session?: {
    lastAssistantMessageAt?: number;
    lastBotMessageAt?: number;
    lastReadAt?: number;
    runtimeSummary?: Pick<ConversationRuntimeSummary, 'lastErrorAt'>;
  };
  inboxSnapshot?: UnifiedInboxSnapshot | null;
  cachedMessages?: readonly {
    createdAt?: number;
    pending?: boolean;
    outboxEntryId?: string;
    streaming?: boolean;
  }[];
}): number {
  let maxTs = 0;
  const take = (ts: number | undefined): void => {
    if (typeof ts === 'number' && Number.isFinite(ts) && ts > maxTs) {
      maxTs = ts;
    }
  };

  take(params.session?.lastAssistantMessageAt);
  take(params.session?.lastBotMessageAt);
  take(params.session?.lastReadAt);
  take(params.session?.runtimeSummary?.lastErrorAt);

  if (params.inboxSnapshot?.unreadConversations) {
    for (const entry of params.inboxSnapshot.unreadConversations) {
      if (
        entry.entityKind === params.entityKind &&
        entry.entityId === params.entityId &&
        entry.sessionId === params.sessionId
      ) {
        take(entry.lastMessageAt);
      }
    }
  }

  if (Array.isArray(params.cachedMessages)) {
    for (const msg of params.cachedMessages) {
      if (msg.pending || msg.outboxEntryId || msg.streaming) continue;
      take(msg.createdAt);
    }
  }

  return maxTs;
}

/**
 * Extracts a clock-skew-safe read watermark from a host `markRead` session response,
 * combining the host's persisted `lastReadAt` / `readByPrincipal` timestamps with
 * fallback watermarks (e.g. `snapshot.generatedAt`, latest message timestamp, and local clock).
 */
export function extractAuthoritativeReadWatermark(
  hostSession:
    | {
        lastReadAt?: number;
        readByPrincipal?: Record<string, number>;
      }
    | null
    | undefined,
  ...fallbacks: Array<number | undefined>
): number {
  let maxTs = Date.now();
  if (hostSession && typeof hostSession === 'object') {
    if (typeof hostSession.lastReadAt === 'number' && Number.isFinite(hostSession.lastReadAt)) {
      maxTs = Math.max(maxTs, hostSession.lastReadAt);
    }
    if (hostSession.readByPrincipal && typeof hostSession.readByPrincipal === 'object') {
      for (const ts of Object.values(hostSession.readByPrincipal)) {
        if (typeof ts === 'number' && Number.isFinite(ts)) {
          maxTs = Math.max(maxTs, ts);
        }
      }
    }
  }
  for (const fb of fallbacks) {
    if (typeof fb === 'number' && Number.isFinite(fb)) {
      maxTs = Math.max(maxTs, fb);
    }
  }
  return maxTs;
}

/**
 * Finds the most recently active unread session for a BOT or Group Chat from the
 * authoritative Unified Inbox unread list so tapping an entity navigates directly
 * to its unread session instead of being shadowed by a read pinned session.
 */
export function findPreferredUnreadSessionId(
  unreadConversations: readonly UnreadConversationItem[] | undefined,
  entityKind: UnreadEntityKind,
  entityId: string,
): string | undefined {
  if (!Array.isArray(unreadConversations) || unreadConversations.length === 0 || !entityId) {
    return undefined;
  }
  let best: UnreadConversationItem | undefined;
  for (const entry of unreadConversations) {
    if (entry.entityKind !== entityKind || entry.entityId !== entityId || !entry.sessionId) continue;
    if (!best || entry.lastMessageAt > best.lastMessageAt) {
      best = entry;
    }
  }
  return best?.sessionId;
}

/**
 * Reconciles `bots[i].unreadCount` and `groupChats[i].unreadCount` directly from an
 * authoritative `UnifiedInboxSnapshot.unreadConversations` list while preserving
 * array and item references whenever counts already match.
 */
export function reconcileRosterUnreadFromInbox(params: {
  bots: readonly MobileBotSummary[];
  groupChats: readonly MobileGroupChat[];
  unreadConversations: readonly UnreadConversationItem[];
}): {
  bots: MobileBotSummary[];
  groupChats: MobileGroupChat[];
  botsChanged: boolean;
  groupChatsChanged: boolean;
} {
  const botCounts = new Map<string, number>();
  const groupCounts = new Map<string, number>();
  for (const entry of params.unreadConversations) {
    if (entry.entityKind === 'bot' && entry.entityId) {
      botCounts.set(entry.entityId, (botCounts.get(entry.entityId) ?? 0) + 1);
    } else if (entry.entityKind === 'group' && entry.entityId) {
      groupCounts.set(entry.entityId, (groupCounts.get(entry.entityId) ?? 0) + 1);
    }
  }

  let botsChanged = false;
  const nextBots = params.bots.map((bot) => {
    const nextUnread = botCounts.get(bot.id) ?? 0;
    const prevUnread = typeof bot.unreadCount === 'number' ? bot.unreadCount : 0;
    if (prevUnread === nextUnread) return bot;
    botsChanged = true;
    return { ...bot, unreadCount: nextUnread };
  });

  let groupChatsChanged = false;
  const nextGroupChats = params.groupChats.map((gc) => {
    const nextUnread = groupCounts.get(gc.id) ?? 0;
    const prevUnread = typeof gc.unreadCount === 'number' ? gc.unreadCount : 0;
    if (prevUnread === nextUnread) return gc;
    groupChatsChanged = true;
    return { ...gc, unreadCount: nextUnread };
  });

  return {
    bots: botsChanged ? nextBots : (params.bots as MobileBotSummary[]),
    groupChats: groupChatsChanged ? nextGroupChats : (params.groupChats as MobileGroupChat[]),
    botsChanged,
    groupChatsChanged,
  };
}

function isPureInformationalProactiveBlockForSession(
  item: UnifiedInboxItem,
  botId: string,
  sessionId: string,
  readAtMs: number,
): boolean {
  if (item.kind !== 'proactive_feedback' || item.payload?.subkind !== 'feedback_block') return false;
  if (item.entity.kind !== 'bot' || item.entity.id !== botId || item.entity.sessionId !== sessionId) return false;
  const block = item.payload?.block as { actions?: unknown } | undefined;
  if (Array.isArray(block?.actions) && block.actions.length > 0) return false;
  return item.createdAt <= readAtMs;
}

/**
 * Optimistically removes a newly read session from an active host's `UnifiedInboxSnapshot`
 * (including any pure informational `proactive_feedback` reminders for that BOT session)
 * and recomputes the snapshot's counts.
 */
export function applyOptimisticSessionReadToInbox(params: {
  snapshot: UnifiedInboxSnapshot | null;
  entityKind: UnreadEntityKind;
  entityId: string;
  sessionId: string;
  readAtMs?: number;
}): { snapshot: UnifiedInboxSnapshot | null; changed: boolean } {
  const { snapshot, entityKind, entityId, sessionId } = params;
  if (!snapshot) return { snapshot: null, changed: false };
  const readAtMs = params.readAtMs ?? Date.now();

  const nextUnread = snapshot.unreadConversations.filter(
    (entry) => !(entry.entityKind === entityKind && entry.entityId === entityId && entry.sessionId === sessionId),
  );
  const nextItems =
    entityKind === 'bot'
      ? snapshot.items.filter(
          (item) => !isPureInformationalProactiveBlockForSession(item, entityId, sessionId, readAtMs),
        )
      : snapshot.items;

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
 * Computes the optimistic remaining `unreadCount` for a single BOT or Group Chat
 * after marking `sessionId` read. Prefers authoritative `UnifiedInboxSnapshot` counts
 * when available, falling back to local session runtime summaries or a safe decrement.
 */
export function computeNextEntityUnreadCountAfterRead(params: {
  entityKind: UnreadEntityKind;
  entityId: string;
  sessionId: string;
  currentUnreadCount: number | undefined;
  nextInboxSnapshot: UnifiedInboxSnapshot | null;
  entitySessions?: readonly Pick<MobileConversationItem | MobileGroupSession, 'id' | 'archived' | 'runtimeSummary'>[];
}): number {
  const { entityKind, entityId, sessionId, currentUnreadCount, nextInboxSnapshot, entitySessions } = params;
  if (nextInboxSnapshot) {
    let remaining = 0;
    for (const entry of nextInboxSnapshot.unreadConversations) {
      if (entry.entityKind === entityKind && entry.entityId === entityId && entry.sessionId !== sessionId) {
        remaining += 1;
      }
    }
    return remaining;
  }
  if (Array.isArray(entitySessions) && entitySessions.length > 0) {
    let remaining = 0;
    for (const sess of entitySessions) {
      if (sess.archived || sess.id === sessionId) continue;
      if (hasUnreadSessionReply(sess)) remaining += 1;
    }
    return remaining;
  }
  return Math.max(0, (typeof currentUnreadCount === 'number' ? currentUnreadCount : 0) - 1);
}

/**
 * Reconciles active-host BOT and Group Chat React states from an authoritative
 * `UnifiedInboxSnapshot` without extra RPCs and without re-rendering when unchanged.
 */
export function applyInboxUnreadToRosterSetters(params: {
  targetHostId: string;
  activeHostId: string | undefined;
  snapshot: UnifiedInboxSnapshot | null;
  setBots: (updater: (prev: MobileBotSummary[]) => MobileBotSummary[]) => void;
  setGroupChats: (updater: (prev: MobileGroupChat[]) => MobileGroupChat[]) => void;
}): void {
  const { targetHostId, activeHostId, snapshot, setBots, setGroupChats } = params;
  if (!snapshot || !Array.isArray(snapshot.unreadConversations) || targetHostId !== activeHostId) return;
  const unread = snapshot.unreadConversations;
  setBots((prev) => {
    const res = reconcileRosterUnreadFromInbox({ bots: prev, groupChats: [], unreadConversations: unread });
    return res.botsChanged ? res.bots : prev;
  });
  setGroupChats((prev) => {
    const res = reconcileRosterUnreadFromInbox({ bots: [], groupChats: prev, unreadConversations: unread });
    return res.groupChatsChanged ? res.groupChats : prev;
  });
}
