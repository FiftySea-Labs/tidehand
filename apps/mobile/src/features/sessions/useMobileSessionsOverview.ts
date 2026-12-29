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

  // Refresh cleanly when focus returns or high-level workspace signals change.
  useEffect(() => {
    if (options?.isFocused === false) return;
    void refresh(false);
  }, [attentionCount, bots.length, groupChats.length, options?.isFocused, refresh]);

  const effectiveItems = useMemo(() => {
    const raw = overview?.items ?? [];
    if (Object.keys(optimisticPatches).length === 0) return raw;
    const out: UnifiedSessionItemDto[] = [];
    for (const item of raw) {
      const patch = optimisticPatches[`${item.kind}:${item.sessionId}`];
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
      item: Pick<SessionHubItemLike, 'kind' | 'sessionId'>,
      patch: Partial<UnifiedSessionItemDto> & { _deleted?: boolean },
    ) => {
      setOptimisticPatches((prev) => ({
        ...prev,
        [`${item.kind}:${item.sessionId}`]: { ...(prev[`${item.kind}:${item.sessionId}`] ?? {}), ...patch },
      }));
    },
    [],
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
    archiveSession,
    restoreSession,
  };
}
