import type { AvatarLiveState, EntityAvatarConfig } from '@tidehand/avatar-kit';
import { compareEntityAttention, type EntityAttentionEntry } from '@tidehand/remote-protocol';
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import { Avatar } from '../features/bots/Avatar';
import { FlowAvatar } from '../features/flows/FlowAvatar';
import type { FlowGroup } from '../features/flows/live-types';
import { GroupAvatar } from '../features/groups/GroupAvatar';
import type { BotGroup, GroupChat, SidebarItemRef, SidebarSortMode } from '../features/groups/live-types';
import type { RemoteHostPublicEntry } from '../features/remote/remote-clients-types';
import { usePreferences } from '../i18n/preferences';
import { Collapse } from '../ui/Collapse';
import { ChoiceGroup } from '../ui/components';
import { Icon } from '../ui/icons';
import { EntityActionMenu } from './EntityActionMenu';
import { SidebarFooter } from './SidebarFooter';
import { href, type EntityKind } from './navigation';
import {
  formatAttentionChipLabel,
  formatCompactListTime,
  resolveBotRowSubtitle,
  resolveFlowRowSubtitle,
} from './sidebar-presentation';
import { useAttentionGraceSettle } from './useAttentionGraceSettle';
import '../features/groups/groups.css';

type EntityRow = {
  id: string;
  name: string;
  title: string;
  lastMessagePreview?: string;
  lastActivityAt?: number;
  unreadCount?: number;
  latestRunStatus?: string;
  latestRunAt?: number;
  activeStepProgress?: string;
  avatarColor?: string;
  avatar?: EntityAvatarConfig;
  allowShell?: boolean;
  allowWebSearch?: boolean;
  executionMode?: string;
  edges?: readonly unknown[];
  groupId?: string;
  updatedAt?: number;
  paused?: boolean;
};

type UnifiedRosterItem =
  | {
      kind: 'bot';
      id: string;
      name: string;
      title: string;
      groupId?: string;
      updatedAt: number;
      bot: EntityRow;
    }
  | {
      kind: 'group';
      id: string;
      name: string;
      title: string;
      groupId?: string;
      updatedAt: number;
      groupChat: GroupChat;
      memberBots: EntityRow[];
    };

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
  bots: readonly EntityRow[];
  groupChats?: readonly GroupChat[];
  botGroups?: readonly BotGroup[];
  flowGroups?: readonly FlowGroup[];
  flows: readonly EntityRow[];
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
  archivedRosterCount?: number;
  archivedFlowsCount?: number;
  examples: boolean;
  activeHostId?: string | 'local';
  remoteHosts?: readonly RemoteHostPublicEntry[];
  canCreate?: boolean;
  onSelectHost?: (hostId: string | 'local') => void;
  onConnectRemoteHost?: () => void;
  onTogglePin?: (kind: 'bot' | 'group' | 'flow', id: string) => void;
  onSetSortMode?: (mode: SidebarSortMode) => void;
  onReorderItems?: (itemOrder: SidebarItemRef[]) => void;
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
  onKindChange: (kind: EntityKind) => void;
  onSearch: () => void;
  onNew: () => void;
  onNewWindow?: () => void;
  onToggleExamples: () => void;
  onNavigate: () => void;
}) {
  const { t, language } = usePreferences();
  const attention = () => props.attentionCount;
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
  createEffect(
    () => activeHostId(),
    (hostId) => {
      setCollapsedIds(readCollapsedSet(hostId));
    },
  );

  function toggleCollapsed(groupId: string) {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      saveCollapsedSet(activeHostId(), next);
      return next;
    });
  }

  // Context menu state for BOT / Group Chat / Flow rows (handled by unified EntityActionMenu).
  const [contextMenu, setContextMenu] = createSignal<{
    item: { kind: 'bot' | 'group' | 'flow'; id: string; groupId?: string };
    x: number;
    y: number;
  }>();

  // Drag-and-drop state (frozen while dragging to avoid visual jitter).
  const [draggingItem, setDraggingItem] = createSignal<{ kind: 'bot' | 'group'; id: string }>();
  const [draggingFlowId, setDraggingFlowId] = createSignal<string>();
  const [draggingGroupId, setDraggingGroupId] = createSignal<string>();
  const [draggingFlowGroupId, setDraggingFlowGroupId] = createSignal<string>();
  const [dropTargetGroupId, setDropTargetGroupId] = createSignal<string | '__ungrouped__'>();
  const [dropBeforeKey, setDropBeforeKey] = createSignal<string>();
  let hoverExpandTimer: ReturnType<typeof setTimeout> | undefined;

  onCleanup(() => {
    if (hoverExpandTimer) clearTimeout(hoverExpandTimer);
  });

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
    (props.itemOrder ?? []).forEach((ref, idx) => map.set(`${ref.kind}:${ref.id}`, idx));
    return map;
  });
  const pinRank = createMemo(() => {
    const map = new Map<string, number>();
    (props.pinOrder ?? []).forEach((ref, idx) => map.set(`${ref.kind}:${ref.id}`, idx));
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
      bot,
    }));
    const chatItems: UnifiedRosterItem[] = groupChats().map((gc) => {
      const members = gc.memberBotIds.map((id) => botsById().get(id)).filter((b): b is EntityRow => Boolean(b));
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
        groupChat: gc,
        memberBots: members,
      };
    });
    return [...botItems, ...chatItems];
  });

  function sortItems(items: UnifiedRosterItem[]): UnifiedRosterItem[] {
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

  function openRowMenu(event: MouseEvent, item: { kind: 'bot' | 'group' | 'flow'; id: string; groupId?: string }) {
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

  function clearDrag() {
    setDraggingItem(undefined);
    setDraggingFlowId(undefined);
    setDraggingGroupId(undefined);
    setDraggingFlowGroupId(undefined);
    setDropTargetGroupId(undefined);
    setDropBeforeKey(undefined);
    if (hoverExpandTimer) {
      clearTimeout(hoverExpandTimer);
      hoverExpandTimer = undefined;
    }
  }

  function handleDropOntoFlowGroup(targetGroupId: string | null) {
    const flowId = draggingFlowId();
    const draggedGrp = draggingFlowGroupId();
    clearDrag();
    if (flowId && canManageFlowGroups()) {
      props.onAssignFlowGroup?.(flowId, targetGroupId);
      return;
    }
    if (draggedGrp && targetGroupId && draggedGrp !== targetGroupId && props.onReorderFlowGroups) {
      const ids = flowGroups()
        .map((g) => g.id)
        .filter((id) => id !== draggedGrp);
      const targetIdx = ids.indexOf(targetGroupId);
      if (targetIdx >= 0) {
        ids.splice(targetIdx, 0, draggedGrp);
        props.onReorderFlowGroups(ids);
      }
    }
  }

  function renderFlowRow(flow: () => EntityRow, waiting = false) {
    const key = () => `flow:${flow().id}`;
    const isMenuOpen = () => contextMenu()?.item.kind === 'flow' && contextMenu()?.item.id === flow().id;
    const canOpenMenu = () => Boolean(props.onTogglePin) || canManageFlowGroups();
    const att = () => attentionFor('flow', flow().id);
    const settled = () => waiting && isSettledGrace(key());
    const state = () => entityState('flow', flow().id);
    const subtitle = () =>
      settled()
        ? `✓ ${t('common.list.handled')}`
        : resolveFlowRowSubtitle({
            attention: att(),
            state: state(),
            paused: flow().paused,
            latestRunStatus: flow().latestRunStatus,
            latestRunAt: flow().latestRunAt,
            activeStepProgress: flow().activeStepProgress,
            fallbackTitle: flow().title,
            language: language(),
            t,
          });
    return (
      <div
        class={[
          'sidebar-row-wrap',
          {
            'is-dragging': draggingFlowId() === flow().id,
            'is-menu-open': isMenuOpen(),
            'is-settled-grace': settled(),
            'is-attention-row': waiting,
          },
        ]}
        draggable={!waiting && canManageFlowGroups() ? 'true' : 'false'}
        onDragStart={(e) => {
          if (waiting) return;
          setDraggingFlowId(flow().id);
          e.dataTransfer?.setData('text/plain', `flow:${flow().id}`);
        }}
        onDragEnd={clearDrag}
        onContextMenu={(e) => {
          const current = flow();
          if (canOpenMenu()) openRowMenu(e, { kind: 'flow', id: current.id, groupId: current.groupId });
        }}
      >
        <a
          class="sidebar-row"
          href={href(waiting && att()?.runId ? `flows/${flow().id}/runs/${att()!.runId}` : `flows/${flow().id}`)}
          aria-current={props.selectedFlow === flow().id ? 'page' : undefined}
          onClick={props.onNavigate}
        >
          <FlowAvatar flow={flow()} size="small" state={state()} />
          <span class="entry-copy">
            <span class="sidebar-entry-title-row">
              <strong>{flow().name}</strong>
              <Show when={waiting && isPinned('flow', flow().id)}>
                <span class="sidebar-pinned-mark" title={t('common.list.pinned')} aria-label={t('common.list.pinned')}>
                  <Icon name="pin" size="xs" />
                </span>
              </Show>
              <Show when={waiting && att()}>
                {(entry) => (
                  <span
                    class={['sidebar-wait-chip', settled() ? 'is-handled' : `is-${entry().tier}`]}
                    title={entry().summary || entry().title}
                  >
                    <span class="sidebar-wait-chip-dot" aria-hidden="true" />
                    <span class="sidebar-wait-chip-label">
                      {settled() ? t('common.list.handled') : formatAttentionChipLabel(entry(), t)}
                    </span>
                  </span>
                )}
              </Show>
            </span>
            <Show when={subtitle()}>
              <span class={['sidebar-row-subtitle', { 'is-attention': Boolean(waiting && att() && !settled()) }]}>
                {subtitle()}
              </span>
            </Show>
          </span>
        </a>
        <Show when={canOpenMenu()}>
          <div class="sidebar-row-actions">
            <button
              type="button"
              class="sidebar-row-menu-btn"
              aria-label={t('common.action.moreActions')}
              title={t('desktop.nav.organize')}
              aria-expanded={isMenuOpen() ? 'true' : 'false'}
              onClick={(e) => {
                const current = flow();
                openRowMenu(e, { kind: 'flow', id: current.id, groupId: current.groupId });
              }}
            >
              <Icon name="more" size="sm" />
            </button>
          </div>
        </Show>
      </div>
    );
  }

  function handleDropOntoGroup(targetGroupId: string | null) {
    const item = draggingItem();
    const draggedGrp = draggingGroupId();
    clearDrag();
    if (item && canManageGroups()) {
      props.onAssignGroup?.(item, targetGroupId);
      return;
    }
    if (draggedGrp && targetGroupId && draggedGrp !== targetGroupId && props.onReorderGroups) {
      const ids = botGroups()
        .map((g) => g.id)
        .filter((id) => id !== draggedGrp);
      const targetIdx = ids.indexOf(targetGroupId);
      if (targetIdx >= 0) {
        ids.splice(targetIdx, 0, draggedGrp);
        props.onReorderGroups(ids);
      }
    }
  }

  function handleDropBeforeItem(target: UnifiedRosterItem) {
    const dragged = draggingItem();
    clearDrag();
    if (!dragged) return;
    if (dragged.kind === target.kind && dragged.id === target.id) return;

    const currentItems = allRosterItems();
    const draggedEntry = currentItems.find((i) => i.kind === dragged.kind && i.id === dragged.id);
    if (canManageGroups() && draggedEntry && (draggedEntry.groupId ?? null) !== (target.groupId ?? null)) {
      props.onAssignGroup?.(dragged, target.groupId ?? null);
    }

    if (props.onReorderItems) {
      const ordered = sortItems(currentItems).map((i): SidebarItemRef => ({ kind: i.kind, id: i.id }));
      const filtered = ordered.filter((r) => !(r.kind === dragged.kind && r.id === dragged.id));
      const idx = filtered.findIndex((r) => r.kind === target.kind && r.id === target.id);
      if (idx >= 0) {
        filtered.splice(idx, 0, { kind: dragged.kind, id: dragged.id });
      } else {
        filtered.push({ kind: dragged.kind, id: dragged.id });
      }
      props.onReorderItems(filtered);
      if (sortMode() !== 'manual') {
        props.onSetSortMode?.('manual');
      }
    }
  }

  function renderRosterRow(item: () => UnifiedRosterItem, inAttention = false) {
    const key = () => `${item().kind}:${item().id}`;
    const isSelected = () => {
      const current = item();
      return current.kind === 'bot' ? props.selectedBot === current.id : props.selectedGroupChat === current.id;
    };
    const isMenuOpen = () => {
      const current = item();
      return contextMenu()?.item.kind === current.kind && contextMenu()?.item.id === current.id;
    };
    const att = () => attentionFor(item().kind, item().id);
    const linkHref = () => {
      const current = item();
      const targetSessionId = inAttention ? att()?.sessionId : undefined;
      if (current.kind === 'bot') {
        return href(targetSessionId ? `bots/${current.id}/${targetSessionId}` : `bots/${current.id}`);
      }
      return href(`groups/${current.id}`);
    };
    const settled = () => inAttention && isSettledGrace(key());
    const state = () => entityState(item().kind, item().id);
    const subtitle = () => {
      if (settled()) return `✓ ${t('common.list.handled')}`;
      const current = item();
      const activeToolLabel = props.activeToolByEntity?.get(key());
      if (current.kind === 'bot') {
        return resolveBotRowSubtitle({
          attention: att(),
          state: state(),
          activeToolLabel,
          lastMessagePreview: current.bot.lastMessagePreview,
          t,
        });
      }
      const groupPreview = current.groupChat.lastMessagePreview;
      return (
        resolveBotRowSubtitle({
          attention: att(),
          state: state(),
          activeToolLabel,
          lastMessagePreview: groupPreview || current.title,
          t,
        }) || current.title
      );
    };
    const timeLabel = () => {
      const current = item();
      const s = state();
      if (inAttention || s === 'working' || s === 'thinking') return '';
      const ts = current.kind === 'bot' ? current.bot.lastActivityAt : current.updatedAt;
      return formatCompactListTime(ts, language(), t);
    };

    return (
      <div
        class={[
          'sidebar-row-wrap',
          {
            'is-dragging': draggingItem()?.kind === item().kind && draggingItem()?.id === item().id,
            'is-drop-before': dropBeforeKey() === key(),
            'is-menu-open': isMenuOpen(),
            'is-settled-grace': settled(),
            'is-attention-row': inAttention,
          },
        ]}
        draggable={!inAttention && (canManageGroups() || props.onReorderItems) ? 'true' : 'false'}
        onDragStart={(e) => {
          if (inAttention) return;
          const current = item();
          setDraggingItem({ kind: current.kind, id: current.id });
          e.dataTransfer?.setData('text/plain', `${current.kind}:${current.id}`);
        }}
        onDragOver={(e) => {
          if (inAttention || !draggingItem()) return;
          e.preventDefault();
          setDropBeforeKey(key());
        }}
        onDragLeave={() => {
          if (dropBeforeKey() === key()) setDropBeforeKey(undefined);
        }}
        onDrop={(e) => {
          if (inAttention) return;
          e.preventDefault();
          handleDropBeforeItem(item());
        }}
        onDragEnd={clearDrag}
        onContextMenu={(e) => {
          if (props.onTogglePin || canManageGroups()) openRowMenu(e, item());
        }}
      >
        <a
          class={['sidebar-row', { 'is-single-line': !subtitle() }]}
          href={linkHref()}
          aria-current={isSelected() ? 'page' : undefined}
          onClick={props.onNavigate}
        >
          <Show
            when={item().kind === 'bot'}
            fallback={
              <GroupAvatar
                members={(item() as Extract<UnifiedRosterItem, { kind: 'group' }>).memberBots}
                size="small"
                state={state()}
              />
            }
          >
            <Avatar bot={(item() as Extract<UnifiedRosterItem, { kind: 'bot' }>).bot} size="small" state={state()} />
          </Show>
          <span class="entry-copy">
            <span class="sidebar-entry-title-row">
              <strong>{item().name}</strong>
              <Show when={inAttention && isPinned(item().kind, item().id)}>
                <span class="sidebar-pinned-mark" title={t('common.list.pinned')} aria-label={t('common.list.pinned')}>
                  <Icon name="pin" size="xs" />
                </span>
              </Show>
              <Show when={item().kind === 'group'}>
                <span class="sidebar-group-badge">
                  {(item() as Extract<UnifiedRosterItem, { kind: 'group' }>).groupChat.memberBotIds.length}
                </span>
              </Show>
              <Show
                when={inAttention && att()}
                fallback={
                  <Show when={timeLabel()}>
                    <span class="sidebar-row-time">{timeLabel()}</span>
                  </Show>
                }
              >
                {(entry) => (
                  <span
                    class={['sidebar-wait-chip', settled() ? 'is-handled' : `is-${entry().tier}`]}
                    title={entry().summary || entry().title}
                  >
                    <span class="sidebar-wait-chip-dot" aria-hidden="true" />
                    <span class="sidebar-wait-chip-label">
                      {settled() ? t('common.list.handled') : formatAttentionChipLabel(entry(), t)}
                    </span>
                  </span>
                )}
              </Show>
            </span>
            <Show when={subtitle()}>
              <span class={['sidebar-row-subtitle', { 'is-attention': Boolean(inAttention && att() && !settled()) }]}>
                {subtitle()}
              </span>
            </Show>
          </span>
        </a>

        <Show when={canManageGroups() || Boolean(props.onTogglePin)}>
          <div class="sidebar-row-actions">
            <button
              type="button"
              class="sidebar-row-menu-btn"
              aria-label={t('common.action.moreActions')}
              title={t('desktop.nav.organize')}
              aria-expanded={isMenuOpen() ? 'true' : 'false'}
              onClick={(e) => openRowMenu(e, item())}
            >
              <Icon name="more" />
            </button>
          </div>
        </Show>
      </div>
    );
  }

  return (
    <aside class="sidebar" id="workspace-navigation">
      <div class="sidebar-drag-zone" aria-hidden="true" />
      <div class="sidebar-tools">
        <span class="brand-emblem" role="img" aria-label={t('desktop.base.app')}>
          <svg class="brand-emblem-mark" viewBox="220 220 584 584" fill="none" aria-hidden="true">
            <path
              class="brand-emblem-arm-accent"
              d="M 272 592 L 272 432 A 160 160 0 0 1 592 432 L 592 592"
              stroke-width="84"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
            <path
              class="brand-emblem-arm-ink"
              d="M 752 432 L 752 592 A 160 160 0 0 1 432 592 L 432 432"
              stroke-width="84"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </span>
        <div class="sidebar-tool-buttons">
          <button
            id="workspace-search"
            class="icon-button outlined"
            type="button"
            aria-label={t('desktop.base.search')}
            aria-keyshortcuts="Meta+K Control+K"
            title={t('desktop.base.search')}
            onClick={props.onSearch}
          >
            <Icon name="search" />
          </button>
          <a
            id="workspace-inbox"
            class="icon-button outlined sidebar-inbox-btn"
            href={href('inbox')}
            aria-label={attention() > 0 ? t('inbox.badge.aria', { count: attention() }) : t('inbox.badge.emptyAria')}
            aria-keyshortcuts="Meta+Shift+I Control+Shift+I"
            aria-current={props.page === 'inbox' ? 'page' : undefined}
            title={attention() > 0 ? t('inbox.badge.aria', { count: attention() }) : t('desktop.base.inbox')}
            onClick={props.onNavigate}
          >
            <Icon name="inbox" />
            <Show when={attention() > 0}>
              <span class="sidebar-inbox-badge" aria-hidden="true">
                {attention() > 99 ? '99+' : attention()}
              </span>
            </Show>
          </a>
          <Show when={props.canCreate !== false}>
            <button
              class="icon-button outlined sidebar-new"
              type="button"
              aria-label={t('desktop.base.new')}
              title={t('desktop.base.new')}
              onClick={props.onNew}
            >
              <Icon name="plus" />
            </button>
          </Show>
        </div>
      </div>
      <ChoiceGroup
        label={t('desktop.base.navigation')}
        items={[
          { value: 'bots', label: t('desktop.base.bots') },
          { value: 'flows', label: t('desktop.base.flows') },
        ]}
        value={props.kind}
        onChange={props.onKindChange}
      />

      <Show when={props.kind === 'bots' && allRosterItems().length > 1 && props.onSetSortMode}>
        <div class="sidebar-list-toolbar">
          <button
            type="button"
            class="sidebar-sort-btn"
            title={t('desktop.nav.toggleSortOrder')}
            onClick={() => props.onSetSortMode?.(sortMode() === 'recent' ? 'manual' : 'recent')}
          >
            <Icon name="sliders" />
            <span>{sortMode() === 'manual' ? t('desktop.nav.manual') : t('desktop.nav.recent')}</span>
          </button>
        </div>
      </Show>

      <nav class="sidebar-scroll" aria-label={t(`desktop.base.${props.kind}`)}>
        <Show
          when={props.kind === 'bots'}
          fallback={
            <Show
              when={props.flows.length > 0 || hasFlowGroups()}
              fallback={<p class="sidebar-empty">{t('desktop.base.noFlows')}</p>}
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
                <div class="sidebar-group-label">{t('desktop.nav.pinned')}</div>
                <For each={pinnedFlows()} keyed={(flow) => flow.id}>
                  {(flow) => renderFlowRow(flow)}
                </For>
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
                          class={['sidebar-folder-header', { 'is-drop-target': dropTargetGroupId() === collapseKey() }]}
                          draggable={canManageFlowGroups() && props.onReorderFlowGroups ? 'true' : 'false'}
                          onDragStart={(e) => {
                            setDraggingFlowGroupId(section().group.id);
                            e.dataTransfer?.setData('text/plain', `flow-folder:${section().group.id}`);
                          }}
                          onDragOver={(e) => {
                            if (!draggingFlowId() && !draggingFlowGroupId()) return;
                            e.preventDefault();
                            setDropTargetGroupId(collapseKey());
                            if (isCollapsed() && draggingFlowId() && !hoverExpandTimer) {
                              hoverExpandTimer = setTimeout(() => {
                                hoverExpandTimer = undefined;
                                toggleCollapsed(collapseKey());
                              }, 400);
                            }
                          }}
                          onDragLeave={() => {
                            if (dropTargetGroupId() === collapseKey()) setDropTargetGroupId(undefined);
                            if (hoverExpandTimer) {
                              clearTimeout(hoverExpandTimer);
                              hoverExpandTimer = undefined;
                            }
                          }}
                          onDrop={(e) => {
                            e.preventDefault();
                            handleDropOntoFlowGroup(section().group.id);
                          }}
                          onDragEnd={clearDrag}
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
                                title={t('desktop.nav.renameFlowGroup')}
                                onClick={() => props.onRenameFlowGroup?.(section().group)}
                              >
                                <Icon name="edit" size="xs" />
                              </button>
                              <button
                                type="button"
                                class="sidebar-folder-action-btn danger"
                                title={t('desktop.nav.deleteGroup')}
                                onClick={() => props.onDeleteFlowGroup?.(section().group)}
                              >
                                <Icon name="trash" size="xs" />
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
                      class={['sidebar-folder-header', { 'is-drop-target': dropTargetGroupId() === '__ungrouped__' }]}
                      onDragOver={(e) => {
                        if (!draggingFlowId()) return;
                        e.preventDefault();
                        setDropTargetGroupId('__ungrouped__');
                      }}
                      onDragLeave={() => {
                        if (dropTargetGroupId() === '__ungrouped__') setDropTargetGroupId(undefined);
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        handleDropOntoFlowGroup(null);
                      }}
                    >
                      <button
                        type="button"
                        class="sidebar-folder-toggle"
                        aria-expanded={!collapsedIds().has('__ungrouped_flows__') ? 'true' : 'false'}
                        onClick={() => toggleCollapsed('__ungrouped_flows__')}
                      >
                        <span
                          class={['sidebar-folder-chevron', { 'is-open': !collapsedIds().has('__ungrouped_flows__') }]}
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
          }
        >
          <Show
            when={allRosterItems().length > 0 || hasGroups()}
            fallback={<p class="sidebar-empty">{t('desktop.base.noBots')}</p>}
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

            {/* Pinned Section */}
            <Show when={pinnedRoster().length > 0}>
              <div class="sidebar-group-label">{t('desktop.nav.pinned')}</div>
              <For each={pinnedRoster()} keyed={(item) => `${item.kind}:${item.id}`}>
                {(item) => renderRosterRow(item)}
              </For>
              <Show when={!hasGroups() && regularRoster().length > 0}>
                <div class="sidebar-group-label">{t('desktop.nav.allBots')}</div>
              </Show>
            </Show>

            {/* Zero-group state: exact calm flat list (AC-GRP-1) */}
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
                  return (
                    <div class="sidebar-folder-section" data-group-id={section().group.id}>
                      <div
                        class={[
                          'sidebar-folder-header',
                          { 'is-drop-target': dropTargetGroupId() === section().group.id },
                        ]}
                        draggable={canManageGroups() && props.onReorderGroups ? 'true' : 'false'}
                        onDragStart={(e) => {
                          setDraggingGroupId(section().group.id);
                          e.dataTransfer?.setData('text/plain', `folder:${section().group.id}`);
                        }}
                        onDragOver={(e) => {
                          if (!draggingItem() && !draggingGroupId()) return;
                          e.preventDefault();
                          setDropTargetGroupId(section().group.id);
                          if (isCollapsed() && draggingItem() && !hoverExpandTimer) {
                            hoverExpandTimer = setTimeout(() => {
                              hoverExpandTimer = undefined;
                              toggleCollapsed(section().group.id);
                            }, 400);
                          }
                        }}
                        onDragLeave={() => {
                          if (dropTargetGroupId() === section().group.id) setDropTargetGroupId(undefined);
                          if (hoverExpandTimer) {
                            clearTimeout(hoverExpandTimer);
                            hoverExpandTimer = undefined;
                          }
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          handleDropOntoGroup(section().group.id);
                        }}
                        onDragEnd={clearDrag}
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
                        </button>
                        <Show when={canManageGroups()}>
                          <div class="sidebar-folder-actions">
                            <button
                              type="button"
                              class="sidebar-folder-action-btn"
                              title={t('desktop.nav.renameGroup')}
                              onClick={() => props.onRenameGroup?.(section().group)}
                            >
                              <Icon name="edit" size="xs" />
                            </button>
                            <button
                              type="button"
                              class="sidebar-folder-action-btn danger"
                              title={t('desktop.nav.deleteGroup')}
                              onClick={() => props.onDeleteGroup?.(section().group)}
                            >
                              <Icon name="trash" size="xs" />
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
                    class={['sidebar-folder-header', { 'is-drop-target': dropTargetGroupId() === '__ungrouped__' }]}
                    onDragOver={(e) => {
                      if (!draggingItem()) return;
                      e.preventDefault();
                      setDropTargetGroupId('__ungrouped__');
                    }}
                    onDragLeave={() => {
                      if (dropTargetGroupId() === '__ungrouped__') setDropTargetGroupId(undefined);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      handleDropOntoGroup(null);
                    }}
                  >
                    <button
                      type="button"
                      class="sidebar-folder-toggle"
                      aria-expanded={!collapsedIds().has('__ungrouped__') ? 'true' : 'false'}
                      onClick={() => toggleCollapsed('__ungrouped__')}
                    >
                      <span class={['sidebar-folder-chevron', { 'is-open': !collapsedIds().has('__ungrouped__') }]}>
                        <Icon name="next" size="xs" />
                      </span>
                      <span class="sidebar-folder-name">{t('desktop.nav.ungrouped')}</span>
                      <span class="sidebar-folder-count">{ungroupedItems().length}</span>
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
      </nav>

      {/* Unified entity action menu (identical to right inspector menu) */}
      <Show when={contextMenu()}>
        {(ctx) => (
          <EntityActionMenu
            target={ctx().item}
            anchor={{ x: ctx().x, y: ctx().y }}
            onClose={() => setContextMenu(undefined)}
          />
        )}
      </Show>

      <SidebarFooter
        page={props.page}
        kind={props.kind}
        desktop={props.desktop}
        examples={props.examples}
        attentionCount={attention()}
        activeHostId={activeHostId()}
        remoteHosts={remoteHosts()}
        onSelectHost={props.onSelectHost}
        onConnectRemoteHost={props.onConnectRemoteHost}
        onNewWindow={props.onNewWindow}
        onToggleExamples={props.onToggleExamples}
        onNavigate={props.onNavigate}
      />
    </aside>
  );
}
