import type { Store } from '../../shared/host';
import { id } from './common';
import {
  MEMORY_CURATION_BATCHES_TABLE,
  MEMORY_READD_GUARD_TTL_MS,
  MEMORY_READD_GUARDS_TABLE,
  normalizeTextForMatch,
  readdSimilarityMatch,
  tokenizeForReaddGuard,
  toPublicCurationBatch,
  type Memory,
  type MemoryCurationBatch,
  type MemoryCurationBatchPublicView,
  type MemoryCurationItemSummary,
  type MemoryReaddGuard,
} from './memory-model';

export function matchesBotReaddGuard(
  store: Store,
  botId: string,
  candidateText: string,
  nowMs: number,
  exemptMemoryIds?: ReadonlySet<string>,
): MemoryReaddGuard | undefined {
  const guards = store
    .list<MemoryReaddGuard>(MEMORY_READD_GUARDS_TABLE)
    .filter((guard) => guard.botId === botId && guard.expiresAt > nowMs);
  for (const guard of guards) {
    if (exemptMemoryIds?.has(guard.sourceMemoryId)) continue;
    if (readdSimilarityMatch(candidateText, guard.normalizedText, guard.tokens)) {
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
): MemoryReaddGuard | undefined {
  const normalizedText = normalizeTextForMatch(rawText).slice(0, 500);
  if (!normalizedText) return undefined;
  const tokens = tokenizeForReaddGuard(normalizedText);
  const guard: MemoryReaddGuard = {
    id: id(),
    botId,
    sourceMemoryId,
    ...(batchId ? { batchId } : {}),
    normalizedText,
    tokens,
    reason,
    createdAt: nowMs,
    expiresAt: nowMs + MEMORY_READD_GUARD_TTL_MS,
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
