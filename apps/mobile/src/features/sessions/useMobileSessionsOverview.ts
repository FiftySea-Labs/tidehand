import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import {
  DEFAULT_RECENT_SESSIONS_LIMIT,
  EXPANDED_RECENT_SESSIONS_LIMIT,
  isSessionNeedsAttention,
  partitionUnifiedSessions,
  type SessionHubItemLike,
  type SessionHubStatusFilter,
} from '@tidehand/composer-kit';
import type { SessionsOverviewResponseDto, UnifiedSessionItemDto } from '@tidehand/remote-protocol';
import { useShallow } from 'zustand/react/shallow';
import { useRemoteActions } from '../../context/RemoteAppContext';
import { useAttentionStore, useHostSessionStore, useMobileLanguage, useRosterStore } from '../../stores/remoteStores';
import { useSessionsPrefsStore } from './sessionsPrefsStore';

export type MobileSessionsQuickFilter = 'all' | 'attention' | 'pinned' | 'workspaces';

export type MobileSessionsFlatRow =
  | {
      key: string;
      kind: 'sectionHeader';
      zoneKey?: string;
      title: string;
      count?: number;
      collapsible?: boolean;
      collapsed?: boolean;
    }
  | {
      key: string;
      kind: 'recentToggle';
      expanded: boolean;
      remainingCount: number;
    }
  | {
      key: string;
      kind: 'workspaceHeader';
      id: string;
      groupKind: 'unscoped_bots' | 'project' | 'bot' | 'group' | 'today' | 'week' | 'earlier';
      title: string;
      count: number;
      collapsed: boolean;
    }
  | {
      key: string;
      kind: 'session';
      item: UnifiedSessionItemDto;
      hideProjectTag: boolean;
      hideEntityTag: boolean;
    };

const TERMINAL_RUN_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'interrupted']);

export function useMobileSessionsOverview(options?: { isFocused?: boolean; activeSessionId?: string | null }) {
  const actions = useRemoteActions();
  const language = useMobileLanguage();
  const { activeHost, connectionState, effectiveAcl } = useHostSessionStore(
    useShallow((s) => ({
      activeHost: s.activeHost,
      connectionState: s.connectionState,
      effectiveAcl: s.effectiveAcl,
    })),
  );
  const { bots, groupChats } = useRosterStore(
    useShallow((s) => ({
      bots: s.bots,
      groupChats: s.groupChats,
    })),
  );
  const attentionCount = useAttentionStore((s) => s.attentions.length);

  const {
    collapsedKeys: collapsedGroups,
    groupBy,
    density,
    includeAutomation,
    hydrateHost,
    toggleCollapsed: toggleGroupCollapsed,
    setKeyCollapsed,
    setGroupBy,
    setDensity,
    setIncludeAutomation,
  } = useSessionsPrefsStore(
    useShallow((s) => ({
      collapsedKeys: s.collapsedKeys,
      groupBy: s.groupBy,
      density: s.density,
      includeAutomation: s.includeAutomation,
      hydrateHost: s.hydrateHost,
      toggleCollapsed: s.toggleCollapsed,
      setKeyCollapsed: s.setKeyCollapsed,
      setGroupBy: s.setGroupBy,
      setDensity: s.setDensity,
      setIncludeAutomation: s.setIncludeAutomation,
    })),
  );

  // Lightweight live activity signature so staying on the Sessions screen automatically
  // refreshes when any reply, unread state, or title updates arrive over topic events.
  const liveActivitySignature = useMemo(() => {
    let latestTs = 0;
    let totalUnread = 0;
    let previewHash = 0;
    for (const b of bots) {
      const ts = b.lastActivityAt ?? b.updatedAt ?? 0;
      if (ts > latestTs) latestTs = ts;
      totalUnread += b.unreadCount ?? 0;
      if (b.lastMessagePreview) previewHash += b.lastMessagePreview.length;
    }
    for (const g of groupChats) {
      const ts = g.lastActivityAt ?? g.updatedAt ?? 0;
      if (ts > latestTs) latestTs = ts;
      totalUnread += g.unreadCount ?? 0;
      if (g.lastMessagePreview) previewHash += g.lastMessagePreview.length;
    }
    return `${bots.length}:${groupChats.length}:${attentionCount}:${latestTs}:${totalUnread}:${previewHash}`;
  }, [attentionCount, bots, groupChats]);

  const [overview, setOverview] = useState<SessionsOverviewResponseDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [statusFilter, setStatusFilter] = useState<SessionHubStatusFilter>('active');
  const [quickFilter, setQuickFilter] = useState<MobileSessionsQuickFilter>('all');
  const [query, setQuery] = useState('');
  const [recentExpanded, setRecentExpanded] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [optimisticPatches, setOptimisticPatches] = useState<
    Record<string, Partial<UnifiedSessionItemDto> & { _deleted?: boolean }>
  >({});

  const hostId = activeHost?.hostId ?? 'none';
  const fetchSeqRef = useRef(0);
  const attentionBaselineReadyRef = useRef(false);
  const seenAttentionKeysRef = useRef<Set<string>>(new Set());

  // 60-second clock tick for live relative timestamps (paused while backgrounded or unfocused).
  useEffect(() => {
    if (options?.isFocused === false) return;
    setNowMs(Date.now());
    let interval: ReturnType<typeof setInterval> | null = setInterval(() => setNowMs(Date.now()), 60_000);
    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        setNowMs(Date.now());
        if (!interval) interval = setInterval(() => setNowMs(Date.now()), 60_000);
      } else if (interval) {
        clearInterval(interval);
        interval = null;
      }
    });
    return () => {
      if (interval) clearInterval(interval);
      sub.remove();
    };
  }, [options?.isFocused]);

  const refresh = useCallback(
    async (isPull = false) => {
      const seq = ++fetchSeqRef.current;
      if (isPull) setRefreshing(true);
      try {
        const res = await actions.fetchSessionsOverview({
          status: statusFilter === 'archived' ? 'archived' : statusFilter === 'all' ? 'all' : 'active',
          includeAutomation,
        });
        if (seq !== fetchSeqRef.current) return;
        if (res) {
          setOverview(res);
          setOptimisticPatches({});
        }
      } finally {
        if (seq === fetchSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [actions, includeAutomation, statusFilter],
  );

  // Hydrate persisted per-host preferences and reset transient view state on host switch.
  useEffect(() => {
    void hydrateHost(activeHost?.hostId ?? null);
    setOverview(null);
    setOptimisticPatches({});
    setQuery('');
    setRecentExpanded(false);
    attentionBaselineReadyRef.current = false;
    seenAttentionKeysRef.current = new Set();
    setLoading(true);
    void refresh(false);
  }, [activeHost?.hostId, hostId, hydrateHost, refresh]);

  // Re-fetch real `sessions.overview` as soon as the host transport comes online so cold-start
  // screens (especially iPad's docked `TabletSessionsMasterPane`) never stay stuck on a legacy fallback.
  useEffect(() => {
    if (connectionState.kind !== 'online') return;
    void refresh(false);
  }, [connectionState.kind, hostId, refresh]);

  // Throttled live sync whenever workspace activity or screen focus changes.
  useEffect(() => {
    if (options?.isFocused === false) return;
    const timer = setTimeout(() => {
      void refresh(false);
    }, 200);
    return () => clearTimeout(timer);
  }, [liveActivitySignature, options?.isFocused, refresh]);

  const effectiveItems = useMemo(() => {
    const raw = overview?.items ?? [];
    if (Object.keys(optimisticPatches).length === 0) return raw;
    const out: UnifiedSessionItemDto[] = [];
    for (const item of raw) {
      const patch = optimisticPatches[`${item.kind}:${item.entityId}:${item.sessionId}`];
      if (!patch) {
        out.push(item);
        continue;
      }
      if (patch._deleted) continue;
      out.push({ ...item, ...patch });
    }
    return out;
  }, [optimisticPatches, overview?.items]);

  const selectedSessionKey = useMemo(() => {
    const sid = options?.activeSessionId;
    if (!sid) return undefined;
    const match = effectiveItems.find((item) => item.sessionId === sid);
    return match ? `${match.kind}:${match.entityId}:${match.sessionId}` : undefined;
  }, [effectiveItems, options?.activeSessionId]);

  const partitioned = useMemo(
    () =>
      partitionUnifiedSessions(effectiveItems, overview?.workspaces ?? [], {
        statusFilter,
        groupBy,
        includeAutomation,
        query,
        recentLimit: recentExpanded ? EXPANDED_RECENT_SESSIONS_LIMIT : DEFAULT_RECENT_SESSIONS_LIMIT,
        selectedSessionKey,
        nowMs,
      }),
    [
      effectiveItems,
      groupBy,
      includeAutomation,
      nowMs,
      overview?.workspaces,
      query,
      recentExpanded,
      selectedSessionKey,
      statusFilter,
    ],
  );

  // Auto-re-expand `Needs you` ONLY when a genuinely new attention session arrives after initial hydration
  // (using unfiltered `effectiveItems` so cold-start hydration or clearing a search query never overrides a saved collapse).
  useEffect(() => {
    if (!overview) return;
    const currentKeys = effectiveItems
      .filter((item) => isSessionNeedsAttention(item))
      .map((item) => `${item.kind}:${item.entityId}:${item.sessionId}`);
    if (!attentionBaselineReadyRef.current) {
      attentionBaselineReadyRef.current = true;
      seenAttentionKeysRef.current = new Set(currentKeys);
      return;
    }
    const hasNew = currentKeys.some((k) => !seenAttentionKeysRef.current.has(k));
    seenAttentionKeysRef.current = new Set(currentKeys);
    if (hasNew && collapsedGroups['sec:attention']) {
      setKeyCollapsed('sec:attention', false);
    }
  }, [collapsedGroups, effectiveItems, overview, setKeyCollapsed]);

  const patchItem = useCallback(
    (
      item: Pick<SessionHubItemLike, 'kind' | 'entityId' | 'sessionId'>,
      patch: Partial<UnifiedSessionItemDto> & { _deleted?: boolean },
    ) => {
      const key = `${item.kind}:${item.entityId}:${item.sessionId}`;
      setOptimisticPatches((prev) => ({
        ...prev,
        [key]: { ...(prev[key] ?? {}), ...patch },
      }));
    },
    [],
  );

  const canWriteItem = useCallback(
    (item: Pick<UnifiedSessionItemDto, 'kind' | 'entityId'>): boolean => {
      if (!effectiveAcl || effectiveAcl.isOwner) return true;
      if (item.kind === 'bot') {
        const mode = effectiveAcl.botModes?.[item.entityId];
        return mode === 'chat_isolated' || mode === 'chat_shared' || mode === 'dedicated';
      }
      const gMode = effectiveAcl.groupModes?.[item.entityId];
      return gMode === 'chat_isolated' || gMode === 'chat_shared';
    },
    [effectiveAcl],
  );

  const togglePin = useCallback(
    async (item: UnifiedSessionItemDto) => {
      const nextPinned = !item.pinned;
      patchItem(item, { pinned: nextPinned });
      try {
        if (item.kind === 'bot') {
          await actions.setConversationPinned(item.entityId, item.sessionId, nextPinned);
        } else {
          await actions.setGroupSessionPinned(item.entityId, item.sessionId, nextPinned);
        }
        void refresh(false);
      } catch {
        patchItem(item, { pinned: item.pinned });
      }
    },
    [actions, patchItem, refresh],
  );

  const markSessionRead = useCallback(
    async (item: UnifiedSessionItemDto) => {
      try {
        if (item.kind === 'bot') {
          await actions.markConversationRead(item.entityId, item.sessionId);
        } else {
          await actions.markGroupSessionRead(item.entityId, item.sessionId);
        }
        void refresh(false);
      } catch {
        // Ignore transient network errors; pull-to-refresh reconciles.
      }
    },
    [actions, refresh],
  );

  const stopSession = useCallback(
    async (item: UnifiedSessionItemDto) => {
      try {
        const runs = await actions.listRuns(item.kind === 'bot' ? { botId: item.entityId, limit: 20 } : { limit: 30 });
        const activeRun = runs.find((run) => {
          if (TERMINAL_RUN_STATUSES.has(run.status)) return false;
          const target = run.request?.target;
          return item.kind === 'bot'
            ? target?.sessionId === item.sessionId
            : (target?.groupSessionId ?? target?.sessionId) === item.sessionId;
        });
        if (!activeRun) return;
        await actions.cancelRun(activeRun.id);
        void refresh(false);
      } catch {
        // Ignore transient errors.
      }
    },
    [actions, refresh],
  );

  const renameSession = useCallback(
    async (item: UnifiedSessionItemDto, nextTitle: string) => {
      const trimmed = nextTitle.trim();
      if (!trimmed) return;
      patchItem(item, { title: trimmed });
      try {
        if (item.kind === 'bot') {
          await actions.renameBotConversation(item.entityId, item.sessionId, trimmed);
        } else {
          await actions.renameGroupSession(item.entityId, item.sessionId, trimmed);
        }
        void refresh(false);
      } catch {
        patchItem(item, { title: item.title });
        throw new Error('rename_failed');
      }
    },
    [actions, patchItem, refresh],
  );

  const regenerateTitle = useCallback(
    async (item: UnifiedSessionItemDto) => {
      patchItem(item, { titleNaming: true });
      try {
        if (item.kind === 'bot') {
          await actions.regenerateBotSessionTitle(item.entityId, item.sessionId);
        } else {
          await actions.regenerateGroupSessionTitle(item.entityId, item.sessionId);
        }
        void refresh(false);
      } catch {
        patchItem(item, { titleNaming: false });
      }
    },
    [actions, patchItem, refresh],
  );

  const archiveSession = useCallback(
    async (item: UnifiedSessionItemDto) => {
      patchItem(item, { archived: true, pinned: false });
      try {
        if (item.kind === 'bot') {
          await actions.archiveBotConversation(item.entityId, item.sessionId);
        } else {
          await actions.archiveGroupSession(item.entityId, item.sessionId);
        }
        void refresh(false);
      } catch {
        patchItem(item, { archived: false, pinned: item.pinned });
      }
    },
    [actions, patchItem, refresh],
  );

  const restoreSession = useCallback(
    async (item: UnifiedSessionItemDto) => {
      patchItem(item, { archived: false });
      try {
        if (item.kind === 'bot') {
          await actions.restoreConversation(item.entityId, item.sessionId);
        } else {
          await actions.restoreGroupSession(item.entityId, item.sessionId);
        }
        void refresh(false);
      } catch {
        patchItem(item, { archived: true });
      }
    },
    [actions, patchItem, refresh],
  );

  const deleteSession = useCallback(
    async (item: UnifiedSessionItemDto) => {
      patchItem(item, { _deleted: true });
      try {
        if (item.kind === 'bot') {
          await actions.deleteConversation(item.entityId, item.sessionId);
        } else {
          await actions.deleteGroupSession(item.entityId, item.sessionId);
        }
        void refresh(false);
      } catch {
        patchItem(item, { _deleted: false });
        throw new Error('delete_failed');
      }
    },
    [actions, patchItem, refresh],
  );

  const createSession = useCallback(
    async (target: {
      kind: 'bot' | 'group';
      entityId: string;
      projectId?: string;
    }): Promise<{
      kind: 'bot' | 'group';
      entityId: string;
      sessionId: string;
      projectId?: string;
    } | null> => {
      const existingEmpty = effectiveItems.find(
        (item) =>
          !item.archived &&
          item.purpose === 'chat' &&
          item.kind === target.kind &&
          item.entityId === target.entityId &&
          (item.projectId ?? '') === (target.projectId ?? '') &&
          item.turnCount === 0 &&
          item.runtimeSummary.state === 'idle',
      );
      if (existingEmpty) {
        return {
          kind: existingEmpty.kind,
          entityId: existingEmpty.entityId,
          sessionId: existingEmpty.sessionId,
          ...(existingEmpty.projectId ? { projectId: existingEmpty.projectId } : {}),
        };
      }
      if (target.kind === 'bot') {
        const created = await actions.createBotConversation(
          target.entityId,
          undefined,
          target.projectId ? { projectId: target.projectId } : undefined,
        );
        if (!created) return null;
        void refresh(false);
        return {
          kind: 'bot',
          entityId: target.entityId,
          sessionId: created.id,
          ...(target.projectId ? { projectId: target.projectId } : {}),
        };
      }
      const created = await actions.createGroupSession(
        target.entityId,
        undefined,
        target.projectId ? { projectId: target.projectId } : undefined,
      );
      if (!created) return null;
      void refresh(false);
      return {
        kind: 'group',
        entityId: target.entityId,
        sessionId: created.id,
        ...(target.projectId ? { projectId: target.projectId } : {}),
      };
    },
    [actions, effectiveItems, refresh],
  );

  const activeBots = useMemo(
    () => bots.filter((b) => !b.archived && canWriteItem({ kind: 'bot', entityId: b.id })),
    [bots, canWriteItem],
  );
  const activeGroups = useMemo(
    () => groupChats.filter((g) => !g.archived && canWriteItem({ kind: 'group', entityId: g.id })),
    [canWriteItem, groupChats],
  );
  const canWrite = Boolean(effectiveAcl?.isOwner ?? true) || activeBots.length > 0 || activeGroups.length > 0;
  const allowGlobalSearch = Boolean(effectiveAcl?.isOwner ?? true);
  const hasNonDefaultFilter =
    statusFilter !== 'active' || groupBy !== 'workspace' || density !== 'comfortable' || includeAutomation;

  return {
    language,
    activeHost,
    connectionState,
    canWrite,
    canWriteItem,
    allowGlobalSearch,
    bots: activeBots,
    groupChats: activeGroups,
    overview,
    loading,
    refreshing,
    statusFilter,
    setStatusFilter,
    groupBy,
    setGroupBy,
    density,
    setDensity,
    includeAutomation,
    setIncludeAutomation,
    hasNonDefaultFilter,
    quickFilter,
    setQuickFilter,
    query,
    setQuery,
    recentExpanded,
    setRecentExpanded,
    nowMs,
    collapsedGroups,
    toggleGroupCollapsed,
    partitioned,
    refresh,
    togglePin,
    markSessionRead,
    stopSession,
    renameSession,
    regenerateTitle,
    archiveSession,
    restoreSession,
    deleteSession,
    createSession,
  };
}
