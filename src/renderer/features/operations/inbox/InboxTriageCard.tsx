import { formatInboxRunFailureMessage } from '@tidehand/i18n';
import {
  formatLocalizedInboxTitle,
  resolveInboxItemKindLabelKey,
  type UnifiedInboxItem,
} from '@tidehand/remote-protocol';
import { Show } from 'solid-js';
import { href } from '../../../app/navigation';
import { usePreferences } from '../../../i18n/preferences';
import { Icon, type IconName } from '../../../ui/icons';
import { timestamp } from '../../../ui/live';
import { InboxItemBody, type InboxItemHandlers } from './InboxItemBody';

function iconForEntity(item: UnifiedInboxItem): IconName {
  if (item.kind === 'remote_privilege_elevated') return 'shield';
  if (item.entity.kind === 'flow') return 'checklist';
  if (item.entity.kind === 'group') return 'user';
  if (item.entity.kind === 'bot') return 'chat';
  if (item.kind === 'browser_handoff') return 'globe';
  if (item.kind === 'cua_permission_missing') return 'monitor';
  if (item.kind === 'remote_pairing') return 'devices';
  if (item.kind === 'model_auth_issue' || item.kind === 'mcp_auth_required') return 'key';
  if (item.kind === 'channel_error') return 'plug';
  return 'shield';
}

export function sourceLinkForItem(item: UnifiedInboxItem): { href: string; labelKey: string } | undefined {
  if (item.entity.kind === 'group') {
    const sessionQ = item.entity.sessionId ? `?sessionId=${encodeURIComponent(item.entity.sessionId)}` : '';
    return { href: href(`groups/${encodeURIComponent(item.entity.id)}${sessionQ}`), labelKey: 'inbox.action.openChat' };
  }
  if (item.entity.kind === 'bot') {
    const sessionQ = item.entity.sessionId ? `?sessionId=${encodeURIComponent(item.entity.sessionId)}` : '';
    return { href: href(`bots/${encodeURIComponent(item.entity.id)}${sessionQ}`), labelKey: 'inbox.action.openChat' };
  }
  if (item.entity.kind === 'flow') {
    if (item.entity.runId) {
      return { href: href(`runs/${encodeURIComponent(item.entity.runId)}`), labelKey: 'inbox.action.openRun' };
    }
    return { href: href(`flows/${encodeURIComponent(item.entity.id)}`), labelKey: 'inbox.action.openRun' };
  }
  return undefined;
}

/**
 * Single-container flat triage card (zero nested boxes) with 900ms quiet Handled grace state.
 */
export function InboxTriageCard(props: {
  item: UnifiedInboxItem;
  leaving: boolean;
  selected: boolean;
  focused: boolean;
  busy: boolean;
  remoteActive?: boolean;
  error?: unknown;
  onToggleSelect: (itemId: string, shiftKey?: boolean) => void;
  onFocusItem: (itemId: string) => void;
  onPointerEnterActions: () => void;
  onPointerLeaveActions: () => void;
  setCardRef: (itemId: string, el: HTMLElement | undefined) => void;
  handlers: InboxItemHandlers;
}) {
  const { t, language } = usePreferences();
  const translate = (key: string, params?: Record<string, string | number>) =>
    (t as (k: string, p?: Record<string, string | number>) => string)(key, params);

  const canBatch = () => !props.leaving && props.item.batchActions.length > 0;
  const sourceLink = () => sourceLinkForItem(props.item);
  const displayTitle = () => {
    if (props.item.kind === 'failed_bot_turn' || props.item.kind === 'failed_flow_run') {
      const formatted = formatInboxRunFailureMessage(props.item, language());
      if (formatted) return formatted;
    }
    return formatLocalizedInboxTitle(props.item, translate);
  };

  return (
    <article
      ref={(el) => props.setCardRef(props.item.id, el)}
      class="uinbox-card"
      tabindex={props.leaving ? undefined : -1}
      data-item-id={props.item.id}
      data-leaving={props.leaving ? 'true' : undefined}
      data-selected={props.selected ? 'true' : undefined}
      data-focused={props.focused ? 'true' : undefined}
      onFocus={() => props.onFocusItem(props.item.id)}
      onPointerEnter={props.onPointerEnterActions}
      onPointerLeave={props.onPointerLeaveActions}
    >
      <div class="uinbox-card-bar">
        <div class="uinbox-card-who">
          <Show when={canBatch()}>
            <input
              type="checkbox"
              class="uinbox-checkbox"
              checked={props.selected}
              aria-label={displayTitle()}
              onClick={(e) => {
                e.stopPropagation();
                props.onToggleSelect(props.item.id, e.shiftKey);
              }}
            />
          </Show>
          <span class="uinbox-entity-icon" aria-hidden="true">
            <Icon name={iconForEntity(props.item)} size="sm" />
          </span>
          <span class="uinbox-entity-name">{props.item.entity.name}</span>
          <Show when={props.item.entity.sessionTitle && props.item.entity.sessionTitle !== props.item.entity.name}>
            <span class="uinbox-meta-sep" aria-hidden="true">
              ·
            </span>
            <span class="uinbox-meta-sub">{props.item.entity.sessionTitle}</span>
          </Show>
          <span class="uinbox-meta-sep" aria-hidden="true">
            ·
          </span>
          <span class="uinbox-kind-tag" data-group={props.item.group}>
            {translate(resolveInboxItemKindLabelKey(props.item))}
          </span>
          <Show when={!props.leaving && props.item.updatedAt > 0}>
            <span class="uinbox-meta-sep" aria-hidden="true">
              ·
            </span>
            <span class="uinbox-age">{timestamp(props.item.updatedAt, language())}</span>
          </Show>
        </div>

        <Show
          when={props.leaving}
          fallback={
            <Show when={sourceLink()}>
              {(link) => (
                <a class="uinbox-open-link" href={link().href}>
                  <span>{translate(link().labelKey)}</span>
                  <Icon name="next" size="xs" />
                </a>
              )}
            </Show>
          }
        >
          <span class="uinbox-handled-pill">
            <Icon name="check" size="xs" />
            <span>{translate('inbox.status.handled')}</span>
          </span>
        </Show>
      </div>

      <Show
        when={!props.leaving}
        fallback={<div class="uinbox-leaving-summary">{displayTitle() || props.item.summary}</div>}
      >
        <div class="uinbox-card-body">
          <InboxItemBody
            item={props.item}
            busy={props.busy}
            remoteActive={props.remoteActive}
            error={props.error}
            handlers={props.handlers}
          />
        </div>
      </Show>
    </article>
  );
}
