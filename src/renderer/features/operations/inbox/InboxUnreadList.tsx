import type { UnreadConversationItem } from '@tidehand/remote-protocol';
import { For, onCleanup, Show } from 'solid-js';
import { href } from '../../../app/navigation';
import { usePreferences } from '../../../i18n/preferences';
import { Action } from '../../../ui/components';
import { Icon } from '../../../ui/icons';
import { timestamp } from '../../../ui/live';

export function InboxUnreadList(props: {
  items: readonly UnreadConversationItem[];
  leavingIds?: ReadonlySet<string>;
  selectedIds: ReadonlySet<string>;
  focusedId?: string;
  busy: boolean;
  onToggleSelect: (id: string, shiftKey?: boolean) => void;
  onMarkOneRead: (item: UnreadConversationItem) => void;
  onFocusItem: (id: string) => void;
  onPointerEnterActions?: () => void;
  onPointerLeaveActions?: () => void;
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
          const leaving = () => Boolean(props.leavingIds?.has(item.id));
          const selected = () => !leaving() && props.selectedIds.has(item.id);
          const focused = () => !leaving() && props.focusedId === item.id;
          onCleanup(() => props.setRowRef(item.id, undefined));
          return (
            <div
              ref={(el) => props.setRowRef(item.id, el)}
              class="uinbox-unread-row"
              data-item-id={item.id}
              data-leaving={leaving() ? 'true' : undefined}
              data-selected={selected() ? 'true' : undefined}
              data-focused={focused() ? 'true' : undefined}
              tabindex={leaving() ? undefined : -1}
              onFocus={() => {
                if (!leaving()) props.onFocusItem(item.id);
              }}
            >
              <Show
                when={!leaving()}
                fallback={
                  <>
                    <span class="uinbox-entity-icon" aria-hidden="true">
                      <Icon name={item.entityKind === 'group' ? 'user' : 'chat'} size="sm" />
                    </span>
                    <div class="uinbox-unread-leaving-copy">
                      <span class="uinbox-entity-name">{item.entityName}</span>
                      <Show when={item.sessionTitle && item.sessionTitle !== item.entityName}>
                        <span class="uinbox-meta-sep" aria-hidden="true">
                          ·
                        </span>
                        <span class="uinbox-meta-sub">{item.sessionTitle}</span>
                      </Show>
                    </div>
                    <span class="uinbox-handled-pill">
                      <Icon name="check" size="xs" />
                      <span>{translate('inbox.status.markedRead')}</span>
                    </span>
                  </>
                }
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
                      <span class="uinbox-unread-name">{item.entityName}</span>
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
                <div
                  class="uinbox-unread-hover-btn"
                  onPointerEnter={() => props.onPointerEnterActions?.()}
                  onPointerLeave={() => props.onPointerLeaveActions?.()}
                >
                  <Action disabled={props.busy} onClick={() => props.onMarkOneRead(item)}>
                    {translate('inbox.action.markRead')}
                  </Action>
                </div>
              </Show>
            </div>
          );
        }}
      </For>
    </div>
  );
}
