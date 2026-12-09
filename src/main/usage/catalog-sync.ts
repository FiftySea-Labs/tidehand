/**
 * Optional ETag-aware background sync for the open `models.dev/api.json` model catalog.
 *
 * Writes a compact pricing + capability/limit snapshot into `<root>/cache/pricing-catalog.json`
 * (consumed offline by `loadCachedPricingCatalog` and `metadata-catalog.ts`) and records ETag,
 * schema version, and timestamp in `<root>/cache/pricing-catalog.meta.json`. Failures gracefully
 * preserve existing cached or bundled baseline metadata without ever blocking offline usage.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Data } from '../../shared/host';
import { invalidateDiskMetadataCache, MIN_VALID_CONTEXT_WINDOW } from '../models/metadata-catalog';

export const MODELS_DEV_CATALOG_URL = 'https://models.dev/api.json';
export const MODELS_DEV_CATALOG_SCHEMA_VERSION = 2;
export const MAX_CATALOG_RESPONSE_BYTES = 32 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10_000;

export interface CompactModelsDevEntry {
  cost?: Record<string, number>;
  limit?: {
    context: number;
    output?: number;
  };
  images?: boolean;
  reasoning?: boolean;
}

export interface PricingCatalogMeta {
  source: 'cached' | 'bundled';
  updatedAt: string | null;
  modelCount: number;
  etag: string | null;
  schemaVersion?: number;
}

export interface SyncPricingCatalogResult {
  updated: boolean;
  notModified: boolean;
  meta: PricingCatalogMeta;
  error?: string;
}

const inFlightSyncByRoot = new Map<string, Promise<SyncPricingCatalogResult>>();

function cachePaths(root: string) {
  const dir = join(root, 'cache');
  return {
    dir,
    catalogPath: join(dir, 'pricing-catalog.json'),
    metaPath: join(dir, 'pricing-catalog.meta.json'),
  };
}

export function readPricingCatalogMeta(root?: string): PricingCatalogMeta {
  if (!root) return { source: 'bundled', updatedAt: null, modelCount: 0, etag: null };
  const { catalogPath, metaPath } = cachePaths(root);
  if (!existsSync(catalogPath)) {
    return { source: 'bundled', updatedAt: null, modelCount: 0, etag: null };
  }
  try {
    if (existsSync(metaPath)) {
      const raw = JSON.parse(readFileSync(metaPath, 'utf8')) as Partial<PricingCatalogMeta>;
      return {
        source: 'cached',
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
        modelCount: typeof raw.modelCount === 'number' && Number.isFinite(raw.modelCount) ? raw.modelCount : 0,
        etag: typeof raw.etag === 'string' ? raw.etag : null,
        ...(typeof raw.schemaVersion === 'number' && Number.isInteger(raw.schemaVersion)
          ? { schemaVersion: raw.schemaVersion }
          : {}),
      };
    }
  } catch {
    // Fall back to cached without metadata.
  }
  return { source: 'cached', updatedAt: null, modelCount: 0, etag: null };
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/**
 * Extracts compact provider -> model -> { cost, limit, images, reasoning } entries from a raw
 * `models.dev/api.json` response so the on-disk cache stays small and fast to parse while
 * powering both cost accounting and dynamic context-window/output-limit enrichment.
 */
export function compactModelsDevCatalog(raw: unknown): {
  catalog: Record<string, { models: Record<string, CompactModelsDevEntry> }>;
  modelCount: number;
} {
  const catalog: Record<string, { models: Record<string, CompactModelsDevEntry> }> = {};
  let modelCount = 0;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { catalog, modelCount };

  for (const [providerId, providerVal] of Object.entries(raw as Data)) {
    if (!providerVal || typeof providerVal !== 'object' || Array.isArray(providerVal)) continue;
    const models = (providerVal as Data).models;
    if (!models || typeof models !== 'object' || Array.isArray(models)) continue;
    const compactModels: Record<string, CompactModelsDevEntry> = {};
    for (const [modelId, modelVal] of Object.entries(models as Data)) {
      if (!modelVal || typeof modelVal !== 'object' || Array.isArray(modelVal)) continue;
      const modelRec = modelVal as Data;
      const entry: CompactModelsDevEntry = {};

      const cost = modelRec.cost as Data | undefined;
      if (cost && isNonNegativeFinite(cost.input) && isNonNegativeFinite(cost.output)) {
        const costEntry: Record<string, number> = {
          input: cost.input,
          output: cost.output,
        };
        if (isNonNegativeFinite(cost.cache_read)) {
          costEntry.cache_read = cost.cache_read;
        }
        if (isNonNegativeFinite(cost.cache_write)) {
          costEntry.cache_write = cost.cache_write;
        }
        entry.cost = costEntry;
      }

      const limit = modelRec.limit as Data | undefined;
      if (limit && typeof limit.context === 'number' && Number.isFinite(limit.context)) {
        const context = Math.floor(limit.context);
        if (context >= MIN_VALID_CONTEXT_WINDOW && context <= 100_000_000) {
          const output =
            typeof limit.output === 'number' && Number.isFinite(limit.output) ? Math.floor(limit.output) : undefined;
          entry.limit = {
            context,
            ...(output !== undefined && output >= 256 && output <= 100_000_000 ? { output } : {}),
          };
        }
      }

      if (!entry.cost && !entry.limit) continue;

      const modalities = modelRec.modalities as Data | undefined;
      if (
        modalities &&
        Array.isArray(modalities.input) &&
        modalities.input.some((item) => typeof item === 'string' && item.toLowerCase() === 'image')
      ) {
        entry.images = true;
      }
      if (modelRec.reasoning === true) {
        entry.reasoning = true;
      }

      compactModels[modelId] = entry;
      modelCount += 1;
    }
    if (Object.keys(compactModels).length > 0) {
      catalog[providerId] = { models: compactModels };
    }
  }
  return { catalog, modelCount };
}

function writeAtomicJson(targetPath: string, value: unknown): void {
  const tmp = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(value)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, targetPath);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Best-effort cleanup of temp file after atomic write failure.
    }
    throw error;
  }
}

async function readBoundedResponseJson(response: Response, maxBytes: number): Promise<unknown> {
  const contentLength = response.headers.get('content-length');
  if (contentLength) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error('RESPONSE_TOO_LARGE');
    }
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error('RESPONSE_TOO_LARGE');
    }
    return JSON.parse(text);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {
          // Best-effort stream cancel on oversized response.
        });
        throw new Error('RESPONSE_TOO_LARGE');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const text = Buffer.concat(chunks, totalBytes).toString('utf8');
  return JSON.parse(text);
}

async function runModelsDevSync(options: {
  root: string;
  url?: string;
  fetchFn?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
  maxBytes?: number;
}): Promise<SyncPricingCatalogResult> {
  const existing = readPricingCatalogMeta(options.root);
  const fetchFn = options.fetchFn ?? fetch;
  const now = options.now ?? Date.now;
  const url = options.url ?? MODELS_DEV_CATALOG_URL;
  const maxBytes = options.maxBytes ?? MAX_CATALOG_RESPONSE_BYTES;
  const headers: Record<string, string> = { accept: 'application/json' };
  if (existing.etag && existing.schemaVersion === MODELS_DEV_CATALOG_SCHEMA_VERSION) {
    headers['if-none-match'] = existing.etag;
  }

  const timeoutSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

  try {
    const response = await fetchFn(url, {
      method: 'GET',
      headers,
      signal,
    });
    if (response.status === 304) {
      const updatedAt = new Date(now()).toISOString();
      const { dir, metaPath } = cachePaths(options.root);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const meta: PricingCatalogMeta = { ...existing, source: 'cached', updatedAt };
      writeAtomicJson(metaPath, meta);
      return { updated: false, notModified: true, meta };
    }
    if (!response.ok) {
      return { updated: false, notModified: false, meta: existing, error: `HTTP_${response.status}` };
    }
    const parsed = await readBoundedResponseJson(response, maxBytes);
    const { catalog, modelCount } = compactModelsDevCatalog(parsed);
    if (modelCount === 0) {
      return { updated: false, notModified: false, meta: existing, error: 'EMPTY_CATALOG' };
    }
    const { dir, catalogPath, metaPath } = cachePaths(options.root);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const etag = response.headers.get('etag');
    const meta: PricingCatalogMeta = {
      source: 'cached',
      updatedAt: new Date(now()).toISOString(),
      modelCount,
      etag,
      schemaVersion: MODELS_DEV_CATALOG_SCHEMA_VERSION,
    };
    writeAtomicJson(catalogPath, catalog);
    writeAtomicJson(metaPath, meta);
    invalidateDiskMetadataCache(options.root);
    return { updated: true, notModified: false, meta };
  } catch (error) {
    return {
      updated: false,
      notModified: false,
      meta: existing,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function syncModelsDevPricingCatalog(options: {
  root?: string;
  url?: string;
  fetchFn?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
  maxBytes?: number;
}): Promise<SyncPricingCatalogResult> {
  const existing = readPricingCatalogMeta(options.root);
  if (!options.root) {
    return { updated: false, notModified: false, meta: existing, error: 'NO_CACHE_ROOT' };
  }
  const root = options.root;
  const inflight = inFlightSyncByRoot.get(root);
  if (inflight) return inflight;

  const task = runModelsDevSync({ ...options, root }).finally(() => {
    if (inFlightSyncByRoot.get(root) === task) {
      inFlightSyncByRoot.delete(root);
    }
  });
  inFlightSyncByRoot.set(root, task);
  return task;
}
