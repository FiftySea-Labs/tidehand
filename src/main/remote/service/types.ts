import {
  RemoteProtocolError,
  validateRelayBaseUrl,
  type RelayEnvironment,
  type WebhookEndpointSyncEntry,
} from '@tidehand/remote-protocol';
import { HostError, type Data, type Store } from '../../../shared/host';
import type { PrincipalAclPolicy, RemoteAclStore } from '../acl';
import type { RemoteAuditStore } from '../audit';
import type { RelayMode, RelayProxyMode, RemoteDevicePublicView, RemoteSettingsRecord } from '../devices';
import type { RemoteGateway } from '../gateway';
import type { HostIdentity, SecretVault } from '../identity';
import type { OverlayDirectDiscovery } from '../overlay-network';
import type { HostPendingPairing } from '../pairing';
import type { RelayDiagnosticsSummary, RelayProxyDiagnostics } from '../proxy-diagnostics';
import type { RemotePushService } from '../push';
import type { RelayMigrationBridgeStatus } from '../relay-migration';

export const DEFAULT_RELAY_HTTP_URL = 'https://relay.tidehand.app';

export interface PowerBlocker {
  start(type: 'prevent-app-suspension'): number;
  stop(id: number): void;
  isStarted(id: number): boolean;
}

export interface RemoteActiveConnection {
  deviceId: string;
  route: 'lan' | 'overlay' | 'relay';
}

export type PushDeliveryTarget =
  | { mode: 'disabled' }
  | { mode: 'relay'; httpUrl: string; hostToken?: string }
  | { mode: 'blind_proxy'; endpointUrl: string };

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
  overlay: {
    enabled: boolean;
    tailscaleDetected: boolean;
    tailscaleDnsName?: string;
    easyTierDetected: boolean;
    publicIpv6Enabled: boolean;
    publicIpv6Endpoints: string[];
    endpoints: string[];
    customEndpoints: string[];
  };
  relay: {
    mode: RelayMode;
    proxyMode: RelayProxyMode;
    env: RelayEnvironment;
    testEntryEnabled: boolean;
    url: string;
    spkiPin?: string;
    pinShortCode?: string;
    hasRegisterSecret?: boolean;
    status: 'stopped' | 'connecting' | 'online' | 'error';
    errorCode?: string;
    diagnostics: RelayDiagnosticsSummary;
    migrationBridge?: RelayMigrationBridgeStatus;
    localRelay?: {
      running: boolean;
      port?: number;
      httpUrl?: string;
      wsUrl?: string;
    };
  };
  keepAwakeActive: boolean;
  activeConnections: RemoteActiveConnection[];
  pendingPairings: HostPendingPairing[];
  devices: RemoteDevicePublicView[];
  principals: PrincipalAclPolicy[];
}

export interface RemoteServiceOptions {
  store: Store;
  secrets?: SecretVault;
  getIdentity: () => Promise<HostIdentity>;
  gateway: RemoteGateway;
  aclStore?: RemoteAclStore;
  pushService?: RemotePushService;
  audit?: RemoteAuditStore;
  powerBlocker?: PowerBlocker;
  hasActiveRuns?: () => boolean;
  dispatchWebhook?: (input: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>;
  listPublicWebhookEndpoints?: () => WebhookEndpointSyncEntry[];
  onWebhookQuotaNotice?: (quota: { dailyUsed: number; dailyLimit: number; resetAt: number }) => void;
  onChange?: () => void;
  lanHost?: string;
  lanPort?: number;
  advertiseMdns?: boolean;
  /** Trust `X-Forwarded-For` / `X-Forwarded-Proto` from trusted reverse proxies (loopback by default). */
  trustProxy?: boolean;
  /** Optional list of trusted reverse-proxy IPs/CIDRs (only applied when `trustProxy` is true). */
  trustedProxyCidrs?: readonly string[];
  localRelayDataDir?: string;
  /** Exposes the Production <-> Staging environment switcher in test/dev builds only. */
  testEntryEnabled?: boolean;
  /** Optional official relay URL overrides used by automated tests. */
  officialRelayUrls?: Readonly<Record<RelayEnvironment, string>>;
  /** Optional official blind push proxy base URL overrides used by automated tests. */
  officialPushProxyUrls?: Readonly<Record<RelayEnvironment, string>>;
  /** Optional override for the default relay base URL (e.g. from TIDEHAND_DEFAULT_RELAY_URL or TIDEHAND_RELAY_URL). */
  defaultRelayUrl?: string;
  /** Optional pre-provisioned relay configuration (skips /v1/hosts/register). */
  relayConfig?: {
    httpUrl: string;
    wsUrl: string;
    hostToken: string;
  };
  /** Optional injected overlay network discovery (Tailscale / WireGuard / ZeroTier) for deterministic testing. */
  overlayDiscovery?: OverlayDirectDiscovery;
  /** Optional injected relay proxy disconnect diagnostics tracker for deterministic testing. */
  relayDiagnostics?: RelayProxyDiagnostics;
  /** Optional custom system proxy resolver (e.g. Electron `session.defaultSession.resolveProxy`). */
  resolveSystemProxy?: (url: string) => Promise<string | undefined>;
  /** Optional seamless relay migration timing overrides for deterministic testing. */
  relayMigrationAckBarrierMs?: number;
  relayMigrationBridgeTtlMs?: number;
  relayPreWarmTimeoutMs?: number;
  now?: () => number;
}

export function redactRelayOrigin(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '<invalid-relay-url>';
  }
}

export function normalizeRelayUrl(raw: string): string {
  try {
    return validateRelayBaseUrl(raw);
  } catch (err) {
    if (err instanceof RemoteProtocolError) {
      throw new HostError('INVALID_RELAY_URL');
    }
    throw new HostError('INVALID_RELAY_URL');
  }
}

export function toWsUrl(httpUrl: string): string {
  const parsed = new URL(httpUrl);
  parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  parsed.pathname = '/v1/ws';
  parsed.search = '';
  return parsed.toString();
}

export function readOptionalVersion(input: Data): number | undefined {
  return typeof input.expectedVersion === 'number' && Number.isInteger(input.expectedVersion)
    ? input.expectedVersion
    : undefined;
}
