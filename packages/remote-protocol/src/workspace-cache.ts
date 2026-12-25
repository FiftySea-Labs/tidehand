/**
 * Offline Workspace Frame Cache (M15 / M19):
 * Persists sanitized workspace metadata (BOTs, Flows, groups, sidebar prefs,
 * group chats, schedules, host ACL/capabilities, and redacted Inbox summary)
 * separately from heavier conversation/group message pages.
 *
 * Design guarantees:
 * - Split storage support: lightweight metadata can live in synchronous native
 *   encrypted KV (e.g., MMKV on mobile) while message pages stay in atomic
 *   encrypted files without inflating memory-mapped storage.
 * - Per-host serialized I/O queue and monotonic write-epoch fencing prevent
 *   concurrent read-modify-write races and ghost write-backs after revocation.
 * - 30-day TTL auto-expiration, UTF-8 byte-size budgets, and atomic per-host wipe.
 */

import { resolveBotAvatar, resolveFlowAvatar, type EntityAvatarConfig } from '@tidehand/avatar-kit';
import { normalizeScheduleChannelDelivery, type ScheduleChannelDelivery } from './schedule-delivery';
import type { UnifiedInboxSnapshot } from './inbox';
import { sanitizeInboxSnapshotForCache } from './workspace-cache-inbox';
export { sanitizeInboxSnapshotForCache };
import { normalizeMessageTriggerMeta, type MessageTriggerMeta } from './message-trigger';
import type { RemoteScheduleFrequency } from './schedule-human';
import type { EffectiveAclView, ProjectGrantMode } from './types';

export const WORKSPACE_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_CACHED_SESSIONS = 8;
export const MAX_CACHED_GROUP_SESSIONS = 4;
export const MAX_CACHED_CONVERSATIONS_PER_BOT = 10;
export const MAX_CACHED_MESSAGES_PER_SESSION = 30;
export const MAX_META_CACHE_BYTES = 512 * 1024;
export const MAX_PAGES_CACHE_BYTES = 2 * 1024 * 1024;

export const LEGACY_FRAME_KEY_PREFIX = 'tidehand:workspace-frame:v1:';
export const WORKSPACE_META_KEY_PREFIX = 'tidehand:workspace-meta:v2:';
export const WORKSPACE_PAGES_KEY_PREFIX = 'tidehand:workspace-pages:v2:';

export interface KeyValueStorage {
  getItem(key: string): Promise<string | null> | string | null;
  setItem(key: string, value: string): Promise<void> | void;
  removeItem(key: string): Promise<void> | void;
  listKeys?(): Promise<string[]> | string[];
}

export interface CachedBotSkeleton {
  id: string;
  name: string;
  role?: string;
  summary?: string;
  workspaceLabel?: string;
  hasWorkspace?: boolean;
  avatarColor?: string;
  avatar?: EntityAvatarConfig;
  updatedAt?: number;
  lastActivityAt?: number;
  lastMessagePreview?: string;
  unreadCount?: number;
  groupId?: string;
  archived?: boolean;
  permissionPolicy?: 'ask' | 'workspace_auto' | 'trusted';
  dedicatedPrincipalId?: string;
  version?: number;
}

export interface CachedBotGroup {
  id: string;
  version: number;
  name: string;
  order: number;
}

export interface CachedFlowGroup {
  id: string;
  version: number;
  name: string;
  order: number;
  createdAt?: number;
  updatedAt?: number;
}

export interface CachedSidebarItemRef {
  kind: 'bot' | 'group' | 'flow';
  id: string;
}

export interface CachedSidebarPrefs {
  id: string;
  version: number;
  sortMode: 'recent' | 'manual';
  pins: CachedSidebarItemRef[];
  itemOrder: CachedSidebarItemRef[];
}

export interface CachedGroupChatSkeleton {
  id: string;
  version: number;
  name: string;
  summary?: string;
  groupId?: string;
  memberBotIds: string[];
  leadBotId: string;
  defaultResponder: 'lead' | 'mentions_only' | 'auto';
  archived?: boolean;
  lastActivityAt?: number;
  lastMessagePreview?: string;
  unreadCount?: number;
  updatedAt?: number;
}

export interface CachedFlowSkeleton {
  id: string;
  name: string;
  goal?: string;
  avatar?: EntityAvatarConfig;
  scheduleSummary?: string;
  updatedAt?: number;
  groupId?: string;
  archived?: boolean;
  paused?: boolean;
  stepsCount?: number;
  hasInputs?: boolean;
  latestRunStatus?: string;
  latestRunAt?: number;
  latestRunId?: string;
  activeRunStatus?: string;
  activeStepProgress?: string;
  version?: number;
}

export interface CachedScheduleSkeleton {
  id: string;
  version?: number;
  name?: string;
  ownerPrincipalId?: string;
  mode: 'bot' | 'flow';
  targetId?: string;
  sessionId?: string;
  frequency?: RemoteScheduleFrequency;
  date?: string;
  time?: string;
  weekday?: number;
  minute?: number;
  dayOfMonth?: number;
  intervalMinutes?: number;
  cronExpr?: string;
  timeZone?: string;
  enabled: boolean;
  silentByDefault?: boolean;
  channelDelivery?: ScheduleChannelDelivery;
  nextAt?: number;
  endAt?: number;
  endedAt?: number;
  endedReason?: 'completed_once' | 'end_time_reached' | 'max_runs_reached' | 'completed_by_agent';
  archived?: boolean;
  archivedAt?: number;
  archivedReason?: 'completed_once' | 'end_time_reached' | 'max_runs_reached' | 'completed_by_agent' | 'manual';
  maxRuns?: number;
  completedRuns?: number;
  terminalIssue?: {
    kind: 'failed' | 'missed' | 'blocked';
    occurredAt: number;
    occurrenceId?: string;
    runId?: string;
    reason?: string;
  };
  humanLabel?: string;
  lastOutcome?: string;
}

export interface CachedProjectSkeleton {
  id: string;
  version: number;
  name: string;
  folderLabel: string;
  leadBotId: string;
  memberBotIds: string[];
  groupChatIds: string[];
  flowIds: string[];
  archived?: boolean;
  lastActivityAt: number;
  pendingConsentCount?: number;
  remoteGrantMode?: ProjectGrantMode;
  inboxDir?: string;
}

export interface CachedHostMeta {
  effectiveAcl?: EffectiveAclView;
  hostCapabilities?: string[];
  hostVersion?: string;
  hostCommit?: string;
  platform?: string;
  botCount?: number;
  flowCount?: number;
}

export interface CachedConversationMeta {
  id: string;
  botId: string;
  title: string;
  ownerPrincipalId?: string;
  updatedAt?: number;
  pinned?: boolean;
  archived?: boolean;
}

export interface CachedSessionSnapshot {
  botId: string;
  sessionId: string;
  title?: string;
  lastSeq: number;
  updatedAt: number;
  messages: Array<{
    id: string;
    role: 'user' | 'assistant';
    text: string;
    createdAt: number;
    trigger?: MessageTriggerMeta;
  }>;
}

export interface CachedGroupSessionSnapshot {
  groupChatId: string;
  sessionId: string;
  title?: string;
  updatedAt: number;
  messages: Array<{
    id: string;
    seq: number;
    sender: {
      kind: 'user' | 'bot' | 'system';
      botId?: string;
      displayName: string;
    };
    text: string;
    createdAt: number;
  }>;
}

export interface WorkspaceMetaSnapshot {
  hostId: string;
  savedAt: number;
  writeId?: string;
  syncRevision?: number;
  syncAclVersion?: number;
  syncEpoch?: string;
  bots: CachedBotSkeleton[];
  botGroups: CachedBotGroup[];
  flowGroups: CachedFlowGroup[];
  sidebarPrefs: CachedSidebarPrefs | null;
  groupChats: CachedGroupChatSkeleton[];
  flows: CachedFlowSkeleton[];
  schedules: CachedScheduleSkeleton[];
  projects?: CachedProjectSkeleton[];
  hostMeta: CachedHostMeta | null;
  inboxSnapshot: UnifiedInboxSnapshot | null;
}

export interface WorkspacePagesSnapshot {
  hostId: string;
  savedAt: number;
  writeId?: string;
  conversationsByBot: Record<string, CachedConversationMeta[]>;
  recentSessions: CachedSessionSnapshot[];
  recentGroupSessions: CachedGroupSessionSnapshot[];
}

export interface WorkspaceFrameDocument extends WorkspaceMetaSnapshot {
  v: 1;
  conversationsByBot: Record<string, CachedConversationMeta[]>;
  recentSessions: CachedSessionSnapshot[];
  recentGroupSessions: CachedGroupSessionSnapshot[];
}

export interface WorkspaceMetaPatch {
  syncRevision?: number;
  syncAclVersion?: number;
  syncEpoch?: string;
  bots?: CachedBotSkeleton[];
  botGroups?: CachedBotGroup[];
  flowGroups?: CachedFlowGroup[];
  sidebarPrefs?: CachedSidebarPrefs | null;
  groupChats?: CachedGroupChatSkeleton[];
  flows?: CachedFlowSkeleton[];
  schedules?: CachedScheduleSkeleton[];
  projects?: CachedProjectSkeleton[];
  hostMeta?: CachedHostMeta | null;
  inboxSnapshot?: UnifiedInboxSnapshot | null;
}

interface WorkspaceMetaDocument {
  v: 2;
  schemaRev?: 3;
  hostId: string;
  savedAt: number;
  writeId: string;
  syncRevision?: number;
  syncAclVersion?: number;
  syncEpoch?: string;
  bots: CachedBotSkeleton[];
  botGroups?: CachedBotGroup[];
  flowGroups?: CachedFlowGroup[];
  sidebarPrefs?: CachedSidebarPrefs | null;
  groupChats?: CachedGroupChatSkeleton[];
  flows: CachedFlowSkeleton[];
  schedules?: CachedScheduleSkeleton[];
  projects?: CachedProjectSkeleton[];
  hostMeta?: CachedHostMeta | null;
  inboxSnapshot?: UnifiedInboxSnapshot | null;
}

interface WorkspacePagesDocument {
  v: 2;
  schemaRev?: 3;
  hostId: string;
  savedAt: number;
  writeId: string;
  conversationsByBot?: Record<string, CachedConversationMeta[]>;
  recentSessions: CachedSessionSnapshot[];
  recentGroupSessions?: CachedGroupSessionSnapshot[];
}

/** Counts exact UTF-8 byte length without relying on global TextEncoder/Blob availability. */
export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.codePointAt(i) ?? 0;
    if (code > 0xffff) i += 1;
    bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
  }
  return bytes;
}

function trimString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.length > maxLen ? value.slice(0, maxLen) : value;
}

function sanitizeBots(bots: readonly CachedBotSkeleton[]): CachedBotSkeleton[] {
  return bots
    .filter((b) => Boolean(b && typeof b.id === 'string' && typeof b.name === 'string'))
    .map((b) => ({
      id: b.id,
      name: b.name.slice(0, 100),
      ...(b.role ? { role: b.role.slice(0, 120) } : {}),
      ...(b.summary ? { summary: b.summary.slice(0, 160) } : {}),
      ...(b.workspaceLabel ? { workspaceLabel: b.workspaceLabel.slice(0, 80) } : {}),
      ...(typeof b.hasWorkspace === 'boolean' ? { hasWorkspace: b.hasWorkspace } : {}),
      ...(b.avatarColor ? { avatarColor: b.avatarColor } : {}),
      avatar: resolveBotAvatar(b),
      ...(typeof b.updatedAt === 'number' ? { updatedAt: b.updatedAt } : {}),
      ...(typeof b.lastActivityAt === 'number' ? { lastActivityAt: b.lastActivityAt } : {}),
      ...(b.lastMessagePreview ? { lastMessagePreview: b.lastMessagePreview.slice(0, 140) } : {}),
      ...(typeof b.unreadCount === 'number' && b.unreadCount >= 0 ? { unreadCount: b.unreadCount } : {}),
      ...(typeof b.groupId === 'string' && b.groupId ? { groupId: b.groupId } : {}),
      ...(typeof b.archived === 'boolean' ? { archived: b.archived } : {}),
      ...(b.permissionPolicy ? { permissionPolicy: b.permissionPolicy } : {}),
      ...(typeof b.dedicatedPrincipalId === 'string' && b.dedicatedPrincipalId
        ? { dedicatedPrincipalId: b.dedicatedPrincipalId }
        : {}),
      ...(typeof b.version === 'number' ? { version: b.version } : {}),
    }));
}

function sanitizeBotGroups(groups: readonly CachedBotGroup[]): CachedBotGroup[] {
  return groups
    .filter((g) => Boolean(g && typeof g.id === 'string' && typeof g.name === 'string'))
    .map((g) => ({
      id: g.id,
      version: typeof g.version === 'number' ? g.version : 1,
      name: g.name.slice(0, 100),
      order: typeof g.order === 'number' ? g.order : 0,
    }));
}

function sanitizeFlowGroups(groups: readonly CachedFlowGroup[]): CachedFlowGroup[] {
  return groups
    .filter((g) => Boolean(g && typeof g.id === 'string' && typeof g.name === 'string'))
    .map((g) => ({
      id: g.id,
      version: typeof g.version === 'number' ? g.version : 1,
      name: g.name.slice(0, 100),
      order: typeof g.order === 'number' ? g.order : 0,
      ...(typeof g.createdAt === 'number' ? { createdAt: g.createdAt } : {}),
      ...(typeof g.updatedAt === 'number' ? { updatedAt: g.updatedAt } : {}),
    }));
}

function sanitizeSidebarItemRefs(refs: readonly CachedSidebarItemRef[] | undefined): CachedSidebarItemRef[] {
  if (!Array.isArray(refs)) return [];
  const out: CachedSidebarItemRef[] = [];
  for (const ref of refs) {
    if (
      ref &&
      typeof ref.id === 'string' &&
      ref.id &&
      (ref.kind === 'bot' || ref.kind === 'group' || ref.kind === 'flow')
    ) {
      out.push({ kind: ref.kind, id: ref.id });
    }
  }
  return out;
}

function sanitizeSidebarPrefs(prefs: CachedSidebarPrefs | null | undefined): CachedSidebarPrefs | null {
  if (!prefs || typeof prefs !== 'object') return null;
  return {
    id: typeof prefs.id === 'string' ? prefs.id : 'default',
    version: typeof prefs.version === 'number' ? prefs.version : 1,
    sortMode: prefs.sortMode === 'manual' ? 'manual' : 'recent',
    pins: sanitizeSidebarItemRefs(prefs.pins),
    itemOrder: sanitizeSidebarItemRefs(prefs.itemOrder),
  };
}

function sanitizeGroupChats(chats: readonly CachedGroupChatSkeleton[]): CachedGroupChatSkeleton[] {
  return chats
    .filter((gc) => Boolean(gc && typeof gc.id === 'string' && typeof gc.name === 'string'))
    .map((gc) => ({
      id: gc.id,
      version: typeof gc.version === 'number' ? gc.version : 1,
      name: gc.name.slice(0, 100),
      ...(gc.summary ? { summary: gc.summary.slice(0, 160) } : {}),
      ...(typeof gc.groupId === 'string' && gc.groupId ? { groupId: gc.groupId } : {}),
      memberBotIds: Array.isArray(gc.memberBotIds)
        ? gc.memberBotIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
        : [],
      leadBotId: typeof gc.leadBotId === 'string' ? gc.leadBotId : '',
      defaultResponder:
        gc.defaultResponder === 'mentions_only' || gc.defaultResponder === 'auto' ? gc.defaultResponder : 'lead',
      ...(typeof gc.archived === 'boolean' ? { archived: gc.archived } : {}),
      ...(typeof gc.lastActivityAt === 'number' ? { lastActivityAt: gc.lastActivityAt } : {}),
      ...(gc.lastMessagePreview ? { lastMessagePreview: gc.lastMessagePreview.slice(0, 140) } : {}),
      ...(typeof gc.unreadCount === 'number' && gc.unreadCount >= 0 ? { unreadCount: gc.unreadCount } : {}),
      ...(typeof gc.updatedAt === 'number' ? { updatedAt: gc.updatedAt } : {}),
    }));
}

function sanitizeFlows(flows: readonly CachedFlowSkeleton[]): CachedFlowSkeleton[] {
  return flows
    .filter((f) => Boolean(f && typeof f.id === 'string' && typeof f.name === 'string'))
    .map((f) => ({
      id: f.id,
      name: f.name.slice(0, 100),
      ...(f.goal ? { goal: f.goal.slice(0, 160) } : {}),
      avatar: resolveFlowAvatar(f),
      ...(f.scheduleSummary ? { scheduleSummary: f.scheduleSummary.slice(0, 120) } : {}),
      ...(typeof f.updatedAt === 'number' ? { updatedAt: f.updatedAt } : {}),
      ...(typeof f.groupId === 'string' && f.groupId ? { groupId: f.groupId } : {}),
      ...(typeof f.archived === 'boolean' ? { archived: f.archived } : {}),
      ...(typeof f.paused === 'boolean' ? { paused: f.paused } : {}),
      ...(typeof f.stepsCount === 'number' ? { stepsCount: f.stepsCount } : {}),
      ...(typeof f.hasInputs === 'boolean' ? { hasInputs: f.hasInputs } : {}),
      ...(f.latestRunStatus ? { latestRunStatus: f.latestRunStatus.slice(0, 40) } : {}),
      ...(typeof f.latestRunAt === 'number' ? { latestRunAt: f.latestRunAt } : {}),
      ...(typeof f.latestRunId === 'string' && f.latestRunId ? { latestRunId: f.latestRunId.slice(0, 80) } : {}),
      ...(f.activeRunStatus ? { activeRunStatus: f.activeRunStatus.slice(0, 40) } : {}),
      ...(f.activeStepProgress ? { activeStepProgress: f.activeStepProgress.slice(0, 32) } : {}),
      ...(typeof f.version === 'number' ? { version: f.version } : {}),
    }));
}

function sanitizeSchedules(schedules: readonly CachedScheduleSkeleton[]): CachedScheduleSkeleton[] {
  return schedules
    .filter((s) => Boolean(s && typeof s.id === 'string'))
    .map((s) => ({
      id: s.id,
      ...(typeof s.version === 'number' ? { version: s.version } : {}),
      ...(s.name ? { name: s.name.slice(0, 100) } : {}),
      ...(typeof s.ownerPrincipalId === 'string' && s.ownerPrincipalId.trim()
        ? { ownerPrincipalId: s.ownerPrincipalId.trim().slice(0, 120) }
        : {}),
      mode: s.mode === 'bot' ? 'bot' : 'flow',
      ...(s.targetId ? { targetId: s.targetId } : {}),
      ...(s.sessionId ? { sessionId: s.sessionId.slice(0, 80) } : {}),
      ...(s.frequency ? { frequency: s.frequency } : {}),
      ...(s.date ? { date: s.date.slice(0, 32) } : {}),
      ...(s.time ? { time: s.time.slice(0, 16) } : {}),
      ...(typeof s.weekday === 'number' ? { weekday: s.weekday } : {}),
      ...(typeof s.minute === 'number' ? { minute: s.minute } : {}),
      ...(typeof s.dayOfMonth === 'number' ? { dayOfMonth: s.dayOfMonth } : {}),
      ...(typeof s.intervalMinutes === 'number' ? { intervalMinutes: s.intervalMinutes } : {}),
      ...(s.cronExpr ? { cronExpr: s.cronExpr.slice(0, 80) } : {}),
      ...(s.timeZone ? { timeZone: s.timeZone.slice(0, 64) } : {}),
      enabled: Boolean(s.enabled),
      ...(s.silentByDefault === true ? { silentByDefault: true } : {}),
      ...(normalizeScheduleChannelDelivery(s.channelDelivery)
        ? { channelDelivery: normalizeScheduleChannelDelivery(s.channelDelivery) }
        : {}),
      ...(typeof s.nextAt === 'number' ? { nextAt: s.nextAt } : {}),
      ...(s.humanLabel ? { humanLabel: s.humanLabel.slice(0, 120) } : {}),
      ...(s.lastOutcome ? { lastOutcome: s.lastOutcome.slice(0, 60) } : {}),
    }));
}

function sanitizeProjects(projects: CachedProjectSkeleton[] | undefined): CachedProjectSkeleton[] {
  if (!Array.isArray(projects)) return [];
  const validModes = new Set<ProjectGrantMode>(['none', 'view_only', 'collaborate', 'manage']);
  return projects
    .filter((p): p is CachedProjectSkeleton => Boolean(p && typeof p.id === 'string' && p.id.trim()))
    .slice(0, 100)
    .map((p) => ({
      id: p.id.slice(0, 120),
      version: typeof p.version === 'number' && Number.isFinite(p.version) ? Math.floor(p.version) : 0,
      name: (p.name || 'Project').slice(0, 120),
      folderLabel: (p.folderLabel || p.name || 'Project').slice(0, 120),
      leadBotId: typeof p.leadBotId === 'string' ? p.leadBotId.slice(0, 120) : '',
      memberBotIds: Array.isArray(p.memberBotIds)
        ? p.memberBotIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0).slice(0, 32)
        : [],
      groupChatIds: Array.isArray(p.groupChatIds)
        ? p.groupChatIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0).slice(0, 32)
        : [],
      flowIds: Array.isArray(p.flowIds)
        ? p.flowIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0).slice(0, 32)
        : [],
      ...(typeof p.archived === 'boolean' ? { archived: p.archived } : {}),
      lastActivityAt: typeof p.lastActivityAt === 'number' && Number.isFinite(p.lastActivityAt) ? p.lastActivityAt : 0,
      ...(typeof p.pendingConsentCount === 'number' && Number.isFinite(p.pendingConsentCount)
        ? { pendingConsentCount: Math.max(0, Math.floor(p.pendingConsentCount)) }
        : {}),
      ...(p.remoteGrantMode && validModes.has(p.remoteGrantMode) ? { remoteGrantMode: p.remoteGrantMode } : {}),
      ...(typeof p.inboxDir === 'string' && p.inboxDir.trim() ? { inboxDir: p.inboxDir.trim().slice(0, 200) } : {}),
    }));
}

function sanitizeHostMeta(meta: CachedHostMeta | null | undefined): CachedHostMeta | null {
  if (!meta || typeof meta !== 'object') return null;
  return {
    ...(meta.effectiveAcl ? { effectiveAcl: meta.effectiveAcl } : {}),
    ...(Array.isArray(meta.hostCapabilities)
      ? { hostCapabilities: meta.hostCapabilities.filter((c): c is string => typeof c === 'string') }
      : {}),
    ...(trimString(meta.hostVersion, 40) ? { hostVersion: trimString(meta.hostVersion, 40) } : {}),
    ...(trimString(meta.hostCommit, 40) ? { hostCommit: trimString(meta.hostCommit, 40) } : {}),
    ...(trimString(meta.platform, 40) ? { platform: trimString(meta.platform, 40) } : {}),
    ...(typeof meta.botCount === 'number' ? { botCount: meta.botCount } : {}),
    ...(typeof meta.flowCount === 'number' ? { flowCount: meta.flowCount } : {}),
  };
}

function sanitizeConversationsByBot(
  raw: Record<string, CachedConversationMeta[]> | undefined,
): Record<string, CachedConversationMeta[]> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, CachedConversationMeta[]> = {};
  for (const [botId, list] of Object.entries(raw)) {
    if (!botId || !Array.isArray(list)) continue;
    const cleaned = list
      .filter((c) => Boolean(c && typeof c.id === 'string'))
      .slice(0, MAX_CACHED_CONVERSATIONS_PER_BOT)
      .map((c) => {
        const ownerPrincipalId = trimString(c.ownerPrincipalId, 128);
        return {
          id: c.id,
          botId,
          title: (c.title || 'Session').slice(0, 120),
          ...(ownerPrincipalId ? { ownerPrincipalId } : {}),
          ...(typeof c.updatedAt === 'number' ? { updatedAt: c.updatedAt } : {}),
          ...(typeof c.pinned === 'boolean' ? { pinned: c.pinned } : {}),
          ...(typeof c.archived === 'boolean' ? { archived: c.archived } : {}),
        };
      });
    if (cleaned.length > 0) out[botId] = cleaned;
  }
  return out;
}

function sanitizeNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.floor(value);
}

function sanitizeSyncEpoch(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > 128 ? trimmed.slice(0, 128) : trimmed;
}

function parseMetaDocument(
  raw: string | null,
  hostId: string,
  nowMs: number,
): {
  expired?: boolean;
  snapshot: WorkspaceMetaSnapshot | null;
} {
  if (!raw) return { snapshot: null };
  try {
    const parsed = JSON.parse(raw) as Partial<WorkspaceMetaDocument>;
    if (parsed?.v === 2 && parsed.hostId === hostId && typeof parsed.savedAt === 'number') {
      if (nowMs - parsed.savedAt > WORKSPACE_CACHE_TTL_MS) {
        return { expired: true, snapshot: null };
      }
      const syncRevision = sanitizeNonNegativeInt(parsed.syncRevision);
      const syncAclVersion = sanitizeNonNegativeInt(parsed.syncAclVersion);
      const syncEpoch = sanitizeSyncEpoch(parsed.syncEpoch);
      return {
        snapshot: {
          hostId: parsed.hostId,
          savedAt: parsed.savedAt,
          ...(parsed.writeId ? { writeId: parsed.writeId } : {}),
          ...(syncRevision !== undefined ? { syncRevision } : {}),
          ...(syncAclVersion !== undefined ? { syncAclVersion } : {}),
          ...(syncEpoch ? { syncEpoch } : {}),
          bots: Array.isArray(parsed.bots) ? sanitizeBots(parsed.bots) : [],
          botGroups: Array.isArray(parsed.botGroups) ? sanitizeBotGroups(parsed.botGroups) : [],
          flowGroups: Array.isArray(parsed.flowGroups) ? sanitizeFlowGroups(parsed.flowGroups) : [],
          sidebarPrefs: sanitizeSidebarPrefs(parsed.sidebarPrefs),
          groupChats: Array.isArray(parsed.groupChats) ? sanitizeGroupChats(parsed.groupChats) : [],
          flows: Array.isArray(parsed.flows) ? sanitizeFlows(parsed.flows) : [],
          schedules: Array.isArray(parsed.schedules) ? sanitizeSchedules(parsed.schedules) : [],
          ...(Array.isArray(parsed.projects) ? { projects: sanitizeProjects(parsed.projects) } : {}),
          hostMeta: sanitizeHostMeta(parsed.hostMeta),
          inboxSnapshot: sanitizeInboxSnapshotForCache(parsed.inboxSnapshot),
        },
      };
    }
  } catch {
    // Fall through to null.
  }
  return { snapshot: null };
}

function parsePagesDocument(
  raw: string | null,
  hostId: string,
  nowMs: number,
): {
  expired?: boolean;
  snapshot: WorkspacePagesSnapshot | null;
} {
  if (!raw) return { snapshot: null };
  try {
    const parsed = JSON.parse(raw) as Partial<WorkspacePagesDocument>;
    if (parsed?.v === 2 && parsed.hostId === hostId && typeof parsed.savedAt === 'number') {
      if (nowMs - parsed.savedAt > WORKSPACE_CACHE_TTL_MS) {
        return { expired: true, snapshot: null };
      }
      return {
        snapshot: {
          hostId: parsed.hostId,
          savedAt: parsed.savedAt,
          ...(parsed.writeId ? { writeId: parsed.writeId } : {}),
          conversationsByBot: sanitizeConversationsByBot(parsed.conversationsByBot),
          recentSessions: Array.isArray(parsed.recentSessions) ? parsed.recentSessions : [],
          recentGroupSessions: Array.isArray(parsed.recentGroupSessions) ? parsed.recentGroupSessions : [],
        },
      };
    }
  } catch {
    // Corrupt pages file returns null without disturbing metadata.
  }
  return { snapshot: null };
}

function serializeMetaWithBudget(doc: WorkspaceMetaDocument): string {
  let serialized = JSON.stringify(doc);
  if (utf8ByteLength(serialized) <= MAX_META_CACHE_BYTES) return serialized;

  // Step 1: trim inbox snapshot lists.
  if (doc.inboxSnapshot) {
    const shrunkInbox: WorkspaceMetaDocument = {
      ...doc,
      inboxSnapshot: sanitizeInboxSnapshotForCache(doc.inboxSnapshot, { items: 20, unread: 15, resolved: 0 }),
    };
    serialized = JSON.stringify(shrunkInbox);
    if (utf8ByteLength(serialized) <= MAX_META_CACHE_BYTES) return serialized;

    // Step 2: drop inbox items completely while keeping core workspace lists + groups.
    const noInbox: WorkspaceMetaDocument = { ...doc, inboxSnapshot: null };
    serialized = JSON.stringify(noInbox);
    if (utf8ByteLength(serialized) <= MAX_META_CACHE_BYTES) return serialized;
    doc = noInbox;
  }

  // Step 3: drop optional summaries/goals to preserve structural roster & groups.
  const minimal: WorkspaceMetaDocument = {
    ...doc,
    bots: doc.bots.map(({ summary: _s, role: _r, ...rest }) => rest),
    flows: doc.flows.map(({ goal: _g, scheduleSummary: _sc, ...rest }) => rest),
    schedules: (doc.schedules ?? []).slice(0, 50),
  };
  return JSON.stringify(minimal);
}

function serializePagesWithBudget(doc: WorkspacePagesDocument): string {
  let current: WorkspacePagesDocument = doc;
  let serialized = JSON.stringify(current);
  if (utf8ByteLength(serialized) <= MAX_PAGES_CACHE_BYTES) return serialized;

  const shrinkLimits: ReadonlyArray<{ sessions: number; groupSessions: number; messages: number }> = [
    { sessions: MAX_CACHED_SESSIONS, groupSessions: MAX_CACHED_GROUP_SESSIONS, messages: 15 },
    { sessions: 4, groupSessions: 2, messages: 15 },
    { sessions: 2, groupSessions: 1, messages: 10 },
  ];
  for (const step of shrinkLimits) {
    current = {
      ...doc,
      recentSessions: doc.recentSessions
        .slice(0, step.sessions)
        .map((s) => ({ ...s, messages: s.messages.slice(-step.messages) })),
      recentGroupSessions: (doc.recentGroupSessions ?? [])
        .slice(0, step.groupSessions)
        .map((s) => ({ ...s, messages: s.messages.slice(-step.messages) })),
    };
    serialized = JSON.stringify(current);
    if (utf8ByteLength(serialized) <= MAX_PAGES_CACHE_BYTES) return serialized;
  }

  // Final fallback: keep conversation lists only.
  return JSON.stringify({
    ...doc,
    recentSessions: [],
    recentGroupSessions: [],
  });
}

function extractHostIdFromCacheKey(key: string): string | null {
  if (key.startsWith(WORKSPACE_META_KEY_PREFIX)) return key.slice(WORKSPACE_META_KEY_PREFIX.length);
  if (key.startsWith(WORKSPACE_PAGES_KEY_PREFIX)) return key.slice(WORKSPACE_PAGES_KEY_PREFIX.length);
  if (key.startsWith(LEGACY_FRAME_KEY_PREFIX)) return key.slice(LEGACY_FRAME_KEY_PREFIX.length);
  return null;
}

export class WorkspaceFrameCache {
  private writeCounter = 0;
  private readonly pagesStorage: KeyValueStorage;
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly writeEpochByHost = new Map<string, number>();

  constructor(
    private readonly storage: KeyValueStorage,
    private readonly now: () => number = Date.now,
    pagesStorage?: KeyValueStorage,
  ) {
    this.pagesStorage = pagesStorage ?? storage;
  }

  private key(hostId: string): string {
    return `${LEGACY_FRAME_KEY_PREFIX}${hostId}`;
  }

  private metaKey(hostId: string): string {
    return `${WORKSPACE_META_KEY_PREFIX}${hostId}`;
  }

  private pagesKey(hostId: string): string {
    return `${WORKSPACE_PAGES_KEY_PREFIX}${hostId}`;
  }

  private nextWriteId(): string {
    this.writeCounter += 1;
    return `${this.now()}-${this.writeCounter}`;
  }

  private getHostEpoch(hostId: string): number {
    return this.writeEpochByHost.get(hostId) ?? 0;
  }

  /**
   * Immediately advances the write-epoch fence for `hostId` so any in-flight
   * async persist scheduled before a wipe/revocation becomes a no-op.
   */
  invalidateHost(hostId: string): number {
    const next = this.getHostEpoch(hostId) + 1;
    this.writeEpochByHost.set(hostId, next);
    return next;
  }

  private inOrder<T>(hostId: string, operation: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(hostId) ?? Promise.resolve();
    const next = prev.then(operation, operation);
    const tail = next.catch(() => undefined);
    this.queues.set(hostId, tail);
    void tail.then(() => {
      if (this.queues.get(hostId) === tail) {
        this.queues.delete(hostId);
      }
    });
    return next;
  }

  private async readLegacyV1(
    hostId: string,
    source: KeyValueStorage = this.storage,
  ): Promise<WorkspaceFrameDocument | null> {
    const raw = await Promise.resolve(source.getItem(this.key(hostId)));
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<WorkspaceFrameDocument> & { tasks?: CachedFlowSkeleton[] };
      if (!parsed || parsed.v !== 1 || parsed.hostId !== hostId || typeof parsed.savedAt !== 'number') {
        return null;
      }
      if (this.now() - parsed.savedAt > WORKSPACE_CACHE_TTL_MS) {
        await this.wipeHostUnlocked(hostId);
        return null;
      }
      return {
        v: 1,
        hostId: parsed.hostId,
        savedAt: parsed.savedAt,
        bots: Array.isArray(parsed.bots) ? sanitizeBots(parsed.bots) : [],
        botGroups: [],
        flowGroups: [],
        sidebarPrefs: null,
        groupChats: [],
        flows: Array.isArray(parsed.flows)
          ? sanitizeFlows(parsed.flows)
          : Array.isArray(parsed.tasks)
            ? sanitizeFlows(parsed.tasks)
            : [],
        schedules: [],
        hostMeta: null,
        inboxSnapshot: null,
        conversationsByBot: {},
        recentSessions: Array.isArray(parsed.recentSessions) ? parsed.recentSessions : [],
        recentGroupSessions: [],
      };
    } catch {
      return null;
    }
  }

  private async readMetaUnlocked(hostId: string): Promise<WorkspaceMetaSnapshot | null> {
    const rawMeta = await Promise.resolve(this.storage.getItem(this.metaKey(hostId)));
    const parsed = parseMetaDocument(rawMeta, hostId, this.now());
    if (parsed.expired) {
      await this.wipeHostUnlocked(hostId);
      return null;
    }
    if (parsed.snapshot) return parsed.snapshot;
    const legacy = await this.readLegacyV1(hostId, this.storage);
    if (!legacy) return null;
    return {
      hostId: legacy.hostId,
      savedAt: legacy.savedAt,
      bots: legacy.bots,
      botGroups: legacy.botGroups,
      flowGroups: legacy.flowGroups,
      sidebarPrefs: legacy.sidebarPrefs,
      groupChats: legacy.groupChats,
      flows: legacy.flows,
      schedules: legacy.schedules,
      hostMeta: legacy.hostMeta,
      inboxSnapshot: legacy.inboxSnapshot,
    };
  }

  private async readPagesUnlocked(hostId: string): Promise<WorkspacePagesSnapshot | null> {
    const rawPages = await Promise.resolve(this.pagesStorage.getItem(this.pagesKey(hostId)));
    const parsed = parsePagesDocument(rawPages, hostId, this.now());
    if (parsed.expired) {
      await Promise.resolve(this.pagesStorage.removeItem(this.pagesKey(hostId)));
      return null;
    }
    if (parsed.snapshot) return parsed.snapshot;
    const legacy = await this.readLegacyV1(hostId, this.pagesStorage);
    if (!legacy) return null;
    return {
      hostId: legacy.hostId,
      savedAt: legacy.savedAt,
      conversationsByBot: legacy.conversationsByBot,
      recentSessions: legacy.recentSessions,
      recentGroupSessions: legacy.recentGroupSessions,
    };
  }

  private async wipeHostUnlocked(hostId: string): Promise<void> {
    const removals: Array<Promise<void>> = [
      Promise.resolve(this.storage.removeItem(this.metaKey(hostId))),
      Promise.resolve(this.pagesStorage.removeItem(this.pagesKey(hostId))),
      Promise.resolve(this.storage.removeItem(this.key(hostId))),
    ];
    if (this.pagesStorage !== this.storage) {
      removals.push(
        Promise.resolve(this.storage.removeItem(this.pagesKey(hostId))),
        Promise.resolve(this.pagesStorage.removeItem(this.metaKey(hostId))),
        Promise.resolve(this.pagesStorage.removeItem(this.key(hostId))),
      );
    }
    await Promise.all(removals);
  }

  /**
   * Synchronous fast-path read for JSI-backed metadata storage (e.g. MMKV).
   * Returns `null` when the backing storage is asynchronous, empty, corrupt, or expired.
   */
  readSkeletonFastSync(hostId: string): WorkspaceMetaSnapshot | null {
    const maybeRaw = this.storage.getItem(this.metaKey(hostId));
    if (typeof maybeRaw !== 'string') return null;
    const parsed = parseMetaDocument(maybeRaw, hostId, this.now());
    if (parsed.expired) {
      void this.wipeHost(hostId).catch(() => {});
      return null;
    }
    return parsed.snapshot;
  }

  /**
   * Fast cold-start read that decodes only the lightweight workspace metadata
   * (BOTs, Flows, groups, sidebar prefs, group chats, schedules, ACL/capabilities,
   * and redacted Inbox summary) without touching heavier cached message pages.
   */
  async readSkeletonFast(hostId: string): Promise<WorkspaceMetaSnapshot | null> {
    return this.inOrder(hostId, () => this.readMetaUnlocked(hostId));
  }

  /**
   * Lazy background read of cached conversation lists and recent BOT/group message pages.
   */
  async readPages(hostId: string): Promise<WorkspacePagesSnapshot | null> {
    return this.inOrder(hostId, () => this.readPagesUnlocked(hostId));
  }

  /**
   * Full combined read of metadata + pages. Prefer `readSkeletonFast` + lazy `readPages`
   * on cold start so first-frame rendering never waits on large message pages.
   */
  async read(hostId: string): Promise<WorkspaceFrameDocument | null> {
    return this.inOrder(hostId, async () => {
      const meta = await this.readMetaUnlocked(hostId);
      if (!meta) return null;
      const pages = await this.readPagesUnlocked(hostId);
      return {
        v: 1,
        ...meta,
        conversationsByBot: pages?.conversationsByBot ?? {},
        recentSessions: pages?.recentSessions ?? [],
        recentGroupSessions: pages?.recentGroupSessions ?? [],
      };
    });
  }

  /**
   * Saves workspace metadata (BOTs, Flows, groups, sidebar prefs, group chats, schedules,
   * host ACL/capabilities, redacted Inbox) without reading or rewriting heavy message pages.
   */
  async saveSkeleton(hostId: string, patch: WorkspaceMetaPatch): Promise<WorkspaceMetaSnapshot | null> {
    const epoch = this.getHostEpoch(hostId);
    return this.inOrder(hostId, async () => {
      if (epoch !== this.getHostEpoch(hostId)) return null;
      const existing = await this.readMetaUnlocked(hostId);
      if (epoch !== this.getHostEpoch(hostId)) return null;

      const savedAt = this.now();
      const writeId = this.nextWriteId();
      const syncRevision =
        patch.syncRevision !== undefined ? sanitizeNonNegativeInt(patch.syncRevision) : existing?.syncRevision;
      const syncAclVersion =
        patch.syncAclVersion !== undefined ? sanitizeNonNegativeInt(patch.syncAclVersion) : existing?.syncAclVersion;
      const syncEpoch =
        patch.syncEpoch !== undefined
          ? sanitizeSyncEpoch(patch.syncEpoch)
          : patch.syncRevision !== undefined
            ? undefined
            : existing?.syncEpoch;
      const bots = sanitizeBots(patch.bots ?? existing?.bots ?? []);
      const botGroups = sanitizeBotGroups(patch.botGroups ?? existing?.botGroups ?? []);
      const flowGroups = sanitizeFlowGroups(patch.flowGroups ?? existing?.flowGroups ?? []);
      const sidebarPrefs =
        patch.sidebarPrefs !== undefined ? sanitizeSidebarPrefs(patch.sidebarPrefs) : (existing?.sidebarPrefs ?? null);
      const groupChats = sanitizeGroupChats(patch.groupChats ?? existing?.groupChats ?? []);
      const flows = sanitizeFlows(patch.flows ?? existing?.flows ?? []);
      const schedules = sanitizeSchedules(patch.schedules ?? existing?.schedules ?? []);
      const projects =
        patch.projects !== undefined
          ? sanitizeProjects(patch.projects)
          : existing?.projects !== undefined
            ? sanitizeProjects(existing.projects)
            : undefined;
      const hostMeta = patch.hostMeta !== undefined ? sanitizeHostMeta(patch.hostMeta) : (existing?.hostMeta ?? null);
      const inboxSnapshot =
        patch.inboxSnapshot !== undefined
          ? sanitizeInboxSnapshotForCache(patch.inboxSnapshot)
          : (existing?.inboxSnapshot ?? null);

      const metaDoc: WorkspaceMetaDocument = {
        v: 2,
        schemaRev: 3,
        hostId,
        savedAt,
        writeId,
        ...(syncRevision !== undefined ? { syncRevision } : {}),
        ...(syncAclVersion !== undefined ? { syncAclVersion } : {}),
        ...(syncEpoch ? { syncEpoch } : {}),
        bots,
        botGroups,
        flowGroups,
        sidebarPrefs,
        groupChats,
        flows,
        schedules,
        ...(projects !== undefined ? { projects } : {}),
        hostMeta,
        inboxSnapshot,
      };
      const serialized = serializeMetaWithBudget(metaDoc);
      if (epoch !== this.getHostEpoch(hostId)) return null;
      await Promise.resolve(this.storage.setItem(this.metaKey(hostId), serialized));
      if (epoch !== this.getHostEpoch(hostId)) {
        await Promise.resolve(this.storage.removeItem(this.metaKey(hostId))).catch(() => {});
        return null;
      }

      return {
        hostId,
        savedAt,
        writeId,
        ...(syncRevision !== undefined ? { syncRevision } : {}),
        ...(syncAclVersion !== undefined ? { syncAclVersion } : {}),
        ...(syncEpoch ? { syncEpoch } : {}),
        bots,
        botGroups,
        flowGroups,
        sidebarPrefs,
        groupChats,
        flows,
        schedules,
        ...(projects !== undefined ? { projects } : {}),
        hostMeta,
        inboxSnapshot,
      };
    });
  }

  /**
   * Saves a BOT session message snapshot into `pagesStorage` without touching `metaStorage`.
   */
  async saveSessionSnapshot(hostId: string, snapshot: CachedSessionSnapshot): Promise<void> {
    const epoch = this.getHostEpoch(hostId);
    await this.inOrder(hostId, async () => {
      if (epoch !== this.getHostEpoch(hostId)) return;
      const existing = await this.readPagesUnlocked(hostId);
      if (epoch !== this.getHostEpoch(hostId)) return;

      const trimmed: CachedSessionSnapshot = {
        botId: snapshot.botId,
        sessionId: snapshot.sessionId,
        ...(snapshot.title ? { title: snapshot.title.slice(0, 120) } : {}),
        lastSeq: snapshot.lastSeq,
        updatedAt: snapshot.updatedAt,
        messages: snapshot.messages.slice(-MAX_CACHED_MESSAGES_PER_SESSION).map((m) => {
          const normalizedTrigger = normalizeMessageTriggerMeta(m.trigger);
          return {
            id: m.id,
            role: m.role,
            text: m.text.slice(0, 4_000),
            createdAt: m.createdAt,
            ...(normalizedTrigger ? { trigger: normalizedTrigger } : {}),
          };
        }),
      };

      const filtered = (existing?.recentSessions ?? []).filter((s) => s.sessionId !== trimmed.sessionId);
      filtered.unshift(trimmed);
      const savedAt = this.now();
      const writeId = existing?.writeId ?? this.nextWriteId();
      const pagesDoc: WorkspacePagesDocument = {
        v: 2,
        schemaRev: 3,
        hostId,
        savedAt,
        writeId,
        conversationsByBot: existing?.conversationsByBot ?? {},
        recentSessions: filtered.slice(0, MAX_CACHED_SESSIONS),
        recentGroupSessions: existing?.recentGroupSessions ?? [],
      };
      const serialized = serializePagesWithBudget(pagesDoc);
      if (epoch !== this.getHostEpoch(hostId)) return;
      await Promise.resolve(this.pagesStorage.setItem(this.pagesKey(hostId), serialized));
      if (epoch !== this.getHostEpoch(hostId)) {
        await Promise.resolve(this.pagesStorage.removeItem(this.pagesKey(hostId))).catch(() => {});
      }
    });
  }

  /**
   * Saves a Group Chat session message snapshot into `pagesStorage`.
   */
  async saveGroupSessionSnapshot(hostId: string, snapshot: CachedGroupSessionSnapshot): Promise<void> {
    const epoch = this.getHostEpoch(hostId);
    await this.inOrder(hostId, async () => {
      if (epoch !== this.getHostEpoch(hostId)) return;
      const existing = await this.readPagesUnlocked(hostId);
      if (epoch !== this.getHostEpoch(hostId)) return;

      const trimmed: CachedGroupSessionSnapshot = {
        groupChatId: snapshot.groupChatId,
        sessionId: snapshot.sessionId,
        ...(snapshot.title ? { title: snapshot.title.slice(0, 120) } : {}),
        updatedAt: snapshot.updatedAt,
        messages: snapshot.messages.slice(-MAX_CACHED_MESSAGES_PER_SESSION).map((m) => ({
          id: m.id,
          seq: m.seq,
          sender: {
            kind: m.sender.kind,
            ...(m.sender.botId ? { botId: m.sender.botId } : {}),
            displayName: m.sender.displayName.slice(0, 80),
          },
          text: m.text.slice(0, 4_000),
          createdAt: m.createdAt,
        })),
      };

      const filtered = (existing?.recentGroupSessions ?? []).filter((s) => s.sessionId !== trimmed.sessionId);
      filtered.unshift(trimmed);
      const savedAt = this.now();
      const writeId = existing?.writeId ?? this.nextWriteId();
      const pagesDoc: WorkspacePagesDocument = {
        v: 2,
        schemaRev: 3,
        hostId,
        savedAt,
        writeId,
        conversationsByBot: existing?.conversationsByBot ?? {},
        recentSessions: existing?.recentSessions ?? [],
        recentGroupSessions: filtered.slice(0, MAX_CACHED_GROUP_SESSIONS),
      };
      const serialized = serializePagesWithBudget(pagesDoc);
      if (epoch !== this.getHostEpoch(hostId)) return;
      await Promise.resolve(this.pagesStorage.setItem(this.pagesKey(hostId), serialized));
      if (epoch !== this.getHostEpoch(hostId)) {
        await Promise.resolve(this.pagesStorage.removeItem(this.pagesKey(hostId))).catch(() => {});
      }
    });
  }

  /**
   * Saves sanitized conversation list metadata for one or more BOTs into `pagesStorage`.
   */
  async saveBotConversations(
    hostId: string,
    conversationsPatch: Record<string, CachedConversationMeta[]>,
  ): Promise<void> {
    const epoch = this.getHostEpoch(hostId);
    await this.inOrder(hostId, async () => {
      if (epoch !== this.getHostEpoch(hostId)) return;
      const existing = await this.readPagesUnlocked(hostId);
      if (epoch !== this.getHostEpoch(hostId)) return;

      const merged = sanitizeConversationsByBot({
        ...(existing?.conversationsByBot ?? {}),
        ...conversationsPatch,
      });
      const savedAt = this.now();
      const writeId = existing?.writeId ?? this.nextWriteId();
      const pagesDoc: WorkspacePagesDocument = {
        v: 2,
        schemaRev: 3,
        hostId,
        savedAt,
        writeId,
        conversationsByBot: merged,
        recentSessions: existing?.recentSessions ?? [],
        recentGroupSessions: existing?.recentGroupSessions ?? [],
      };
      const serialized = serializePagesWithBudget(pagesDoc);
      if (epoch !== this.getHostEpoch(hostId)) return;
      await Promise.resolve(this.pagesStorage.setItem(this.pagesKey(hostId), serialized));
      if (epoch !== this.getHostEpoch(hostId)) {
        await Promise.resolve(this.pagesStorage.removeItem(this.pagesKey(hostId))).catch(() => {});
      }
    });
  }

  /** Atomically wipes all cached skeletons and session snapshots for a host. */
  async wipeHost(hostId: string): Promise<void> {
    this.invalidateHost(hostId);
    await this.inOrder(hostId, () => this.wipeHostUnlocked(hostId));
  }

  /**
   * Garbage-collects orphaned cache entries for hosts no longer present in `validHostIds`.
   * Requires backing storage(s) to implement optional `listKeys()`.
   */
  async retainHosts(validHostIds: readonly string[]): Promise<number> {
    const keep = new Set(validHostIds);
    const orphanHosts = new Set<string>();
    const scan = async (store: KeyValueStorage) => {
      if (!store.listKeys) return;
      const keys = await Promise.resolve(store.listKeys());
      for (const k of keys) {
        const hostId = extractHostIdFromCacheKey(k);
        if (hostId && !keep.has(hostId)) {
          orphanHosts.add(hostId);
        }
      }
    };
    await scan(this.storage);
    if (this.pagesStorage !== this.storage) {
      await scan(this.pagesStorage);
    }
    for (const hostId of orphanHosts) {
      await this.wipeHost(hostId);
    }
    return orphanHosts.size;
  }
}
