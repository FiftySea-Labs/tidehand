import { resolveClientConnectionIndicator } from '@tidehand/remote-protocol';
import { Show } from 'solid-js';
import type { SidebarSortMode } from '../features/groups/live-types';
import type { RemoteHostPublicEntry } from '../features/remote/remote-clients-types';
import { usePreferences } from '../i18n/preferences';
import { ConnectionDot } from '../ui/ConnectionDot';
import { Icon } from '../ui/icons';
import { SidebarSortButton } from './SidebarGroupFilterBar';
import type { EntityKind } from './navigation';
import { formatShortcutDisplay, resolveShortcutChord, useShortcutOverrides } from './shortcuts';

/**
 * Streamlined two-row Context List header:
 * 1. Domain heading (`BOTs` / `Flows` / `Projects`) with an optional quiet multi-host
 *    status subtitle (omitted in single-host mode) and bare-at-rest New / inline sort buttons.
 * 2. Embedded live filter input that filters the visible list in place and hands off to
 *    global search (`⌘K` / `Enter`) seamlessly.
 */
export function SidebarHeader(props: {
  kind: EntityKind;
  activeHostId: string | 'local';
  remoteHosts: readonly RemoteHostPublicEntry[];
  canCreate: boolean;
  sortMode: SidebarSortMode;
  showInlineSortToggle: boolean;
  filterQuery: string;
  onFilterQueryChange: (next: string) => void;
  onSetSortMode?: (mode: SidebarSortMode) => void;
  onSearch: (initialQuery?: string) => void;
  onNew: () => void;
}) {
  const { t } = usePreferences();
  const shortcutOverrides = useShortcutOverrides();

  const activeRemoteHost = () =>
    props.activeHostId === 'local' ? undefined : props.remoteHosts.find((h) => h.hostId === props.activeHostId);
  const showHostSubtitle = () => props.remoteHosts.length > 0;
  const searchChordDisplay = () => {
    const chord = resolveShortcutChord('search', shortcutOverrides());
    return chord ? formatShortcutDisplay(chord, t) : '';
  };

  const titleLabel = () => {
    if (props.kind === 'flows') return t('desktop.base.flows');
    if (props.kind === 'projects') return t('desktop.base.projects');
    return t('desktop.base.bots');
  };

  const searchPlaceholder = () => {
    if (props.kind === 'flows') return t('desktop.nav.filterFlowsPlaceholder');
    if (props.kind === 'projects') return t('desktop.nav.filterProjectsPlaceholder');
    return t('desktop.nav.filterBotsPlaceholder');
  };

  function openHostMenuFromSubtitle() {
    document.getElementById('host-switcher-trigger')?.click();
  }

  return (
    <div class="sidebar-list-header">
      <div class="sidebar-list-head-row">
        <div class="sidebar-list-title-block">
          <h2 class="sidebar-list-title">{titleLabel()}</h2>
          <Show when={showHostSubtitle()}>
            <button
              type="button"
              class="sidebar-host-subtitle"
              data-testid="sidebar-host-subtitle"
              title={t('desktop.nav.switchComputerH')}
              onClick={openHostMenuFromSubtitle}
            >
              <Show
                when={activeRemoteHost()}
                fallback={<span class="sidebar-host-sub-dot is-local" aria-hidden="true" />}
              >
                {(entry) => <ConnectionDot status={resolveClientConnectionIndicator(entry().connectionState).status} />}
              </Show>
              <span class="sidebar-host-sub-label">{activeRemoteHost()?.alias ?? t('desktop.nav.thisMac')}</span>
            </button>
          </Show>
        </div>

        <div class="sidebar-tool-buttons">
          <SidebarSortButton
            sortMode={props.sortMode}
            visible={props.showInlineSortToggle}
            inline
            onSetSortMode={props.onSetSortMode}
          />
          <Show when={props.canCreate}>
            <button
              class="icon-button sidebar-new"
              type="button"
              aria-label={t('desktop.base.new')}
              title={t('desktop.base.new')}
              onClick={props.onNew}
            >
              <Icon name="plus" size="md" />
            </button>
          </Show>
        </div>
      </div>

      <div class="sidebar-inline-search">
        <Icon name="search" size="sm" class="sidebar-inline-search-icon" />
        <input
          id="workspace-search"
          type="search"
          class="sidebar-inline-search-input"
          value={props.filterQuery}
          placeholder={searchPlaceholder()}
          aria-label={searchPlaceholder()}
          aria-keyshortcuts="Meta+K Control+K"
          autocomplete="off"
          spellcheck={false}
          onInput={(event) => props.onFilterQueryChange(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.isComposing || event.keyCode === 229) return;
            if (event.key === 'Escape') {
              if (props.filterQuery) {
                event.preventDefault();
                props.onFilterQueryChange('');
              } else {
                event.currentTarget.blur();
              }
            } else if (event.key === 'Enter') {
              event.preventDefault();
              props.onSearch(props.filterQuery.trim() || undefined);
            }
          }}
        />
        <Show
          when={props.filterQuery.length > 0}
          fallback={
            <Show when={searchChordDisplay()}>
              {(kbd) => (
                <button
                  type="button"
                  class="sidebar-inline-search-kbd"
                  aria-label={t('desktop.nav.openGlobalSearch')}
                  title={t('desktop.nav.openGlobalSearch')}
                  onClick={() => props.onSearch()}
                >
                  {kbd()}
                </button>
              )}
            </Show>
          }
        >
          <button
            type="button"
            class="sidebar-inline-search-clear"
            aria-label={t('desktop.nav.clearFilter')}
            title={t('desktop.nav.clearFilter')}
            onClick={() => props.onFilterQueryChange('')}
          >
            <Icon name="close" size="xs" />
          </button>
        </Show>
      </div>
    </div>
  );
}
