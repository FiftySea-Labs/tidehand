import {
  byteLengthOfMemories,
  byteLengthOfText,
  ESSENTIAL_MEMORY_BUDGET_BYTES,
  effectiveStatus,
  effectiveTier,
  isMemoryExpired,
  PINNED_MEMORY_CAP_BYTES,
  type Memory,
} from './memory-model';

export interface EssentialOverflowInput {
  existingActiveEssentials: readonly Memory[];
  incoming: {
    id?: string;
    text: string;
    pinned?: boolean;
  };
  localToday: string;
  budgetBytes?: number;
  pinnedCapBytes?: number;
  /** IDs that must not be evicted in this pass (e.g., concurrently restored rows in a batch undo). */
  protectedIds?: ReadonlySet<string>;
  /**
   * When true (batch convergence pass 1), return all evictable non-protected victims even if
   * `pinned + protectedIds` still exceeds `budgetBytes`, so a follow-up pass only trims protected items.
   */
  allowPartialEviction?: boolean;
}

export interface EssentialOverflowPlan {
  /** Whether the incoming item fits into `essential` after evicting `victims`. */
  incomingFitsEssential: boolean;
  /** Whether pinning failed the 75% pinned budget cap (6 KB). */
  pinnedCapExceeded: boolean;
  pinnedBytesAfter: number;
  pinnedCapBytes: number;
  essentialBytesAfter: number;
  budgetBytes: number;
  /** Existing unpinned essential memories to demote to `searchable` in deterministic priority order. */
  victims: Memory[];
}

function evictionRank(row: Memory, localToday: string): number {
  if (isMemoryExpired(row, localToday)) return 0;
  if (!row.userEdited) return 1;
  return 2;
}

function compareEvictionCandidates(a: Memory, b: Memory, localToday: string): number {
  const rankDiff = evictionRank(a, localToday) - evictionRank(b, localToday);
  if (rankDiff !== 0) return rankDiff;

  if (rankDiff === 0 && evictionRank(a, localToday) === 0) {
    const untilDiff = (a.until ?? '').localeCompare(b.until ?? '');
    if (untilDiff !== 0) return untilDiff;
  }

  const aCreated = a.createdAt ?? a.updatedAt;
  const bCreated = b.createdAt ?? b.updatedAt;
  if (evictionRank(a, localToday) === 2) {
    // User-edited entries use most recent edit time as primary recency signal.
    const updatedDiff = a.updatedAt - b.updatedAt;
    if (updatedDiff !== 0) return updatedDiff;
    const createdDiff = aCreated - bCreated;
    if (createdDiff !== 0) return createdDiff;
  } else {
    const createdDiff = aCreated - bCreated;
    if (createdDiff !== 0) return createdDiff;
    const updatedDiff = a.updatedAt - b.updatedAt;
    if (updatedDiff !== 0) return updatedDiff;
  }

  return a.id.localeCompare(b.id);
}

/**
 * Pure deterministic planner for Essential tier overflow.
 *
 * Guarantees:
 * - Pinned items are strictly capped at `pinnedCapBytes` (default 6,144 B / 75%),
 *   reserving >= 2,048 B for dynamic essential writes so any <= 2,000 B non-pinned write
 *   always fits into `essential` after evicting older unpinned entries.
 * - Eviction order:
 *     1. Expired unpinned items (`until < localToday`, earliest `until` first)
 *     2. Unpinned non-userEdited items (oldest `createdAt` first)
 *     3. Unpinned userEdited items (oldest `updatedAt` first)
 * - Pinned items and `protectedIds` are never selected as eviction victims.
 */
export function planEssentialOverflow(input: EssentialOverflowInput): EssentialOverflowPlan {
  const budgetBytes = input.budgetBytes ?? ESSENTIAL_MEMORY_BUDGET_BYTES;
  const pinnedCapBytes = input.pinnedCapBytes ?? PINNED_MEMORY_CAP_BYTES;

  const activeOthers = input.existingActiveEssentials.filter(
    (row) => row.id !== input.incoming.id && effectiveStatus(row) === 'active' && effectiveTier(row) === 'essential',
  );

  const incomingBytes = byteLengthOfText(input.incoming.text);
  const existingPinnedBytes = byteLengthOfMemories(activeOthers.filter((row) => row.pinned === true));
  const pinnedBytesAfter = existingPinnedBytes + (input.incoming.pinned === true ? incomingBytes : 0);
  const pinnedCapExceeded = input.incoming.pinned === true && pinnedBytesAfter > pinnedCapBytes;

  const baseBytes = byteLengthOfMemories(activeOthers);
  let projectedBytes = baseBytes + incomingBytes;

  if (projectedBytes <= budgetBytes) {
    return {
      incomingFitsEssential: true,
      pinnedCapExceeded,
      pinnedBytesAfter,
      pinnedCapBytes,
      essentialBytesAfter: projectedBytes,
      budgetBytes,
      victims: [],
    };
  }

  const candidates = activeOthers
    .filter((row) => row.pinned !== true && !input.protectedIds?.has(row.id))
    .sort((a, b) => compareEvictionCandidates(a, b, input.localToday));

  const victims: Memory[] = [];
  for (const candidate of candidates) {
    if (projectedBytes <= budgetBytes) break;
    victims.push(candidate);
    projectedBytes -= byteLengthOfText(candidate.text);
  }

  const incomingFitsEssential = projectedBytes <= budgetBytes;
  const emitVictims = incomingFitsEssential || input.allowPartialEviction === true;
  return {
    incomingFitsEssential,
    pinnedCapExceeded,
    pinnedBytesAfter,
    pinnedCapBytes,
    essentialBytesAfter: emitVictims ? projectedBytes : baseBytes,
    budgetBytes,
    victims: emitVictims ? victims : [],
  };
}
