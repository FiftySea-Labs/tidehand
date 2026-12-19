import type { InboxNavBadgeState } from '@tidehand/remote-protocol';
import { Show } from 'solid-js';
import type { SidebarSortMode } from '../features/groups/live-types';
import type { RemoteHostPublicEntry } from '../features/remote/remote-clients-types';
import { usePreferences } from '../i18n/preferences';
import { ChoiceGroup } from '../ui/components';
import { Icon } from '../ui/icons';
import { ClaspTideMark, HostSwitcher } from './HostSwitcher';
import { SidebarSortButton } from './SidebarGroupFilterBar';
import { href, type EntityKind } from './navigation';

/**
 * Top sidebar chrome: macOS traffic-light drag spacer, top-left brand emblem or
 * multi-host scope switcher paired with bare-at-rest Search / Inbox / New
 * buttons, and the `BOTs | Flows` segmented row (with inline sort when zero
 * custom groups exist).
 */
export function SidebarHeader(props: {
  page: string;
  kind: EntityKind;
  activeHostId: string | 'local';
  remoteHosts: readonly RemoteHostPublicEntry[];
  inboxBadge: InboxNavBadgeState;
  inboxAriaLabel: string;
  canCreate: boolean;
  hasProjects?: boolean;
  sortMode: SidebarSortMode;
  showInlineSortToggle: boolean;
  onSelectHost?: (hostId: string | 'local') => void;
  onConnectRemoteHost?: () => void;
  onKindChange: (kind: EntityKind) => void;
  onSetSortMode?: (mode: SidebarSortMode) => void;
  onSearch: () => void;
  onNew: () => void;
  onNavigate: () => void;
}) {
  const { t } = usePreferences();

  return (
    <>
      <div class="sidebar-drag-zone" aria-hidden="true" />
      <div class="sidebar-tools">
        <Show
          when={props.remoteHosts.length > 0}
          fallback={
            <span class="brand-emblem" role="img" aria-label={t('desktop.base.app')}>
              <ClaspTideMark class="brand-emblem-mark" />
            </span>
          }
        >
          <HostSwitcher
            variant="sidebar-header"
            activeHostId={props.activeHostId}
            remoteHosts={props.remoteHosts}
            onSelectHost={props.onSelectHost}
            onConnectRemoteHost={props.onConnectRemoteHost}
            onNavigate={props.onNavigate}
          />
        </Show>
        <div class="sidebar-tool-buttons">
          <button
            id="workspace-search"
            class="icon-button"
            type="button"
            aria-label={t('desktop.base.search')}
            aria-keyshortcuts="Meta+K Control+K"
            title={t('desktop.base.search')}
            onClick={props.onSearch}
          >
            <Icon name="search" size="md" />
          </button>
          <a
            id="workspace-inbox"
            class="icon-button sidebar-inbox-btn"
            href={href('inbox')}
            aria-label={props.inboxAriaLabel}
            aria-keyshortcuts="Meta+Shift+I Control+Shift+I"
            aria-current={props.page === 'inbox' ? 'page' : undefined}
            title={props.inboxBadge.count || props.inboxBadge.dot ? props.inboxAriaLabel : t('desktop.base.inbox')}
            onClick={props.onNavigate}
          >
            <Icon name="inbox" size="md" />
            <Show
              when={props.inboxBadge.count}
              fallback={
                <Show when={props.inboxBadge.dot}>
                  <span class="sidebar-inbox-dot" aria-hidden="true" />
                </Show>
              }
            >
              {(count) => (
                <span class="sidebar-inbox-badge" aria-hidden="true">
                  {count() > 99 ? '99+' : count()}
                </span>
              )}
            </Show>
          </a>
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

      <div class="sidebar-kind-row">
        <ChoiceGroup
          label={t('desktop.base.navigation')}
          items={
            props.hasProjects
              ? [
                  { value: 'projects', label: t('desktop.base.projects') },
                  { value: 'bots', label: t('desktop.base.bots') },
                  { value: 'flows', label: t('desktop.base.flows') },
                ]
              : [
                  { value: 'bots', label: t('desktop.base.bots') },
                  { value: 'flows', label: t('desktop.base.flows') },
                ]
          }
          value={props.kind}
          onChange={props.onKindChange}
        />
        <SidebarSortButton
          sortMode={props.sortMode}
          visible={props.showInlineSortToggle}
          inline
          onSetSortMode={props.onSetSortMode}
        />
      </div>
    </>
  );
}
