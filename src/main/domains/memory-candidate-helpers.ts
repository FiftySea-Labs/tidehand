import { HostError, type Data, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { optionalText, text } from './common';
import {
  effectiveStatus,
  isCandidateExpired,
  MAX_SINGLE_MEMORY_TEXT_CHARS,
  normalizeMemoryRecord,
  normalizeTextForMatch,
  readdSimilarityMatch,
  tokenizeForReaddGuard,
  type Candidate,
  type Memory,
  type MemoryWriteResult,
} from './memory-model';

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
      options: { forceEnabled?: boolean; actor: 'bot' },
    ) => MemoryWriteResult;
  },
  botId: string,
  input: { text: string; targetMemoryId?: string; targetVersion?: number; until?: string },
  sourceRefs: readonly string[],
): {
  memory: Memory;
  created: boolean;
  duplicate: boolean;
  beforeState?: Memory;
} {
  deps.assertBotActive(botId);
  const body = text(input.text, 'text', MAX_SINGLE_MEMORY_TEXT_CHARS);
  const validRefs = deps.validateRefs(botId, [...sourceRefs]);
  const targetId = optionalText(input.targetMemoryId, 'targetMemoryId', 200);

  if (targetId) {
    const target = deps.getMemory(botId, targetId);
    if (typeof input.targetVersion === 'number' && target.version !== input.targetVersion) {
      throw new HostError('VERSION_CONFLICT', { id: target.id, version: target.version });
    }
    if (effectiveStatus(target) === 'active' && normalizeTextForMatch(target.text) === normalizeTextForMatch(body)) {
      return { memory: target, created: false, duplicate: true };
    }
    const saved = deps.saveMemory(
      {
        botId,
        id: target.id,
        expectedVersion: target.version,
        text: body,
        ...(input.until !== undefined ? { until: input.until } : {}),
      },
      validRefs,
      { forceEnabled: true, actor: 'bot' },
    );
    const { overflowed: _overflowed, ...memoryRow } = saved;
    return { memory: memoryRow, created: false, duplicate: false, beforeState: target };
  }

  if (hasSimilarActiveOrPendingMemory(deps.store, botId, body, deps.nowMs)) {
    const existing = deps.store
      .list<Memory>(STORE_TABLES.memories)
      .map(normalizeMemoryRecord)
      .find((row) => row.botId === botId && effectiveStatus(row) === 'active');
    if (existing) return { memory: existing, created: false, duplicate: true };
  }

  const saved = deps.saveMemory(
    { botId, text: body, tier: 'searchable', ...(input.until !== undefined ? { until: input.until } : {}) },
    validRefs,
    { actor: 'bot' },
  );
  const { overflowed: _overflowed, ...memoryRow } = saved;
  return { memory: memoryRow, created: true, duplicate: false };
}
