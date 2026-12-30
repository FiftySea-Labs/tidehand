/**
 * Unified Sessions Hub wire contract (`sessions-hub-v1`) and legacy fallback builder
 * shared across Host, Desktop, and Mobile.
 */

import type { SessionTitleSource } from './entity-title';

export const SESSIONS_HUB_CAPABILITY = 'sessions-hub-v1';
export const SESSIONS_OVERVIEW_SCHEMA_VERSION = 1;
export const DEFAULT_SESSIONS_OVERVIEW_LIMIT = 150;
export const MAX_SESSIONS_OVERVIEW_LIMIT = 300;
export const LEGACY_DEFAULT_SESSION_SENTINEL = '__default__';

export type SessionsOverviewStatusFilter = 'active' | 'archived' | 'all';
export type UnifiedSessionKind = 'bot' | 'group';
export type UnifiedSessionPurpose = 'chat' | 'schedule' | 'call' | 'channel';
export type UnifiedSessionRuntimeState = 'awaiting' | 'error' | 'running' | 'unread_done' | 'draft' | 'idle';

export interface UnifiedSessionRuntimeSummaryDto {
  state: UnifiedSessionRuntimeState;
  queuedCount: number;
  pendingAttentionCount: number;
  unreadDone: boolean;
  hasUnreadMessage?: boolean;
  readCursorAt?: number;
  contextPercent?: number;
  planMode?: boolean;
  pinned?: boolean;
  lastError?: string;
  lastErrorAt?: number;
}

export interface SessionsOverviewRequestDto {
  status?: SessionsOverviewStatusFilter;
  /** Narrow the authorized candidate list before pagination for new-conversation reuse. */
  emptyFor?: Pick<UnifiedSessionItemDto, 'kind' | 'entityId' | 'projectId'>;
  includeAutomation?: boolean;
  query?: string;
  limit?: number;
  origin?: Record<string, unknown>;
}

export interface UnifiedSessionItemDto {
  activeRunId?: string;
  sessionId: string;
  kind: UnifiedSessionKind;
  entityId: string;
  entityName: string;
  entityAvatarColor?: string;
  entityAvatar?: Record<string, unknown>;
  projectId?: string;
  projectName?: string;
  title: string;
  titleSource?: SessionTitleSource;
  titleNaming?: boolean;
  purpose: UnifiedSessionPurpose;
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
  runtimeSummary: UnifiedSessionRuntimeSummaryDto;
  /** True when synthesized for a legacy host without per-session IDs (opens entity default). */
  isLegacyEntityFallback?: boolean;
  /** Reserved for future P2 multi-host blended feed. */
  hostId?: string;
}

export function isReusableEmptySession(
  item: UnifiedSessionItemDto,
  target: NonNullable<SessionsOverviewRequestDto['emptyFor']>,
): boolean {
  return (
    !item.archived &&
    !item.isLegacyEntityFallback &&
    item.purpose === 'chat' &&
    item.kind === target.kind &&
    item.entityId === target.entityId &&
    (item.projectId ?? '') === (target.projectId ?? '') &&
    item.turnCount === 0 &&
    item.runtimeSummary.state === 'idle'
  );
}

export interface UnifiedWorkspaceGroupDto {
  id: string;
  kind: 'unscoped_bots' | 'project';
  name: string;
  sessionCount: number;
  activeBranches?: string[];
  defaultEntityKind?: UnifiedSessionKind;
  defaultEntityId?: string;
}

export interface SessionsOverviewCountsDto {
  needsAttention: number;
  pinned: number;
  activeTotal: number;
  archivedTotal: number;
}

export interface SessionsOverviewResponseDto {
  schemaVersion: 1;
  generatedAt: number;
  items: UnifiedSessionItemDto[];
  workspaces: UnifiedWorkspaceGroupDto[];
  counts: SessionsOverviewCountsDto;
  /** True when synthesized client-side for legacy hosts predating `sessions-hub-v1`. */
  legacyFallback?: boolean;
}

interface LegacyProjectLike {
  id: string;
  name: string;
  archived?: boolean;
  defaultBotId?: string;
  leadBotId?: string;
  privacyIsolated?: boolean;
  secondaryLock?: boolean;
}

export interface LegacySessionsFallbackInput {
  bots?: ReadonlyArray<{
    id: string;
    name: string;
    archived?: boolean;
    avatarColor?: string;
    avatar?: Record<string, unknown>;
    selection?: { model?: string; modelId?: string; reasoningEffort?: string; effort?: string };
    latestSessionId?: string;
    latestSessionTitle?: string;
    lastActivityAt?: number;
    updatedAt?: number;
    lastMessagePreview?: string;
    unreadCount?: number;
    pinned?: boolean;
  }>;
  groupChats?: ReadonlyArray<{
    id: string;
    name: string;
    archived?: boolean;
    latestSessionId?: string;
    latestSessionTitle?: string;
    lastActivityAt?: number;
    updatedAt?: number;
    lastMessagePreview?: string;
    unreadCount?: number;
  }>;
  projects?: ReadonlyArray<LegacyProjectLike> | { projects?: ReadonlyArray<LegacyProjectLike> };
  now?: number;
}

/**
 * Builds a degraded but functional sessions overview for older remote hosts that do not
 * advertise `sessions-hub-v1`, preventing blank states or RPC failures.
 */
export function buildLegacySessionsOverviewFallback(input: LegacySessionsFallbackInput): SessionsOverviewResponseDto {
  const now = input.now ?? Date.now();
  const items: UnifiedSessionItemDto[] = [];

  for (const bot of input.bots ?? []) {
    if (bot.archived) continue;
    const updatedAt = bot.lastActivityAt ?? bot.updatedAt ?? now;
    const hasUnread = (bot.unreadCount ?? 0) > 0;
    const realSessionId = bot.latestSessionId?.trim();
    const rawModel = bot.selection?.modelId ?? bot.selection?.model;
    const slashIdx = rawModel ? rawModel.lastIndexOf('/') : -1;
    const modelLabel = rawModel
      ? slashIdx >= 0 && slashIdx < rawModel.length - 1
        ? rawModel.slice(slashIdx + 1)
        : rawModel
      : undefined;
    const reasoningEffort = bot.selection?.effort ?? bot.selection?.reasoningEffort;
    items.push({
      sessionId: realSessionId || LEGACY_DEFAULT_SESSION_SENTINEL,
      kind: 'bot',
      entityId: bot.id,
      entityName: bot.name,
      ...(bot.avatarColor ? { entityAvatarColor: bot.avatarColor } : {}),
      ...(bot.avatar ? { entityAvatar: bot.avatar } : {}),
      title: bot.latestSessionTitle?.trim() || bot.name,
      purpose: 'chat',
      pinned: false,
      archived: false,
      createdAt: updatedAt,
      updatedAt,
      ...(bot.lastMessagePreview ? { lastMessagePreview: bot.lastMessagePreview } : {}),
      turnCount: 0,
      ...(modelLabel ? { modelLabel } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(!realSessionId ? { isLegacyEntityFallback: true } : {}),
      runtimeSummary: {
        state: hasUnread ? 'unread_done' : 'idle',
        queuedCount: 0,
        pendingAttentionCount: 0,
        unreadDone: hasUnread,
        hasUnreadMessage: hasUnread,
      },
    });
  }

  for (const group of input.groupChats ?? []) {
    if (group.archived) continue;
    const updatedAt = group.lastActivityAt ?? group.updatedAt ?? now;
    const hasUnread = (group.unreadCount ?? 0) > 0;
    const realSessionId = group.latestSessionId?.trim();
    items.push({
      sessionId: realSessionId || LEGACY_DEFAULT_SESSION_SENTINEL,
      kind: 'group',
      entityId: group.id,
      entityName: group.name,
      title: group.latestSessionTitle?.trim() || group.name,
      purpose: 'chat',
      pinned: false,
      archived: false,
      createdAt: updatedAt,
      updatedAt,
      ...(group.lastMessagePreview ? { lastMessagePreview: group.lastMessagePreview } : {}),
      turnCount: 0,
      ...(!realSessionId ? { isLegacyEntityFallback: true } : {}),
      runtimeSummary: {
        state: hasUnread ? 'unread_done' : 'idle',
        queuedCount: 0,
        pendingAttentionCount: 0,
        unreadDone: hasUnread,
        hasUnreadMessage: hasUnread,
      },
    });
  }

  items.sort((a, b) => b.updatedAt - a.updatedAt);

  const rawProjects = input.projects;
  const projectList: readonly LegacyProjectLike[] = Array.isArray(rawProjects)
    ? rawProjects
    : rawProjects && typeof rawProjects === 'object' && 'projects' in rawProjects && Array.isArray(rawProjects.projects)
      ? rawProjects.projects
      : [];

  const workspaces: UnifiedWorkspaceGroupDto[] = [
    {
      id: 'unscoped_bots',
      kind: 'unscoped_bots',
      name: '',
      sessionCount: items.length,
    },
    ...projectList
      .filter((project) => !project.archived && !project.privacyIsolated && !project.secondaryLock)
      .map((project) => {
        const defaultBot = project.leadBotId || project.defaultBotId;
        return {
          id: project.id,
          kind: 'project' as const,
          name: project.name,
          sessionCount: 0,
          ...(defaultBot ? { defaultEntityKind: 'bot' as const, defaultEntityId: defaultBot } : {}),
        };
      }),
  ];

  const needsAttention = items.filter((item) => item.runtimeSummary.state !== 'idle').length;

  return {
    schemaVersion: SESSIONS_OVERVIEW_SCHEMA_VERSION,
    generatedAt: now,
    items,
    workspaces,
    counts: {
      needsAttention,
      pinned: 0,
      activeTotal: items.length,
      archivedTotal: 0,
    },
    legacyFallback: true,
  };
}
