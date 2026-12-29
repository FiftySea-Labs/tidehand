import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  partitionUnifiedSessions,
  type SessionHubGroupBy,
  type SessionHubItemLike,
  type SessionHubStatusFilter,
} from '@tidehand/composer-kit';
import type { SessionsOverviewResponseDto, UnifiedSessionItemDto } from '@tidehand/remote-protocol';
import { useShallow } from 'zustand/react/shallow';
import { useRemoteActions } from '../../context/RemoteAppContext';
import { useAttentionStore, useHostSessionStore, useMobileLanguage, useRosterStore } from '../../stores/remoteStores';

export type MobileSessionsQuickFilter = 'all' | 'attention' | 'pinned' | 'workspaces';

export type MobileSessionsFlatRow =
  | { key: string; kind: 'sectionHeader'; title: string; count?: number }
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
      hideOwnerTag: boolean;
    };

export function useMobileSessionsOverview(options?: { isFocused?: boolean }) {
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
  const [groupBy, setGroupBy] = useState<SessionHubGroupBy>('workspace');
  const [includeAutomation, setIncludeAutomation] = useState(false);
  const [quickFilter, setQuickFilter] = useState<MobileSessionsQuickFilter>('all');
  const [query, setQuery] = useState('');
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [optimisticPatches, setOptimisticPatches] = useState<
    Record<string, Partial<UnifiedSessionItemDto> & { _deleted?: boolean }>
  >({});

  const hostId = activeHost?.hostId ?? 'none';
  const fetchSeqRef = useRef(0);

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

  // Reset local filters when switching active host (Alma PM-003 guard).
  useEffect(() => {
    setOverview(null);
    setOptimisticPatches({});
    setCollapsedGroups({});
    setQuery('');
    setLoading(true);
    void refresh(false);
  }, [hostId, refresh]);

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

  const partitioned = useMemo(
    () =>
      partitionUnifiedSessions(effectiveItems, overview?.workspaces ?? [], {
        statusFilter,
        groupBy,
        includeAutomation,
        query,
        recentLimit: 10,
      }),
    [effectiveItems, groupBy, includeAutomation, overview?.workspaces, query, statusFilter],
  );

  const toggleGroupCollapsed = useCallback((groupId: string) => {
    setCollapsedGroups((prev) => ({ ...prev, [groupId]: !prev[groupId] }));
  }, []);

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

  const canWrite = Boolean(effectiveAcl?.isOwner ?? true);
  const allowGlobalSearch = Boolean(effectiveAcl?.isOwner ?? true);

  return {
    language,
    activeHost,
    connectionState,
    canWrite,
    canWriteItem,
    allowGlobalSearch,
    bots,
    groupChats,
    overview,
    loading,
    refreshing,
    statusFilter,
    setStatusFilter,
    groupBy,
    setGroupBy,
    includeAutomation,
    setIncludeAutomation,
    quickFilter,
    setQuickFilter,
    query,
    setQuery,
    collapsedGroups,
    toggleGroupCollapsed,
    partitioned,
    refresh,
    togglePin,
    markSessionRead,
    archiveSession,
    restoreSession,
  };
}
