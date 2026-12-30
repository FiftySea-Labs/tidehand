import type { EntityAvatarConfig } from '@tidehand/avatar-kit';
import {
  formatSessionCardTime,
  formatSessionModelBadge,
  normalizeSessionModelLabel,
  resolveSessionCardSnippet,
  type SessionHubDensity,
  type SessionHubItemLike,
} from '@tidehand/composer-kit';
import { LEGACY_DEFAULT_SESSION_SENTINEL, type UnifiedSessionItemDto } from '@tidehand/remote-protocol';
import { Show } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { Icon, type IconName } from '../../ui/icons';
import { Avatar } from '../bots/Avatar';

export interface SessionListCardProps {
  item: SessionHubItemLike;
  selected: boolean;
  density: SessionHubDensity;
  /** Hide owning project tag inside a specific project folder to avoid redundancy. */
  hideProjectTag?: boolean;
  /** Hide owning BOT / group name inside an entity-grouped folder to avoid redundancy. */
  hideEntityTag?: boolean;
  /** True when rendered inside the `Needs you` zone so redundant `Needs you` text badges are omitted. */
  inAttentionZone?: boolean;
  menuOpen?: boolean;
  canWrite?: boolean;
  nowMs: number;
  onSelect: (item: SessionHubItemLike) => void;
  onTogglePin: (item: SessionHubItemLike) => void;
  onArchive: (item: SessionHubItemLike) => void;
  onRestore: (item: SessionHubItemLike) => void;
  onStop?: (item: SessionHubItemLike) => void;
  readOnly?: boolean;
  onOpenMenu: (item: SessionHubItemLike, anchor: { x: number; y: number } | HTMLElement) => void;
}

/**
 * Zero-box-in-box unified session row following TideHand Stone hierarchy:
 * - Line 1: single 6-state indicator + subtle origin icon (schedule/channel/call/group) + title + pin star + relative time (swaps in-place on hover/focus)
 * - Line 2: role-aware de-duplicated <=2-line snippet (hidden in compact density)
 * - Line 3: layered entity avatar/name + optional project + model on left; optional status badge + tabular-nums turn count on right
 */
export function SessionListCard(props: SessionListCardProps) {
  const { t, formatError } = usePreferences();
  const state = () => props.item.runtimeSummary?.state ?? 'idle';
  const isRunning = () => state() === 'running';
  const hasStateIndicator = () => state() !== 'idle';
  const isLegacyFallback = () =>
    Boolean(
      (props.item as UnifiedSessionItemDto).isLegacyEntityFallback ||
        props.item.sessionId === LEGACY_DEFAULT_SESSION_SENTINEL,
    );

  const originMeta = (): { icon: IconName; label: string } | undefined => {
    if (props.item.purpose === 'schedule') {
      return { icon: 'clock', label: t('desktop.sessions.scheduleSource') };
    }
    if (props.item.purpose === 'channel') {
      return { icon: 'globe', label: t('desktop.sessions.channelSource') };
    }
    if (props.item.purpose === 'call') {
      return { icon: 'mic', label: t('desktop.sessions.callSource') };
    }
    if (props.item.kind === 'group') {
      return { icon: 'users', label: t('desktop.sessions.groupSource') };
    }
    return undefined;
  };

  const snippet = () => {
    const formattedError =
      state() === 'error' && props.item.runtimeSummary?.lastError
        ? formatError(props.item.runtimeSummary.lastError).message
        : undefined;
    return resolveSessionCardSnippet(props.item, {
      youPrefix: t('desktop.sessions.youPrefix'),
      sentNoReply: t('desktop.sessions.sentNoReply'),
      generatingReply: t('desktop.sessions.generatingReply'),
      waitingForYou: t('desktop.sessions.waitingForYou'),
      ...(formattedError ? { formattedError } : {}),
    });
  };

  const compactTime = () =>
    formatSessionCardTime(props.item.updatedAt, props.nowMs, {
      justNow: t('desktop.sessions.justNow'),
      yesterday: t('desktop.sessions.yesterday'),
    });

  const fullTimestampTooltip = () => new Date(props.item.updatedAt).toLocaleString();

  const fullModelBadge = () => formatSessionModelBadge(props.item.modelLabel, props.item.reasoningEffort);
  const shortModelLabel = () => normalizeSessionModelLabel(props.item.modelLabel);
  const showEntity = () => !props.hideEntityTag && Boolean(props.item.entityName);
  const showProject = () => !props.hideProjectTag && Boolean(props.item.projectName);

  const metaTooltip = () => {
    const parts: string[] = [];
    if (props.item.entityName) parts.push(props.item.entityName);
    if (props.item.projectName) parts.push(props.item.projectName);
    const model = fullModelBadge();
    if (model) parts.push(model);
    return parts.join(' · ');
  };

  const statusBadge = (): { label: string; kind: 'awaiting' | 'queued' | 'plan' } | undefined => {
    if (state() === 'awaiting' && !props.inAttentionZone) {
      return { label: t('desktop.sessions.needsYou'), kind: 'awaiting' };
    }
    const queued = props.item.runtimeSummary?.queuedCount ?? 0;
    if (isRunning() && queued > 0) {
      return { label: t('desktop.sessions.queuedCount', { count: queued }), kind: 'queued' };
    }
    if (props.item.runtimeSummary?.planMode) {
      return { label: t('desktop.sessions.planModeBadge'), kind: 'plan' };
    }
    return undefined;
  };

  const turnLabel = () =>
    props.item.turnCount > 0
      ? t('desktop.sessions.turnsCount', { count: props.item.turnCount })
      : t('desktop.sessions.newTurn');

  return (
    <div
      class={[
        'session-hub-row',
        {
          'is-selected': props.selected,
          'is-menu-open': Boolean(props.menuOpen),
          'is-compact': props.density === 'compact',
          'is-archived': props.item.archived,
        },
      ]}
      role="button"
      tabindex={0}
      data-session-id={props.item.sessionId}
      data-session-kind={props.item.kind}
      aria-current={props.selected ? 'true' : undefined}
      onClick={() => props.onSelect(props.item)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          props.onSelect(props.item);
        }
      }}
      onContextMenu={(event) => {
        if (props.readOnly || isLegacyFallback()) return;
        event.preventDefault();
        props.onOpenMenu(props.item, { x: event.clientX, y: event.clientY });
      }}
    >
      <div class="session-hub-row-top">
        <Show when={hasStateIndicator()}>
          <span class="session-hub-state-slot" aria-hidden="true">
            <Show when={state() === 'error'}>
              <Icon name="alertCircle" size="xs" class="session-hub-state-error" />
            </Show>
            <Show when={state() === 'awaiting'}>
              <span class="session-hub-dot is-awaiting" />
            </Show>
            <Show when={state() === 'running'}>
              <span class="session-hub-dot is-running" />
            </Show>
            <Show when={state() === 'unread_done'}>
              <span class="session-hub-dot is-unread" />
            </Show>
            <Show when={state() === 'draft'}>
              <Icon name="edit" size="xs" class="session-hub-state-draft" />
            </Show>
          </span>
        </Show>

        <Show when={originMeta()}>
          {(origin) => (
            <span class="session-hub-origin-icon" title={origin().label} aria-label={origin().label}>
              <Icon name={origin().icon} size="xs" />
            </span>
          )}
        </Show>

        <span
          class={['session-hub-row-title', { 'is-naming': Boolean(props.item.titleNaming) }]}
          title={props.item.title}
        >
          {props.item.title}
        </span>

        <div class="session-hub-row-tail">
          <div class="session-hub-row-resting">
            <Show when={props.item.pinned && !props.item.archived}>
              <Icon name="star" size="xs" class="session-hub-pin-star" />
            </Show>
            <span class="session-hub-row-time" title={fullTimestampTooltip()}>
              {compactTime()}
            </span>
          </div>

          <Show when={!props.readOnly && !isLegacyFallback()}>
            <div class="session-hub-row-actions" onClick={(event) => event.stopPropagation()}>
              <Show when={isRunning() && props.onStop && props.canWrite !== false}>
                <button
                  type="button"
                  class="session-hub-mini-btn"
                  title={t('desktop.sessions.stopRun')}
                  aria-label={t('desktop.sessions.stopRun')}
                  onClick={() => props.onStop?.(props.item)}
                >
                  <Icon name="stop" size="xs" />
                </button>
              </Show>
              <Show when={!props.item.archived && props.canWrite !== false}>
                <button
                  type="button"
                  class={['session-hub-mini-btn', { 'is-pinned': props.item.pinned }]}
                  title={t(props.item.pinned ? 'desktop.sessions.unpin' : 'desktop.sessions.pin')}
                  aria-label={t(props.item.pinned ? 'desktop.sessions.unpin' : 'desktop.sessions.pin')}
                  onClick={() => props.onTogglePin(props.item)}
                >
                  <Icon name="star" size="xs" />
                </button>
              </Show>
              <Show when={props.canWrite !== false}>
                <button
                  type="button"
                  class="session-hub-mini-btn"
                  title={t(props.item.archived ? 'desktop.sessions.restore' : 'desktop.sessions.archive')}
                  aria-label={t(props.item.archived ? 'desktop.sessions.restore' : 'desktop.sessions.archive')}
                  onClick={() => (props.item.archived ? props.onRestore(props.item) : props.onArchive(props.item))}
                >
                  <Icon name={props.item.archived ? 'undo' : 'archive'} size="xs" />
                </button>
              </Show>
              <button
                type="button"
                class="session-hub-mini-btn"
                title={t('desktop.sessions.more')}
                aria-label={t('desktop.sessions.more')}
                onClick={(event) => props.onOpenMenu(props.item, event.currentTarget)}
              >
                <Icon name="more" size="xs" />
              </button>
            </div>
          </Show>
        </div>
      </div>

      <Show when={props.density === 'comfortable' && snippet()}>
        {(entry) => (
          <div
            class={[
              'session-hub-row-snippet',
              {
                'is-indented': hasStateIndicator(),
                'is-error': entry().tone === 'error',
                'is-muted': entry().tone === 'muted',
              },
            ]}
          >
            {entry().text}
          </div>
        )}
      </Show>

      <div
        class={['session-hub-row-meta', { 'is-indented': hasStateIndicator() }]}
        data-has-entity={showEntity() ? 'true' : undefined}
        data-has-project={showProject() ? 'true' : undefined}
        data-has-badge={statusBadge() ? 'true' : undefined}
        title={metaTooltip()}
      >
        <div class="session-hub-meta-left">
          <Show when={showEntity()}>
            <span class="session-hub-meta-entity">
              <Show
                when={props.item.kind === 'bot'}
                fallback={<Icon name="users" size="xs" class="session-hub-meta-icon" />}
              >
                <Avatar
                  bot={{
                    id: props.item.entityId,
                    name: props.item.entityName,
                    avatarColor: props.item.entityAvatarColor,
                    avatar: props.item.entityAvatar as EntityAvatarConfig | undefined,
                  }}
                  size="mini"
                  alive={false}
                  class="session-hub-meta-avatar"
                />
              </Show>
              <span class="session-hub-meta-entity-name">{props.item.entityName}</span>
            </span>
          </Show>

          <Show when={showProject()}>
            <span class="session-hub-meta-project">
              <Icon name="folder" size="xs" class="session-hub-meta-icon" />
              <span class="session-hub-meta-project-name">{props.item.projectName}</span>
            </span>
          </Show>

          <Show when={shortModelLabel()}>
            {(model) => (
              <span class="session-hub-meta-model">
                <Show when={showEntity() || showProject()}>
                  <span class="session-hub-meta-dot" aria-hidden="true">
                    ·
                  </span>
                </Show>
                <span class="session-hub-meta-model-name">{model()}</span>
              </span>
            )}
          </Show>
        </div>

        <div class="session-hub-meta-right">
          <Show when={statusBadge()}>
            {(badge) => <span class={['session-hub-status-badge', `is-${badge().kind}`]}>{badge().label}</span>}
          </Show>
          <Show when={!props.readOnly}>
            <span class="session-hub-row-turns">{turnLabel()}</span>
          </Show>
        </div>
      </div>
    </div>
  );
}
