import { createSessionRenderWindow } from './session-render-window';
import { SessionCacheNotice } from './SessionCacheNotice';
import { useSessionSearch } from './useSessionSearch';
import {
  DEFAULT_RECENT_SESSIONS_LIMIT,
  EXPANDED_RECENT_SESSIONS_LIMIT,
  isSessionNeedsAttention,
  partitionUnifiedSessions,
  type SessionHubDensity,
  type SessionHubGroupBy,
  type SessionHubItemLike,
  type SessionHubStatusFilter,
} from '@tidehand/composer-kit';
import {
  buildEffectiveAclSignature,
  isReusableEmptySession,
  type EntityAttentionEntry,
  LEGACY_DEFAULT_SESSION_SENTINEL,
  resolveClientConnectionIndicator,
  type SessionsOverviewResponseDto,
  type UnifiedSessionItemDto,
} from '@tidehand/remote-protocol';
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import type { Run } from '../../../shared/host';
import { invoke } from '../../app/host';
import { beginManualMarkUnreadSuppression, clearManualMarkUnreadSuppression } from '../../app/unread-suppression';
import { go } from '../../app/navigation';
import { formatShortcutDisplay, resolveShortcutChord, useShortcutOverrides } from '../../app/shortcuts';
import { useAttentionGraceSettle } from '../../app/useAttentionGraceSettle';
import { usePreferences } from '../../i18n/preferences';
import { ConnectionDot } from '../../ui/ConnectionDot';
import { Icon } from '../../ui/icons';
import { toast } from '../../ui/toast';
import type { Bot } from '../bots/live-types';
import type { GroupChat } from '../groups/live-types';
import type { ProjectListItem } from '../projects/live-types';
import type { RemoteHostPublicEntry } from '../remote/remote-clients-types';
import { SessionHistorySearch } from './SessionHistorySearch';
import { SessionListCard } from './SessionListCard';
import {
  readCollapsedGroups,
  writeCollapsedGroups,
  readSessionsPrefs,
  writeSessionsPrefs,
  type SessionsViewPrefs,
} from './sessions-prefs';
import { buildSessionsRoute } from './sessions-routing';
import { SessionsSidebarMenus, type SessionsRowMenuState } from './SessionsSidebarMenus';
import './sessions-sidebar.css';

export interface SessionsSidebarProps {
  overview: SessionsOverviewResponseDto | undefined;
  readOnly?: boolean;
  offline?: boolean;
  failed?: boolean;
  identity?: string;
  onCached?: (item: SessionHubItemLike) => Promise<boolean>;
  loading: boolean;
  selectedSessionId?: string;
  selectedKind?: 'bot' | 'group';
  bots: readonly Bot[];
  groupChats: readonly GroupChat[];
  projects: readonly ProjectListItem[];
  activeHostId: string | 'local';
  remoteHosts: readonly RemoteHostPublicEntry[];
  canWrite: boolean;
  statusFilter: SessionHubStatusFilter;
  includeAutomation: boolean;
  onStatusFilterChange: (next: SessionHubStatusFilter) => void;
  onIncludeAutomationChange: (next: boolean) => void;
  onRefresh: () => void;
  onSessionDeleted?: (kind: 'bot' | 'group', sessionId: string) => void;
  onSearch: (initialQuery?: string) => void;
  onNavigate: () => void;
  onPointerEnter?: (event: PointerEvent) => void;
  onPointerLeave?: (event: PointerEvent) => void;
}

/**
 * Permanently mounted Desktop Sessions Context List pane:
 * - Header: `Sessions` heading + optional multi-host subtitle + Filter/Density, New session
 * - Embedded 0ms inline filter input (`Enter`/`⌘K` handoff to UnifiedSearchModal)
 * - Four-zone layout: Needs you -> Pinned -> Recent -> Workspaces (Unscoped BOTs + Projects)
 */
export function SessionsSidebar(props: SessionsSidebarProps) {
  const { t } = usePreferences();
  const shortcutOverrides = useShortcutOverrides();
  const cached = () =>
    props.readOnly ? (props.overview as import('@tidehand/remote-protocol').CachedOverview | undefined) : undefined;

  const initialPrefs = readSessionsPrefs();
  const [groupBy, setGroupBy] = createSignal<SessionHubGroupBy>(initialPrefs.groupBy);
  const [density, setDensity] = createSignal<SessionHubDensity>(initialPrefs.density);
  const { filterQuery, setFilterQuery, searchTerm, search } = useSessionSearch(props);
  const [recentExpanded, setRecentExpanded] = createSignal(false);
  const [collapsedGroups, setCollapsedGroups] = createSignal<Set<string>>(readCollapsedGroups(props.activeHostId));
  const [optimisticPatches, setOptimisticPatches] = createSignal<
    Record<string, Partial<UnifiedSessionItemDto> & { _deleted?: boolean }>
  >({});

  let filterBtnEl: HTMLButtonElement | undefined;
  let newBtnEl: HTMLButtonElement | undefined;
  const [filterMenuOpen, setFilterMenuOpen] = createSignal(false);
  const [newMenuOpen, setNewMenuOpen] = createSignal(false);
  const [rowMenu, setRowMenu] = createSignal<SessionsRowMenuState>();
  const [renameTarget, setRenameTarget] = createSignal<{ item: SessionHubItemLike; value: string }>();
  const [deleteTarget, setDeleteTarget] = createSignal<SessionHubItemLike>();
  const [creating, setCreating] = createSignal(false);
  const [attentionHovered, setAttentionHovered] = createSignal(false);

  const [nowMs, setNowMs] = createSignal(Date.now());
  const clock = window.setInterval(() => setNowMs(Date.now()), 60_000);
  onCleanup(() => window.clearInterval(clock));

  createEffect(
    () => [props.activeHostId, props.identity] as const,
    ([hostId]) => {
      setCollapsedGroups(readCollapsedGroups(hostId));
      setFilterQuery('');
      setOptimisticPatches({});
      setRecentExpanded(false);
    },
  );

  createEffect(
    () => props.overview?.generatedAt,
    () => {
      setOptimisticPatches({});
    },
  );

  createEffect(
    () => [props.readOnly, props.identity],
    () => {
      setRowMenu(undefined);
      setRenameTarget(undefined);
      setDeleteTarget(undefined);
      setNewMenuOpen(false);
    },
  );
  function updatePrefs(next: Partial<SessionsViewPrefs>) {
    const merged: SessionsViewPrefs = {
      groupBy: next.groupBy ?? groupBy(),
      density: next.density ?? density(),
      includeAutomation: next.includeAutomation ?? props.includeAutomation,
    };
    setGroupBy(merged.groupBy);
    setDensity(merged.density);
    if (next.includeAutomation !== undefined) {
      props.onIncludeAutomationChange(next.includeAutomation);
    }
    writeSessionsPrefs(merged);
  }

  const activeRemoteHost = () =>
    props.activeHostId === 'local' ? undefined : props.remoteHosts.find((h) => h.hostId === props.activeHostId);
  const canWriteItem = (item: Pick<SessionHubItemLike, 'kind' | 'entityId'>): boolean => {
    if (props.readOnly) return false;
    const remote = activeRemoteHost();
    if (!remote) return props.canWrite;
    const acl = remote.effectiveAcl;
    if (!acl) return props.canWrite;
    if (acl.isOwner) return true;
    if (item.kind === 'bot') {
      const mode = acl.botModes?.[item.entityId];
      return mode === 'chat_isolated' || mode === 'chat_shared' || mode === 'dedicated';
    }
    const gMode = acl.groupModes?.[item.entityId];
    return gMode === 'chat_isolated' || gMode === 'chat_shared';
  };
  const showHostSubtitle = () => props.remoteHosts.length > 0;
  const searchChordDisplay = () => {
    const chord = resolveShortcutChord('search', shortcutOverrides());
    return chord ? formatShortcutDisplay(chord, t) : '';
  };

  const hasNonDefaultFilter = () =>
    props.statusFilter !== 'active' ||
    groupBy() !== 'workspace' ||
    density() !== 'comfortable' ||
    props.includeAutomation;

  const patched = (raw: UnifiedSessionItemDto[]) => {
    const patches = optimisticPatches();
    if (Object.keys(patches).length === 0) return raw;
    const out: UnifiedSessionItemDto[] = [];
    for (const item of raw) {
      const patch = patches[`${item.kind}:${item.sessionId}`];
      if (!patch) {
        out.push(item);
        continue;
      }
      if (patch._deleted) continue;
      out.push({ ...item, ...patch });
    }
    return out;
  };
  const allItems = createMemo(() => patched(props.overview?.items ?? []));
  const effectiveItems = createMemo(() =>
    !props.readOnly && searchTerm() && searchTerm() === filterQuery().trim() && search.data()
      ? patched(search.data()!.items)
      : allItems(),
  );

  const selectedSessionKey = createMemo(() => {
    if (!props.selectedSessionId) return undefined;
    const found = effectiveItems().find(
      (item) => item.sessionId === props.selectedSessionId && (!props.selectedKind || props.selectedKind === item.kind),
    );
    return found ? `${found.kind}:${found.entityId}:${found.sessionId}` : undefined;
  });

  const partitioned = createMemo(() =>
    partitionUnifiedSessions(effectiveItems(), props.overview?.workspaces ?? [], {
      statusFilter: props.statusFilter,
      groupBy: groupBy(),
      includeAutomation: props.includeAutomation,
      query: filterQuery(),
      recentLimit: recentExpanded() ? EXPANDED_RECENT_SESSIONS_LIMIT : DEFAULT_RECENT_SESSIONS_LIMIT,
      selectedSessionKey: selectedSessionKey(),
      nowMs: nowMs(),
    }),
  );

  const windowed = createSessionRenderWindow<UnifiedSessionItemDto, ReturnType<typeof partitioned>['groups'][number]>(
    partitioned,
    () => !!cached() && !filterQuery().trim() && !props.selectedSessionId,
    (id) => collapsedGroups().has(id),
  );

  // Auto-re-expand `Needs you` ONLY when a genuinely new attention session arrives after initial hydration
  // (skipping `archived` views and unfiltered by search query so leaving archive or clearing search never overrides a saved collapse).
  let lastAttentionHostId: string | undefined;
  let attentionBaselineReady = false;
  let seenAttentionKeys = new Set<string>();
  createEffect(
    () => ({
      hostId: props.activeHostId,
      statusFilter: props.statusFilter,
      loaded: Boolean(props.overview),
      keys: allItems()
        .filter((item) => isSessionNeedsAttention(item))
        .map((item) => `${item.kind}:${item.entityId}:${item.sessionId}`),
    }),
    ({ hostId, statusFilter, loaded, keys }) => {
      if (hostId !== lastAttentionHostId) {
        lastAttentionHostId = hostId;
        attentionBaselineReady = false;
        seenAttentionKeys = new Set();
      }
      if (statusFilter === 'archived') {
        attentionBaselineReady = false;
        return;
      }
      if (!loaded) return;
      if (!attentionBaselineReady) {
        attentionBaselineReady = true;
        seenAttentionKeys = new Set(keys);
        return;
      }
      const hasNew = keys.some((key) => !seenAttentionKeys.has(key));
      seenAttentionKeys = new Set(keys);
      if (hasNew) {
        setCollapsedGroups((prev) => {
          if (!prev.has('sec:attention')) return prev;
          const next = new Set(prev);
          next.delete('sec:attention');
          writeCollapsedGroups(hostId, next);
          return next;
        });
      }
    },
  );

  // Hold resolved "Needs you" rows briefly while hovering so rapid triage never shifts rows under the pointer.
  const attentionEntryMap = createMemo<ReadonlyMap<string, EntityAttentionEntry>>(() => {
    const map = new Map<string, EntityAttentionEntry>();
    for (const item of partitioned().needsAttention) {
      const isErr = item.runtimeSummary.state === 'error';
      const isAwait = item.runtimeSummary.state === 'awaiting';
      const entityKey = `${item.kind}:${item.sessionId}`;
      map.set(entityKey, {
        entityKey,
        entityKind: item.kind,
        entityId: item.entityId,
        tier: isAwait ? 'decide' : 'fix',
        chipKind: isErr ? 'failed' : isAwait ? 'approval' : 'failed',
        count: Math.max(1, item.runtimeSummary.pendingAttentionCount),
        decideCount: isAwait ? Math.max(1, item.runtimeSummary.pendingAttentionCount) : 0,
        fixCount: isAwait ? 0 : 1,
        title: item.title,
        summary: item.lastMessagePreview ?? '',
        sessionId: item.sessionId,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      });
    }
    return map;
  });
  const { effectiveMap: settledAttentionMap } = useAttentionGraceSettle(
    attentionEntryMap,
    attentionHovered,
    () => props.activeHostId,
  );
  const needsAttentionDisplay = createMemo(() => {
    const live = partitioned().needsAttention;
    // Bypass grace hold while actively typing a filter query so inline filtering stays 0ms crisp.
    if (props.readOnly || filterQuery().trim().length > 0) return live;
    const settled = settledAttentionMap();
    if (settled.size <= live.length) return live;
    const byKey = new Map(effectiveItems().map((item) => [`${item.kind}:${item.sessionId}`, item]));
    const seen = new Set(live.map((item) => `${item.kind}:${item.sessionId}`));
    const merged = [...live];
    for (const key of settled.keys()) {
      if (seen.has(key)) continue;
      const item = byKey.get(key);
      if (item && !item.archived) merged.push(item);
    }
    return merged;
  });

  const needsAttentionDisplayKeySet = createMemo(
    () => new Set(needsAttentionDisplay().map((item) => `${item.kind}:${item.entityId}:${item.sessionId}`)),
  );
  const recentDisplay = createMemo(() => {
    const held = needsAttentionDisplayKeySet();
    if (held.size === 0) return partitioned().recent;
    return partitioned().recent.filter((item) => !held.has(`${item.kind}:${item.entityId}:${item.sessionId}`));
  });

  const allGroupsCollapsed = createMemo(() => {
    const groups = partitioned().groups;
    if (groups.length === 0) return false;
    const set = collapsedGroups();
    return groups.every((g) => set.has(g.id));
  });

  const isZoneCollapsed = (zoneKey: string) => collapsedGroups().has(zoneKey) && !filterQuery().trim();

  function toggleGroupCollapsed(groupId: string) {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      writeCollapsedGroups(props.activeHostId, next);
      return next;
    });
  }

  function toggleCollapseAllGroups() {
    const groups = partitioned().groups;
    const groupIds = new Set(groups.map((g) => g.id));
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (allGroupsCollapsed()) {
        for (const id of groupIds) next.delete(id);
      } else {
        for (const id of groupIds) next.add(id);
      }
      writeCollapsedGroups(props.activeHostId, next);
      return next;
    });
  }

  function patchItemOptimistic(
    item: Pick<SessionHubItemLike, 'kind' | 'sessionId'>,
    patch: Partial<UnifiedSessionItemDto> & { _deleted?: boolean },
  ) {
    const key = `${item.kind}:${item.sessionId}`;
    setOptimisticPatches((prev) => ({
      ...prev,
      [key]: { ...(prev[key] ?? {}), ...patch },
    }));
  }

  function handleSelectSession(item: SessionHubItemLike) {
    setRowMenu(undefined);
    if (props.readOnly) {
      void props.onCached?.(item).then((opened) => {
        if (!opened) toast.info(t('desktop.sessions.cacheMiss'));
        else props.onNavigate();
      });
      return;
    }
    go(buildSessionsRoute(item));
    props.onNavigate();
  }

  async function handleTogglePin(item: SessionHubItemLike) {
    const nextPinned = !item.pinned;
    patchItemOptimistic(item, { pinned: nextPinned });
    try {
      if (item.kind === 'bot') {
        await invoke('conversations.setPinned', {
          botId: item.entityId,
          sessionId: item.sessionId,
          pinned: nextPinned,
        });
      } else {
        await invoke('groupChats.sessions.setPinned', {
          groupChatId: item.entityId,
          groupSessionId: item.sessionId,
          pinned: nextPinned,
        });
      }
      props.onRefresh();
      if (searchTerm()) search.refresh();
    } catch {
      patchItemOptimistic(item, { pinned: item.pinned });
      toast.error(t('desktop.sessions.actionFailed'));
    }
  }

  async function handleToggleRead(item: SessionHubItemLike) {
    const isUnread =
      item.runtimeSummary.unreadDone || item.runtimeSummary.hasUnreadMessage || item.runtimeSummary.state === 'error';
    const latch = isUnread ? undefined : beginManualMarkUnreadSuppression(item.kind, item.entityId, item.sessionId);
    try {
      const bot = item.kind === 'bot';
      const rpc = bot
        ? isUnread
          ? 'conversations.markRead'
          : 'conversations.markUnread'
        : isUnread
          ? 'groupChats.sessions.markRead'
          : 'groupChats.sessions.markUnread';
      const result = await invoke<{
        lastAssistantMessageAt?: number;
        lastBotMessageAt?: number;
        latestActivityAt?: number;
      }>(
        rpc,
        bot
          ? { botId: item.entityId, sessionId: item.sessionId }
          : { groupChatId: item.entityId, groupSessionId: item.sessionId },
      );
      if (isUnread) clearManualMarkUnreadSuppression(item.kind, item.entityId, item.sessionId);
      const reply = bot ? result?.lastAssistantMessageAt : result?.lastBotMessageAt;
      latch?.confirm(item.sessionId, Math.max(reply ?? 0, result?.latestActivityAt ?? 0) || undefined);
      props.onRefresh();
      if (searchTerm()) search.refresh();
    } catch {
      latch?.rollback();
      toast.error(t('desktop.sessions.actionFailed'));
    }
  }

  const cancelling = new Set<string>();
  async function handleStopSession(item: SessionHubItemLike) {
    const key = item.kind + ':' + item.sessionId;
    if (cancelling.has(key)) return;
    cancelling.add(key);
    try {
      let runId = item.activeRunId;
      if (!runId) {
        const runs = await invoke<Run[]>(
          'runs.list',
          item.kind === 'bot'
            ? { botId: item.entityId, sessionId: item.sessionId }
            : { groupChatId: item.entityId, groupSessionId: item.sessionId },
        );
        runId = runs.find((run) => {
          if (!['running', 'preparing', 'dispatching', 'waiting_input', 'waiting_approval'].includes(run.status))
            return false;
          return item.kind === 'bot'
            ? run.request.executor.kind === 'bot' &&
                run.request.executor.id === item.entityId &&
                run.request.target.sessionId === item.sessionId &&
                !run.request.target.groupChatId
            : run.request.target.groupChatId === item.entityId && run.request.target.groupSessionId === item.sessionId;
        })?.id;
      }
      if (!runId) {
        toast.info(t('desktop.sessions.noRunningTask'));
        return;
      }
      await invoke('runs.cancel', { runId });
    } catch {
      toast.error(t('desktop.sessions.actionFailed'));
    } finally {
      cancelling.delete(key);
      props.onRefresh();
      if (searchTerm()) search.refresh();
    }
  }

  async function handleArchive(item: SessionHubItemLike) {
    patchItemOptimistic(item, { archived: true, pinned: false });
    try {
      let updatedVersion = item.version;
      if (item.kind === 'bot') {
        const archived = await invoke<{ version?: number }>('conversations.archive', {
          botId: item.entityId,
          sessionId: item.sessionId,
          ...(typeof item.version === 'number' ? { expectedVersion: item.version } : {}),
        });
        if (typeof archived?.version === 'number') {
          updatedVersion = archived.version;
        } else if (typeof updatedVersion === 'number') {
          updatedVersion += 1;
        }
      } else {
        await invoke('groupChats.sessions.archive', { groupChatId: item.entityId, groupSessionId: item.sessionId });
      }
      props.onRefresh();
      if (searchTerm()) search.refresh();
      const restoreTarget = { ...item, version: updatedVersion };
      toast.info(t('desktop.sessions.archivedToast'), {
        action: { label: t('desktop.sessions.undo'), onClick: () => void handleRestore(restoreTarget) },
      });
    } catch {
      patchItemOptimistic(item, { archived: false, pinned: item.pinned });
      toast.error(t('desktop.sessions.actionFailed'));
    }
  }

  async function handleRestore(item: SessionHubItemLike) {
    patchItemOptimistic(item, { archived: false });
    try {
      if (item.kind === 'bot') {
        await invoke('conversations.restore', {
          botId: item.entityId,
          sessionId: item.sessionId,
          ...(typeof item.version === 'number' ? { expectedVersion: item.version } : {}),
        });
      } else {
        await invoke('groupChats.sessions.restore', { groupChatId: item.entityId, groupSessionId: item.sessionId });
      }
      props.onRefresh();
      if (searchTerm()) search.refresh();
    } catch {
      patchItemOptimistic(item, { archived: true });
      toast.error(t('desktop.sessions.actionFailed'));
    }
  }

  async function handleRegenerateTitle(item: SessionHubItemLike) {
    try {
      if (item.kind === 'bot') {
        await invoke('conversations.regenerateTitle', { botId: item.entityId, sessionId: item.sessionId });
      } else {
        await invoke('groupChats.sessions.regenerateTitle', {
          groupChatId: item.entityId,
          groupSessionId: item.sessionId,
        });
      }
      props.onRefresh();
      if (searchTerm()) search.refresh();
    } catch {
      toast.error(t('desktop.sessions.actionFailed'));
    }
  }

  async function handleCommitRename() {
    const target = renameTarget();
    if (!target) return;
    const nextTitle = target.value.trim();
    if (!nextTitle) return;
    setRenameTarget(undefined);
    patchItemOptimistic(target.item, { title: nextTitle });
    try {
      if (target.item.kind === 'bot') {
        await invoke('conversations.rename', {
          botId: target.item.entityId,
          sessionId: target.item.sessionId,
          title: nextTitle,
          ...(typeof target.item.version === 'number' ? { expectedVersion: target.item.version } : {}),
        });
      } else {
        await invoke('groupChats.sessions.rename', {
          groupChatId: target.item.entityId,
          groupSessionId: target.item.sessionId,
          title: nextTitle,
        });
      }
      props.onRefresh();
      if (searchTerm()) search.refresh();
    } catch {
      patchItemOptimistic(target.item, { title: target.item.title });
      toast.error(t('desktop.sessions.actionFailed'));
    }
  }

  async function handleConfirmDelete() {
    const item = deleteTarget();
    if (!item) return;
    setDeleteTarget(undefined);
    patchItemOptimistic(item, { _deleted: true });
    try {
      if (item.kind === 'bot') {
        const preview = await invoke<{ version?: number }>('conversations.deletePreview', {
          botId: item.entityId,
          sessionId: item.sessionId,
        }).catch(() => undefined);
        const expectedVersion =
          typeof preview?.version === 'number'
            ? preview.version
            : typeof item.version === 'number'
              ? item.version
              : undefined;
        await invoke('conversations.delete', {
          botId: item.entityId,
          sessionId: item.sessionId,
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          confirmed: true,
          confirmedHighRisk: true,
        });
      } else {
        await invoke('groupChats.sessions.delete', {
          groupChatId: item.entityId,
          groupSessionId: item.sessionId,
          confirmed: true,
          confirmedHighRisk: true,
        });
      }
      props.onSessionDeleted?.(item.kind, item.sessionId);
      props.onRefresh();
      if (searchTerm()) search.refresh();
      if (props.selectedSessionId === item.sessionId) go('sessions');
    } catch {
      patchItemOptimistic(item, { _deleted: false });
      toast.error(t('desktop.sessions.deleteFailed'));
    }
  }

  async function handleCreateSession(target: { kind: 'bot' | 'group'; entityId: string; projectId?: string }) {
    if (creating() || !canWriteItem(target)) return;
    setNewMenuOpen(false);
    const scope = () =>
      JSON.stringify([props.activeHostId, buildEffectiveAclSignature(activeRemoteHost()?.effectiveAcl)]);
    const initial = scope();
    const current = () => initial === scope() && canWriteItem(target);
    setCreating(true);
    try {
      const local = !props.overview?.legacyFallback && allItems().find((item) => isReusableEmptySession(item, target));
      const checked =
        !local && !props.overview?.legacyFallback
          ? await invoke<SessionsOverviewResponseDto>('sessions.overview', { status: 'active', emptyFor: target })
          : undefined;
      if (!current()) return;
      const existing = local || checked?.items.find((item) => isReusableEmptySession(item, target));
      if (existing) {
        handleSelectSession(existing);
        toast.info(t('common.session.alreadyEmptyHint'));
        return;
      }
      const created = await invoke<{ id: string }>(
        target.kind === 'bot' ? 'conversations.create' : 'groupChats.sessions.create',
        {
          ...(target.kind === 'bot' ? { botId: target.entityId } : { groupChatId: target.entityId }),
          ...(target.projectId ? { projectId: target.projectId } : {}),
        },
      );
      if (!current()) return;
      props.onRefresh();
      if (searchTerm()) search.refresh();
      go(buildSessionsRoute({ ...target, sessionId: created.id }));
      props.onNavigate();
    } catch {
      toast.error(t('desktop.sessions.actionFailed'));
    } finally {
      setCreating(false);
    }
  }

  const activeBots = createMemo(() =>
    props.bots.filter((b) => !b.archived && canWriteItem({ kind: 'bot', entityId: b.id })),
  );
  const activeGroups = createMemo(() =>
    props.groupChats.filter((g) => !g.archived && canWriteItem({ kind: 'group', entityId: g.id })),
  );

  function openHostMenuFromSubtitle() {
    document.getElementById('host-switcher-trigger')?.click();
  }

  function groupDisplayTitle(group: ReturnType<typeof partitioned>['groups'][number]): string {
    if (group.kind === 'unscoped_bots') return t('desktop.base.bots');
    if (group.kind === 'today') return t('desktop.sessions.today');
    if (group.kind === 'week') return t('desktop.sessions.previous7Days');
    if (group.kind === 'earlier') return t('desktop.sessions.earlier');
    return group.name;
  }

  const isSelected = (item: SessionHubItemLike) =>
    props.selectedSessionId === item.sessionId && (!props.selectedKind || props.selectedKind === item.kind);

  const isLegacyFallbackItem = (item: SessionHubItemLike) =>
    Boolean(
      (item as UnifiedSessionItemDto).isLegacyEntityFallback || item.sessionId === LEGACY_DEFAULT_SESSION_SENTINEL,
    );

  const openMenuForRow = (target: SessionHubItemLike, anchor: { x: number; y: number } | HTMLElement) => {
    if (props.readOnly || isLegacyFallbackItem(target)) return;
    setRowMenu(anchor instanceof HTMLElement ? { item: target, anchor } : { item: target, x: anchor.x, y: anchor.y });
  };

  return (
    <aside
      class="sidebar sessions-sidebar"
      aria-label={t('desktop.base.sessions')}
      onPointerEnter={props.onPointerEnter}
      onPointerLeave={props.onPointerLeave}
    >
      <div class="sidebar-list-header">
        <div class="sidebar-list-head-row">
          <div class="sidebar-list-title-block">
            <h2 class="sidebar-list-title">{t('desktop.base.sessions')}</h2>
            <Show when={showHostSubtitle()}>
              <button
                type="button"
                class="sidebar-host-subtitle"
                data-testid="sessions-host-subtitle"
                title={t('desktop.nav.switchComputerH')}
                onClick={openHostMenuFromSubtitle}
              >
                <Show
                  when={activeRemoteHost()}
                  fallback={<span class="sidebar-host-sub-dot is-local" aria-hidden="true" />}
                >
                  {(entry) => (
                    <ConnectionDot status={resolveClientConnectionIndicator(entry().connectionState).status} />
                  )}
                </Show>
                <span class="sidebar-host-sub-label">{activeRemoteHost()?.alias ?? t('desktop.nav.thisMac')}</span>
              </button>
            </Show>
          </div>

          <div class="sidebar-tool-buttons">
            <button
              ref={filterBtnEl}
              type="button"
              class={['icon-button', 'sessions-head-btn', { 'is-active': filterMenuOpen() }]}
              aria-label={t('desktop.sessions.filterAndDisplay')}
              title={t('desktop.sessions.filterAndDisplay')}
              aria-expanded={filterMenuOpen() ? 'true' : 'false'}
              onClick={() => {
                setNewMenuOpen(false);
                setFilterMenuOpen((open) => !open);
              }}
            >
              <Icon name="sliders" size="sm" />
              <Show when={hasNonDefaultFilter()}>
                <span class="sessions-filter-indicator" aria-hidden="true" />
              </Show>
            </button>

            <Show when={!props.readOnly && props.canWrite && (activeBots().length > 0 || activeGroups().length > 0)}>
              <button
                ref={newBtnEl}
                type="button"
                class={['icon-button', 'sessions-head-btn', { 'is-active': newMenuOpen() }]}
                aria-label={t('desktop.sessions.newSession')}
                title={t('desktop.sessions.newSession')}
                aria-expanded={newMenuOpen() ? 'true' : 'false'}
                onClick={() => {
                  setFilterMenuOpen(false);
                  setNewMenuOpen((open) => !open);
                }}
              >
                <Icon name="squarePen" size="sm" />
              </button>
            </Show>
          </div>
        </div>

        <div class="sidebar-inline-search">
          <Icon name="search" size="sm" class="sidebar-inline-search-icon" />
          <input
            id="workspace-search"
            type="search"
            class="sidebar-inline-search-input"
            value={filterQuery()}
            placeholder={t(props.readOnly ? 'desktop.sessions.cachePlaceholder' : 'desktop.sessions.searchPlaceholder')}
            aria-label={t(props.readOnly ? 'desktop.sessions.cachePlaceholder' : 'desktop.sessions.searchPlaceholder')}
            aria-keyshortcuts="Meta+K Control+K"
            autocomplete="off"
            spellcheck={false}
            onInput={(event) => setFilterQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.isComposing || event.keyCode === 229) return;
              if (event.key === 'Escape') {
                if (filterQuery()) {
                  event.preventDefault();
                  setFilterQuery('');
                }
                return;
              }
              if (!props.readOnly && event.key === 'Enter') {
                event.preventDefault();
                props.onSearch(filterQuery().trim() || undefined);
              }
            }}
          />
          <Show
            when={filterQuery().trim().length > 0}
            fallback={
              <Show when={!props.readOnly && searchChordDisplay()}>
                <button
                  type="button"
                  class="sidebar-inline-search-kbd"
                  tabindex={-1}
                  title={t('desktop.sessions.searchGlobally')}
                  onClick={() => props.onSearch()}
                >
                  {searchChordDisplay()}
                </button>
              </Show>
            }
          >
            <button
              type="button"
              class="sidebar-inline-search-clear"
              aria-label={t('desktop.sessions.clear')}
              onClick={() => setFilterQuery('')}
            >
              <Icon name="close" size="xs" />
            </button>
          </Show>
        </div>
        <Show when={!props.readOnly}>
          <SessionHistorySearch sidebar={props} query={filterQuery().trim()} />
        </Show>
      </div>

      <SessionCacheNotice
        snapshot={cached()}
        offline={props.offline}
        legacy={props.overview?.legacyFallback}
        failed={props.failed}
        retry={props.onRefresh}
      />
      <div class="sidebar-scroll sessions-list-scroll">
        <Show
          when={!props.loading || effectiveItems().length > 0}
          fallback={<div class="sessions-empty-state">{t('desktop.sessions.loading')}</div>}
        >
          <Show
            when={partitioned().filteredTotal > 0 || partitioned().groups.length > 0}
            fallback={
              <div class="sessions-empty-state">
                <p>
                  {cached()
                    ? t(filterQuery().trim() ? 'desktop.sessions.cacheNoMatch' : 'desktop.sessions.cacheEmpty')
                    : props.offline
                      ? t('desktop.sessions.cacheConnect')
                      : props.failed
                        ? t('desktop.sessions.actionFailed')
                        : !filterQuery().trim()
                          ? t('desktop.sessions.emptyList')
                          : !searchTerm() || search.loading()
                            ? t('desktop.sessions.searching')
                            : search.error()
                              ? t('desktop.sessions.actionFailed')
                              : t('desktop.sessions.noSearchMatch')}
                </p>
                <Show when={props.readOnly && props.statusFilter !== 'active'}>
                  <button
                    type="button"
                    class="sessions-empty-action"
                    onClick={() => props.onStatusFilterChange('active')}
                  >
                    {t('desktop.sessions.cacheActive')}
                  </button>
                </Show>
                <Show when={props.failed || props.offline}>
                  <button type="button" class="sessions-empty-action" onClick={props.onRefresh}>
                    {t('common.action.retry')}
                  </button>
                </Show>
                <Show when={!props.readOnly && filterQuery().trim()}>
                  <button
                    type="button"
                    class="sessions-empty-action"
                    onClick={() => props.onSearch(filterQuery().trim())}
                  >
                    {t('desktop.sessions.searchGlobally')}
                  </button>
                </Show>
              </div>
            }
          >
            <Show when={needsAttentionDisplay().length > 0}>
              <section
                class="sessions-zone"
                aria-label={t('desktop.sessions.needsYou')}
                onPointerEnter={() => setAttentionHovered(true)}
                onPointerLeave={() => setAttentionHovered(false)}
              >
                <button
                  type="button"
                  class="sessions-zone-head sessions-zone-toggle"
                  aria-expanded={isZoneCollapsed('sec:attention') ? 'false' : 'true'}
                  onClick={() => toggleGroupCollapsed('sec:attention')}
                >
                  <span class="sessions-zone-toggle-left">
                    <Icon name={isZoneCollapsed('sec:attention') ? 'next' : 'down'} size="xs" />
                    <span>{t('desktop.sessions.needsYou')}</span>
                  </span>
                  <span class="sessions-zone-count">{partitioned().needsAttention.length}</span>
                </button>
                <Show when={!isZoneCollapsed('sec:attention')}>
                  <For each={needsAttentionDisplay()}>
                    {(item) => (
                      <SessionListCard
                        readOnly={props.readOnly}
                        item={item}
                        selected={isSelected(item)}
                        density={density()}
                        inAttentionZone
                        menuOpen={rowMenu()?.item.sessionId === item.sessionId}
                        canWrite={canWriteItem(item)}
                        nowMs={nowMs()}
                        onSelect={handleSelectSession}
                        onTogglePin={handleTogglePin}
                        onArchive={handleArchive}
                        onRestore={handleRestore}
                        onStop={handleStopSession}
                        onOpenMenu={openMenuForRow}
                      />
                    )}
                  </For>
                </Show>
              </section>
            </Show>

            <Show when={partitioned().pinned.length > 0}>
              <section class="sessions-zone" aria-label={t('desktop.sessions.pinned')}>
                <button
                  type="button"
                  class="sessions-zone-head sessions-zone-toggle"
                  aria-expanded={isZoneCollapsed('sec:pinned') ? 'false' : 'true'}
                  onClick={() => toggleGroupCollapsed('sec:pinned')}
                >
                  <span class="sessions-zone-toggle-left">
                    <Icon name={isZoneCollapsed('sec:pinned') ? 'next' : 'down'} size="xs" />
                    <span>{t('desktop.sessions.pinned')}</span>
                  </span>
                  <span class="sessions-zone-count">{partitioned().pinned.length}</span>
                </button>
                <Show when={!isZoneCollapsed('sec:pinned')}>
                  <For each={windowed.pinned()}>
                    {(item) => (
                      <SessionListCard
                        readOnly={props.readOnly}
                        item={item}
                        selected={isSelected(item)}
                        density={density()}
                        menuOpen={rowMenu()?.item.sessionId === item.sessionId}
                        canWrite={canWriteItem(item)}
                        nowMs={nowMs()}
                        onSelect={handleSelectSession}
                        onTogglePin={handleTogglePin}
                        onArchive={handleArchive}
                        onRestore={handleRestore}
                        onStop={handleStopSession}
                        onOpenMenu={openMenuForRow}
                      />
                    )}
                  </For>
                </Show>
              </section>
            </Show>

            <Show when={recentDisplay().length > 0}>
              <section class="sessions-zone" aria-label={t('desktop.sessions.recent')}>
                <button
                  type="button"
                  class="sessions-zone-head sessions-zone-toggle"
                  aria-expanded={isZoneCollapsed('sec:recent') ? 'false' : 'true'}
                  onClick={() => toggleGroupCollapsed('sec:recent')}
                >
                  <span class="sessions-zone-toggle-left">
                    <Icon name={isZoneCollapsed('sec:recent') ? 'next' : 'down'} size="xs" />
                    <span>{t('desktop.sessions.recent')}</span>
                  </span>
                  <span class="sessions-zone-count">{partitioned().recentTotal}</span>
                </button>
                <Show when={!isZoneCollapsed('sec:recent')}>
                  <For each={recentDisplay()}>
                    {(item) => (
                      <SessionListCard
                        readOnly={props.readOnly}
                        item={item}
                        selected={isSelected(item)}
                        density={density()}
                        menuOpen={rowMenu()?.item.sessionId === item.sessionId}
                        canWrite={canWriteItem(item)}
                        nowMs={nowMs()}
                        onSelect={handleSelectSession}
                        onTogglePin={handleTogglePin}
                        onArchive={handleArchive}
                        onRestore={handleRestore}
                        onStop={handleStopSession}
                        onOpenMenu={openMenuForRow}
                      />
                    )}
                  </For>
                  <Show
                    when={
                      partitioned().hasMoreRecent ||
                      (recentExpanded() && partitioned().recentTotal > DEFAULT_RECENT_SESSIONS_LIMIT)
                    }
                  >
                    <button type="button" class="sessions-show-more-btn" onClick={() => setRecentExpanded((v) => !v)}>
                      {recentExpanded()
                        ? t('desktop.sessions.showLess')
                        : t('desktop.sessions.showMoreCount', {
                            count: Math.max(
                              1,
                              Math.min(EXPANDED_RECENT_SESSIONS_LIMIT, partitioned().recentTotal) -
                                partitioned().recent.length,
                            ),
                          })}
                    </button>
                  </Show>
                </Show>
              </section>
            </Show>

            <Show when={partitioned().groups.length > 0}>
              <section class="sessions-zone" aria-label={t('desktop.sessions.workspaces')}>
                <div class="sessions-zone-head">
                  <span>
                    {groupBy() === 'entity'
                      ? t('desktop.sessions.groupByEntity')
                      : groupBy() === 'timeline'
                        ? t('desktop.sessions.groupByTimeline')
                        : t('desktop.sessions.workspaces')}
                  </span>
                  <div class="sessions-zone-tools">
                    <button
                      type="button"
                      class="sessions-zone-tool-btn"
                      title={t('desktop.sessions.cycleGroupBy')}
                      aria-label={t('desktop.sessions.cycleGroupBy')}
                      onClick={() => {
                        const order: SessionHubGroupBy[] = ['workspace', 'entity', 'timeline'];
                        updatePrefs({ groupBy: order[(order.indexOf(groupBy()) + 1) % order.length]! });
                      }}
                    >
                      <Icon name="grid" size="xs" />
                    </button>
                    <button
                      type="button"
                      class="sessions-zone-tool-btn"
                      title={t(allGroupsCollapsed() ? 'desktop.sessions.expandAll' : 'desktop.sessions.collapseAll')}
                      aria-label={t(
                        allGroupsCollapsed() ? 'desktop.sessions.expandAll' : 'desktop.sessions.collapseAll',
                      )}
                      onClick={toggleCollapseAllGroups}
                    >
                      <Icon name={allGroupsCollapsed() ? 'down' : 'up'} size="xs" />
                    </button>
                  </div>
                </div>

                <For each={windowed.groups()}>
                  {(group) => {
                    const isCollapsed = () => collapsedGroups().has(group.id) && !filterQuery().trim();
                    return (
                      <div class="sessions-ws-group">
                        <div class="sessions-ws-header">
                          <button
                            type="button"
                            class="sessions-ws-toggle"
                            aria-expanded={isCollapsed() ? 'false' : 'true'}
                            onClick={() => toggleGroupCollapsed(group.id)}
                          >
                            <Icon name={isCollapsed() ? 'next' : 'down'} size="xs" />
                            <Icon
                              name={
                                group.kind === 'unscoped_bots' || group.kind === 'bot'
                                  ? 'bot'
                                  : group.kind === 'group'
                                    ? 'users'
                                    : group.kind === 'project'
                                      ? 'folder'
                                      : 'clock'
                              }
                              size="xs"
                              class="sessions-ws-icon"
                            />
                            <span class="sessions-ws-name">{groupDisplayTitle(group)}</span>
                            <Show when={group.items.length > 0}>
                              <span class="sessions-ws-count">{group.items.length}</span>
                            </Show>
                          </button>

                          <Show
                            when={
                              ((group.kind === 'project' && group.defaultEntityKind && group.defaultEntityId) ||
                                (group.kind === 'bot' && group.defaultEntityId) ||
                                (group.kind === 'group' && group.defaultEntityId)) &&
                              canWriteItem({
                                kind: group.defaultEntityKind ?? (group.kind === 'group' ? 'group' : 'bot'),
                                entityId: group.defaultEntityId!,
                              })
                            }
                          >
                            <button
                              type="button"
                              class="sessions-ws-add-btn"
                              title={t('desktop.sessions.newInWorkspace')}
                              aria-label={t('desktop.sessions.newInWorkspace')}
                              onClick={() =>
                                void handleCreateSession({
                                  kind: group.defaultEntityKind ?? (group.kind === 'group' ? 'group' : 'bot'),
                                  entityId: group.defaultEntityId!,
                                  ...(group.kind === 'project' ? { projectId: group.id } : {}),
                                })
                              }
                            >
                              <Icon name="plus" size="xs" />
                            </button>
                          </Show>
                        </div>

                        <Show when={!isCollapsed()}>
                          <div class="sessions-ws-children">
                            <Show
                              when={group.items.length > 0}
                              fallback={<div class="sessions-ws-empty">{t('desktop.sessions.emptyWorkspace')}</div>}
                            >
                              <For each={windowed.items(group)}>
                                {(item) => (
                                  <SessionListCard
                                    readOnly={props.readOnly}
                                    item={item}
                                    selected={isSelected(item)}
                                    density={density()}
                                    hideProjectTag={group.kind === 'project' || group.kind === 'unscoped_bots'}
                                    hideEntityTag={group.kind === 'bot' || group.kind === 'group'}
                                    menuOpen={rowMenu()?.item.sessionId === item.sessionId}
                                    canWrite={canWriteItem(item)}
                                    nowMs={nowMs()}
                                    onSelect={handleSelectSession}
                                    onTogglePin={handleTogglePin}
                                    onArchive={handleArchive}
                                    onRestore={handleRestore}
                                    onStop={handleStopSession}
                                    onOpenMenu={openMenuForRow}
                                  />
                                )}
                              </For>
                            </Show>
                          </div>
                        </Show>
                      </div>
                    );
                  }}
                </For>
              </section>
            </Show>
          </Show>
        </Show>
      </div>

      <SessionsSidebarMenus
        filterMenuOpen={filterMenuOpen()}
        filterAnchorEl={filterBtnEl}
        statusFilter={props.statusFilter}
        groupBy={groupBy()}
        density={density()}
        includeAutomation={props.includeAutomation}
        onCloseFilterMenu={() => setFilterMenuOpen(false)}
        onSelectStatusFilter={props.onStatusFilterChange}
        onSelectGroupBy={(next) => updatePrefs({ groupBy: next })}
        onToggleDensity={() => updatePrefs({ density: density() === 'compact' ? 'comfortable' : 'compact' })}
        onToggleAutomation={() => updatePrefs({ includeAutomation: !props.includeAutomation })}
        newMenuOpen={newMenuOpen()}
        newAnchorEl={newBtnEl}
        activeBots={activeBots()}
        activeGroups={activeGroups()}
        onCloseNewMenu={() => setNewMenuOpen(false)}
        onCreateSession={(target) => void handleCreateSession(target)}
        rowMenu={rowMenu()}
        canWrite={rowMenu()?.item ? canWriteItem(rowMenu()!.item) : props.canWrite}
        onCloseRowMenu={() => setRowMenu(undefined)}
        onTogglePin={(item) => void handleTogglePin(item)}
        onStartRename={(item) => setRenameTarget({ item, value: item.title })}
        onRegenerateTitle={(item) => void handleRegenerateTitle(item)}
        onToggleRead={(item) => void handleToggleRead(item)}
        onArchive={(item) => void handleArchive(item)}
        onRestore={(item) => void handleRestore(item)}
        onRequestDelete={setDeleteTarget}
        onNavigate={props.onNavigate}
        renameTarget={renameTarget()}
        onRenameInput={(value) => setRenameTarget((prev) => (prev ? { ...prev, value } : prev))}
        onCancelRename={() => setRenameTarget(undefined)}
        onCommitRename={() => void handleCommitRename()}
        deleteTarget={deleteTarget()}
        onCancelDelete={() => setDeleteTarget(undefined)}
        onConfirmDelete={() => void handleConfirmDelete()}
      />
    </aside>
  );
}
