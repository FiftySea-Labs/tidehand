import { resolveClientConnectionIndicator } from '@tidehand/remote-protocol';
import { For, Show } from 'solid-js';
import type { RemoteHostPublicEntry } from '../features/remote/remote-clients-types';
import { usePreferences } from '../i18n/preferences';
import { ConnectionDot, connectionStatusLabel } from '../ui/ConnectionDot';
import { Icon } from '../ui/icons';

/**
 * Foreground-only TideHand Clasp Tide geometric vector mark.
 * Shared by the single-host sidebar emblem and the compact local-host switcher trigger.
 */
export function ClaspTideMark(props: { class?: string }) {
  return (
    <svg class={props.class ?? 'brand-emblem-mark'} viewBox="220 220 584 584" fill="none" aria-hidden="true">
      <path
        class="brand-emblem-arm-accent"
        d="M 272 592 L 272 432 A 160 160 0 0 1 592 432 L 592 592"
        stroke-width="84"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
      <path
        class="brand-emblem-arm-ink"
        d="M 752 432 L 752 592 A 160 160 0 0 1 432 592 L 432 432"
        stroke-width="84"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  );
}

/**
 * Resolves the visible DOM trigger ID for the `switchHost` (`Mod+Shift+H`)
 * shortcut across expanded, collapsed-remote, and collapsed-local states.
 */
export function resolveHostSwitcherTriggerId(state: {
  sidebarHidden: boolean;
  hasActiveRemoteHost: boolean;
}): 'host-switcher-trigger' | 'collapsed-host-switcher-trigger' | undefined {
  if (!state.sidebarHidden) return 'host-switcher-trigger';
  if (state.hasActiveRemoteHost) return 'collapsed-host-switcher-trigger';
  return undefined;
}

/**
 * Top-level Desktop multi-host scope switcher rendered either in the top-left
 * sidebar header (replacing the static brand emblem when remote hosts exist) or
 * as a compact floating remote-host chip beside the collapsed sidebar toggle.
 */
export function HostSwitcher(props: {
  variant: 'sidebar-header' | 'collapsed-chip';
  activeHostId: string | 'local';
  remoteHosts: readonly RemoteHostPublicEntry[];
  onSelectHost?: (hostId: string | 'local') => void;
  onConnectRemoteHost?: () => void;
  onNavigate?: () => void;
}) {
  const { t } = usePreferences();
  const isCollapsedChip = () => props.variant === 'collapsed-chip';
  const activeRemoteHost = () =>
    props.activeHostId === 'local' ? undefined : props.remoteHosts.find((h) => h.hostId === props.activeHostId);
  const totalRemotePending = () => props.remoteHosts.reduce((sum, h) => sum + (h.pendingAttentionCount || 0), 0);

  let hostMenu!: HTMLDivElement;

  const triggerId = () => (isCollapsedChip() ? 'collapsed-host-switcher-trigger' : 'host-switcher-trigger');
  const popoverId = () => (isCollapsedChip() ? 'collapsed-host-switcher-popover' : 'host-switcher-popover');

  function pickHost(hostId: string | 'local') {
    hostMenu?.hidePopover?.();
    props.onSelectHost?.(hostId);
    props.onNavigate?.();
  }

  function roleTag(entry: RemoteHostPublicEntry): string {
    const acl = entry.effectiveAcl;
    if (!acl || acl.isOwner || acl.preset === 'owner') return t('desktop.nav.owner');
    if (acl.preset === 'collaborator') return t('desktop.settingsRemote.presetCollaborator');
    if (acl.preset === 'viewer') return t('common.state.readOnly');
    if (acl.preset === 'custom') return t('desktop.settingsGeneral.custom');
    return t('desktop.nav.family');
  }

  function routeTag(entry: RemoteHostPublicEntry): string {
    return connectionStatusLabel(resolveClientConnectionIndicator(entry.connectionState).status);
  }

  const triggerTitle = () => {
    const remote = activeRemoteHost();
    if (remote) {
      return `${remote.alias} · ${routeTag(remote)} · ${t('desktop.nav.switchComputerH')}`;
    }
    const pending = totalRemotePending();
    if (pending > 0) {
      return `${t('desktop.nav.thisMac')} · ${t('desktop.base.inbox')} ${pending} · ${t('desktop.nav.switchComputerH')}`;
    }
    return `${t('desktop.nav.thisMac')} · ${t('desktop.nav.switchComputerH')}`;
  };

  return (
    <Show when={props.remoteHosts.length > 0 && (!isCollapsedChip() || Boolean(activeRemoteHost()))}>
      <div class={isCollapsedChip() ? 'collapsed-host-switcher' : 'sidebar-host-switcher'}>
        <button
          id={triggerId()}
          class={isCollapsedChip() ? 'collapsed-host-chip' : 'host-switcher-trigger'}
          data-testid={isCollapsedChip() ? 'collapsed-host-switcher' : 'sidebar-host-switcher'}
          type="button"
          popovertarget={popoverId()}
          aria-keyshortcuts="Meta+Shift+H Control+Shift+H"
          aria-label={triggerTitle()}
          title={triggerTitle()}
        >
          <Show when={activeRemoteHost()} fallback={<ClaspTideMark class="host-switcher-brand-mark" />}>
            {(entry) => <ConnectionDot status={resolveClientConnectionIndicator(entry().connectionState).status} />}
          </Show>
          <span class="host-switcher-label">{activeRemoteHost()?.alias ?? t('desktop.nav.thisMac')}</span>
          <Show when={!isCollapsedChip() && totalRemotePending() > 0 && props.activeHostId === 'local'}>
            <span class="host-switcher-pending" aria-hidden="true">
              {totalRemotePending() > 99 ? '99+' : totalRemotePending()}
            </span>
            <span class="host-switcher-pending-dot" aria-hidden="true" />
          </Show>
          <Icon name="down" size="xs" />
        </button>

        <div
          ref={hostMenu}
          class="action-popover host-switcher-menu"
          data-anchor={isCollapsedChip() ? 'collapsed' : 'sidebar'}
          id={popoverId()}
          popover="auto"
        >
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
              hostMenu?.hidePopover?.();
              props.onConnectRemoteHost?.();
              props.onNavigate?.();
            }}
          >
            <Icon name="plus" size="sm" />
            <span>{t('desktop.nav.connectRemoteComputer')}</span>
          </button>
        </div>
      </div>
    </Show>
  );
}
