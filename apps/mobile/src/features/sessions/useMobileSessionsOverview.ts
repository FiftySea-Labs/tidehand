import { useCachedSessions } from './useCachedSessions';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import {
  DEFAULT_RECENT_SESSIONS_LIMIT,
  EXPANDED_RECENT_SESSIONS_LIMIT,
  isSessionNeedsAttention,
  partitionUnifiedSessions,
  type SessionHubItemLike,
} from '@tidehand/composer-kit';
import {
  formatSessionCacheTime,
  buildEffectiveAclSignature,
  isReusableEmptySession,
  type UnifiedSessionItemDto,
} from '@tidehand/remote-protocol';
import { useShallow } from 'zustand/react/shallow';
import { mobileToast } from '../../components/toast/toastStore';
import { useRemoteActions } from '../../context/RemoteAppContext';
import { tMobile } from '../../i18n';
import { useAttentionStore, useHostSessionStore, useMobileLanguage, useRosterStore } from '../../stores/remoteStores';
import { scopedSessionsView, failedSessionResponse, type ScopedSessionsResponse } from './sessionQueryState';
import { cancelSessionTask } from './cancelSessionTask';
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
      inAttentionZone?: boolean;
    };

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
    statusFilter: preferredStatus,
    refreshNonce,
    hydrateHostSync,
    hydrateHost,
    toggleCollapsed: toggleGroupCollapsed,
    setKeyCollapsed,
    setGroupBy,
    setDensity,
    setIncludeAutomation,
    setStatusFilter,
    setLatestOverviewItems,
    bumpRefreshNonce,
  } = useSessionsPrefsStore(
    useShallow((s) => ({
      collapsedKeys: s.collapsedKeys,
      groupBy: s.groupBy,
      density: s.density,
      includeAutomation: s.includeAutomation,
      statusFilter: s.statusFilter,
      refreshNonce: s.refreshNonce,
      hydrateHostSync: s.hydrateHostSync,
      hydrateHost: s.hydrateHost,
      toggleCollapsed: s.toggleCollapsed,
      setKeyCollapsed: s.setKeyCollapsed,
      setGroupBy: s.setGroupBy,
      setDensity: s.setDensity,
      setIncludeAutomation: s.setIncludeAutomation,
      setStatusFilter: s.setStatusFilter,
      setLatestOverviewItems: s.setLatestOverviewItems,
      bumpRefreshNonce: s.bumpRefreshNonce,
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

  const [response, setResponse] = useState<ScopedSessionsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [quickFilter, setQuickFilter] = useState<MobileSessionsQuickFilter>('all');
  const [query, setQuery] = useState('');
  const [recentExpanded, setRecentExpanded] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [optimisticPatches, setOptimisticPatches] = useState<
    Record<string, Partial<UnifiedSessionItemDto> & { _deleted?: boolean }>
  >({});

  const hostId = activeHost?.hostId ?? 'none';
  const [localFilter, setLocalFilter] = useState<string>();
  const isOnline = connectionState.kind === 'online';
  const statusFilter = !isOnline && localFilter === hostId + preferredStatus ? 'active' : preferredStatus;
  useEffect(() => {
    setLocalFilter(undefined);
  }, [hostId, isOnline, preferredStatus]);
  const serverStatus: 'active' | 'archived' | 'all' =
    statusFilter === 'archived' ? 'archived' : statusFilter === 'all' ? 'all' : 'active';
  const scope = JSON.stringify([
    hostId,
    activeHost?.deviceId,
    activeHost?.pairedAt,
    buildEffectiveAclSignature(effectiveAcl),
  ]);
  const responseScope = JSON.stringify([scope, serverStatus, includeAutomation]);
  const hasIdentity = Boolean(
    activeHost?.hostId && effectiveAcl?.principalId && Number.isFinite(effectiveAcl.aclVersion),
  );
  const term = query.trim();
  const live = scopedSessionsView(response, responseScope, isOnline, term);
  const cached = useCachedSessions(statusFilter === 'active', includeAutomation, isOnline, () => {
    setResponse(null);
    bumpRefreshNonce();
  });
  const fallback =
    !live.overview &&
    (!isOnline || !response || (response.scope === responseScope && response.transportFailure && !term)) &&
    !cached.locked
      ? cached.snapshot
      : undefined;
  const overview = cached.locked ? null : (live.overview ?? fallback ?? null);
  const readOnly = !!fallback || cached.locked || !isOnline || !!response?.stale;
  const overviewNotice = fallback ? undefined : live.overviewNotice;
  const cacheLabel = fallback
    ? tMobile(language, isOnline ? 'mobile.sessions.cacheTime' : 'mobile.sessions.cacheOffline', {
        time: formatSessionCacheTime(fallback.cachedAt),
      })
    : undefined;
  useEffect(() => {
    if (!isOnline && quickFilter === 'attention') setQuickFilter('all');
  }, [isOnline, quickFilter]);
  const fetchSeqRef = useRef(0);
  const creatingRef = useRef(false);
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
        if (!isOnline) {
          if (isPull) await actions.refreshWorkspace();
          return;
        }
        const res = await actions.fetchSessionsOverview({
          refresh: isPull,
          status: serverStatus,
          includeAutomation,
          ...(term ? { query: term } : {}),
        });
        if (seq !== fetchSeqRef.current) return;
        setResponse({ scope: responseScope, result: res, query: term });
        if (!term) setLatestOverviewItems(res?.items ?? []);
        setOptimisticPatches({});
      } catch (error) {
        if (seq !== fetchSeqRef.current) return;
        setResponse((prev) => failedSessionResponse(prev, responseScope, term, hasIdentity, error));
        setLatestOverviewItems([]);
      } finally {
        if (seq === fetchSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [actions, includeAutomation, serverStatus, isOnline, term, responseScope, hasIdentity, setLatestOverviewItems],
  );

  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  // Host and ACL changes invalidate session rows, private search terms and action targets.
  useEffect(() => {
    const targetHostId = activeHost?.hostId ?? null;
    if (!hydrateHostSync(targetHostId)) {
      void hydrateHost(targetHostId);
    }
    setResponse(null);
    setLatestOverviewItems([]);
    setOptimisticPatches({});
    setQuery('');
    setRecentExpanded(false);
    attentionBaselineReadyRef.current = false;
    seenAttentionKeysRef.current = new Set();
    setLoading(true);
  }, [activeHost?.hostId, hydrateHost, hydrateHostSync, scope, setLatestOverviewItems]);

  // Keep filtering the visible rows while waiting for the host to search the full authorized scope.
  useEffect(() => {
    ++fetchSeqRef.current;
    if (!isOnline) {
      setResponse(null);
      setLatestOverviewItems([]);
      setLoading(false);
      setRefreshing(false);
      return;
    }
    const timer = setTimeout(() => void refreshRef.current(false), term ? 180 : 0);
    return () => {
      ++fetchSeqRef.current;
      clearTimeout(timer);
    };
  }, [scope, serverStatus, includeAutomation, refreshNonce, isOnline, term, setLatestOverviewItems]);

  // Throttled live sync whenever workspace activity or screen focus changes (skip initial mount duplicate).
  const liveSignatureReadyRef = useRef(false);
  useEffect(() => {
    if (options?.isFocused === false) return;
    if (!liveSignatureReadyRef.current) {
      liveSignatureReadyRef.current = true;
      return;
    }
    const timer = setTimeout(() => {
      void refreshRef.current(false);
    }, 200);
    return () => clearTimeout(timer);
  }, [liveActivitySignature, options?.isFocused]);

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
  // (skipping `archived` views and unfiltered by search query so leaving archive or clearing search never overrides a saved collapse).
  useEffect(() => {
    if (statusFilter === 'archived') {
      attentionBaselineReadyRef.current = false;
      return;
    }
    if (!overview || term || response?.query) return;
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
  }, [collapsedGroups, effectiveItems, overview, response?.query, setKeyCollapsed, statusFilter, term]);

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
      if (readOnly) return false;
      if (!effectiveAcl || effectiveAcl.isOwner) return true;
      if (item.kind === 'bot') {
        const mode = effectiveAcl.botModes?.[item.entityId];
        return mode === 'chat_isolated' || mode === 'chat_shared' || mode === 'dedicated';
      }
      const gMode = effectiveAcl.groupModes?.[item.entityId];
      return gMode === 'chat_isolated' || gMode === 'chat_shared';
    },
    [effectiveAcl, readOnly],
  );

  const requireOnline = useCallback((): boolean => {
    if (isOnline && !readOnly) return true;
    mobileToast.error(tMobile(language, 'mobile.sessions.actionFailed'));
    return false;
  }, [isOnline, language, readOnly]);

  const togglePin = useCallback(
    async (item: UnifiedSessionItemDto) => {
      if (!requireOnline()) return;
      const nextPinned = !item.pinned;
      patchItem(item, { pinned: nextPinned });
      try {
        if (item.kind === 'bot') {
          await actions.setConversationPinned(item.entityId, item.sessionId, nextPinned);
        } else {
          await actions.setGroupSessionPinned(item.entityId, item.sessionId, nextPinned);
        }
        void refreshRef.current(false);
      } catch {
        patchItem(item, { pinned: item.pinned });
        mobileToast.error(tMobile(language, 'mobile.sessions.actionFailed'));
      }
    },
    [actions, language, patchItem, requireOnline],
  );

  const markSessionRead = useCallback(
    async (item: UnifiedSessionItemDto) => {
      if (!requireOnline()) return;
      try {
        if (item.kind === 'bot') {
          await actions.markConversationRead(item.entityId, item.sessionId);
        } else {
          await actions.markGroupSessionRead(item.entityId, item.sessionId);
        }
        void refreshRef.current(false);
      } catch {
        mobileToast.error(tMobile(language, 'mobile.sessions.actionFailed'));
      }
    },
    [actions, language, requireOnline],
  );

  const stopSession = useCallback(
    async (item: UnifiedSessionItemDto) => {
      if (!requireOnline()) return;
      try {
        const outcome = await cancelSessionTask(
          item,
          actions.listRuns,
          actions.cancelRun,
          () => useHostSessionStore.getState().activeHost?.hostId,
        );
        if (outcome === 'missing') mobileToast.info(tMobile(language, 'mobile.sessions.stopUnavailable'));
      } catch {
        mobileToast.error(tMobile(language, 'mobile.sessions.actionFailed'));
      } finally {
        void refreshRef.current(false);
      }
    },
    [actions, language, requireOnline],
  );

  const renameSession = useCallback(
    async (item: UnifiedSessionItemDto, nextTitle: string) => {
      if (!isOnline) throw new Error('offline');
      const trimmed = nextTitle.trim();
      if (!trimmed) return;
      patchItem(item, { title: trimmed });
      try {
        if (item.kind === 'bot') {
          await actions.renameBotConversation(item.entityId, item.sessionId, trimmed);
        } else {
          await actions.renameGroupSession(item.entityId, item.sessionId, trimmed);
        }
        void refreshRef.current(false);
      } catch {
        patchItem(item, { title: item.title });
        throw new Error('rename_failed');
      }
    },
    [actions, isOnline, patchItem],
  );

  const regenerateTitle = useCallback(
    async (item: UnifiedSessionItemDto) => {
      if (!requireOnline()) return;
      patchItem(item, { titleNaming: true });
      try {
        if (item.kind === 'bot') {
          await actions.regenerateBotSessionTitle(item.entityId, item.sessionId);
        } else {
          await actions.regenerateGroupSessionTitle(item.entityId, item.sessionId);
        }
        void refreshRef.current(false);
      } catch {
        patchItem(item, { titleNaming: false });
        mobileToast.error(tMobile(language, 'mobile.sessions.actionFailed'));
      }
    },
    [actions, language, patchItem, requireOnline],
  );

  const restoreSession = useCallback(
    async (item: UnifiedSessionItemDto) => {
      if (!requireOnline()) return;
      patchItem(item, { archived: false });
      try {
        if (item.kind === 'bot') {
          await actions.restoreConversation(item.entityId, item.sessionId, item.version);
        } else {
          await actions.restoreGroupSession(item.entityId, item.sessionId);
        }
        void refreshRef.current(false);
      } catch {
        patchItem(item, { archived: true });
        mobileToast.error(tMobile(language, 'mobile.sessions.actionFailed'));
      }
    },
    [actions, language, patchItem, requireOnline],
  );

  const archiveSession = useCallback(
    async (item: UnifiedSessionItemDto) => {
      if (!requireOnline()) return;
      patchItem(item, { archived: true, pinned: false });
      try {
        if (item.kind === 'bot') {
          await actions.archiveBotConversation(item.entityId, item.sessionId, item.version);
        } else {
          await actions.archiveGroupSession(item.entityId, item.sessionId);
        }
        void refreshRef.current(false);
        const undoTarget: UnifiedSessionItemDto = {
          ...item,
          ...(typeof item.version === 'number' ? { version: item.version + 1 } : {}),
        };
        mobileToast.info(tMobile(language, 'mobile.sessions.archivedToast'), {
          id: `sessions-archive:${item.sessionId}`,
          action: {
            label: tMobile(language, 'mobile.sessions.undo'),
            accent: true,
            onPress: () => {
              void restoreSession(undoTarget);
            },
          },
        });
      } catch {
        patchItem(item, { archived: false, pinned: item.pinned });
        mobileToast.error(tMobile(language, 'mobile.sessions.actionFailed'));
      }
    },
    [actions, language, patchItem, requireOnline, restoreSession],
  );

  const deleteSession = useCallback(
    async (item: UnifiedSessionItemDto) => {
      if (!isOnline) throw new Error('offline');
      patchItem(item, { _deleted: true });
      try {
        if (item.kind === 'bot') {
          await actions.deleteConversation(item.entityId, item.sessionId);
        } else {
          await actions.deleteGroupSession(item.entityId, item.sessionId);
        }
        void refreshRef.current(false);
      } catch {
        patchItem(item, { _deleted: false });
        throw new Error('delete_failed');
      }
    },
    [actions, isOnline, patchItem],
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
      if (creatingRef.current || !canWriteItem(target) || !requireOnline()) return null;
      const current = () => {
        const state = useHostSessionStore.getState();
        return (
          state.activeHost?.hostId === hostId &&
          buildEffectiveAclSignature(state.effectiveAcl) === buildEffectiveAclSignature(effectiveAcl)
        );
      };
      if (!current()) return null;
      creatingRef.current = true;
      try {
        const local =
          !term && !response?.query && !response?.stale && !overview?.legacyFallback
            ? effectiveItems.find((item) => isReusableEmptySession(item, target))
            : undefined;
        const snapshot = !local
          ? await actions.fetchSessionsOverview({ status: 'active', emptyFor: target, targetHostId: hostId })
          : undefined;
        if (!current()) return null;
        if (!local && !snapshot) throw new Error('HOST_OFFLINE');
        const existing =
          local ??
          (!snapshot?.legacyFallback
            ? snapshot?.items.find((item) => isReusableEmptySession(item, target))
            : undefined);
        if (existing) {
          mobileToast.info(tMobile(language, 'common.session.alreadyEmptyHint'), { id: 'empty-session-guard' });
          return { ...target, sessionId: existing.sessionId };
        }
        if (target.kind === 'bot') {
          const created = await actions.createBotConversation(
            target.entityId,
            undefined,
            target.projectId ? { projectId: target.projectId } : undefined,
          );
          if (!created || !current()) return null;
          void refreshRef.current(false);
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
        if (!created || !current()) return null;
        void refreshRef.current(false);
        return {
          kind: 'group',
          entityId: target.entityId,
          sessionId: created.id,
          ...(target.projectId ? { projectId: target.projectId } : {}),
        };
      } catch {
        if (current()) mobileToast.error(tMobile(language, 'mobile.sessions.actionFailed'));
        return null;
      } finally {
        creatingRef.current = false;
      }
    },
    [actions, canWriteItem, requireOnline, hostId, effectiveAcl, term, response, overview, effectiveItems, language],
  );

  const activeBots = useMemo(
    () => bots.filter((b) => !b.archived && canWriteItem({ kind: 'bot', entityId: b.id })),
    [bots, canWriteItem],
  );
  const activeGroups = useMemo(
    () => groupChats.filter((g) => !g.archived && canWriteItem({ kind: 'group', entityId: g.id })),
    [canWriteItem, groupChats],
  );
  const canWrite =
    !readOnly && (Boolean(effectiveAcl?.isOwner ?? true) || activeBots.length > 0 || activeGroups.length > 0);
  const allowGlobalSearch = !readOnly && Boolean(effectiveAcl?.isOwner ?? true);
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
    overviewNotice,
    readOnly,
    cacheLabel,
    cachePartial: fallback?.partial,
    cachePreview: readOnly ? cached.preview : undefined,
    openCached: cached.open,
    closeCached: cached.close,
    lastUpdatedAt: overview?.generatedAt,
    serverStatus,
    scope,
    loading,
    refreshing,
    statusFilter,
    viewCached: () => {
      setLocalFilter(hostId + preferredStatus);
      setQuickFilter('all');
    },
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
    bumpRefreshNonce,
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
