import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import bundledPresets from '../../shared/provider-catalog/presets.json';
import type { Data, RunUsage, Store } from '../../shared/host';
import type { ModelPrice, PriceCurrency } from '../../shared/model-routing';
import type { BillingKind, CostKind, PricingSource } from '../../shared/usage';
import { providerPreset } from '../../shared/provider-presets';
import type { Connection, Model } from '../models/types';
import { TABLE } from '../models/routes';

export const CNY_PER_USD = 7.2;
const CNY_TO_USD = 1 / CNY_PER_USD;
const LONG_CONTEXT_THRESHOLD_TOKENS = 200_000;

/**
 * Returns input/output tier multipliers for models with published >200k long-context pricing
 * (e.g. Claude Sonnet/Opus 4.x/5.x and Gemini 2.5 Pro).
 */
export function longContextMultipliers(
  modelId: string | undefined,
  inputTokens: number,
): { input: number; output: number } {
  if (!modelId || inputTokens <= LONG_CONTEXT_THRESHOLD_TOKENS) return { input: 1, output: 1 };
  const lower = modelId.toLowerCase();
  if (lower.includes('claude-sonnet') || lower.includes('claude-opus') || lower.includes('gemini-2.5-pro')) {
    return { input: 2, output: 1.5 };
  }
  return { input: 1, output: 1 };
}

export interface ResolvedPrice {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  currency: PriceCurrency;
  source: PricingSource;
}

export interface EstimatedCost {
  costKind: CostKind;
  costUsd: number | null;
  costCurrency: PriceCurrency;
  pricingSource: PricingSource;
}

type BundledPreset = {
  id: string;
  local?: boolean;
  models?: Array<{
    modelId: string;
    price?: { input: number; output: number; cacheRead?: number; cacheWrite?: number; currency?: PriceCurrency };
  }>;
};

/**
 * Curated official reference prices (USD per 1M tokens) covering flagship models and prompt
 * caching rates so offline estimation stays accurate even when a preset omits cache prices.
 */
const OFFICIAL_FALLBACK_PRICES: Readonly<
  Record<string, { input: number; output: number; cacheRead?: number; cacheWrite?: number }>
> = {
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-6': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  'claude-sonnet-4-6': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-sonnet-4-5': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  'claude-haiku-4-5': { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  'gpt-5.4': { input: 2.5, output: 15, cacheRead: 0.25 },
  'gpt-5.3-codex': { input: 1.75, output: 14, cacheRead: 0.175 },
  'gpt-5.2': { input: 1.75, output: 14, cacheRead: 0.175 },
  'gpt-5': { input: 1.25, output: 10, cacheRead: 0.125 },
  'gpt-5-mini': { input: 0.25, output: 2, cacheRead: 0.025 },
  'gpt-4.1': { input: 2, output: 8, cacheRead: 0.5 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6, cacheRead: 0.1 },
  'gpt-4o': { input: 2.5, output: 10, cacheRead: 1.25 },
  o3: { input: 2, output: 8, cacheRead: 0.5 },
  'o4-mini': { input: 1.1, output: 4.4, cacheRead: 0.275 },
  'gemini-2.5-pro': { input: 1.25, output: 10, cacheRead: 0.3125 },
  'gemini-2.5-flash': { input: 0.3, output: 2.5, cacheRead: 0.075 },
  'deepseek-v4-pro': { input: 0.55, output: 2.19, cacheRead: 0.14 },
  'deepseek-v4-flash': { input: 0.14, output: 0.55, cacheRead: 0.04 },
  'deepseek-chat': { input: 0.27, output: 1.1, cacheRead: 0.07 },
  'deepseek-reasoner': { input: 0.55, output: 2.19, cacheRead: 0.14 },
  'grok-4': { input: 3, output: 15, cacheRead: 0.75 },
};

let bundledIndex: Map<string, ResolvedPrice> | undefined;

function normalizeModelLookupKey(modelId: string): string {
  const trimmed = modelId
    .trim()
    .toLowerCase()
    .replace(/\[1m\]$/, '');
  const slash = trimmed.lastIndexOf('/');
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

function getBundledIndex(): Map<string, ResolvedPrice> {
  if (bundledIndex) return bundledIndex;
  const map = new Map<string, ResolvedPrice>();
  const presets = bundledPresets as unknown as BundledPreset[];
  for (const preset of presets) {
    if (preset.local) continue;
    for (const model of preset.models ?? []) {
      const price = model.price;
      if (!price || (price.input === 0 && price.output === 0)) continue;
      const entry: ResolvedPrice = {
        input: price.input,
        output: price.output,
        ...(typeof price.cacheRead === 'number' ? { cacheRead: price.cacheRead } : {}),
        ...(typeof price.cacheWrite === 'number' ? { cacheWrite: price.cacheWrite } : {}),
        currency: price.currency ?? 'USD',
        source: 'catalog_bundled',
      };
      const presetKey = `${preset.id}:${model.modelId.toLowerCase()}`;
      if (!map.has(presetKey)) map.set(presetKey, entry);
      const exactKey = model.modelId.toLowerCase();
      if (!map.has(exactKey)) map.set(exactKey, entry);
      const shortKey = normalizeModelLookupKey(model.modelId);
      if (!map.has(shortKey)) map.set(shortKey, entry);
    }
  }
  for (const [id, rate] of Object.entries(OFFICIAL_FALLBACK_PRICES)) {
    const existing = map.get(id);
    if (!existing) {
      map.set(id, { ...rate, currency: 'USD', source: 'catalog_bundled' });
    } else if (existing.cacheRead === undefined && rate.cacheRead !== undefined) {
      map.set(id, { ...existing, cacheRead: rate.cacheRead, cacheWrite: existing.cacheWrite ?? rate.cacheWrite });
    }
  }
  bundledIndex = map;
  return map;
}

function defaultCacheRates(modelId: string, base: { input: number; cacheRead?: number; cacheWrite?: number }) {
  const lower = modelId.toLowerCase();
  const isAnthropic = lower.includes('claude');
  const isOpenAi = lower.includes('gpt-') || /^o[134]/.test(lower) || lower.includes('codex');
  const isDeepSeek = lower.includes('deepseek');
  const isGemini = lower.includes('gemini');
  const cacheRead =
    base.cacheRead ??
    (isAnthropic
      ? base.input * 0.1
      : isOpenAi
        ? base.input * 0.1
        : isDeepSeek
          ? base.input * 0.25
          : isGemini
            ? base.input * 0.25
            : base.input * 0.5);
  const cacheWrite = base.cacheWrite ?? (isAnthropic ? base.input * 1.25 : base.input);
  return { cacheRead, cacheWrite };
}

function isLoopbackUrl(raw?: string): boolean {
  if (!raw) return false;
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

/**
 * Classifies how a connection is billed so subscription usage never contaminates
 * pay-as-you-go API spend totals and local loopback servers remain $0.
 */
export function classifyBillingKind(connection?: Connection): BillingKind {
  if (!connection) return 'unknown';
  const preset = connection.presetId ? providerPreset(connection.presetId) : undefined;
  if (preset?.local || isLoopbackUrl(connection.baseUrl)) return 'local';
  if (connection.kind === 'codex') return 'subscription';
  if (connection.authMode === 'subscription' || connection.authMode === 'oauth') return 'subscription';
  if (
    (connection.kind === 'claude' || connection.kind === 'antigravity') &&
    (connection.authMode === 'local' || !connection.secretId)
  )
    return 'subscription';
  if (connection.authMode === 'api-key' || connection.kind === 'pi' || connection.secretId) return 'api';
  return 'unknown';
}

/**
 * Loads an optional local cached open-pricing catalog (P1 `models.dev/api.json` cache)
 * from `<root>/cache/pricing-catalog.json` if present on disk.
 */
export function loadCachedPricingCatalog(root?: string): Map<string, ResolvedPrice> {
  const map = new Map<string, ResolvedPrice>();
  if (!root) return map;
  const file = join(root, 'cache', 'pricing-catalog.json');
  if (!existsSync(file)) return map;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Data;
    for (const [providerId, providerVal] of Object.entries(parsed)) {
      if (!providerVal || typeof providerVal !== 'object' || Array.isArray(providerVal)) continue;
      const models = (providerVal as Data).models;
      if (!models || typeof models !== 'object' || Array.isArray(models)) continue;
      for (const [modelId, modelVal] of Object.entries(models as Data)) {
        if (!modelVal || typeof modelVal !== 'object' || Array.isArray(modelVal)) continue;
        const cost = (modelVal as Data).cost as Data | undefined;
        if (!cost || typeof cost.input !== 'number' || typeof cost.output !== 'number') continue;
        const entry: ResolvedPrice = {
          input: cost.input,
          output: cost.output,
          ...(typeof cost.cache_read === 'number' ? { cacheRead: cost.cache_read } : {}),
          ...(typeof cost.cache_write === 'number' ? { cacheWrite: cost.cache_write } : {}),
          currency: 'USD',
          source: 'catalog_cached',
        };
        map.set(`${providerId.toLowerCase()}:${modelId.toLowerCase()}`, entry);
        const short = normalizeModelLookupKey(modelId);
        if (!map.has(short)) map.set(short, entry);
      }
    }
  } catch {
    // Ignore unreadable or malformed local cache; bundled baseline remains authoritative offline.
  }
  return map;
}

function lookupCatalogPrice(
  catalog: Map<string, ResolvedPrice>,
  providerKey: string | undefined,
  modelId: string,
): ResolvedPrice | undefined {
  const lower = modelId.toLowerCase();
  const short = normalizeModelLookupKey(modelId);
  const hyphen = short.replace(/\./g, '-');
  if (providerKey) {
    const hit =
      catalog.get(`${providerKey.toLowerCase()}:${lower}`) ?? catalog.get(`${providerKey.toLowerCase()}:${short}`);
    if (hit) return hit;
  }
  return catalog.get(lower) ?? catalog.get(short) ?? catalog.get(hyphen);
}

/**
 * Resolves a model's active tariff using 4-layer offline-first precedence:
 * 1. User per-model price override (from `models` table)
 * 2. Cached open pricing catalog (`models.dev` snapshot on disk, when present)
 * 3. Bundled offline baseline (`presets.json` + official reference table)
 */
export function resolveModelTariff(params: {
  store: Store;
  connection?: Connection;
  modelId?: string;
  cachedCatalog?: Map<string, ResolvedPrice>;
}): ResolvedPrice | undefined {
  const { store, connection, modelId, cachedCatalog } = params;
  if (!modelId) return undefined;

  // Layer 1: Explicit user / model-level price override saved on the connection's model row.
  if (connection) {
    const modelRow = store
      .list<Model>(TABLE.model)
      .find((row) => row.connectionId === connection.id && row.modelId === modelId);
    const price: ModelPrice | undefined = modelRow?.price;
    if (price && (price.input > 0 || price.output > 0)) {
      const bundled = lookupCatalogPrice(getBundledIndex(), connection.presetId, modelId);
      const differsFromBundled =
        !bundled ||
        bundled.input !== price.input ||
        bundled.output !== price.output ||
        price.cacheRead !== undefined ||
        price.cacheWrite !== undefined ||
        (price.currency && price.currency !== bundled.currency);
      return {
        input: price.input,
        output: price.output,
        cacheRead: price.cacheRead ?? bundled?.cacheRead,
        cacheWrite: price.cacheWrite ?? bundled?.cacheWrite,
        currency: price.currency ?? 'USD',
        source: differsFromBundled ? 'user_override' : 'catalog_bundled',
      };
    }
  }

  const providerKey = connection?.presetId ?? connection?.kind;
  // Layer 3: Local cached open pricing catalog (P1 sync destination).
  if (cachedCatalog?.size) {
    const cached = lookupCatalogPrice(cachedCatalog, providerKey, modelId);
    if (cached) return cached;
  }

  // Layer 4: Bundled offline baseline (`presets.json` + curated official reference table).
  return lookupCatalogPrice(getBundledIndex(), providerKey, modelId);
}

function toUsd(amount: number, currency: PriceCurrency): number {
  return currency === 'CNY' ? amount * CNY_TO_USD : amount;
}

/**
 * Computes estimated run cost while strictly separating API spend from subscription value
 * and marking unpriced models transparently rather than fabricating $0.
 */
export function estimateRunCost(params: {
  billingKind: BillingKind;
  usage?: RunUsage;
  modelId?: string;
  tariff?: ResolvedPrice;
}): EstimatedCost {
  const { billingKind, usage, modelId, tariff } = params;
  if (billingKind === 'local') {
    return { costKind: 'free', costUsd: 0, costCurrency: 'USD', pricingSource: 'none' };
  }
  if (!usage || (usage.totalTokens ?? 0) <= 0) {
    return { costKind: 'unpriced', costUsd: null, costCurrency: 'USD', pricingSource: 'none' };
  }

  const computeFromTariff = (rate: ResolvedPrice): number => {
    const { cacheRead, cacheWrite } = defaultCacheRates(modelId ?? '', rate);
    const input = usage.inputTokens ?? 0;
    const output = (usage.outputTokens ?? 0) + (usage.reasoningTokens ?? 0);
    const cr = usage.cacheReadTokens ?? usage.cachedTokens ?? 0;
    const cw = usage.cacheWriteTokens ?? 0;
    const mult = longContextMultipliers(modelId, input + cr);
    const raw =
      (input * rate.input * mult.input +
        output * rate.output * mult.output +
        cr * cacheRead * mult.input +
        cw * cacheWrite * mult.input) /
      1_000_000;
    return toUsd(raw, rate.currency);
  };

  if (billingKind === 'subscription') {
    if (!tariff) {
      return { costKind: 'unpriced', costUsd: null, costCurrency: 'USD', pricingSource: 'none' };
    }
    return {
      costKind: 'subscription_value',
      costUsd: computeFromTariff(tariff),
      costCurrency: tariff.currency,
      pricingSource: tariff.source,
    };
  }

  // API (or unknown pay-as-you-go) precedence: user_override > runtime reported > cached/bundled catalog.
  if (tariff?.source === 'user_override') {
    return {
      costKind: 'actual_estimate',
      costUsd: computeFromTariff(tariff),
      costCurrency: tariff.currency,
      pricingSource: 'user_override',
    };
  }
  if (
    typeof usage.reportedCostUsd === 'number' &&
    Number.isFinite(usage.reportedCostUsd) &&
    usage.reportedCostUsd >= 0
  ) {
    return {
      costKind: 'actual_estimate',
      costUsd: usage.reportedCostUsd,
      costCurrency: 'USD',
      pricingSource: 'reported',
    };
  }
  if (tariff) {
    return {
      costKind: 'actual_estimate',
      costUsd: computeFromTariff(tariff),
      costCurrency: tariff.currency,
      pricingSource: tariff.source,
    };
  }
  return { costKind: 'unpriced', costUsd: null, costCurrency: 'USD', pricingSource: 'none' };
}

export function countUserPriceOverrides(store: Store): number {
  const bundled = getBundledIndex();
  let count = 0;
  for (const model of store.list<Model>(TABLE.model)) {
    if (!model.price || (model.price.input === 0 && model.price.output === 0)) continue;
    const ref = lookupCatalogPrice(bundled, undefined, model.modelId);
    if (
      !ref ||
      ref.input !== model.price.input ||
      ref.output !== model.price.output ||
      model.price.cacheRead !== undefined ||
      model.price.cacheWrite !== undefined
    ) {
      count++;
    }
  }
  return count;
}
