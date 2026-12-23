import type {
  EmbeddingProtocol,
  EmbeddingProviderMode,
  EmbeddingSettingsRecord,
  EmbeddingStatusSnapshot,
  EmbeddingTestResult,
  PublicEmbeddingSettings,
} from '../../../shared/embeddings';
import { HostError, type Data, type Handlers, type Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { getVectorBackendForStore } from '../../storage/vector-store';
import { isLoopbackUrl, isMagpiePreset } from '../magpie';
import type { OAuthService } from '../oauth';
import { credentialsFor } from '../settings';
import type { Connection, Credentials, Secrets } from '../types';
import {
  discoverEmbeddingProviders,
  inferEmbeddingProtocolForConnection,
  requestEmbeddingsBatch,
  resolveConnectionEmbeddingEndpoint,
} from './client';
import {
  computeEmbeddingModelFingerprint,
  EMBEDDING_CUSTOM_SECRET_ID,
  EMBEDDING_TEST_TIMEOUT_MS,
  normalizeEmbeddingBaseUrl,
  validateEmbeddingModelId,
  type ResolvedEmbeddingTarget,
} from './types';

export const EMBEDDING_SETTINGS_ID = 'default' as const;

const OAUTH_UNSUPPORTED_ERROR =
  'OAuth connections are not supported for semantic search embeddings; choose an API-key or local connection.';

function urlOriginOrNull(raw?: string): string | null {
  if (!raw?.trim()) return null;
  try {
    return new URL(raw.trim()).origin;
  } catch {
    return null;
  }
}

export function defaultEmbeddingSettings(): EmbeddingSettingsRecord {
  return {
    id: EMBEDDING_SETTINGS_ID,
    enabled: false,
    mode: 'disabled',
    protocol: 'openai-embeddings',
    modelId: '',
    updatedAt: 0,
  };
}

export function readEmbeddingSettings(store: Store): EmbeddingSettingsRecord {
  const row = store.get<EmbeddingSettingsRecord>(STORE_TABLES.embedding_settings, EMBEDDING_SETTINGS_ID);
  if (!row) return defaultEmbeddingSettings();
  return {
    ...defaultEmbeddingSettings(),
    ...row,
    id: EMBEDDING_SETTINGS_ID,
  };
}

function assertLocalHostOwnerOnly(input: Data): void {
  const origin =
    input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
      ? (input.origin as Data)
      : undefined;
  const principalId =
    typeof origin?.principalId === 'string' && origin.principalId.trim() ? origin.principalId.trim() : 'owner';
  if (
    principalId !== 'owner' ||
    origin?.deviceId ||
    origin?.source === 'remote' ||
    origin?.kind === 'remote_mobile' ||
    origin?.kind === 'remote_desktop'
  ) {
    throw new HostError('FORBIDDEN', { reason: 'Semantic search settings are restricted to the local host owner.' });
  }
}

export function buildPublicEmbeddingSettings(store: Store, record: EmbeddingSettingsRecord): PublicEmbeddingSettings {
  let effectiveEndpoint: string | undefined;
  let protocol: EmbeddingProtocol = record.protocol;
  if (record.mode === 'connection' && record.connectionId) {
    const conn = store.get<Connection>(STORE_TABLES.model_connections, record.connectionId);
    if (conn && !conn.removed && conn.authMode !== 'oauth') {
      effectiveEndpoint = resolveConnectionEmbeddingEndpoint(conn);
      protocol = inferEmbeddingProtocolForConnection(conn);
    }
  } else if (record.mode === 'custom' && record.baseUrl) {
    effectiveEndpoint = record.baseUrl;
  }

  const isLoopback = effectiveEndpoint ? isLoopbackUrl(effectiveEndpoint) : undefined;
  const modelFingerprint =
    record.enabled && effectiveEndpoint && record.modelId && record.dimensions && record.dimensions > 0
      ? computeEmbeddingModelFingerprint({
          protocol,
          endpoint: effectiveEndpoint,
          modelId: record.modelId,
          dims: record.dimensions,
        })
      : undefined;

  return {
    enabled: record.enabled,
    mode: record.mode,
    ...(record.connectionId ? { connectionId: record.connectionId } : {}),
    protocol,
    ...(record.baseUrl ? { baseUrl: record.baseUrl } : {}),
    modelId: record.modelId,
    hasApiKey: Boolean(record.secretId),
    ...(record.dimensions ? { dimensions: record.dimensions } : {}),
    ...(modelFingerprint ? { modelFingerprint } : {}),
    ...(effectiveEndpoint ? { effectiveEndpoint } : {}),
    ...(isLoopback !== undefined ? { isLoopback } : {}),
    updatedAt: record.updatedAt,
  };
}

/**
 * Resolves active embedding provider credentials and endpoint from either a
 * configured TideHand `Connection` or a custom endpoint + `Secrets` API key.
 */
export async function resolveEmbeddingTarget(
  store: Store,
  secrets: Secrets,
  options: {
    oauth?: OAuthService;
    override?: Partial<EmbeddingSettingsRecord> & { apiKey?: string };
    requireEnabled?: boolean;
  } = {},
): Promise<ResolvedEmbeddingTarget | null> {
  const base = readEmbeddingSettings(store);
  const settings: EmbeddingSettingsRecord = {
    ...base,
    ...(options.override ?? {}),
    id: EMBEDDING_SETTINGS_ID,
  };
  const requireEnabled = options.requireEnabled !== false;
  if (requireEnabled && (!settings.enabled || settings.mode === 'disabled')) {
    return null;
  }
  const rawModelId = settings.modelId.trim();
  if (!rawModelId) return null;

  if (settings.mode === 'connection') {
    if (!settings.connectionId) return null;
    const conn = store.get<Connection>(STORE_TABLES.model_connections, settings.connectionId);
    if (!conn || conn.removed || !conn.enabled || conn.disconnected || conn.authMode === 'oauth') return null;
    const rawEndpoint = resolveConnectionEmbeddingEndpoint(conn);
    if (!rawEndpoint) return null;
    let endpoint: string;
    let modelId: string;
    const protocol = inferEmbeddingProtocolForConnection(conn);
    try {
      endpoint = normalizeEmbeddingBaseUrl(rawEndpoint);
      modelId = validateEmbeddingModelId(rawModelId, protocol);
    } catch {
      return null;
    }
    const creds: Credentials = await credentialsFor(secrets, conn, options.oauth).catch((): Credentials => ({}));
    return {
      protocol,
      endpoint,
      modelId,
      ...(creds.apiKey ? { apiKey: creds.apiKey } : {}),
      ...(creds.headers ? { headers: creds.headers } : {}),
      isLoopback: isLoopbackUrl(endpoint),
      ...(settings.dimensions ? { dims: settings.dimensions } : {}),
      connectionId: conn.id,
      isMagpie: isMagpiePreset(conn.presetId),
    };
  }

  if (settings.mode === 'custom') {
    const rawEndpoint = settings.baseUrl?.trim();
    if (!rawEndpoint) return null;
    const protocol: EmbeddingProtocol =
      settings.protocol === 'gemini-embeddings' ? 'gemini-embeddings' : 'openai-embeddings';
    let endpoint: string;
    let modelId: string;
    try {
      endpoint = normalizeEmbeddingBaseUrl(rawEndpoint);
      modelId = validateEmbeddingModelId(rawModelId, protocol);
    } catch {
      return null;
    }
    let apiKey =
      typeof options.override?.apiKey === 'string' && options.override.apiKey.trim()
        ? options.override.apiKey.trim()
        : undefined;
    // Only reuse the stored custom API key when no override baseUrl is supplied or its origin matches the saved baseUrl.
    const overrideBaseUrl =
      typeof options.override?.baseUrl === 'string' && options.override.baseUrl.trim()
        ? options.override.baseUrl.trim()
        : undefined;
    const canReuseSavedSecret =
      !overrideBaseUrl ||
      (urlOriginOrNull(endpoint) !== null && urlOriginOrNull(endpoint) === urlOriginOrNull(base.baseUrl));
    if (!apiKey && canReuseSavedSecret && base.secretId) {
      try {
        apiKey = (await secrets.get(base.secretId))?.trim() || undefined;
      } catch {
        apiKey = undefined;
      }
    }
    return {
      protocol,
      endpoint,
      modelId,
      ...(apiKey ? { apiKey } : {}),
      isLoopback: isLoopbackUrl(endpoint),
      ...(settings.dimensions ? { dims: settings.dimensions } : {}),
    };
  }

  return null;
}

export interface EmbeddingSettingsHandlersDeps {
  store: Store;
  secrets: Secrets;
  oauth?: OAuthService;
  fetchImpl?: typeof fetch;
  getIndexerStatus?: () => { indexing: boolean; queueDepth: number; lastError?: string; lastIndexedAt?: number };
  onSettingsChanged?: () => void;
  onRequestRebuild?: () => void;
  onIndexCleared?: () => void;
  now?: () => number;
}

export function createEmbeddingSettingsHandlers(deps: EmbeddingSettingsHandlersDeps): Handlers {
  const { store, secrets, oauth, fetchImpl } = deps;
  const nowFn = deps.now ?? Date.now;

  function buildStatus(): EmbeddingStatusSnapshot {
    const record = readEmbeddingSettings(store);
    const pub = buildPublicEmbeddingSettings(store, record);
    const backend = getVectorBackendForStore(store);
    const stats = backend?.getStats(pub.modelFingerprint) ?? {
      totalVectors: 0,
      projectChunkCount: 0,
      memoryCount: 0,
      messageCount: 0,
      activeModelVectors: 0,
      staleModelVectors: 0,
      estimatedBytes: 0,
      ...(pub.modelFingerprint ? { modelFingerprint: pub.modelFingerprint } : {}),
    };
    const runtime = deps.getIndexerStatus?.() ?? { indexing: false, queueDepth: 0 };
    return {
      settings: pub,
      stats,
      indexing: runtime.indexing,
      queueDepth: runtime.queueDepth,
      ...(runtime.lastError ? { lastError: runtime.lastError } : {}),
      ...(runtime.lastIndexedAt ? { lastIndexedAt: runtime.lastIndexedAt } : {}),
    };
  }

  return {
    'embeddings.getSettings': (input) => {
      assertLocalHostOwnerOnly(input);
      return buildPublicEmbeddingSettings(store, readEmbeddingSettings(store));
    },

    'embeddings.saveSettings': async (input) => {
      assertLocalHostOwnerOnly(input);
      const current = readEmbeddingSettings(store);
      const rawMode = typeof input.mode === 'string' ? input.mode.trim() : current.mode;
      if (rawMode !== 'disabled' && rawMode !== 'connection' && rawMode !== 'custom') {
        throw new HostError('INVALID_FIELD', { field: 'mode' });
      }
      const mode: EmbeddingProviderMode = rawMode;
      const enabled = mode !== 'disabled' && (input.enabled !== undefined ? input.enabled === true : true);
      const rawProtocol = typeof input.protocol === 'string' ? input.protocol.trim() : current.protocol;
      if (rawProtocol !== 'openai-embeddings' && rawProtocol !== 'gemini-embeddings') {
        throw new HostError('INVALID_FIELD', { field: 'protocol' });
      }
      const protocol: EmbeddingProtocol = rawProtocol;
      const rawModelId = typeof input.modelId === 'string' ? input.modelId.trim() : current.modelId.trim();

      let connectionId: string | undefined;
      let baseUrl: string | undefined;
      let secretId = current.secretId;
      let effectiveProtocol: EmbeddingProtocol = protocol;

      if (input.clearApiKey === true && secretId) {
        await secrets.remove(secretId).catch(() => {});
        secretId = undefined;
      }

      if (mode === 'connection') {
        connectionId =
          typeof input.connectionId === 'string' && input.connectionId.trim()
            ? input.connectionId.trim().slice(0, 128)
            : current.connectionId;
        if (enabled && !connectionId) {
          throw new HostError('INVALID_FIELD', { field: 'connectionId', reason: 'Connection is required.' });
        }
        if (connectionId) {
          const conn = store.get<Connection>(STORE_TABLES.model_connections, connectionId);
          if (!conn || conn.removed) {
            throw new HostError('MODEL_CONNECTION_MISSING', { connectionId });
          }
          if (conn.authMode === 'oauth') {
            throw new HostError('INVALID_FIELD', { field: 'connectionId', reason: OAUTH_UNSUPPORTED_ERROR });
          }
          effectiveProtocol = inferEmbeddingProtocolForConnection(conn);
          const connEndpoint = resolveConnectionEmbeddingEndpoint(conn);
          if (enabled && connEndpoint) {
            normalizeEmbeddingBaseUrl(connEndpoint);
          }
        }
      } else if (mode === 'custom') {
        const rawUrl = typeof input.baseUrl === 'string' ? input.baseUrl.trim() : (current.baseUrl ?? '');
        if (enabled && !rawUrl) {
          throw new HostError('INVALID_FIELD', { field: 'baseUrl', reason: 'Base URL is required.' });
        }
        if (rawUrl) {
          baseUrl = normalizeEmbeddingBaseUrl(rawUrl);
        }
        const prevOrigin = urlOriginOrNull(current.baseUrl);
        const nextOrigin = urlOriginOrNull(baseUrl);
        const originChanged = Boolean(secretId && prevOrigin !== nextOrigin);

        if (input.clearApiKey === true) {
          if (secretId) {
            await secrets.remove(secretId).catch(() => {});
          }
          secretId = undefined;
        } else if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
          await secrets.set(EMBEDDING_CUSTOM_SECRET_ID, input.apiKey.trim());
          secretId = EMBEDDING_CUSTOM_SECRET_ID;
        } else if (originChanged) {
          if (secretId) {
            await secrets.remove(secretId).catch(() => {});
          }
          secretId = undefined;
        }
      }

      if (enabled && !rawModelId) {
        throw new HostError('INVALID_FIELD', { field: 'modelId', reason: 'Embedding model ID is required.' });
      }
      const modelId = rawModelId ? validateEmbeddingModelId(rawModelId, effectiveProtocol) : '';

      const configChanged =
        current.mode !== mode ||
        current.connectionId !== connectionId ||
        current.baseUrl !== baseUrl ||
        current.protocol !== protocol ||
        current.modelId !== modelId;

      const nextDimensions =
        typeof input.dimensions === 'number' && Number.isInteger(input.dimensions) && input.dimensions > 0
          ? input.dimensions
          : configChanged
            ? undefined
            : current.dimensions;

      const next: EmbeddingSettingsRecord = {
        id: EMBEDDING_SETTINGS_ID,
        enabled,
        mode,
        ...(connectionId ? { connectionId } : {}),
        protocol,
        ...(baseUrl ? { baseUrl } : {}),
        modelId,
        ...(secretId ? { secretId } : {}),
        ...(nextDimensions ? { dimensions: nextDimensions } : {}),
        updatedAt: nowFn(),
      };

      store.put<EmbeddingSettingsRecord>(STORE_TABLES.embedding_settings, next);
      deps.onSettingsChanged?.();
      if (enabled && configChanged) {
        deps.onRequestRebuild?.();
      }
      return buildPublicEmbeddingSettings(store, next);
    },

    'embeddings.testConnection': async (input): Promise<EmbeddingTestResult> => {
      assertLocalHostOwnerOnly(input);
      const startedAt = Date.now();
      const current = readEmbeddingSettings(store);
      const override: Partial<EmbeddingSettingsRecord> & { apiKey?: string } = {};
      if (typeof input.mode === 'string') {
        const m = input.mode.trim();
        if (m !== 'disabled' && m !== 'connection' && m !== 'custom') {
          throw new HostError('INVALID_FIELD', { field: 'mode' });
        }
        override.mode = m;
      }
      if (typeof input.connectionId === 'string') override.connectionId = input.connectionId.trim();
      if (typeof input.protocol === 'string') {
        const p = input.protocol.trim();
        if (p !== 'openai-embeddings' && p !== 'gemini-embeddings') {
          throw new HostError('INVALID_FIELD', { field: 'protocol' });
        }
        override.protocol = p;
      }
      if (typeof input.baseUrl === 'string' && input.baseUrl.trim()) {
        override.baseUrl = normalizeEmbeddingBaseUrl(input.baseUrl);
      }
      if (typeof input.modelId === 'string') override.modelId = input.modelId.trim();
      if (typeof input.apiKey === 'string' && input.apiKey.trim()) override.apiKey = input.apiKey.trim();

      const effectiveMode = override.mode ?? current.mode;
      let effectiveProtocol: EmbeddingProtocol = override.protocol ?? current.protocol;
      if (effectiveMode === 'connection') {
        const connId = override.connectionId ?? current.connectionId;
        if (connId) {
          const conn = store.get<Connection>(STORE_TABLES.model_connections, connId);
          if (conn && !conn.removed) {
            if (conn.authMode === 'oauth') {
              return {
                ok: false,
                latencyMs: Date.now() - startedAt,
                error: OAUTH_UNSUPPORTED_ERROR,
              };
            }
            effectiveProtocol = inferEmbeddingProtocolForConnection(conn);
          }
        }
      }
      const candidateModelId = (override.modelId ?? current.modelId).trim();
      if (candidateModelId) {
        validateEmbeddingModelId(candidateModelId, effectiveProtocol);
      }

      const target = await resolveEmbeddingTarget(store, secrets, {
        oauth,
        override: Object.keys(override).length > 0 ? override : undefined,
        requireEnabled: false,
      });
      if (!target) {
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          error: 'Embedding provider or model is not configured.',
        };
      }

      try {
        const res = await requestEmbeddingsBatch(target, ['TideHand semantic search connectivity check'], {
          timeoutMs: EMBEDDING_TEST_TIMEOUT_MS,
          fetchImpl,
        });
        const modelFingerprint = computeEmbeddingModelFingerprint({
          protocol: target.protocol,
          endpoint: target.endpoint,
          modelId: target.modelId,
          dims: res.dims,
        });

        // Persist probed dimensions if testing the currently active saved config.
        if (current.enabled && current.modelId === target.modelId && current.dimensions !== res.dims) {
          store.put<EmbeddingSettingsRecord>(STORE_TABLES.embedding_settings, {
            ...current,
            dimensions: res.dims,
            updatedAt: nowFn(),
          });
          deps.onSettingsChanged?.();
        }

        return {
          ok: true,
          dims: res.dims,
          latencyMs: res.latencyMs,
          modelFingerprint,
          isLoopback: target.isLoopback,
        };
      } catch (err) {
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          isLoopback: target.isLoopback,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },

    'embeddings.discoverProviders': async (input) => {
      assertLocalHostOwnerOnly(input);
      const providers = await discoverEmbeddingProviders(store, { fetchImpl });
      return { providers };
    },

    'embeddings.getStatus': (input) => {
      assertLocalHostOwnerOnly(input);
      return buildStatus();
    },

    'embeddings.rebuildIndex': (input) => {
      assertLocalHostOwnerOnly(input);
      deps.onRequestRebuild?.();
      store.emitScopeChange?.('embedding_settings', false);
      return { started: true, status: buildStatus() };
    },

    'embeddings.clearIndex': (input) => {
      assertLocalHostOwnerOnly(input);
      const backend = getVectorBackendForStore(store);
      const deleted = backend?.clearAll() ?? 0;
      deps.onIndexCleared?.();
      store.emitScopeChange?.('embedding_settings', false);
      return { cleared: true, deleted, status: buildStatus() };
    },
  };
}
