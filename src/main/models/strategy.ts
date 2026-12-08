import type { Store } from '../../shared/host';
import type { RateWindow, RouteQuota, RouteStrategy } from '../../shared/model-routing';

export type Member = {
  key: string;
  weight: number;
  running: number;
  quota?: RouteQuota;
  modelId?: string;
  cost?: number;
};
type Cursor = { last?: string; scores?: Record<string, number> };
export type RouteDecision =
  | RouteStrategy
  | 'configured_order'
  | 'quota_unavailable'
  | 'price_unavailable'
  | 'continuity';
const stateTable = 'model_route_cursor';
const active = new WeakMap<Store, Map<string, number>>();
const recentFailuresByStore = new WeakMap<Store, Map<string, number>>();
const FAILURE_COOLDOWN_MS = 15 * 60_000;
const KEEP_HEADROOM_GAP = 20;

export function recordCandidateFailure(store: Store, candidateKey: string, now = Date.now()): void {
  const map = recentFailuresByStore.get(store) ?? new Map<string, number>();
  recentFailuresByStore.set(store, map);
  map.set(candidateKey, now);
}

export function clearCandidateFailure(store: Store, candidateKey: string): void {
  recentFailuresByStore.get(store)?.delete(candidateKey);
}

export function getRecentFailedCandidates(store: Store, now = Date.now()): Set<string> {
  const map = recentFailuresByStore.get(store);
  const out = new Set<string>();
  if (!map) return out;
  for (const [key, failedAt] of map.entries()) {
    if (now - failedAt <= FAILURE_COOLDOWN_MS) out.add(key);
    else map.delete(key);
  }
  return out;
}

export function running(store: Store, destination: string): number {
  return active.get(store)?.get(destination) ?? 0;
}

export function reserve(store: Store, destination: string): () => void {
  const counts = active.get(store) ?? new Map<string, number>();
  active.set(store, counts);
  counts.set(destination, (counts.get(destination) ?? 0) + 1);
  return () => {
    const count = (counts.get(destination) ?? 1) - 1;
    if (count > 0) counts.set(destination, count);
    else counts.delete(destination);
  };
}

type RoutePick = { strategy: RouteStrategy; picked: string; members: Member[] };
const reservations = new WeakMap<Store, Map<string, Set<RoutePick>>>();

function advance(state: Cursor, { strategy, picked, members }: RoutePick): Cursor {
  const total = members.reduce((sum, member) => sum + member.weight, 0);
  const scores =
    strategy === 'weighted'
      ? Object.fromEntries(
          members.map((member) => [
            member.key,
            (state.scores?.[member.key] ?? 0) + member.weight - (member.key === picked ? total : 0),
          ]),
        )
      : undefined;
  return { last: picked, scores };
}

export function routeCursor(store: Store, id: string | undefined, includeReservations = false): Cursor {
  if (!id) return {};
  let state: Cursor = store.get<{ id: string } & Cursor>(stateTable, id) ?? {};
  if (includeReservations) for (const pick of reservations.get(store)?.get(id) ?? []) state = advance(state, pick);
  return state;
}

export function recordRoutePick(
  store: Store,
  id: string,
  strategy: RouteStrategy,
  picked: string,
  members: Member[],
): void {
  store.transaction(() =>
    store.put(stateTable, { id, ...advance(routeCursor(store, id), { strategy, picked, members }) }),
  );
}

export function reserveRoutePick(store: Store, id: string, strategy: RouteStrategy, picked: string, members: Member[]) {
  const pending = reservations.get(store) ?? new Map<string, Set<RoutePick>>();
  reservations.set(store, pending);
  const picks = pending.get(id) ?? new Set<RoutePick>();
  pending.set(id, picks);
  const pick = { strategy, picked, members };
  picks.add(pick);
  const release = () => {
    const removed = picks.delete(pick);
    if (!picks.size && pending.get(id) === picks) pending.delete(id);
    return removed;
  };
  return {
    release,
    accept() {
      if (release()) recordRoutePick(store, id, strategy, picked, members);
    },
  };
}

type ScopedQuotaWindow = RateWindow & {
  pool?: 'gemini' | 'claude_gpt';
  models?: string[];
};

function inferPoolFromText(raw?: string): 'gemini' | 'claude_gpt' | undefined {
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

const SCOPED_MODEL_PREFIX_RE = /^(?:antigravity|google|models|anthropic|openai|vertex|publishers\/google\/models)\//u;

function normalizeScopedModelId(raw: string): string {
  let norm = raw.trim().toLowerCase();
  while (SCOPED_MODEL_PREFIX_RE.test(norm)) {
    norm = norm.replace(SCOPED_MODEL_PREFIX_RE, '');
  }
  return norm;
}

function inferModelPool(modelId: string): 'gemini' | 'claude_gpt' | undefined {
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

function isScopedWindow(window: ScopedQuotaWindow): boolean {
  return Boolean(
    (Array.isArray(window.models) && window.models.length > 0) || window.pool || inferPoolFromText(window.label),
  );
}

function matchesExplicitWindowModels(window: ScopedQuotaWindow, normModel: string): boolean {
  if (!Array.isArray(window.models) || window.models.length === 0) return false;
  return window.models.some((entry) => {
    const normEntry = normalizeScopedModelId(entry);
    if (!normEntry) return false;
    return normEntry === normModel || normModel.startsWith(`${normEntry}-`) || normEntry.startsWith(`${normModel}-`);
  });
}

function selectWindowsForModel(allWindows: readonly ScopedQuotaWindow[], modelId: string): ScopedQuotaWindow[] {
  const normModel = normalizeScopedModelId(modelId);
  if (!normModel) return [...allWindows];
  // Stage 1: match explicit `window.models` entries after stripping provider prefixes.
  const explicitMatches = allWindows.filter((window) => matchesExplicitWindowModels(window, normModel));
  if (explicitMatches.length > 0) {
    const unscoped = allWindows.filter((window) => !isScopedWindow(window));
    return [...explicitMatches, ...unscoped];
  }
  // Stage 2: fall back to matching `window.pool` (or label-inferred pool) against `inferModelPool(modelId)`.
  const candidatePool = inferModelPool(normModel);
  if (!candidatePool) return [...allWindows];
  return allWindows.filter((window) => {
    const winPool = window.pool ?? inferPoolFromText(window.label);
    return !winPool || winPool === candidatePool;
  });
}

export function quotaMetrics(quota: RouteQuota | undefined, now: number, modelId?: string) {
  const allWindows = (quota?.windows ?? []) as ScopedQuotaWindow[];
  const hasScopedWindows = allWindows.some(isScopedWindow);
  const matchedAllWindows = modelId ? selectWindowsForModel(allWindows, modelId) : allWindows;
  const windows = matchedAllWindows.filter((window) => !window.resetsAt || window.resetsAt > now);
  const resetTimes = windows.filter((window) => window.remaining <= 0).map((window) => window.resetsAt);
  const exhausted = windows.some((window) => window.remaining <= 0);
  const spent = exhausted && quota?.credits === true;
  const allMatchingWindowsReset =
    matchedAllWindows.some(
      (window) => window.remaining <= 0 && window.resetsAt !== undefined && window.resetsAt <= now,
    ) && !exhausted;
  // When a model is scoped against explicit per-model/per-pool quota windows or every
  // exhausted matching window has already reset, and there is no account-level hard block
  // (`accountBlocked`), do not inherit a stale connection-level `quota.blocked = true` flag.
  const ignoreStaleConnectionBlocked = Boolean(
    !quota?.accountBlocked && allWindows.length > 0 && ((modelId && hasScopedWindows) || allMatchingWindowsReset),
  );
  const effectiveQuotaBlocked =
    quota?.accountBlocked === true || (!ignoreStaleConnectionBlocked && quota?.blocked === true);
  const fiveHour = windows.find((window) => window.minutes === 300);
  const urgency = windows.flatMap((window) =>
    window.resetsAt && window.minutes && window.remaining > 0
      ? [(window.remaining * window.minutes * 60_000) / (window.resetsAt - now)]
      : [],
  );
  return {
    blocked: effectiveQuotaBlocked || (exhausted && !spent),
    retryAt:
      resetTimes.length && resetTimes.every((time) => time !== undefined)
        ? Math.max(...(resetTimes as number[]))
        : undefined,
    spent,
    included: windows.length > 0 && !exhausted && !effectiveQuotaBlocked,
    headroom: windows.length ? Math.min(...windows.map((window) => window.remaining)) : undefined,
    urgency: urgency.length ? Math.max(...urgency) : undefined,
    fiveHour: fiveHour?.resetsAt && fiveHour.resetsAt - now > 20 * 60_000 ? fiveHour.remaining : undefined,
  };
}

export function pickRoute(
  members: Member[],
  strategy: RouteStrategy,
  state: Cursor,
  now: number,
  options?: { keepKey?: string; recentFailures?: ReadonlySet<string> },
) {
  const metrics = members
    .map((member) => ({ ...member, ...quotaMetrics(member.quota, now, member.modelId) }))
    .filter((member) => !member.blocked);
  const preferred = metrics.filter((member) => !member.spent);
  const baseOpen = preferred.length ? preferred : metrics;
  if (!baseOpen.length) return { picked: undefined, ranking: strategy, participants: [] };

  // Demote recently failed candidates to the tail when healthy alternatives exist.
  const failedSet = options?.recentFailures;
  const healthy = failedSet && failedSet.size > 0 ? baseOpen.filter((member) => !failedSet.has(member.key)) : baseOpen;
  const open = healthy.length ? healthy : baseOpen;

  const ordered = <T extends { key: string }>(pool: T[]) => {
    const last = members.findIndex((member) => member.key === state.last);
    return pool.find((member) => members.findIndex((row) => row.key === member.key) > last) ?? pool[0];
  };
  const selected = (key: string, ranking: RouteDecision = strategy) => ({ picked: key, ranking, participants: open });

  const keepMember = options?.keepKey ? open.find((member) => member.key === options.keepKey) : undefined;
  if (keepMember && (strategy === 'rotate' || strategy === 'weighted' || strategy === 'drain')) {
    return selected(keepMember.key, 'continuity');
  }

  if (strategy === 'order') return selected(open[0].key, 'configured_order');
  if (strategy === 'rotate') return selected(ordered(open).key);
  if (strategy === 'drain') return selected((open.find((member) => member.key === state.last) ?? ordered(open)).key);
  if (strategy === 'weighted') {
    const score = (member: Member) => (state.scores?.[member.key] ?? 0) + member.weight;
    return selected(open.reduce((best, member) => (score(member) > score(best) ? member : best)).key);
  }
  if (strategy === 'cheapest') {
    const cost = (member: (typeof open)[number]) => (member.included ? 0 : (member.cost ?? Infinity));
    const best = open.reduce((first, member) => (cost(member) < cost(first) ? member : first));
    if (keepMember && cost(best) >= cost(keepMember)) {
      return selected(keepMember.key, 'continuity');
    }
    return selected(best.key, Number.isFinite(cost(best)) ? strategy : 'price_unavailable');
  }
  if (strategy === 'headroom') {
    const best = open.reduce((first, member) => ((member.headroom ?? -1) > (first.headroom ?? -1) ? member : first));
    if (
      keepMember &&
      keepMember.headroom !== undefined &&
      (best.headroom ?? -1) - keepMember.headroom < KEEP_HEADROOM_GAP
    ) {
      return selected(keepMember.key, 'continuity');
    }
    return selected(best.key, best.headroom === undefined ? 'quota_unavailable' : strategy);
  }

  const roomy = open.filter((member) => member.fiveHour === undefined || member.fiveHour / (member.running + 1) > 15);
  const pool = roomy.length ? roomy : open;
  const urgency = Math.max(...pool.map((member) => member.urgency ?? -1));
  if (urgency < 0)
    return selected(keepMember ? keepMember.key : pool[0].key, keepMember ? 'continuity' : 'quota_unavailable');
  if (keepMember && keepMember.urgency !== undefined && urgency <= keepMember.urgency * 1.25) {
    return selected(keepMember.key, 'continuity');
  }
  const similar = pool.filter((member) => (member.urgency ?? -1) >= urgency * 0.9);
  return selected(similar.reduce((first, member) => (member.running < first.running ? member : first)).key);
}
