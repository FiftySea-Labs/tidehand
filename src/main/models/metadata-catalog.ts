import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { EXTENDED_CONTEXT_SOFT_CAP } from '../../shared/context';
import type { Data, Store } from '../../shared/host';
import piModelSpecs from '../../shared/provider-catalog/pi-model-specs.json';
import bundledPresets from '../../shared/provider-catalog/presets.json';
import type { Connection, ListedModel, Model } from './types';

export const DEFAULT_MODEL_CONTEXT_WINDOW = 128_000;
export const DEFAULT_MODEL_MAX_OUTPUT = 16_384;
export const MIN_VALID_CONTEXT_WINDOW = 1_024;

const DISK_CACHE_STAT_THROTTLE_MS = 1_500;
const CONTEXT_TAG_SUFFIX_RE = /\[1m\]$/u;
const IPV4_LOOPBACK_RE = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u;

export interface ResolvedModelMetadata {
  contextWindow?: number;
  maxOutput?: number;
  images?: boolean;
  reasoning?: boolean;
  forceAdaptiveThinking?: boolean;
  source: 'models_dev_cached' | 'pi_ai_bundled' | 'preset_bundled';
}

type CompactPiSpec = {
  c: number;
  o?: number;
  i?: number;
  r?: number;
  a?: number;
};

type PiModelSpecsSnapshot = {
  schemaVersion: number;
  providers: Record<string, Record<string, CompactPiSpec>>;
};

type BundledPreset = {
  id: string;
  local?: boolean;
  models?: Array<{
    modelId: string;
    contextWindow?: number;
    maxOutput?: number;
    images?: boolean;
    efforts?: string[];
  }>;
};

const PRESET_PROVIDER_ALIASES: Readonly<Record<string, readonly string[]>> = {
  'openai-api': ['openai'],
  'anthropic-api': ['anthropic'],
  'google-gemini-api': ['google'],
  'xai-api': ['xai'],
  deepseek: ['deepseek'],
  'github-copilot-enterprise': ['github-copilot'],
  'minimax-cn': ['minimax-cn', 'minimax-cn-coding-plan', 'minimax'],
  'minimax-global': ['minimax', 'minimax-coding-plan', 'minimax-cn'],
  'moonshot-kimi-cn': ['moonshotai-cn', 'moonshotai'],
  'moonshot-kimi-global': ['moonshotai', 'moonshotai-cn'],
  'moonshot-kimi-code': ['kimi-coding', 'kimi-code-plan-cn', 'kimi-code-plan-global', 'moonshotai-cn'],
  'zhipu-glm-cn': ['zai-coding-cn', 'zhipuai', 'zai'],
  'zhipu-glm-global': ['zai', 'zhipuai'],
  'zhipu-coding-plan-cn': ['zai-coding-cn', 'zhipuai-coding-plan', 'zai-coding-plan', 'zai'],
  'zai-coding-plan-global': ['zai', 'zai-coding-plan', 'zai-coding-cn'],
  'aliyun-bailian-coding': [
    'qwen-token-plan-cn',
    'qwen-token-plan-individual-cn',
    'alibaba-coding-plan-cn',
    'alibaba-token-plan-cn',
    'alibaba-cn',
    'qwen-token-plan',
  ],
  'aliyun-bailian-token-plan-cn': ['qwen-token-plan-cn', 'alibaba-token-plan-cn', 'alibaba-cn'],
  'aliyun-bailian-token-plan-team-cn': ['qwen-token-plan-cn', 'alibaba-token-plan-cn', 'alibaba-cn'],
  'qwen-token-plan': ['qwen-token-plan', 'alibaba-token-plan', 'alibaba'],
  'qwen-token-plan-individual': ['qwen-token-plan-individual', 'qwen-token-plan', 'alibaba-token-plan'],
  'xiaomi-mimo-api-cn': ['xiaomi-token-plan-cn', 'xiaomi'],
  'xiaomi-mimo-token-plan-cn': ['xiaomi-token-plan-cn', 'xiaomi'],
  'xiaomi-mimo-token-plan-sgp': ['xiaomi-token-plan-sgp', 'xiaomi'],
  'xiaomi-mimo-token-plan-ams': ['xiaomi-token-plan-ams', 'xiaomi'],
  fireworks: ['fireworks', 'fireworks-ai'],
  together: ['together', 'togetherai'],
  'amazon-bedrock': ['amazon-bedrock'],
  'amazon-bedrock-eu-central-1': ['amazon-bedrock'],
  'google-vertex': ['google-vertex', 'google-vertex-anthropic', 'google'],
  'azure-openai-responses': ['azure', 'openai'],
};

/**
 * First-party direct providers indexed first into `byGlobal` so third-party proxies
 * and multi-provider aggregators (which often ship truncated windows) cannot hijack
 * global fallback lookups.
 */
const OFFICIAL_FIRST_PARTY_PROVIDERS: ReadonlySet<string> = new Set([
  'openai',
  'openai-api',
  'anthropic',
  'anthropic-api',
  'google',
  'google-gemini-api',
  'deepseek',
  'minimax-cn',
  'minimax',
  'minimax-global',
  'moonshotai-cn',
  'moonshotai',
  'moonshot-kimi-cn',
  'moonshot-kimi-global',
  'kimi-coding',
  'zai-coding-cn',
  'zai',
  'zhipuai',
  'xai',
  'xai-api',
  'mistral',
  'xiaomi',
  'xiaomi-token-plan-cn',
  'qwen-token-plan-cn',
  'qwen-token-plan',
  'alibaba-cn',
  'alibaba',
  'meta',
]);

const LOCAL_PRESET_IDS = new Set(['ollama', 'lmstudio', 'llamacpp', 'vllm']);

function normalizeModelId(raw: string): string {
  return raw.trim().toLowerCase();
}

function stripContextTag(normalized: string): string {
  return normalized.replace(CONTEXT_TAG_SUFFIX_RE, '');
}

function stripVendorPrefix(normalized: string): string {
  const slash = normalized.lastIndexOf('/');
  return slash >= 0 ? normalized.slice(slash + 1) : normalized;
}

function buildLookupKeys(rawModelId: string): string[] {
  const exact = normalizeModelId(rawModelId);
  if (!exact) return [];
  const short = stripVendorPrefix(exact);
  const exactNoTag = stripContextTag(exact);
  const shortNoTag = stripContextTag(short);
  const keys: string[] = [];
  for (const key of [exact, short, exactNoTag, shortNoTag]) {
    if (key && !keys.includes(key)) keys.push(key);
  }
  return keys;
}

function isLoopbackHost(baseUrl?: string): boolean {
  if (!baseUrl) return false;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return (
      host === 'localhost' || host === '::1' || host === '[::1]' || host === '0.0.0.0' || IPV4_LOOPBACK_RE.test(host)
    );
  } catch {
    return false;
  }
}

function providersFromHostname(baseUrl?: string): string[] {
  if (!baseUrl) return [];
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return [];
  }
  if (host === 'api.minimaxi.com' || host.endsWith('.minimaxi.com')) {
    return ['minimax-cn', 'minimax-cn-coding-plan', 'minimax'];
  }
  if (host === 'api.minimax.io' || host.endsWith('.minimax.io')) {
    return ['minimax', 'minimax-coding-plan', 'minimax-cn'];
  }
  if (host === 'api.deepseek.com' || host.endsWith('.deepseek.com')) return ['deepseek'];
  if (host === 'api.openai.com') return ['openai'];
  if (host === 'api.anthropic.com') return ['anthropic'];
  if (host === 'generativelanguage.googleapis.com') return ['google'];
  if (host === 'api.x.ai') return ['xai'];
  if (host.endsWith('.moonshot.cn')) return ['moonshotai-cn', 'moonshotai'];
  if (host.endsWith('.moonshot.ai')) return ['moonshotai', 'moonshotai-cn'];
  if (host === 'api.kimi.com') return ['kimi-coding', 'kimi-code-plan-cn', 'moonshotai-cn'];
  if (host === 'open.bigmodel.cn' || host.endsWith('.bigmodel.cn')) return ['zai-coding-cn', 'zhipuai', 'zai'];
  if (host === 'api.z.ai') return ['zai', 'zhipuai'];
  if (host === 'dashscope.aliyuncs.com' || host.endsWith('.dashscope.aliyuncs.com')) {
    return ['qwen-token-plan-cn', 'alibaba-coding-plan-cn', 'alibaba-cn'];
  }
  if (host === 'openrouter.ai') return ['openrouter'];
  if (host === 'api.mistral.ai' || host.endsWith('.mistral.ai')) return ['mistral'];
  if (host === 'api.groq.com') return ['groq'];
  if (host === 'api.together.xyz') return ['together', 'togetherai'];
  if (host === 'api.fireworks.ai') return ['fireworks', 'fireworks-ai'];
  if (host === 'integrate.api.nvidia.com') return ['nvidia'];
  return [];
}

function candidateProviders(params: { presetId?: string; baseUrl?: string; modelKey?: string }): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  const push = (id?: string) => {
    const clean = id?.trim().toLowerCase();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    ordered.push(clean);
  };

  const presetLower = params.presetId?.trim().toLowerCase();
  if (presetLower) {
    const aliased = PRESET_PROVIDER_ALIASES[presetLower];
    if (aliased) {
      for (const alias of aliased) push(alias);
    }
    push(presetLower);
  }
  for (const hostProv of providersFromHostname(params.baseUrl)) {
    push(hostProv);
  }
  if (params.modelKey?.includes('/')) {
    const prefix = params.modelKey.slice(0, params.modelKey.indexOf('/')).trim().toLowerCase();
    if (prefix && !prefix.includes('-')) {
      push(prefix);
    } else if (prefix && /^[a-z0-9-]+$/u.test(prefix) && prefix.length < 32) {
      // Skip UUID prefixes (36 chars); keep readable vendor prefixes like `minimax-cn`.
      push(prefix);
    }
  }
  return ordered;
}

type MetadataIndex = {
  byProvider: Map<string, ResolvedModelMetadata>;
  byGlobal: Map<string, ResolvedModelMetadata>;
};

const EMPTY_INDEX: MetadataIndex = {
  byProvider: new Map(),
  byGlobal: new Map(),
};

let piSpecsIndex: MetadataIndex | undefined;
let presetSpecsIndex: MetadataIndex | undefined;

interface DiskCacheEntry {
  mtimeMs: number;
  size: number;
  ino: number;
  checkedAt: number;
  index: MetadataIndex;
}

const diskModelsDevCache = new Map<string, DiskCacheEntry>();
const storeDataRoots = new WeakMap<Store, string>();

/** Associates a workspace `Store` instance with its on-disk data root for L3 catalog lookup. */
export function registerStoreDataRoot(store: Store, dataRoot?: string): void {
  if (dataRoot) storeDataRoots.set(store, dataRoot);
}

/** Returns the data root registered for a workspace `Store`, if any. */
export function resolveStoreDataRoot(store: Store): string | undefined {
  return storeDataRoots.get(store);
}

function validPositiveInt(value: unknown, min: number, max = 100_000_000): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const n = Math.floor(value);
  return n >= min && n <= max ? n : undefined;
}

function insertProviderKeys(
  index: MetadataIndex,
  providerId: string,
  rawModelId: string,
  meta: ResolvedModelMetadata,
): void {
  const prov = providerId.toLowerCase();
  for (const key of buildLookupKeys(rawModelId)) {
    const provKey = `${prov}:${key}`;
    if (!index.byProvider.has(provKey)) {
      index.byProvider.set(provKey, meta);
    }
  }
}

function insertGlobalKeys(index: MetadataIndex, rawModelId: string, meta: ResolvedModelMetadata): void {
  for (const key of buildLookupKeys(rawModelId)) {
    if (!index.byGlobal.has(key)) {
      index.byGlobal.set(key, meta);
    }
  }
}

function orderProviderIdsOfficialFirst(providerIds: Iterable<string>): string[] {
  const official: string[] = [];
  const other: string[] = [];
  for (const id of providerIds) {
    if (OFFICIAL_FIRST_PARTY_PROVIDERS.has(id.toLowerCase())) {
      official.push(id);
    } else {
      other.push(id);
    }
  }
  return [...official, ...other];
}

function getPiSpecsIndex(): MetadataIndex {
  if (piSpecsIndex) return piSpecsIndex;
  const index: MetadataIndex = { byProvider: new Map(), byGlobal: new Map() };
  const snapshot = piModelSpecs as unknown as PiModelSpecsSnapshot;
  const providers = snapshot.providers ?? {};
  for (const providerId of orderProviderIdsOfficialFirst(Object.keys(providers))) {
    const models = providers[providerId];
    for (const [modelId, spec] of Object.entries(models ?? {})) {
      const contextWindow = validPositiveInt(spec.c, MIN_VALID_CONTEXT_WINDOW);
      const maxOutput = validPositiveInt(spec.o, 256);
      if (contextWindow === undefined && maxOutput === undefined) continue;
      const meta: ResolvedModelMetadata = {
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(maxOutput !== undefined ? { maxOutput } : {}),
        // `pi-model-specs.json` omits `i` for text-only models (only `i: 1` is serialized for vision models).
        images: spec.i === 1,
        ...(spec.r === 1 ? { reasoning: true } : {}),
        ...(spec.a === 1 ? { forceAdaptiveThinking: true } : {}),
        source: 'pi_ai_bundled',
      };
      insertProviderKeys(index, providerId, modelId, meta);
      insertGlobalKeys(index, modelId, meta);
    }
  }
  piSpecsIndex = index;
  return index;
}

function getPresetSpecsIndex(): MetadataIndex {
  if (presetSpecsIndex) return presetSpecsIndex;
  const index: MetadataIndex = { byProvider: new Map(), byGlobal: new Map() };
  const presets = (bundledPresets as unknown as BundledPreset[]).filter((preset) => !preset.local);
  const byId = new Map(presets.map((preset) => [preset.id, preset]));
  for (const presetId of orderProviderIdsOfficialFirst(byId.keys())) {
    const preset = byId.get(presetId);
    for (const model of preset?.models ?? []) {
      const contextWindow = validPositiveInt(model.contextWindow, MIN_VALID_CONTEXT_WINDOW);
      const maxOutput = validPositiveInt(model.maxOutput, 256);
      if (contextWindow === undefined && maxOutput === undefined && model.images === undefined) continue;
      const meta: ResolvedModelMetadata = {
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(maxOutput !== undefined ? { maxOutput } : {}),
        ...(typeof model.images === 'boolean' ? { images: model.images } : {}),
        ...(Array.isArray(model.efforts) && model.efforts.length > 0 ? { reasoning: true } : {}),
        source: 'preset_bundled',
      };
      insertProviderKeys(index, presetId, model.modelId, meta);
      insertGlobalKeys(index, model.modelId, meta);
    }
  }
  presetSpecsIndex = index;
  return index;
}

function loadDiskModelsDevIndex(root?: string): MetadataIndex | undefined {
  if (!root) return undefined;
  const file = join(root, 'cache', 'pricing-catalog.json');
  const now = Date.now();
  const cached = diskModelsDevCache.get(file);
  if (cached && now - cached.checkedAt < DISK_CACHE_STAT_THROTTLE_MS) {
    return cached.index.byProvider.size > 0 ? cached.index : undefined;
  }
  if (!existsSync(file)) {
    diskModelsDevCache.delete(file);
    return undefined;
  }
  let stat: { mtimeMs: number; size: number; ino: number };
  try {
    const st = statSync(file);
    stat = { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino };
  } catch {
    return undefined;
  }
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.ino === stat.ino) {
    cached.checkedAt = now;
    return cached.index.byProvider.size > 0 ? cached.index : undefined;
  }

  const index: MetadataIndex = { byProvider: new Map(), byGlobal: new Map() };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Data;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      diskModelsDevCache.set(file, { ...stat, checkedAt: now, index: EMPTY_INDEX });
      return undefined;
    }
    for (const providerId of orderProviderIdsOfficialFirst(Object.keys(parsed))) {
      const providerVal = parsed[providerId];
      if (!providerVal || typeof providerVal !== 'object' || Array.isArray(providerVal)) continue;
      const models = (providerVal as Data).models;
      if (!models || typeof models !== 'object' || Array.isArray(models)) continue;
      for (const [modelId, modelVal] of Object.entries(models as Data)) {
        if (!modelVal || typeof modelVal !== 'object' || Array.isArray(modelVal)) continue;
        const rec = modelVal as Data;
        const limit = rec.limit as Data | undefined;
        const contextWindow = validPositiveInt(limit?.context, MIN_VALID_CONTEXT_WINDOW);
        const maxOutput = validPositiveInt(limit?.output, 256);
        const images = rec.images === true ? true : undefined;
        const reasoning = rec.reasoning === true ? true : undefined;
        if (contextWindow === undefined && maxOutput === undefined && images === undefined && reasoning === undefined) {
          continue;
        }
        const meta: ResolvedModelMetadata = {
          ...(contextWindow !== undefined ? { contextWindow } : {}),
          ...(maxOutput !== undefined ? { maxOutput } : {}),
          ...(images !== undefined ? { images } : {}),
          ...(reasoning !== undefined ? { reasoning } : {}),
          source: 'models_dev_cached',
        };
        insertProviderKeys(index, providerId, modelId, meta);
        insertGlobalKeys(index, modelId, meta);
      }
    }
  } catch {
    // Negative-cache malformed local snapshot for this (mtime, size, ino) so hot paths never re-parse it.
    diskModelsDevCache.set(file, { ...stat, checkedAt: now, index: EMPTY_INDEX });
    return undefined;
  }

  diskModelsDevCache.set(file, { ...stat, checkedAt: now, index });
  return index.byProvider.size > 0 ? index : undefined;
}

function lookupProviderIndex(
  index: MetadataIndex | undefined,
  providers: readonly string[],
  keys: readonly string[],
): ResolvedModelMetadata | undefined {
  if (!index || providers.length === 0) return undefined;
  for (const prov of providers) {
    for (const key of keys) {
      const hit = index.byProvider.get(`${prov}:${key}`);
      if (hit) return hit;
    }
  }
  return undefined;
}

function lookupGlobalIndex(
  index: MetadataIndex | undefined,
  keys: readonly string[],
): ResolvedModelMetadata | undefined {
  if (!index) return undefined;
  for (const key of keys) {
    const hit = index.byGlobal.get(key);
    if (hit) return hit;
  }
  return undefined;
}

function mergeMetadataLayers(
  layers: readonly (ResolvedModelMetadata | undefined)[],
): ResolvedModelMetadata | undefined {
  let primarySource: ResolvedModelMetadata['source'] | undefined;
  let contextWindow: number | undefined;
  let maxOutput: number | undefined;
  let images: boolean | undefined;
  let reasoning: boolean | undefined;
  let forceAdaptiveThinking: boolean | undefined;

  for (const layer of layers) {
    if (!layer) continue;
    primarySource ??= layer.source;
    if (contextWindow === undefined && layer.contextWindow !== undefined) contextWindow = layer.contextWindow;
    if (maxOutput === undefined && layer.maxOutput !== undefined) maxOutput = layer.maxOutput;
    if (images === undefined && layer.images !== undefined) images = layer.images;
    if (reasoning === undefined && layer.reasoning !== undefined) reasoning = layer.reasoning;
    if (forceAdaptiveThinking === undefined && layer.forceAdaptiveThinking !== undefined) {
      forceAdaptiveThinking = layer.forceAdaptiveThinking;
    }
  }

  if (!primarySource) return undefined;
  return {
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutput !== undefined ? { maxOutput } : {}),
    ...(images !== undefined ? { images } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(forceAdaptiveThinking !== undefined ? { forceAdaptiveThinking } : {}),
    source: primarySource,
  };
}

/**
 * Resolves model metadata across the offline-first dynamic catalog stack:
 * 1. Provider-scoped exact matches across L3 (`models.dev`) -> L4a (`pi-ai`) -> L4b (`presets.json`).
 * 2. Only when no provider-scoped match exists, falls back to official-first global matches across L3 -> L4a -> L4b.
 */
export function resolveModelMetadata(params: {
  modelId: string;
  presetId?: string;
  baseUrl?: string;
  modelKey?: string;
  dataRoot?: string;
}): ResolvedModelMetadata | undefined {
  const keys = buildLookupKeys(params.modelId);
  if (keys.length === 0) return undefined;
  const presetLower = params.presetId?.trim().toLowerCase();
  const isLocal = Boolean(
    (presetLower && LOCAL_PRESET_IDS.has(presetLower)) || (!presetLower && isLoopbackHost(params.baseUrl)),
  );
  if (isLocal) return undefined;

  const providers = candidateProviders(params);
  const l3Idx = loadDiskModelsDevIndex(params.dataRoot);
  const l4aIdx = getPiSpecsIndex();
  const l4bIdx = getPresetSpecsIndex();

  const providerScoped = mergeMetadataLayers([
    lookupProviderIndex(l3Idx, providers, keys),
    lookupProviderIndex(l4aIdx, providers, keys),
    lookupProviderIndex(l4bIdx, providers, keys),
  ]);
  if (providerScoped) return providerScoped;

  return mergeMetadataLayers([
    lookupGlobalIndex(l3Idx, keys),
    lookupGlobalIndex(l4aIdx, keys),
    lookupGlobalIndex(l4bIdx, keys),
  ]);
}

/**
 * Enriches a freshly discovered `ListedModel` during catalog ingestion without
 * overriding explicit fields reported by the upstream provider or preset.
 */
export function enrichListedModel(entry: ListedModel, connection: Connection, dataRoot?: string): ListedModel {
  if (entry.contextWindow !== undefined && entry.maxOutput !== undefined && entry.images !== undefined) {
    return entry;
  }
  const resolved = resolveModelMetadata({
    modelId: entry.modelId,
    presetId: connection.presetId,
    baseUrl: connection.baseUrl,
    modelKey: entry.modelKey,
    dataRoot,
  });
  if (!resolved) return entry;
  return {
    ...entry,
    ...(entry.contextWindow === undefined && resolved.contextWindow !== undefined
      ? { contextWindow: resolved.contextWindow }
      : {}),
    ...(entry.maxOutput === undefined && resolved.maxOutput !== undefined ? { maxOutput: resolved.maxOutput } : {}),
    ...(entry.images === undefined && resolved.images !== undefined ? { images: resolved.images } : {}),
  };
}

/**
 * Enriches a persisted `Model` row at read/dispatch time for any missing base metadata
 * fields (`contextWindow`, `maxOutput`, `images`) without mutating stored user `overrides`.
 */
export function enrichStoredModel(model: Model, connection?: Connection, dataRoot?: string): Model {
  if (model.contextWindow !== undefined && model.maxOutput !== undefined && model.images !== undefined) {
    return model;
  }
  const resolved = resolveModelMetadata({
    modelId: model.modelId,
    presetId: connection?.presetId,
    baseUrl: connection?.baseUrl,
    modelKey: model.modelKey,
    dataRoot,
  });
  if (!resolved) return model;
  return {
    ...model,
    ...(model.contextWindow === undefined && resolved.contextWindow !== undefined
      ? { contextWindow: resolved.contextWindow }
      : {}),
    ...(model.maxOutput === undefined && resolved.maxOutput !== undefined ? { maxOutput: resolved.maxOutput } : {}),
    ...(model.images === undefined && resolved.images !== undefined ? { images: resolved.images } : {}),
  };
}

/**
 * Computes the effective Pi auto-compaction target token watermark, aligning missing
 * `contextWindow` metadata to `DEFAULT_MODEL_CONTEXT_WINDOW` so unknown/private models
 * never enter the "no compaction + 128K clamp" dead zone.
 */
export function resolveAutoCompactTargetTokens(
  rawCompactPolicy: { threshold?: unknown; allowExtendedContextWindow?: unknown } | undefined,
  rawModelWindow: number | undefined,
): number | undefined {
  if (!rawCompactPolicy) return undefined;
  const threshold =
    typeof rawCompactPolicy.threshold === 'number' &&
    Number.isFinite(rawCompactPolicy.threshold) &&
    rawCompactPolicy.threshold > 0 &&
    rawCompactPolicy.threshold < 1
      ? rawCompactPolicy.threshold
      : 0.8;
  const allowExtended = rawCompactPolicy.allowExtendedContextWindow === true;
  const modelWindow =
    typeof rawModelWindow === 'number' && Number.isFinite(rawModelWindow) && rawModelWindow >= MIN_VALID_CONTEXT_WINDOW
      ? rawModelWindow
      : DEFAULT_MODEL_CONTEXT_WINDOW;
  const effectiveWindow =
    modelWindow > EXTENDED_CONTEXT_SOFT_CAP && !allowExtended ? EXTENDED_CONTEXT_SOFT_CAP : modelWindow;
  return Math.max(MIN_VALID_CONTEXT_WINDOW, Math.floor(effectiveWindow * threshold));
}

/** Invalidates the memoized on-disk metadata cache for a specific workspace root (or all roots). */
export function invalidateDiskMetadataCache(root?: string): void {
  if (root) {
    diskModelsDevCache.delete(join(root, 'cache', 'pricing-catalog.json'));
  } else {
    diskModelsDevCache.clear();
  }
}

/** Test-only alias to clear all memoized disk metadata cache entries. */
export function clearDiskMetadataCache(): void {
  diskModelsDevCache.clear();
}
