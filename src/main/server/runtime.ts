import { chmodSync, mkdirSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { isPairingSafeDirectUrl, normalizeDirectEndpointHint } from '@tidehand/remote-protocol';
import { HostError, type Data } from '../../shared/host';
import { modelProtocol, providerPreset } from '../../shared/provider-presets';
import { createCoreHost, type CoreHost } from '../core/host';
import { resolveMainBuildCommit } from '../core/build-info';
import { trustSystemCertificates } from '../desktop/system-certificates';
import { createLogger } from '../diagnostics/logger';
import { createDomains } from '../domains';
import { createModels, type DispatchConnectionAvailability } from '../models';
import { createModelOutboundTransport } from '../models/outbound-transport';
import { registerModelNetworkFetch } from '../models/proxy-env';
import { fetchRuntimeAssetNode } from '../models/runtimes/node-fetch';
import { registerFfmpegVideoTranscoderIfAvailable } from '../platform/ffmpeg-video-transcoder';
import { getActiveVideoTranscoder } from '../platform/video-transcoder';
import { registerStorageLayout } from '../policy/storage-layout';
import type { PushDeliveryMode, RelayMode } from '../remote/devices';
import { startControlSocket, type ControlSocketHandle } from './control-socket';
import { createFileSecretBackend } from './file-secrets';
import { STORE_TABLES } from '../../shared/store-tables';

declare const __TIDEHAND_TEST_BUILD__: boolean | undefined;

const serverLog = createLogger('server');

export interface HeadlessServerOptions {
  dataDir?: string;
  assetsDir?: string;
  host?: string;
  port?: number;
  publicUrl?: string;
  customDirectEndpoints?: string[];
  relayMode?: RelayMode;
  relayUrl?: string;
  relayPin?: string;
  relayRegisterSecret?: string;
  pushMode?: PushDeliveryMode;
  hostName?: string;
  trustProxy?: boolean;
  trustedProxyCidrs?: string[];
  advertiseMdns?: boolean;
  masterKeyRaw?: string;
  appVersion?: string;
  gitCommit?: string;
  controlSocketPath?: string;
  /** Optional live model connection availability hook for remote/revoked failover. */
  modelAvailability?: DispatchConnectionAvailability;
  /** Disable Unix control socket (e.g. for embedded unit tests). */
  disableControlSocket?: boolean;
}

export interface HeadlessServerHandle {
  dataDir: string;
  workspaceDir: string;
  controlSocketPath?: string;
  host: CoreHost;
  getStatus(): Promise<HeadlessServerStatus>;
  close(): Promise<void>;
}

export interface HeadlessServerStatus {
  mode: 'headless';
  appVersion: string;
  gitCommit: string;
  dataDir: string;
  nodeVersion: string;
  platform: NodeJS.Platform;
  arch: string;
  hostId: string;
  hostName: string;
  fingerprint: string;
  listen: {
    listening: boolean;
    port?: number;
    lanHint?: string;
  };
  direct: {
    enabled: boolean;
    endpoints: string[];
    customEndpoints: string[];
    tailscaleDetected: boolean;
    tailscaleDnsName?: string;
  };
  relay: {
    mode: RelayMode;
    url: string;
    status: string;
  };
  pushDeliveryMode: PushDeliveryMode;
  activeConnections: Array<{ deviceId: string; route: 'lan' | 'overlay' | 'relay' }>;
  pairedDeviceCount: number;
  pendingPairingCount: number;
  botCount: number;
  modelConnectionCount: number;
}

export function resolveDefaultServerDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.TIDEHAND_DATA_DIR?.trim();
  if (fromEnv) return fromEnv;
  return join(homedir(), '.tidehand-server');
}

export function resolveControlSocketPath(dataDir: string): string {
  return join(dataDir, 'control.sock');
}

/**
 * Starts TideHand as a standalone headless Node.js server (zero Electron dependencies).
 * Suitable for Linux VPS, Docker containers, home servers, and systemd services.
 */
export async function startHeadlessServer(options: HeadlessServerOptions = {}): Promise<HeadlessServerHandle> {
  const caResult = trustSystemCertificates();
  if (caResult.applied) {
    serverLog.info('Loaded OS CA certificates into Node TLS store', { addedCount: caResult.addedCount });
  }
  const modelTransport = createModelOutboundTransport();
  registerModelNetworkFetch(modelTransport.fetch);

  const dataDir = resolve(options.dataDir ?? resolveDefaultServerDataDir());
  const workspaceDir = join(dataDir, 'workspace');
  const rawAssetsDir = options.assetsDir?.trim() || process.env.TIDEHAND_USER_ASSETS_DIR?.trim();
  if (rawAssetsDir && !isAbsolute(rawAssetsDir)) {
    throw new HostError('INVALID_DIRECTORY', {
      field: 'assetsDir',
      reason: 'User assets directory must be an absolute path.',
    });
  }
  const assetsDir = rawAssetsDir ? resolve(rawAssetsDir) : join(dataDir, 'assets');
  const relFromWs = relative(workspaceDir, assetsDir);
  const relWsFromAssets = relative(assetsDir, workspaceDir);
  if (
    relFromWs === '' ||
    (!relFromWs.startsWith('..') && !isAbsolute(relFromWs)) ||
    relWsFromAssets === '' ||
    (!relWsFromAssets.startsWith('..') && !isAbsolute(relWsFromAssets))
  ) {
    throw new HostError('INVALID_DIRECTORY', {
      field: 'assetsDir',
      reason: 'User assets directory must be physically disjoint from the host workspace state directory.',
    });
  }
  registerStorageLayout(workspaceDir, { userAssetsRoot: assetsDir });
  const logsDir = join(dataDir, 'logs');
  const crashDumpsDir = join(dataDir, 'crash-dumps');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });
  mkdirSync(assetsDir, { recursive: true, mode: 0o700 });
  mkdirSync(logsDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    chmodSync(dataDir, 0o700);
    chmodSync(workspaceDir, 0o700);
    chmodSync(assetsDir, 0o700);
    chmodSync(logsDir, 0o700);
  }

  const secretBackend = createFileSecretBackend({
    dataDir,
    masterKeyRaw: options.masterKeyRaw,
  });
  if (!(await secretBackend.isAvailable())) {
    throw new HostError('KEYCHAIN_UNAVAILABLE');
  }

  const listenHost = options.host ?? process.env.TIDEHAND_SERVER_HOST?.trim() ?? '127.0.0.1';
  const listenPort =
    options.port !== undefined
      ? options.port
      : process.env.TIDEHAND_SERVER_PORT
        ? Number(process.env.TIDEHAND_SERVER_PORT)
        : 49218;
  const trustProxy =
    options.trustProxy ?? (process.env.TIDEHAND_TRUST_PROXY === '1' || process.env.TIDEHAND_TRUST_PROXY === 'true');
  const envTrustedProxies = process.env.TIDEHAND_TRUSTED_PROXIES?.trim()
    ? process.env.TIDEHAND_TRUSTED_PROXIES.split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
  const trustedProxyCidrs = options.trustedProxyCidrs ?? envTrustedProxies;
  const appVersion = options.appVersion ?? process.env.npm_package_version ?? '0.1.0';
  const isPackagedBuild = typeof __TIDEHAND_TEST_BUILD__ === 'boolean' ? !__TIDEHAND_TEST_BUILD__ : false;
  const gitCommit = resolveMainBuildCommit({
    override: options.gitCommit,
    isPackaged: isPackagedBuild,
  });

  if (!getActiveVideoTranscoder()) {
    registerFfmpegVideoTranscoderIfAvailable();
  }

  const coreHost = createCoreHost(
    workspaceDir,
    {
      autoSyncModelCatalog: true,
      domains: createDomains,
      models: (store, secrets, trackProcess) =>
        createModels(store, secrets, {
          runtimeRoot: join(workspaceDir, 'model-runtimes'),
          trackProcess,
          fetchAsset: fetchRuntimeAssetNode,
        }),
      ...(options.modelAvailability ? { modelAvailability: options.modelAvailability } : {}),
      platform: {
        secretBackend,
        fetchRuntimeAsset: fetchRuntimeAssetNode,
      },
      remoteOptions: {
        lanHost: listenHost,
        lanPort: Number.isInteger(listenPort) && listenPort >= 0 ? listenPort : 49218,
        advertiseMdns: options.advertiseMdns ?? false,
        trustProxy,
        ...(trustedProxyCidrs ? { trustedProxyCidrs } : {}),
        ...(options.relayUrl ? { defaultRelayUrl: options.relayUrl } : {}),
      },
      diagnostics: {
        logDir: logsDir,
        crashDumpsDir,
        appVersion,
        gitCommit,
        isPackaged: isPackagedBuild,
      },
    },
    () => undefined,
    () => undefined,
  );

  function unwrapHostResponse<T>(res: { ok: boolean; value?: unknown; error?: { code: string; details?: Data } }): T {
    if (!res.ok) {
      throw new HostError(res.error?.code ?? 'HOST_ERROR', res.error?.details);
    }
    return res.value as T;
  }

  // Configure remote access settings before starting listeners.
  // Preserve persisted settings across restarts unless explicitly overridden via CLI/env.
  const hasPersistedRemoteSettings = Boolean(coreHost.store.get(STORE_TABLES.remote_settings, 'remote-mobile'));
  const existingRemote = coreHost.remote.service.devices.getSettings();
  const desiredHostName = options.hostName?.trim() || process.env.TIDEHAND_HOST_NAME?.trim() || hostname();
  const publicUrl = options.publicUrl?.trim() || process.env.TIDEHAND_PUBLIC_URL?.trim();
  const explicitDirects = [...(options.customDirectEndpoints ?? [])];
  if (publicUrl) {
    const normalized = normalizeDirectEndpointHint(publicUrl);
    if (!normalized || !isPairingSafeDirectUrl(normalized)) {
      await coreHost.shutdown();
      throw new HostError('INVALID_DIRECT_ENDPOINT', { endpoint: publicUrl });
    }
    if (!explicitDirects.includes(normalized)) {
      explicitDirects.unshift(normalized);
    }
  }

  const explicitRelayUrl = options.relayUrl?.trim() || process.env.TIDEHAND_RELAY_URL?.trim();
  const explicitRelayModeRaw = options.relayMode ?? (process.env.TIDEHAND_RELAY_MODE?.trim() || undefined);
  const explicitRelayMode: RelayMode | undefined =
    explicitRelayModeRaw === 'lan_only' || explicitRelayModeRaw === 'custom' || explicitRelayModeRaw === 'default'
      ? explicitRelayModeRaw
      : undefined;
  if (explicitRelayModeRaw && !explicitRelayMode) {
    await coreHost.shutdown();
    throw new HostError('INVALID_INPUT', { field: 'relayMode' });
  }

  const explicitPushModeRaw = options.pushMode ?? (process.env.TIDEHAND_PUSH_MODE?.trim() || undefined);
  const explicitPushMode: PushDeliveryMode | undefined =
    explicitPushModeRaw === 'auto' ||
    explicitPushModeRaw === 'official_blind_proxy' ||
    explicitPushModeRaw === 'disabled'
      ? explicitPushModeRaw
      : undefined;
  if (explicitPushModeRaw && !explicitPushMode) {
    await coreHost.shutdown();
    throw new HostError('INVALID_INPUT', { field: 'pushMode' });
  }

  try {
    if (!existingRemote.hostName && desiredHostName) {
      unwrapHostResponse(await coreHost.invoke('remote.setHostName', { hostName: desiredHostName }));
    } else if (options.hostName?.trim()) {
      unwrapHostResponse(await coreHost.invoke('remote.setHostName', { hostName: options.hostName.trim() }));
    }

    if (explicitDirects.length > 0) {
      unwrapHostResponse(
        await coreHost.invoke('remote.setDirectAccess', {
          allowOverlayDirect: true,
          customDirectEndpoints: explicitDirects,
        }),
      );
    }

    if (explicitPushMode) {
      unwrapHostResponse(await coreHost.invoke('remote.setPushDeliveryMode', { pushDeliveryMode: explicitPushMode }));
    } else if (!hasPersistedRemoteSettings) {
      unwrapHostResponse(await coreHost.invoke('remote.setPushDeliveryMode', { pushDeliveryMode: 'disabled' }));
    }

    const effectiveRelayMode: RelayMode | undefined =
      explicitRelayMode ?? (explicitRelayUrl ? 'custom' : !hasPersistedRemoteSettings ? 'lan_only' : undefined);
    if (effectiveRelayMode === 'custom') {
      const targetRelayUrl = explicitRelayUrl || existingRemote.customRelayUrl;
      if (!targetRelayUrl) {
        throw new HostError('INVALID_RELAY_URL');
      }
      const explicitRelayPin = (options.relayPin ?? process.env.TIDEHAND_RELAY_PIN)?.trim();
      const explicitRegisterSecret = options.relayRegisterSecret?.trim();
      unwrapHostResponse(
        await coreHost.invoke('remote.setRelayMode', {
          relayMode: 'custom',
          customRelayUrl: targetRelayUrl,
          ...(explicitRelayPin ? { customRelaySpkiPin: explicitRelayPin } : {}),
          ...(explicitRegisterSecret ? { customRelayRegisterSecret: explicitRegisterSecret } : {}),
        }),
      );
    } else if (effectiveRelayMode === 'lan_only') {
      unwrapHostResponse(await coreHost.invoke('remote.setRelayMode', { relayMode: 'lan_only' }));
    } else if (effectiveRelayMode === 'default') {
      unwrapHostResponse(await coreHost.invoke('remote.setRelayMode', { relayMode: 'default' }));
    }

    // Enable remote access and wake the core host.
    unwrapHostResponse(await coreHost.invoke('remote.setEnabled', { enabled: true }));
  } catch (err) {
    await coreHost.shutdown();
    await modelTransport.close();
    throw err;
  }
  coreHost.resume(true);

  async function getStatus(): Promise<HeadlessServerStatus> {
    const state = await coreHost.remote.service.getState();
    const bots = coreHost.store.list(STORE_TABLES.bots);
    const modelRes = await coreHost.invoke('models.list', {});
    const connections =
      modelRes.ok &&
      modelRes.value &&
      typeof modelRes.value === 'object' &&
      Array.isArray((modelRes.value as Data).connections)
        ? ((modelRes.value as Data).connections as unknown[])
        : [];
    return {
      mode: 'headless',
      appVersion,
      gitCommit,
      dataDir,
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      hostId: state.identity.hostId,
      hostName: state.identity.hostName,
      fingerprint: state.identity.fingerprint,
      listen: {
        listening: state.lan.listening,
        port: state.lan.port,
        lanHint: state.lan.lanHint,
      },
      direct: {
        enabled: state.overlay.enabled,
        endpoints: state.overlay.endpoints,
        customEndpoints: state.overlay.customEndpoints,
        tailscaleDetected: state.overlay.tailscaleDetected,
        ...(state.overlay.tailscaleDnsName ? { tailscaleDnsName: state.overlay.tailscaleDnsName } : {}),
      },
      relay: {
        mode: state.relay.mode,
        url: state.relay.url,
        status: state.relay.status,
      },
      pushDeliveryMode: state.settings.pushDeliveryMode ?? 'auto',
      activeConnections: state.activeConnections,
      pairedDeviceCount: state.devices.filter((d) => d.status !== 'revoked').length,
      pendingPairingCount: state.pendingPairings.length,
      botCount: bots.length,
      modelConnectionCount: connections.length,
    };
  }

  let controlSocket: ControlSocketHandle | undefined;
  if (!options.disableControlSocket) {
    const sockPath = options.controlSocketPath ?? resolveControlSocketPath(dataDir);
    controlSocket = await startControlSocket(sockPath, {
      getStatus,
      startPairing: async () => unwrapHostResponse(await coreHost.invoke('remote.startPairing', {})),
      cancelPairing: async (input) => unwrapHostResponse(await coreHost.invoke('remote.cancelPairing', input)),
      listPendingPairings: async () => (await coreHost.remote.service.getState()).pendingPairings,
      decidePairing: async (input) => unwrapHostResponse(await coreHost.invoke('remote.decidePairing', input)),
      listDevices: async () => (await coreHost.remote.service.getState()).devices,
      revokeDevice: async (input) => unwrapHostResponse(await coreHost.invoke('remote.revokeDevice', input)),
      listModels: async () => unwrapHostResponse(await coreHost.invoke('models.list', {})),
      addApiKeyModel: async (input) => {
        const rawPresetId =
          typeof input.presetId === 'string' && input.presetId.trim() ? input.presetId.trim() : undefined;
        const presetAliasMap: Record<string, string> = {
          openai: 'openai-api',
          anthropic: 'anthropic-api',
          xai: 'xai-api',
        };
        const resolvedPresetId = rawPresetId ? (presetAliasMap[rawPresetId.toLowerCase()] ?? rawPresetId) : undefined;
        const preset = resolvedPresetId ? providerPreset(resolvedPresetId) : undefined;
        const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
        if (!apiKey) throw new HostError('INVALID_INPUT', { field: 'apiKey' });
        const name = (typeof input.name === 'string' && input.name.trim()) || preset?.name || 'API Provider';
        const baseUrl = (typeof input.baseUrl === 'string' && input.baseUrl.trim()) || preset?.baseUrl;
        const protocol =
          typeof input.protocol === 'string' && input.protocol.trim()
            ? modelProtocol(input.protocol.trim())
            : (preset?.protocol ?? 'openai-chat');
        const saved = unwrapHostResponse<Data>(
          await coreHost.invoke('models.saveConnection', {
            name,
            kind: 'pi',
            ...(preset ? { presetId: preset.id } : {}),
            ...(baseUrl ? { baseUrl } : {}),
            protocol,
            apiKey,
          }),
        );
        const manualModel = typeof input.modelId === 'string' ? input.modelId.trim() : '';
        if (manualModel && typeof saved.id === 'string') {
          unwrapHostResponse(
            await coreHost.invoke('models.saveManualModel', {
              connectionId: saved.id,
              modelId: manualModel,
            }),
          );
        }
        return saved;
      },
      configureDirect: async (input) => {
        if (Array.isArray(input.customDirectEndpoints) || typeof input.allowOverlayDirect === 'boolean') {
          unwrapHostResponse(
            await coreHost.invoke('remote.setDirectAccess', {
              ...(typeof input.allowOverlayDirect === 'boolean'
                ? { allowOverlayDirect: input.allowOverlayDirect }
                : {}),
              ...(Array.isArray(input.customDirectEndpoints)
                ? { customDirectEndpoints: input.customDirectEndpoints }
                : {}),
            }),
          );
        }
        if (input.relayMode === 'lan_only' || input.relayMode === 'custom' || input.relayMode === 'default') {
          unwrapHostResponse(
            await coreHost.invoke('remote.setRelayMode', {
              relayMode: input.relayMode,
              ...(typeof input.customRelayUrl === 'string' ? { customRelayUrl: input.customRelayUrl } : {}),
              ...(typeof input.customRelaySpkiPin === 'string' ? { customRelaySpkiPin: input.customRelaySpkiPin } : {}),
              ...(typeof input.customRelayRegisterSecret === 'string'
                ? { customRelayRegisterSecret: input.customRelayRegisterSecret }
                : {}),
            }),
          );
        }
        if (
          input.pushDeliveryMode === 'auto' ||
          input.pushDeliveryMode === 'official_blind_proxy' ||
          input.pushDeliveryMode === 'disabled'
        ) {
          unwrapHostResponse(
            await coreHost.invoke('remote.setPushDeliveryMode', {
              pushDeliveryMode: input.pushDeliveryMode,
            }),
          );
        }
        return getStatus();
      },
    });
  }

  serverLog.info('TideHand headless server listening', {
    dataDir,
    port: coreHost.remote.service.lanServer?.port,
    directEndpoints: coreHost.remote.service.getActiveOverlayHints(),
    relayMode: coreHost.remote.service.devices.getSettings().relayMode,
  });

  return {
    dataDir,
    workspaceDir,
    controlSocketPath: controlSocket?.socketPath,
    host: coreHost,
    getStatus,
    async close() {
      if (controlSocket) {
        await controlSocket.close();
        controlSocket = undefined;
      }
      await coreHost.shutdown();
      await modelTransport.close();
    },
  };
}
