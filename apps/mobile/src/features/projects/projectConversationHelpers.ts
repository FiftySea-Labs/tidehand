import {
  matchesSessionFilter,
  mergeLocalDraftIntoRuntimeState,
  type ConversationRuntimeState,
  type ConversationRuntimeSummary,
  type SessionFilterTab,
} from '@tidehand/composer-kit';
import type { MobileConversationItem } from '../bots/botChatStore';
import type { MobileGroupSession } from '../groups/groupChatStore';
import type { MobileProjectConversationSummary } from './projectClient';

/**
 * Determines whether the currently active conversation is already an empty, live chat session
 * so tapping "New conversation" can notify the user instead of spawning duplicate empty sessions.
 *
 * Archived sessions, non-chat automation/system records, unloaded message pages, and sessions
 * whose metadata is not yet resolved never block creating a fresh chat.
 */
export function isSessionEmptyForCreation(params: {
  sessionId?: string;
  archived?: boolean;
  purpose?: 'chat' | 'schedule' | 'call' | 'channel';
  sessionMetaMissing?: boolean;
  loadedMessageCount?: number;
  knownMessageCount?: number;
  hasActiveRun?: boolean;
  queuedCount?: number;
}): boolean {
  if (params.archived) return false;
  if (params.purpose && params.purpose !== 'chat') return false;
  if (params.hasActiveRun || (params.queuedCount ?? 0) > 0) return false;
  if (!params.sessionId) return true;
  if (params.sessionMetaMissing) return false;
  if (typeof params.loadedMessageCount === 'number') return params.loadedMessageCount === 0;
  if (typeof params.knownMessageCount === 'number') return params.knownMessageCount === 0;
  return false;
}

/**
 * Picks the default active session for a bound project member while skipping archived sessions
 * and automated/system records (`schedule`, `call`, `channel`).
 */
export function resolveDefaultProjectSessionId(
  conversations: readonly MobileProjectConversationSummary[],
  activeEntity: { kind: 'bot' | 'group'; id: string } | null,
): string | undefined {
  if (!activeEntity) return undefined;
  return conversations.find(
    (c) =>
      c.kind === activeEntity.kind &&
      c.entityId === activeEntity.id &&
      !c.archived &&
      (!c.purpose || c.purpose === 'chat'),
  )?.sessionId;
}

/**
 * Picks the next active normal chat session for the same entity after archiving/deleting
 * `removedSessionId`, avoiding a 1-frame flash back to the removed item before refresh resolves.
 */
export function resolveFallbackProjectSessionAfterRemoval(
  conversations: readonly MobileProjectConversationSummary[],
  removed: Pick<MobileProjectConversationSummary, 'sessionId' | 'kind' | 'entityId'>,
): string | undefined {
  return conversations.find(
    (c) =>
      c.sessionId !== removed.sessionId &&
      c.kind === removed.kind &&
      c.entityId === removed.entityId &&
      !c.archived &&
      (!c.purpose || c.purpose === 'chat'),
  )?.sessionId;
}

interface LocalActiveRunLike {
  status?: string;
}

interface LocalActiveGroupRunLike {
  stream?: LocalActiveRunLike;
}

function isAwaitingStatus(status: string | undefined): boolean {
  return status === 'waiting_approval' || status === 'waiting_input';
}

/**
 * Merges locally cached BOT/Group session metadata, active streaming/awaiting state, and
 * queued messages into project conversation summaries so older Hosts (which omit
 * `purpose`/`archived`/`pinned`/`runtimeSummary`) still degrade gracefully on Mobile.
 */
export function enrichProjectConversationsFromLocalStores(
  conversations: readonly MobileProjectConversationSummary[],
  local: {
    conversationsByBot?: Readonly<Record<string, readonly MobileConversationItem[] | undefined>>;
    groupSessionsByChat?: Readonly<Record<string, readonly MobileGroupSession[] | undefined>>;
    activeRunsBySession?: Readonly<Record<string, LocalActiveRunLike | undefined>>;
    activeRunsByGroupSession?: Readonly<Record<string, readonly LocalActiveGroupRunLike[] | undefined>>;
    queuedBySession?: Readonly<Record<string, readonly unknown[] | undefined>>;
  },
): MobileProjectConversationSummary[] {
  return conversations.map((conv) => {
    const botMatch =
      conv.kind === 'bot'
        ? local.conversationsByBot?.[conv.entityId]?.find((item) => item.id === conv.sessionId)
        : undefined;
    const groupMatch =
      conv.kind === 'group'
        ? local.groupSessionsByChat?.[conv.entityId]?.find((item) => item.id === conv.sessionId)
        : undefined;

    const botActiveRun = conv.kind === 'bot' ? local.activeRunsBySession?.[conv.sessionId] : undefined;
    const groupActiveRuns = conv.kind === 'group' ? (local.activeRunsByGroupSession?.[conv.sessionId] ?? []) : [];
    const isLiveRunning = conv.kind === 'bot' ? Boolean(botActiveRun) : groupActiveRuns.length > 0;
    const isLiveAwaiting =
      conv.kind === 'bot'
        ? isAwaitingStatus(botActiveRun?.status)
        : groupActiveRuns.some((entry) => isAwaitingStatus(entry.stream?.status));
    const localQueuedCount = conv.kind === 'bot' ? (local.queuedBySession?.[conv.sessionId]?.length ?? 0) : 0;

    const baseRuntime: ConversationRuntimeSummary | undefined =
      conv.runtimeSummary ?? botMatch?.runtimeSummary ?? groupMatch?.runtimeSummary;

    const mergedQueuedCount = Math.max(baseRuntime?.queuedCount ?? 0, localQueuedCount);
    const mergedPendingAttention = Math.max(baseRuntime?.pendingAttentionCount ?? 0, isLiveAwaiting ? 1 : 0);

    const runtimeSummary: ConversationRuntimeSummary | undefined =
      isLiveRunning || localQueuedCount > 0
        ? {
            state:
              isLiveAwaiting || baseRuntime?.state === 'awaiting'
                ? 'awaiting'
                : isLiveRunning || localQueuedCount > 0
                  ? 'running'
                  : (baseRuntime?.state ?? 'idle'),
            queuedCount: mergedQueuedCount,
            pendingAttentionCount: mergedPendingAttention,
            unreadDone: false,
            hasUnreadMessage: baseRuntime?.hasUnreadMessage ?? false,
            ...(baseRuntime?.contextPercent !== undefined ? { contextPercent: baseRuntime.contextPercent } : {}),
            ...(baseRuntime?.planMode ? { planMode: true } : {}),
            ...(baseRuntime?.pinned || conv.pinned || botMatch?.pinned || groupMatch?.pinned ? { pinned: true } : {}),
          }
        : baseRuntime;

    const purpose = conv.purpose ?? botMatch?.purpose ?? 'chat';
    const archived = conv.archived ?? botMatch?.archived ?? groupMatch?.archived ?? false;
    const pinned = conv.pinned ?? botMatch?.pinned ?? groupMatch?.pinned ?? false;

    return {
      ...conv,
      purpose,
      archived,
      pinned,
      ...(runtimeSummary ? { runtimeSummary } : {}),
    };
  });
}

export function resolveProjectConversationState(
  conv: Pick<MobileProjectConversationSummary, 'sessionId' | 'runtimeSummary'>,
  draftSessionId?: string,
): ConversationRuntimeState {
  return mergeLocalDraftIntoRuntimeState(
    conv.runtimeSummary,
    Boolean(draftSessionId && draftSessionId === conv.sessionId),
  );
}

export interface PartitionedProjectConversations {
  counts: { all: number; active: number; attention: number; archived: number };
  visibleChatConversations: MobileProjectConversationSummary[];
  visibleSystemConversations: MobileProjectConversationSummary[];
  totalSystemCount: number;
  visibleArchivedConversations: MobileProjectConversationSummary[];
}

function matchesSearchQuery(conv: MobileProjectConversationSummary, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  const hay = `${conv.title || conv.sessionId} ${conv.entityName} ${conv.referencedRelPaths.join(' ')}`.toLowerCase();
  return hay.includes(normalizedQuery);
}

function sortProjectConversations(
  items: readonly MobileProjectConversationSummary[],
  prioritizePinned: boolean,
): MobileProjectConversationSummary[] {
  return [...items].sort((a, b) => {
    if (prioritizePinned) {
      const pa = a.pinned ? 1 : 0;
      const pb = b.pinned ? 1 : 0;
      if (pa !== pb) return pb - pa;
    }
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.sessionId.localeCompare(b.sessionId);
  });
}

/**
 * Partitions and filters project conversations with full parity to BOT `SessionSwitcherModal`:
 * - Separates normal chats, non-chat automation/source records (`purpose !== 'chat'`), and archived rows.
 * - Computes `All / Running / Needs you / Archived` counts via `@tidehand/composer-kit` `matchesSessionFilter`.
 * - Supports optional member filter (`entityId`) and text search across title, member name, and referenced files.
 */
export function partitionAndFilterProjectConversations(params: {
  conversations: readonly MobileProjectConversationSummary[];
  filterTab: SessionFilterTab;
  query: string;
  entityFilter?: string;
  draftSessionId?: string;
}): PartitionedProjectConversations {
  const entityFilter = params.entityFilter && params.entityFilter !== 'all' ? params.entityFilter : undefined;
  const scoped = entityFilter ? params.conversations.filter((c) => c.entityId === entityFilter) : params.conversations;

  const chatList = scoped.filter((c) => !c.archived && (!c.purpose || c.purpose === 'chat'));
  const systemList = scoped.filter((c) => !c.archived && Boolean(c.purpose && c.purpose !== 'chat'));
  const archivedList = scoped.filter((c) => Boolean(c.archived));

  let active = 0;
  let attention = 0;
  for (const conv of chatList) {
    const st = resolveProjectConversationState(conv, params.draftSessionId);
    if (matchesSessionFilter({ archived: false, state: st }, 'active')) active += 1;
    if (matchesSessionFilter({ archived: false, state: st }, 'attention')) attention += 1;
  }

  const normalizedQuery = params.query.trim().toLowerCase();

  const filteredChat =
    params.filterTab === 'archived'
      ? []
      : chatList.filter(
          (c) =>
            matchesSessionFilter(
              { archived: false, state: resolveProjectConversationState(c, params.draftSessionId) },
              params.filterTab,
            ) && matchesSearchQuery(c, normalizedQuery),
        );

  const filteredSystem =
    params.filterTab === 'all' ? systemList.filter((c) => matchesSearchQuery(c, normalizedQuery)) : [];

  const filteredArchived =
    params.filterTab === 'archived' ? archivedList.filter((c) => matchesSearchQuery(c, normalizedQuery)) : [];

  return {
    counts: {
      all: chatList.length,
      active,
      attention,
      archived: archivedList.length,
    },
    visibleChatConversations: sortProjectConversations(filteredChat, true),
    visibleSystemConversations: sortProjectConversations(filteredSystem, false),
    totalSystemCount: systemList.length,
    visibleArchivedConversations: sortProjectConversations(filteredArchived, false),
  };
}
