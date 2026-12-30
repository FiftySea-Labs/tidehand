/**
 * Pure domain helpers shared across Desktop and Mobile for the unified Sessions Hub:
 * four-zone partitioning (Needs you -> Pinned -> Recent -> Workspaces/Entities/Timeline),
 * smart automation noise suppression, inline search matching, and preview/model formatting.
 */

import type { ConversationRuntimeState, ConversationRuntimeSummary } from './session-status';

export type SessionHubStatusFilter = 'active' | 'running' | 'attention' | 'archived' | 'all';
export type SessionHubGroupBy = 'workspace' | 'entity' | 'timeline';
export type SessionHubDensity = 'comfortable' | 'compact';

export interface SessionHubItemLike {
  activeRunId?: string;
  sessionId: string;
  kind: 'bot' | 'group';
  entityId: string;
  entityName: string;
  entityAvatarColor?: string;
  entityAvatar?: Record<string, unknown>;
  projectId?: string;
  projectName?: string;
  title: string;
  titleSource?: string;
  titleNaming?: boolean;
  purpose: 'chat' | 'schedule' | 'call' | 'channel';
  pinned: boolean;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
  lastMessagePreview?: string;
  lastMessageRole?: 'user' | 'assistant';
  turnCount: number;
  modelLabel?: string;
  reasoningEffort?: string;
  gitBranch?: string;
  version?: number;
  runtimeSummary: ConversationRuntimeSummary;
}

export interface SessionHubWorkspaceLike {
  id: string;
  kind: 'unscoped_bots' | 'project';
  name: string;
  sessionCount: number;
  activeBranches?: string[];
  defaultEntityKind?: 'bot' | 'group';
  defaultEntityId?: string;
}

export interface SessionHubGroupBucket<T extends SessionHubItemLike = SessionHubItemLike> {
  id: string;
  kind: 'unscoped_bots' | 'project' | 'bot' | 'group' | 'today' | 'week' | 'earlier';
  name: string;
  items: T[];
  activeBranches?: string[];
  defaultEntityKind?: 'bot' | 'group';
  defaultEntityId?: string;
  entityAvatarColor?: string;
  entityAvatar?: Record<string, unknown>;
}

export const DEFAULT_RECENT_SESSIONS_LIMIT = 5;
export const EXPANDED_RECENT_SESSIONS_LIMIT = 20;

export interface PartitionSessionsOptions {
  statusFilter?: SessionHubStatusFilter;
  groupBy?: SessionHubGroupBy;
  includeAutomation?: boolean;
  query?: string;
  recentLimit?: number;
  /** Optional `kind:entityId:sessionId` key of the active session to guarantee visibility inside Recent when collapsed to the default cap. */
  selectedSessionKey?: string;
  nowMs?: number;
}

export interface PartitionedSessionsResult<T extends SessionHubItemLike = SessionHubItemLike> {
  needsAttention: T[];
  pinned: T[];
  recent: T[];
  recentTotal: number;
  hasMoreRecent: boolean;
  groups: SessionHubGroupBucket<T>[];
  filteredTotal: number;
}

export interface SessionCardTimeLabels {
  justNow: string;
  yesterday: string;
}

export interface SessionCardSnippetLabels {
  youPrefix: string;
  sentNoReply: string;
  generatingReply: string;
  waitingForYou: string;
  formattedError?: string;
}

export interface SessionCardSnippetResult {
  text: string;
  tone: 'normal' | 'muted' | 'error';
}

const MAX_PREVIEW_CHARS = 160;
const DAY_MS = 86_400_000;
const JUST_NOW_MS = 5 * 60_000;

export function isAutomationSession(item: Pick<SessionHubItemLike, 'purpose'>): boolean {
  return item.purpose === 'schedule' || item.purpose === 'call' || item.purpose === 'channel';
}

export function isSessionNeedsAttention(item: Pick<SessionHubItemLike, 'archived' | 'runtimeSummary'>): boolean {
  if (item.archived) return false;
  const state = item.runtimeSummary?.state ?? 'idle';
  return state === 'awaiting' || state === 'error' || state === 'unread_done';
}

export function isSessionRunning(item: Pick<SessionHubItemLike, 'archived' | 'runtimeSummary'>): boolean {
  if (item.archived) return false;
  const state = item.runtimeSummary?.state ?? 'idle';
  return state === 'running' || state === 'awaiting';
}

const ATTENTION_STATE_RANK: Readonly<Record<ConversationRuntimeState, number>> = {
  awaiting: 5,
  error: 4,
  unread_done: 3,
  running: 2,
  draft: 1,
  idle: 0,
};

export function compareSessionsByAttention(a: SessionHubItemLike, b: SessionHubItemLike): number {
  const rankDiff =
    (ATTENTION_STATE_RANK[b.runtimeSummary?.state ?? 'idle'] ?? 0) -
    (ATTENTION_STATE_RANK[a.runtimeSummary?.state ?? 'idle'] ?? 0);
  if (rankDiff !== 0) return rankDiff;
  return b.updatedAt - a.updatedAt;
}

export function compareSessionsByRecent(a: SessionHubItemLike, b: SessionHubItemLike): number {
  return b.updatedAt - a.updatedAt;
}

/**
 * Cleans raw message text into a calm, single-paragraph snippet safe for compact session cards.
 */
export function sanitizeSessionPreviewText(raw: string | undefined | null, maxChars = MAX_PREVIEW_CHARS): string {
  if (!raw) return '';
  const stripped = raw
    .replace(/```[\s\S]*?```/g, ' [code] ')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/(^|\n)\s*(?:#{1,6}\s+|>\s*)/g, '$1')
    .replace(/[`*_~]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!stripped) return '';
  if (stripped.length <= maxChars) return stripped;
  return `${stripped.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

const RAW_OPAQUE_MODEL_ID_RE =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?:pool|accounts)-[0-9a-f]{16,})$/i;

/**
 * Normalizes a raw model display label, discarding opaque UUIDs or internal pool IDs
 * that may arrive from older remote hosts or deleted routes.
 */
export function normalizeSessionModelLabel(modelLabel?: string | null): string | undefined {
  const model = modelLabel?.trim();
  if (!model || RAW_OPAQUE_MODEL_ID_RE.test(model)) return undefined;
  return model;
}

/**
 * Formats an optional model display name + reasoning effort into a compact pill label
 * such as `Gemini 4 Neon · high`.
 */
export function formatSessionModelBadge(
  modelLabel?: string | null,
  reasoningEffort?: string | null,
): string | undefined {
  const model = normalizeSessionModelLabel(modelLabel);
  if (!model) return undefined;
  const effort = reasoningEffort?.trim();
  if (!effort || effort === 'none' || effort === 'off' || effort === 'default') {
    return model;
  }
  return `${model} · ${effort}`;
}

/**
 * Formats a compact, unified cross-platform timestamp for session cards:
 * - Invalid / non-positive timestamp: empty string
 * - < 5 min: localized `justNow` label
 * - < 60 min: `Xm`
 * - < 24 hours: `Xh`
 * - Yesterday (local calendar day): localized `yesterday` label
 * - < 30 local calendar days: `Xd` (at least `2d`)
 * - Same calendar year: `M/D`
 * - Earlier years: `YYYY/M/D`
 */
export function formatSessionCardTime(updatedAt: number, nowMs: number, labels: SessionCardTimeLabels): string {
  if (!Number.isFinite(updatedAt) || updatedAt <= 0 || !Number.isFinite(nowMs)) return '';
  const diffMs = Math.max(0, nowMs - updatedAt);
  if (diffMs < JUST_NOW_MS) return labels.justNow;
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;

  const now = new Date(nowMs);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfYesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime();
  if (updatedAt >= startOfYesterday) return labels.yesterday;

  const target = new Date(updatedAt);
  const startOfTarget = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime();
  const calendarDays = Math.max(2, Math.round((startOfToday - startOfTarget) / DAY_MS));
  if (calendarDays < 30) return `${calendarDays}d`;

  const monthDay = `${target.getMonth() + 1}/${target.getDate()}`;
  if (target.getFullYear() === now.getFullYear()) return monthDay;
  return `${target.getFullYear()}/${monthDay}`;
}

function normalizeEchoComparableText(raw: string): string {
  return raw
    .replace(/\s+#\d+\s*$/, '')
    .replace(/[….,!?;:，。！？；：\s]+/g, '')
    .trim()
    .toLowerCase();
}

function hasTrailingEllipsis(raw: string): boolean {
  const trimmed = raw.trimEnd();
  return trimmed.endsWith('…') || trimmed.endsWith('...');
}

function isEchoOfTitle(title: string, preview: string): boolean {
  const normTitle = normalizeEchoComparableText(title);
  const normPreview = normalizeEchoComparableText(preview);
  if (!normTitle || !normPreview) return false;
  if (normTitle === normPreview) return true;
  const shorter = normTitle.length <= normPreview.length ? normTitle : normPreview;
  const longer = normTitle.length <= normPreview.length ? normPreview : normTitle;
  if (!longer.startsWith(shorter)) return false;
  if (shorter.length >= 6 && (hasTrailingEllipsis(title) || hasTrailingEllipsis(preview))) {
    return true;
  }
  return shorter.length >= 16 && shorter.length / longer.length >= 0.7;
}

/**
 * Resolves a role-aware, de-duplicated preview line for a session card:
 * - Surfaces formatted errors first when the session is in `error` state.
 * - Replaces verbatim title echoes on user-authored trailing turns with a clear status hint.
 * - Prefixes non-echo trailing user turns with the localized `youPrefix` so users can tell who spoke last.
 */
export function resolveSessionCardSnippet(
  item: Pick<SessionHubItemLike, 'title' | 'lastMessagePreview' | 'lastMessageRole' | 'runtimeSummary'>,
  labels: SessionCardSnippetLabels,
): SessionCardSnippetResult | undefined {
  const state = item.runtimeSummary?.state ?? 'idle';
  if (state === 'error' && labels.formattedError?.trim()) {
    return { text: labels.formattedError.trim(), tone: 'error' };
  }
  const preview = item.lastMessagePreview?.trim();
  if (!preview) {
    if (state === 'running') return { text: labels.generatingReply, tone: 'muted' };
    if (state === 'awaiting') return { text: labels.waitingForYou, tone: 'muted' };
    return undefined;
  }
  if (item.lastMessageRole === 'user') {
    if (isEchoOfTitle(item.title, preview)) {
      if (state === 'running') return { text: labels.generatingReply, tone: 'muted' };
      if (state === 'awaiting') return { text: labels.waitingForYou, tone: 'muted' };
      return { text: labels.sentNoReply, tone: 'muted' };
    }
    return { text: `${labels.youPrefix}${preview}`, tone: 'normal' };
  }
  return { text: preview, tone: 'normal' };
}

export function matchesSessionHubQuery(item: SessionHubItemLike, rawQuery: string): boolean {
  const needle = rawQuery.trim().toLowerCase();
  if (!needle) return true;
  const fields = [
    item.title,
    item.lastMessagePreview,
    item.entityName,
    item.projectName,
    item.modelLabel,
    item.gitBranch,
  ];
  for (const field of fields) {
    if (field?.toLowerCase().includes(needle)) return true;
  }
  return false;
}

function matchesStatusFilter(item: SessionHubItemLike, statusFilter: SessionHubStatusFilter): boolean {
  if (statusFilter === 'archived') return item.archived;
  if (statusFilter === 'all') return true;
  if (item.archived) return false;
  if (statusFilter === 'running') return isSessionRunning(item);
  if (statusFilter === 'attention') return isSessionNeedsAttention(item);
  return true;
}

function shouldIncludeByAutomationPolicy(
  item: SessionHubItemLike,
  includeAutomation: boolean,
  statusFilter: SessionHubStatusFilter,
  hasQuery: boolean,
): boolean {
  if (includeAutomation || hasQuery || statusFilter === 'archived' || statusFilter === 'all') return true;
  if (!isAutomationSession(item)) return true;
  // Smart noise suppression: always surface automation sessions that need user attention,
  // are actively running, or were explicitly pinned by the user.
  return isSessionNeedsAttention(item) || isSessionRunning(item) || item.pinned;
}

function resolveRecencyBucket(updatedAt: number, nowMs: number): 'today' | 'week' | 'earlier' {
  const now = new Date(nowMs);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfWeek = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6).getTime();
  if (updatedAt >= startOfToday) return 'today';
  if (updatedAt >= startOfWeek) return 'week';
  return 'earlier';
}

/**
 * Partitions unified session items into the confirmed 4-zone structure:
 * 1. `needsAttention`: active sessions in awaiting / error / unread_done
 * 2. `pinned`: user-pinned active sessions (always visible in non-archived views)
 * 3. `recent`: cross-workspace recent sessions (deduplicated against needsAttention & pinned)
 * 4. `groups`: workspace / entity / timeline grouping (retains items in their owning workspace
 *    so users can always locate a thread by project even while it is pinned or awaiting)
 */
export function partitionUnifiedSessions<T extends SessionHubItemLike>(
  items: readonly T[],
  workspaces: readonly SessionHubWorkspaceLike[],
  options: PartitionSessionsOptions = {},
): PartitionedSessionsResult<T> {
  const statusFilter = options.statusFilter ?? 'active';
  const groupBy = options.groupBy ?? 'workspace';
  const includeAutomation = options.includeAutomation === true;
  const query = (options.query ?? '').trim();
  const hasQuery = query.length > 0;
  const recentLimit = options.recentLimit ?? DEFAULT_RECENT_SESSIONS_LIMIT;
  const selectedSessionKey = options.selectedSessionKey;
  const nowMs = options.nowMs ?? Date.now();

  const visibleItems = items.filter(
    (item) =>
      matchesStatusFilter(item, statusFilter) &&
      shouldIncludeByAutomationPolicy(item, includeAutomation, statusFilter, hasQuery) &&
      matchesSessionHubQuery(item, query),
  );

  const isArchivedOnlyView = statusFilter === 'archived';

  const needsAttention = isArchivedOnlyView
    ? []
    : visibleItems.filter((item) => isSessionNeedsAttention(item)).sort(compareSessionsByAttention);

  const needsAttentionIds = new Set(needsAttention.map((item) => `${item.kind}:${item.entityId}:${item.sessionId}`));

  // Pinned sessions stay visible in active/all views (and are matched against search when searching).
  const pinned = isArchivedOnlyView
    ? []
    : items
        .filter((item) => !item.archived && item.pinned && matchesSessionHubQuery(item, query))
        .filter((item) => {
          if (statusFilter === 'running') return isSessionRunning(item);
          if (statusFilter === 'attention') return isSessionNeedsAttention(item);
          return true;
        })
        .sort(compareSessionsByRecent);

  const pinnedIds = new Set(pinned.map((item) => `${item.kind}:${item.entityId}:${item.sessionId}`));

  // Recent section deduplicates items already surfaced in Needs you or Pinned so the top of the
  // list stays calm and scannable while Workspaces below retain full ownership visibility.
  const allRecentCandidates = visibleItems
    .filter((item) => {
      const key = `${item.kind}:${item.entityId}:${item.sessionId}`;
      return !needsAttentionIds.has(key) && !pinnedIds.has(key);
    })
    .sort(compareSessionsByRecent);

  const recentTotal = allRecentCandidates.length;
  let recent = allRecentCandidates.slice(0, recentLimit);
  if (selectedSessionKey && recentLimit > 0 && recentTotal > recentLimit) {
    const alreadyShown = recent.some(
      (item) => `${item.kind}:${item.entityId}:${item.sessionId}` === selectedSessionKey,
    );
    if (!alreadyShown) {
      const selectedItem = allRecentCandidates.find(
        (item) => `${item.kind}:${item.entityId}:${item.sessionId}` === selectedSessionKey,
      );
      if (selectedItem) {
        recent = [...recent.slice(0, Math.max(0, recentLimit - 1)), selectedItem];
      }
    }
  }
  const hasMoreRecent = recentTotal > recentLimit;

  const groups: SessionHubGroupBucket<T>[] = [];

  if (groupBy === 'timeline') {
    const today: T[] = [];
    const week: T[] = [];
    const earlier: T[] = [];
    for (const item of [...visibleItems].sort(compareSessionsByRecent)) {
      const bucket = resolveRecencyBucket(item.updatedAt, nowMs);
      if (bucket === 'today') today.push(item);
      else if (bucket === 'week') week.push(item);
      else earlier.push(item);
    }
    if (today.length > 0) groups.push({ id: 'timeline:today', kind: 'today', name: 'today', items: today });
    if (week.length > 0) groups.push({ id: 'timeline:week', kind: 'week', name: 'week', items: week });
    if (earlier.length > 0) groups.push({ id: 'timeline:earlier', kind: 'earlier', name: 'earlier', items: earlier });
  } else if (groupBy === 'entity') {
    const byEntity = new Map<string, SessionHubGroupBucket<T>>();
    for (const item of [...visibleItems].sort(compareSessionsByRecent)) {
      const key = `${item.kind}:${item.entityId}`;
      let bucket = byEntity.get(key);
      if (!bucket) {
        bucket = {
          id: key,
          kind: item.kind,
          name: item.entityName,
          items: [],
          defaultEntityKind: item.kind,
          defaultEntityId: item.entityId,
          ...(item.entityAvatarColor ? { entityAvatarColor: item.entityAvatarColor } : {}),
          ...(item.entityAvatar ? { entityAvatar: item.entityAvatar } : {}),
        };
        byEntity.set(key, bucket);
      }
      bucket.items.push(item);
    }
    groups.push(...[...byEntity.values()].sort((a, b) => (b.items[0]?.updatedAt ?? 0) - (a.items[0]?.updatedAt ?? 0)));
  } else {
    // Default `workspace` grouping: Unscoped BOTs/Groups folder first, then Project workspaces.
    const unscopedItems: T[] = [];
    const byProjectId = new Map<string, T[]>();

    for (const item of [...visibleItems].sort(compareSessionsByRecent)) {
      if (item.projectId) {
        const list = byProjectId.get(item.projectId);
        if (list) list.push(item);
        else byProjectId.set(item.projectId, [item]);
      } else {
        unscopedItems.push(item);
      }
    }

    const projectWorkspaces = workspaces.filter((ws) => ws.kind === 'project');
    const knownProjectIds = new Set(projectWorkspaces.map((ws) => ws.id));

    // Include unscoped BOTs folder whenever there are unscoped sessions or no query filter is active.
    if (unscopedItems.length > 0 || !hasQuery) {
      groups.push({
        id: 'unscoped_bots',
        kind: 'unscoped_bots',
        name: '',
        items: unscopedItems,
      });
    }

    const projectBuckets: SessionHubGroupBucket<T>[] = [];
    for (const ws of projectWorkspaces) {
      const pItems = byProjectId.get(ws.id) ?? [];
      if (hasQuery && pItems.length === 0 && !ws.name.toLowerCase().includes(query.toLowerCase())) {
        continue;
      }
      if (
        (statusFilter === 'running' || statusFilter === 'attention' || statusFilter === 'archived') &&
        pItems.length === 0
      ) {
        continue;
      }
      projectBuckets.push({
        id: ws.id,
        kind: 'project',
        name: ws.name,
        items: pItems,
        ...(ws.activeBranches?.length ? { activeBranches: ws.activeBranches } : {}),
        ...(ws.defaultEntityKind ? { defaultEntityKind: ws.defaultEntityKind } : {}),
        ...(ws.defaultEntityId ? { defaultEntityId: ws.defaultEntityId } : {}),
      });
    }

    // Fallback for any project session whose workspace metadata wasn't listed.
    for (const [projectId, pItems] of byProjectId.entries()) {
      if (knownProjectIds.has(projectId)) continue;
      projectBuckets.push({
        id: projectId,
        kind: 'project',
        name: pItems[0]?.projectName || projectId,
        items: pItems,
      });
    }

    projectBuckets.sort((a, b) => {
      const aLatest = a.items[0]?.updatedAt ?? 0;
      const bLatest = b.items[0]?.updatedAt ?? 0;
      if (aLatest !== bLatest) return bLatest - aLatest;
      return a.name.localeCompare(b.name);
    });

    groups.push(...projectBuckets);
  }

  return {
    needsAttention,
    pinned,
    recent,
    recentTotal,
    hasMoreRecent,
    groups,
    filteredTotal: visibleItems.length,
  };
}
