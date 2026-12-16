import { createEffect, createSignal, For, Show } from 'solid-js';
import type { SidebarSortMode } from '../features/groups/live-types';
import { usePreferences } from '../i18n/preferences';
import { AnchoredMenuPortal } from '../ui/AnchoredMenuPortal';
import { Icon } from '../ui/icons';
import type { SidebarFilterPillEntry } from './sidebar-types';

/**
 * Compact sort-order menu trigger shared between the horizontal group filter
 * bar (when custom groups exist) and the inline `BOTs | Flows` switcher row
 * (when zero custom groups exist, avoiding a dedicated sort-only row).
 */
export function SidebarSortButton(props: {
  sortMode?: SidebarSortMode;
  visible: boolean;
  inline?: boolean;
  onSetSortMode?: (mode: SidebarSortMode) => void;
  onToggleSortMode?: () => void;
}) {
  const { t } = usePreferences();
  const activeSortMode = (): SidebarSortMode => (props.sortMode === 'manual' ? 'manual' : 'recent');
  const sortLabel = () => (activeSortMode() === 'manual' ? t('desktop.nav.manual') : t('desktop.nav.recent'));
  const sortTitle = () => `${t('desktop.nav.toggleSortOrder')}: ${sortLabel()}`;

  let sortBtnEl: HTMLButtonElement | undefined;
  const [sortMenuOpen, setSortMenuOpen] = createSignal(false);

  function selectSortMode(mode: SidebarSortMode) {
    setSortMenuOpen(false);
    if (mode === activeSortMode()) return;
    if (props.onSetSortMode) props.onSetSortMode(mode);
    else props.onToggleSortMode?.();
  }

  createEffect(
    () => props.visible,
    (visible) => {
      if (!visible) setSortMenuOpen(false);
    },
  );

  return (
    <Show when={props.visible && (props.onSetSortMode || props.onToggleSortMode)}>
      <button
        ref={sortBtnEl}
        type="button"
        class={[
          'sidebar-sort-icon-btn',
          {
            'is-inline': Boolean(props.inline),
            'is-manual': activeSortMode() === 'manual',
            'is-open': sortMenuOpen(),
          },
        ]}
        title={sortTitle()}
        aria-label={sortTitle()}
        aria-haspopup="menu"
        aria-expanded={sortMenuOpen() ? 'true' : 'false'}
        onClick={() => setSortMenuOpen((open) => !open)}
      >
        <Icon name="sort" size="sm" />
        <Show when={activeSortMode() === 'manual'}>
          <span class="sidebar-sort-active-dot" aria-hidden="true" />
        </Show>
      </button>

      <AnchoredMenuPortal
        open={sortMenuOpen()}
        anchorEl={sortBtnEl}
        align="end"
        minWidth={168}
        class="sidebar-context-popover sidebar-sort-menu"
        onClose={() => setSortMenuOpen(false)}
      >
        <button
          type="button"
          role="menuitemradio"
          aria-checked={activeSortMode() === 'recent' ? 'true' : 'false'}
          class={['nav-link', { 'is-selected': activeSortMode() === 'recent' }]}
          onClick={() => selectSortMode('recent')}
        >
          <Icon name="clock" size="sm" />
          <span class="entity-menu-label">{t('desktop.nav.recent')}</span>
          <Show when={activeSortMode() === 'recent'}>
            <span class="sidebar-sort-check" aria-hidden="true">
              <Icon name="check" size="xs" />
            </span>
          </Show>
        </button>
        <button
          type="button"
          role="menuitemradio"
          aria-checked={activeSortMode() === 'manual' ? 'true' : 'false'}
          class={['nav-link', { 'is-selected': activeSortMode() === 'manual' }]}
          onClick={() => selectSortMode('manual')}
        >
          <Icon name="list" size="sm" />
          <span class="entity-menu-label">{t('desktop.nav.manual')}</span>
          <Show when={activeSortMode() === 'manual'}>
            <span class="sidebar-sort-check" aria-hidden="true">
              <Icon name="check" size="xs" />
            </span>
          </Show>
        </button>
      </AnchoredMenuPortal>
    </Show>
  );
}

/**
 * Horizontal group filter pill strip paired with an explicit sort-order menu button.
 * Renders only when custom groups exist so zero-group sidebars never waste a dedicated row.
 */
export function SidebarGroupFilterBar(props: {
  groups: readonly SidebarFilterPillEntry[];
  activeGroupId: string | null;
  onSelectGroup: (groupId: string | null) => void;
  sortMode?: SidebarSortMode;
  showSortToggle: boolean;
  onSetSortMode?: (mode: SidebarSortMode) => void;
  onToggleSortMode?: () => void;
}) {
  const { t } = usePreferences();
  const hasGroups = () => props.groups.length > 0;

  let pillsEl: HTMLDivElement | undefined;
  const [hasOverflowRight, setHasOverflowRight] = createSignal(false);

  function updateOverflow() {
    if (!pillsEl) {
      setHasOverflowRight(false);
      return;
    }
    const remaining = pillsEl.scrollWidth - pillsEl.clientWidth - pillsEl.scrollLeft;
    setHasOverflowRight(remaining > 2);
  }

  createEffect(
    () => props.groups.length,
    () => {
      updateOverflow();
      if (!pillsEl || typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver(updateOverflow);
      observer.observe(pillsEl);
      return () => observer.disconnect();
    },
  );

  return (
    <Show when={hasGroups()}>
      <div class="sidebar-filter-bar" role="region" aria-label={t('desktop.nav.filterByGroup')}>
        <div
          ref={pillsEl}
          class={['sidebar-filter-pills', { 'has-overflow-right': hasOverflowRight() }]}
          role="group"
          aria-label={t('desktop.nav.filterByGroup')}
          onScroll={updateOverflow}
        >
          <button
            type="button"
            class={['sidebar-filter-pill', { 'is-active': props.activeGroupId === null }]}
            aria-pressed={props.activeGroupId === null ? 'true' : 'false'}
            onClick={() => props.onSelectGroup(null)}
          >
            <span>{t('desktop.nav.filterAll')}</span>
          </button>
          <For each={props.groups} keyed={(group) => group.id}>
            {(group) => {
              const active = () => props.activeGroupId === group().id;
              const tier = () => group().attentionTier;
              const hasSignal = () => group().unreadCount > 0 || tier() !== null;
              return (
                <button
                  type="button"
                  class={['sidebar-filter-pill', { 'is-active': active() }]}
                  aria-pressed={active() ? 'true' : 'false'}
                  title={`${group().name} (${group().count})`}
                  onClick={() => props.onSelectGroup(active() ? null : group().id)}
                >
                  <span class="sidebar-filter-pill-label">{group().name}</span>
                  <Show when={hasSignal() && !active()}>
                    <span
                      class={[
                        'sidebar-filter-pill-dot',
                        {
                          'is-decide': tier() === 'decide',
                          'is-fix': tier() === 'fix',
                        },
                      ]}
                      aria-hidden="true"
                    />
                  </Show>
                </button>
              );
            }}
          </For>
        </div>

        <SidebarSortButton
          sortMode={props.sortMode}
          visible={props.showSortToggle}
          onSetSortMode={props.onSetSortMode}
          onToggleSortMode={props.onToggleSortMode}
        />
      </div>
    </Show>
  );
}
