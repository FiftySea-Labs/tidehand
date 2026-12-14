import type { ConnectionIndicatorStatus } from '@tidehand/remote-protocol';
import type { PrincipalAclPolicyView } from '../PrincipalAclDrawer';

export type RelayMode = 'default' | 'custom' | 'lan_only';
export type RelayProxyMode = 'auto' | 'direct' | 'system';
export type PushDeliveryMode = 'auto' | 'official_blind_proxy' | 'disabled';
export type PushNotificationLevel = 'needs_me' | 'all' | 'off';
export type RelayEnvironment = 'production' | 'staging';

export const OFFICIAL_RELAY_URLS: Record<RelayEnvironment, string> = {
  production: 'https://relay.tidehand.app',
  staging: 'https://relay-staging.tidehand.app',
};

export interface RemoteSettingsRecord {
  id: string;
  version: number;
  enabled: boolean;
  keepAwakeWhileConnected: boolean;
  relayMode: RelayMode;
  relayProxyMode?: RelayProxyMode;
  pushDeliveryMode?: PushDeliveryMode;
  pushNotificationLevel?: PushNotificationLevel;
  relayEnv?: RelayEnvironment;
  customRelayUrl?: string;
  customRelaySpkiPin?: string;
  allowOverlayDirect?: boolean;
  allowPublicIpv6Direct?: boolean;
  customDirectEndpoints?: string[];
  allowRemotePrivilegeElevation?: boolean;
  hostName?: string;
  updatedAt: number;
}

export interface RemoteDeviceView {
  id: string;
  version: number;
  name: string;
  reportedModel?: string;
  platform: 'ios' | 'android' | 'macos' | 'windows' | 'linux' | 'unknown';
  clientKind?: 'mobile' | 'desktop';
  principalId: string;
  appVersion?: string;
  publicKey: string;
  authEpoch: number;
  status: 'active' | 'disabled' | 'revoked';
  relaySyncStatus?: 'synced' | 'pending' | 'needs_client_update' | 'legacy_repair_needed';
  pairedAt: number;
  lastSeenAt?: number;
}

export interface PendingPairingView {
  requestId: string;
  source: 'relay' | 'lan';
  sourceMethod?: 'qr' | 'short_code';
  deviceId: string;
  deviceName: string;
  platform: string;
  verifyCode: string;
  replacesExisting: boolean;
  createdAt: number;
  expiresAt: number;
}

export interface RemoteDesktopState {
  settings: RemoteSettingsRecord;
  identity: {
    hostId: string;
    fingerprint: string;
    hostName: string;
  };
  lan: {
    listening: boolean;
    dualStackIpv6?: boolean;
    port?: number;
    addresses: string[];
    lanHint?: string;
  };
  overlay?: {
    enabled: boolean;
    tailscaleDetected: boolean;
    tailscaleDnsName?: string;
    easyTierDetected?: boolean;
    publicIpv6Enabled?: boolean;
    publicIpv6Endpoints?: string[];
    endpoints: string[];
    customEndpoints: string[];
  };
  relay: {
    mode: RelayMode;
    proxyMode?: RelayProxyMode;
    env: RelayEnvironment;
    testEntryEnabled: boolean;
    url: string;
    spkiPin?: string;
    pinShortCode?: string;
    hasRegisterSecret?: boolean;
    status: 'stopped' | 'connecting' | 'online' | 'error';
    errorCode?: string;
    diagnostics?: {
      suspectedProxyCut: boolean;
      proxyTunDetected: boolean;
      periodicCutIntervalSec?: number;
      recentUnexpectedDrops: number;
      recentHandshakeTimeouts: number;
      lastDropAt?: number;
      lastDropUptimeSec?: number;
      lastDropCode?: number;
    };
    migrationBridge?: {
      active: true;
      targetRevision: number;
      remainingDeviceCount: number;
      expiresAt: number;
    };
    localRelay?: {
      running: boolean;
      port?: number;
      httpUrl?: string;
      wsUrl?: string;
    };
  };
  keepAwakeActive: boolean;
  activeConnections: Array<{ deviceId: string; route: 'lan' | 'overlay' | 'relay' }>;
  pendingPairings: PendingPairingView[];
  devices: RemoteDeviceView[];
  principals: PrincipalAclPolicyView[];
}

export interface PairingRoleDraft {
  role: 'owner' | 'family' | 'viewer';
  targetPrincipalId: string; // existing member id or '__new__'
  newMemberName: string;
  grantedBotIds: string[];
}

export interface ActiveQrModal {
  codeId: string;
  pairUri: string;
  shortCode?: string;
  shortCodeScope?: 'official' | 'custom' | 'lan_only';
  shortCodeEndpointHint?: string;
  qrSvg: string;
  expiresAt: number;
  openedAt: number;
  initialPendingIds: string[];
}

export interface PendingPinConfirmation {
  url: string;
  spkiPin: string;
  shortFingerprint: string;
  registrationSecretRequired: boolean;
}

export interface FeedbackMessage {
  ok: boolean;
  text: string;
}

export interface RemoteAuditRow {
  id: string;
  ts: number;
  deviceId: string;
  deviceName: string;
  route?: 'lan' | 'overlay' | 'relay';
  event: string;
  action?: string;
  summary: string;
  outcome: 'ok' | 'denied' | 'error';
}

export function formatCountdown(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function chipClassForConnection(status: ConnectionIndicatorStatus): string {
  switch (status) {
    case 'lan':
      return 'passed';
    case 'relay':
      return 'info';
    case 'connecting':
      return 'warn';
    default:
      return '';
  }
}
