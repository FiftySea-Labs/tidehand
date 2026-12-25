import { HostError, type Data, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { optionalText, text } from './common';
import {
  byteLengthOfText,
  ESSENTIAL_MEMORY_BUDGET_BYTES,
  effectiveStatus,
  effectiveTier,
  isCandidateExpired,
  MAX_SINGLE_MEMORY_TEXT_CHARS,
  normalizeMemoryRecord,
  normalizeTextForMatch,
  readdSimilarityMatch,
  tokenizeForReaddGuard,
  type Candidate,
  type Memory,
  type MemoryAutoUpdateMeta,
  type MemorySourceKind,
  type MemoryWriteResult,
} from './memory-model';

export type AutoSettleMemoryResult =
  | { created: false; duplicate: true; memory?: Memory }
  | { memory: Memory; created: boolean; duplicate: false; beforeState?: Memory };

/**
 * Checks whether `candidateText` duplicates an active memory or non-expired pending
 * candidate for the same BOT using bilingual containment similarity (>= 0.8).
 */
export function hasSimilarActiveOrPendingMemory(
  store: Store,
  botId: string,
  candidateText: string,
  nowMs: number,
): boolean {
  const normalized = normalizeTextForMatch(candidateText);
  if (!normalized) return false;
  const activeRows = store
    .list<Memory>(STORE_TABLES.memories)
    .filter((row) => row.botId === botId && effectiveStatus(row) === 'active');
  for (const row of activeRows) {
    const existingNorm = normalizeTextForMatch(row.text);
    if (readdSimilarityMatch(candidateText, existingNorm, tokenizeForReaddGuard(existingNorm))) {
      return true;
    }
  }
  const pendingCandidates = store
    .list<Candidate>(STORE_TABLES.memory_candidates)
    .filter((row) => row.botId === botId && row.status === 'pending' && !isCandidateExpired(row, nowMs));
  for (const cand of pendingCandidates) {
    const existingNorm = normalizeTextForMatch(cand.text);
    if (readdSimilarityMatch(candidateText, existingNorm, tokenizeForReaddGuard(existingNorm))) {
      return true;
    }
  }
  return false;
}

/**
 * Auto-settles a high-confidence background memory review entry directly into
 * the `searchable` tier (or updates an unpinned, non-userEdited AI memory)
 * without consuming essential prompt budget or creating inbox noise.
 */
export function saveAutoSettledMemory(
  deps: {
    store: Store;
    nowMs: number;
    assertBotActive: (botId: string) => void;
    getMemory: (botId: string, memoryId: string) => Memory;
    validateRefs: (botId: string, refs: string[]) => string[];
    saveMemory: (
      input: Data,
      adoptedRefs: string[],
      options: {
        forceEnabled?: boolean;
        actor: 'bot';
        sourceKind?: MemorySourceKind;
        lastAutoUpdate?: MemoryAutoUpdateMeta;
      },
    ) => MemoryWriteResult;
  },
  botId: string,
  input: { text: string; targetMemoryId?: string; targetVersion?: number; until?: string },
  sourceRefs: readonly string[],
): AutoSettleMemoryResult {
  deps.assertBotActive(botId);
  const body = text(input.text, 'text', MAX_SINGLE_MEMORY_TEXT_CHARS);
  const validRefs = deps.validateRefs(botId, [...sourceRefs]);
  const targetId = optionalText(input.targetMemoryId, 'targetMemoryId', 200);

  if (targetId) {
    const target = deps.getMemory(botId, targetId);
    if (effectiveStatus(target) !== 'active' || target.pinned === true || target.userEdited === true) {
      throw new HostError('MEMORY_AUTO_SETTLE_PROTECTED', { id: target.id });
    }
    if (typeof input.targetVersion === 'number' && target.version !== input.targetVersion) {
      throw new HostError('VERSION_CONFLICT', { id: target.id, version: target.version });
    }
    if (normalizeTextForMatch(target.text) === normalizeTextForMatch(body)) {
      return { memory: target, created: false, duplicate: true };
    }
    // Never let a background update of an essential memory overflow the 8 KB budget
    // and silently evict bystander (including user-edited) essential memories; degrade itself instead.
    let nextTier: Memory['tier'] | undefined;
    if (effectiveTier(target) === 'essential') {
      const otherEssentialBytes = deps.store
        .list<Memory>(STORE_TABLES.memories)
        .map(normalizeMemoryRecord)
        .filter(
          (row) =>
            row.botId === botId &&
            row.id !== target.id &&
            effectiveStatus(row) === 'active' &&
            effectiveTier(row) === 'essential',
        )
        .reduce((sum, row) => sum + byteLengthOfText(row.text), 0);
      if (otherEssentialBytes + byteLengthOfText(body) > ESSENTIAL_MEMORY_BUDGET_BYTES) {
        nextTier = 'searchable';
      }
    }
    const saved = deps.saveMemory(
      {
        botId,
        id: target.id,
        expectedVersion: target.version,
        text: body,
        ...(nextTier ? { tier: nextTier } : {}),
        ...(input.until !== undefined ? { until: input.until } : {}),
      },
      validRefs,
      {
        actor: 'bot',
        sourceKind: target.sourceKind ?? 'auto_review',
        lastAutoUpdate: {
          at: deps.nowMs,
          previousText: target.text,
          previousVersion: target.version,
          source: 'auto_review',
        },
      },
    );
    const { overflowed: _overflowed, ...memoryRow } = saved;
    return { memory: memoryRow, created: false, duplicate: false, beforeState: target };
  }

  if (hasSimilarActiveOrPendingMemory(deps.store, botId, body, deps.nowMs)) {
    return { created: false, duplicate: true };
  }

  const saved = deps.saveMemory(
    { botId, text: body, tier: 'searchable', ...(input.until !== undefined ? { until: input.until } : {}) },
    validRefs,
    { actor: 'bot', sourceKind: 'auto_review' },
  );
  const { overflowed: _overflowed, ...memoryRow } = saved;
  return { memory: memoryRow, created: true, duplicate: false };
}
