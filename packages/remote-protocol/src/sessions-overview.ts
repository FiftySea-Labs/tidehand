/**
 * Unified Sessions Hub wire contract (`sessions-hub-v1`) and legacy fallback builder
 * shared across Host, Desktop, and Mobile.
 */

import type { SessionTitleSource } from './entity-title';

export const SESSIONS_HUB_CAPABILITY = 'sessions-hub-v1';
export const SESSIONS_OVERVIEW_SCHEMA_VERSION = 1;
export const DEFAULT_SESSIONS_OVERVIEW_LIMIT = 150;
export const MAX_SESSIONS_OVERVIEW_LIMIT = 300;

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
  includeAutomation?: boolean;
  query?: string;
  limit?: number;
  origin?: Record<string, unknown>;
}

export interface UnifiedSessionItemDto {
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
  /** Reserved for future P2 multi-host blended feed. */
  hostId?: string;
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

export interface LegacySessionsFallbackInput {
  bots?: ReadonlyArray<{
    id: string;
    name: string;
    archived?: boolean;
    avatarColor?: string;
    avatar?: Record<string, unknown>;
    selection?: { model?: string; reasoningEffort?: string };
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
  projects?: ReadonlyArray<{
    id: string;
    name: string;
    archived?: boolean;
    defaultBotId?: string;
  }>;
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
    if (bot.archived || !bot.latestSessionId) continue;
    const updatedAt = bot.lastActivityAt ?? bot.updatedAt ?? now;
    const hasUnread = (bot.unreadCount ?? 0) > 0;
    items.push({
      sessionId: bot.latestSessionId,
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
      ...(bot.selection?.model ? { modelLabel: bot.selection.model } : {}),
      ...(bot.selection?.reasoningEffort ? { reasoningEffort: bot.selection.reasoningEffort } : {}),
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
    if (group.archived || !group.latestSessionId) continue;
    const updatedAt = group.lastActivityAt ?? group.updatedAt ?? now;
    const hasUnread = (group.unreadCount ?? 0) > 0;
    items.push({
      sessionId: group.latestSessionId,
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

  const workspaces: UnifiedWorkspaceGroupDto[] = [
    {
      id: 'unscoped_bots',
      kind: 'unscoped_bots',
      name: '',
      sessionCount: items.length,
    },
    ...(input.projects ?? [])
      .filter((project) => !project.archived)
      .map((project) => ({
        id: project.id,
        kind: 'project' as const,
        name: project.name,
        sessionCount: 0,
        ...(project.defaultBotId ? { defaultEntityKind: 'bot' as const, defaultEntityId: project.defaultBotId } : {}),
      })),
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
