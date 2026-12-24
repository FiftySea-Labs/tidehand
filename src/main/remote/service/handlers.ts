import QRCode from 'qrcode';
import {
  isPairingSafeDirectUrl,
  isRelayEnvironment,
  isValidRelaySpkiPin,
  RELAY_CLOSE_DEVICE_REMOVED,
} from '@tidehand/remote-protocol';
import { startRelayServer, type RelayServerHandle } from '@tidehand/remote-relay';
import { HostError, type Data, type Handler, type Store } from '../../../shared/host';
import {
  detectHighRiskCapabilityElevations,
  listLocalAclTargets,
  OWNER_PRINCIPAL_ID,
  type RemoteAclStore,
  type SavePrincipalInput,
} from '../acl';
import type { RemoteAuditStore } from '../audit';
import type {
  PushDeliveryMode,
  PushNotificationLevel,
  RelayProxyMode,
  RemoteDeviceStore,
  RemoteSettingsRecord,
} from '../devices';
import type { RemoteGateway } from '../gateway';
import type { SecretVault } from '../identity';
import type { HostLanServer } from '../lan-server';
import type { OverlayDirectDiscovery } from '../overlay-network';
import type { createHostPairingCoordinator } from '../pairing';
import { resolveShortCodeScopeMeta } from '../pairing-backend';
import type { RemotePushService } from '../push';
import type { HostRelayClient } from '../relay-client';
import type { createRelayHostTokenResolver } from '../relay-host-token';
import type { createRelayMigrationCoordinator } from '../relay-migration';
import { parseSetDirectAccessPatch } from '../relay-mode-config';
import { probeRelayServer } from '../relay-probe';
import { readOptionalVersion, toWsUrl, type RemoteDesktopState } from './types';

export interface RemoteServiceHandlersDeps {
  store: Store;
  secrets?: SecretVault;
  devices: RemoteDeviceStore;
  aclStore: RemoteAclStore;
  audit: RemoteAuditStore;
  gateway: RemoteGateway;
  pushService?: RemotePushService;
  overlayDiscovery: OverlayDirectDiscovery;
  pairing: ReturnType<typeof createHostPairingCoordinator>;
  hostTokenResolver: ReturnType<typeof createRelayHostTokenResolver>;
  relayMigration: ReturnType<typeof createRelayMigrationCoordinator>;
  testEntryEnabled: boolean;
  localRelayDataDir?: string;
  hasPreconfiguredRelay: boolean;
  resolveSystemProxy?: (url: string) => Promise<string | undefined>;
  now: () => number;
  getState: () => Promise<RemoteDesktopState>;
  notifyChange: () => void;
  startListeners: () => Promise<void>;
  stopListeners: (closeCode?: number, closeReason?: string) => Promise<void>;
  clearRegisterRetryAndResetAttempts: () => void;
  isActive: () => boolean;
  getLanServer: () => HostLanServer | undefined;
  getRelayClient: () => HostRelayClient | undefined;
  closeAndClearRelayClient: (disconnectCode?: number, disconnectReason?: string) => void;
  getLocalRelay: () => RelayServerHandle | undefined;
  setLocalRelay: (handle: RelayServerHandle | undefined) => void;
  stopLocalRelayServer: () => Promise<void>;
  getActiveRelayOrigin: () => string | undefined;
  resolveRelayHttpUrl: (settings: RemoteSettingsRecord) => string;
  createBoundRelayClient: (params: {
    httpUrl: string;
    wsUrl: string;
    hostToken: string;
    spkiPin?: string;
  }) => HostRelayClient;
  adoptRelayClient: (nextClient: HostRelayClient | undefined, nextOrigin?: string) => void;
}

/**
 * Builds the Tier-D desktop IPC handlers for Remote Access settings, pairing,
 * relay/local-relay management, ACL principals, devices, and audit logs.
 */
export function createRemoteServiceHandlers(deps: RemoteServiceHandlersDeps): Record<string, Handler> {
  const {
    store,
    secrets,
    devices,
    aclStore,
    audit,
    gateway,
    pushService,
    overlayDiscovery,
    pairing,
    hostTokenResolver,
    relayMigration,
    testEntryEnabled,
    localRelayDataDir,
    hasPreconfiguredRelay,
    resolveSystemProxy,
    now,
    getState,
    notifyChange,
    startListeners,
    stopListeners,
    clearRegisterRetryAndResetAttempts,
    isActive,
    getLanServer,
    getRelayClient,
    closeAndClearRelayClient,
    getLocalRelay,
    setLocalRelay,
    stopLocalRelayServer,
    getActiveRelayOrigin,
    resolveRelayHttpUrl,
    createBoundRelayClient,
    adoptRelayClient,
  } = deps;

  const relaySwitchDeps = () => ({
    getActiveRelayOrigin,
    getCurrentRelayClient: getRelayClient,
    canCommitSwitch: isActive,
    resolveRelayHttpUrl,
    toWsUrl,
    resolveHostToken: hostTokenResolver.resolve,
    persistHostToken: (url: string, token: string) => hostTokenResolver.persist(url, token),
    getLastRegisterErrorCode: () => hostTokenResolver.lastErrorCode,
    createClient: createBoundRelayClient,
    adoptRelayClient,
    startListenersIfEnabled: () => startListeners(),
  });

  const commitSettings = (patch: Parameters<typeof devices.updateSettings>[0], input: Data) => {
    devices.updateSettings(patch, readOptionalVersion(input));
    notifyChange();
    return getState();
  };

  return {
    'remote.getState': async () => getState(),

    'remote.setEnabled': async (input) => {
      if (typeof input.enabled !== 'boolean') throw new HostError('INVALID_INPUT');
      devices.updateSettings({ enabled: input.enabled }, readOptionalVersion(input));
      if (input.enabled) await startListeners();
      else await stopListeners(1000, 'REMOTE_DISABLED');
      notifyChange();
      return getState();
    },

    'remote.setKeepAwake': async (input) => {
      if (typeof input.enabled !== 'boolean') throw new HostError('INVALID_INPUT');
      return commitSettings({ keepAwakeWhileConnected: input.enabled }, input);
    },

    'remote.setAllowPrivilegeElevation': async (input) => {
      if (typeof input.enabled !== 'boolean') throw new HostError('INVALID_INPUT');
      const state = commitSettings({ allowRemotePrivilegeElevation: input.enabled }, input);
      gateway.notifyAclChanged();
      return state;
    },

    'remote.setHostName': async (input) => {
      const raw = typeof input.hostName === 'string' ? input.hostName.trim().slice(0, 64) : '';
      if (!raw) throw new HostError('INVALID_INPUT');
      return commitSettings({ hostName: raw }, input);
    },

    'remote.setRelayMode': async (input) => {
      await relayMigration.executeSetRelayMode({
        ...relaySwitchDeps(),
        input,
        expectedVersion: readOptionalVersion(input),
        secrets,
        deleteCachedHostToken: (url) => hostTokenResolver.delete(url),
      });
      notifyChange();
      return getState();
    },

    'remote.stopRelayMigrationBridge': async () => {
      relayMigration.stopBridgeNow();
      return getState();
    },

    'remote.setRelayProxyMode': async (input) => {
      const mode = input.relayProxyMode;
      if (mode !== 'auto' && mode !== 'direct' && mode !== 'system') {
        throw new HostError('INVALID_INPUT', { field: 'relayProxyMode' });
      }
      devices.updateSettings({ relayProxyMode: mode as RelayProxyMode }, readOptionalVersion(input));
      clearRegisterRetryAndResetAttempts();
      closeAndClearRelayClient(1000, 'RELAY_PROXY_MODE_CHANGED');
      if (devices.getSettings().enabled) {
        await startListeners();
      }
      notifyChange();
      return getState();
    },

    'remote.setDirectAccess': async (input) => {
      const patch = parseSetDirectAccessPatch(input);
      devices.updateSettings(patch, readOptionalVersion(input));
      if (patch.allowOverlayDirect === true) {
        void overlayDiscovery.refresh(true);
      }
      notifyChange();
      return getState();
    },

    'remote.setPushDeliveryMode': async (input) => {
      const mode = input.pushDeliveryMode;
      if (mode !== 'auto' && mode !== 'official_blind_proxy' && mode !== 'disabled') {
        throw new HostError('INVALID_INPUT', { field: 'pushDeliveryMode' });
      }
      return commitSettings({ pushDeliveryMode: mode as PushDeliveryMode }, input);
    },

    'remote.setPushNotificationLevel': async (input) => {
      const level = input.pushNotificationLevel;
      if (level !== 'needs_me' && level !== 'all' && level !== 'off') {
        throw new HostError('INVALID_INPUT', { field: 'pushNotificationLevel' });
      }
      return commitSettings({ pushNotificationLevel: level as PushNotificationLevel }, input);
    },

    'remote.setRelayEnv': async (input) => {
      if (!testEntryEnabled) {
        throw new HostError('TEST_BUILD_ONLY');
      }
      if (!isRelayEnvironment(input.relayEnv)) {
        throw new HostError('INVALID_INPUT', { field: 'relayEnv' });
      }
      await relayMigration.executeSetRelayEnv({
        ...relaySwitchDeps(),
        relayEnv: input.relayEnv,
        allowMigrationBridge: input.allowMigrationBridge !== false,
        expectedVersion: readOptionalVersion(input),
      });
      notifyChange();
      return getState();
    },

    'remote.probeRelay': (input) =>
      probeRelayServer({
        url: input.url,
        ...(input.spkiPin !== undefined ? { spkiPin: input.spkiPin } : {}),
        ...(input.discoverPin === true ? { discoverPin: true } : {}),
        proxyMode: devices.getSettings().relayProxyMode ?? 'auto',
        resolveSystemProxy,
      }),

    'remote.startLocalRelay': async (input) => {
      const port = typeof input.port === 'number' && Number.isInteger(input.port) && input.port >= 0 ? input.port : 0;
      const bindHost = input.host === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1';
      let currentLocalRelay = getLocalRelay();
      if (!currentLocalRelay) {
        currentLocalRelay = await startRelayServer({
          host: bindHost,
          port,
          dataDir: localRelayDataDir,
          now,
        });
        setLocalRelay(currentLocalRelay);
        if (
          isActive() &&
          devices.getSettings().enabled &&
          devices.getSettings().relayMode === 'default' &&
          !hasPreconfiguredRelay
        ) {
          closeAndClearRelayClient();
          await startListeners();
        }
      }
      notifyChange();
      return {
        running: true,
        port: currentLocalRelay.port,
        httpUrl: currentLocalRelay.httpUrl,
        wsUrl: currentLocalRelay.wsUrl,
      };
    },

    'remote.stopLocalRelay': async () => {
      const stoppedUrl = getLocalRelay()?.httpUrl;
      await stopLocalRelayServer();
      if (stoppedUrl) {
        hostTokenResolver.delete(stoppedUrl);
      }
      if (getRelayClient() && devices.getSettings().relayMode === 'default' && !hasPreconfiguredRelay) {
        closeAndClearRelayClient();
        if (isActive() && devices.getSettings().enabled) {
          await startListeners();
        }
      }
      notifyChange();
      return { running: false };
    },

    'remote.startPairing': async () => {
      const settings = devices.getSettings();
      if (!settings.enabled) throw new HostError('REMOTE_DISABLED');
      if (!getLanServer()) await startListeners();
      const lanServer = getLanServer();
      const primaryDirectUrl =
        settings.allowOverlayDirect !== false
          ? (settings.customDirectEndpoints ?? []).find((ep) => isPairingSafeDirectUrl(ep))
          : undefined;
      const relayHttpUrl = settings.relayMode === 'lan_only' ? '' : resolveRelayHttpUrl(settings);
      const relayPin =
        settings.relayMode === 'custom' &&
        settings.customRelaySpkiPin &&
        isValidRelaySpkiPin(settings.customRelaySpkiPin)
          ? settings.customRelaySpkiPin
          : undefined;
      const started = await pairing.startPairing({
        // Never embed any official relay URL into LAN-only pairing QR codes (M17 §3.1).
        relayUrl: relayHttpUrl,
        ...(relayPin ? { relayPin } : {}),
        lanHint: lanServer?.lanHint,
        ...(primaryDirectUrl ? { directUrl: primaryDirectUrl } : {}),
      });
      const qrSvg = await QRCode.toString(started.pairUri, {
        type: 'svg',
        errorCorrectionLevel: 'M',
        margin: 0,
        color: { dark: '#111111', light: '#ffffff' },
      });
      const shortCodeAvailable = started.relayRegistered || Boolean(lanServer?.lanHint);
      const { shortCodeScope, shortCodeEndpointHint } = resolveShortCodeScopeMeta(
        settings.relayMode,
        relayHttpUrl,
        lanServer?.lanHint,
        started.relayRegistered,
      );
      return {
        codeId: started.codeId,
        pairUri: started.pairUri,
        ...(shortCodeAvailable
          ? {
              shortCode: started.shortCode,
              shortCodeScope,
              ...(shortCodeEndpointHint ? { shortCodeEndpointHint } : {}),
            }
          : {}),
        qrSvg,
        expiresAt: started.expiresAt,
      };
    },

    'remote.cancelPairing': (input) => {
      if (typeof input.codeId !== 'string' || !input.codeId.trim()) throw new HostError('INVALID_INPUT');
      pairing.cancelPairing(input.codeId.trim());
      return { cancelled: true };
    },

    'remote.decidePairing': async (input) => {
      if (typeof input.requestId !== 'string' || typeof input.approve !== 'boolean') {
        throw new HostError('INVALID_INPUT');
      }
      let targetPrincipalId: string | undefined;
      if (input.approve) {
        if (input.newPrincipal && typeof input.newPrincipal === 'object' && !Array.isArray(input.newPrincipal)) {
          const created = aclStore.savePrincipal(input.newPrincipal as unknown as SavePrincipalInput);
          targetPrincipalId = created.id;
        } else if (typeof input.principalId === 'string' && input.principalId.trim()) {
          const requested = input.principalId.trim();
          if (requested !== OWNER_PRINCIPAL_ID && !aclStore.getPrincipal(requested)) {
            throw new HostError('PRINCIPAL_NOT_FOUND');
          }
          targetPrincipalId = requested;
        }
      }
      const decision = await pairing.decidePairing(
        input.requestId,
        input.approve,
        targetPrincipalId ? { principalId: targetPrincipalId } : undefined,
      );
      const dev = devices.getDevice(decision.deviceId);
      audit.record({
        deviceId: decision.deviceId,
        deviceName: dev?.name ?? decision.deviceId,
        event: input.approve ? 'pair.approved' : 'pair.rejected',
        summary: input.approve
          ? `Approved mobile pairing request (principal: ${decision.principalId ?? OWNER_PRINCIPAL_ID})`
          : 'Rejected mobile pairing request',
        outcome: input.approve ? 'ok' : 'denied',
      });
      notifyChange();
      return decision;
    },

    'remote.listPrincipals': () => aclStore.listPrincipals(),

    'remote.savePrincipal': (input) => {
      if (!input || typeof input !== 'object') throw new HostError('INVALID_INPUT');
      const saveInput = input as unknown as SavePrincipalInput;
      const prev =
        typeof saveInput.id === 'string' && saveInput.id.trim()
          ? aclStore.getPrincipal(saveInput.id.trim())
          : undefined;
      const saved = aclStore.savePrincipal(saveInput);
      gateway.notifyAclChanged(saved.id);
      audit.record({
        deviceId: 'host',
        deviceName: 'Mac Host',
        event: 'acl.updated',
        summary: `Updated Host ACL policy for ${saved.displayName} (v${saved.version})`,
        outcome: 'ok',
      });
      for (const elevation of detectHighRiskCapabilityElevations(prev, saved)) {
        audit.record({
          deviceId: 'host',
          deviceName: 'Mac Host',
          event: 'acl.high_risk_granted',
          action: elevation.capability,
          summary: `[Tier ${elevation.tier}] ${elevation.summary} for ${saved.displayName}`,
          outcome: 'ok',
        });
      }
      notifyChange();
      return saved;
    },

    'remote.deletePrincipal': (input) => {
      const rawId =
        typeof input.principalId === 'string' ? input.principalId : typeof input.id === 'string' ? input.id : '';
      const principalId = rawId.trim();
      if (!principalId) throw new HostError('INVALID_INPUT');
      const result = aclStore.deletePrincipal(principalId);
      gateway.notifyAclChanged(principalId);
      audit.record({
        deviceId: 'host',
        deviceName: 'Mac Host',
        event: 'acl.updated',
        summary: `Deleted Host ACL principal ${principalId}`,
        outcome: 'ok',
      });
      notifyChange();
      return result;
    },

    'remote.assignDevicePrincipal': (input) => {
      if (typeof input.deviceId !== 'string' || typeof input.principalId !== 'string') {
        throw new HostError('INVALID_INPUT');
      }
      const principalId = input.principalId.trim();
      if (principalId !== OWNER_PRINCIPAL_ID && !aclStore.getPrincipal(principalId)) {
        throw new HostError('PRINCIPAL_NOT_FOUND');
      }
      const updated = devices.assignDevicePrincipal(input.deviceId, principalId, readOptionalVersion(input));
      gateway.notifyDeviceAclChanged(updated.id);
      audit.record({
        deviceId: updated.id,
        deviceName: updated.name,
        event: 'acl.updated',
        summary: `Assigned device ${updated.name} to principal ${principalId}`,
        outcome: 'ok',
      });
      notifyChange();
      return updated;
    },

    'remote.renameDevice': (input) => {
      if (typeof input.deviceId !== 'string' || typeof input.name !== 'string') {
        throw new HostError('INVALID_INPUT');
      }
      const updated = devices.renameDevice(input.deviceId, input.name, readOptionalVersion(input));
      notifyChange();
      return updated;
    },

    'remote.setDeviceEnabled': (input) => {
      if (typeof input.deviceId !== 'string' || typeof input.enabled !== 'boolean') {
        throw new HostError('INVALID_INPUT');
      }
      const updated = devices.setDeviceEnabled(input.deviceId, input.enabled, readOptionalVersion(input));
      if (!input.enabled) {
        getLanServer()?.disconnectDevice(input.deviceId, 4401, 'DEVICE_DISABLED');
        getRelayClient()?.disconnectDevice(input.deviceId, 4401, 'DEVICE_DISABLED');
        relayMigration.handleDeviceDisabled(input.deviceId);
        gateway.disconnectDevice(input.deviceId);
      }
      audit.record({
        deviceId: updated.id,
        deviceName: updated.name,
        event: input.enabled ? 'device.resumed' : 'device.paused',
        summary: input.enabled ? 'Resumed mobile device access' : 'Paused mobile device access',
        outcome: 'ok',
      });
      notifyChange();
      return updated;
    },

    'remote.revokeDevice': async (input) => {
      if (typeof input.deviceId !== 'string') throw new HostError('INVALID_INPUT');
      const updated = devices.revokeDevice(input.deviceId, readOptionalVersion(input));
      gateway.disconnectDevice(input.deviceId);
      getLanServer()?.disconnectDevice(input.deviceId, RELAY_CLOSE_DEVICE_REMOVED, 'DEVICE_REVOKED');
      const relayClient = getRelayClient();
      if (relayClient) {
        await relayClient.revokeDevice(input.deviceId);
      }
      await relayMigration.handleDeviceRevoked(input.deviceId);
      await pushService?.unregister(input.deviceId).catch(() => {
        // Best-effort push token cleanup on device revocation.
      });
      audit.record({
        deviceId: updated.id,
        deviceName: updated.name,
        event: 'device.revoked',
        summary: 'Revoked mobile device and triggered cache wipe',
        outcome: 'ok',
      });
      notifyChange();
      return updated;
    },

    'remote.disconnectAll': () => {
      getLanServer()?.disconnectAll(1000, 'HOST_DISCONNECT_ALL');
      getRelayClient()?.disconnectAll(1000, 'HOST_DISCONNECT_ALL');
      relayMigration.stopBridgeNow();
      gateway.disconnectAllDevices();
      audit.record({
        deviceId: 'host',
        deviceName: 'Mac Host',
        event: 'session.disconnected',
        summary: 'Disconnected all active mobile sessions',
        outcome: 'ok',
      });
      notifyChange();
      return { disconnected: true };
    },

    'remote.listAuditLogs': (input) => {
      const limit = typeof input.limit === 'number' && Number.isInteger(input.limit) ? input.limit : 50;
      const deviceId = typeof input.deviceId === 'string' ? input.deviceId : undefined;
      return audit.list({ limit, deviceId });
    },

    'remote.listLocalAclTargets': () => listLocalAclTargets(store),
  };
}
