import type { Store } from '../../shared/host';
import { routeStrategy, type RouteStrategy } from '../../shared/model-routing';
import type { Candidate } from './routes';
import { pickRoute, routeCursor, type Member } from './strategy';
import type { Route } from './types';

export type DispatchPick = {
  id: string;
  version: number;
  cursor: string;
  strategy: RouteStrategy;
  picked: string;
  participants: Member[];
};

export function selectRouteMembers(
  store: Store,
  route: Route | undefined,
  routes: Route[],
  candidates: Candidate[],
  memberFor: (candidate: Candidate) => Member,
  modelKey: string | undefined,
  now: number,
  reservations?: boolean,
): { members: Member[]; accounts: Map<string, DispatchPick> } {
  const accounts = new Map<string, DispatchPick>();
  const members = candidates.map(memberFor);
  if (route?.kind !== 'providerRoute' || route.accountPool) return { members, accounts };
  for (const pool of routes.filter((row) => row.accountPool && row.enabled)) {
    const entries = pool.candidates.flatMap((entry) => {
      const candidate = candidates.find((row) => row.connectionId === entry.connectionId);
      return entry.enabled && candidate ? [{ ...memberFor(candidate), weight: entry.weight ?? 1 }] : [];
    });
    const matching = candidates.filter((candidate) =>
      pool.candidates.some((entry) => entry.connectionId === candidate.connectionId),
    );
    if (!matching.length) continue;
    const cursor = JSON.stringify([pool.id, modelKey ?? null]);
    const strategy = routeStrategy(pool.strategy) ?? 'expiring';
    const decision = pickRoute(entries, strategy, routeCursor(store, cursor, reservations), now);
    const selected = matching.find((candidate) => candidate.key === decision.picked);
    const keys = new Set(matching.map((candidate) => candidate.key));
    const index = members.findIndex((member) => keys.has(member.key));
    const weight = members[index].weight;
    for (let at = members.length - 1; at >= index; at--) {
      if (keys.has(members[at].key)) members.splice(at, 1);
    }
    if (!selected || !decision.picked) continue;
    members.splice(index, 0, { ...memberFor(selected), key: pool.id, weight });
    accounts.set(pool.id, {
      id: pool.id,
      version: pool.version,
      cursor,
      strategy,
      picked: decision.picked,
      participants: decision.participants,
    });
  }
  return { members, accounts };
}
