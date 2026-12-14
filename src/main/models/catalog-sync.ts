import { createHash } from 'node:crypto';
import { HostError, type Data, type Handler, type Store } from '../../shared/host';
import { providerPreset } from '../../shared/provider-presets';
import { isMagpiePreset } from './magpie';
import { enrichListedModel, enrichStoredModel } from './metadata-catalog';
import { isTrustedCloudPresetHost, normalizeBase } from './network';
import { providerFamily } from './provider-pools';
import { modelSupportsTools, TABLE } from './routes';
import { asText, type Connection, type ListedModel, type Model, validModelId as modelId } from './types';

export const DEFAULT_CATALOG_REFRESH_TIMEOUT_MS = 6_000;
export const DEFAULT_BATCH_REFRESH_CONCURRENCY = 4;
export const DEFAULT_BATCH_REFRESH_BUDGET_MS = 12_000;

export function modelRecordKey(connectionId: string, id: string): string {
  return createHash('sha256')
    .update(JSON.stringify([connectionId, id]))
    .digest('hex');
}

export function publicModel(model: Model, connection?: Connection, dataRoot?: string): Data {
  const m = enrichStoredModel(model, connection, dataRoot);
  return {
    ...m,
    ...m.overrides,
    tools: connection ? modelSupportsTools(connection, m) : m.tools,
    id: m.modelId,
    fast: !!m.fastTier,
  };
}

export function canonicalModelKey(connection: Connection, id: string, supplied?: string): string {
  if (supplied) return supplied;
  return (providerFamily(connection)?.key ?? connection.id) + '/' + id;
}

export function storedPresetForConnection(connection: Connection) {
  const base = connection.baseUrl ? connection.baseUrl.replace(/\/+$/u, '').toLowerCase() : '';
  const isLegacyGemini =
    connection.protocol === 'openai-chat' &&
    (base === 'https://generativelanguage.googleapis.com/v1beta/openai' ||
      base === 'https://generativelanguage.googleapis.com/v1beta');
  const preset = connection.presetId
    ? providerPreset(connection.presetId)
    : isLegacyGemini
      ? providerPreset('google-gemini-api')
      : undefined;
  if (!preset) return undefined;
  if (preset.protocol === connection.protocol) {
    return preset.baseUrl === connection.baseUrl || isTrustedCloudPresetHost(preset.id, connection.baseUrl)
      ? preset
      : undefined;
  }
  if (
    (preset.id === 'minimax-cn' || preset.id === 'minimax-global') &&
    connection.protocol === 'anthropic-messages' &&
    isTrustedCloudPresetHost(preset.id, connection.baseUrl)
  ) {
    return preset;
  }
  return preset.id === 'google-gemini-api' && isLegacyGemini ? preset : undefined;
}

export function resolveModelFacts(connection: Connection, entry: ListedModel, dataRoot?: string): ListedModel {
  const preset = storedPresetForConnection(connection);
  const declared = preset?.models.find((item) => item.modelId === entry.modelId && item.available);
  const sameProtocol = preset?.protocol === connection.protocol;
  const endpoint = sameProtocol ? declared?.endpoint : undefined;
  const sameOrigin = endpoint && preset?.baseUrl && new URL(endpoint).origin === new URL(preset.baseUrl).origin;
  const base = {
    ...declared,
    ...entry,
    name: entry.name,
    contextWindow: entry.contextWindow ?? declared?.contextWindow,
    maxOutput: entry.maxOutput ?? declared?.maxOutput,
    images: entry.images ?? declared?.images,
    efforts: entry.efforts?.length ? entry.efforts : declared?.efforts,
    endpoint: sameOrigin ? normalizeBase(endpoint) : undefined,
    protocol: sameProtocol ? declared?.protocol : undefined,
  };
  return enrichListedModel(base, connection, dataRoot);
}

export interface SyncCatalogOptions {
  fingerprint?: string;
  authPassed?: boolean;
  /** Explicit catalogStatus override (e.g., `'unverified'` for static preset seeds). */
  catalogStatusOverride?: Connection['catalogStatus'];
}

/**
 * Persists a discovered or seeded model catalog for a connection at its current
 * `identityEpoch`, updating `catalogStatus` honestly (`'passed'` only when at
 * least one model was supplied, otherwise `'unverified'`) and marking synced
 * catalog models as `configured: true` so they are immediately routable and
 * eligible for automatic default selection.
 */
export function syncConnectionCatalog(
  store: Store,
  writeProbe: (connection: Connection, changes: Partial<Connection>) => void,
  connection: Connection,
  models: ListedModel[],
  options: SyncCatalogOptions = {},
  dataRoot?: string,
): Data[] {
  const { fingerprint, authPassed, catalogStatusOverride } = options;
  const nextCatalogStatus: Connection['catalogStatus'] =
    catalogStatusOverride ?? (models.length > 0 ? 'passed' : 'unverified');

  writeProbe(connection, {
    catalogStatus: nextCatalogStatus,
    error: undefined,
    ...(authPassed ? { authStatus: 'passed' } : {}),
    ...(fingerprint
      ? {
          authStatus: 'passed',
          accountFingerprint: fingerprint,
          pendingLogin: false,
        }
      : {}),
  });

  const existing = store
    .list<Model>(TABLE.model)
    .filter((item) => item.connectionId === connection.id && item.identityEpoch === connection.identityEpoch);
  const incoming = new Map(models.map((model) => [modelId(model.modelId), model]));
  const oldById = new Map(existing.map((item) => [item.modelId, item]));
  const isDynamicGateway = isMagpiePreset(connection.presetId);

  for (const item of existing) {
    if (
      (connection.kind === 'codex' ||
        connection.kind === 'opencode' ||
        connection.kind === 'antigravity' ||
        isDynamicGateway) &&
      item.source === 'catalog' &&
      !incoming.has(item.modelId)
    ) {
      store.put(TABLE.model, { ...item, available: false });
    }
  }

  for (const [id, listed] of incoming) {
    const entry = resolveModelFacts(connection, listed, dataRoot);
    const old = oldById.get(id);
    const toolsSupported = isDynamicGateway
      ? entry.tools !== undefined
        ? entry.tools
        : Boolean(old?.tools)
      : Boolean(old?.tools || entry.tools === true);
    store.put<Model>(TABLE.model, {
      id: old?.id ?? modelRecordKey(connection.id, id),
      connectionId: connection.id,
      identityEpoch: connection.identityEpoch,
      modelId: id,
      name: asText(entry.name, 256),
      modelKey: canonicalModelKey(connection, id, entry.modelKey),
      source: old?.source ?? 'catalog',
      available: true,
      verified: old?.verified ?? false,
      configured: true,
      tools: toolsSupported,
      images: entry.images ?? old?.images,
      efforts: entry.efforts ?? old?.efforts ?? [],
      fastTier: entry.fastTier,
      price: old?.price ?? entry.price,
      contextWindow: entry.contextWindow ?? old?.contextWindow,
      maxOutput: entry.maxOutput ?? old?.maxOutput,
      hidden: old?.hidden,
      disabled: old?.disabled,
      overrides: old?.overrides,
      endpoint: entry.endpoint ?? old?.endpoint,
      protocol: entry.protocol ?? old?.protocol,
      supplierLabel: entry.supplierLabel ?? old?.supplierLabel,
      opaqueRoute: entry.opaqueRoute ?? old?.opaqueRoute,
    });
  }

  return store
    .list<Model>(TABLE.model)
    .filter(
      (item) =>
        item.connectionId === connection.id && item.identityEpoch === connection.identityEpoch && item.available,
    )
    .map((item) => publicModel(item, connection, dataRoot));
}

/**
 * Carries forward all available models when a `pi` connection changes only its
 * local `executionHarness` (`pi` / `claude` / `codex`). Keeping `identityEpoch`
 * incremented isolates harness sessions while preventing the model catalogue
 * from resetting to zero.
 */
export function migrateConnectionModelsAcrossEpoch(
  store: Store,
  connectionId: string,
  previousEpoch: number,
  nextEpoch: number,
): number {
  if (previousEpoch === nextEpoch) return 0;
  const existing = store
    .list<Model>(TABLE.model)
    .filter((item) => item.connectionId === connectionId && item.identityEpoch === previousEpoch && item.available);
  for (const item of existing) {
    store.put<Model>(TABLE.model, {
      ...item,
      identityEpoch: nextEpoch,
    });
  }
  return existing.length;
}

/**
 * Executes a best-effort, timeout-bounded `models.refreshCatalog` call after
 * connection creation or import so callers never stall indefinitely when an
 * upstream server is slow or temporarily offline.
 */
export async function runBoundedCatalogRefresh(
  refreshCatalog: Handler | undefined,
  connectionId: string | undefined,
  timeoutMs = DEFAULT_CATALOG_REFRESH_TIMEOUT_MS,
): Promise<boolean> {
  if (!refreshCatalog || !connectionId) return false;
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new HostError('MODEL_PROTOCOL_TIMEOUT')), timeoutMs);
      timer.unref?.();
      Promise.resolve(refreshCatalog({ connectionId }))
        .then(() => {
          clearTimeout(timer);
          resolve();
        })
        .catch((err) => {
          clearTimeout(timer);
          reject(err);
        });
    });
    return true;
  } catch {
    // Best-effort post-save/import catalog discovery; caller preserves saved connection state.
    return false;
  }
}

/**
 * Refreshes a batch of newly imported connections with bounded concurrency and
 * a shared total wall-clock budget so offline endpoints never stall bulk
 * imports indefinitely.
 */
export async function runBoundedCatalogRefreshBatch(
  refreshCatalog: Handler | undefined,
  connectionIds: readonly string[],
  options?: {
    concurrency?: number;
    perItemTimeoutMs?: number;
    totalBudgetMs?: number;
  },
): Promise<void> {
  if (!refreshCatalog || connectionIds.length === 0) return;
  const concurrency = Math.max(1, options?.concurrency ?? DEFAULT_BATCH_REFRESH_CONCURRENCY);
  const perItemTimeoutMs = options?.perItemTimeoutMs ?? DEFAULT_CATALOG_REFRESH_TIMEOUT_MS;
  const totalBudgetMs = options?.totalBudgetMs ?? DEFAULT_BATCH_REFRESH_BUDGET_MS;
  const deadline = Date.now() + totalBudgetMs;
  let nextIndex = 0;

  const worker = async () => {
    while (nextIndex < connectionIds.length) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      const id = connectionIds[nextIndex++];
      if (!id) continue;
      await runBoundedCatalogRefresh(refreshCatalog, id, Math.min(perItemTimeoutMs, remaining));
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, connectionIds.length) }, () => worker()));
}
