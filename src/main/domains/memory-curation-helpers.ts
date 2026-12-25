import type { Store } from '../../shared/host';
import { id } from './common';
import {
  MEMORY_CURATION_BATCHES_TABLE,
  MEMORY_READD_GUARD_TTL_MS,
  MEMORY_READD_GUARDS_TABLE,
  MEMORY_READD_SOURCE_SIMILARITY_THRESHOLD,
  MEMORY_USER_REJECT_GUARD_TTL_MS,
  normalizeTextForMatch,
  readdSimilarityMatch,
  readdSimilarityMatchWithThreshold,
  tokenizeForReaddGuard,
  toPublicCurationBatch,
  type Memory,
  type MemoryCurationBatch,
  type MemoryCurationBatchPublicView,
  type MemoryCurationItemSummary,
  type MemoryReaddGuard,
} from './memory-model';

const MAX_GUARD_SOURCE_MESSAGE_IDS = 40;

export function matchesBotReaddGuard(
  store: Store,
  botId: string,
  candidateText: string,
  nowMs: number,
  exemptMemoryIds?: ReadonlySet<string>,
  sourceRefs?: readonly string[],
): MemoryReaddGuard | undefined {
  const guards = store.list<MemoryReaddGuard>(MEMORY_READD_GUARDS_TABLE).filter((guard) => guard.botId === botId);
  const candidateSourceSet = sourceRefs && sourceRefs.length > 0 ? new Set(sourceRefs) : undefined;
  for (const guard of guards) {
    if (exemptMemoryIds?.has(guard.sourceMemoryId)) continue;
    // Permanent same-source suppression: never re-extract a rejected fact from the same message exchange.
    if (
      guard.reason === 'user_reject' &&
      candidateSourceSet &&
      Array.isArray(guard.sourceMessageIds) &&
      guard.sourceMessageIds.some((msgId) => candidateSourceSet.has(msgId)) &&
      readdSimilarityMatchWithThreshold(
        candidateText,
        guard.normalizedText,
        guard.tokens,
        MEMORY_READD_SOURCE_SIMILARITY_THRESHOLD,
      )
    ) {
      return guard;
    }
    if (guard.expiresAt > nowMs && readdSimilarityMatch(candidateText, guard.normalizedText, guard.tokens)) {
      return guard;
    }
  }
  return undefined;
}

export function addBotReaddGuard(
  store: Store,
  botId: string,
  sourceMemoryId: string,
  rawText: string,
  reason: MemoryReaddGuard['reason'],
  nowMs: number,
  batchId?: string,
  sourceMessageIds?: readonly string[],
): MemoryReaddGuard | undefined {
  const normalizedText = normalizeTextForMatch(rawText).slice(0, 500);
  if (!normalizedText) return undefined;
  const tokens = tokenizeForReaddGuard(normalizedText);
  const ttlMs = reason === 'user_reject' ? MEMORY_USER_REJECT_GUARD_TTL_MS : MEMORY_READD_GUARD_TTL_MS;
  const cleanSources =
    Array.isArray(sourceMessageIds) && sourceMessageIds.length > 0
      ? [...new Set(sourceMessageIds.filter((s) => typeof s === 'string' && s.trim().length > 0))].slice(
          0,
          MAX_GUARD_SOURCE_MESSAGE_IDS,
        )
      : undefined;
  const guard: MemoryReaddGuard = {
    id: id(),
    botId,
    sourceMemoryId,
    ...(batchId ? { batchId } : {}),
    ...(cleanSources && cleanSources.length > 0 ? { sourceMessageIds: cleanSources } : {}),
    normalizedText,
    tokens,
    reason,
    createdAt: nowMs,
    expiresAt: nowMs + ttlMs,
  };
  return store.put<MemoryReaddGuard>(MEMORY_READD_GUARDS_TABLE, guard);
}

export function clearBotMatchingReaddGuards(store: Store, botId: string, rawText: string, nowMs: number): number {
  let removed = 0;
  for (const guard of store.list<MemoryReaddGuard>(MEMORY_READD_GUARDS_TABLE)) {
    if (guard.botId !== botId) continue;
    if (guard.expiresAt <= nowMs || readdSimilarityMatch(rawText, guard.normalizedText, guard.tokens)) {
      store.remove(MEMORY_READD_GUARDS_TABLE, guard.id);
      removed += 1;
    }
  }
  return removed;
}

export function removeBotReaddGuardsBySource(
  store: Store,
  botId: string,
  sourceMemoryId: string,
  reason?: MemoryReaddGuard['reason'],
): number {
  let removed = 0;
  for (const guard of store.list<MemoryReaddGuard>(MEMORY_READD_GUARDS_TABLE)) {
    if (
      guard.botId === botId &&
      guard.sourceMemoryId === sourceMemoryId &&
      (reason === undefined || guard.reason === reason)
    ) {
      store.remove(MEMORY_READD_GUARDS_TABLE, guard.id);
      removed += 1;
    }
  }
  return removed;
}

/**
 * Records an auto-settled background memory review batch inside the unified
 * undoable batch ledger so users can inspect or revert auto-saved memories in one click.
 */
export function putReviewAutoSettleBatch(
  store: Store,
  maxItemsShown: number,
  params: {
    botId: string;
    runId?: string;
    localDate: string;
    baseMemoryEpoch: number;
    afterMemoryEpoch: number;
    createdMemoryIds: string[];
    beforeStates: Record<string, Memory>;
    afterVersions: Record<string, number>;
    items: MemoryCurationItemSummary[];
    addedCount: number;
    updatedCount: number;
    nowMs: number;
  },
): MemoryCurationBatchPublicView {
  const batchId = `rev_${id()}`;
  const batch: MemoryCurationBatch = {
    id: batchId,
    version: 1,
    botId: params.botId,
    trigger: 'review_auto_settle',
    status: params.addedCount + params.updatedCount > 0 ? 'applied' : 'no_op',
    localDate: params.localDate,
    ...(params.runId ? { runId: params.runId } : {}),
    baseMemoryEpoch: params.baseMemoryEpoch,
    afterMemoryEpoch: params.afterMemoryEpoch,
    counts: {
      added: params.addedCount,
      updated: params.updatedCount,
      merged: 0,
      demoted: 0,
      retired: 0,
      expired: 0,
    },
    items: params.items.slice(0, maxItemsShown),
    ...(params.createdMemoryIds.length > 0 ? { createdMemoryIds: params.createdMemoryIds } : {}),
    beforeStates: params.beforeStates,
    afterVersions: params.afterVersions,
    readdGuardIds: [],
    createdAt: params.nowMs,
  };
  store.put<MemoryCurationBatch>(MEMORY_CURATION_BATCHES_TABLE, batch);
  return toPublicCurationBatch(batch);
}
