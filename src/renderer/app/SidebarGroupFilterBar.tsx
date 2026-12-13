import { createEffect, createSignal, For, Show } from 'solid-js';
import type { SidebarSortMode } from '../features/groups/live-types';
import { usePreferences } from '../i18n/preferences';
import { Icon } from '../ui/icons';
import type { SidebarFilterPillEntry } from './sidebar-types';

/**
 * Horizontal group filter pill strip paired with a compact sort-mode toggle button.
 * Uses role="group" + aria-pressed semantics and only applies a right-edge fade mask
 * when the strip actually overflows horizontally.
 */
export function SidebarGroupFilterBar(props: {
  groups: readonly SidebarFilterPillEntry[];
  activeGroupId: string | null;
  onSelectGroup: (groupId: string | null) => void;
  sortMode?: SidebarSortMode;
  showSortToggle: boolean;
  onToggleSortMode?: () => void;
}) {
  const { t } = usePreferences();
  const hasGroups = () => props.groups.length > 0;
  const sortLabel = () => (props.sortMode === 'manual' ? t('desktop.nav.manual') : t('desktop.nav.recent'));
  const sortTitle = () => `${t('desktop.nav.toggleSortOrder')} (${sortLabel()})`;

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
    <Show when={hasGroups() || props.showSortToggle}>
      <div
        class={['sidebar-filter-bar', { 'is-sort-only': !hasGroups() }]}
        role="region"
        aria-label={t('desktop.nav.filterByGroup')}
      >
        <Show when={hasGroups()}>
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
        </Show>

        <Show when={props.showSortToggle && props.onToggleSortMode}>
          <button
            type="button"
            class={['sidebar-sort-icon-btn', { 'is-labeled': !hasGroups() }]}
            title={sortTitle()}
            aria-label={sortTitle()}
            onClick={props.onToggleSortMode}
          >
            <Icon name="sliders" size="sm" />
            <Show when={!hasGroups()}>
              <span>{sortLabel()}</span>
            </Show>
          </button>
        </Show>
      </div>
    </Show>
  );
}
