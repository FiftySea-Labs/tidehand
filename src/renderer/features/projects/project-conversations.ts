import {
  matchesSessionFilter,
  mergeLocalDraftIntoRuntimeState,
  type ConversationRuntimeState,
  type SessionFilterTab,
} from '@tidehand/composer-kit';
import { groupSessionsByRecency, type SessionGroup } from '../bots/session-grouping';
import type { ProjectActiveEntity, ProjectConversationSummary } from './live-types';

/**
 * Resolves the single highest-priority 6-state indicator for a project conversation row,
 * merging host-computed runtime status with optional local unsent draft state.
 */
export function resolveProjectConversationState(
  conv: Pick<ProjectConversationSummary, 'sessionId' | 'runtimeSummary'>,
  draftSessionId?: string,
): ConversationRuntimeState {
  return mergeLocalDraftIntoRuntimeState(
    conv.runtimeSummary,
    Boolean(draftSessionId && draftSessionId === conv.sessionId),
  );
}

/**
 * Returns true when a project conversation is already an empty, idle, non-archived normal chat
 * so triggering "New conversation" notifies the user instead of spawning duplicates.
 */
export function isProjectSessionEmptyForCreation(
  conv:
    | Pick<ProjectConversationSummary, 'sessionId' | 'archived' | 'purpose' | 'messageCount' | 'runtimeSummary'>
    | undefined,
): boolean {
  if (!conv) return true;
  if (conv.archived) return false;
  if (conv.purpose && conv.purpose !== 'chat') return false;
  const st = conv.runtimeSummary?.state ?? 'idle';
  if (st === 'running' || st === 'awaiting' || (conv.runtimeSummary?.queuedCount ?? 0) > 0) {
    return false;
  }
  return (conv.messageCount ?? 0) === 0;
}

/**
 * Picks the default active session for a project entity while skipping archived sessions
 * and automated/system records (`schedule`, `call`, `channel`).
 */
export function resolveDefaultProjectSessionId(
  conversations: readonly ProjectConversationSummary[],
  entity: ProjectActiveEntity | undefined,
): string | undefined {
  if (!entity) return undefined;
  return conversations.find(
    (c) => c.kind === entity.kind && c.entityId === entity.id && !c.archived && (!c.purpose || c.purpose === 'chat'),
  )?.sessionId;
}

/**
 * Picks the best fallback session when the currently active session is archived or deleted.
 */
export function resolveFallbackSessionAfterRemoval(
  conversations: readonly ProjectConversationSummary[],
  removedSessionId: string,
  entity: ProjectActiveEntity,
): string | undefined {
  return conversations.find(
    (c) =>
      c.sessionId !== removedSessionId &&
      c.kind === entity.kind &&
      c.entityId === entity.id &&
      !c.archived &&
      (!c.purpose || c.purpose === 'chat'),
  )?.sessionId;
}

export interface PartitionedDesktopProjectConversations {
  counts: { all: number; active: number; attention: number; archived: number };
  pinned: ProjectConversationSummary[];
  recencyGroups: SessionGroup<ProjectConversationSummary>[];
  systemRecords: ProjectConversationSummary[];
  archivedGroups: SessionGroup<ProjectConversationSummary>[];
  removableEmpty: ProjectConversationSummary[];
  navigableIds: string[];
}

function normalizePathKey(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
}

function matchesLocalFallbackQuery(conv: ProjectConversationSummary, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  if (conv.matchedSnippet) return true;
  const hay = `${conv.title} ${conv.entityName} ${conv.referencedRelPaths.join(' ')}`.toLowerCase();
  return hay.includes(normalizedQuery);
}

/**
 * Partitions and filters project conversations for the Desktop Left Rail with 1:1 semantics
 * to BOT `SessionPopover` (4-way status filter, Pinned group, Today / Previous 7 days / Earlier
 * recency buckets, collapsible Automation & source records, plus Project member & file scoping).
 */
export function partitionProjectConversations(params: {
  conversations: readonly ProjectConversationSummary[];
  filterTab: SessionFilterTab;
  entityFilter?: string;
  fileRelPathFilter?: string;
  localQuery?: string;
  activeSessionId?: string;
  draftSessionId?: string;
  showSystemExpanded?: boolean;
  hideRedundantEmpty?: boolean;
  nowMs?: number;
}): PartitionedDesktopProjectConversations {
  const entityFilter = params.entityFilter && params.entityFilter !== 'all' ? params.entityFilter : undefined;
  const fileKey = params.fileRelPathFilter ? normalizePathKey(params.fileRelPathFilter) : '';
  const localQuery = params.localQuery?.trim().toLowerCase() ?? '';
  const nowMs = params.nowMs ?? Date.now();

  const scoped = params.conversations.filter((c) => {
    if (entityFilter && c.entityId !== entityFilter) return false;
    if (fileKey && !c.referencedRelPaths.some((p) => normalizePathKey(p) === fileKey)) return false;
    if (localQuery && !matchesLocalFallbackQuery(c, localQuery)) return false;
    return true;
  });

  const activeChats = scoped.filter((c) => !c.archived && (!c.purpose || c.purpose === 'chat'));
  const systemAll = scoped
    .filter((c) => !c.archived && Boolean(c.purpose && c.purpose !== 'chat'))
    .sort((a, b) => b.updatedAt - a.updatedAt || a.sessionId.localeCompare(b.sessionId));
  const archivedAll = scoped
    .filter((c) => Boolean(c.archived))
    .sort((a, b) => b.updatedAt - a.updatedAt || a.sessionId.localeCompare(b.sessionId));

  let active = 0;
  let attention = 0;
  for (const conv of activeChats) {
    const st = resolveProjectConversationState(conv, params.draftSessionId);
    if (matchesSessionFilter({ archived: false, state: st }, 'active')) active += 1;
    if (matchesSessionFilter({ archived: false, state: st }, 'attention')) attention += 1;
  }

  // Identify redundant idle, unpinned, 0-message chat sessions eligible for one-click cleanup.
  // Keep at most one active empty session (or the newest empty session if none is active) when
  // cleaning up so the user never loses the live thread they are currently viewing.
  const emptyCandidates = activeChats
    .filter((c) => !c.pinned && isProjectSessionEmptyForCreation(c))
    .sort((a, b) => b.updatedAt - a.updatedAt || a.sessionId.localeCompare(b.sessionId));
  const protectedEmptyId =
    (params.activeSessionId && emptyCandidates.some((c) => c.sessionId === params.activeSessionId)
      ? params.activeSessionId
      : emptyCandidates[0]?.sessionId) ?? undefined;
  const removableEmpty = emptyCandidates.filter((c) => c.sessionId !== protectedEmptyId);

  const counts = {
    all: activeChats.length - (params.hideRedundantEmpty ? removableEmpty.length : 0),
    active,
    attention,
    archived: archivedAll.length,
  };

  if (params.filterTab === 'archived') {
    const archivedGroups = groupSessionsByRecency(archivedAll, nowMs);
    return {
      counts,
      pinned: [],
      recencyGroups: [],
      systemRecords: [],
      archivedGroups,
      removableEmpty,
      navigableIds: archivedGroups.flatMap((g) => g.items.map((c) => c.sessionId)),
    };
  }

  const filteredChats = activeChats.filter((c) =>
    matchesSessionFilter(
      { archived: false, state: resolveProjectConversationState(c, params.draftSessionId) },
      params.filterTab,
    ),
  );

  const pinned = filteredChats
    .filter((c) => c.pinned)
    .sort((a, b) => b.updatedAt - a.updatedAt || a.sessionId.localeCompare(b.sessionId));
  const removableEmptyIds = params.hideRedundantEmpty ? new Set(removableEmpty.map((c) => c.sessionId)) : undefined;
  const unpinned = filteredChats
    .filter((c) => !c.pinned && !removableEmptyIds?.has(c.sessionId))
    .sort((a, b) => b.updatedAt - a.updatedAt || a.sessionId.localeCompare(b.sessionId));
  const recencyGroups = groupSessionsByRecency(unpinned, nowMs);
  const systemRecords = params.filterTab === 'all' ? systemAll : [];

  const navigableIds = [
    ...pinned.map((c) => c.sessionId),
    ...recencyGroups.flatMap((g) => g.items.map((c) => c.sessionId)),
    ...(params.showSystemExpanded ? systemRecords.map((c) => c.sessionId) : []),
  ];

  return {
    counts,
    pinned,
    recencyGroups,
    systemRecords,
    archivedGroups: [],
    removableEmpty,
    navigableIds,
  };
}

/**
 * Generates a safe, readable Markdown filename for saving a project conversation transcript
 * directly into the project folder (e.g. `2026-12-20-etf-valuation.md`).
 * Strips path separators and consecutive dots (`..`) so host `createProjectEntry` validation
 * never rejects titles containing ellipses (`...`).
 */
export function buildProjectConversationNoteFileName(title: string, now = new Date(), uniqueSuffix?: string): string {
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

/**
 * Resolves a BOT session's optimistic concurrency version, falling back to `conversations.list`
 * when connected to an older remote host that omits `version` on `ProjectConversationSummary`.
 */
export async function resolveBotSessionVersion(params: {
  botId: string;
  sessionId: string;
  projectId?: string;
  knownVersion?: number;
  invokeFn: <T>(action: string, input: Record<string, unknown>) => Promise<T>;
}): Promise<number | undefined> {
  if (typeof params.knownVersion === 'number') return params.knownVersion;
  const list = await params.invokeFn<Array<{ id: string; version?: number }>>('conversations.list', {
    botId: params.botId,
    includeArchived: true,
    ...(params.projectId ? { activeProjectId: params.projectId } : {}),
  });
  return list.find((s) => s.id === params.sessionId)?.version;
}
