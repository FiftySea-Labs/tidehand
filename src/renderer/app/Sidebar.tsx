import type { AvatarLiveState } from '@tidehand/avatar-kit';
import { compareEntityAttention, type EntityAttentionEntry } from '@tidehand/remote-protocol';
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import type { FlowGroup } from '../features/flows/live-types';
import type { BotGroup, GroupChat, SidebarItemRef, SidebarSortMode } from '../features/groups/live-types';
import type { ProjectListItem } from '../features/projects/live-types';
import { SidebarProjectList } from '../features/projects/SidebarProjectList';
import type { RemoteHostPublicEntry } from '../features/remote/remote-clients-types';
import { usePreferences } from '../i18n/preferences';
import { Collapse } from '../ui/Collapse';
import { Icon } from '../ui/icons';
import { EntityActionMenu } from './EntityActionMenu';
import { SidebarFilteredList } from './SidebarFilteredList';
import { SidebarFocusedGroup } from './SidebarFocusedGroup';
import { SidebarGroupFilterBar } from './SidebarGroupFilterBar';
import { SidebarGroupMenu, type SidebarGroupMenuState } from './SidebarGroupMenu';
import { SidebarHeader } from './SidebarHeader';
import { SidebarPinnedDock } from './SidebarPinnedDock';
import { SidebarFlowRow, SidebarRosterRow } from './SidebarRow';
import { go, href, type EntityKind } from './navigation';
import { createSidebarScrollAnchor } from './sidebar-scroll-anchor';
import type { SidebarEntityRow, SidebarFilterPillEntry, SidebarMenuTarget, UnifiedRosterItem } from './sidebar-types';
import { useAttentionGraceSettle } from './useAttentionGraceSettle';
import { useSidebarDrag } from './useSidebarDrag';
import '../features/groups/groups.css';

function readCollapsedSet(hostId: string): Set<string> {
  try {
    const raw = localStorage.getItem(`tidehand:sidebar-collapsed:${hostId}`);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((v): v is string => typeof v === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

function saveCollapsedSet(hostId: string, set: ReadonlySet<string>): void {
  try {
    localStorage.setItem(`tidehand:sidebar-collapsed:${hostId}`, JSON.stringify([...set]));
  } catch {
    // Ignore storage unavailability.
  }
}

export function Sidebar(props: {
  page: string;
  kind: EntityKind;
  bots: readonly SidebarEntityRow[];
  groupChats?: readonly GroupChat[];
  botGroups?: readonly BotGroup[];
  flowGroups?: readonly FlowGroup[];
  flows: readonly SidebarEntityRow[];
  projects?: readonly ProjectListItem[];
  selectedProject?: string;
  selectedBot?: string;
  selectedGroupChat?: string;
  selectedFlow?: string;
  pinnedKeys?: ReadonlySet<string>;
  waitingKeys?: ReadonlySet<string>;
  attentionMap?: ReadonlyMap<string, EntityAttentionEntry>;
  activeToolByEntity?: ReadonlyMap<string, string>;
  entityStates?: ReadonlyMap<string, AvatarLiveState>;
  pinOrder?: readonly SidebarItemRef[];
  itemOrder?: readonly SidebarItemRef[];
  sortMode?: SidebarSortMode;
  desktop: boolean;
  attentionCount: number;
  inboxUnreadCount?: number;
  archivedRosterCount?: number;
  archivedFlowsCount?: number;
  examples: boolean;
  activeHostId?: string | 'local';
  remoteHosts?: readonly RemoteHostPublicEntry[];
  canCreate?: boolean;
  onSelectHost?: (hostId: string | 'local') => void;
  onConnectRemoteHost?: () => void;
  onTogglePin?: (kind: 'bot' | 'group' | 'flow' | 'project', id: string) => void;
  onSetSortMode?: (mode: SidebarSortMode) => void;
  onReorderItems?: (itemOrder: SidebarItemRef[]) => void;
  onReorderPins?: (pins: SidebarItemRef[]) => void;
  onAssignGroup?: (ref: { kind: 'bot' | 'group'; id: string }, groupId: string | null) => void;
  onReorderGroups?: (orderedIds: string[]) => void;
  onCreateGroup?: () => void;
  onRenameGroup?: (group: BotGroup) => void;
  onDeleteGroup?: (group: BotGroup) => void;
  onAssignFlowGroup?: (flowId: string, groupId: string | null) => void;
  onReorderFlowGroups?: (groupIds: string[]) => void;
  onCreateFlowGroup?: () => void;
  onRenameFlowGroup?: (group: FlowGroup) => void;
  onDeleteFlowGroup?: (group: FlowGroup) => void;
  onSearch: (initialQuery?: string) => void;
  onNew: () => void;
  onNavigate: () => void;
  onPointerEnter?: (event: PointerEvent) => void;
  onPointerLeave?: (event: PointerEvent) => void;
}) {
  const { t } = usePreferences();
  const remoteHosts = () => props.remoteHosts ?? [];
  const activeHostId = () => props.activeHostId ?? 'local';
  const canManageGroups = () => props.canCreate !== false && Boolean(props.onAssignGroup);
  const canManageFlowGroups = () => props.canCreate !== false && Boolean(props.onAssignFlowGroup);
  const sortMode = () => props.sortMode ?? 'recent';
  const botGroups = () => props.botGroups ?? [];
  const flowGroups = () => props.flowGroups ?? [];
  const groupChats = () => (props.groupChats ?? []).filter((g) => !g.archived);

  // Per-host client-local folder collapse state.
  const [collapsedIds, setCollapsedIds] = createSignal<Set<string>>(readCollapsedSet(activeHostId()));
  // Active top-level group filter pill (`null` = All).
  const [activeGroupFilter, setActiveGroupFilter] = createSignal<string | null>(null);
  // Inline live filter query for the visible Context List.
  const [filterQuery, setFilterQuery] = createSignal('');
  const isFiltering = () => filterQuery().trim().length > 0;
  let navScrollEl: HTMLElement | undefined;
  const scrollAnchor = createSidebarScrollAnchor();
  onCleanup(() => scrollAnchor.dispose());

  createEffect(
    () => activeHostId(),
    (hostId) => {
      setCollapsedIds(readCollapsedSet(hostId));
      setActiveGroupFilter(null);
      setFilterQuery('');
    },
  );

  createEffect(
    () => props.kind,
    () => {
      setActiveGroupFilter(null);
      setFilterQuery('');
    },
  );

  function toggleCollapsed(groupId: string) {
    scrollAnchor.capture(navScrollEl, { dragging: false, searching: false });
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      saveCollapsedSet(activeHostId(), next);
      return next;
    });
    scrollAnchor.restore(navScrollEl);
  }

  // Context menu state for BOT / Group Chat / Flow rows (handled by unified EntityActionMenu).
  const [contextMenu, setContextMenu] = createSignal<{
    item: SidebarMenuTarget;
    x: number;
    y: number;
  }>();

  // Group header overflow (`…`) and context menu state for BOT & Flow folders.
  const [groupMenu, setGroupMenu] = createSignal<SidebarGroupMenuState>();
  const isGroupMenuOpen = (kind: SidebarGroupMenuState['kind'], id: string) =>
    groupMenu()?.kind === kind && groupMenu()?.group.id === id;
  function openGroupMenuFromClick(e: MouseEvent & { currentTarget: HTMLElement }, next: SidebarGroupMenuState) {
    e.stopPropagation();
    setContextMenu(undefined);
    setGroupMenu(isGroupMenuOpen(next.kind, next.group.id) ? undefined : next);
  }
  function openGroupMenuFromContext(e: MouseEvent, next: SidebarGroupMenuState) {
    e.preventDefault();
    setContextMenu(undefined);
    setGroupMenu(next);
  }

  const [attentionHovered, setAttentionHovered] = createSignal(false);
  const { effectiveMap: effectiveAttentionMap, isSettledGrace } = useAttentionGraceSettle(
    () => props.attentionMap,
    attentionHovered,
    () => props.activeHostId,
  );
  const isPinned = (entityKind: 'bot' | 'group' | 'flow', id: string) =>
    Boolean(props.pinnedKeys?.has(`${entityKind}:${id}`));
  const attentionFor = (entityKind: 'bot' | 'group' | 'flow', id: string) =>
    effectiveAttentionMap().get(`${entityKind}:${id}`);
  const isWaiting = (entityKind: 'bot' | 'group' | 'flow', id: string) =>
    Boolean(effectiveAttentionMap().has(`${entityKind}:${id}`) || props.waitingKeys?.has(`${entityKind}:${id}`));
  const entityState = (entityKind: 'bot' | 'group' | 'flow', id: string): AvatarLiveState =>
    props.entityStates?.get(`${entityKind}:${id}`) ?? (isWaiting(entityKind, id) ? 'waiting' : 'idle');

  const botsById = createMemo(() => new Map(props.bots.map((b) => [b.id, b])));
  const manualRank = createMemo(() => {
    const map = new Map<string, number>();
    for (const [idx, ref] of (props.itemOrder ?? []).entries()) {
      map.set(`${ref.kind}:${ref.id}`, idx);
    }
    return map;
  });
  const pinRank = createMemo(() => {
    const map = new Map<string, number>();
    for (const [idx, ref] of (props.pinOrder ?? []).entries()) {
      map.set(`${ref.kind}:${ref.id}`, idx);
    }
    return map;
  });

  const allRosterItems = createMemo<UnifiedRosterItem[]>(() => {
    const botItems: UnifiedRosterItem[] = props.bots.map((bot) => ({
      kind: 'bot',
      id: bot.id,
      name: bot.name,
      title: bot.title,
      groupId: bot.groupId,
      updatedAt: bot.updatedAt ?? 0,
      unreadCount: bot.unreadCount ?? 0,
      bot,
    }));
    const chatItems: UnifiedRosterItem[] = groupChats().map((gc) => {
      const members = gc.memberBotIds.map((id) => botsById().get(id)).filter((b): b is SidebarEntityRow => Boolean(b));
      const subtitle =
        members.length > 0
          ? members
              .slice(0, 3)
              .map((m) => m.name)
              .join(' · ')
          : t('desktop.nav.groupChat');
      return {
        kind: 'group',
        id: gc.id,
        name: gc.name,
        title: subtitle,
        groupId: gc.groupId,
        updatedAt: gc.lastActivityAt || gc.updatedAt || 0,
        unreadCount: gc.unreadCount ?? 0,
        groupChat: gc,
        memberBots: members,
      };
    });
    return [...botItems, ...chatItems];
  });

  function sortItems(items: readonly UnifiedRosterItem[]): UnifiedRosterItem[] {
    const list = [...items];
    if (sortMode() === 'manual') {
      const ranks = manualRank();
      return list.sort((a, b) => {
        const ra = ranks.get(`${a.kind}:${a.id}`);
        const rb = ranks.get(`${b.kind}:${b.id}`);
        if (ra !== undefined && rb !== undefined) return ra - rb;
        if (ra !== undefined) return -1;
        if (rb !== undefined) return 1;
        return b.updatedAt - a.updatedAt;
      });
    }
    return list.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  const waitingRoster = createMemo(() =>
    allRosterItems()
      .filter((item) => isWaiting(item.kind, item.id))
      .sort((a, b) => {
        const ea = attentionFor(a.kind, a.id);
        const eb = attentionFor(b.kind, b.id);
        if (ea && eb) return compareEntityAttention(ea, eb);
        if (ea) return -1;
        if (eb) return 1;
        return b.updatedAt - a.updatedAt;
      }),
  );
  const waitingRosterHasDecide = createMemo(() =>
    waitingRoster().some((item) => attentionFor(item.kind, item.id)?.tier === 'decide'),
  );

  const pinnedRoster = createMemo(() => {
    const ranks = pinRank();
    return allRosterItems()
      .filter((item) => isPinned(item.kind, item.id) && !isWaiting(item.kind, item.id))
      .sort((a, b) => {
        const ra = ranks.get(`${a.kind}:${a.id}`) ?? Number.MAX_SAFE_INTEGER;
        const rb = ranks.get(`${b.kind}:${b.id}`) ?? Number.MAX_SAFE_INTEGER;
        return ra - rb || b.updatedAt - a.updatedAt;
      });
  });

  const regularRoster = createMemo(() =>
    sortItems(allRosterItems().filter((item) => !isPinned(item.kind, item.id) && !isWaiting(item.kind, item.id))),
  );

  const validGroupIds = createMemo(() => new Set(botGroups().map((g) => g.id)));
  const hasGroups = () => botGroups().length > 0;

  function countRosterUnread(items: readonly UnifiedRosterItem[]): number {
    let total = 0;
    for (const item of items) {
      const selected = item.kind === 'bot' ? props.selectedBot === item.id : props.selectedGroupChat === item.id;
      if (!selected) total += item.unreadCount;
    }
    return total;
  }

  function resolveAttentionTierForKeys(
    entries: readonly { kind: 'bot' | 'group' | 'flow'; id: string }[],
  ): 'decide' | 'fix' | null {
    let tier: 'decide' | 'fix' | null = null;
    for (const entry of entries) {
      const att = attentionFor(entry.kind, entry.id);
      if (att?.tier === 'decide') return 'decide';
      if (att?.tier === 'fix' || isWaiting(entry.kind, entry.id)) {
        tier = 'fix';
      }
    }
    return tier;
  }

  const groupedSections = createMemo(() =>
    botGroups().map((group) => ({
      group,
      items: regularRoster().filter((item) => item.groupId === group.id),
    })),
  );

  const ungroupedItems = createMemo(() =>
    regularRoster().filter((item) => !item.groupId || !validGroupIds().has(item.groupId)),
  );

  const waitingFlows = createMemo(() =>
    props.flows
      .filter((item) => isWaiting('flow', item.id))
      .sort((a, b) => {
        const ea = attentionFor('flow', a.id);
        const eb = attentionFor('flow', b.id);
        if (ea && eb) return compareEntityAttention(ea, eb);
        if (ea) return -1;
        if (eb) return 1;
        return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
      }),
  );
  const waitingFlowsHasDecide = createMemo(() =>
    waitingFlows().some((item) => attentionFor('flow', item.id)?.tier === 'decide'),
  );
  const pinnedFlows = createMemo(() => {
    const ranks = pinRank();
    return props.flows
      .filter((item) => isPinned('flow', item.id) && !isWaiting('flow', item.id))
      .sort((a, b) => {
        const ra = ranks.get(`flow:${a.id}`) ?? Number.MAX_SAFE_INTEGER;
        const rb = ranks.get(`flow:${b.id}`) ?? Number.MAX_SAFE_INTEGER;
        return ra - rb || (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
      });
  });
  const regularFlows = createMemo(() =>
    props.flows.filter((item) => !isPinned('flow', item.id) && !isWaiting('flow', item.id)),
  );
  const validFlowGroupIds = createMemo(() => new Set(flowGroups().map((g) => g.id)));
  const hasFlowGroups = () => flowGroups().length > 0;
  const groupedFlowSections = createMemo(() =>
    flowGroups().map((group) => ({
      group,
      items: regularFlows().filter((item) => item.groupId === group.id),
    })),
  );
  const ungroupedFlows = createMemo(() =>
    regularFlows().filter((item) => !item.groupId || !validFlowGroupIds().has(item.groupId)),
  );

  // Guard active group filter if the selected group was deleted or no longer exists.
  const effectiveGroupFilter = createMemo(() => {
    const selected = activeGroupFilter();
    if (!selected) return null;
    if (props.kind === 'bots') {
      return validGroupIds().has(selected) ? selected : null;
    }
    return validFlowGroupIds().has(selected) ? selected : null;
  });

  const filterPillGroups = createMemo<SidebarFilterPillEntry[]>(() => {
    if (props.kind === 'bots') {
      return botGroups().map((group) => {
        const members = allRosterItems().filter((item) => item.groupId === group.id);
        return {
          id: group.id,
          name: group.name,
          count: members.length,
          unreadCount: countRosterUnread(members),
          attentionTier: resolveAttentionTierForKeys(members),
        };
      });
    }
    return flowGroups().map((group) => {
      const members = props.flows.filter((flow) => flow.groupId === group.id);
      return {
        id: group.id,
        name: group.name,
        count: members.length,
        unreadCount: 0,
        attentionTier: resolveAttentionTierForKeys(members.map((flow) => ({ kind: 'flow' as const, id: flow.id }))),
      };
    });
  });

  const focusedRosterSection = createMemo(() => {
    const filterId = effectiveGroupFilter();
    if (!filterId || props.kind !== 'bots') return undefined;
    const group = botGroups().find((g) => g.id === filterId);
    if (!group) return undefined;
    const members = allRosterItems().filter((item) => item.groupId === filterId);
    const waiting = members
      .filter((item) => isWaiting(item.kind, item.id))
      .sort((a, b) => {
        const ea = attentionFor(a.kind, a.id);
        const eb = attentionFor(b.kind, b.id);
        if (ea && eb) return compareEntityAttention(ea, eb);
        if (ea) return -1;
        if (eb) return 1;
        return b.updatedAt - a.updatedAt;
      });
    const rest = sortItems(members.filter((item) => !isWaiting(item.kind, item.id)));
    return { group, items: [...waiting, ...rest] };
  });

  const focusedFlowSection = createMemo(() => {
    const filterId = effectiveGroupFilter();
    if (!filterId || props.kind !== 'flows') return undefined;
    const group = flowGroups().find((g) => g.id === filterId);
    if (!group) return undefined;
    const members = props.flows.filter((flow) => flow.groupId === filterId);
    const waiting = members
      .filter((flow) => isWaiting('flow', flow.id))
      .sort((a, b) => {
        const ea = attentionFor('flow', a.id);
        const eb = attentionFor('flow', b.id);
        if (ea && eb) return compareEntityAttention(ea, eb);
        if (ea) return -1;
        if (eb) return 1;
        return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
      });
    const rest = members.filter((flow) => !isWaiting('flow', flow.id));
    return { group, items: [...waiting, ...rest] };
  });

  function openRowMenu(event: MouseEvent, item: SidebarMenuTarget) {
    event.preventDefault();
    event.stopPropagation();
    const x = Math.min(event.clientX, window.innerWidth - 210);
    const y = Math.min(event.clientY, window.innerHeight - 220);
    setContextMenu({
      item: { kind: item.kind, id: item.id, groupId: item.groupId },
      x: Math.max(8, x),
      y: Math.max(8, y),
    });
  }

  const drag = useSidebarDrag({
    isPinned,
    pinOrder: () => props.pinOrder,
    sortMode,
    allRosterItems,
    sortItems,
    botGroups,
    flowGroups,
    canManageGroups,
    canManageFlowGroups,
    toggleCollapsed,
    onReorderPins: () => props.onReorderPins,
    onReorderItems: () => props.onReorderItems,
    onSetSortMode: () => props.onSetSortMode,
    onAssignGroup: () => props.onAssignGroup,
    onReorderGroups: () => props.onReorderGroups,
    onAssignFlowGroup: () => props.onAssignFlowGroup,
    onReorderFlowGroups: () => props.onReorderFlowGroups,
  });

  const isRowMenuOpen = (kind: 'bot' | 'group' | 'flow', id: string) =>
    contextMenu()?.item.kind === kind && contextMenu()?.item.id === id;

  function renderFlowRow(
    flow: () => SidebarEntityRow,
    waitingInput: boolean | (() => boolean) = false,
    inFocusedGroup = false,
  ) {
    const key = () => `flow:${flow().id}`;
    const pinned = () => isPinned('flow', flow().id);
    const waiting = () => (typeof waitingInput === 'function' ? waitingInput() : waitingInput);
    return (
      <SidebarFlowRow
        flow={flow()}
        waiting={waiting()}
        showPinnedMark={inFocusedGroup}
        isSelected={props.selectedFlow === flow().id}
        isPinned={pinned()}
        isMenuOpen={isRowMenuOpen('flow', flow().id)}
        isSettledGrace={waiting() && isSettledGrace(key())}
        attention={attentionFor('flow', flow().id)}
        state={entityState('flow', flow().id)}
        canDrag={
          !waiting() &&
          !(inFocusedGroup && pinned()) &&
          (canManageFlowGroups() || (pinned() && Boolean(props.onReorderPins)))
        }
        canOpenMenu={Boolean(props.onTogglePin) || canManageFlowGroups()}
        drag={drag}
        onOpenMenu={openRowMenu}
        onNavigate={props.onNavigate}
      />
    );
  }

  function renderRosterRow(
    item: () => UnifiedRosterItem,
    inAttentionInput: boolean | (() => boolean) = false,
    inFocusedGroup = false,
  ) {
    const key = () => `${item().kind}:${item().id}`;
    const pinned = () => isPinned(item().kind, item().id);
    const inAttention = () => (typeof inAttentionInput === 'function' ? inAttentionInput() : inAttentionInput);
    const selected = () => {
      const current = item();
      return current.kind === 'bot' ? props.selectedBot === current.id : props.selectedGroupChat === current.id;
    };
    return (
      <SidebarRosterRow
        item={item()}
        inAttention={inAttention()}
        showPinnedMark={inFocusedGroup}
        isSelected={selected()}
        isPinned={pinned()}
        isMenuOpen={isRowMenuOpen(item().kind, item().id)}
        isSettledGrace={inAttention() && isSettledGrace(key())}
        attention={attentionFor(item().kind, item().id)}
        state={entityState(item().kind, item().id)}
        activeToolLabel={props.activeToolByEntity?.get(key())}
        canDrag={
          !inAttention() &&
          !(inFocusedGroup && pinned()) &&
          (canManageGroups() || Boolean(props.onReorderItems) || (pinned() && Boolean(props.onReorderPins)))
        }
        canOpenMenu={canManageGroups() || Boolean(props.onTogglePin)}
        drag={drag}
        onOpenMenu={openRowMenu}
        onNavigate={props.onNavigate}
      />
    );
  }

  const showBotSortToggle = () => props.kind === 'bots' && allRosterItems().length > 1 && Boolean(props.onSetSortMode);
  const showInlineSortToggle = () => showBotSortToggle() && (!hasGroups() || isFiltering());

  function handleSidebarLinkClick(event: MouseEvent) {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    const anchor = (event.target as Element | null)?.closest?.('a[href^="#/"]');
    if (!(anchor instanceof HTMLAnchorElement)) return;
    const rawHref = anchor.getAttribute('href');
    if (!rawHref?.startsWith('#/')) return;
    event.preventDefault();
    go(rawHref.slice(2));
  }

  return (
    <aside
      class="sidebar"
      id="workspace-navigation"
      onClick={handleSidebarLinkClick}
      onPointerEnter={props.onPointerEnter}
      onPointerLeave={props.onPointerLeave}
    >
      <SidebarHeader
        kind={props.kind}
        activeHostId={activeHostId()}
        remoteHosts={remoteHosts()}
        canCreate={props.canCreate !== false}
        sortMode={sortMode()}
        showInlineSortToggle={showInlineSortToggle()}
        filterQuery={filterQuery()}
        onFilterQueryChange={setFilterQuery}
        onSetSortMode={props.onSetSortMode}
        onSearch={props.onSearch}
        onNew={props.onNew}
      />

      <Show when={props.kind !== 'projects' && !isFiltering()}>
        <SidebarGroupFilterBar
          groups={filterPillGroups()}
          activeGroupId={effectiveGroupFilter()}
          onSelectGroup={setActiveGroupFilter}
          sortMode={sortMode()}
          showSortToggle={showBotSortToggle()}
          onSetSortMode={(mode) => props.onSetSortMode?.(mode)}
        />
      </Show>

      <nav ref={navScrollEl} class="sidebar-scroll" aria-label={t(`desktop.base.${props.kind}`)}>
        <Show
          when={!isFiltering()}
          fallback={
            <SidebarFilteredList
              kind={props.kind}
              query={filterQuery()}
              allRosterItems={allRosterItems()}
              sortRoster={sortItems}
              allFlows={props.flows}
              allProjects={props.projects ?? []}
              allBots={props.bots}
              selectedProject={props.selectedProject}
              pinnedKeys={props.pinnedKeys}
              onToggleProjectPin={props.onTogglePin ? (id) => props.onTogglePin?.('project', id) : undefined}
              onSearchGlobal={(q) => props.onSearch(q)}
              onNavigate={props.onNavigate}
              renderRosterRow={(item) => renderRosterRow(item, () => isWaiting(item().kind, item().id))}
              renderFlowRow={(flow) => renderFlowRow(flow, () => isWaiting('flow', flow().id))}
            />
          }
        >
          <Show
            when={props.kind !== 'projects'}
            fallback={
              <SidebarProjectList
                projects={props.projects ?? []}
                bots={props.bots}
                selectedProject={props.selectedProject}
                pinnedKeys={props.pinnedKeys}
                onTogglePin={props.onTogglePin ? (id) => props.onTogglePin?.('project', id) : undefined}
                onNavigate={props.onNavigate}
              />
            }
          >
            <Show
              when={props.kind === 'bots'}
              fallback={
                <Show
                  when={props.flows.length > 0 || hasFlowGroups()}
                  fallback={<p class="sidebar-empty">{t('desktop.base.noFlows')}</p>}
                >
                  <Show
                    when={!focusedFlowSection()}
                    fallback={
                      <Show when={focusedFlowSection()}>
                        {(focused) => (
                          <SidebarFocusedGroup
                            dataGroupAttr="flow"
                            groupId={focused().group.id}
                            groupName={focused().group.name}
                            count={focused().items.length}
                            canManage={canManageFlowGroups()}
                            isMenuOpen={isGroupMenuOpen('flow_group', focused().group.id)}
                            onPointerEnter={() => setAttentionHovered(true)}
                            onPointerLeave={() => setAttentionHovered(false)}
                            onContextMenu={(e) =>
                              openGroupMenuFromContext(e, {
                                kind: 'flow_group',
                                group: focused().group,
                                anchorPoint: { x: e.clientX, y: e.clientY },
                              })
                            }
                            onOpenMenuClick={(e) =>
                              openGroupMenuFromClick(e, {
                                kind: 'flow_group',
                                group: focused().group,
                                anchorEl: e.currentTarget,
                              })
                            }
                          >
                            <For each={focused().items} keyed={(flow) => flow.id}>
                              {(flow) => renderFlowRow(flow, () => isWaiting('flow', flow().id), true)}
                            </For>
                          </SidebarFocusedGroup>
                        )}
                      </Show>
                    }
                  >
                    <Show when={waitingFlows().length > 0}>
                      <div
                        class="sidebar-attention-section"
                        onPointerEnter={() => setAttentionHovered(true)}
                        onPointerLeave={() => setAttentionHovered(false)}
                      >
                        <div class="sidebar-group-label sidebar-group-label-attention">
                          <span
                            class={['sidebar-attention-dot', waitingFlowsHasDecide() ? 'is-decide' : 'is-fix']}
                            aria-hidden="true"
                          />
                          <span>{t('common.list.needsAttention')}</span>
                          <span class="sidebar-attention-count">{waitingFlows().length}</span>
                        </div>
                        <For each={waitingFlows()} keyed={(flow) => flow.id}>
                          {(flow) => renderFlowRow(flow, true)}
                        </For>
                      </div>
                      <Show when={pinnedFlows().length === 0 && !hasFlowGroups() && regularFlows().length > 0}>
                        <div class="sidebar-group-label">{t('desktop.nav.allFlows')}</div>
                      </Show>
                    </Show>

                    <Show when={pinnedFlows().length > 0}>
                      <SidebarPinnedDock
                        mode="flows"
                        flows={pinnedFlows()}
                        selectedFlow={props.selectedFlow}
                        entityState={entityState}
                        canReorderPins={Boolean(props.onReorderPins)}
                        canOpenMenu={Boolean(props.onTogglePin) || canManageFlowGroups()}
                        isMenuOpen={isRowMenuOpen}
                        hasAnyMenuOpen={Boolean(contextMenu() || groupMenu())}
                        drag={drag}
                        onOpenMenu={openRowMenu}
                        onNavigate={props.onNavigate}
                      />
                      <Show when={!hasFlowGroups() && regularFlows().length > 0}>
                        <div class="sidebar-group-label">{t('desktop.nav.allFlows')}</div>
                      </Show>
                    </Show>

                    <Show
                      when={hasFlowGroups()}
                      fallback={
                        <For each={regularFlows()} keyed={(flow) => flow.id}>
                          {(flow) => renderFlowRow(flow)}
                        </For>
                      }
                    >
                      <For each={groupedFlowSections()} keyed={(section) => section.group.id}>
                        {(section) => {
                          const collapseKey = () => `flow:${section().group.id}`;
                          const isCollapsed = () => collapsedIds().has(collapseKey());
                          return (
                            <div class="sidebar-folder-section" data-flow-group-id={section().group.id}>
                              <div
                                class={[
                                  'sidebar-folder-header',
                                  {
                                    'is-drop-target': drag.dropTargetGroupId() === collapseKey(),
                                    'is-menu-open': isGroupMenuOpen('flow_group', section().group.id),
                                    'is-collapsed': isCollapsed(),
                                  },
                                ]}
                                onContextMenu={(e) => {
                                  if (canManageFlowGroups())
                                    openGroupMenuFromContext(e, {
                                      kind: 'flow_group',
                                      group: section().group,
                                      anchorPoint: { x: e.clientX, y: e.clientY },
                                    });
                                }}
                                draggable={canManageFlowGroups() && props.onReorderFlowGroups ? 'true' : 'false'}
                                onDragStart={(e) => {
                                  drag.setDraggingFlowGroupId(section().group.id);
                                  e.dataTransfer?.setData('text/plain', `flow-folder:${section().group.id}`);
                                }}
                                onDragOver={(e) => {
                                  if ((!drag.draggingFlowId() || !canManageFlowGroups()) && !drag.draggingFlowGroupId())
                                    return;
                                  e.preventDefault();
                                  drag.setDropTargetGroupId(collapseKey());
                                  if (isCollapsed() && drag.draggingFlowId()) {
                                    drag.scheduleHoverExpand(collapseKey());
                                  }
                                }}
                                onDragLeave={() => {
                                  if (drag.dropTargetGroupId() === collapseKey()) drag.setDropTargetGroupId(undefined);
                                  drag.clearHoverExpandTimer();
                                }}
                                onDrop={(e) => {
                                  e.preventDefault();
                                  drag.handleDropOntoFlowGroup(section().group.id);
                                }}
                                onDragEnd={drag.clearDrag}
                              >
                                <button
                                  type="button"
                                  class="sidebar-folder-toggle"
                                  aria-expanded={!isCollapsed() ? 'true' : 'false'}
                                  onClick={() => toggleCollapsed(collapseKey())}
                                >
                                  <span class={['sidebar-folder-chevron', { 'is-open': !isCollapsed() }]}>
                                    <Icon name="next" size="xs" />
                                  </span>
                                  <span class="sidebar-folder-name">{section().group.name}</span>
                                  <span class="sidebar-folder-count">{section().items.length}</span>
                                </button>
                                <Show when={canManageFlowGroups()}>
                                  <div class="sidebar-folder-actions">
                                    <button
                                      type="button"
                                      class="sidebar-folder-action-btn"
                                      aria-haspopup="menu"
                                      aria-expanded={
                                        isGroupMenuOpen('flow_group', section().group.id) ? 'true' : 'false'
                                      }
                                      aria-label={t('common.action.moreActions')}
                                      title={t('common.action.moreActions')}
                                      onClick={(e) =>
                                        openGroupMenuFromClick(e, {
                                          kind: 'flow_group',
                                          group: section().group,
                                          anchorEl: e.currentTarget,
                                        })
                                      }
                                    >
                                      <Icon name="more" size="sm" />
                                    </button>
                                  </div>
                                </Show>
                              </div>
                              <Collapse open={!isCollapsed()}>
                                <For each={section().items} keyed={(flow) => flow.id}>
                                  {(flow) => renderFlowRow(flow)}
                                </For>
                              </Collapse>
                            </div>
                          );
                        }}
                      </For>

                      <Show when={ungroupedFlows().length > 0}>
                        <div class="sidebar-folder-section" data-flow-group-id="__ungrouped_flows__">
                          <div
                            class={[
                              'sidebar-folder-header',
                              {
                                'is-drop-target': drag.dropTargetGroupId() === '__ungrouped__',
                                'is-collapsed': collapsedIds().has('__ungrouped_flows__'),
                              },
                            ]}
                            onDragOver={(e) => {
                              if (!drag.draggingFlowId() || !canManageFlowGroups()) return;
                              e.preventDefault();
                              drag.setDropTargetGroupId('__ungrouped__');
                            }}
                            onDragLeave={() => {
                              if (drag.dropTargetGroupId() === '__ungrouped__') drag.setDropTargetGroupId(undefined);
                            }}
                            onDrop={(e) => {
                              e.preventDefault();
                              drag.handleDropOntoFlowGroup(null);
                            }}
                          >
                            <button
                              type="button"
                              class="sidebar-folder-toggle"
                              aria-expanded={!collapsedIds().has('__ungrouped_flows__') ? 'true' : 'false'}
                              onClick={() => toggleCollapsed('__ungrouped_flows__')}
                            >
                              <span
                                class={[
                                  'sidebar-folder-chevron',
                                  { 'is-open': !collapsedIds().has('__ungrouped_flows__') },
                                ]}
                              >
                                <Icon name="next" size="xs" />
                              </span>
                              <span class="sidebar-folder-name">{t('desktop.nav.ungrouped')}</span>
                              <span class="sidebar-folder-count">{ungroupedFlows().length}</span>
                            </button>
                          </div>
                          <Collapse open={!collapsedIds().has('__ungrouped_flows__')}>
                            <For each={ungroupedFlows()} keyed={(flow) => flow.id}>
                              {(flow) => renderFlowRow(flow)}
                            </For>
                          </Collapse>
                        </div>
                      </Show>
                    </Show>

                    <Show when={(props.archivedFlowsCount ?? 0) > 0}>
                      <div class="sidebar-folder-section" data-testid="sidebar-archived-flows-entry">
                        <a
                          class="nav-link"
                          href={href('flows/archived')}
                          aria-current={props.page === 'flows' && !props.selectedFlow ? 'page' : undefined}
                          onClick={props.onNavigate}
                        >
                          <Icon name="history" />
                          <span>{t('common.list.archivedFlows')}</span>
                          <span class="sidebar-folder-count">{props.archivedFlowsCount}</span>
                        </a>
                      </div>
                    </Show>
                  </Show>
                </Show>
              }
            >
              <Show
                when={allRosterItems().length > 0 || hasGroups()}
                fallback={<p class="sidebar-empty">{t('desktop.base.noBots')}</p>}
              >
                <Show
                  when={!focusedRosterSection()}
                  fallback={
                    <Show when={focusedRosterSection()}>
                      {(focused) => (
                        <SidebarFocusedGroup
                          dataGroupAttr="bot"
                          groupId={focused().group.id}
                          groupName={focused().group.name}
                          count={focused().items.length}
                          canManage={canManageGroups()}
                          isMenuOpen={isGroupMenuOpen('bot_group', focused().group.id)}
                          onPointerEnter={() => setAttentionHovered(true)}
                          onPointerLeave={() => setAttentionHovered(false)}
                          onContextMenu={(e) =>
                            openGroupMenuFromContext(e, {
                              kind: 'bot_group',
                              group: focused().group,
                              anchorPoint: { x: e.clientX, y: e.clientY },
                            })
                          }
                          onOpenMenuClick={(e) =>
                            openGroupMenuFromClick(e, {
                              kind: 'bot_group',
                              group: focused().group,
                              anchorEl: e.currentTarget,
                            })
                          }
                        >
                          <For each={focused().items} keyed={(item) => `${item.kind}:${item.id}`}>
                            {(item) => renderRosterRow(item, () => isWaiting(item().kind, item().id), true)}
                          </For>
                        </SidebarFocusedGroup>
                      )}
                    </Show>
                  }
                >
                  {/* Needs attention section above Pinned */}
                  <Show when={waitingRoster().length > 0}>
                    <div
                      class="sidebar-attention-section"
                      onPointerEnter={() => setAttentionHovered(true)}
                      onPointerLeave={() => setAttentionHovered(false)}
                    >
                      <div class="sidebar-group-label sidebar-group-label-attention">
                        <span
                          class={['sidebar-attention-dot', waitingRosterHasDecide() ? 'is-decide' : 'is-fix']}
                          aria-hidden="true"
                        />
                        <span>{t('common.list.needsAttention')}</span>
                        <span class="sidebar-attention-count">{waitingRoster().length}</span>
                      </div>
                      <For each={waitingRoster()} keyed={(item) => `${item.kind}:${item.id}`}>
                        {(item) => renderRosterRow(item, true)}
                      </For>
                    </div>
                    <Show when={pinnedRoster().length === 0 && !hasGroups() && regularRoster().length > 0}>
                      <div class="sidebar-group-label">{t('desktop.nav.allBots')}</div>
                    </Show>
                  </Show>

                  {/* Pinned Companion Dock */}
                  <Show when={pinnedRoster().length > 0}>
                    <SidebarPinnedDock
                      mode="roster"
                      rosterItems={pinnedRoster()}
                      selectedBot={props.selectedBot}
                      selectedGroupChat={props.selectedGroupChat}
                      activeToolByEntity={props.activeToolByEntity}
                      entityState={entityState}
                      canReorderPins={Boolean(props.onReorderPins)}
                      canOpenMenu={canManageGroups() || Boolean(props.onTogglePin)}
                      isMenuOpen={isRowMenuOpen}
                      hasAnyMenuOpen={Boolean(contextMenu() || groupMenu())}
                      drag={drag}
                      onOpenMenu={openRowMenu}
                      onNavigate={props.onNavigate}
                    />
                    <Show when={!hasGroups() && regularRoster().length > 0}>
                      <div class="sidebar-group-label">{t('desktop.nav.allBots')}</div>
                    </Show>
                  </Show>

                  {/* Zero-group state: calm flat list */}
                  <Show
                    when={hasGroups()}
                    fallback={
                      <For each={regularRoster()} keyed={(item) => `${item.kind}:${item.id}`}>
                        {(item) => renderRosterRow(item)}
                      </For>
                    }
                  >
                    <For each={groupedSections()} keyed={(section) => section.group.id}>
                      {(section) => {
                        const isCollapsed = () => collapsedIds().has(section().group.id);
                        const unreadCount = () => countRosterUnread(section().items);
                        const showCollapsedUnread = () => isCollapsed() && unreadCount() > 0;
                        return (
                          <div class="sidebar-folder-section" data-group-id={section().group.id}>
                            <div
                              class={[
                                'sidebar-folder-header',
                                {
                                  'is-drop-target': drag.dropTargetGroupId() === section().group.id,
                                  'is-menu-open': isGroupMenuOpen('bot_group', section().group.id),
                                  'is-collapsed': isCollapsed(),
                                  'has-collapsed-unread': showCollapsedUnread(),
                                },
                              ]}
                              onContextMenu={(e) => {
                                if (canManageGroups())
                                  openGroupMenuFromContext(e, {
                                    kind: 'bot_group',
                                    group: section().group,
                                    anchorPoint: { x: e.clientX, y: e.clientY },
                                  });
                              }}
                              draggable={canManageGroups() && props.onReorderGroups ? 'true' : 'false'}
                              onDragStart={(e) => {
                                drag.setDraggingGroupId(section().group.id);
                                e.dataTransfer?.setData('text/plain', `folder:${section().group.id}`);
                              }}
                              onDragOver={(e) => {
                                if ((!drag.draggingItem() || !canManageGroups()) && !drag.draggingGroupId()) return;
                                e.preventDefault();
                                drag.setDropTargetGroupId(section().group.id);
                                if (isCollapsed() && drag.draggingItem()) {
                                  drag.scheduleHoverExpand(section().group.id);
                                }
                              }}
                              onDragLeave={() => {
                                if (drag.dropTargetGroupId() === section().group.id)
                                  drag.setDropTargetGroupId(undefined);
                                drag.clearHoverExpandTimer();
                              }}
                              onDrop={(e) => {
                                e.preventDefault();
                                drag.handleDropOntoGroup(section().group.id);
                              }}
                              onDragEnd={drag.clearDrag}
                            >
                              <button
                                type="button"
                                class="sidebar-folder-toggle"
                                aria-expanded={!isCollapsed() ? 'true' : 'false'}
                                onClick={() => toggleCollapsed(section().group.id)}
                              >
                                <span class={['sidebar-folder-chevron', { 'is-open': !isCollapsed() }]}>
                                  <Icon name="next" size="xs" />
                                </span>
                                <span class="sidebar-folder-name">{section().group.name}</span>
                                <span class="sidebar-folder-count">{section().items.length}</span>
                                <Show when={showCollapsedUnread()}>
                                  <span class="sidebar-folder-unread-meta">
                                    <span class="sidebar-folder-unread-text">
                                      {t('desktop.nav.collapsedGroupUnread', { count: unreadCount() })}
                                    </span>
                                    <span class="sidebar-folder-unread-dot" aria-hidden="true" />
                                  </span>
                                </Show>
                              </button>
                              <Show when={canManageGroups()}>
                                <div class="sidebar-folder-actions">
                                  <button
                                    type="button"
                                    class="sidebar-folder-action-btn"
                                    aria-haspopup="menu"
                                    aria-expanded={isGroupMenuOpen('bot_group', section().group.id) ? 'true' : 'false'}
                                    aria-label={t('common.action.moreActions')}
                                    title={t('common.action.moreActions')}
                                    onClick={(e) =>
                                      openGroupMenuFromClick(e, {
                                        kind: 'bot_group',
                                        group: section().group,
                                        anchorEl: e.currentTarget,
                                      })
                                    }
                                  >
                                    <Icon name="more" size="sm" />
                                  </button>
                                </div>
                              </Show>
                            </div>
                            <Collapse open={!isCollapsed()}>
                              <For each={section().items} keyed={(item) => `${item.kind}:${item.id}`}>
                                {(item) => renderRosterRow(item)}
                              </For>
                            </Collapse>
                          </div>
                        );
                      }}
                    </For>

                    {/* Ungrouped section: automatically hidden when empty */}
                    <Show when={ungroupedItems().length > 0}>
                      <div class="sidebar-folder-section" data-group-id="__ungrouped__">
                        <div
                          class={[
                            'sidebar-folder-header',
                            {
                              'is-drop-target': drag.dropTargetGroupId() === '__ungrouped__',
                              'is-collapsed': collapsedIds().has('__ungrouped__'),
                              'has-collapsed-unread':
                                collapsedIds().has('__ungrouped__') && countRosterUnread(ungroupedItems()) > 0,
                            },
                          ]}
                          onDragOver={(e) => {
                            if (!drag.draggingItem() || !canManageGroups()) return;
                            e.preventDefault();
                            drag.setDropTargetGroupId('__ungrouped__');
                          }}
                          onDragLeave={() => {
                            if (drag.dropTargetGroupId() === '__ungrouped__') drag.setDropTargetGroupId(undefined);
                          }}
                          onDrop={(e) => {
                            e.preventDefault();
                            drag.handleDropOntoGroup(null);
                          }}
                        >
                          <button
                            type="button"
                            class="sidebar-folder-toggle"
                            aria-expanded={!collapsedIds().has('__ungrouped__') ? 'true' : 'false'}
                            onClick={() => toggleCollapsed('__ungrouped__')}
                          >
                            <span
                              class={['sidebar-folder-chevron', { 'is-open': !collapsedIds().has('__ungrouped__') }]}
                            >
                              <Icon name="next" size="xs" />
                            </span>
                            <span class="sidebar-folder-name">{t('desktop.nav.ungrouped')}</span>
                            <span class="sidebar-folder-count">{ungroupedItems().length}</span>
                            <Show when={collapsedIds().has('__ungrouped__') && countRosterUnread(ungroupedItems()) > 0}>
                              <span class="sidebar-folder-unread-meta">
                                <span class="sidebar-folder-unread-text">
                                  {t('desktop.nav.collapsedGroupUnread', {
                                    count: countRosterUnread(ungroupedItems()),
                                  })}
                                </span>
                                <span class="sidebar-folder-unread-dot" aria-hidden="true" />
                              </span>
                            </Show>
                          </button>
                        </div>
                        <Collapse open={!collapsedIds().has('__ungrouped__')}>
                          <For each={ungroupedItems()} keyed={(item) => `${item.kind}:${item.id}`}>
                            {(item) => renderRosterRow(item)}
                          </For>
                        </Collapse>
                      </div>
                    </Show>
                  </Show>

                  <Show when={(props.archivedRosterCount ?? 0) > 0}>
                    <div class="sidebar-folder-section" data-testid="sidebar-archived-entry">
                      <a
                        class="nav-link"
                        href={href('bots/archived')}
                        aria-current={props.page === 'bots' && !props.selectedBot ? 'page' : undefined}
                        onClick={props.onNavigate}
                      >
                        <Icon name="history" />
                        <span>{t('common.state.archived')}</span>
                        <span class="sidebar-folder-count">{props.archivedRosterCount}</span>
                      </a>
                    </div>
                  </Show>
                </Show>
              </Show>
            </Show>
          </Show>
        </Show>
      </nav>

      {/* Unified entity action menu (identical to right inspector menu) */}
      <Show when={contextMenu()}>
        {(ctx) => (
          <EntityActionMenu
            target={ctx().item}
            anchor={{ x: ctx().x, y: ctx().y }}
            hasPendingDecision={isWaiting(ctx().item.kind, ctx().item.id)}
            onClose={() => setContextMenu(undefined)}
          />
        )}
      </Show>

      {/* Group header overflow (`…`) menu for BOT and Flow folders */}
      <SidebarGroupMenu
        menu={groupMenu()}
        onClose={() => setGroupMenu(undefined)}
        onRenameGroup={props.onRenameGroup}
        onDeleteGroup={props.onDeleteGroup}
        onRenameFlowGroup={props.onRenameFlowGroup}
        onDeleteFlowGroup={props.onDeleteFlowGroup}
      />
    </aside>
  );
}
