import { resolveBotAvatar, resolveFlowAvatar } from '@tidehand/avatar-kit';
import {
  formatRemoteScheduleHuman,
  type CachedConversationMeta,
  type CachedGroupSessionSnapshot,
  type EffectiveAclView,
  type UnifiedInboxSnapshot,
  type WorkspaceFrameCache,
  type WorkspaceMetaPatch,
  type WorkspaceMetaSnapshot,
} from '@tidehand/remote-protocol';
import type { MobileLanguage } from '../../i18n';
import type { MobileBotSummary, MobileConversationItem } from '../bots/botChatStore';
import type { MobileFlowGroup, MobileFlowSummary, MobileScheduleSummary } from '../flows/flowStore';
import type { MobileBotGroup, MobileGroupChat, MobileGroupMessage, MobileSidebarPrefs } from '../groups/groupChatStore';
import type { MobileProjectSummary } from '../projects/projectClient';

export interface PersistedSyncCursor {
  revision: number;
  aclVersion: number;
  syncEpoch?: string;
}

export interface LiveWorkspaceMetaSource {
  bots: readonly MobileBotSummary[];
  botGroups: readonly MobileBotGroup[];
  flowGroups: readonly MobileFlowGroup[];
  sidebarPrefs: MobileSidebarPrefs | null;
  groupChats: readonly MobileGroupChat[];
  flows: readonly MobileFlowSummary[];
  schedules: readonly MobileScheduleSummary[];
  projects?: readonly MobileProjectSummary[];
  effectiveAcl: EffectiveAclView | null;
  hostCapabilities: ReadonlySet<string>;
  hostSummary: {
    botCount: number;
    flowCount: number;
    hostVersion?: string;
    hostCommit?: string;
    platform?: string;
  } | null;
  inboxSnapshot: UnifiedInboxSnapshot | null;
  language: MobileLanguage;
  syncCursor?: PersistedSyncCursor | null;
}

export interface HydratedMobileMetaState {
  bots: MobileBotSummary[];
  botGroups: MobileBotGroup[];
  flowGroups: MobileFlowGroup[];
  sidebarPrefs: MobileSidebarPrefs | null;
  groupChats: MobileGroupChat[];
  flows: MobileFlowSummary[];
  schedules: MobileScheduleSummary[];
  projects: MobileProjectSummary[];
  effectiveAcl: EffectiveAclView | null;
  hostCapabilities: ReadonlySet<string>;
  hostSummary: {
    botCount: number;
    flowCount: number;
    activeRunCount: number;
    pendingAttentionCount: number;
    serverTime: number;
    hostVersion?: string;
    hostCommit?: string;
    platform?: string;
  } | null;
  inboxSnapshot: UnifiedInboxSnapshot | null;
  syncCursor: PersistedSyncCursor | null;
}

/**
 * Projects live mobile workspace slices into a sanitized `WorkspaceMetaPatch`
 * suitable for fast encrypted persistence (MMKV / atomic FileKV).
 * Deliberately strips live-only execution fields so offline startup never renders stale running states.
 */
export function buildWorkspaceMetaPatch(source: LiveWorkspaceMetaSource): WorkspaceMetaPatch {
  const scheduleSummaryByFlow = new Map<string, string>();
  for (const rule of source.schedules) {
    if (rule.mode === 'flow' && rule.targetId) {
      scheduleSummaryByFlow.set(rule.targetId, formatRemoteScheduleHuman(rule, source.language));
    }
  }

  const normalizedSyncEpoch =
    typeof source.syncCursor?.syncEpoch === 'string' && source.syncCursor.syncEpoch.trim()
      ? source.syncCursor.syncEpoch.trim()
      : undefined;

  return {
    ...(source.syncCursor &&
    typeof source.syncCursor.revision === 'number' &&
    Number.isFinite(source.syncCursor.revision) &&
    source.syncCursor.revision >= 0
      ? {
          syncRevision: Math.floor(source.syncCursor.revision),
          syncAclVersion:
            typeof source.syncCursor.aclVersion === 'number' &&
            Number.isFinite(source.syncCursor.aclVersion) &&
            source.syncCursor.aclVersion >= 0
              ? Math.floor(source.syncCursor.aclVersion)
              : 0,
          ...(normalizedSyncEpoch ? { syncEpoch: normalizedSyncEpoch } : {}),
        }
      : {}),
    bots: source.bots.map((b) => ({
      id: b.id,
      name: b.name,
      ...(b.role ? { role: b.role } : {}),
      ...(b.summary ? { summary: b.summary } : {}),
      ...(b.workspaceLabel ? { workspaceLabel: b.workspaceLabel } : {}),
      ...(typeof b.hasWorkspace === 'boolean' ? { hasWorkspace: b.hasWorkspace } : {}),
      avatar: resolveBotAvatar(b),
      ...(typeof b.updatedAt === 'number' ? { updatedAt: b.updatedAt } : {}),
      ...(typeof b.lastActivityAt === 'number' ? { lastActivityAt: b.lastActivityAt } : {}),
      ...(b.lastMessagePreview ? { lastMessagePreview: b.lastMessagePreview } : {}),
      ...(typeof b.unreadCount === 'number' ? { unreadCount: b.unreadCount } : {}),
      ...(b.groupId ? { groupId: b.groupId } : {}),
      ...(typeof b.archived === 'boolean' ? { archived: b.archived } : {}),
      ...(b.permissionPolicy ? { permissionPolicy: b.permissionPolicy } : {}),
      ...(b.dedicatedPrincipalId ? { dedicatedPrincipalId: b.dedicatedPrincipalId } : {}),
      ...(typeof b.version === 'number' ? { version: b.version } : {}),
    })),
    botGroups: source.botGroups.map((g) => ({
      id: g.id,
      version: g.version,
      name: g.name,
      order: g.order,
    })),
    flowGroups: source.flowGroups.map((g) => ({
      id: g.id,
      version: g.version,
      name: g.name,
      order: g.order,
      createdAt: g.createdAt,
      updatedAt: g.updatedAt,
    })),
    sidebarPrefs: source.sidebarPrefs
      ? {
          id: source.sidebarPrefs.id,
          version: source.sidebarPrefs.version,
          sortMode: source.sidebarPrefs.sortMode,
          pins: source.sidebarPrefs.pins.map((p) => ({ kind: p.kind, id: p.id })),
          itemOrder: source.sidebarPrefs.itemOrder.map((p) => ({ kind: p.kind, id: p.id })),
        }
      : null,
    groupChats: source.groupChats.map((gc) => ({
      id: gc.id,
      version: gc.version,
      name: gc.name,
      ...(gc.summary ? { summary: gc.summary } : {}),
      ...(gc.groupId ? { groupId: gc.groupId } : {}),
      memberBotIds: [...gc.memberBotIds],
      leadBotId: gc.leadBotId,
      defaultResponder: gc.defaultResponder,
      ...(typeof gc.archived === 'boolean' ? { archived: gc.archived } : {}),
      ...(typeof gc.lastActivityAt === 'number' ? { lastActivityAt: gc.lastActivityAt } : {}),
      ...(gc.lastMessagePreview ? { lastMessagePreview: gc.lastMessagePreview } : {}),
      ...(typeof gc.unreadCount === 'number' ? { unreadCount: gc.unreadCount } : {}),
      ...(typeof gc.updatedAt === 'number' ? { updatedAt: gc.updatedAt } : {}),
    })),
    flows: source.flows.map((f) => ({
      id: f.id,
      name: f.name,
      ...(f.goal ? { goal: f.goal } : {}),
      avatar: resolveFlowAvatar(f),
      ...(scheduleSummaryByFlow.get(f.id) ? { scheduleSummary: scheduleSummaryByFlow.get(f.id) } : {}),
      ...(f.groupId ? { groupId: f.groupId } : {}),
      ...(typeof f.archived === 'boolean' ? { archived: f.archived } : {}),
      ...(typeof f.paused === 'boolean' ? { paused: f.paused } : {}),
      ...(Array.isArray(f.steps) ? { stepsCount: f.steps.length } : {}),
      ...((f.inputFields?.length ?? 0) > 0 || (f.inputPresets?.length ?? 0) > 0 ? { hasInputs: true } : {}),
      ...(f.latestRunStatus &&
      f.latestRunStatus !== 'running' &&
      f.latestRunStatus !== 'preparing' &&
      f.latestRunStatus !== 'queued'
        ? { latestRunStatus: f.latestRunStatus }
        : {}),
      ...(typeof f.latestRunAt === 'number' ? { latestRunAt: f.latestRunAt } : {}),
      ...(f.latestRunId ? { latestRunId: f.latestRunId } : {}),
      ...(typeof f.version === 'number' ? { version: f.version } : {}),
    })),
    schedules: source.schedules.map((s) => ({
      id: s.id,
      version: s.version,
      name: s.name,
      ...(s.ownerPrincipalId ? { ownerPrincipalId: s.ownerPrincipalId } : {}),
      mode: s.mode === 'bot' ? 'bot' : 'flow',
      ...(s.targetId ? { targetId: s.targetId } : {}),
      ...(s.sessionId ? { sessionId: s.sessionId } : {}),
      frequency: s.frequency,
      ...(s.date ? { date: s.date } : {}),
      ...(s.time ? { time: s.time } : {}),
      ...(typeof s.weekday === 'number' ? { weekday: s.weekday } : {}),
      ...(typeof s.minute === 'number' ? { minute: s.minute } : {}),
      ...(typeof s.dayOfMonth === 'number' ? { dayOfMonth: s.dayOfMonth } : {}),
      ...(typeof s.intervalMinutes === 'number' ? { intervalMinutes: s.intervalMinutes } : {}),
      ...(s.cronExpr ? { cronExpr: s.cronExpr } : {}),
      ...(s.timeZone ? { timeZone: s.timeZone } : {}),
      enabled: Boolean(s.enabled),
      ...(s.silentByDefault === true ? { silentByDefault: true } : {}),
      ...(s.channelDelivery ? { channelDelivery: s.channelDelivery } : {}),
      ...(typeof s.nextAt === 'number' ? { nextAt: s.nextAt } : {}),
      humanLabel: formatRemoteScheduleHuman(s, source.language),
      ...(s.lastOutcome ? { lastOutcome: s.lastOutcome } : {}),
    })),
    ...(source.projects !== undefined
      ? {
          projects: source.projects.map((p) => ({
            id: p.id,
            version: p.version,
            name: p.name,
            folderLabel: p.folderLabel,
            leadBotId: p.leadBotId,
            memberBotIds: [...p.memberBotIds],
            groupChatIds: [...p.groupChatIds],
            flowIds: [...p.flowIds],
            archived: Boolean(p.archived),
            lastActivityAt: p.lastActivityAt,
            ...(typeof p.pendingConsentCount === 'number' ? { pendingConsentCount: p.pendingConsentCount } : {}),
            ...(p.remoteGrantMode ? { remoteGrantMode: p.remoteGrantMode } : {}),
            ...(p.inboxDir ? { inboxDir: p.inboxDir } : {}),
          })),
        }
      : {}),
    hostMeta: {
      ...(source.effectiveAcl ? { effectiveAcl: source.effectiveAcl } : {}),
      hostCapabilities: [...source.hostCapabilities],
      ...(source.hostSummary?.hostVersion ? { hostVersion: source.hostSummary.hostVersion } : {}),
      ...(source.hostSummary?.hostCommit ? { hostCommit: source.hostSummary.hostCommit } : {}),
      ...(source.hostSummary?.platform ? { platform: source.hostSummary.platform } : {}),
      botCount: source.hostSummary?.botCount ?? source.bots.length,
      flowCount: source.hostSummary?.flowCount ?? source.flows.length,
    },
    inboxSnapshot: source.inboxSnapshot,
  };
}

/**
 * Reconstructs mobile UI store state from a cached `WorkspaceMetaSnapshot`.
 */
export function projectMetaSnapshotToMobileState(meta: WorkspaceMetaSnapshot): HydratedMobileMetaState {
  const bots: MobileBotSummary[] = meta.bots.map((b) => ({
    id: b.id,
    name: b.name,
    role: b.role,
    summary: b.summary,
    workspaceLabel: b.workspaceLabel,
    hasWorkspace: b.hasWorkspace,
    avatar: resolveBotAvatar(b),
    updatedAt: b.updatedAt,
    lastActivityAt: b.lastActivityAt,
    lastMessagePreview: b.lastMessagePreview,
    unreadCount: b.unreadCount,
    groupId: b.groupId,
    archived: b.archived,
    permissionPolicy: b.permissionPolicy,
    dedicatedPrincipalId: b.dedicatedPrincipalId,
    version: b.version,
  }));

  const botGroups: MobileBotGroup[] = meta.botGroups.map((g) => ({
    id: g.id,
    version: g.version,
    name: g.name,
    order: g.order,
  }));

  const flowGroups: MobileFlowGroup[] = meta.flowGroups.map((g) => ({
    id: g.id,
    version: g.version,
    name: g.name,
    order: g.order,
    createdAt: g.createdAt ?? meta.savedAt,
    updatedAt: g.updatedAt ?? meta.savedAt,
  }));

  const sidebarPrefs: MobileSidebarPrefs | null = meta.sidebarPrefs
    ? {
        id: meta.sidebarPrefs.id,
        version: meta.sidebarPrefs.version,
        sortMode: meta.sidebarPrefs.sortMode,
        pins: meta.sidebarPrefs.pins.map((p) => ({ kind: p.kind, id: p.id })),
        itemOrder: meta.sidebarPrefs.itemOrder.map((p) => ({ kind: p.kind, id: p.id })),
      }
    : null;

  const groupChats: MobileGroupChat[] = meta.groupChats.map((gc) => ({
    id: gc.id,
    version: gc.version,
    name: gc.name,
    summary: gc.summary,
    groupId: gc.groupId,
    memberBotIds: [...gc.memberBotIds],
    leadBotId: gc.leadBotId,
    defaultResponder: gc.defaultResponder,
    archived: gc.archived,
    lastActivityAt: gc.lastActivityAt,
    lastMessagePreview: gc.lastMessagePreview,
    unreadCount: gc.unreadCount,
    updatedAt: gc.updatedAt,
  }));

  const flows: MobileFlowSummary[] = meta.flows.map((f) => ({
    id: f.id,
    version: f.version ?? 0,
    name: f.name,
    goal: f.goal,
    avatar: resolveFlowAvatar(f),
    groupId: f.groupId,
    archived: f.archived,
    paused: f.paused,
    ...(typeof f.stepsCount === 'number' ? { cachedStepCount: f.stepsCount } : {}),
    ...(f.hasInputs ? { cachedHasInputs: true } : {}),
    latestRunStatus:
      f.latestRunStatus &&
      f.latestRunStatus !== 'running' &&
      f.latestRunStatus !== 'preparing' &&
      f.latestRunStatus !== 'queued'
        ? f.latestRunStatus
        : undefined,
    latestRunAt: f.latestRunAt,
    latestRunId: f.latestRunId,
  }));

  const schedules: MobileScheduleSummary[] = meta.schedules.map((s) => ({
    id: s.id,
    version: s.version ?? 0,
    name: s.name ?? '',
    ...(s.ownerPrincipalId ? { ownerPrincipalId: s.ownerPrincipalId } : {}),
    mode: s.mode,
    targetId: s.targetId,
    ...(s.sessionId ? { sessionId: s.sessionId } : {}),
    frequency: s.frequency ?? 'daily',
    ...(s.date ? { date: s.date } : {}),
    ...(s.time ? { time: s.time } : {}),
    ...(typeof s.weekday === 'number' ? { weekday: s.weekday } : {}),
    ...(typeof s.minute === 'number' ? { minute: s.minute } : {}),
    ...(typeof s.dayOfMonth === 'number' ? { dayOfMonth: s.dayOfMonth } : {}),
    ...(typeof s.intervalMinutes === 'number' ? { intervalMinutes: s.intervalMinutes } : {}),
    ...(s.cronExpr ? { cronExpr: s.cronExpr } : {}),
    ...(s.timeZone ? { timeZone: s.timeZone } : {}),
    enabled: s.enabled,
    ...(s.silentByDefault === true ? { silentByDefault: true } : {}),
    ...(s.channelDelivery ? { channelDelivery: s.channelDelivery } : {}),
    nextAt: s.nextAt,
    lastOutcome: s.lastOutcome,
  }));

  const projects: MobileProjectSummary[] = (meta.projects ?? []).map((p) => ({
    id: p.id,
    version: p.version,
    name: p.name,
    folderLabel: p.folderLabel,
    leadBotId: p.leadBotId,
    memberBotIds: [...p.memberBotIds],
    groupChatIds: [...p.groupChatIds],
    flowIds: [...p.flowIds],
    archived: Boolean(p.archived),
    lastActivityAt: p.lastActivityAt,
    ...(typeof p.pendingConsentCount === 'number' ? { pendingConsentCount: p.pendingConsentCount } : {}),
    ...(p.remoteGrantMode ? { remoteGrantMode: p.remoteGrantMode } : {}),
    ...(p.inboxDir ? { inboxDir: p.inboxDir } : {}),
  }));

  const effectiveAcl = meta.hostMeta?.effectiveAcl ?? null;
  const hostCapabilities = new Set<string>(meta.hostMeta?.hostCapabilities ?? []);
  const hostSummary = meta.hostMeta
    ? {
        botCount: meta.hostMeta.botCount ?? bots.length,
        flowCount: meta.hostMeta.flowCount ?? flows.length,
        activeRunCount: 0,
        pendingAttentionCount: meta.inboxSnapshot?.counts.actionable ?? 0,
        serverTime: meta.savedAt,
        hostVersion: meta.hostMeta.hostVersion,
        hostCommit: meta.hostMeta.hostCommit,
        platform: meta.hostMeta.platform,
      }
    : null;

  const syncEpoch = typeof meta.syncEpoch === 'string' && meta.syncEpoch.trim() ? meta.syncEpoch.trim() : undefined;
  const syncCursor =
    typeof meta.syncRevision === 'number' && Number.isFinite(meta.syncRevision) && meta.syncRevision >= 0 && syncEpoch
      ? {
          revision: Math.floor(meta.syncRevision),
          aclVersion:
            typeof meta.syncAclVersion === 'number' && Number.isFinite(meta.syncAclVersion) && meta.syncAclVersion >= 0
              ? Math.floor(meta.syncAclVersion)
              : 0,
          syncEpoch,
        }
      : null;

  return {
    bots,
    botGroups,
    flowGroups,
    sidebarPrefs,
    groupChats,
    flows,
    schedules,
    projects,
    effectiveAcl,
    hostCapabilities,
    hostSummary,
    inboxSnapshot: meta.inboxSnapshot,
    syncCursor,
  };
}

export function toCacheableConversations(
  botId: string,
  convs: readonly MobileConversationItem[],
): CachedConversationMeta[] {
  return convs.map((c) => ({
    id: c.id,
    botId: c.botId || botId,
    title: c.title || 'Session',
    ...(typeof c.ownerPrincipalId === 'string' && c.ownerPrincipalId.trim()
      ? { ownerPrincipalId: c.ownerPrincipalId.trim() }
      : {}),
    ...(typeof c.updatedAt === 'number' ? { updatedAt: c.updatedAt } : {}),
    ...(typeof c.pinned === 'boolean' ? { pinned: c.pinned } : {}),
    ...(typeof c.archived === 'boolean' ? { archived: c.archived } : {}),
  }));
}

export function toCacheableGroupMessages(
  messages: readonly MobileGroupMessage[],
): CachedGroupSessionSnapshot['messages'] {
  return messages.map((m) => ({
    id: m.id,
    seq: m.seq,
    sender: {
      kind: m.sender.kind,
      ...(m.sender.botId ? { botId: m.sender.botId } : {}),
      displayName: m.sender.displayName,
    },
    text: m.text,
    createdAt: m.createdAt,
  }));
}

/**
 * Debounced, content-deduplicated metadata persister with immediate flush on app background
 * and clean cancellation upon host switch/removal/revocation.
 */
export function createDebouncedMetaPersister(cache: WorkspaceFrameCache, debounceMs = 1_000) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const pendingCollectors = new Map<string, () => WorkspaceMetaPatch | null>();
  const lastSignatureByHost = new Map<string, string>();

  async function writeHostNow(hostId: string, collect?: () => WorkspaceMetaPatch | null): Promise<void> {
    const timer = timers.get(hostId);
    if (timer) {
      clearTimeout(timer);
      timers.delete(hostId);
    }
    const fn = collect ?? pendingCollectors.get(hostId);
    pendingCollectors.delete(hostId);
    if (!fn) return;
    const patch = fn();
    if (!patch) return;
    const signature = JSON.stringify(patch);
    if (lastSignatureByHost.get(hostId) === signature) return;
    const saved = await cache.saveSkeleton(hostId, patch).catch(() => null);
    if (saved) {
      lastSignatureByHost.set(hostId, signature);
    }
  }

  return {
    schedule(hostId: string, collect: () => WorkspaceMetaPatch | null): void {
      pendingCollectors.set(hostId, collect);
      const existing = timers.get(hostId);
      if (existing) clearTimeout(existing);
      const timer = setTimeout(() => {
        timers.delete(hostId);
        void writeHostNow(hostId);
      }, debounceMs);
      timers.set(hostId, timer);
    },

    async flushHost(hostId: string): Promise<void> {
      if (!pendingCollectors.has(hostId) && !timers.has(hostId)) return;
      await writeHostNow(hostId);
    },

    async flushAll(): Promise<void> {
      const ids = [...new Set([...timers.keys(), ...pendingCollectors.keys()])];
      await Promise.all(ids.map((id) => writeHostNow(id)));
    },

    cancelHost(hostId: string): void {
      const timer = timers.get(hostId);
      if (timer) {
        clearTimeout(timer);
        timers.delete(hostId);
      }
      pendingCollectors.delete(hostId);
      lastSignatureByHost.delete(hostId);
    },

    recordSaved(hostId: string, patch: WorkspaceMetaPatch): void {
      lastSignatureByHost.set(hostId, JSON.stringify(patch));
    },

    resetSignatures(): void {
      lastSignatureByHost.clear();
    },
  };
}
