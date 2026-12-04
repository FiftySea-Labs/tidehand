import type { UnreadConversationItem } from '@tidehand/remote-protocol';
import { For, Show } from 'solid-js';
import { href } from '../../../app/navigation';
import { usePreferences } from '../../../i18n/preferences';
import { Action } from '../../../ui/components';
import { Icon } from '../../../ui/icons';
import { timestamp } from '../../../ui/live';

export function InboxUnreadList(props: {
  items: readonly UnreadConversationItem[];
  selectedIds: ReadonlySet<string>;
  focusedId?: string;
  busy: boolean;
  onToggleSelect: (id: string, shiftKey?: boolean) => void;
  onMarkOneRead: (item: UnreadConversationItem) => void;
  onFocusItem: (id: string) => void;
  setRowRef: (id: string, el: HTMLElement | undefined) => void;
}) {
  const { t, language } = usePreferences();
  const translate = (key: string, params?: Record<string, string | number>) =>
    (t as (k: string, p?: Record<string, string | number>) => string)(key, params);

  const linkFor = (item: UnreadConversationItem) =>
    item.entityKind === 'group'
      ? href(`groups/${encodeURIComponent(item.entityId)}?sessionId=${encodeURIComponent(item.sessionId)}`)
      : href(`bots/${encodeURIComponent(item.entityId)}?sessionId=${encodeURIComponent(item.sessionId)}`);

  return (
    <div class="uinbox-unread-list">
      <For each={props.items}>
        {(item) => {
          const selected = () => props.selectedIds.has(item.id);
          const focused = () => props.focusedId === item.id;
          return (
            <div
              ref={(el) => props.setRowRef(item.id, el)}
              class="uinbox-unread-row"
              data-item-id={item.id}
              data-selected={selected() ? 'true' : undefined}
              data-focused={focused() ? 'true' : undefined}
              tabindex={-1}
              onFocus={() => props.onFocusItem(item.id)}
            >
              <input
                type="checkbox"
                class="uinbox-checkbox"
                checked={selected()}
                aria-label={item.entityName}
                onClick={(e) => {
                  e.stopPropagation();
                  props.onToggleSelect(item.id, e.shiftKey);
                }}
              />
              <span class="uinbox-entity-icon" aria-hidden="true">
                <Icon name={item.entityKind === 'group' ? 'user' : 'chat'} size="sm" />
              </span>
              <a class="uinbox-unread-main" href={linkFor(item)}>
                <div class="uinbox-unread-head">
                  <span class="uinbox-unread-title">
                    <span class="uinbox-unread-dot" aria-hidden="true" />
                    <span>{item.entityName}</span>
                    <Show when={item.sessionTitle && item.sessionTitle !== item.entityName}>
                      <span class="uinbox-meta-sep" aria-hidden="true">
                        ·
                      </span>
                      <span class="uinbox-meta-sub">{item.sessionTitle}</span>
                    </Show>
                  </span>
                  <span class="uinbox-age">{timestamp(item.lastMessageAt, language())}</span>
                </div>
                <Show when={item.preview}>
                  <span class="uinbox-unread-preview">{item.preview}</span>
                </Show>
              </a>
              <div class="uinbox-unread-hover-btn">
                <Action disabled={props.busy} onClick={() => props.onMarkOneRead(item)}>
                  {translate('inbox.action.markRead')}
                </Action>
              </div>
            </div>
          );
        }}
      </For>
    </div>
  );
}
