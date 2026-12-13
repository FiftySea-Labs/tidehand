import type { AvatarLiveState, EntityAvatarConfig } from '@tidehand/avatar-kit';
import { compareEntityAttention, resolveInboxNavBadge, type EntityAttentionEntry } from '@tidehand/remote-protocol';
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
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
import { SidebarGroupMenu, type SidebarGroupMenuState } from './SidebarGroupMenu';
import { href, type EntityKind } from './navigation';
import {
  formatAttentionChipLabel,
  formatCompactListTime,
  resolveBotRowSubtitle,
  resolveFlowRowSubtitle,
} from './sidebar-presentation';
import { useAttentionGraceSettle } from './useAttentionGraceSettle';
import { useSidebarDrag } from './useSidebarDrag';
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
  inboxUnreadCount?: number;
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
  onKindChange: (kind: EntityKind) => void;
  onSearch: () => void;
  onNew: () => void;
  onNewWindow?: () => void;
  onToggleExamples: () => void;
  onNavigate: () => void;
}) {
  const { t, language } = usePreferences();
  const attention = () => props.attentionCount;
  const inboxUnread = () => props.inboxUnreadCount ?? 0;
  const inboxBadge = () => resolveInboxNavBadge({ actionable: attention(), unread: inboxUnread() });
  const inboxAriaLabel = () => {
    const b = inboxBadge();
    if (b.count) return t('inbox.badge.aria', { count: b.count });
    if (b.dot) return t('inbox.badge.unreadAria', { count: b.unread });
    return t('inbox.badge.emptyAria');
  };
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

  function renderFlowRow(flow: () => EntityRow, waiting = false) {
    const key = () => `flow:${flow().id}`;
    const pinned = () => isPinned('flow', flow().id);
    const canDragFlow = () => !waiting && (canManageFlowGroups() || (pinned() && Boolean(props.onReorderPins)));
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
            'is-dragging': drag.draggingFlowId() === flow().id,
            'is-drop-before': drag.dropIndicator()?.key === key() && drag.dropIndicator()?.placement === 'before',
            'is-drop-after': drag.dropIndicator()?.key === key() && drag.dropIndicator()?.placement === 'after',
            'is-menu-open': isMenuOpen(),
            'is-settled-grace': settled(),
            'is-attention-row': waiting,
          },
        ]}
        draggable={canDragFlow() ? 'true' : 'false'}
        onDragStart={(e) => {
          if (!canDragFlow()) return;
          drag.setDraggingFlowId(flow().id);
          e.dataTransfer?.setData('text/plain', `flow:${flow().id}`);
        }}
        onDragOver={(e) => drag.onFlowDragOver(e, flow().id, waiting)}
        onDragLeave={(e) => drag.onRowDragLeave(e, key())}
        onDrop={(e) => drag.onFlowDrop(e, flow().id, waiting)}
        onDragEnd={drag.clearDrag}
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

  function renderRosterRow(item: () => UnifiedRosterItem, inAttention = false) {
    const key = () => `${item().kind}:${item().id}`;
    const pinned = () => isPinned(item().kind, item().id);
    const canDragRoster = () =>
      !inAttention &&
      (canManageGroups() || Boolean(props.onReorderItems) || (pinned() && Boolean(props.onReorderPins)));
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
          language: language(),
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
          language: language(),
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
            'is-dragging': drag.draggingItem()?.kind === item().kind && drag.draggingItem()?.id === item().id,
            'is-drop-before': drag.dropIndicator()?.key === key() && drag.dropIndicator()?.placement === 'before',
            'is-drop-after': drag.dropIndicator()?.key === key() && drag.dropIndicator()?.placement === 'after',
            'is-menu-open': isMenuOpen(),
            'is-settled-grace': settled(),
            'is-attention-row': inAttention,
          },
        ]}
        draggable={canDragRoster() ? 'true' : 'false'}
        onDragStart={(e) => {
          if (!canDragRoster()) return;
          const current = item();
          drag.setDraggingItem({ kind: current.kind, id: current.id });
          e.dataTransfer?.setData('text/plain', `${current.kind}:${current.id}`);
        }}
        onDragOver={(e) => drag.onRosterDragOver(e, item(), inAttention)}
        onDragLeave={(e) => drag.onRowDragLeave(e, key())}
        onDrop={(e) => drag.onRosterDrop(e, item(), inAttention)}
        onDragEnd={drag.clearDrag}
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
            aria-label={inboxAriaLabel()}
            aria-keyshortcuts="Meta+Shift+I Control+Shift+I"
            aria-current={props.page === 'inbox' ? 'page' : undefined}
            title={inboxBadge().count || inboxBadge().dot ? inboxAriaLabel() : t('desktop.base.inbox')}
            onClick={props.onNavigate}
          >
            <Icon name="inbox" />
            <Show
              when={inboxBadge().count}
              fallback={
                <Show when={inboxBadge().dot}>
                  <span class="sidebar-inbox-dot" aria-hidden="true" />
                </Show>
              }
            >
              {(count) => (
                <span class="sidebar-inbox-badge" aria-hidden="true">
                  {count() > 99 ? '99+' : count()}
                </span>
              )}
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
                          class={[
                            'sidebar-folder-header',
                            {
                              'is-drop-target': drag.dropTargetGroupId() === collapseKey(),
                              'is-menu-open': isGroupMenuOpen('flow_group', section().group.id),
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
                                aria-expanded={isGroupMenuOpen('flow_group', section().group.id) ? 'true' : 'false'}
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
                        { 'is-drop-target': drag.dropTargetGroupId() === '__ungrouped__' },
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
                          {
                            'is-drop-target': drag.dropTargetGroupId() === section().group.id,
                            'is-menu-open': isGroupMenuOpen('bot_group', section().group.id),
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
                          if (drag.dropTargetGroupId() === section().group.id) drag.setDropTargetGroupId(undefined);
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
                      { 'is-drop-target': drag.dropTargetGroupId() === '__ungrouped__' },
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

      {/* Group header overflow (`…`) menu for BOT and Flow folders */}
      <SidebarGroupMenu
        menu={groupMenu()}
        onClose={() => setGroupMenu(undefined)}
        onRenameGroup={props.onRenameGroup}
        onDeleteGroup={props.onDeleteGroup}
        onRenameFlowGroup={props.onRenameFlowGroup}
        onDeleteFlowGroup={props.onDeleteFlowGroup}
      />

      <SidebarFooter
        page={props.page}
        kind={props.kind}
        desktop={props.desktop}
        examples={props.examples}
        attentionCount={attention()}
        inboxUnreadCount={inboxUnread()}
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
