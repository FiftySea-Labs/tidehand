/**
 * Optional ETag-aware background sync for the open `models.dev/api.json` pricing catalog.
 *
 * Writes a compact pricing-only snapshot into `<root>/cache/pricing-catalog.json`
 * (consumed offline by `loadCachedPricingCatalog`) and records ETag + timestamp in
 * `<root>/cache/pricing-catalog.meta.json`. Failures gracefully preserve existing
 * cached or bundled baseline pricing without ever blocking offline usage.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Data } from '../../shared/host';

export const MODELS_DEV_CATALOG_URL = 'https://models.dev/api.json';
const FETCH_TIMEOUT_MS = 10_000;

export interface PricingCatalogMeta {
  source: 'cached' | 'bundled';
  updatedAt: string | null;
  modelCount: number;
  etag: string | null;
}

export interface SyncPricingCatalogResult {
  updated: boolean;
  notModified: boolean;
  meta: PricingCatalogMeta;
  error?: string;
}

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
      };
    }
  } catch {
    // Fall back to cached without metadata.
  }
  return { source: 'cached', updatedAt: null, modelCount: 0, etag: null };
}

/**
 * Extracts only compact provider -> model -> cost entries from a raw `models.dev/api.json`
 * response so the on-disk cache stays small and fast to parse.
 */
export function compactModelsDevCatalog(raw: unknown): {
  catalog: Record<string, { models: Record<string, { cost: Record<string, number> }> }>;
  modelCount: number;
} {
  const catalog: Record<string, { models: Record<string, { cost: Record<string, number> }> }> = {};
  let modelCount = 0;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { catalog, modelCount };

  for (const [providerId, providerVal] of Object.entries(raw as Data)) {
    if (!providerVal || typeof providerVal !== 'object' || Array.isArray(providerVal)) continue;
    const models = (providerVal as Data).models;
    if (!models || typeof models !== 'object' || Array.isArray(models)) continue;
    const compactModels: Record<string, { cost: Record<string, number> }> = {};
    for (const [modelId, modelVal] of Object.entries(models as Data)) {
      if (!modelVal || typeof modelVal !== 'object' || Array.isArray(modelVal)) continue;
      const cost = (modelVal as Data).cost as Data | undefined;
      if (!cost || typeof cost.input !== 'number' || typeof cost.output !== 'number') continue;
      const entry: Record<string, number> = {
        input: cost.input,
        output: cost.output,
      };
      if (typeof cost.cache_read === 'number' && Number.isFinite(cost.cache_read)) entry.cache_read = cost.cache_read;
      if (typeof cost.cache_write === 'number' && Number.isFinite(cost.cache_write))
        entry.cache_write = cost.cache_write;
      compactModels[modelId] = { cost: entry };
      modelCount += 1;
    }
    if (Object.keys(compactModels).length > 0) {
      catalog[providerId] = { models: compactModels };
    }
  }
  return { catalog, modelCount };
}

function writeAtomicJson(targetPath: string, value: unknown): void {
  const tmp = `${targetPath}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, targetPath);
}

export async function syncModelsDevPricingCatalog(options: {
  root?: string;
  url?: string;
  fetchFn?: typeof fetch;
  now?: () => number;
}): Promise<SyncPricingCatalogResult> {
  const existing = readPricingCatalogMeta(options.root);
  if (!options.root) {
    return { updated: false, notModified: false, meta: existing, error: 'NO_CACHE_ROOT' };
  }
  const fetchFn = options.fetchFn ?? fetch;
  const now = options.now ?? Date.now;
  const url = options.url ?? MODELS_DEV_CATALOG_URL;
  const headers: Record<string, string> = { accept: 'application/json' };
  if (existing.etag) {
    headers['if-none-match'] = existing.etag;
  }

  try {
    const response = await fetchFn(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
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
    const parsed = await response.json();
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
    };
    writeAtomicJson(catalogPath, catalog);
    writeAtomicJson(metaPath, meta);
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
