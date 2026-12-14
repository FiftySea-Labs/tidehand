import { resolveClientConnectionIndicator, resolveInboxNavBadge } from '@tidehand/remote-protocol';
import { For, Show } from 'solid-js';
import type { RemoteHostPublicEntry } from '../features/remote/remote-clients-types';
import { usePreferences } from '../i18n/preferences';
import { ConnectionDot, connectionStatusLabel } from '../ui/ConnectionDot';
import { Icon } from '../ui/icons';
import { href, operationsItems, type EntityKind } from './navigation';

/**
 * Bottom host-switcher capsule and workspace/settings footer extracted from `Sidebar.tsx`.
 */
export function SidebarFooter(props: {
  page: string;
  kind: EntityKind;
  desktop: boolean;
  examples: boolean;
  attentionCount: number;
  inboxUnreadCount?: number;
  activeHostId: string | 'local';
  remoteHosts: readonly RemoteHostPublicEntry[];
  onSelectHost?: (hostId: string | 'local') => void;
  onConnectRemoteHost?: () => void;
  onNewWindow?: () => void;
  onToggleExamples: () => void;
  onNavigate: () => void;
}) {
  const { t } = usePreferences();
  const activeRemoteHost = () =>
    props.activeHostId === 'local' ? undefined : props.remoteHosts.find((h) => h.hostId === props.activeHostId);
  const totalRemotePending = () => props.remoteHosts.reduce((sum, h) => sum + (h.pendingAttentionCount || 0), 0);
  const inboxBadge = () =>
    resolveInboxNavBadge({ actionable: props.attentionCount, unread: props.inboxUnreadCount ?? 0 });

  let menu!: HTMLDivElement;
  let hostMenu!: HTMLDivElement;

  function navigate() {
    menu.hidePopover();
    props.onNavigate();
  }

  function pickHost(hostId: string | 'local') {
    hostMenu?.hidePopover();
    props.onSelectHost?.(hostId);
    props.onNavigate();
  }

  function roleTag(entry: RemoteHostPublicEntry): string {
    const preset = entry.effectiveAcl?.preset;
    if (preset === 'family') return t('desktop.nav.family');
    if (preset === 'viewer') return t('common.state.readOnly');
    return t('desktop.nav.owner');
  }

  function routeTag(entry: RemoteHostPublicEntry): string {
    return connectionStatusLabel(resolveClientConnectionIndicator(entry.connectionState).status);
  }

  return (
    <>
      <Show when={props.remoteHosts.length > 0}>
        <div class="sidebar-host-switcher">
          <button
            id="host-switcher-trigger"
            class="host-switcher-pill"
            data-testid="sidebar-host-switcher"
            type="button"
            popovertarget="host-switcher-popover"
            aria-keyshortcuts="Meta+Shift+H Control+Shift+H"
            title={t('desktop.nav.switchComputerH')}
          >
            <Show when={activeRemoteHost()} fallback={<span class="host-dot host-dot-local" aria-hidden="true" />}>
              {(entry) => <ConnectionDot status={resolveClientConnectionIndicator(entry().connectionState).status} />}
            </Show>
            <span class="host-switcher-label">{activeRemoteHost()?.alias ?? t('desktop.nav.thisMac')}</span>
            <Show when={activeRemoteHost() && activeRemoteHost()!.connectionState.kind !== 'online'}>
              <span class="host-switcher-state">{routeTag(activeRemoteHost()!)}</span>
            </Show>
            <Show when={totalRemotePending() > 0 && props.activeHostId === 'local'}>
              <span class="nav-count">{totalRemotePending()}</span>
            </Show>
            <Icon name="down" size="xs" />
          </button>
          <div ref={hostMenu} class="action-popover host-switcher-menu" id="host-switcher-popover" popover="auto">
            <button
              type="button"
              class="nav-link host-option"
              data-testid="host-option-local"
              aria-current={props.activeHostId === 'local' ? 'true' : undefined}
              onClick={() => pickHost('local')}
            >
              <span class="host-dot host-dot-local" aria-hidden="true" />
              <span class="host-option-copy">
                <strong>{t('desktop.nav.thisMac')}</strong>
                <span>{t('desktop.nav.localWorkspace')}</span>
              </span>
              <Show when={props.activeHostId === 'local'}>
                <Icon name="check" size="xs" />
              </Show>
            </button>
            <For each={props.remoteHosts}>
              {(host) => (
                <button
                  type="button"
                  class="nav-link host-option"
                  aria-current={props.activeHostId === host.hostId ? 'true' : undefined}
                  onClick={() => pickHost(host.hostId)}
                >
                  <ConnectionDot status={resolveClientConnectionIndicator(host.connectionState).status} />
                  <span class="host-option-copy">
                    <strong>{host.alias}</strong>
                    <span>
                      {routeTag(host)} · {roleTag(host)}
                    </span>
                  </span>
                  <Show when={host.pendingAttentionCount > 0}>
                    <span class="nav-count">{host.pendingAttentionCount}</span>
                  </Show>
                  <Show when={props.activeHostId === host.hostId}>
                    <Icon name="check" size="xs" />
                  </Show>
                </button>
              )}
            </For>
            <div class="host-switcher-divider" role="separator" />
            <button
              type="button"
              class="nav-link"
              onClick={() => {
                hostMenu?.hidePopover();
                props.onConnectRemoteHost?.();
              }}
            >
              <Icon name="plus" size="sm" />
              <span>{t('desktop.nav.connectRemoteComputer')}</span>
            </button>
          </div>
        </div>
      </Show>

      <div class="sidebar-footer">
        <a
          class="icon-button outlined"
          href={href('settings/overview')}
          aria-label={t('desktop.base.settings')}
          title={t('desktop.base.settings')}
          aria-current={props.page === 'settings' ? 'page' : undefined}
          onClick={props.onNavigate}
        >
          <Icon name="settings" />
        </a>
        <button class="sidebar-menu-trigger" type="button" popovertarget="workspace-actions">
          <Icon name="layers" />
          <span>{t('desktop.base.workspaceMenu')}</span>
          <Show
            when={inboxBadge().count}
            fallback={
              <Show when={inboxBadge().dot}>
                <span class="nav-unread-dot" aria-hidden="true" />
              </Show>
            }
          >
            {(count) => (
              <span class="nav-count" aria-label={`${t('desktop.base.inbox')} ${count()}`}>
                {count()}
              </span>
            )}
          </Show>
          <Icon name="down" />
        </button>
        <div ref={menu} class="action-popover workspace-menu" id="workspace-actions" popover="auto">
          <For each={operationsItems}>
            {(item) => (
              <a
                class="nav-link"
                href={href(item.key)}
                aria-current={props.page === item.key ? 'page' : undefined}
                onClick={navigate}
              >
                <Icon name={item.icon} size="sm" />
                <span>{t(`desktop.base.${item.key}`)}</span>
                <Show
                  when={item.key === 'inbox' && inboxBadge().count}
                  fallback={
                    <Show when={item.key === 'inbox' && inboxBadge().dot}>
                      <span class="nav-unread-dot" aria-hidden="true" />
                    </Show>
                  }
                >
                  <span class="nav-count">{inboxBadge().count}</span>
                </Show>
              </a>
            )}
          </For>
          <a class="nav-link" href={href(props.kind)} onClick={navigate}>
            <Icon name={props.kind === 'bots' ? 'chat' : 'checklist'} size="sm" />
            <span>{t(props.kind === 'bots' ? 'desktop.base.allBots' : 'desktop.base.allFlows')}</span>
          </a>
          <Show when={props.desktop && props.onNewWindow}>
            <button
              class="nav-link"
              type="button"
              onClick={() => {
                menu.hidePopover();
                props.onNewWindow?.();
              }}
            >
              <Icon name="split" size="sm" />
              <span>{t('desktop.nav.newWindow')}</span>
            </button>
          </Show>
          <Show when={!props.desktop}>
            <button
              class="nav-link"
              type="button"
              onClick={() => {
                menu.hidePopover();
                props.onToggleExamples();
              }}
            >
              <span class="icon icon--sm">
                <span class={['indicator', { 'indicator-on': props.examples }]} />
              </span>
              <span>{t(props.examples ? 'desktop.base.hideExamples' : 'desktop.base.showExamples')}</span>
            </button>
          </Show>
        </div>
      </div>
    </>
  );
}
