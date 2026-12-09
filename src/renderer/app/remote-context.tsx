import {
  canElevatePrivilegeForHost,
  canEnableWorkspaceSkillTrustForHost,
  canManageWorkspaceSkillTrustForHost,
} from './remote-privilege-gates';
import { createContext, createSignal, onCleanup, Show, useContext, type ParentProps } from 'solid-js';
import type { RemoteHostPublicEntry } from '../features/remote/remote-clients-types';
import { usePreferences } from '../i18n/preferences';
import { Icon } from '../ui/icons';

export interface RemoteContextValue {
  isRemote: () => boolean;
  activeHost: () => RemoteHostPublicEntry | undefined;
  hostAlias: () => string;
  canManage: () => boolean;
  canElevatePrivilege: () => boolean;
  canManageWorkspaceSkillTrust: () => boolean;
  canEnableWorkspaceSkillTrust: () => boolean;
  switchToLocal: () => Promise<void>;
  notifyRemoteReadOnly: (reason?: string) => void;
  notifyPrivilegeElevationUnavailable: () => void;
}

const DEFAULT_REMOTE_CONTEXT: RemoteContextValue = {
  isRemote: () => false,
  activeHost: () => undefined,
  hostAlias: () => '',
  canManage: () => true,
  canElevatePrivilege: () => true,
  canManageWorkspaceSkillTrust: () => true,
  canEnableWorkspaceSkillTrust: () => true,
  switchToLocal: async () => {},
  notifyRemoteReadOnly: () => {},
  notifyPrivilegeElevationUnavailable: () => {},
};

const RemoteContext = createContext<RemoteContextValue>(DEFAULT_REMOTE_CONTEXT);

export function RemoteContextProvider(
  props: ParentProps<{
    activeHost: () => RemoteHostPublicEntry | undefined;
    canManage: () => boolean;
    onSwitchToLocal: () => Promise<void>;
  }>,
) {
  const { t } = usePreferences();
  const [toastMessage, setToastMessage] = createSignal<string>();
  let toastTimer: ReturnType<typeof setTimeout> | undefined;

  onCleanup(() => {
    if (toastTimer) clearTimeout(toastTimer);
  });

  function notifyRemoteReadOnly(reason?: string) {
    const text = reason?.trim() || t('desktop.nav.notEditableOverRelayRemote');
    setToastMessage(text);
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastTimer = undefined;
      setToastMessage(undefined);
    }, 2_800);
  }

  const value: RemoteContextValue = {
    isRemote: () => Boolean(props.activeHost()),
    activeHost: props.activeHost,
    hostAlias: () => props.activeHost()?.alias ?? '',
    canManage: props.canManage,
    canElevatePrivilege: () => canElevatePrivilegeForHost(props.activeHost(), props.canManage()),
    canManageWorkspaceSkillTrust: () => canManageWorkspaceSkillTrustForHost(props.activeHost(), props.canManage()),
    canEnableWorkspaceSkillTrust: () => canEnableWorkspaceSkillTrustForHost(props.activeHost(), props.canManage()),
    switchToLocal: props.onSwitchToLocal,
    notifyRemoteReadOnly,
    notifyPrivilegeElevationUnavailable: () => {
      const host = props.activeHost();
      if (!props.canManage() || host?.effectiveAcl?.allowRemotePrivilegeElevation === false) {
        notifyRemoteReadOnly(t('desktop.execution.elevatingPermissionPolicyCanOnly'));
        return;
      }
      notifyRemoteReadOnly(t('desktop.execution.upgradeHostToElevatePrivilege'));
    },
  };

  return (
    <RemoteContext value={value}>
      {props.children}
      <Show when={toastMessage()}>
        {(msg) => (
          <div class="remote-locked-toast" role="status" aria-live="polite" data-testid="remote-locked-toast">
            <Icon name="shield" />
            <span>{msg()}</span>
          </div>
        )}
      </Show>
    </RemoteContext>
  );
}

export function useRemoteContext(): RemoteContextValue {
  return useContext(RemoteContext);
}

/**
 * Intercepts click/submit interactions on controls that are unavailable over
 * remote/relay connections, preventing the underlying handler and surfacing
 * a calm hint toast instead of triggering a raw host error.
 */
export function guardRemoteClick(event: Event, remote: RemoteContextValue, reason?: string): boolean {
  if (!remote.isRemote()) return false;
  event.preventDefault();
  event.stopPropagation();
  remote.notifyRemoteReadOnly(reason);
  return true;
}

/**
 * Wraps any settings section, toolbar, or row that cannot be modified over a
 * remote/relay session. Visually dims its contents and captures pointer/keyboard
 * activation in native capture phase so inner controls never trigger host errors,
 * instead displaying a calm remote read-only hint toast.
 */
export function RemoteLockBox(
  props: ParentProps<{
    locked?: boolean;
    reason?: string;
    class?: string;
    inline?: boolean;
  }>,
) {
  const remote = useRemoteContext();
  const isLocked = () => (props.locked !== undefined ? props.locked : remote.isRemote());
  let containerRef: HTMLDivElement | undefined;

  const intercept = (event: Event) => {
    if (!isLocked()) return;
    if (event.type === 'keydown') {
      const key = (event as KeyboardEvent).key;
      if (key !== 'Enter' && key !== ' ') return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    if (event.type === 'click' || event.type === 'keydown') {
      remote.notifyRemoteReadOnly(props.reason);
    }
  };

  const detachCapture = (el: HTMLDivElement | undefined) => {
    if (!el) return;
    el.removeEventListener('click', intercept, true);
    el.removeEventListener('mousedown', intercept, true);
    el.removeEventListener('keydown', intercept, true);
  };

  onCleanup(() => {
    detachCapture(containerRef);
    containerRef = undefined;
  });

  const attachCapture = (el: HTMLDivElement) => {
    if (containerRef && containerRef !== el) {
      detachCapture(containerRef);
    }
    containerRef = el;
    el.addEventListener('click', intercept, true);
    el.addEventListener('mousedown', intercept, true);
    el.addEventListener('keydown', intercept, true);
  };

  return (
    <div
      ref={attachCapture}
      class={[props.class, { 'remote-locked-panel': isLocked() }]}
      style={props.inline ? { display: 'inline-flex', 'align-items': 'center', gap: 'inherit' } : undefined}
      aria-disabled={isLocked() ? 'true' : undefined}
      data-remote-locked={isLocked() ? 'true' : undefined}
      title={isLocked() ? (props.reason ?? undefined) : undefined}
    >
      {props.children}
    </div>
  );
}
