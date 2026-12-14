import { createHash } from 'node:crypto';
import type { HostDeviceLookupResult, RelayEnvironment } from '@tidehand/remote-protocol';
import { HostError, type Item, type Store } from '../../shared/host';
import { OWNER_PRINCIPAL_ID } from './acl';
import type { AccessRevisionTracker } from './peer-access-revision';
import type { RelayProxyMode } from './proxy-agent';

export const REMOTE_SETTINGS_TABLE = 'remote_settings';
export const REMOTE_SETTINGS_ID = 'remote-mobile';
export const REMOTE_DEVICES_TABLE = 'remote_devices';

export type RelayMode = 'default' | 'custom' | 'lan_only';
export type { RelayProxyMode };
export type PushDeliveryMode = 'auto' | 'official_blind_proxy' | 'disabled';
export type PushNotificationLevel = 'needs_me' | 'all' | 'off';
export type RemoteDevicePlatform = 'ios' | 'android' | 'macos' | 'windows' | 'linux' | 'unknown';
export type RemoteClientKind = 'mobile' | 'desktop';

export interface RemoteSettingsRecord extends Item {
  id: string;
  version: number;
  enabled: boolean;
  keepAwakeWhileConnected: boolean;
  relayMode: RelayMode;
  /** Controls whether outbound Relay connections bypass or follow the OS system proxy (`auto` default). */
  relayProxyMode?: RelayProxyMode;
  /** Controls outbound sealed offline push routing, including optional blind proxy in custom-relay mode (M17 §2.3). */
  pushDeliveryMode?: PushDeliveryMode;
  /** Controls which events emit mobile push notifications (`needs_me` default: approval/input/failure; `all` includes completions; `off` mutes). */
  pushNotificationLevel?: PushNotificationLevel;
  /** Test-build only official relay target (`production` | `staging`). Ignored in release builds. */
  relayEnv?: RelayEnvironment;
  customRelayUrl?: string;
  /** Optional 43-char base64url SHA-256(SPKI) pin for self-signed custom IP:port relays. */
  customRelaySpkiPin?: string;
  /** Monotonic positive integer bumped whenever host relay endpoint configuration changes. */
  relayConfigRevision?: number;
  /** Allows owner devices to connect directly over virtual LAN / overlay networks such as Tailscale, EasyTier, or WireGuard (M02 §11). */
  allowOverlayDirect?: boolean;
  /** Opt-in flag allowing owner devices to attempt direct connections over discovered global unicast public IPv6 addresses (default false). */
  allowPublicIpv6Direct?: boolean;
  /** Optional user-configured direct endpoints (e.g. Tailscale Serve `wss://...` or WireGuard `ip:port`, max 8). */
  customDirectEndpoints?: string[];
  /** Controls whether paired Owner devices may elevate BOT/Flow privileges remotely (`true` default). */
  allowRemotePrivilegeElevation?: boolean;
  hostName?: string;
  updatedAt: number;
}

export interface RemoteDeviceRecord extends Item {
  id: string;
  version: number;
  name: string;
  reportedModel?: string;
  platform: RemoteDevicePlatform;
  clientKind?: RemoteClientKind;
  principalId?: string;
  appVersion?: string;
  publicKey: string;
  authEpoch: number;
  status: 'active' | 'disabled' | 'revoked';
  relayTokenHash?: string;
  /** Latest host `relayConfigRevision` confirmed applied by this device via E2EE handshake or migration ACK. */
  syncedRelayRevision?: number;
  /** Non-empty when this device could not auto-migrate to the latest host relay endpoint. */
  relaySyncBlockedReason?: 'PINNED_TRANSPORT_UNAVAILABLE' | 'LEGACY_CLIENT';
  pairedAt: number;
  lastSeenAt?: number;
  revokedAt?: number;
}

export interface RemoteDevicePublicView {
  id: string;
  version: number;
  name: string;
  reportedModel?: string;
  platform: RemoteDevicePlatform;
  clientKind: RemoteClientKind;
  principalId: string;
  appVersion?: string;
  publicKey: string;
  authEpoch: number;
  status: 'active' | 'disabled' | 'revoked';
  relaySyncStatus?: 'synced' | 'pending' | 'needs_client_update' | 'legacy_repair_needed';
  pairedAt: number;
  lastSeenAt?: number;
  revokedAt?: number;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function normalizePlatform(raw: string): RemoteDevicePlatform {
  if (raw === 'ios' || raw === 'android' || raw === 'macos' || raw === 'windows' || raw === 'linux') {
    return raw;
  }
  return 'unknown';
}

function inferClientKind(platform: RemoteDevicePlatform, explicit?: RemoteClientKind): RemoteClientKind {
  if (explicit === 'mobile' || explicit === 'desktop') return explicit;
  return platform === 'macos' || platform === 'windows' || platform === 'linux' ? 'desktop' : 'mobile';
}

function deriveRelaySyncStatus(
  row: RemoteDeviceRecord,
  currentRelayRevision: number,
): RemoteDevicePublicView['relaySyncStatus'] {
  if (row.status !== 'active') return undefined;
  if (row.relaySyncBlockedReason === 'PINNED_TRANSPORT_UNAVAILABLE') return 'needs_client_update';
  if (row.relaySyncBlockedReason === 'LEGACY_CLIENT') return 'legacy_repair_needed';
  if (currentRelayRevision <= 1) return 'synced';
  if (typeof row.syncedRelayRevision === 'number' && row.syncedRelayRevision >= currentRelayRevision) {
    return 'synced';
  }
  return 'pending';
}

function toPublicView(row: RemoteDeviceRecord, currentRelayRevision = 1): RemoteDevicePublicView {
  const { relayTokenHash: _hidden, syncedRelayRevision: _rev, relaySyncBlockedReason: _blocked, ...rest } = row;
  const platform = normalizePlatform(rest.platform);
  const relaySyncStatus = deriveRelaySyncStatus(row, currentRelayRevision);
  return {
    ...rest,
    platform,
    clientKind: inferClientKind(platform, rest.clientKind),
    // Legacy devices paired before M18 default seamlessly to 'owner' (M18 §2.2).
    principalId:
      typeof rest.principalId === 'string' && rest.principalId.trim() ? rest.principalId.trim() : OWNER_PRINCIPAL_ID,
    ...(relaySyncStatus ? { relaySyncStatus } : {}),
  };
}

/**
 * Persistent SQLite-backed store for desktop remote settings and paired mobile
 * devices (M04 / M05 / M06). Stores only SHA-256 hashes of relay tokens.
 */
export function createRemoteDeviceStore(
  store: Store,
  now: () => number = Date.now,
  accessRevisions?: AccessRevisionTracker,
) {
  // In-memory write-throttle cache eliminates per-frame SQLite reads inside `touchDevice()`.
  const lastTouchedAt = new Map<string, number>();

  function getSettings(): RemoteSettingsRecord {
    const stored = store.get<RemoteSettingsRecord>(REMOTE_SETTINGS_TABLE, REMOTE_SETTINGS_ID);
    if (!stored) {
      return {
        id: REMOTE_SETTINGS_ID,
        version: 0,
        enabled: false,
        keepAwakeWhileConnected: false,
        relayMode: 'default',
        relayProxyMode: 'auto',
        pushDeliveryMode: 'auto',
        pushNotificationLevel: 'needs_me',
        allowOverlayDirect: true,
        allowPublicIpv6Direct: false,
        customDirectEndpoints: [],
        allowRemotePrivilegeElevation: true,
        relayConfigRevision: 1,
        updatedAt: 0,
      };
    }
    return {
      ...stored,
      relayProxyMode: stored.relayProxyMode ?? 'auto',
      pushDeliveryMode: stored.pushDeliveryMode ?? 'auto',
      pushNotificationLevel: stored.pushNotificationLevel ?? 'needs_me',
      allowOverlayDirect: stored.allowOverlayDirect ?? true,
      allowPublicIpv6Direct: stored.allowPublicIpv6Direct ?? false,
      customDirectEndpoints: Array.isArray(stored.customDirectEndpoints) ? stored.customDirectEndpoints : [],
      allowRemotePrivilegeElevation: stored.allowRemotePrivilegeElevation ?? true,
      relayConfigRevision:
        typeof stored.relayConfigRevision === 'number' && stored.relayConfigRevision >= 1
          ? stored.relayConfigRevision
          : 1,
    };
  }

  function updateSettings(
    patch: Partial<
      Pick<
        RemoteSettingsRecord,
        | 'enabled'
        | 'keepAwakeWhileConnected'
        | 'relayMode'
        | 'relayProxyMode'
        | 'pushDeliveryMode'
        | 'pushNotificationLevel'
        | 'relayEnv'
        | 'customRelayUrl'
        | 'customRelaySpkiPin'
        | 'relayConfigRevision'
        | 'allowOverlayDirect'
        | 'allowPublicIpv6Direct'
        | 'customDirectEndpoints'
        | 'allowRemotePrivilegeElevation'
        | 'hostName'
      >
    >,
    expectedVersion?: number,
  ): RemoteSettingsRecord {
    return store.transaction(() => {
      const current = getSettings();
      if (expectedVersion !== undefined && current.version !== expectedVersion) {
        throw new HostError('VERSION_CONFLICT');
      }
      const nextRelayMode = patch.relayMode ?? current.relayMode;
      const nextRelayEnv = patch.relayEnv !== undefined ? patch.relayEnv : current.relayEnv;
      const nextCustomUrl = patch.customRelayUrl !== undefined ? patch.customRelayUrl : current.customRelayUrl;
      const nextCustomPin = 'customRelaySpkiPin' in patch ? patch.customRelaySpkiPin : current.customRelaySpkiPin;
      const relayEndpointChanged =
        nextRelayMode !== current.relayMode ||
        (nextRelayEnv ?? 'production') !== (current.relayEnv ?? 'production') ||
        nextCustomUrl !== current.customRelayUrl ||
        nextCustomPin !== current.customRelaySpkiPin;
      const currentRev = current.relayConfigRevision ?? 1;
      const nextRelayConfigRevision =
        patch.relayConfigRevision !== undefined
          ? patch.relayConfigRevision
          : relayEndpointChanged
            ? currentRev + 1
            : currentRev;

      const next: RemoteSettingsRecord = {
        ...current,
        ...patch,
        relayConfigRevision: nextRelayConfigRevision,
        version: current.version + 1,
        updatedAt: now(),
      };
      const saved = store.put<RemoteSettingsRecord>(REMOTE_SETTINGS_TABLE, next);
      // Clear stale pinned-transport block markers when switching to a relay that does not require SPKI pinning.
      const targetUsesSpkiPin = nextRelayMode === 'custom' && Boolean(nextCustomPin);
      if (relayEndpointChanged && !targetUsesSpkiPin) {
        for (const row of store.list<RemoteDeviceRecord>(REMOTE_DEVICES_TABLE)) {
          if (row.status === 'active' && row.relaySyncBlockedReason === 'PINNED_TRANSPORT_UNAVAILABLE') {
            const cleared: RemoteDeviceRecord = { ...row };
            delete cleared.relaySyncBlockedReason;
            store.put<RemoteDeviceRecord>(REMOTE_DEVICES_TABLE, cleared);
          }
        }
      }
      return saved;
    });
  }

  function getDevice(deviceId: string): RemoteDeviceRecord | undefined {
    return store.get<RemoteDeviceRecord>(REMOTE_DEVICES_TABLE, deviceId);
  }

  function listDevices(): RemoteDevicePublicView[] {
    const currentRelayRev = getSettings().relayConfigRevision ?? 1;
    return store
      .list<RemoteDeviceRecord>(REMOTE_DEVICES_TABLE)
      .filter((row) => row.status !== 'revoked')
      .sort((a, b) => (b.lastSeenAt ?? b.pairedAt) - (a.lastSeenAt ?? a.pairedAt))
      .map((row) => toPublicView(row, currentRelayRev));
  }

  function admitDevice(params: {
    deviceId: string;
    name: string;
    platform: string;
    clientKind?: RemoteClientKind;
    principalId?: string;
    reportedModel?: string;
    appVersion?: string;
    publicKey: string;
    relayToken?: string;
  }): RemoteDeviceRecord {
    return store.transaction(() => {
      const existing = getDevice(params.deviceId);
      const platform = normalizePlatform(params.platform);
      const clientKind = inferClientKind(platform, params.clientKind ?? existing?.clientKind);
      const principalId =
        typeof params.principalId === 'string' && params.principalId.trim()
          ? params.principalId.trim()
          : existing?.principalId || OWNER_PRINCIPAL_ID;
      const ts = now();
      const next: RemoteDeviceRecord = {
        id: params.deviceId,
        version: (existing?.version ?? 0) + 1,
        name: params.name.trim().slice(0, 80) || 'Mobile device',
        ...(params.reportedModel ? { reportedModel: params.reportedModel } : {}),
        platform,
        clientKind,
        principalId,
        ...(params.appVersion ? { appVersion: params.appVersion } : {}),
        publicKey: params.publicKey,
        // Increment authEpoch whenever replacing an existing device record to invalidate older certs.
        authEpoch: existing ? existing.authEpoch + 1 : 1,
        status: 'active',
        ...(params.relayToken ? { relayTokenHash: sha256Hex(params.relayToken) } : {}),
        syncedRelayRevision: getSettings().relayConfigRevision ?? 1,
        pairedAt: ts,
        lastSeenAt: ts,
      };
      const saved = store.put<RemoteDeviceRecord>(REMOTE_DEVICES_TABLE, next);
      accessRevisions?.markActive(params.deviceId, 'admitted');
      return saved;
    });
  }

  function assignDevicePrincipal(
    deviceId: string,
    principalId: string,
    expectedVersion?: number,
  ): RemoteDevicePublicView {
    const trimmed = principalId.trim();
    if (!trimmed) throw new HostError('INVALID_INPUT', { field: 'principalId' });
    return store.transaction(() => {
      const row = getDevice(deviceId);
      if (!row || row.status === 'revoked') throw new HostError('DEVICE_NOT_FOUND');
      if (expectedVersion !== undefined && row.version !== expectedVersion) throw new HostError('VERSION_CONFLICT');
      const updated = toPublicView(
        store.put<RemoteDeviceRecord>(REMOTE_DEVICES_TABLE, {
          ...row,
          principalId: trimmed,
          version: row.version + 1,
        }),
        getSettings().relayConfigRevision ?? 1,
      );
      accessRevisions?.bumpPeer(deviceId, 'principal_assigned');
      return updated;
    });
  }

  function renameDevice(deviceId: string, name: string, expectedVersion?: number): RemoteDevicePublicView {
    const trimmed = name.trim().slice(0, 80);
    if (!trimmed) throw new HostError('INVALID_INPUT');
    return store.transaction(() => {
      const row = getDevice(deviceId);
      if (!row || row.status === 'revoked') throw new HostError('DEVICE_NOT_FOUND');
      if (expectedVersion !== undefined && row.version !== expectedVersion) throw new HostError('VERSION_CONFLICT');
      return toPublicView(
        store.put<RemoteDeviceRecord>(REMOTE_DEVICES_TABLE, { ...row, name: trimmed, version: row.version + 1 }),
        getSettings().relayConfigRevision ?? 1,
      );
    });
  }

  function setDeviceEnabled(deviceId: string, enabled: boolean, expectedVersion?: number): RemoteDevicePublicView {
    return store.transaction(() => {
      const row = getDevice(deviceId);
      if (!row || row.status === 'revoked') throw new HostError('DEVICE_NOT_FOUND');
      if (expectedVersion !== undefined && row.version !== expectedVersion) throw new HostError('VERSION_CONFLICT');
      const updated = toPublicView(
        store.put<RemoteDeviceRecord>(REMOTE_DEVICES_TABLE, {
          ...row,
          status: enabled ? 'active' : 'disabled',
          version: row.version + 1,
        }),
        getSettings().relayConfigRevision ?? 1,
      );
      if (enabled) accessRevisions?.markActive(deviceId, 'enabled');
      else accessRevisions?.markDisabled(deviceId, 'disabled');
      return updated;
    });
  }

  function revokeDevice(deviceId: string, expectedVersion?: number): RemoteDevicePublicView {
    return store.transaction(() => {
      const row = getDevice(deviceId);
      if (!row || row.status === 'revoked') throw new HostError('DEVICE_NOT_FOUND');
      if (expectedVersion !== undefined && row.version !== expectedVersion) throw new HostError('VERSION_CONFLICT');
      const updated = toPublicView(
        store.put<RemoteDeviceRecord>(REMOTE_DEVICES_TABLE, {
          ...row,
          status: 'revoked',
          authEpoch: row.authEpoch + 1,
          relayTokenHash: undefined,
          revokedAt: now(),
          version: row.version + 1,
        }),
      );
      accessRevisions?.markRevoked(deviceId, 'revoked');
      return updated;
    });
  }

  function touchDevice(deviceId: string): void {
    const ts = now();
    const cached = lastTouchedAt.get(deviceId);
    if (cached !== undefined && ts - cached < 5_000) return;
    const row = getDevice(deviceId);
    if (!row || row.status !== 'active') {
      lastTouchedAt.delete(deviceId);
      return;
    }
    lastTouchedAt.set(deviceId, ts);
    if (row.lastSeenAt && ts - row.lastSeenAt < 5_000) return;
    store.put<RemoteDeviceRecord>(REMOTE_DEVICES_TABLE, { ...row, lastSeenAt: ts });
  }

  function lookupForHandshake(deviceId: string): HostDeviceLookupResult {
    const row = getDevice(deviceId);
    if (!row) return { status: 'not_found' };
    return { status: row.status, authEpoch: row.authEpoch };
  }

  function listActiveRelayPeers(): Array<{ deviceId: string; tokenHash: string }> {
    return store
      .list<RemoteDeviceRecord>(REMOTE_DEVICES_TABLE)
      .filter(
        (row) => row.status === 'active' && typeof row.relayTokenHash === 'string' && row.relayTokenHash.length === 64,
      )
      .map((row) => ({ deviceId: row.id, tokenHash: row.relayTokenHash! }));
  }

  function markDeviceRelayMigrationStatus(
    deviceId: string,
    update:
      | { status: 'applied'; revision: number }
      | { status: 'blocked'; reason: 'PINNED_TRANSPORT_UNAVAILABLE' | 'LEGACY_CLIENT' },
  ): boolean {
    const row = getDevice(deviceId);
    if (!row || row.status !== 'active') return false;
    if (update.status === 'applied') {
      // Clamp client-reported revision to current host revision so a misbehaving peer
      // cannot skip future migrations by reporting an artificially huge revision number.
      const maxRev = getSettings().relayConfigRevision ?? 1;
      const clampedRev = Math.min(update.revision, maxRev);
      const nextRev = Math.max(row.syncedRelayRevision ?? 0, clampedRev);
      if (row.syncedRelayRevision === nextRev && row.relaySyncBlockedReason === undefined) {
        return false;
      }
      const nextRow: RemoteDeviceRecord = {
        ...row,
        syncedRelayRevision: nextRev,
      };
      delete nextRow.relaySyncBlockedReason;
      store.put<RemoteDeviceRecord>(REMOTE_DEVICES_TABLE, nextRow);
      return true;
    }
    if (row.relaySyncBlockedReason === update.reason) return false;
    store.put<RemoteDeviceRecord>(REMOTE_DEVICES_TABLE, {
      ...row,
      relaySyncBlockedReason: update.reason,
    });
    return true;
  }

  function listUnsyncedActiveDeviceIds(targetRevision: number): string[] {
    return store
      .list<RemoteDeviceRecord>(REMOTE_DEVICES_TABLE)
      .filter(
        (row) =>
          row.status === 'active' &&
          row.relaySyncBlockedReason !== 'PINNED_TRANSPORT_UNAVAILABLE' &&
          row.relaySyncBlockedReason !== 'LEGACY_CLIENT' &&
          (row.syncedRelayRevision ?? 0) < targetRevision,
      )
      .map((row) => row.id);
  }

  return {
    getSettings,
    updateSettings,
    getDevice,
    listDevices,
    listActiveRelayPeers,
    markDeviceRelayMigrationStatus,
    listUnsyncedActiveDeviceIds,
    admitDevice,
    assignDevicePrincipal,
    renameDevice,
    setDeviceEnabled,
    revokeDevice,
    touchDevice,
    lookupForHandshake,
  };
}

export type RemoteDeviceStore = ReturnType<typeof createRemoteDeviceStore>;
