import type { Run, Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { getBotGrantMode, isBotReadable, resolveRunAccess, resolveRunPrincipalId } from './grants';
import type { PrincipalAclPolicy } from './types';

function stripMemoryReadsFromMessage(entry: unknown): unknown {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
  const record = entry as Record<string, unknown>;
  if (!Object.hasOwn(record, 'memoryReads')) return entry;
  const { memoryReads: _stripped, ...rest } = record;
  return rest;
}

/**
 * Redacts unreadable member BOT IDs, runs, `runBotIds` entries, and cross-member `handoffNote`
 * fields from a `GroupRound` before returning it over RPC to a non-owner principal.
 */
export function filterGroupRoundForPolicy(store: Store, policy: PrincipalAclPolicy, value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const round = value as Record<string, unknown>;
  const filterRunIds = (raw: unknown): string[] =>
    Array.isArray(raw)
      ? raw.filter((rid): rid is string => {
          if (typeof rid !== 'string' || !rid.trim()) return false;
          const run = store.get<Run>(STORE_TABLES.runs, rid.trim());
          if (!run) return false;
          if (!resolveRunAccess(store, policy, run).readable) return false;
          return run.request.executor.kind !== 'bot' || isBotReadable(getBotGrantMode(policy, run.request.executor.id));
        })
      : [];
  const filterBotIds = (raw: unknown): string[] =>
    Array.isArray(raw)
      ? raw.filter((bid): bid is string => typeof bid === 'string' && isBotReadable(getBotGrantMode(policy, bid)))
      : [];
  const rawBotIdCandidates = [
    ...(Array.isArray(round.targetBotIds) ? round.targetBotIds : []),
    ...(Array.isArray(round.visitedBotIds) ? round.visitedBotIds : []),
    ...(Array.isArray(round.pendingBotIds) ? round.pendingBotIds : []),
    ...(round.runBotIds && typeof round.runBotIds === 'object' && !Array.isArray(round.runBotIds)
      ? Object.values(round.runBotIds as Record<string, unknown>)
      : []),
    ...(round.botTurnCounts && typeof round.botTurnCounts === 'object' && !Array.isArray(round.botTurnCounts)
      ? Object.keys(round.botTurnCounts as Record<string, unknown>)
      : []),
  ];
  const hasUnreadableBot = rawBotIdCandidates.some(
    (bid) => typeof bid === 'string' && bid.trim().length > 0 && !isBotReadable(getBotGrantMode(policy, bid)),
  );
  const next: Record<string, unknown> = {
    ...round,
    targetBotIds: filterBotIds(round.targetBotIds),
    activeRunIds: filterRunIds(round.activeRunIds),
    completedRunIds: filterRunIds(round.completedRunIds),
  };
  if (Array.isArray(round.pendingBotIds)) next.pendingBotIds = filterBotIds(round.pendingBotIds);
  if (Array.isArray(round.visitedBotIds)) next.visitedBotIds = filterBotIds(round.visitedBotIds);
  if (round.runBotIds && typeof round.runBotIds === 'object' && !Array.isArray(round.runBotIds)) {
    const filteredRunBotIds: Record<string, string> = {};
    for (const [rid, bid] of Object.entries(round.runBotIds as Record<string, unknown>)) {
      if (typeof bid !== 'string' || !isBotReadable(getBotGrantMode(policy, bid))) continue;
      const run = store.get<Run>(STORE_TABLES.runs, rid);
      if (run && !resolveRunAccess(store, policy, run).readable) continue;
      filteredRunBotIds[rid] = bid;
    }
    next.runBotIds = filteredRunBotIds;
  }
  if (round.botTurnCounts && typeof round.botTurnCounts === 'object' && !Array.isArray(round.botTurnCounts)) {
    const filteredTurnCounts: Record<string, number> = {};
    for (const [bid, count] of Object.entries(round.botTurnCounts as Record<string, unknown>)) {
      if (!isBotReadable(getBotGrantMode(policy, bid))) continue;
      if (typeof count === 'number' && Number.isFinite(count)) filteredTurnCounts[bid] = count;
    }
    next.botTurnCounts = filteredTurnCounts;
  }
  if (hasUnreadableBot) delete next.handoffNote;
  return next;
}

/**
 * Filters a `groupChats.messages.page` response for a non-owner principal: drops messages
 * authored by unreadable BOTs, removes `memoryReads`, strips `fromBotId` + `handoffNote`
 * from `routingMeta` whenever `fromBotId` references an unreadable BOT, and filters
 * `failedRuns` to readable authorized member BOTs.
 */
export function filterGroupMessagesPageForPolicy(policy: PrincipalAclPolicy, value: unknown, store?: Store): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const page = value as { items?: unknown[]; nextBeforeSeq?: number; failedRuns?: unknown[] };
  const filteredItems = Array.isArray(page.items)
    ? page.items
        .filter((entry) => {
          if (!entry || typeof entry !== 'object') return false;
          const sender = (entry as { sender?: { kind?: string; botId?: string } }).sender;
          if (sender?.kind === 'bot' && sender.botId && !isBotReadable(getBotGrantMode(policy, sender.botId))) {
            return false;
          }
          return true;
        })
        .map((entry) => {
          const stripped = stripMemoryReadsFromMessage(entry);
          if (!stripped || typeof stripped !== 'object' || Array.isArray(stripped)) return stripped;
          const rec = stripped as Record<string, unknown>;
          const rm = rec.routingMeta;
          if (rm && typeof rm === 'object' && !Array.isArray(rm)) {
            const fromBotId = (rm as { fromBotId?: unknown }).fromBotId;
            if (typeof fromBotId === 'string' && fromBotId && !isBotReadable(getBotGrantMode(policy, fromBotId))) {
              const {
                fromBotId: _dropFrom,
                handoffNote: _dropNote,
                ...safeRoutingMeta
              } = rm as Record<string, unknown>;
              return { ...rec, routingMeta: safeRoutingMeta };
            }
          }
          return stripped;
        })
    : [];
  if (!Array.isArray(page.failedRuns)) {
    return { ...page, items: filteredItems };
  }
  const filteredFailedRuns = page.failedRuns.filter((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const rec = entry as Run & { botId?: string };
    const botId =
      typeof rec.botId === 'string' && rec.botId
        ? rec.botId
        : rec.request?.executor?.kind === 'bot'
          ? rec.request.executor.id
          : undefined;
    if (botId && !isBotReadable(getBotGrantMode(policy, botId))) return false;
    if (rec.request) {
      // Cross-lane isolation: guests may only inspect their own lane's failed runs
      // (prevents leaking owner-lane reasoning/steps/paths on shared group sessions).
      if (resolveRunPrincipalId(rec) !== policy.id) return false;
      if (store && !resolveRunAccess(store, policy, rec).readable) return false;
    }
    return true;
  });
  return { ...page, items: filteredItems, failedRuns: filteredFailedRuns };
}
