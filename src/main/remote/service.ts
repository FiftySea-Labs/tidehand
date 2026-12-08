import { createHash } from 'node:crypto';
import QRCode from 'qrcode';
import {
  decodeStandardBase64,
  evaluateRelayInfoCompatibility,
  isOfficialRelayUrl,
  isPairingSafeDirectUrl,
  isRelayEnvironment,
  normalizeDirectEndpointHint,
  OFFICIAL_PUSH_PROXY_URLS,
  OFFICIAL_RELAY_URLS,
  openWebhookEnvelope,
  parseRetryAfterMs,
  RELAY_CLOSE_DEVICE_REMOVED,
  REMOTE_PROTOCOL_VERSION,
  RemoteProtocolError,
  signHostRegistration,
  validateRelayBaseUrl,
  type DeviceCert,
  type RelayEnvironment,
  type SealedWebhookEnvelope,
  type WebhookEndpointSyncEntry,
  type WebhookSyncReply,
} from '@tidehand/remote-protocol';
import { nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import { startRelayServer, type RelayServerHandle } from '@tidehand/remote-relay';
import { HostError, type Data, type Handler, type Store, type WebhookPublicRelayStatus } from '../../shared/host';
import { createLogger } from '../diagnostics/logger';
import {
  createRemoteAclStore,
  OWNER_PRINCIPAL_ID,
  type PrincipalAclPolicy,
  type RemoteAclStore,
  type SavePrincipalInput,
} from './acl';
import { createRemoteAuditStore, type RemoteAuditStore } from './audit';
import {
  createRemoteDeviceStore,
  type PushDeliveryMode,
  type PushNotificationLevel,
  type RelayMode,
  type RelayProxyMode,
  type RemoteDevicePublicView,
  type RemoteDeviceStore,
  type RemoteSettingsRecord,
} from './devices';
import type { RemoteGateway } from './gateway';
import type { HostIdentity, SecretVault } from './identity';
import { listLocalLanIpv4, startHostLanServer, type HostLanServer } from './lan-server';
import {
  createOverlayDirectDiscovery,
  MAX_CUSTOM_DIRECT_ENDPOINTS,
  type OverlayDirectDiscovery,
} from './overlay-network';
import { createHostPairingCoordinator, type HostPendingPairing } from './pairing';
import {
  createRelayProxyDiagnostics,
  type RelayDiagnosticsSummary,
  type RelayProxyDiagnostics,
} from './proxy-diagnostics';
import type { RemotePushService } from './push';
import { createHostRelayClient, type HostRelayClient } from './relay-client';

export const DEFAULT_RELAY_HTTP_URL = 'https://relay.tidehand.app';
const RELAY_REGISTER_TIMEOUT_MS = 4_000;
const remoteServiceLog = createLogger('remote:service');

function redactRelayOrigin(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '<invalid-relay-url>';
  }
}

function relayHostTokenVaultKey(httpUrl: string): string {
  const hash = createHash('sha256').update(httpUrl, 'utf8').digest('hex').slice(0, 16);
  return `remote-relay-host-token-${hash}`;
}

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
    port?: number;
    addresses: string[];
    lanHint?: string;
  };
  overlay: {
    enabled: boolean;
    tailscaleDetected: boolean;
    tailscaleDnsName?: string;
    endpoints: string[];
    customEndpoints: string[];
  };
  relay: {
    mode: RelayMode;
    proxyMode: RelayProxyMode;
    env: RelayEnvironment;
    testEntryEnabled: boolean;
    url: string;
    status: 'stopped' | 'connecting' | 'online' | 'error';
    errorCode?: string;
    diagnostics: RelayDiagnosticsSummary;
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
  now?: () => number;
}

function normalizeRelayUrl(raw: string): string {
  try {
    return validateRelayBaseUrl(raw);
  } catch (err) {
    if (err instanceof RemoteProtocolError) {
      throw new HostError('INVALID_RELAY_URL');
    }
    throw new HostError('INVALID_RELAY_URL');
  }
}

function toWsUrl(httpUrl: string): string {
  const parsed = new URL(httpUrl);
  parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  parsed.pathname = '/v1/ws';
  parsed.search = '';
  return parsed.toString();
}

function readOptionalVersion(input: Data): number | undefined {
  return typeof input.expectedVersion === 'number' && Number.isInteger(input.expectedVersion)
    ? input.expectedVersion
    : undefined;
}

/**
 * Desktop Remote & Mobile control plane (M06).
 *
 * Owns:
 * - Master kill switch (`enabled`) managing LAN server + outbound Relay client;
 * - Electron `powerSaveBlocker('prevent-app-suspension')` lifecycle (`keepAwakeWhileConnected`);
 * - One-shot QR code pairing SVG generation and owner approval;
 * - Per-device disable, restore, rename, revoke (4410), and disconnect-all actions.
 *
 * Every handler exposed here is Tier D (desktop-only IPC) and never exposed through M01.
 */
export function createRemoteService(options: RemoteServiceOptions) {
  const now = options.now ?? Date.now;
  const devices: RemoteDeviceStore = createRemoteDeviceStore(options.store, now, options.gateway.accessRevisions);
  const aclStore: RemoteAclStore =
    options.aclStore ?? options.gateway.aclStore ?? createRemoteAclStore(options.store, now);
  const audit: RemoteAuditStore = options.audit ?? createRemoteAuditStore(options.store, now);
  const overlayDiscovery: OverlayDirectDiscovery = options.overlayDiscovery ?? createOverlayDirectDiscovery({ now });
  const relayDiagnostics: RelayProxyDiagnostics = options.relayDiagnostics ?? createRelayProxyDiagnostics({ now });

  let lanServer: HostLanServer | undefined;
  let relayClient: HostRelayClient | undefined;
  let localRelay: RelayServerHandle | undefined;
  let relayErrorCode: string | undefined;
  let relaySupportsWebhooks = false;
  let activeRelayOrigin: string | undefined;
  let webhookSyncPromise: Promise<void> | undefined;
  let webhookSyncDirty = false;
  let webhookDrainInFlight = false;
  let webhookQuotaState: {
    dailyUsed?: number;
    dailyLimit?: number;
    dailyResetAt?: number;
    droppedSinceLastDrain?: number;
  } = {};
  let powerBlockerId: number | undefined;
  let registerRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let registerAttempt = 0;
  let paused = false;
  let closed = false;
  const customHostTokens = new Map<string, string>();

  function clearRegisterRetry(): void {
    if (registerRetryTimer) {
      clearTimeout(registerRetryTimer);
      registerRetryTimer = undefined;
    }
  }

  function scheduleRegisterRetry(minDelayMs = 0): void {
    if (closed || paused || registerRetryTimer || relayClient) return;
    const baseMs = Math.max(minDelayMs, Math.min(60_000, 5_000 * 2 ** Math.min(registerAttempt, 4)));
    const jitter = Math.round(baseMs * (0.85 + Math.random() * 0.3));
    registerAttempt++;
    registerRetryTimer = setTimeout(() => {
      registerRetryTimer = undefined;
      if (!closed && !paused && devices.getSettings().enabled && !relayClient) {
        void startListeners()
          .then(() => notifyChange())
          .catch(() => {});
      }
    }, jitter);
    registerRetryTimer.unref?.();
  }

  function notifyChange(): void {
    reconcilePowerBlocker();
    options.onChange?.();
  }

  const pairing = createHostPairingCoordinator({
    getIdentity: options.getIdentity,
    devices,
    now,
    onChange: () => notifyChange(),
    backend: {
      async registerJoinCode(joinCodeHash: string, ttlMs: number) {
        lanServer?.registerLanJoinCode(joinCodeHash, ttlMs);
        if (relayClient && relayClient.status === 'online') {
          await relayClient.registerJoinCode(joinCodeHash, ttlMs).catch(() => {});
        }
      },
      cancelJoinCode(joinCodeHash: string) {
        lanServer?.cancelLanJoinCode(joinCodeHash);
      },
      async sendDecision(
        source: 'relay' | 'lan',
        requestId: string,
        approve: boolean,
        cert?: DeviceCert,
        relayToken?: string,
      ) {
        if (source === 'lan') {
          lanServer?.decideLanPairing(requestId, approve, cert, relayToken);
          // Also register the device's relay token hash on the relay if online so
          // a phone paired over local Wi-Fi can immediately roam onto cellular.
          if (approve && cert && relayToken && relayClient && relayClient.status === 'online') {
            const tokenHash = createHash('sha256').update(relayToken, 'utf8').digest('hex');
            const activeRelay = relayClient;
            await activeRelay.admitPeer(cert.deviceId, tokenHash).catch((err) => {
              remoteServiceLog.warn('Initial relay peer admission failed after LAN pairing; scheduling retry', {
                deviceId: cert.deviceId,
                error: err instanceof Error ? err.message : String(err),
              });
              const retryTimer = setTimeout(() => {
                if (!closed && !paused && relayClient === activeRelay && activeRelay.status === 'online') {
                  void activeRelay.admitPeer(cert.deviceId, tokenHash).catch((retryErr) => {
                    remoteServiceLog.warn('Retry relay peer admission failed', {
                      deviceId: cert.deviceId,
                      error: retryErr instanceof Error ? retryErr.message : String(retryErr),
                    });
                  });
                }
              }, 3_000);
              retryTimer.unref?.();
            });
          }
          return;
        }
        if (relayClient) {
          await relayClient.decidePairing(requestId, approve, cert, relayToken);
        }
      },
    },
  });

  function activeConnections(): RemoteActiveConnection[] {
    const byId = new Map<string, 'lan' | 'overlay' | 'relay'>();
    for (const id of relayClient?.activeDeviceIds() ?? []) byId.set(id, 'relay');
    for (const peer of lanServer?.activePeerRoutes() ?? []) byId.set(peer.deviceId, peer.route);
    return [...byId.entries()].map(([deviceId, route]) => ({ deviceId, route }));
  }

  function isKeepAwakeActive(): boolean {
    if (powerBlockerId === undefined || !options.powerBlocker) return false;
    return options.powerBlocker.isStarted(powerBlockerId);
  }

  function releasePowerBlocker(): void {
    if (powerBlockerId === undefined || !options.powerBlocker) return;
    if (options.powerBlocker.isStarted(powerBlockerId)) {
      options.powerBlocker.stop(powerBlockerId);
    }
    powerBlockerId = undefined;
  }

  function reconcilePowerBlocker(): void {
    if (!options.powerBlocker) return;
    const settings = devices.getSettings();
    const shouldHold =
      !closed &&
      !paused &&
      settings.enabled &&
      settings.keepAwakeWhileConnected &&
      (activeConnections().length > 0 || (options.hasActiveRuns?.() ?? false));

    if (shouldHold) {
      if (powerBlockerId === undefined || !options.powerBlocker.isStarted(powerBlockerId)) {
        powerBlockerId = options.powerBlocker.start('prevent-app-suspension');
      }
    } else {
      releasePowerBlocker();
    }
  }

  const testEntryEnabled = options.testEntryEnabled === true;
  const officialRelayUrls = options.officialRelayUrls ?? OFFICIAL_RELAY_URLS;
  const officialPushProxyUrls = options.officialPushProxyUrls ?? OFFICIAL_PUSH_PROXY_URLS;

  function resolveEffectiveRelayEnv(settings: RemoteSettingsRecord): RelayEnvironment {
    if (testEntryEnabled && isRelayEnvironment(settings.relayEnv)) {
      return settings.relayEnv;
    }
    return 'production';
  }

  function resolveOfficialRelayHttpUrl(env: RelayEnvironment): string {
    return officialRelayUrls[env] ?? DEFAULT_RELAY_HTTP_URL;
  }

  function resolveBlindPushEndpointUrl(settings: RemoteSettingsRecord): string {
    const envOverride = process.env.TIDEHAND_BLIND_PUSH_URL?.trim();
    if (envOverride) {
      const normalized = normalizeRelayUrl(envOverride);
      const parsed = new URL(envOverride);
      return parsed.pathname && parsed.pathname !== '/'
        ? `${normalized}${parsed.pathname}`
        : `${normalized}/v1/push/blind-dispatch`;
    }
    const base = officialPushProxyUrls[resolveEffectiveRelayEnv(settings)] ?? OFFICIAL_PUSH_PROXY_URLS.production;
    return `${base.replace(/\/+$/, '')}/v1/push/blind-dispatch`;
  }

  function resolveRelayHttpUrl(settings: RemoteSettingsRecord): string {
    if (settings.relayMode === 'custom' && settings.customRelayUrl) return settings.customRelayUrl;
    if (localRelay) return localRelay.httpUrl;
    if (options.relayConfig?.httpUrl) return options.relayConfig.httpUrl;
    if (options.defaultRelayUrl?.trim()) {
      try {
        const normalized = normalizeRelayUrl(options.defaultRelayUrl);
        if (testEntryEnabled && isOfficialRelayUrl(normalized)) {
          return resolveOfficialRelayHttpUrl(resolveEffectiveRelayEnv(settings));
        }
        return normalized;
      } catch {
        // Fall through to official relay URL when env override is malformed.
      }
    }
    return resolveOfficialRelayHttpUrl(resolveEffectiveRelayEnv(settings));
  }

  async function resolveRelayHostToken(httpUrl: string): Promise<string | undefined> {
    if (options.relayConfig && options.relayConfig.httpUrl === httpUrl) {
      return options.relayConfig.hostToken;
    }
    if (localRelay && localRelay.httpUrl === httpUrl) {
      const cachedLocal = customHostTokens.get(httpUrl);
      if (cachedLocal) return cachedLocal;
      const identity = await options.getIdentity();
      const registered = localRelay.registerHost(identity.hostId);
      customHostTokens.set(httpUrl, registered.hostToken);
      return registered.hostToken;
    }
    const cached = customHostTokens.get(httpUrl);
    if (cached) return cached;

    const vaultKey = relayHostTokenVaultKey(httpUrl);
    const persisted = await options.secrets?.get(vaultKey).catch(() => undefined);
    if (persisted && persisted.trim()) {
      customHostTokens.set(httpUrl, persisted.trim());
      return persisted.trim();
    }

    const identity = await options.getIdentity();
    const seed = await identity.getSeed();
    let proof: ReturnType<typeof signHostRegistration>;
    try {
      proof = signHostRegistration(nodeCryptoProvider, seed, {
        hostId: identity.hostId,
        hostPubKey: identity.hostPubKeyB64u,
        ts: now(),
      });
    } finally {
      seed.fill(0);
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), RELAY_REGISTER_TIMEOUT_MS);
    timer.unref?.();
    const origin = redactRelayOrigin(httpUrl);
    try {
      const res = await fetch(new URL('/v1/hosts/register', httpUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          hostId: identity.hostId,
          hostPubKey: proof.hostPubKey,
          ts: proof.ts,
          sig: proof.sig,
        }),
        signal: ctrl.signal,
      });
      if (res.status === 429) {
        const retryMs = parseRetryAfterMs(res.headers.get('retry-after'), now());
        remoteServiceLog.warn('Relay host registration rate limited', { origin, retryAfterMs: retryMs });
        if (retryMs !== undefined) scheduleRegisterRetry(retryMs);
        return undefined;
      }
      if (!res.ok) {
        remoteServiceLog.warn('Relay host registration rejected', { origin, status: res.status });
        return undefined;
      }
      const body = (await res.json()) as { hostToken?: string };
      if (typeof body.hostToken === 'string' && body.hostToken) {
        customHostTokens.set(httpUrl, body.hostToken);
        await options.secrets?.set(vaultKey, body.hostToken).catch(() => {});
        remoteServiceLog.info('Registered host with relay', { origin });
        return body.hostToken;
      }
      remoteServiceLog.warn('Relay host registration returned empty hostToken', { origin });
      return undefined;
    } catch (err) {
      remoteServiceLog.warn('Relay host registration request failed', {
        origin,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  function getPublicWebhookRelayStatus(): WebhookPublicRelayStatus {
    const settings = devices.getSettings();
    const localBaseUrl = lanServer?.httpUrl;
    if (!settings.enabled) {
      return {
        relayConnected: false,
        relayMode: 'disabled',
        relaySupportsWebhooks: false,
        ...(localBaseUrl ? { localBaseUrl } : {}),
      };
    }
    if (settings.relayMode === 'lan_only') {
      return {
        relayConnected: false,
        relayMode: 'lan_only',
        relaySupportsWebhooks: false,
        ...(localBaseUrl ? { localBaseUrl } : {}),
      };
    }
    const relayOrigin =
      activeRelayOrigin ??
      (settings.relayMode === 'custom' ? settings.customRelayUrl || undefined : resolveRelayHttpUrl(settings));
    return {
      relayConnected: relayClient?.status === 'online',
      relayMode: settings.relayMode,
      ...(relayOrigin ? { relayOrigin } : {}),
      relaySupportsWebhooks,
      ...(localBaseUrl ? { localBaseUrl } : {}),
      ...webhookQuotaState,
    };
  }

  async function openAndDispatchSealedWebhook(
    delivery: {
      deliveryId: string;
      endpointId: string;
      relayReceivedAt: number;
      sealed: SealedWebhookEnvelope;
    },
    deliverySource: 'relay_live' | 'relay_buffered',
  ): Promise<WebhookSyncReply> {
    if (!options.dispatchWebhook) {
      return { deliveryId: delivery.deliveryId, status: 404, body: JSON.stringify({ error: { code: 'NOT_FOUND' } }) };
    }
    const identity = await options.getIdentity();
    if (!identity.getWebhookSealPrivKey || !identity.webhookSealKeyId) {
      return {
        deliveryId: delivery.deliveryId,
        status: 503,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({ error: { code: 'HOST_SEAL_KEY_MISSING' } }),
      };
    }
    const sealPriv = await identity.getWebhookSealPrivKey();
    let opened;
    try {
      opened = openWebhookEnvelope(
        nodeCryptoProvider,
        sealPriv,
        {
          hostId: identity.hostId,
          endpointId: delivery.endpointId,
          deliveryId: delivery.deliveryId,
          relayReceivedAt: delivery.relayReceivedAt,
          keyId: identity.webhookSealKeyId,
        },
        delivery.sealed,
      );
    } catch {
      return {
        deliveryId: delivery.deliveryId,
        status: 400,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({ error: { code: 'E2EE_DECRYPT_FAILED' } }),
      };
    } finally {
      sealPriv.fill(0);
    }

    const rawBody = Buffer.from(decodeStandardBase64(opened.rawBodyB64)).toString('utf8');
    try {
      const result = await options.dispatchWebhook({
        id: delivery.endpointId,
        rawBody,
        headers: opened.headers,
        waitId: opened.query.waitId,
        deliverySource,
        relayReceivedAt: delivery.relayReceivedAt,
        relayDeliveryId: delivery.deliveryId,
        enqueue: true,
      });
      if (result.challengeReply && typeof result.challengeReply === 'object') {
        const challenge = result.challengeReply as { status?: number; contentType?: string; body?: string };
        return {
          deliveryId: delivery.deliveryId,
          status: typeof challenge.status === 'number' ? challenge.status : 200,
          contentType: challenge.contentType ?? 'application/json; charset=utf-8',
          body: challenge.body ?? '{}',
        };
      }
      if (result.ping === true) {
        return {
          deliveryId: delivery.deliveryId,
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify({ ok: true, pong: true }),
        };
      }
      const status = result.deduplicated === true || result.filtered === true ? 200 : 202;
      return {
        deliveryId: delivery.deliveryId,
        status,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({ accepted: true, deliveryId: delivery.deliveryId }),
      };
    } catch (err) {
      const code = err instanceof Error && 'code' in err ? String((err as { code: unknown }).code) : 'WEBHOOK_FAILED';
      const status =
        code === 'WEBHOOK_SIGNATURE_INVALID'
          ? 401
          : code === 'WEBHOOK_DISABLED'
            ? 403
            : code === 'WEBHOOK_NOT_FOUND'
              ? 404
              : code === 'PAYLOAD_TOO_LARGE'
                ? 413
                : 400;
      return {
        deliveryId: delivery.deliveryId,
        status,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({ error: { code } }),
      };
    }
  }

  function syncPublicWebhooksToRelay(): Promise<void> {
    if (webhookSyncPromise) {
      webhookSyncDirty = true;
      return webhookSyncPromise;
    }
    const run = (async () => {
      do {
        webhookSyncDirty = false;
        const client = relayClient;
        if (!client || client.status !== 'online') break;
        try {
          const caps = await client.probeCapabilities();
          relaySupportsWebhooks = caps.includes('webhook-ingress-v1');
          if (!relaySupportsWebhooks) {
            notifyChange();
            break;
          }
          const identity = await options.getIdentity();
          if (!identity.signWebhookSealKey) {
            relaySupportsWebhooks = false;
            notifyChange();
            break;
          }
          const proof = await identity.signWebhookSealKey(now());
          const registered = await client.registerWebhookSealKey(proof);
          if (!registered) {
            relaySupportsWebhooks = false;
            notifyChange();
            break;
          }
          const endpoints = options.listPublicWebhookEndpoints?.() ?? [];
          const syncRes = await client.syncWebhookEndpoints(endpoints);
          if (syncRes?.limits) {
            webhookQuotaState = {
              ...webhookQuotaState,
              dailyLimit: syncRes.limits.dailyQuota,
            };
          }
          notifyChange();
        } catch (err) {
          remoteServiceLog.warn('Failed to sync public webhook endpoints to relay', {
            error: err instanceof Error ? err.message : String(err),
          });
          break;
        }
      } while (webhookSyncDirty);
    })().finally(() => {
      webhookSyncPromise = undefined;
    });
    webhookSyncPromise = run;
    return run;
  }

  async function drainPendingWebhooksFromRelay(): Promise<void> {
    const client = relayClient;
    if (!client || client.status !== 'online' || !relaySupportsWebhooks || webhookDrainInFlight) return;
    webhookDrainInFlight = true;
    try {
      for (let pageIdx = 0; pageIdx < 10; pageIdx++) {
        if (relayClient !== client || client.status !== 'online') break;
        const page = await client.fetchPendingWebhooks(20);
        if (!page) break;
        webhookQuotaState = {
          dailyUsed: page.dailyUsed,
          dailyLimit: page.dailyLimit,
          dailyResetAt: page.dailyResetAt,
          droppedSinceLastDrain: (webhookQuotaState.droppedSinceLastDrain ?? 0) + (page.droppedSinceLastDrain ?? 0),
        };
        if (page.items.length === 0) break;
        const ackIds: string[] = [];
        for (const item of page.items) {
          await openAndDispatchSealedWebhook(item, 'relay_buffered').catch(() => undefined);
          ackIds.push(item.deliveryId);
        }
        await client.ackWebhooks(ackIds);
        if (page.remaining <= 0) break;
      }
      notifyChange();
    } catch (err) {
      remoteServiceLog.warn('Failed to drain pending public webhooks from relay', {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      webhookDrainInFlight = false;
    }
  }

  async function startListeners(): Promise<void> {
    if (closed || paused) return;
    const settings = devices.getSettings();
    if (!settings.enabled) return;

    if (!lanServer) {
      lanServer = await startHostLanServer({
        host: options.lanHost,
        port: options.lanPort,
        advertiseMdns: options.advertiseMdns ?? true,
        trustProxy: options.trustProxy,
        trustedProxyCidrs: options.trustedProxyCidrs,
        getIdentity: options.getIdentity,
        devices,
        gateway: options.gateway,
        onLanPairSubmitted: (sub) => pairing.ingestSubmission(sub, 'lan'),
        onConnectionChange: () => notifyChange(),
        dispatchWebhook: options.dispatchWebhook,
        now,
      });
    }

    // Strict zero-official-relay boundary: in `lan_only`, never dial any relay; in `custom`, ONLY dial `customRelayUrl`.
    if (settings.relayMode !== 'lan_only' && !relayClient) {
      let targetHttpUrl: string | undefined;
      let targetWsUrl: string | undefined;
      let hostToken: string | undefined;

      if (settings.relayMode === 'custom' && settings.customRelayUrl) {
        targetHttpUrl = settings.customRelayUrl;
        targetWsUrl = toWsUrl(settings.customRelayUrl);
        hostToken = await resolveRelayHostToken(targetHttpUrl).catch(() => undefined);
      } else if (settings.relayMode === 'default') {
        if (options.relayConfig) {
          targetHttpUrl = options.relayConfig.httpUrl;
          targetWsUrl = options.relayConfig.wsUrl || toWsUrl(options.relayConfig.httpUrl);
          hostToken = options.relayConfig.hostToken;
        } else if (localRelay) {
          targetHttpUrl = localRelay.httpUrl;
          targetWsUrl = localRelay.wsUrl;
          hostToken = await resolveRelayHostToken(targetHttpUrl).catch(() => undefined);
        } else if (options.defaultRelayUrl?.trim()) {
          try {
            const normalized = normalizeRelayUrl(options.defaultRelayUrl);
            targetHttpUrl =
              testEntryEnabled && isOfficialRelayUrl(normalized)
                ? resolveOfficialRelayHttpUrl(resolveEffectiveRelayEnv(settings))
                : normalized;
            targetWsUrl = toWsUrl(targetHttpUrl);
            hostToken = await resolveRelayHostToken(targetHttpUrl).catch(() => undefined);
          } catch {
            relayErrorCode = 'INVALID_RELAY_URL';
          }
        } else if (testEntryEnabled && isRelayEnvironment(settings.relayEnv)) {
          targetHttpUrl = resolveOfficialRelayHttpUrl(settings.relayEnv);
          targetWsUrl = toWsUrl(targetHttpUrl);
          hostToken = await resolveRelayHostToken(targetHttpUrl).catch(() => undefined);
        }
      }

      if (targetHttpUrl && targetWsUrl && hostToken) {
        clearRegisterRetry();
        registerAttempt = 0;
        relayErrorCode = undefined;
        activeRelayOrigin = targetHttpUrl;
        relayClient = createHostRelayClient({
          relayHttpUrl: targetHttpUrl,
          relayWsUrl: targetWsUrl,
          hostToken,
          getIdentity: options.getIdentity,
          devices,
          gateway: options.gateway,
          onPairSubmitted: (sub) => pairing.ingestSubmission(sub, 'relay'),
          onStatusChange: (next) => {
            relayErrorCode = next === 'error' ? 'RELAY_UNREACHABLE' : undefined;
            if (next === 'online') {
              void syncPublicWebhooksToRelay()
                .then(() => drainPendingWebhooksFromRelay())
                .catch(() => undefined);
            }
            notifyChange();
          },
          onConnectionChange: () => notifyChange(),
          onWebhookDeliver: (delivery) => openAndDispatchSealedWebhook(delivery, 'relay_live'),
          onWebhookPendingDetected: () => {
            void syncPublicWebhooksToRelay()
              .then(() => drainPendingWebhooksFromRelay())
              .catch(() => undefined);
          },
          onWebhookQuotaExhausted: (quota) => {
            webhookQuotaState = {
              ...webhookQuotaState,
              dailyUsed: quota.dailyUsed,
              dailyLimit: quota.dailyLimit,
              dailyResetAt: quota.resetAt,
            };
            options.onWebhookQuotaNotice?.(quota);
            notifyChange();
          },
          onUnexpectedDisconnect: (info) => {
            relayDiagnostics.recordUnexpectedDisconnect(info);
            notifyChange();
          },
          onHandshakeTimeout: () => {
            relayDiagnostics.recordHandshakeTimeout();
            notifyChange();
          },
          getProxyMode: () => devices.getSettings().relayProxyMode ?? 'auto',
          resolveSystemProxy: options.resolveSystemProxy,
          now,
        });
        relayClient.start();
      } else if (targetHttpUrl && !hostToken) {
        relayErrorCode = 'RELAY_UNREACHABLE';
        remoteServiceLog.warn('Relay host token unavailable; scheduling registration retry', {
          origin: redactRelayOrigin(targetHttpUrl),
          attempt: registerAttempt + 1,
        });
        scheduleRegisterRetry();
      }
    }

    reconcilePowerBlocker();
  }

  async function stopLocalRelayServer(): Promise<void> {
    if (!localRelay) return;
    const handle = localRelay;
    localRelay = undefined;
    await handle.close();
  }

  async function stopListeners(closeCode = 1000, closeReason = 'REMOTE_DISABLED'): Promise<void> {
    clearRegisterRetry();
    registerAttempt = 0;
    pairing.close();
    if (relayClient) {
      relayClient.disconnectAll(closeCode, closeReason);
      relayClient.close();
      relayClient = undefined;
    }
    activeRelayOrigin = undefined;
    relaySupportsWebhooks = false;
    if (lanServer) {
      lanServer.disconnectAll(closeCode, closeReason);
      const server = lanServer;
      lanServer = undefined;
      await server.close();
    }
    releasePowerBlocker();
  }

  async function getState(): Promise<RemoteDesktopState> {
    const settings = devices.getSettings();
    const identity = await options.getIdentity();
    const active = activeConnections();
    const activeSet = new Set(active.map((entry) => entry.deviceId));
    const sortedDevices = devices.listDevices().sort((a, b) => {
      const aOnline = activeSet.has(a.id) ? 1 : 0;
      const bOnline = activeSet.has(b.id) ? 1 : 0;
      if (aOnline !== bOnline) return bOnline - aOnline;
      return (b.lastSeenAt ?? b.pairedAt) - (a.lastSeenAt ?? a.pairedAt);
    });

    const overlayEnabled = settings.allowOverlayDirect !== false;
    const overlaySnap = overlayDiscovery.getSnapshot({
      port: lanServer?.port,
      customEndpoints: settings.customDirectEndpoints,
    });

    return {
      settings,
      identity: {
        hostId: identity.hostId,
        fingerprint: identity.fingerprint,
        hostName: settings.hostName || identity.hostName,
      },
      lan: {
        listening: Boolean(lanServer),
        port: lanServer?.port,
        addresses: lanServer ? listLocalLanIpv4() : [],
        lanHint: lanServer?.lanHint,
      },
      overlay: {
        enabled: overlayEnabled,
        tailscaleDetected: overlaySnap.tailscaleDetected,
        ...(overlaySnap.tailscaleDnsName ? { tailscaleDnsName: overlaySnap.tailscaleDnsName } : {}),
        endpoints: overlayEnabled ? overlaySnap.endpoints : [],
        customEndpoints: overlaySnap.customEndpoints,
      },
      relay: {
        mode: settings.relayMode,
        proxyMode: settings.relayProxyMode ?? 'auto',
        env: resolveEffectiveRelayEnv(settings),
        testEntryEnabled,
        url: resolveRelayHttpUrl(settings),
        status: relayClient?.status ?? 'stopped',
        ...(relayErrorCode ? { errorCode: relayErrorCode } : {}),
        diagnostics: relayDiagnostics.getSummary(),
        localRelay: {
          running: Boolean(localRelay),
          port: localRelay?.port,
          httpUrl: localRelay?.httpUrl,
          wsUrl: localRelay?.wsUrl,
        },
      },
      keepAwakeActive: isKeepAwakeActive(),
      activeConnections: active,
      pendingPairings: pairing.listPending(),
      devices: sortedDevices,
      principals: aclStore.listPrincipals(),
    };
  }

  const handlers: Record<string, Handler> = {
    'remote.getState': async () => getState(),

    'remote.setEnabled': async (input) => {
      if (typeof input.enabled !== 'boolean') throw new HostError('INVALID_INPUT');
      devices.updateSettings({ enabled: input.enabled }, readOptionalVersion(input));
      if (input.enabled) {
        await startListeners();
      } else {
        await stopListeners(1000, 'REMOTE_DISABLED');
      }
      notifyChange();
      return getState();
    },

    'remote.setKeepAwake': async (input) => {
      if (typeof input.enabled !== 'boolean') throw new HostError('INVALID_INPUT');
      devices.updateSettings({ keepAwakeWhileConnected: input.enabled }, readOptionalVersion(input));
      notifyChange();
      return getState();
    },

    'remote.setAllowPrivilegeElevation': async (input) => {
      if (typeof input.enabled !== 'boolean') throw new HostError('INVALID_INPUT');
      devices.updateSettings({ allowRemotePrivilegeElevation: input.enabled }, readOptionalVersion(input));
      notifyChange();
      return getState();
    },

    'remote.setHostName': async (input) => {
      const raw = typeof input.hostName === 'string' ? input.hostName.trim().slice(0, 64) : '';
      if (!raw) throw new HostError('INVALID_INPUT');
      devices.updateSettings({ hostName: raw }, readOptionalVersion(input));
      notifyChange();
      return getState();
    },

    'remote.setRelayMode': async (input) => {
      const mode = input.relayMode;
      if (mode !== 'default' && mode !== 'custom' && mode !== 'lan_only') {
        throw new HostError('INVALID_INPUT', { field: 'relayMode' });
      }
      let customRelayUrl: string | undefined;
      if (mode === 'custom') {
        if (typeof input.customRelayUrl !== 'string' || !input.customRelayUrl.trim()) {
          throw new HostError('INVALID_RELAY_URL');
        }
        customRelayUrl = normalizeRelayUrl(input.customRelayUrl);
      }
      devices.updateSettings(
        { relayMode: mode, ...(customRelayUrl ? { customRelayUrl } : {}) },
        readOptionalVersion(input),
      );
      clearRegisterRetry();
      registerAttempt = 0;
      if (relayClient) {
        relayClient.disconnectAll(1000, 'RELAY_MODE_CHANGED');
        relayClient.close();
        relayClient = undefined;
      }
      if (devices.getSettings().enabled) {
        await startListeners();
      }
      notifyChange();
      return getState();
    },

    'remote.setRelayProxyMode': async (input) => {
      const mode = input.relayProxyMode;
      if (mode !== 'auto' && mode !== 'direct' && mode !== 'system') {
        throw new HostError('INVALID_INPUT', { field: 'relayProxyMode' });
      }
      devices.updateSettings({ relayProxyMode: mode as RelayProxyMode }, readOptionalVersion(input));
      clearRegisterRetry();
      registerAttempt = 0;
      if (relayClient) {
        relayClient.disconnectAll(1000, 'RELAY_PROXY_MODE_CHANGED');
        relayClient.close();
        relayClient = undefined;
      }
      if (devices.getSettings().enabled) {
        await startListeners();
      }
      notifyChange();
      return getState();
    },

    'remote.setDirectAccess': async (input) => {
      const patch: { allowOverlayDirect?: boolean; customDirectEndpoints?: string[] } = {};
      if (input.allowOverlayDirect !== undefined) {
        if (typeof input.allowOverlayDirect !== 'boolean') {
          throw new HostError('INVALID_INPUT', { field: 'allowOverlayDirect' });
        }
        patch.allowOverlayDirect = input.allowOverlayDirect;
      }
      if (input.customDirectEndpoints !== undefined) {
        if (!Array.isArray(input.customDirectEndpoints)) {
          throw new HostError('INVALID_INPUT', { field: 'customDirectEndpoints' });
        }
        if (input.customDirectEndpoints.length > MAX_CUSTOM_DIRECT_ENDPOINTS) {
          throw new HostError('INVALID_INPUT', { field: 'customDirectEndpoints', max: MAX_CUSTOM_DIRECT_ENDPOINTS });
        }
        const normalizedList: string[] = [];
        for (const entry of input.customDirectEndpoints) {
          if (typeof entry !== 'string') {
            throw new HostError('INVALID_DIRECT_ENDPOINT', { endpoint: String(entry) });
          }
          const trimmed = entry.trim();
          if (!trimmed) continue;
          const normalized = normalizeDirectEndpointHint(trimmed);
          if (!normalized) {
            throw new HostError('INVALID_DIRECT_ENDPOINT', { endpoint: trimmed });
          }
          if (!normalizedList.includes(normalized)) {
            normalizedList.push(normalized);
          }
        }
        patch.customDirectEndpoints = normalizedList;
      }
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
      devices.updateSettings({ pushDeliveryMode: mode as PushDeliveryMode }, readOptionalVersion(input));
      notifyChange();
      return getState();
    },

    'remote.setPushNotificationLevel': async (input) => {
      const level = input.pushNotificationLevel;
      if (level !== 'needs_me' && level !== 'all' && level !== 'off') {
        throw new HostError('INVALID_INPUT', { field: 'pushNotificationLevel' });
      }
      devices.updateSettings({ pushNotificationLevel: level as PushNotificationLevel }, readOptionalVersion(input));
      notifyChange();
      return getState();
    },

    'remote.setRelayEnv': async (input) => {
      if (!testEntryEnabled) {
        throw new HostError('TEST_BUILD_ONLY');
      }
      if (!isRelayEnvironment(input.relayEnv)) {
        throw new HostError('INVALID_INPUT', { field: 'relayEnv' });
      }
      devices.updateSettings({ relayEnv: input.relayEnv, relayMode: 'default' }, readOptionalVersion(input));
      clearRegisterRetry();
      registerAttempt = 0;
      if (relayClient) {
        relayClient.disconnectAll(1000, 'RELAY_ENV_CHANGED');
        relayClient.close();
        relayClient = undefined;
      }
      if (devices.getSettings().enabled) {
        await startListeners();
      }
      notifyChange();
      return getState();
    },

    'remote.probeRelay': async (input) => {
      if (typeof input.url !== 'string' || !input.url.trim()) {
        throw new HostError('INVALID_RELAY_URL');
      }
      const baseUrl = normalizeRelayUrl(input.url);
      const started = Date.now();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5_000);
      try {
        const res = await fetch(new URL('/v1/info', baseUrl), { signal: ctrl.signal });
        if (!res.ok) throw new HostError('RELAY_UNREACHABLE', { status: res.status });
        const body = (await res.json()) as unknown;
        const compat = evaluateRelayInfoCompatibility(body, REMOTE_PROTOCOL_VERSION);
        if (!compat.compatible) {
          throw new HostError('PROTOCOL_VERSION_MISMATCH', {
            expected: compat.expectedProtocolVersion,
            actual: compat.actualProtocolVersion,
          });
        }
        return {
          ok: true,
          url: baseUrl,
          protocolVersion: compat.protocolVersion,
          product: compat.product,
          ...(compat.runtime ? { runtime: compat.runtime } : {}),
          capabilities: compat.capabilities,
          missingRecommendedCapabilities: compat.missingRecommendedCapabilities,
          upgradeRecommended: compat.upgradeRecommended,
          latencyMs: Date.now() - started,
        };
      } catch (err) {
        if (err instanceof HostError) throw err;
        throw new HostError('RELAY_UNREACHABLE');
      } finally {
        clearTimeout(timer);
      }
    },

    'remote.startLocalRelay': async (input) => {
      const port = typeof input.port === 'number' && Number.isInteger(input.port) && input.port >= 0 ? input.port : 0;
      const bindHost = input.host === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1';
      if (!localRelay) {
        localRelay = await startRelayServer({
          host: bindHost,
          port,
          dataDir: options.localRelayDataDir,
          now,
        });
        if (
          !closed &&
          !paused &&
          devices.getSettings().enabled &&
          devices.getSettings().relayMode === 'default' &&
          !options.relayConfig
        ) {
          if (relayClient) {
            relayClient.close();
            relayClient = undefined;
          }
          await startListeners();
        }
      }
      notifyChange();
      return {
        running: true,
        port: localRelay.port,
        httpUrl: localRelay.httpUrl,
        wsUrl: localRelay.wsUrl,
      };
    },

    'remote.stopLocalRelay': async () => {
      const stoppedUrl = localRelay?.httpUrl;
      await stopLocalRelayServer();
      if (stoppedUrl) {
        customHostTokens.delete(stoppedUrl);
      }
      if (relayClient && devices.getSettings().relayMode === 'default' && !options.relayConfig) {
        relayClient.close();
        relayClient = undefined;
        if (!closed && !paused && devices.getSettings().enabled) {
          await startListeners();
        }
      }
      notifyChange();
      return { running: false };
    },

    'remote.startPairing': async () => {
      const settings = devices.getSettings();
      if (!settings.enabled) throw new HostError('REMOTE_DISABLED');
      if (!lanServer) await startListeners();
      const primaryDirectUrl =
        settings.allowOverlayDirect !== false
          ? (settings.customDirectEndpoints ?? []).find((ep) => isPairingSafeDirectUrl(ep))
          : undefined;
      const started = await pairing.startPairing({
        // Never embed any official relay URL into LAN-only pairing QR codes (M17 §3.1).
        relayUrl: settings.relayMode === 'lan_only' ? '' : resolveRelayHttpUrl(settings),
        lanHint: lanServer?.lanHint,
        ...(primaryDirectUrl ? { directUrl: primaryDirectUrl } : {}),
      });
      const qrSvg = await QRCode.toString(started.pairUri, {
        type: 'svg',
        errorCorrectionLevel: 'M',
        margin: 0,
        color: { dark: '#111111', light: '#ffffff' },
      });
      return {
        codeId: started.codeId,
        pairUri: started.pairUri,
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
      const saved = aclStore.savePrincipal(input as unknown as SavePrincipalInput);
      options.gateway.notifyAclChanged(saved.id);
      audit.record({
        deviceId: 'host',
        deviceName: 'Mac Host',
        event: 'acl.updated',
        summary: `Updated Host ACL policy for ${saved.displayName} (v${saved.version})`,
        outcome: 'ok',
      });
      notifyChange();
      return saved;
    },

    'remote.deletePrincipal': (input) => {
      const rawId =
        typeof input.principalId === 'string' ? input.principalId : typeof input.id === 'string' ? input.id : '';
      const principalId = rawId.trim();
      if (!principalId) throw new HostError('INVALID_INPUT');
      const result = aclStore.deletePrincipal(principalId);
      options.gateway.notifyAclChanged(principalId);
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
      options.gateway.notifyDeviceAclChanged(updated.id);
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
        lanServer?.disconnectDevice(input.deviceId, 4401, 'DEVICE_DISABLED');
        relayClient?.disconnectDevice(input.deviceId, 4401, 'DEVICE_DISABLED');
        options.gateway.disconnectDevice(input.deviceId);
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
      options.gateway.disconnectDevice(input.deviceId);
      lanServer?.disconnectDevice(input.deviceId, RELAY_CLOSE_DEVICE_REMOVED, 'DEVICE_REVOKED');
      if (relayClient) {
        await relayClient.revokeDevice(input.deviceId);
      }
      await options.pushService?.unregister(input.deviceId).catch(() => {});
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
      lanServer?.disconnectAll(1000, 'HOST_DISCONNECT_ALL');
      relayClient?.disconnectAll(1000, 'HOST_DISCONNECT_ALL');
      options.gateway.disconnectAllDevices();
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
  };

  return {
    devices,
    acl: aclStore,
    pairing,
    handlers,
    getState,
    reconcilePowerBlocker,
    isKeepAwakeActive,
    getActiveRelayHttpUrl(): string | undefined {
      const settings = devices.getSettings();
      if (!settings.enabled || settings.relayMode === 'lan_only') return undefined;
      return resolveRelayHttpUrl(settings);
    },
    async getActiveRelayAuth(): Promise<{ httpUrl: string; hostToken?: string } | undefined> {
      const settings = devices.getSettings();
      if (!settings.enabled || settings.relayMode === 'lan_only') return undefined;
      const httpUrl = resolveRelayHttpUrl(settings);
      const hostToken = await resolveRelayHostToken(httpUrl).catch(() => undefined);
      return { httpUrl, ...(hostToken ? { hostToken } : {}) };
    },
    async resolvePushDeliveryTarget(): Promise<PushDeliveryTarget> {
      const settings = devices.getSettings();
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
          return { mode: 'blind_proxy', endpointUrl: resolveBlindPushEndpointUrl(settings) };
        }
        return { mode: 'disabled' };
      }
      if (settings.relayMode === 'custom') {
        return { mode: 'blind_proxy', endpointUrl: resolveBlindPushEndpointUrl(settings) };
      }
      if (pushMode === 'official_blind_proxy') {
        return { mode: 'blind_proxy', endpointUrl: resolveBlindPushEndpointUrl(settings) };
      }
      const httpUrl = resolveRelayHttpUrl(settings);
      const hostToken = await resolveRelayHostToken(httpUrl).catch(() => undefined);
      return { mode: 'relay', httpUrl, ...(hostToken ? { hostToken } : {}) };
    },
    get lanServer() {
      return lanServer;
    },
    getActiveLanHints(): string[] {
      return lanServer?.getLanHints() ?? [];
    },
    getActiveOverlayHints(): string[] {
      const settings = devices.getSettings();
      if (!settings.enabled || settings.allowOverlayDirect === false) return [];
      return overlayDiscovery.getSnapshot({
        port: lanServer?.port,
        customEndpoints: settings.customDirectEndpoints,
      }).endpoints;
    },
    get relayClient() {
      return relayClient;
    },
    getPublicWebhookRelayStatus,
    syncPublicWebhooks(): Promise<void> {
      return syncPublicWebhooksToRelay();
    },
    deletePublicWebhook(endpointId: string): Promise<void> {
      if (!relayClient || relayClient.status !== 'online' || !relaySupportsWebhooks) {
        return Promise.resolve();
      }
      return relayClient.deleteWebhookEndpoint(endpointId).catch(() => undefined);
    },
    drainPendingWebhooks(): Promise<void> {
      return drainPendingWebhooksFromRelay();
    },
    listPendingPairings() {
      return pairing.listPending();
    },
    async startIfEnabled(): Promise<void> {
      paused = false;
      if (devices.getSettings().enabled) {
        await startListeners();
        notifyChange();
      }
    },
    async pause(): Promise<void> {
      paused = true;
      await stopListeners(1001, 'host_sleeping');
      options.onChange?.();
    },
    async resume(): Promise<void> {
      paused = false;
      if (!closed && devices.getSettings().enabled) {
        await startListeners();
      }
      notifyChange();
    },
    async close(): Promise<void> {
      closed = true;
      paused = true;
      await stopListeners(1001, 'host_closed');
      await stopLocalRelayServer();
    },
  };
}

export type RemoteService = ReturnType<typeof createRemoteService>;
