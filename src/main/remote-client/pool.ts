import { hostname } from 'node:os';
import WebSocket from 'ws';
import {
  isValidRemoteTopic,
  parsePairUri,
  RemoteProtocolError,
  type CachedBotSkeleton,
  type CachedFlowSkeleton,
  type ConnectionState,
  type EffectiveAclView,
  type MobileNetworkKind,
  type RemoteTopic,
  type TransportMode,
  type WorkspaceFrameDocument,
} from '@tidehand/remote-protocol';
import { nodeCompressionProvider, nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import { createLogger } from '../diagnostics/logger';
import { createRelayProxyAgent, resolveSystemProxyForUrl, type RelayProxyMode } from '../remote/proxy-agent';
import {
  connectPairedHost,
  createMultiHostPool,
  executePairingSubmission,
  reconcileReconnectedHost,
  type ClientPlatform,
  type ConnectedHostSession,
  type HostPoolConnectionHandle,
  type HostPoolProfile,
  type RemoteAttentionSummary,
  type WebSocketFactory,
  type WebSocketLike,
} from '@tidehand/remote-client';
import { DESKTOP_REMOTE_CAPABILITY_LIST } from './capabilities';
import {
  computeHostPubKeyFingerprint,
  createMdnsLanBrowser,
  isPrivateOrLoopbackHost,
  type DiscoveredLanHost,
  type MdnsLanBrowser,
} from './mdns-browser';
import type { DesktopRemoteClientStorage, RemoteStartupTarget, StoredRemoteHostIndexEntry } from './storage';

const poolLog = createLogger('remote-client:pool');

export interface RemoteHostPublicEntry {
  hostId: string;
  alias: string;
  hostName: string;
  fingerprint: string;
  relayUrl: string;
  lanHint?: string;
  dynamicLanHint?: string;
  pairedAt: number;
  lastConnectedAt?: number;
  connectionState: ConnectionState;
  route?: TransportMode;
  subscriptionMode: 'full' | 'presence' | 'disconnected';
  pendingAttentionCount: number;
  effectiveAcl?: EffectiveAclView;
  capabilities?: string[];
  hostVersion?: string;
  hostCommit?: string;
}

export interface PendingDesktopPairingView {
  pairId: string;
  hostName: string;
  verifyCode: string;
  status: 'submitting' | 'awaiting_approval';
}

export interface DiscoveredLanHostView {
  instanceName: string;
  fingerprint: string;
  lanHint: string;
  alreadyPairedHostId?: string;
}

export interface RemoteClientsPublicState {
  activeHostId: string | 'local';
  startupTarget: RemoteStartupTarget;
  hosts: RemoteHostPublicEntry[];
  discoveredLanHosts: DiscoveredLanHostView[];
  pendingPairing?: PendingDesktopPairingView;
  lastRevokedHostId?: string;
}

export interface DesktopRemoteClientPoolOptions {
  storage: DesktopRemoteClientStorage;
  appVersion?: string;
  deviceName?: string;
  platform?: ClientPlatform;
  mdnsEnabled?: boolean;
  mdnsBrowser?: MdnsLanBrowser;
  fetchImpl?: typeof fetch;
  createSocket?: WebSocketFactory;
  getProxyMode?: () => RelayProxyMode;
  resolveSystemProxy?: (url: string) => Promise<string | undefined>;
  lanTimeoutMs?: number;
  connectTimeoutMs?: number;
  responsivenessProbeTimeoutMs?: number;
  onChange?: () => void;
  onActiveHostOnline?: (hostId: string) => void;
  onRemoteTopicEvent?: (
    hostId: string,
    event: { topic: RemoteTopic; seq: number; type: string; payload: Record<string, unknown> },
  ) => void;
  onHostRevoked?: (hostId: string) => void;
  onConnectOutcome?: (info: {
    route: 'lan' | 'overlay' | 'relay' | 'none';
    outcome: 'connected' | 'failed';
    isReconnect: boolean;
    totalMs: number;
    error?: unknown;
  }) => void;
  now?: () => number;
}

const PRESENCE_TOPICS: readonly RemoteTopic[] = ['host:status', 'attention:inbox'];

function detectDesktopPlatform(): ClientPlatform {
  if (process.platform === 'darwin') return 'macos';
  if (process.platform === 'win32') return 'windows';
  if (process.platform === 'linux') return 'linux';
  return 'unknown';
}

export interface NodeWebSocketFactoryOptions {
  getProxyMode?: () => RelayProxyMode;
  resolveSystemProxy?: (url: string) => Promise<string | undefined>;
}

/**
 * Node `ws` adapter implementing `WebSocketLike`.
 * Explicitly disables proxy agents for private/loopback LAN targets so local
 * Wi-Fi connections never fail behind corporate/VPN system HTTP proxies, while
 * optionally honoring the OS system proxy for public Relay URLs.
 */
export function createNodeWebSocketFactory(factoryOptions?: NodeWebSocketFactoryOptions): WebSocketFactory {
  let autoUseSystemProxy = false;

  return (url: string): WebSocketLike => {
    let bypassProxy = false;
    try {
      const parsed = new URL(url);
      bypassProxy = isPrivateOrLoopbackHost(parsed.hostname);
    } catch {
      bypassProxy = false;
    }

    const proxyMode = factoryOptions?.getProxyMode?.() ?? 'direct';
    const shouldResolveProxy = !bypassProxy && (proxyMode === 'system' || (proxyMode === 'auto' && autoUseSystemProxy));

    let ws: WebSocket | undefined;
    let closedBeforeAttach = false;
    let openedOnce = false;
    const queuedSends: string[] = [];

    const wrapper: WebSocketLike = {
      get readyState() {
        if (closedBeforeAttach) return WebSocket.CLOSED;
        return ws ? ws.readyState : WebSocket.CONNECTING;
      },
      get bufferedAmount() {
        return ws ? ws.bufferedAmount : 0;
      },
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      send(data: string) {
        if (closedBeforeAttach) return;
        if (!ws) {
          queuedSends.push(data);
          return;
        }
        ws.send(data);
      },
      close(code?: number, reason?: string) {
        if (!ws) {
          closedBeforeAttach = true;
          queuedSends.length = 0;
          return;
        }
        if (ws.readyState === WebSocket.CONNECTING) {
          // Terminate half-open TCP/TLS handshakes immediately so aborts never hang.
          try {
            ws.terminate();
          } catch {
            ws.close(code, reason);
          }
          return;
        }
        if (ws.readyState === WebSocket.OPEN) {
          ws.close(code, reason);
        }
      },
    };

    const attachSocket = (socket: WebSocket, viaProxy: boolean) => {
      if (closedBeforeAttach) {
        try {
          socket.terminate();
        } catch {
          socket.close();
        }
        return;
      }
      ws = socket;
      socket.on('open', () => {
        openedOnce = true;
        while (queuedSends.length > 0 && socket.readyState === WebSocket.OPEN) {
          socket.send(queuedSends.shift()!);
        }
        wrapper.onopen?.();
      });
      socket.on('message', (data) => {
        const text = typeof data === 'string' ? data : Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
        wrapper.onmessage?.({ data: text });
      });
      socket.on('error', (err) => {
        if (!openedOnce && !bypassProxy && factoryOptions?.getProxyMode?.() === 'auto') {
          autoUseSystemProxy = !viaProxy;
        }
        wrapper.onerror?.(err);
      });
      socket.on('close', (code, reasonBuf) => {
        wrapper.onclose?.({ code, reason: reasonBuf ? reasonBuf.toString('utf8') : '' });
      });
    };

    if (!shouldResolveProxy) {
      const socket = new WebSocket(url, bypassProxy ? { agent: false } : undefined);
      attachSocket(socket, false);
      return wrapper;
    }

    const resolver = factoryOptions?.resolveSystemProxy ?? ((target: string) => resolveSystemProxyForUrl(target));
    void resolver(url)
      .catch(() => undefined)
      .then((proxyUrl) => {
        if (closedBeforeAttach) return;
        const agent = proxyUrl ? createRelayProxyAgent(proxyUrl, url) : undefined;
        const socket = new WebSocket(url, agent ? { agent } : undefined);
        attachSocket(socket, Boolean(proxyUrl));
      });
    return wrapper;
  };
}

/**
 * Desktop Remote Client connection pool manager (M19).
 *
 * Manages up to 8 paired remote TideHand Host computers with:
 * - Happy Eyeballs LAN (mDNS self-healing) -> Relay fallback + silent Relay -> LAN upgrade;
 * - M05 E2EE mutual authentication & M18 live EffectiveAcl tracking;
 * - Offline skeleton cache completely isolated from local `workspace.sqlite`;
 * - Atomic `4410` revocation wipe of Keychain credential + offline cache.
 */
export function createDesktopRemoteClientPool(options: DesktopRemoteClientPoolOptions) {
  const now = options.now ?? Date.now;
  const crypto = nodeCryptoProvider;
  const compression = nodeCompressionProvider;
  const createSocket =
    options.createSocket ??
    createNodeWebSocketFactory({
      getProxyMode: options.getProxyMode,
      resolveSystemProxy: options.resolveSystemProxy,
    });
  const deviceName = options.deviceName ?? (hostname() || 'TideHand Desktop');
  const platform = options.platform ?? detectDesktopPlatform();
  const appVersion = options.appVersion ?? '0.1.0';

  const WARM_SNAPSHOT_TTL_MS = 2_500;
  const MAX_VIEWED_TOPICS = 12;

  const persisted = options.storage.loadState();
  let startupTarget: RemoteStartupTarget = persisted.startupTarget;
  let lastActiveHostId: string | 'local' = persisted.lastActiveHostId;
  let activeHostId: string | 'local' = 'local';
  const indexByHost = new Map<string, StoredRemoteHostIndexEntry>();
  const sessions = new Map<string, ConnectedHostSession>();
  const connectedHostsSeen = new Set<string>();
  const aclByHost = new Map<string, EffectiveAclView>();
  const buildInfoByHost = new Map<string, { hostVersion?: string; hostCommit?: string }>();
  const warmSnapshotByHost = new Map<string, { fetchedAt: number; data: Record<string, unknown> }>();
  const viewedTopics = new Set<RemoteTopic>();
  const subscribedViewedByHost = new Map<string, Set<RemoteTopic>>();
  const upgradingLanHosts = new Set<string>();
  const probingResponsiveness = new Set<string>();
  const lastOnlineByHost = new Map<string, boolean>();
  let pendingPairing: { view: PendingDesktopPairingView; abort: AbortController } | undefined;
  let lastRevokedHostId: string | undefined;
  let networkKind: MobileNetworkKind = 'wifi';
  let started = false;

  for (const entry of persisted.hosts) {
    indexByHost.set(entry.hostId, { ...entry });
    if (entry.lastEffectiveAcl) {
      aclByHost.set(entry.hostId, entry.lastEffectiveAcl);
    }
  }

  function saveIndexState(): void {
    options.storage.saveState({
      version: 1,
      startupTarget,
      lastActiveHostId,
      hosts: [...indexByHost.values()].sort((a, b) => a.order - b.order),
    });
  }

  function emit(): void {
    options.onChange?.();
  }

  function attachSessionListeners(
    hostId: string,
    session: ConnectedHostSession,
    initialMode: 'full' | 'presence',
  ): HostPoolConnectionHandle {
    let mode: 'full' | 'presence' = initialMode;

    const entryForMeta = indexByHost.get(hostId);
    const prevBuild = buildInfoByHost.get(hostId);
    buildInfoByHost.set(hostId, {
      hostVersion: session.ready.hostVersion || prevBuild?.hostVersion,
      hostCommit: session.ready.hostCommit || prevBuild?.hostCommit,
    });
    if (entryForMeta) {
      let metaChanged = false;
      if (session.ready.hostName && entryForMeta.hostName !== session.ready.hostName) {
        if (entryForMeta.alias === entryForMeta.hostName || entryForMeta.alias === 'TideHand Host') {
          entryForMeta.alias = session.ready.hostName;
        }
        entryForMeta.hostName = session.ready.hostName;
        metaChanged = true;
      }
      if (session.ready.effectiveAcl) {
        aclByHost.set(hostId, session.ready.effectiveAcl);
        entryForMeta.lastEffectiveAcl = session.ready.effectiveAcl;
        metaChanged = true;
      }
      entryForMeta.lastConnectedAt = now();
      if (metaChanged) saveIndexState();
    } else if (session.ready.effectiveAcl) {
      aclByHost.set(hostId, session.ready.effectiveAcl);
    }

    const offTopic = session.rpc.onTopicEvent((event) => {
      if (
        event.type === 'acl.updated' &&
        event.payload.effectiveAcl &&
        typeof event.payload.effectiveAcl === 'object'
      ) {
        const nextAcl = event.payload.effectiveAcl as EffectiveAclView;
        aclByHost.set(hostId, nextAcl);
        const entry = indexByHost.get(hostId);
        if (entry) {
          entry.lastEffectiveAcl = nextAcl;
          saveIndexState();
        }
        emit();
      }
      if (event.topic === 'attention:inbox' || event.type.startsWith('attention.')) {
        void session.rpc
          .invoke<RemoteAttentionSummary[]>('attention.list', { status: 'pending' })
          .then((items) => {
            if (Array.isArray(items)) pool.updateHostAttentions(hostId, items);
          })
          .catch(() => {});
      }
      if (event.type !== 'run.delta' && event.type !== 'run.reasoning' && event.type !== 'run.step') {
        warmSnapshotByHost.delete(hostId);
      }
      options.onRemoteTopicEvent?.(hostId, {
        topic: event.topic,
        seq: event.seq,
        type: event.type,
        payload: event.payload,
      });
      // When `onRemoteTopicEvent` is wired, scoped invalidations and streaming
      // runtime events are routed there directly without forcing unscoped refreshes.
      if (!options.onRemoteTopicEvent && hostId === activeHostId) {
        emit();
      }
    });

    const handle: HostPoolConnectionHandle = {
      get mode() {
        return mode;
      },
      get route() {
        return session.route;
      },
      get endpoint() {
        return session.endpoint;
      },
      async promoteToFull() {
        mode = 'full';
        try {
          await syncFullSessionState(hostId, session);
        } catch (err) {
          poolLog.warn('Failed to sync full remote session state on promote', {
            hostId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      },
      async demoteToPresence() {
        mode = 'presence';
        const extras = [...(subscribedViewedByHost.get(hostId) ?? [])];
        subscribedViewedByHost.delete(hostId);
        try {
          const toUnsub: RemoteTopic[] = ['flows:overview', ...extras];
          await session.rpc.unsubscribe(toUnsub, 3_000);
          await session.rpc.subscribe([...PRESENCE_TOPICS], 3_000);
        } catch (err) {
          poolLog.debug('Failed to demote remote session subscriptions to presence', {
            hostId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      },
      close(reason?: string) {
        offTopic();
        subscribedViewedByHost.delete(hostId);
        warmSnapshotByHost.delete(hostId);
        if (sessions.get(hostId) === session) {
          sessions.delete(hostId);
        }
        session.close(1000, reason ?? 'pool_closed');
      },
    };

    return handle;
  }

  async function saveSkeletonFromLists(
    hostId: string,
    bots: unknown,
    flows: unknown,
    extras?: {
      botGroups?: unknown;
      flowGroups?: unknown;
      sidebarPrefs?: unknown;
      groupChats?: unknown;
    },
  ): Promise<void> {
    const botSkeletons: CachedBotSkeleton[] = Array.isArray(bots)
      ? (bots as Array<Record<string, unknown>>)
          .filter((b) => typeof b.id === 'string' && typeof b.name === 'string')
          .map((b) => ({
            id: String(b.id),
            name: String(b.name),
            ...(typeof b.role === 'string' ? { role: b.role } : {}),
            ...(typeof b.avatarColor === 'string' ? { avatarColor: b.avatarColor } : {}),
            ...(typeof b.groupId === 'string' && b.groupId ? { groupId: b.groupId } : {}),
            ...(typeof b.archived === 'boolean' ? { archived: b.archived } : {}),
            ...(typeof b.updatedAt === 'number' ? { updatedAt: b.updatedAt } : {}),
          }))
      : [];
    const flowSkeletons: CachedFlowSkeleton[] = Array.isArray(flows)
      ? (flows as Array<Record<string, unknown>>)
          .filter((t) => typeof t.id === 'string' && typeof t.name === 'string')
          .map((t) => ({
            id: String(t.id),
            name: String(t.name),
            ...(typeof t.goal === 'string' ? { goal: t.goal } : {}),
            ...(typeof t.groupId === 'string' && t.groupId ? { groupId: t.groupId } : {}),
            ...(typeof t.archived === 'boolean' ? { archived: t.archived } : {}),
            ...(typeof t.updatedAt === 'number' ? { updatedAt: t.updatedAt } : {}),
          }))
      : [];
    await options.storage.workspaceCache.saveSkeleton(hostId, {
      bots: botSkeletons,
      flows: flowSkeletons,
      ...(Array.isArray(extras?.botGroups) ? { botGroups: extras.botGroups as never } : {}),
      ...(Array.isArray(extras?.flowGroups) ? { flowGroups: extras.flowGroups as never } : {}),
      ...(extras?.sidebarPrefs && typeof extras.sidebarPrefs === 'object'
        ? { sidebarPrefs: extras.sidebarPrefs as never }
        : {}),
      ...(Array.isArray(extras?.groupChats) ? { groupChats: extras.groupChats as never } : {}),
    });
  }

  async function refreshOfflineSkeleton(hostId: string, session: ConnectedHostSession): Promise<void> {
    try {
      const [bots, flows] = await Promise.all([
        session.rpc.invoke<Array<Record<string, unknown>>>('bots.list').catch(() => []),
        session.rpc.invoke<Array<Record<string, unknown>>>('flows.list').catch(() => []),
      ]);
      await saveSkeletonFromLists(hostId, bots, flows);
    } catch (err) {
      poolLog.debug('Failed to persist remote offline skeleton cache', {
        hostId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async function syncFullSessionState(hostId: string, session: ConnectedHostSession): Promise<void> {
    const fullTopics: RemoteTopic[] = ['host:status', 'attention:inbox', 'flows:overview', ...viewedTopics];
    const uniqueFullTopics = [...new Set(fullTopics)];

    if (session.rpc.hasNegotiatedCapability('sync-v1')) {
      const [, snapshot] = await Promise.all([
        session.rpc.subscribe(uniqueFullTopics, 5_000),
        session.rpc.invoke<Record<string, unknown>>('remote.syncSnapshot', {}).catch(() => null),
      ]);
      if (sessions.get(hostId) !== session) return;
      subscribedViewedByHost.set(hostId, new Set(viewedTopics));
      if (snapshot && snapshot.unchanged !== true) {
        warmSnapshotByHost.set(hostId, { fetchedAt: now(), data: snapshot });
        const attentions = Array.isArray(snapshot.attentions) ? (snapshot.attentions as RemoteAttentionSummary[]) : [];
        pool.updateHostAttentions(hostId, attentions);
        if (snapshot.hostSummary && typeof snapshot.hostSummary === 'object') {
          const hs = snapshot.hostSummary as {
            hostVersion?: unknown;
            hostCommit?: unknown;
            effectiveAcl?: EffectiveAclView;
          };
          if (hs.effectiveAcl) aclByHost.set(hostId, hs.effectiveAcl);
          const prevBuild = buildInfoByHost.get(hostId);
          buildInfoByHost.set(hostId, {
            hostVersion: typeof hs.hostVersion === 'string' && hs.hostVersion ? hs.hostVersion : prevBuild?.hostVersion,
            hostCommit: typeof hs.hostCommit === 'string' && hs.hostCommit ? hs.hostCommit : prevBuild?.hostCommit,
          });
        }
        void saveSkeletonFromLists(hostId, snapshot.bots, snapshot.flows, {
          botGroups: snapshot.botGroups,
          flowGroups: snapshot.flowGroups,
          sidebarPrefs: snapshot.sidebarPrefs,
          groupChats: snapshot.groupChats,
        }).catch(() => {});
        return;
      }
    } else {
      await session.rpc.subscribe(uniqueFullTopics, 5_000);
      if (sessions.get(hostId) !== session) return;
      subscribedViewedByHost.set(hostId, new Set(viewedTopics));
    }

    const reconciled = await reconcileReconnectedHost({ rpc: session.rpc });
    if (sessions.get(hostId) !== session) return;
    pool.updateHostAttentions(hostId, reconciled.pendingAttentions);
    if (reconciled.acl) {
      aclByHost.set(hostId, reconciled.acl);
    }
    if (reconciled.hostSummary && typeof reconciled.hostSummary === 'object') {
      const hs = reconciled.hostSummary as { hostVersion?: unknown; hostCommit?: unknown };
      const prevBuild = buildInfoByHost.get(hostId);
      buildInfoByHost.set(hostId, {
        hostVersion: typeof hs.hostVersion === 'string' && hs.hostVersion ? hs.hostVersion : prevBuild?.hostVersion,
        hostCommit: typeof hs.hostCommit === 'string' && hs.hostCommit ? hs.hostCommit : prevBuild?.hostCommit,
      });
    }
    if (hostId === activeHostId) {
      void refreshOfflineSkeleton(hostId, session);
    }
  }

  function verifyHostResponsivenessAfterTimeout(hostId: string, session: ConnectedHostSession): void {
    if (sessions.get(hostId) !== session || probingResponsiveness.has(hostId)) return;
    probingResponsiveness.add(hostId);
    // Single-flight liveness probe after an RPC_TIMEOUT:
    // if the remote host does not answer a lightweight summary probe within 3s, tear down the
    // half-open session immediately so recovery performs a clean re-handshake.
    void session.rpc
      .invoke('remote.hostSummary', {}, options.responsivenessProbeTimeoutMs ?? 3_000)
      .catch(() => {
        if (sessions.get(hostId) === session) {
          session.close(1001, 'rpc_timeout_recovery');
        }
      })
      .finally(() => {
        probingResponsiveness.delete(hostId);
      });
  }

  async function bootstrapConnectedSession(
    hostId: string,
    session: ConnectedHostSession,
    initialMode: 'full' | 'presence',
  ): Promise<void> {
    if (sessions.get(hostId) !== session) return;
    const effectiveMode: 'full' | 'presence' = hostId === activeHostId ? 'full' : initialMode;
    try {
      if (effectiveMode === 'full') {
        await syncFullSessionState(hostId, session);
        return;
      }
      await session.rpc.subscribe([...PRESENCE_TOPICS], 5_000);
      if (sessions.get(hostId) !== session) return;
      const reconciled = await reconcileReconnectedHost({ rpc: session.rpc });
      if (sessions.get(hostId) !== session) return;
      pool.updateHostAttentions(hostId, reconciled.pendingAttentions);
      if (reconciled.acl) {
        aclByHost.set(hostId, reconciled.acl);
      }
    } catch (err) {
      poolLog.warn('Failed to sync presence session state for remote host', {
        hostId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const pool = createMultiHostPool<RemoteAttentionSummary>({
    workspaceCache: options.storage.workspaceCache,
    now,
    async connectHost(profile: HostPoolProfile, mode: 'full' | 'presence', _reason, signal?: AbortSignal) {
      if (signal?.aborted) {
        throw new RemoteProtocolError('TRANSPORT_ABORTED');
      }
      const cred = await options.storage.loadCredential(profile.hostId);
      if (signal?.aborted) {
        throw new RemoteProtocolError('TRANSPORT_ABORTED');
      }
      if (!cred) {
        throw new RemoteProtocolError('INVALID_CREDENTIAL');
      }

      let closedNaturally = false;
      let sessionRef: ConnectedHostSession | undefined;
      const connectStartedAt = now();
      const isReconnect = connectedHostsSeen.has(profile.hostId);
      let session: ConnectedHostSession;
      try {
        session = await connectPairedHost({
          crypto,
          compression,
          cred,
          dynamicLanHint: profile.dynamicLanHint,
          dynamicOverlayHints: profile.overlayHints,
          networkKind,
          appVersion,
          capabilities: DESKTOP_REMOTE_CAPABILITY_LIST,
          lanTimeoutMs: options.lanTimeoutMs,
          overallTimeoutMs: options.connectTimeoutMs ?? 15_000,
          signal,
          createSocket,
          onHostOfflineStandby: (standby) => pool.attachHostStandby(profile.hostId, standby),
          onRpcTimeout: () => {
            if (sessionRef) {
              verifyHostResponsivenessAfterTimeout(profile.hostId, sessionRef);
            }
          },
          onClosed(code, reason) {
            if (closedNaturally) return;
            if (sessions.get(profile.hostId) === session) {
              sessions.delete(profile.hostId);
              pool.reportHostClosed(profile.hostId, code, reason);
            }
          },
        });
        connectedHostsSeen.add(profile.hostId);
        options.onConnectOutcome?.({
          route: session.route,
          outcome: 'connected',
          isReconnect,
          totalMs: now() - connectStartedAt,
        });
      } catch (connectErr) {
        if (!signal?.aborted) {
          options.onConnectOutcome?.({
            route: 'none',
            outcome: 'failed',
            isReconnect,
            totalMs: now() - connectStartedAt,
            error: connectErr,
          });
        }
        throw connectErr;
      }
      sessionRef = session;

      if (signal?.aborted) {
        closedNaturally = true;
        session.close(1000, 'connect_aborted');
        throw new RemoteProtocolError('TRANSPORT_ABORTED');
      }

      if (session.ready.overlayHints?.length) {
        pool.updateHostOverlayHints(profile.hostId, session.ready.overlayHints);
        const prevOverlay = cred.overlayHints ?? [];
        const nextOverlay = session.ready.overlayHints;
        const changed =
          prevOverlay.length !== nextOverlay.length || prevOverlay.some((item, idx) => item !== nextOverlay[idx]);
        if (changed) {
          void options.storage.saveCredential({ ...cred, overlayHints: [...nextOverlay] }).catch(() => {});
        }
      }

      const effectiveMode: 'full' | 'presence' = profile.hostId === activeHostId ? 'full' : mode;
      sessions.set(profile.hostId, session);
      const handle = attachSessionListeners(profile.hostId, session, effectiveMode);

      // Wrap handle.close so intentional replacements don't trigger disconnect recovery.
      const originalClose = handle.close.bind(handle);
      handle.close = (reason?: string) => {
        closedNaturally = true;
        originalClose(reason);
      };

      // Do not block the `connecting -> online` state transition on post-connect topic subscriptions
      // or reconciliation RPCs; run them asynchronously with bounded timeouts instead.
      void bootstrapConnectedSession(profile.hostId, session, effectiveMode);

      return handle;
    },
    async onHostRevoked(hostId: string) {
      await wipeHostCompletely(hostId, true);
    },
    onChange: () => {
      let activeJustCameOnline = false;
      for (const snap of pool.getSnapshot()) {
        const isOnline = snap.connectionState.kind === 'online';
        const wasOnline = lastOnlineByHost.get(snap.profile.hostId) === true;
        lastOnlineByHost.set(snap.profile.hostId, isOnline);
        if (isOnline && !wasOnline && snap.profile.hostId === activeHostId) {
          activeJustCameOnline = true;
        }
      }
      emit();
      if (activeJustCameOnline && activeHostId !== 'local') {
        options.onActiveHostOnline?.(activeHostId);
      }
    },
  });

  async function wipeHostCompletely(hostId: string, fromRevocation: boolean): Promise<void> {
    const existingSession = sessions.get(hostId);
    if (existingSession) {
      sessions.delete(hostId);
      existingSession.close(1000, fromRevocation ? 'device_revoked' : 'host_removed');
    }
    pool.removeHost(hostId);
    indexByHost.delete(hostId);
    aclByHost.delete(hostId);
    buildInfoByHost.delete(hostId);
    await options.storage.deleteCredential(hostId);
    await options.storage.workspaceCache.wipeHost(hostId);

    if (startupTarget.mode === 'host' && startupTarget.hostId === hostId) {
      startupTarget = { mode: 'local' };
    }
    if (lastActiveHostId === hostId) {
      lastActiveHostId = 'local';
    }
    if (activeHostId === hostId) {
      activeHostId = 'local';
    }
    if (fromRevocation) {
      lastRevokedHostId = hostId;
    }
    saveIndexState();
    emit();
    if (fromRevocation) {
      options.onHostRevoked?.(hostId);
    }
  }

  async function maybeSilentUpgradeToLan(hostId: string, dynamicLanHint: string): Promise<void> {
    if (upgradingLanHosts.has(hostId)) return;
    const snap = pool.getSnapshot().find((s) => s.profile.hostId === hostId);
    if (!snap) return;

    // If disconnected/reconnecting, let the controller retry immediately with the fresh dynamicLanHint.
    if (snap.connectionState.kind !== 'online') {
      void pool.onNetworkChange(networkKind);
      return;
    }
    // Already on LAN with same hint -> nothing to do.
    if (snap.connectionState.route === 'lan') return;

    upgradingLanHosts.add(hostId);
    try {
      const cred = await options.storage.loadCredential(hostId);
      if (!cred) return;
      let closedNaturally = false;
      const upgraded = await connectPairedHost({
        crypto,
        compression,
        cred,
        dynamicLanHint,
        networkKind: 'wifi',
        appVersion,
        capabilities: DESKTOP_REMOTE_CAPABILITY_LIST,
        lanTimeoutMs: options.lanTimeoutMs ?? 1_500,
        forceLanOnly: true,
        createSocket,
        onClosed(code, reason) {
          if (closedNaturally) return;
          if (sessions.get(hostId) === upgraded) {
            sessions.delete(hostId);
            pool.reportHostClosed(hostId, code, reason);
          }
        },
      });

      const targetMode: 'full' | 'presence' = hostId === activeHostId ? 'full' : 'presence';
      await upgraded.rpc.subscribe(
        targetMode === 'full' ? ['host:status', 'attention:inbox', 'flows:overview'] : [...PRESENCE_TOPICS],
      );

      sessions.set(hostId, upgraded);
      const nextHandle = attachSessionListeners(hostId, upgraded, targetMode);
      const originalClose = nextHandle.close.bind(nextHandle);
      nextHandle.close = (reason?: string) => {
        closedNaturally = true;
        originalClose(reason);
      };

      pool.replaceHostHandle(hostId, nextHandle);
      emit();
    } catch (err) {
      poolLog.debug('LAN upgrade probe failed; keeping existing relay session', {
        hostId,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      upgradingLanHosts.delete(hostId);
    }
  }

  function handleMdnsDiscovered(discovered: DiscoveredLanHost): void {
    let matchedHostId: string | undefined;
    for (const entry of indexByHost.values()) {
      const fp = computeHostPubKeyFingerprint(entry.hostPubKey);
      if (fp && fp === discovered.fingerprint) {
        matchedHostId = entry.hostId;
        break;
      }
    }
    if (matchedHostId) {
      const changed = pool.updateHostLanHint(matchedHostId, discovered.lanHint);
      if (changed) {
        void maybeSilentUpgradeToLan(matchedHostId, discovered.lanHint);
      }
    }
    emit();
  }

  const mdns =
    options.mdnsBrowser ??
    createMdnsLanBrowser({
      enabled: options.mdnsEnabled,
      now,
      onDiscovered: handleMdnsDiscovered,
      onRemoved: () => emit(),
    });

  // Register existing paired hosts into pool.
  for (const entry of [...indexByHost.values()].sort((a, b) => a.order - b.order)) {
    pool.addHost({
      hostId: entry.hostId,
      alias: entry.alias,
      hostPubKey: entry.hostPubKey,
      relayUrl: entry.relayUrl,
      lanHint: entry.lanHint,
      lastConnectedAt: entry.lastConnectedAt,
      order: entry.order,
    });
  }

  // Resolve initial activeHostId according to persisted startupTarget (Light-Client auto-connect).
  if (startupTarget.mode === 'host' && indexByHost.has(startupTarget.hostId)) {
    activeHostId = startupTarget.hostId;
  } else if (startupTarget.mode === 'last_used' && lastActiveHostId !== 'local' && indexByHost.has(lastActiveHostId)) {
    activeHostId = lastActiveHostId;
  } else {
    activeHostId = 'local';
  }

  function start(): void {
    if (started) return;
    started = true;
    mdns.start();
    if (indexByHost.size > 0) {
      pool.start(activeHostId !== 'local' ? activeHostId : undefined);
      if (activeHostId === 'local') {
        void pool.demoteAllToPresence({ cancelConnecting: false });
      }
    }
  }

  function stop(): void {
    started = false;
    pendingPairing?.abort.abort();
    pendingPairing = undefined;
    mdns.stop();
    pool.stopAll();
    for (const s of sessions.values()) s.close(1000, 'client_stopped');
    sessions.clear();
  }

  async function selectHost(
    targetHostId: string | 'local',
  ): Promise<{ activeHostId: string | 'local'; reusedConnection: boolean }> {
    if (targetHostId === 'local') {
      const prevHostId = activeHostId;
      activeHostId = 'local';
      lastActiveHostId = 'local';
      try {
        saveIndexState();
      } catch {
        // Never allow persistence errors to block escaping back to the local workspace.
      }
      if (prevHostId !== 'local') {
        sessions.get(prevHostId)?.rpc.cancelPending('switched_to_local');
        pool.cancelConnecting(prevHostId, 'switched_to_local');
      }
      // Demote in the background without awaiting any remote RPCs so returning to local is instantaneous.
      void pool.demoteAllToPresence({ cancelConnecting: true });
      emit();
      return { activeHostId: 'local', reusedConnection: true };
    }
    if (!indexByHost.has(targetHostId)) {
      throw new RemoteProtocolError('HOST_NOT_FOUND');
    }
    const prevHostId = activeHostId;
    activeHostId = targetHostId;
    lastActiveHostId = targetHostId;
    saveIndexState();
    if (prevHostId !== 'local' && prevHostId !== targetHostId) {
      sessions.get(prevHostId)?.rpc.cancelPending('host_switched');
    }
    const res = await pool.switchActiveHost(targetHostId);
    emit();
    return { activeHostId: targetHostId, reusedConnection: res.reusedConnection };
  }

  async function pairWithUri(input: {
    pairUri: string;
    alias?: string;
    setAsStartupTarget?: boolean;
  }): Promise<{ hostId: string; alias: string; verifyCode: string }> {
    if (pendingPairing) {
      pendingPairing.abort.abort();
      pendingPairing = undefined;
    }

    const payload = parsePairUri(input.pairUri);
    if (!payload) {
      throw new RemoteProtocolError('INVALID_PAIR_URI');
    }
    const abort = new AbortController();
    let capturedVerifyCode = '';

    try {
      const { credential: cred, verifyCode } = await executePairingSubmission({
        crypto,
        payload,
        deviceName,
        platform,
        clientKind: 'desktop',
        fetchImpl: options.fetchImpl,
        signal: abort.signal,
        onPhase(phase, info) {
          capturedVerifyCode = info.verifyCode;
          pendingPairing = {
            abort,
            view: {
              pairId: payload.joinCode,
              hostName: input.alias?.trim() || 'TideHand Host',
              verifyCode: info.verifyCode,
              status: phase,
            },
          };
          emit();
        },
      });
      capturedVerifyCode = verifyCode;

      const alias = input.alias?.trim() || cred.hostName || 'Remote TideHand';
      const existing = indexByHost.get(cred.hostId);
      const order = existing?.order ?? indexByHost.size;
      const entry: StoredRemoteHostIndexEntry = {
        hostId: cred.hostId,
        alias,
        hostName: cred.hostName,
        hostPubKey: cred.hostPubKey,
        relayUrl: cred.relayUrl,
        lanHint: cred.lanHint,
        deviceId: cred.deviceId,
        pairedAt: cred.pairedAt,
        order,
      };
      await options.storage.saveCredential(cred);
      indexByHost.set(cred.hostId, entry);
      if (input.setAsStartupTarget) {
        startupTarget = { mode: 'host', hostId: cred.hostId };
      }
      saveIndexState();

      pool.addHost({
        hostId: entry.hostId,
        alias: entry.alias,
        hostPubKey: entry.hostPubKey,
        relayUrl: entry.relayUrl,
        lanHint: entry.lanHint,
        order: entry.order,
      });

      // Immediately switch to the newly paired host and start connecting.
      activeHostId = cred.hostId;
      lastActiveHostId = cred.hostId;
      saveIndexState();
      if (!started) {
        start();
      } else {
        await pool.switchActiveHost(cred.hostId);
      }
      emit();
      return { hostId: cred.hostId, alias, verifyCode: capturedVerifyCode };
    } finally {
      const activePending = pendingPairing as { view: PendingDesktopPairingView; abort: AbortController } | undefined;
      if (activePending?.abort === abort) {
        pendingPairing = undefined;
        emit();
      }
    }
  }

  function cancelPairing(): { cancelled: boolean } {
    if (!pendingPairing) return { cancelled: false };
    pendingPairing.abort.abort();
    pendingPairing = undefined;
    emit();
    return { cancelled: true };
  }

  function renameHost(hostId: string, alias: string): { hostId: string; alias: string } {
    const entry = indexByHost.get(hostId);
    if (!entry) throw new RemoteProtocolError('HOST_NOT_FOUND');
    const clean = alias.trim().slice(0, 80);
    if (!clean) throw new RemoteProtocolError('INVALID_INPUT');
    entry.alias = clean;
    saveIndexState();
    pool.addHost({
      hostId: entry.hostId,
      alias: entry.alias,
      hostPubKey: entry.hostPubKey,
      relayUrl: entry.relayUrl,
      lanHint: entry.lanHint,
      lastConnectedAt: entry.lastConnectedAt,
      order: entry.order,
    });
    emit();
    return { hostId, alias: clean };
  }

  async function removeHost(hostId: string): Promise<{ removed: boolean }> {
    if (!indexByHost.has(hostId)) return { removed: false };
    await wipeHostCompletely(hostId, false);
    return { removed: true };
  }

  function setStartupTarget(next: RemoteStartupTarget): RemoteStartupTarget {
    if (next.mode === 'host' && !indexByHost.has(next.hostId)) {
      throw new RemoteProtocolError('HOST_NOT_FOUND');
    }
    startupTarget = next;
    saveIndexState();
    emit();
    return startupTarget;
  }

  function getSession(hostId: string): ConnectedHostSession | undefined {
    return sessions.get(hostId);
  }

  async function waitForSession(hostId: string, timeoutMs = 4_000): Promise<ConnectedHostSession | undefined> {
    const immediate = sessions.get(hostId);
    if (immediate) return immediate;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
      const found = sessions.get(hostId);
      if (found) return found;
    }
    return undefined;
  }

  function tryReadWarmSnapshotSlice(
    hostId: string,
    action: string,
    input: Record<string, unknown>,
  ): { hit: true; value: unknown } | { hit: false } {
    if (Object.keys(input).length > 0) return { hit: false };
    const cached = warmSnapshotByHost.get(hostId);
    if (!cached) return { hit: false };
    if (now() - cached.fetchedAt > WARM_SNAPSHOT_TTL_MS) {
      warmSnapshotByHost.delete(hostId);
      return { hit: false };
    }
    const data = cached.data;
    if (action === 'attention.list' && Array.isArray(data.attentions)) return { hit: true, value: data.attentions };
    if (action === 'botGroups.list' && Array.isArray(data.botGroups)) return { hit: true, value: data.botGroups };
    if (action === 'flowGroups.list' && Array.isArray(data.flowGroups)) return { hit: true, value: data.flowGroups };
    if (action === 'sidebarPrefs.get' && data.sidebarPrefs !== undefined)
      return { hit: true, value: data.sidebarPrefs };
    if (action === 'groupChats.list' && Array.isArray(data.groupChats)) return { hit: true, value: data.groupChats };
    return { hit: false };
  }

  async function setViewedTopics(topics: readonly string[]): Promise<{ topics: RemoteTopic[] }> {
    const next = new Set<RemoteTopic>();
    for (const raw of topics) {
      if (typeof raw !== 'string') continue;
      if (!isValidRemoteTopic(raw)) continue;
      if (raw === 'host:status' || raw === 'attention:inbox' || raw === 'flows:overview') continue;
      next.add(raw);
      if (next.size >= MAX_VIEWED_TOPICS) break;
    }
    viewedTopics.clear();
    for (const t of next) viewedTopics.add(t);

    if (activeHostId === 'local') {
      return { topics: [...viewedTopics] };
    }
    const hostId = activeHostId;
    const session = sessions.get(hostId);
    if (!session) {
      return { topics: [...viewedTopics] };
    }
    const prev = subscribedViewedByHost.get(hostId) ?? new Set<RemoteTopic>();
    const toUnsub = [...prev].filter((t) => !next.has(t));
    const toSub = [...next].filter((t) => !prev.has(t));
    subscribedViewedByHost.set(hostId, new Set(next));

    await Promise.all([
      toUnsub.length > 0 ? session.rpc.unsubscribe(toUnsub, 3_000).catch(() => {}) : Promise.resolve(),
      toSub.length > 0 ? session.rpc.subscribe(toSub, 5_000).catch(() => {}) : Promise.resolve(),
    ]);
    return { topics: [...viewedTopics] };
  }

  async function invokeHost<T = unknown>(
    hostId: string,
    action: string,
    input: Record<string, unknown> = {},
  ): Promise<T> {
    const session = sessions.get(hostId);
    if (!session) {
      throw new RemoteProtocolError('HOST_OFFLINE', { hostId });
    }
    const warm = tryReadWarmSnapshotSlice(hostId, action, input);
    if (warm.hit) {
      return warm.value as T;
    }
    if (
      !action.endsWith('.list') &&
      !action.endsWith('.get') &&
      !action.endsWith('.page') &&
      action !== 'remote.hostSummary'
    ) {
      warmSnapshotByHost.delete(hostId);
    }
    const result = await session.rpc.invoke<T>(action, input);

    // Opportunistically update offline read-only skeleton cache for key reads.
    if (
      action === 'bots.list' ||
      action === 'flows.list' ||
      action === 'conversations.list' ||
      action === 'conversations.page'
    ) {
      void updateOfflineCacheSlice(hostId, action, input, result);
    }
    return result;
  }

  async function updateOfflineCacheSlice(
    hostId: string,
    action: string,
    input: Record<string, unknown>,
    result: unknown,
  ): Promise<void> {
    try {
      if (action === 'bots.list' && Array.isArray(result)) {
        const bots: CachedBotSkeleton[] = (result as Array<Record<string, unknown>>)
          .filter((b) => typeof b.id === 'string' && typeof b.name === 'string')
          .map((b) => ({
            id: String(b.id),
            name: String(b.name),
            ...(typeof b.role === 'string' ? { role: b.role } : {}),
            ...(typeof b.avatarColor === 'string' ? { avatarColor: b.avatarColor } : {}),
            ...(typeof b.groupId === 'string' && b.groupId ? { groupId: b.groupId } : {}),
            ...(typeof b.archived === 'boolean' ? { archived: b.archived } : {}),
            ...(typeof b.updatedAt === 'number' ? { updatedAt: b.updatedAt } : {}),
          }));
        await options.storage.workspaceCache.saveSkeleton(hostId, { bots });
      } else if (action === 'flows.list' && Array.isArray(result)) {
        const flows: CachedFlowSkeleton[] = (result as Array<Record<string, unknown>>)
          .filter((t) => typeof t.id === 'string' && typeof t.name === 'string')
          .map((t) => ({
            id: String(t.id),
            name: String(t.name),
            ...(typeof t.goal === 'string' ? { goal: t.goal } : {}),
            ...(typeof t.groupId === 'string' && t.groupId ? { groupId: t.groupId } : {}),
            ...(typeof t.archived === 'boolean' ? { archived: t.archived } : {}),
            ...(typeof t.paused === 'boolean' ? { paused: t.paused } : {}),
            ...(typeof t.updatedAt === 'number' ? { updatedAt: t.updatedAt } : {}),
          }));
        await options.storage.workspaceCache.saveSkeleton(hostId, { flows });
      } else if (
        action === 'conversations.page' &&
        typeof input.sessionId === 'string' &&
        result &&
        typeof result === 'object'
      ) {
        const items = (result as { items?: unknown }).items;
        if (Array.isArray(items)) {
          const messages = (items as Array<Record<string, unknown>>)
            .filter((m) => (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string')
            .map((m) => ({
              id: typeof m.id === 'string' ? m.id : '',
              role: m.role as 'user' | 'assistant',
              text: String(m.text),
              createdAt: typeof m.createdAt === 'number' ? m.createdAt : now(),
            }));
          await options.storage.workspaceCache.saveSessionSnapshot(hostId, {
            botId: typeof input.botId === 'string' ? input.botId : '',
            sessionId: input.sessionId,
            lastSeq: messages.length,
            updatedAt: now(),
            messages,
          });
        }
      }
    } catch {
      // Ignore cache write errors.
    }
  }

  async function readOfflineCache(hostId: string): Promise<WorkspaceFrameDocument | null> {
    return options.storage.workspaceCache.read(hostId);
  }

  function getPublicState(): RemoteClientsPublicState {
    const snapshot = pool.getSnapshot();
    const snapById = new Map(snapshot.map((s) => [s.profile.hostId, s]));
    const fpToHostId = new Map<string, string>();
    const hosts: RemoteHostPublicEntry[] = [...indexByHost.values()]
      .sort((a, b) => a.order - b.order)
      .map((entry) => {
        const fp = computeHostPubKeyFingerprint(entry.hostPubKey) ?? '';
        if (fp) fpToHostId.set(fp, entry.hostId);
        const snap = snapById.get(entry.hostId);
        const connectionState: ConnectionState = snap?.connectionState ?? { kind: 'host_offline', reason: 'offline' };
        const route: TransportMode | undefined = connectionState.kind === 'online' ? connectionState.route : undefined;
        return {
          hostId: entry.hostId,
          alias: entry.alias,
          hostName: entry.hostName,
          fingerprint: fp,
          relayUrl: entry.relayUrl,
          lanHint: entry.lanHint,
          dynamicLanHint: snap?.profile.dynamicLanHint,
          activeEndpoint: snap?.profile.activeEndpoint,
          pairedAt: entry.pairedAt,
          lastConnectedAt: snap?.profile.lastConnectedAt ?? entry.lastConnectedAt,
          connectionState,
          route,
          subscriptionMode: snap?.subscriptionMode ?? 'disconnected',
          pendingAttentionCount: snap?.pendingAttentionCount ?? 0,
          effectiveAcl: aclByHost.get(entry.hostId),
          ...(sessions.get(entry.hostId)?.ready.capabilities
            ? { capabilities: [...sessions.get(entry.hostId)!.ready.capabilities!] }
            : {}),
          ...(buildInfoByHost.get(entry.hostId)?.hostVersion
            ? { hostVersion: buildInfoByHost.get(entry.hostId)!.hostVersion }
            : {}),
          ...(buildInfoByHost.get(entry.hostId)?.hostCommit
            ? { hostCommit: buildInfoByHost.get(entry.hostId)!.hostCommit }
            : {}),
        };
      });

    const discoveredLanHosts: DiscoveredLanHostView[] = mdns.listDiscovered().map((d) => ({
      instanceName: d.instanceName,
      fingerprint: d.fingerprint,
      lanHint: d.lanHint,
      alreadyPairedHostId: fpToHostId.get(d.fingerprint),
    }));

    return {
      activeHostId,
      startupTarget,
      hosts,
      discoveredLanHosts,
      ...(pendingPairing ? { pendingPairing: pendingPairing.view } : {}),
      ...(lastRevokedHostId ? { lastRevokedHostId } : {}),
    };
  }

  return {
    get activeHostId() {
      return activeHostId;
    },
    mdns,
    start,
    stop,
    selectHost,
    pairWithUri,
    cancelPairing,
    renameHost,
    removeHost,
    setStartupTarget,
    getSession,
    waitForSession,
    setViewedTopics,
    invokeHost,
    readOfflineCache,
    getPublicState,
    async onNetworkChange(kind: MobileNetworkKind) {
      networkKind = kind;
      await pool.onNetworkChange(kind);
    },
    async onSystemSuspend() {
      await pool.onAppStateChange('background');
    },
    async onSystemResume() {
      await pool.onAppStateChange('active');
    },
  };
}

export type DesktopRemoteClientPool = ReturnType<typeof createDesktopRemoteClientPool>;
