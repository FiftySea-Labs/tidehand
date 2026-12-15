import type { Store } from '../../shared/host';
import {
  isScopedQuotaWindow,
  selectQuotaWindowsForModel,
  type RouteQuota,
  type RouteStrategy,
} from '../../shared/model-routing';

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
const refusalCooldownByStore = new WeakMap<
  Store,
  Map<string, { strikes: number; cooldownUntil: number; lastStrikeAt: number }>
>();
const FAILURE_COOLDOWN_MS = 15 * 60_000;
const REFUSAL_COOLDOWN_STRIKE_THRESHOLD = 2;
const REFUSAL_STRIKE_DECAY_MS = 30 * 60_000;
const REFUSAL_COOLDOWN_BASE_MS = 10 * 60_000;
const REFUSAL_COOLDOWN_MAX_MS = 60 * 60_000;
const KEEP_HEADROOM_GAP = 20;

export function recordCandidateFailure(
  store: Store,
  candidateKey: string,
  now = Date.now(),
  options?: { refusal?: boolean },
): void {
  const map = recentFailuresByStore.get(store) ?? new Map<string, number>();
  recentFailuresByStore.set(store, map);
  map.set(candidateKey, now);
  if (options?.refusal) {
    const refusalMap =
      refusalCooldownByStore.get(store) ??
      new Map<string, { strikes: number; cooldownUntil: number; lastStrikeAt: number }>();
    refusalCooldownByStore.set(store, refusalMap);
    const prev = refusalMap.get(candidateKey);
    const prevExpired =
      prev !== undefined && prev.cooldownUntil <= now && now - prev.lastStrikeAt > REFUSAL_STRIKE_DECAY_MS;
    const strikes = (prevExpired ? 0 : (prev?.strikes ?? 0)) + 1;
    let cooldownUntil = prevExpired ? 0 : (prev?.cooldownUntil ?? 0);
    if (strikes >= REFUSAL_COOLDOWN_STRIKE_THRESHOLD) {
      const exponent = strikes - REFUSAL_COOLDOWN_STRIKE_THRESHOLD;
      const durationMs = Math.min(REFUSAL_COOLDOWN_MAX_MS, REFUSAL_COOLDOWN_BASE_MS * 2 ** exponent);
      cooldownUntil = now + durationMs;
    }
    refusalMap.set(candidateKey, { strikes, cooldownUntil, lastStrikeAt: now });
  }
}

export function clearCandidateFailure(store: Store, candidateKey: string): void {
  recentFailuresByStore.get(store)?.delete(candidateKey);
  refusalCooldownByStore.get(store)?.delete(candidateKey);
}

export function getRefusalCooldownCandidates(store: Store, now = Date.now()): Set<string> {
  const map = refusalCooldownByStore.get(store);
  const out = new Set<string>();
  if (!map) return out;
  for (const [key, entry] of map.entries()) {
    if (entry.cooldownUntil > now) {
      out.add(key);
    } else if (entry.cooldownUntil === 0 && now - entry.lastStrikeAt > REFUSAL_STRIKE_DECAY_MS) {
      map.delete(key);
    } else if (entry.cooldownUntil > 0 && now - entry.cooldownUntil > REFUSAL_COOLDOWN_MAX_MS) {
      map.delete(key);
    }
  }
  return out;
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

/**
 * Evaluates whether a source's active model-scoped quota windows are at or below a route's
 * minimum reserve floor. Pay-as-you-go sources without active quota windows are never blocked.
 */
export function evaluateQuotaReserve(
  quota: RouteQuota | undefined,
  now: number,
  modelId?: string,
  reservePercent?: number,
): { belowReserve: boolean; retryAt?: number } {
  if (typeof reservePercent !== 'number' || !Number.isFinite(reservePercent) || reservePercent <= 0) {
    return { belowReserve: false };
  }
  const allWindows = quota?.windows ?? [];
  if (allWindows.length === 0) return { belowReserve: false };
  const matchedAllWindows = modelId ? selectQuotaWindowsForModel(allWindows, modelId) : allWindows;
  const windows = matchedAllWindows.filter((window) => !window.resetsAt || window.resetsAt > now);
  if (windows.length === 0) return { belowReserve: false };
  const breaching = windows.filter(
    (window) =>
      typeof window.remaining === 'number' && Number.isFinite(window.remaining) && window.remaining <= reservePercent,
  );
  if (breaching.length === 0) return { belowReserve: false };
  const resetTimes = breaching.map((window) => window.resetsAt);
  const retryAt =
    resetTimes.length > 0 && resetTimes.every((time) => time !== undefined)
      ? Math.max(...(resetTimes as number[]))
      : undefined;
  return { belowReserve: true, retryAt };
}

export function quotaMetrics(quota: RouteQuota | undefined, now: number, modelId?: string, reservePercent?: number) {
  const allWindows = quota?.windows ?? [];
  const hasScopedWindows = allWindows.some(isScopedQuotaWindow);
  const matchedAllWindows = modelId ? selectQuotaWindowsForModel(allWindows, modelId) : allWindows;
  const windows = matchedAllWindows.filter((window) => !window.resetsAt || window.resetsAt > now);
  const resetTimes = windows.filter((window) => window.remaining <= 0).map((window) => window.resetsAt);
  const exhausted = windows.some((window) => window.remaining <= 0);
  const spent = exhausted && quota?.credits === true;
  const reserve = evaluateQuotaReserve(quota, now, modelId, reservePercent);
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
    belowReserve: reserve.belowReserve,
    reserveRetryAt: reserve.retryAt,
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
