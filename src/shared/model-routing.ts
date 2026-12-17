export const strategies = ['expiring', 'order', 'cheapest', 'rotate', 'weighted', 'headroom', 'drain'] as const;
export type RouteStrategy = (typeof strategies)[number];

export const ROUTE_RESERVE_PERCENTS = [10, 15, 20, 25, 30] as const;
export const RECOMMENDED_ROUTE_RESERVE_PERCENT = 10;

/**
 * Normalizes a route quota reserve floor percentage.
 * Accepts integers in `1..99`, treating `0`, `null`, or `undefined` as disabled (`undefined`).
 */
export function sanitizeRouteReservePercent(value: unknown): number | undefined {
  if (value === undefined || value === null || value === 0) return undefined;
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 99) {
    return value;
  }
  return undefined;
}

export function routeStrategy(value: unknown): RouteStrategy | undefined {
  if (value === 'ordered' || value === 'order') return 'order';
  if (value === 'auto' || value === 'expiring' || value === 'least' || value === 'usage') return 'expiring';
  if (value === 'round') return 'rotate';
  if (value === 'weight') return 'weighted';
  return strategies.find((strategy) => strategy === value);
}

export type QuotaPool = 'gemini' | 'claude_gpt';
export type RateWindow = {
  remaining: number;
  resetsAt?: number;
  minutes?: number;
  label?: string;
  pool?: QuotaPool;
  models?: string[];
};
export type QuotaBalance = {
  /** ISO-4217 currency code (e.g. 'CNY', 'USD') or uppercase unit code. */
  currency: string;
  /** Total available monetary balance (`granted + toppedUp`). */
  amount: number;
  /** Optional total credited/purchased ceiling when reported (e.g. OpenRouter credits). */
  total?: number;
  /** Optional granted/promotional balance portion. */
  granted?: number;
  /** Optional topped-up/prepaid balance portion. */
  toppedUp?: number;
};
export type RouteQuota = {
  windows: RateWindow[];
  /** Absolute monetary balances reported by pay-as-you-go balance APIs (e.g. DeepSeek, OpenRouter). */
  balances?: QuotaBalance[];
  credits: boolean;
  blocked?: boolean;
  /** Account-level hard block (e.g. spend control or depleted credits) that window resets cannot clear. */
  accountBlocked?: boolean;
  observedAt: number;
};

/**
 * Returns true when a quota snapshot carries at least one percentage window or monetary balance entry.
 */
export function hasQuotaReading(quota?: Pick<RouteQuota, 'windows' | 'balances'> | null): boolean {
  return (
    (Array.isArray(quota?.windows) && quota.windows.length > 0) ||
    (Array.isArray(quota?.balances) && quota.balances.length > 0)
  );
}

const SCOPED_MODEL_PREFIX_RE = /^(?:antigravity|google|models|anthropic|openai|vertex|publishers\/google\/models)\//u;

function normalizeScopedModelId(raw: string): string {
  let norm = raw.trim().toLowerCase();
  while (SCOPED_MODEL_PREFIX_RE.test(norm)) {
    norm = norm.replace(SCOPED_MODEL_PREFIX_RE, '');
  }
  return norm;
}

/**
 * Infers a multi-pool quota family from a provider group name or window label.
 */
export function inferQuotaPoolFromText(raw?: string): QuotaPool | undefined {
  if (!raw) return undefined;
  const lower = raw.trim().toLowerCase();
  if (!lower) return undefined;
  if (lower.includes('gemini')) return 'gemini';
  if (
    lower.includes('claude') ||
    lower.includes('gpt') ||
    lower.includes('openai') ||
    lower.includes('anthropic') ||
    lower.includes('3p') ||
    lower.includes('third-party') ||
    lower.includes('third party')
  ) {
    return 'claude_gpt';
  }
  return undefined;
}

/**
 * Infers the quota pool for a model ID after stripping provider-specific prefixes.
 */
export function inferQuotaPoolForModel(modelId?: string): QuotaPool | undefined {
  if (!modelId) return undefined;
  const norm = normalizeScopedModelId(modelId);
  if (!norm) return undefined;
  if (/(?:^|[/\-_.])gemini(?:$|[/\-_.0-9])/u.test(norm) || norm.startsWith('gemini')) return 'gemini';
  if (
    /(?:^|[/\-_.])(?:claude|gpt|chatgpt|o[134])(?:$|[/\-_.0-9])/u.test(norm) ||
    norm.startsWith('claude') ||
    norm.startsWith('gpt')
  ) {
    return 'claude_gpt';
  }
  return undefined;
}

/**
 * Returns true when a rate-limit window is scoped to specific models or a model-family pool.
 */
export function isScopedQuotaWindow(window: RateWindow): boolean {
  return Boolean(
    (Array.isArray(window.models) && window.models.length > 0) || window.pool || inferQuotaPoolFromText(window.label),
  );
}

function matchesExplicitWindowModels(window: RateWindow, normModel: string, mode: 'exact' | 'prefix'): boolean {
  if (!Array.isArray(window.models) || window.models.length === 0) return false;
  return window.models.some((entry) => {
    const normEntry = normalizeScopedModelId(entry);
    if (!normEntry) return false;
    if (mode === 'exact') return normEntry === normModel;
    return normModel.startsWith(`${normEntry}-`) || normEntry.startsWith(`${normModel}-`);
  });
}

/**
 * Filters a connection's rate-limit windows down to those governing a specific model.
 * Uses exact `window.models` matching first, then hyphen-delimited variant prefix matching,
 * then falls back to `window.pool` / label-inferred pool while keeping unscoped windows intact.
 */
export function selectQuotaWindowsForModel(allWindows: readonly RateWindow[], modelId?: string): RateWindow[] {
  if (!modelId) return [...allWindows];
  const normModel = normalizeScopedModelId(modelId);
  if (!normModel) return [...allWindows];
  const exactMatches = allWindows.filter((window) => matchesExplicitWindowModels(window, normModel, 'exact'));
  if (exactMatches.length > 0) {
    const unscoped = allWindows.filter((window) => !isScopedQuotaWindow(window));
    return [...exactMatches, ...unscoped];
  }
  const prefixMatches = allWindows.filter((window) => matchesExplicitWindowModels(window, normModel, 'prefix'));
  if (prefixMatches.length > 0) {
    const unscoped = allWindows.filter((window) => !isScopedQuotaWindow(window));
    return [...prefixMatches, ...unscoped];
  }
  const candidatePool = inferQuotaPoolForModel(normModel);
  if (!candidatePool) return [...allWindows];
  return allWindows.filter((window) => {
    if (!isScopedQuotaWindow(window)) return true;
    const winPool = window.pool ?? inferQuotaPoolFromText(window.label);
    return winPool !== undefined && winPool === candidatePool;
  });
}

/**
 * Computes the clamped, rounded minimum remaining percentage (0..100) across active windows
 * applicable to a model. Returns `undefined` when no active matching windows exist.
 */
export function quotaRemainingPercentForModel(
  quota: RouteQuota | undefined,
  modelId?: string,
  now = Date.now(),
): number | undefined {
  if (!Array.isArray(quota?.windows) || quota.windows.length === 0) return undefined;
  const scoped = selectQuotaWindowsForModel(quota.windows, modelId);
  const active = scoped.filter(
    (window) =>
      typeof window.remaining === 'number' &&
      Number.isFinite(window.remaining) &&
      (!window.resetsAt || window.resetsAt > now),
  );
  return active.length
    ? Math.min(...active.map((window) => Math.max(0, Math.min(100, Math.round(window.remaining)))))
    : undefined;
}
export type PriceCurrency = 'USD' | 'CNY';
export type ModelPrice = {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  currency?: PriceCurrency;
};

export type RouteWindow = { start: number; end: number; days: number[]; routeId: string };

/**
 * Returns the remaining time share (0..100) for a rate-limit window so UI quota
 * bars can draw a subtle pace mark comparing remaining quota vs. remaining time.
 */
export function computeQuotaPaceRemainingPercent(
  resetsAt: number | undefined,
  windowMinutes: number | undefined,
  now = Date.now(),
): number | undefined {
  if (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt)) return undefined;
  if (typeof windowMinutes !== 'number' || !Number.isFinite(windowMinutes) || windowMinutes <= 0) return undefined;
  const totalMs = windowMinutes * 60_000;
  const remainingMs = resetsAt - now;
  if (remainingMs <= 0) return 0;
  if (remainingMs >= totalMs) return 100;
  return Math.round((remainingMs / totalMs) * 1000) / 10;
}
