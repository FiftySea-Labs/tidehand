import { isActiveRunStatus } from '@tidehand/remote-protocol';
import { formatCronHuman, formatScheduleHuman, type ScheduleSummaryInput, type SupportedLocale } from '@tidehand/i18n';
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
    const live = (entry: LocalActiveRunLike | undefined) => isActiveRunStatus(entry?.status);
    const isLiveRunning =
      conv.kind === 'bot'
        ? Boolean(botActiveRun && live(botActiveRun))
        : groupActiveRuns.some((entry) => live(entry.stream));
    const baseRuntime: ConversationRuntimeSummary | undefined =
      conv.runtimeSummary ?? botMatch?.runtimeSummary ?? groupMatch?.runtimeSummary;

    const isLiveWaitingInput =
      conv.kind === 'bot'
        ? botActiveRun?.status === 'waiting_input'
        : groupActiveRuns.some((entry) => entry.stream?.status === 'waiting_input');
    const isLiveWaitingApproval =
      conv.kind === 'bot'
        ? botActiveRun?.status === 'waiting_approval'
        : groupActiveRuns.some((entry) => entry.stream?.status === 'waiting_approval');
    // Only promote live `waiting_approval` to `awaiting` when the host-scoped `baseRuntime`
    // confirms actionable attention (or when `baseRuntime` is absent on offline/legacy hosts),
    // so delegated read-only approvals never overwrite the server's zeroed badge count.
    const isLiveAwaiting =
      isLiveWaitingInput ||
      (isLiveWaitingApproval &&
        (baseRuntime === undefined ||
          baseRuntime.state === 'awaiting' ||
          (baseRuntime.pendingAttentionCount ?? 0) > 0));
    const localQueuedCount = conv.kind === 'bot' ? (local.queuedBySession?.[conv.sessionId]?.length ?? 0) : 0;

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
  removableEmptyConversations: MobileProjectConversationSummary[];
}

function normalizePathKey(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
}

function matchesSearchQuery(conv: MobileProjectConversationSummary, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  if (conv.matchedSnippet) return true;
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
 * Partitions and filters project conversations with full parity to BOT `SessionSwitcherModal`
 * and Desktop `ProjectConversationsPanel`:
 * - Separates normal chats, non-chat automation/source records (`purpose !== 'chat'`), and archived rows.
 * - Computes `All / Running / Needs you / Archived` counts via `@tidehand/composer-kit` `matchesSessionFilter`.
 * - Supports optional member filter (`entityId`), current-file filter (`fileRelPathFilter`),
 *   text search, and redundant empty-chat detection.
 */
export function partitionAndFilterProjectConversations(params: {
  conversations: readonly MobileProjectConversationSummary[];
  filterTab: SessionFilterTab;
  query: string;
  entityFilter?: string;
  fileRelPathFilter?: string;
  activeSessionId?: string;
  draftSessionId?: string;
}): PartitionedProjectConversations {
  const entityFilter = params.entityFilter && params.entityFilter !== 'all' ? params.entityFilter : undefined;
  const fileKey = params.fileRelPathFilter ? normalizePathKey(params.fileRelPathFilter) : '';
  const scoped = params.conversations.filter((c) => {
    if (entityFilter && c.entityId !== entityFilter) return false;
    if (fileKey && !c.referencedRelPaths.some((p) => normalizePathKey(p) === fileKey)) return false;
    return true;
  });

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

  // Redundant idle, unpinned, 0-message chat sessions eligible for one-tap cleanup (protecting active/newest empty).
  const emptyCandidates = chatList
    .filter(
      (c) =>
        !c.pinned &&
        isSessionEmptyForCreation({
          sessionId: c.sessionId,
          archived: c.archived,
          purpose: c.purpose,
          knownMessageCount: c.messageCount,
          hasActiveRun: c.runtimeSummary?.state === 'running' || c.runtimeSummary?.state === 'awaiting',
          queuedCount: c.runtimeSummary?.queuedCount ?? 0,
        }),
    )
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.sessionId.localeCompare(b.sessionId));
  const protectedEmptyId =
    (params.activeSessionId && emptyCandidates.some((c) => c.sessionId === params.activeSessionId)
      ? params.activeSessionId
      : emptyCandidates[0]?.sessionId) ?? undefined;
  const removableEmptyConversations = emptyCandidates.filter((c) => c.sessionId !== protectedEmptyId);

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
    removableEmptyConversations,
  };
}

export type MobileConversationBucketKey = 'pinned' | 'today' | 'last7Days' | 'earlier';

export type MobileConversationListRow =
  | { kind: 'header'; key: string; bucket: MobileConversationBucketKey }
  | { kind: 'item'; key: string; conv: MobileProjectConversationSummary; isFirstInGroup: boolean };

const MS_PER_DAY = 86_400_000;
const JUST_NOW_MS = 5 * 60_000;

function startOfLocalDay(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

export function formatCompactMobileConvTime(
  updatedAt: number,
  nowMs: number,
  labels: { justNow: string; yesterday: string },
): string {
  if (!updatedAt) return '';
  const diff = nowMs - updatedAt;
  if (diff >= 0 && diff < JUST_NOW_MS) return labels.justNow;
  const todayStart = startOfLocalDay(nowMs);
  const yesterdayStart = todayStart - MS_PER_DAY;
  const target = new Date(updatedAt);
  const pad2 = (n: number) => String(n).padStart(2, '0');
  if (updatedAt >= todayStart) return `${pad2(target.getHours())}:${pad2(target.getMinutes())}`;
  if (updatedAt >= yesterdayStart) return labels.yesterday;
  const nowDate = new Date(nowMs);
  const md = `${pad2(target.getMonth() + 1)}/${pad2(target.getDate())}`;
  return target.getFullYear() === nowDate.getFullYear() ? md : `${target.getFullYear()}/${md}`;
}

export function buildMobileConversationRows(
  items: readonly MobileProjectConversationSummary[],
  filterTab: SessionFilterTab,
  nowMs = Date.now(),
): MobileConversationListRow[] {
  const rows: MobileConversationListRow[] = [];
  const todayStart = startOfLocalDay(nowMs);
  const weekStart = todayStart - 6 * MS_PER_DAY;

  const pinned: MobileProjectConversationSummary[] = [];
  const today: MobileProjectConversationSummary[] = [];
  const last7Days: MobileProjectConversationSummary[] = [];
  const earlier: MobileProjectConversationSummary[] = [];

  for (const item of items) {
    if (filterTab !== 'archived' && item.pinned) {
      pinned.push(item);
    } else if (item.updatedAt >= todayStart) {
      today.push(item);
    } else if (item.updatedAt >= weekStart) {
      last7Days.push(item);
    } else {
      earlier.push(item);
    }
  }

  const pushGroup = (bucket: MobileConversationBucketKey, group: MobileProjectConversationSummary[]) => {
    if (group.length === 0) return;
    rows.push({ kind: 'header', key: `hdr:${bucket}`, bucket });
    for (let i = 0; i < group.length; i++) {
      rows.push({ kind: 'item', key: group[i]!.sessionId, conv: group[i]!, isFirstInGroup: i === 0 });
    }
  };

  pushGroup('pinned', pinned);
  pushGroup('today', today);
  pushGroup('last7Days', last7Days);
  pushGroup('earlier', earlier);
  return rows;
}

/**
 * Generates a safe Markdown filename for saving a conversation directly into the project folder,
 * stripping path separators and consecutive dots (`..`) so host validation never rejects ellipses.
 */
export function buildMobileProjectNoteFileName(title: string, now = new Date(), uniqueSuffix?: string): string {
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const cleaned = title
    .trim()
    .replace(/[\\/:*?"<>|#%]+/g, ' ')
    .replace(/\.{2,}/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 48)
    .replace(/^[.-]+|[.-]+$/g, '');
  const stem = cleaned || 'conversation';
  const suffix = uniqueSuffix ? `-${uniqueSuffix.replace(/[^a-zA-Z0-9_-]/g, '')}` : '';
  return `${yyyy}-${mm}-${dd}-${stem}${suffix}.md`;
}

const STRICT_FIVE_FIELD_CRON_RE =
  /^\s*(?:[\d*/,-]+)\s+(?:[\d*/,-]+)\s+(?:[\d*/,-]+)\s+(?:[\d*/,-]+)\s+(?:[\d*/,-]+)\s*$/;

/**
 * Formats a project schedule or watcher cadence cleanly for Mobile UI:
 * - Watchers always return their raw path/glob label untouched (never misclassified as Cron).
 * - Schedules prefer structured `formatScheduleHuman` from the matched global rule.
 * - Fallback to `formatCronHuman` only when `rhythmLabel` is a strict 5-field cron expression.
 */
export function formatProjectAutomationCadence(
  item: { id: string; kind: 'schedule' | 'watcher'; rhythmLabel: string },
  globalSchedules: readonly ({ id: string } & ScheduleSummaryInput)[] | undefined,
  locale: SupportedLocale,
): string {
  if (item.kind === 'watcher') return item.rhythmLabel;
  const matched = globalSchedules?.find((s) => s.id === item.id);
  if (matched) {
    const formatted = formatScheduleHuman(matched, locale);
    if (formatted && formatted !== '—') return formatted;
  }
  if (STRICT_FIVE_FIELD_CRON_RE.test(item.rhythmLabel)) {
    return formatCronHuman(item.rhythmLabel, locale);
  }
  return item.rhythmLabel;
}
