import { resolveClientConnectionIndicator } from '@tidehand/remote-protocol';
import { For, onCleanup, Show } from 'solid-js';
import type { RemoteHostPublicEntry } from '../features/remote/remote-clients-types';
import { usePreferences } from '../i18n/preferences';
import { ConnectionDot, connectionStatusLabel } from '../ui/ConnectionDot';
import { Icon } from '../ui/icons';
import { type RailTooltipContent, useRailTooltip } from '../ui/RailTooltip';
import { resolveRailIconOpticalScale } from './activity-rail-config';
import { formatShortcutDisplay, resolveShortcutChord, useShortcutOverrides } from './shortcuts';

/**
 * Foreground-only TideHand Clasp Tide geometric vector mark.
 * Shared by the single-host rail emblem and the local-host switcher trigger.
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
 * Resolves the visible DOM trigger ID for the `switchHost` (`Mod+Shift+H`) shortcut.
 * Because the primary Activity Rail stays mounted whenever the shell is visible,
 * `#host-switcher-trigger` remains reachable in both expanded and collapsed context-list states.
 */
export function resolveHostSwitcherTriggerId(state: {
  sidebarHidden?: boolean;
  railHidden?: boolean;
  hasActiveRemoteHost?: boolean;
}): 'host-switcher-trigger' | undefined {
  if (state.railHidden) return undefined;
  return 'host-switcher-trigger';
}

/**
 * Top-level Desktop multi-host scope switcher rendered inside the primary Activity Rail
 * (or as a compact header trigger when mounted standalone in tests).
 */
export function HostSwitcher(props: {
  variant: 'rail-icon' | 'sidebar-header';
  activeHostId: string | 'local';
  remoteHosts: readonly RemoteHostPublicEntry[];
  onSelectHost?: (hostId: string | 'local') => void;
  onConnectRemoteHost?: () => void;
  onNavigate?: () => void;
}) {
  const { t } = usePreferences();
  const railTip = useRailTooltip();
  const shortcutOverrides = useShortcutOverrides();
  const isRailIcon = () => props.variant === 'rail-icon';
  const hasRemoteHosts = () => props.remoteHosts.length > 0;
  const activeRemoteHost = () =>
    props.activeHostId === 'local' ? undefined : props.remoteHosts.find((h) => h.hostId === props.activeHostId);
  const totalRemotePending = () => props.remoteHosts.reduce((sum, h) => sum + (h.pendingAttentionCount || 0), 0);

  let hostMenu!: HTMLDivElement;

  const triggerId = 'host-switcher-trigger';
  const popoverId = 'host-switcher-popover';
  const tooltipKey = 'host-switcher';

  onCleanup(() => {
    railTip?.setOverlayOpen(tooltipKey, false);
  });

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

  const switchHostShortcut = () => {
    const chord = resolveShortcutChord('switchHost', shortcutOverrides());
    return chord ? formatShortcutDisplay(chord, t) : undefined;
  };

  const railTooltipContent = (): RailTooltipContent => {
    const remote = activeRemoteHost();
    if (remote) {
      return {
        label: remote.alias,
        meta: routeTag(remote),
        dotTone: resolveClientConnectionIndicator(remote.connectionState).status,
        shortcut: switchHostShortcut(),
      };
    }
    if (!hasRemoteHosts()) {
      return {
        label: t('desktop.base.app'),
        meta: t('desktop.nav.thisMac'),
      };
    }
    const pending = totalRemotePending();
    return {
      label: t('desktop.nav.thisMac'),
      meta: pending > 0 ? `${t('desktop.base.inbox')} ${pending}` : undefined,
      shortcut: switchHostShortcut(),
    };
  };

  const triggerTitle = () => {
    const remote = activeRemoteHost();
    if (remote) {
      return `${remote.alias} · ${routeTag(remote)} · ${t('desktop.nav.switchComputerH')}`;
    }
    if (!hasRemoteHosts()) {
      return `${t('desktop.base.app')} · ${t('desktop.nav.thisMac')}`;
    }
    const pending = totalRemotePending();
    if (pending > 0) {
      return `${t('desktop.nav.thisMac')} · ${t('desktop.base.inbox')} ${pending} · ${t('desktop.nav.switchComputerH')}`;
    }
    return `${t('desktop.nav.thisMac')} · ${t('desktop.nav.switchComputerH')}`;
  };

  return (
    <Show when={isRailIcon() || hasRemoteHosts()}>
      <div class={isRailIcon() ? 'rail-host-switcher' : 'sidebar-host-switcher'}>
        <Show
          when={isRailIcon()}
          fallback={
            <button
              id={triggerId}
              class="host-switcher-trigger"
              data-testid="sidebar-host-switcher"
              type="button"
              popovertarget={popoverId}
              aria-keyshortcuts="Meta+Shift+H Control+Shift+H"
              aria-label={triggerTitle()}
              title={triggerTitle()}
            >
              <Show when={activeRemoteHost()} fallback={<ClaspTideMark class="host-switcher-brand-mark" />}>
                {(entry) => <ConnectionDot status={resolveClientConnectionIndicator(entry().connectionState).status} />}
              </Show>
              <span class="host-switcher-label">{activeRemoteHost()?.alias ?? t('desktop.nav.thisMac')}</span>
              <Show when={totalRemotePending() > 0 && props.activeHostId === 'local'}>
                <span class="host-switcher-pending" aria-hidden="true">
                  {totalRemotePending() > 99 ? '99+' : totalRemotePending()}
                </span>
                <span class="host-switcher-pending-dot" aria-hidden="true" />
              </Show>
              <Icon name="down" size="xs" />
            </button>
          }
        >
          <Show
            when={hasRemoteHosts()}
            fallback={
              <button
                id={triggerId}
                class="rail-item rail-host-btn is-single-host"
                data-testid="rail-brand-emblem"
                data-rail-focusable="true"
                type="button"
                popovertarget={popoverId}
                aria-label={triggerTitle()}
                aria-describedby={railTip?.activeKey() === tooltipKey ? railTip.tooltipId : undefined}
                title={railTip ? undefined : triggerTitle()}
                onPointerEnter={(event) =>
                  railTip?.onTriggerPointerEnter(tooltipKey, event.currentTarget, railTooltipContent, event)
                }
                onPointerLeave={() => railTip?.onTriggerPointerLeave(tooltipKey)}
                onPointerDown={() => railTip?.onTriggerPointerDown()}
                onFocus={(event) => railTip?.onTriggerFocus(tooltipKey, event.currentTarget, railTooltipContent)}
                onBlur={() => railTip?.onTriggerBlur(tooltipKey)}
              >
                <span class="brand-emblem rail-item-glyph" role="img" aria-label={t('desktop.base.app')}>
                  <ClaspTideMark class="brand-emblem-mark" />
                </span>
              </button>
            }
          >
            <button
              id={triggerId}
              class={['rail-item', 'rail-host-btn', { 'is-remote-active': Boolean(activeRemoteHost()) }]}
              data-testid="sidebar-host-switcher"
              data-rail-focusable="true"
              type="button"
              popovertarget={popoverId}
              aria-keyshortcuts="Meta+Shift+H Control+Shift+H"
              aria-label={triggerTitle()}
              aria-describedby={railTip?.activeKey() === tooltipKey ? railTip.tooltipId : undefined}
              title={railTip ? undefined : triggerTitle()}
              onPointerEnter={(event) =>
                railTip?.onTriggerPointerEnter(tooltipKey, event.currentTarget, railTooltipContent, event)
              }
              onPointerLeave={() => railTip?.onTriggerPointerLeave(tooltipKey)}
              onPointerDown={() => railTip?.onTriggerPointerDown()}
              onFocus={(event) => railTip?.onTriggerFocus(tooltipKey, event.currentTarget, railTooltipContent)}
              onBlur={() => railTip?.onTriggerBlur(tooltipKey)}
            >
              <Show
                when={activeRemoteHost()}
                fallback={
                  <>
                    <span class="rail-item-glyph" aria-hidden="true">
                      <ClaspTideMark class="rail-host-brand-mark" />
                    </span>
                    <Show when={totalRemotePending() > 0}>
                      <span class="rail-host-pending-dot" aria-hidden="true" />
                    </Show>
                  </>
                }
              >
                {(entry) => (
                  <>
                    <span class="rail-item-glyph" aria-hidden="true">
                      <span
                        class="rail-item-glyph-scale"
                        style={{ '--rail-glyph-scale': String(resolveRailIconOpticalScale('devices')) }}
                      >
                        <Icon name="devices" size="xl" />
                      </span>
                    </span>
                    <span class="rail-host-status-dot">
                      <ConnectionDot status={resolveClientConnectionIndicator(entry().connectionState).status} />
                    </span>
                  </>
                )}
              </Show>
              <span class="sr-only">{activeRemoteHost()?.alias ?? t('desktop.nav.thisMac')}</span>
            </button>
          </Show>
        </Show>

        <div
          ref={hostMenu}
          class="action-popover host-switcher-menu"
          data-anchor={isRailIcon() ? 'rail' : 'sidebar'}
          id={popoverId}
          popover="auto"
          onToggle={(event) => {
            const nextState = (event as Event & { newState?: string }).newState;
            railTip?.setOverlayOpen(tooltipKey, nextState === 'open');
          }}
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
