import { formatSessionModelBadge, type SessionHubDensity, type SessionHubItemLike } from '@tidehand/composer-kit';
import { Show } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { formatCompactSessionTime } from '../bots/session-grouping';

export interface SessionListCardProps {
  item: SessionHubItemLike;
  selected: boolean;
  density: SessionHubDensity;
  /** Hide owning project / bot badge inside workspace or entity group headers to avoid redundancy. */
  hideOwnerTag?: boolean;
  menuOpen?: boolean;
  canWrite?: boolean;
  nowMs: number;
  onSelect: (item: SessionHubItemLike) => void;
  onTogglePin: (item: SessionHubItemLike) => void;
  onArchive: (item: SessionHubItemLike) => void;
  onRestore: (item: SessionHubItemLike) => void;
  onStop?: (item: SessionHubItemLike) => void;
  onOpenMenu: (item: SessionHubItemLike, anchor: { x: number; y: number } | HTMLElement) => void;
}

/**
 * Zero-box-in-box unified session row following TideHand Stone hierarchy:
 * - Line 1: single 6-state indicator + title + pin star + tabular-nums time (swaps in-place on hover/focus)
 * - Line 2: <=2 line sanitized plain-text snippet (hidden in compact density)
 * - Line 3: source/model pill on left + tabular-nums turn count on right
 */
export function SessionListCard(props: SessionListCardProps) {
  const { t, formatError } = usePreferences();
  const state = () => props.item.runtimeSummary?.state ?? 'idle';
  const snippetText = () => {
    if (state() === 'error' && props.item.runtimeSummary?.lastError) {
      const formatted = formatError(props.item.runtimeSummary.lastError).message;
      return formatted || props.item.lastMessagePreview;
    }
    return props.item.lastMessagePreview;
  };
  const isRunning = () => state() === 'running';
  const hasStateIndicator = () => state() !== 'idle';

  const compactTime = () =>
    formatCompactSessionTime(props.item.updatedAt, props.nowMs, {
      justNow: t('desktop.sessions.justNow'),
      yesterday: t('desktop.sessions.yesterday'),
    });

  const modelBadge = () => formatSessionModelBadge(props.item.modelLabel, props.item.reasoningEffort);

  const metaPillText = () => {
    const model = modelBadge();
    if (props.hideOwnerTag) {
      if (props.item.projectId && props.item.entityName) {
        return model ? `${props.item.entityName} · ${model}` : props.item.entityName;
      }
      return model ?? props.item.entityName;
    }
    const owner = props.item.projectName
      ? `${props.item.projectName} · ${props.item.entityName}`
      : props.item.entityName;
    return model ? `${owner} · ${model}` : owner;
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

        <span class="session-hub-row-title" title={props.item.title}>
          {props.item.title}
        </span>

        <div class="session-hub-row-tail">
          <div class="session-hub-row-resting">
            <Show when={props.item.pinned && !props.item.archived}>
              <Icon name="star" size="xs" class="session-hub-pin-star" />
            </Show>
            <span class="session-hub-row-time">{compactTime()}</span>
          </div>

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
        </div>
      </div>

      <Show when={props.density === 'comfortable' && snippetText()}>
        {(snippet) => (
          <div class={['session-hub-row-snippet', { 'is-indented': hasStateIndicator() }]}>{snippet()}</div>
        )}
      </Show>

      <div class={['session-hub-row-meta', { 'is-indented': hasStateIndicator() }]}>
        <span class="session-hub-meta-pill" title={metaPillText()}>
          <Show when={props.item.kind === 'group'}>
            <Icon name="users" size="xs" class="session-hub-meta-icon" />
          </Show>
          <span class="session-hub-meta-text">{metaPillText()}</span>
        </span>
        <span class="session-hub-row-turns">{turnLabel()}</span>
      </div>
    </div>
  );
}
