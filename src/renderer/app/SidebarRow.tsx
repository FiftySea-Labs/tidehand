import type { AvatarLiveState } from '@tidehand/avatar-kit';
import type { EntityAttentionEntry } from '@tidehand/remote-protocol';
import { Show } from 'solid-js';
import { Avatar } from '../features/bots/Avatar';
import { FlowAvatar } from '../features/flows/FlowAvatar';
import { GroupAvatar } from '../features/groups/GroupAvatar';
import { usePreferences } from '../i18n/preferences';
import { Icon } from '../ui/icons';
import { href } from './navigation';
import {
  formatAttentionChipLabel,
  formatCompactListTime,
  resolveBotRowSubtitle,
  resolveFlowRowSubtitle,
} from './sidebar-presentation';
import type { DropPlacement } from './sidebar-reorder';
import type { SidebarEntityRow, SidebarMenuTarget, UnifiedRosterItem } from './sidebar-types';

export interface SidebarRowDragHandlers {
  draggingItem: () => { kind: 'bot' | 'group'; id: string } | undefined;
  draggingFlowId: () => string | undefined;
  dropIndicator: () => { key: string; placement: DropPlacement } | undefined;
  setDraggingItem: (item: { kind: 'bot' | 'group'; id: string }) => void;
  setDraggingFlowId: (id: string) => void;
  onRosterDragOver: (
    e: DragEvent & { currentTarget: HTMLElement },
    item: UnifiedRosterItem,
    inAttention: boolean,
  ) => void;
  onRosterDrop: (e: DragEvent & { currentTarget: HTMLElement }, item: UnifiedRosterItem, inAttention: boolean) => void;
  onFlowDragOver: (e: DragEvent & { currentTarget: HTMLElement }, flowId: string, waiting: boolean) => void;
  onFlowDrop: (e: DragEvent & { currentTarget: HTMLElement }, flowId: string, waiting: boolean) => void;
  onRowDragLeave: (e: DragEvent & { currentTarget: HTMLElement }, key: string) => void;
  clearDrag: () => void;
}

function formatUnreadCount(count: number): string {
  return count > 99 ? '99+' : String(count);
}

/**
 * Uniform 62px-tall, 40px-avatar sidebar row for BOTs and Group Chats.
 * Keeps vertical cadence identical with or without a subtitle and replaces
 * the right-hand timestamp in place on hover with zero layout shift.
 */
export function SidebarRosterRow(props: {
  item: UnifiedRosterItem;
  inAttention?: boolean;
  showPinnedMark?: boolean;
  isSelected: boolean;
  isPinned: boolean;
  isMenuOpen: boolean;
  isSettledGrace: boolean;
  attention?: EntityAttentionEntry;
  state: AvatarLiveState;
  activeToolLabel?: string;
  canDrag: boolean;
  canOpenMenu: boolean;
  drag: SidebarRowDragHandlers;
  onOpenMenu: (event: MouseEvent, item: SidebarMenuTarget) => void;
  onNavigate: () => void;
}) {
  const { t, language } = usePreferences();
  const inAttention = () => Boolean(props.inAttention);
  const showPinMark = () => Boolean(props.isPinned && (inAttention() || props.showPinnedMark));
  const key = () => `${props.item.kind}:${props.item.id}`;
  const unread = () => (props.isSelected || inAttention() ? 0 : props.item.unreadCount);

  const linkHref = () => {
    const targetSessionId = inAttention() ? props.attention?.sessionId : undefined;
    if (props.item.kind === 'bot') {
      return href(targetSessionId ? `bots/${props.item.id}/${targetSessionId}` : `bots/${props.item.id}`);
    }
    return href(`groups/${props.item.id}`);
  };

  const subtitle = () => {
    if (props.isSettledGrace) return `✓ ${t('common.list.handled')}`;
    if (props.item.kind === 'bot') {
      return resolveBotRowSubtitle({
        attention: props.attention,
        state: props.state,
        activeToolLabel: props.activeToolLabel,
        lastMessagePreview: props.item.bot.lastMessagePreview,
        language: language(),
        t,
      });
    }
    const groupPreview = props.item.groupChat.lastMessagePreview;
    return (
      resolveBotRowSubtitle({
        attention: props.attention,
        state: props.state,
        activeToolLabel: props.activeToolLabel,
        lastMessagePreview: groupPreview || props.item.title,
        language: language(),
        t,
      }) || props.item.title
    );
  };

  const timeLabel = () => {
    if (inAttention() || props.state === 'working' || props.state === 'thinking') return '';
    const ts = props.item.kind === 'bot' ? props.item.bot.lastActivityAt : props.item.updatedAt;
    return formatCompactListTime(ts, language(), t);
  };

  return (
    <div
      class={[
        'sidebar-row-wrap',
        {
          'is-selected': props.isSelected,
          'is-dragging':
            props.drag.draggingItem()?.kind === props.item.kind && props.drag.draggingItem()?.id === props.item.id,
          'is-drop-before':
            props.drag.dropIndicator()?.key === key() && props.drag.dropIndicator()?.placement === 'before',
          'is-drop-after':
            props.drag.dropIndicator()?.key === key() && props.drag.dropIndicator()?.placement === 'after',
          'is-menu-open': props.isMenuOpen,
          'is-settled-grace': props.isSettledGrace,
          'is-attention-row': inAttention(),
        },
      ]}
      draggable={props.canDrag ? 'true' : 'false'}
      onDragStart={(e) => {
        if (!props.canDrag) return;
        props.drag.setDraggingItem({ kind: props.item.kind, id: props.item.id });
        e.dataTransfer?.setData('text/plain', `${props.item.kind}:${props.item.id}`);
      }}
      onDragOver={(e) => props.drag.onRosterDragOver(e, props.item, inAttention())}
      onDragLeave={(e) => props.drag.onRowDragLeave(e, key())}
      onDrop={(e) => props.drag.onRosterDrop(e, props.item, inAttention())}
      onDragEnd={props.drag.clearDrag}
      onContextMenu={(e) => {
        if (props.canOpenMenu) {
          props.onOpenMenu(e, { kind: props.item.kind, id: props.item.id, groupId: props.item.groupId });
        }
      }}
    >
      <a
        class={['sidebar-row', { 'has-unread': unread() > 0, 'is-single-line': !subtitle() }]}
        href={linkHref()}
        aria-current={props.isSelected ? 'page' : undefined}
        onClick={props.onNavigate}
      >
        <Show
          when={props.item.kind === 'bot'}
          fallback={
            <GroupAvatar
              members={(props.item as Extract<UnifiedRosterItem, { kind: 'group' }>).memberBots}
              size="medium"
              state={props.state}
            />
          }
        >
          <Avatar
            bot={(props.item as Extract<UnifiedRosterItem, { kind: 'bot' }>).bot}
            size="medium"
            state={props.state}
            alive={props.isSelected}
            hoverWake
          />
        </Show>

        <span class="entry-copy">
          <span class="sidebar-entry-title-row">
            <strong class={{ 'is-unread': unread() > 0 }}>{props.item.name}</strong>
            <Show when={showPinMark()}>
              <span class="sidebar-pinned-mark" title={t('common.list.pinned')} aria-label={t('common.list.pinned')}>
                <Icon name="pin" size="xs" />
              </span>
            </Show>
            <Show when={props.item.kind === 'group'}>
              <span class="sidebar-group-badge">
                {(props.item as Extract<UnifiedRosterItem, { kind: 'group' }>).groupChat.memberBotIds.length}
              </span>
            </Show>
            <Show when={!subtitle() && unread() > 0}>
              <span class="sidebar-row-unread" aria-hidden="true">
                <span class="sidebar-row-unread-num">{formatUnreadCount(unread())}</span>
                <span class="sidebar-row-unread-dot" />
              </span>
            </Show>
            <Show when={(inAttention() && props.attention) || timeLabel()}>
              <span class="sidebar-row-top-trail">
                <Show
                  when={inAttention() && props.attention}
                  fallback={
                    <Show when={timeLabel()}>
                      <span class="sidebar-row-time">{timeLabel()}</span>
                    </Show>
                  }
                >
                  {(entry) => (
                    <span
                      class={['sidebar-wait-chip', props.isSettledGrace ? 'is-handled' : `is-${entry().tier}`]}
                      title={entry().summary || entry().title}
                    >
                      <span class="sidebar-wait-chip-dot" aria-hidden="true" />
                      <span class="sidebar-wait-chip-label">
                        {props.isSettledGrace ? t('common.list.handled') : formatAttentionChipLabel(entry(), t)}
                      </span>
                    </span>
                  )}
                </Show>
              </span>
            </Show>
          </span>

          <Show when={subtitle()}>
            <span class="sidebar-row-bottom">
              <span
                class={[
                  'sidebar-row-subtitle',
                  { 'is-attention': Boolean(inAttention() && props.attention && !props.isSettledGrace) },
                ]}
              >
                {subtitle()}
              </span>
              <Show when={unread() > 0}>
                <span class="sidebar-row-unread" aria-hidden="true">
                  <span class="sidebar-row-unread-num">{formatUnreadCount(unread())}</span>
                  <span class="sidebar-row-unread-dot" />
                </span>
              </Show>
            </span>
          </Show>
        </span>

        <Show when={unread() > 0}>
          <span class="sr-only">{t('desktop.nav.collapsedGroupUnread', { count: unread() })}</span>
        </Show>
      </a>

      <Show when={props.canOpenMenu}>
        <div class={['sidebar-row-actions', { 'is-centered': !subtitle() }]}>
          <button
            type="button"
            class="sidebar-row-menu-btn"
            aria-label={t('common.action.moreActions')}
            title={t('desktop.nav.organize')}
            aria-expanded={props.isMenuOpen ? 'true' : 'false'}
            onClick={(e) =>
              props.onOpenMenu(e, { kind: props.item.kind, id: props.item.id, groupId: props.item.groupId })
            }
          >
            <Icon name="more" size="sm" />
          </button>
        </div>
      </Show>
    </div>
  );
}

/**
 * Uniform 62px-tall, 40px-avatar sidebar row for Flows.
 */
export function SidebarFlowRow(props: {
  flow: SidebarEntityRow;
  waiting?: boolean;
  showPinnedMark?: boolean;
  isSelected: boolean;
  isPinned: boolean;
  isMenuOpen: boolean;
  isSettledGrace: boolean;
  attention?: EntityAttentionEntry;
  state: AvatarLiveState;
  canDrag: boolean;
  canOpenMenu: boolean;
  drag: SidebarRowDragHandlers;
  onOpenMenu: (event: MouseEvent, item: SidebarMenuTarget) => void;
  onNavigate: () => void;
}) {
  const { t, language } = usePreferences();
  const waiting = () => Boolean(props.waiting);
  const showPinMark = () => Boolean(props.isPinned && (waiting() || props.showPinnedMark));
  const key = () => `flow:${props.flow.id}`;

  const subtitle = () =>
    props.isSettledGrace
      ? `✓ ${t('common.list.handled')}`
      : resolveFlowRowSubtitle({
          attention: props.attention,
          state: props.state,
          paused: props.flow.paused,
          latestRunStatus: props.flow.latestRunStatus,
          latestRunAt: props.flow.latestRunAt,
          activeStepProgress: props.flow.activeStepProgress,
          fallbackTitle: props.flow.title,
          language: language(),
          t,
        });

  return (
    <div
      class={[
        'sidebar-row-wrap',
        {
          'is-selected': props.isSelected,
          'is-dragging': props.drag.draggingFlowId() === props.flow.id,
          'is-drop-before':
            props.drag.dropIndicator()?.key === key() && props.drag.dropIndicator()?.placement === 'before',
          'is-drop-after':
            props.drag.dropIndicator()?.key === key() && props.drag.dropIndicator()?.placement === 'after',
          'is-menu-open': props.isMenuOpen,
          'is-settled-grace': props.isSettledGrace,
          'is-attention-row': waiting(),
        },
      ]}
      draggable={props.canDrag ? 'true' : 'false'}
      onDragStart={(e) => {
        if (!props.canDrag) return;
        props.drag.setDraggingFlowId(props.flow.id);
        e.dataTransfer?.setData('text/plain', `flow:${props.flow.id}`);
      }}
      onDragOver={(e) => props.drag.onFlowDragOver(e, props.flow.id, waiting())}
      onDragLeave={(e) => props.drag.onRowDragLeave(e, key())}
      onDrop={(e) => props.drag.onFlowDrop(e, props.flow.id, waiting())}
      onDragEnd={props.drag.clearDrag}
      onContextMenu={(e) => {
        if (props.canOpenMenu) {
          props.onOpenMenu(e, { kind: 'flow', id: props.flow.id, groupId: props.flow.groupId });
        }
      }}
    >
      <a
        class={['sidebar-row', { 'is-single-line': !subtitle() }]}
        href={href(
          waiting() && props.attention?.runId
            ? `flows/${props.flow.id}/runs/${props.attention.runId}`
            : `flows/${props.flow.id}`,
        )}
        aria-current={props.isSelected ? 'page' : undefined}
        onClick={props.onNavigate}
      >
        <FlowAvatar flow={props.flow} size="medium" state={props.state} alive={props.isSelected} hoverWake />

        <span class="entry-copy">
          <span class="sidebar-entry-title-row">
            <strong>{props.flow.name}</strong>
            <Show when={showPinMark()}>
              <span class="sidebar-pinned-mark" title={t('common.list.pinned')} aria-label={t('common.list.pinned')}>
                <Icon name="pin" size="xs" />
              </span>
            </Show>
            <Show when={waiting() && props.attention}>
              {(entry) => (
                <span class="sidebar-row-top-trail">
                  <span
                    class={['sidebar-wait-chip', props.isSettledGrace ? 'is-handled' : `is-${entry().tier}`]}
                    title={entry().summary || entry().title}
                  >
                    <span class="sidebar-wait-chip-dot" aria-hidden="true" />
                    <span class="sidebar-wait-chip-label">
                      {props.isSettledGrace ? t('common.list.handled') : formatAttentionChipLabel(entry(), t)}
                    </span>
                  </span>
                </span>
              )}
            </Show>
          </span>

          <Show when={subtitle()}>
            <span class="sidebar-row-bottom">
              <span
                class={[
                  'sidebar-row-subtitle',
                  { 'is-attention': Boolean(waiting() && props.attention && !props.isSettledGrace) },
                ]}
              >
                {subtitle()}
              </span>
            </span>
          </Show>
        </span>
      </a>

      <Show when={props.canOpenMenu}>
        <div class={['sidebar-row-actions', { 'is-centered': !subtitle() }]}>
          <button
            type="button"
            class="sidebar-row-menu-btn"
            aria-label={t('common.action.moreActions')}
            title={t('desktop.nav.organize')}
            aria-expanded={props.isMenuOpen ? 'true' : 'false'}
            onClick={(e) => props.onOpenMenu(e, { kind: 'flow', id: props.flow.id, groupId: props.flow.groupId })}
          >
            <Icon name="more" size="sm" />
          </button>
        </div>
      </Show>
    </div>
  );
}
