import { formatRelayPinShortCode, isValidRelaySpkiPin, type RelayEnvironment } from '@tidehand/remote-protocol';
import type { RelayServerHandle } from '@tidehand/remote-relay';
import type { RemoteAclStore } from '../acl';
import type { PushDeliveryMode, RemoteDeviceStore, RemoteSettingsRecord } from '../devices';
import type { HostIdentity, SecretVault } from '../identity';
import { listLocalLanIpv4, type HostLanServer } from '../lan-server';
import type { OverlayDirectDiscovery } from '../overlay-network';
import type { HostPendingPairing } from '../pairing';
import type { RelayProxyDiagnostics } from '../proxy-diagnostics';
import type { HostRelayClient } from '../relay-client';
import { relayRegisterSecretVaultKey } from '../relay-host-token';
import type { RelayMigrationBridgeStatus } from '../relay-migration';
import type { PowerBlocker, PushDeliveryTarget, RemoteActiveConnection, RemoteDesktopState } from './types';

export interface PowerBlockerControllerDeps {
  powerBlocker?: PowerBlocker;
  devices: RemoteDeviceStore;
  isActive: () => boolean;
  getActiveConnectionsCount: () => number;
  hasActiveRuns?: () => boolean;
}

/**
 * Manages Electron `powerSaveBlocker('prevent-app-suspension')` lifecycle while
 * remote clients are connected or runs are active.
 */
export function createPowerBlockerController(deps: PowerBlockerControllerDeps) {
  let powerBlockerId: number | undefined;

  function isKeepAwakeActive(): boolean {
    if (powerBlockerId === undefined || !deps.powerBlocker) return false;
    return deps.powerBlocker.isStarted(powerBlockerId);
  }

  function release(): void {
    if (powerBlockerId === undefined || !deps.powerBlocker) return;
    if (deps.powerBlocker.isStarted(powerBlockerId)) {
      deps.powerBlocker.stop(powerBlockerId);
    }
    powerBlockerId = undefined;
  }

  function reconcile(): void {
    if (!deps.powerBlocker) return;
    const settings = deps.devices.getSettings();
    const shouldHold =
      deps.isActive() &&
      settings.enabled &&
      settings.keepAwakeWhileConnected &&
      (deps.getActiveConnectionsCount() > 0 || (deps.hasActiveRuns?.() ?? false));

    if (shouldHold) {
      if (powerBlockerId === undefined || !deps.powerBlocker.isStarted(powerBlockerId)) {
        powerBlockerId = deps.powerBlocker.start('prevent-app-suspension');
      }
    } else {
      release();
    }
  }

  return {
    isKeepAwakeActive,
    release,
    reconcile,
  };
}

export interface BuildRemoteDesktopStateDeps {
  devices: RemoteDeviceStore;
  aclStore: RemoteAclStore;
  secrets?: SecretVault;
  getIdentity: () => Promise<HostIdentity>;
  lanServer?: HostLanServer;
  relayClient?: HostRelayClient;
  localRelay?: RelayServerHandle;
  relayErrorCode?: string;
  overlayDiscovery: OverlayDirectDiscovery;
  relayDiagnostics: RelayProxyDiagnostics;
  migrationBridge?: RelayMigrationBridgeStatus;
  testEntryEnabled: boolean;
  activeConnections: RemoteActiveConnection[];
  pendingPairings: HostPendingPairing[];
  keepAwakeActive: boolean;
  resolveEffectiveRelayEnv: (settings: RemoteSettingsRecord) => RelayEnvironment;
  resolveRelayHttpUrl: (settings: RemoteSettingsRecord) => string;
}

/** Projects the full desktop Remote Access settings and live connectivity snapshot. */
export async function buildRemoteDesktopState(deps: BuildRemoteDesktopStateDeps): Promise<RemoteDesktopState> {
  const settings = deps.devices.getSettings();
  const identity = await deps.getIdentity();
  const active = deps.activeConnections;
  const activeSet = new Set(active.map((entry) => entry.deviceId));
  const sortedDevices = deps.devices.listDevices().sort((a, b) => {
    const aOnline = activeSet.has(a.id) ? 1 : 0;
    const bOnline = activeSet.has(b.id) ? 1 : 0;
    if (aOnline !== bOnline) return bOnline - aOnline;
    return (b.lastSeenAt ?? b.pairedAt) - (a.lastSeenAt ?? a.pairedAt);
  });

  const overlayEnabled = settings.allowOverlayDirect !== false;
  const publicIpv6Enabled = settings.allowPublicIpv6Direct === true;
  const overlaySnap = deps.overlayDiscovery.getSnapshot({
    port: deps.lanServer?.port,
    customEndpoints: settings.customDirectEndpoints,
    allowPublicIpv6Direct: publicIpv6Enabled,
  });

  const activeRelayHttpUrl = deps.resolveRelayHttpUrl(settings);
  const activeSpkiPin =
    settings.relayMode === 'custom' && settings.customRelaySpkiPin && isValidRelaySpkiPin(settings.customRelaySpkiPin)
      ? settings.customRelaySpkiPin
      : undefined;
  const hasCustomRegisterSecret =
    settings.relayMode === 'custom' && settings.customRelayUrl && deps.secrets
      ? Boolean(
          (await deps.secrets.get(relayRegisterSecretVaultKey(settings.customRelayUrl)).catch(() => undefined))?.trim(),
        )
      : false;

  return {
    settings,
    identity: {
      hostId: identity.hostId,
      fingerprint: identity.fingerprint,
      hostName: settings.hostName || identity.hostName,
    },
    lan: {
      listening: Boolean(deps.lanServer),
      dualStackIpv6: deps.lanServer?.dualStackIpv6 ?? false,
      port: deps.lanServer?.port,
      addresses: deps.lanServer ? listLocalLanIpv4() : [],
      lanHint: deps.lanServer?.lanHint,
    },
    overlay: {
      enabled: overlayEnabled,
      tailscaleDetected: overlaySnap.tailscaleDetected,
      ...(overlaySnap.tailscaleDnsName ? { tailscaleDnsName: overlaySnap.tailscaleDnsName } : {}),
      easyTierDetected: overlaySnap.easyTierDetected,
      publicIpv6Enabled,
      publicIpv6Endpoints: overlayEnabled && publicIpv6Enabled ? overlaySnap.publicIpv6Endpoints : [],
      endpoints: overlayEnabled ? overlaySnap.endpoints : [],
      customEndpoints: overlaySnap.customEndpoints,
    },
    relay: {
      mode: settings.relayMode,
      proxyMode: settings.relayProxyMode ?? 'auto',
      env: deps.resolveEffectiveRelayEnv(settings),
      testEntryEnabled: deps.testEntryEnabled,
      url: activeRelayHttpUrl,
      ...(activeSpkiPin ? { spkiPin: activeSpkiPin, pinShortCode: formatRelayPinShortCode(activeSpkiPin) } : {}),
      hasRegisterSecret: hasCustomRegisterSecret,
      status: deps.relayClient?.status ?? 'stopped',
      ...(deps.relayErrorCode ? { errorCode: deps.relayErrorCode } : {}),
      diagnostics: deps.relayDiagnostics.getSummary(),
      ...(deps.migrationBridge ? { migrationBridge: deps.migrationBridge } : {}),
      localRelay: {
        running: Boolean(deps.localRelay),
        port: deps.localRelay?.port,
        httpUrl: deps.localRelay?.httpUrl,
        wsUrl: deps.localRelay?.wsUrl,
      },
    },
    keepAwakeActive: deps.keepAwakeActive,
    activeConnections: active,
    pendingPairings: deps.pendingPairings,
    devices: sortedDevices,
    principals: deps.aclStore.listPrincipals(),
  };
}

export interface ResolvePushDeliveryTargetDeps {
  settings: RemoteSettingsRecord;
  resolveBlindPushEndpointUrl: (settings: RemoteSettingsRecord) => string;
  resolveRelayHttpUrl: (settings: RemoteSettingsRecord) => string;
  resolveRelayHostToken: (httpUrl: string) => Promise<string | undefined>;
}

/** Resolves the active push delivery transport respecting LAN-only and blind-proxy boundaries. */
export async function resolveRemotePushDeliveryTarget(
  deps: ResolvePushDeliveryTargetDeps,
): Promise<PushDeliveryTarget> {
  const { settings } = deps;
  if (!settings.enabled) {
    return { mode: 'disabled' };
  }
  const pushMode: PushDeliveryMode = settings.pushDeliveryMode ?? 'auto';
  if (pushMode === 'disabled') {
    return { mode: 'disabled' };
  }
  if (settings.relayMode === 'lan_only') {
    // Default ('auto') in lan_only / direct-only mode makes strictly zero official requests (M17).
    // Explicit opt-in ('official_blind_proxy') allows encrypted offline push without a relay.
    if (pushMode === 'official_blind_proxy') {
      return { mode: 'blind_proxy', endpointUrl: deps.resolveBlindPushEndpointUrl(settings) };
    }
    return { mode: 'disabled' };
  }
  if (settings.relayMode === 'custom') {
    return { mode: 'blind_proxy', endpointUrl: deps.resolveBlindPushEndpointUrl(settings) };
  }
  if (pushMode === 'official_blind_proxy') {
    return { mode: 'blind_proxy', endpointUrl: deps.resolveBlindPushEndpointUrl(settings) };
  }
  const httpUrl = deps.resolveRelayHttpUrl(settings);
  const hostToken = await deps.resolveRelayHostToken(httpUrl).catch(() => undefined);
  return { mode: 'relay', httpUrl, ...(hostToken ? { hostToken } : {}) };
}
