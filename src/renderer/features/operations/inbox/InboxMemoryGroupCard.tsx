import type { UnifiedInboxItem } from '@tidehand/remote-protocol';
import { createSignal, For, onCleanup, Show } from 'solid-js';
import { usePreferences } from '../../../i18n/preferences';
import { Action } from '../../../ui/components';
import { Icon } from '../../../ui/icons';
import { timestamp } from '../../../ui/live';
import { InboxItemBody, type InboxItemHandlers } from './InboxItemBody';
import { sourceLinkForItem } from './InboxTriageCard';

/**
 * Collapsible per-BOT memory suggestion group card rendered inside Desktop Unified Inbox
 * when a single BOT has >= 2 pending `memory_candidate` items. Follows strict zero-nested-box
 * L2 card grammar with inline hairline dividers when expanded and neutral inverse primary CTAs.
 */
export function InboxMemoryGroupCard(props: {
  groupKey: string;
  items: UnifiedInboxItem[];
  leavingIds: ReadonlyMap<string, unknown>;
  selectedIds: ReadonlySet<string>;
  focused?: boolean;
  busy: boolean;
  remoteActive?: boolean;
  error?: unknown;
  onToggleSelectMany: (itemIds: string[]) => void;
  onFocusGroup?: (groupKey: string) => void;
  setCardRef?: (groupKey: string, el: HTMLElement | undefined) => void;
  onBatchMemoryAction: (action: 'apply_memory' | 'reject_memory', items: UnifiedInboxItem[]) => void;
  onPointerEnterActions: () => void;
  onPointerLeaveActions: () => void;
  handlers: InboxItemHandlers;
}) {
  const { t, language } = usePreferences();
  const translate = (key: string, params?: Record<string, string | number>) =>
    (t as (k: string, p?: Record<string, string | number>) => string)(key, params);

  const [expanded, setExpanded] = createSignal(false);

  const liveItems = () => props.items.filter((item) => !props.leavingIds.has(item.id));
  const headItem = () => liveItems()[0] ?? props.items[0]!;
  const allLeaving = () => liveItems().length === 0;
  const allSelected = () => liveItems().length > 0 && liveItems().every((item) => props.selectedIds.has(item.id));
  const someSelected = () => liveItems().some((item) => props.selectedIds.has(item.id));
  const sourceLink = () => sourceLinkForItem(headItem());
  const firstText = () => {
    const raw = headItem().payload?.text;
    return typeof raw === 'string' && raw.trim() ? raw.trim() : headItem().title || headItem().summary;
  };
  const latestUpdatedAt = () => Math.max(...props.items.map((item) => item.updatedAt || item.createdAt || 0));

  return (
    <article
      ref={(el) => {
        props.setCardRef?.(props.groupKey, el);
        onCleanup(() => props.setCardRef?.(props.groupKey, undefined));
      }}
      class="uinbox-card uinbox-memory-group"
      tabindex={allLeaving() ? -1 : 0}
      data-leaving={allLeaving() ? 'true' : undefined}
      data-selected={allSelected() ? 'true' : undefined}
      data-focused={props.focused ? 'true' : undefined}
      onFocusIn={() => props.onFocusGroup?.(props.groupKey)}
      onPointerEnter={props.onPointerEnterActions}
      onPointerLeave={props.onPointerLeaveActions}
    >
      <div class="uinbox-card-bar">
        <div class="uinbox-card-who">
          <Show when={!allLeaving()}>
            <input
              type="checkbox"
              class="uinbox-checkbox"
              checked={allSelected()}
              prop:indeterminate={!allSelected() && someSelected()}
              aria-label={`${headItem().entity.name} · ${translate('inbox.memoryGroup.summary', { count: liveItems().length })}`}
              onClick={(e) => {
                e.stopPropagation();
                props.onToggleSelectMany(liveItems().map((item) => item.id));
              }}
            />
          </Show>
          <span class="uinbox-entity-icon" aria-hidden="true">
            <Icon name="chat" size="sm" />
          </span>
          <span class="uinbox-entity-name">{headItem().entity.name}</span>
          <span class="uinbox-meta-sep" aria-hidden="true">
            ·
          </span>
          <span class="uinbox-kind-tag" data-group="suggest">
            {translate('inbox.memoryGroup.summary', { count: liveItems().length || props.items.length })}
          </span>
          <Show when={!allLeaving() && latestUpdatedAt() > 0}>
            <span class="uinbox-meta-sep" aria-hidden="true">
              ·
            </span>
            <span class="uinbox-age">{timestamp(latestUpdatedAt(), language())}</span>
          </Show>
        </div>

        <Show
          when={allLeaving()}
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

      <Show when={!allLeaving()}>
        <div class="uinbox-card-body">
          <Show
            when={expanded()}
            fallback={
              <div class="uinbox-inline-row">
                <div class="uinbox-inline-copy">
                  <p class="uinbox-inline-title uinbox-memory-group-preview">{firstText()}</p>
                  <div class="uinbox-memory-group-meta">
                    <Show when={liveItems().length > 1}>
                      <span class="uinbox-inline-sub">
                        {translate('inbox.memoryGroup.moreCount', { count: liveItems().length - 1 })}
                      </span>
                    </Show>
                    <button
                      type="button"
                      class="uinbox-tech-toggle"
                      aria-expanded="false"
                      onClick={() => setExpanded(true)}
                    >
                      <Icon name="next" size="xs" />
                      <span>{translate('inbox.memoryGroup.expand', { count: liveItems().length })}</span>
                    </button>
                  </div>
                </div>
                <div class="uinbox-inline-actions">
                  <Action disabled={props.busy} onClick={() => props.onBatchMemoryAction('reject_memory', liveItems())}>
                    {translate('inbox.memoryGroup.rejectAll')}
                  </Action>
                  <Action
                    neutral
                    disabled={props.busy}
                    onClick={() => props.onBatchMemoryAction('apply_memory', liveItems())}
                  >
                    {translate('inbox.memoryGroup.applyAll')}
                  </Action>
                </div>
              </div>
            }
          >
            <div class="uinbox-memory-group-list">
              <For each={liveItems()}>
                {(subItem, idx) => (
                  <div class={`uinbox-memory-group-row${idx() > 0 ? ' has-divider' : ''}`}>
                    <InboxItemBody
                      item={subItem}
                      busy={props.busy}
                      remoteActive={props.remoteActive}
                      error={props.error}
                      handlers={props.handlers}
                    />
                  </div>
                )}
              </For>
              <div class="uinbox-memory-group-footer">
                <button
                  type="button"
                  class="uinbox-tech-toggle"
                  aria-expanded="true"
                  onClick={() => setExpanded(false)}
                >
                  <Icon name="down" size="xs" />
                  <span>{translate('inbox.memoryGroup.collapse')}</span>
                </button>
                <div class="uinbox-inline-actions">
                  <Action disabled={props.busy} onClick={() => props.onBatchMemoryAction('reject_memory', liveItems())}>
                    {translate('inbox.memoryGroup.rejectAll')}
                  </Action>
                  <Action
                    neutral
                    disabled={props.busy}
                    onClick={() => props.onBatchMemoryAction('apply_memory', liveItems())}
                  >
                    {translate('inbox.memoryGroup.applyAll')}
                  </Action>
                </div>
              </div>
            </div>
          </Show>
        </div>
      </Show>
    </article>
  );
}
