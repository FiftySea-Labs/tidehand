/**
 * Reciprocal Rank Fusion (RRF) for combining lexical FTS5 rankings with local
 * Int8 cosine similarity rankings across Projects, Memories, and Session History.
 */

export const RRF_K = 60;
export const DEFAULT_RRF_FTS_WEIGHT = 1.0;
export const DEFAULT_RRF_VEC_WEIGHT = 0.85;

export interface RrfRankedItem<T> {
  id: string;
  item: T;
  /** Optional additive tie-breaker / domain boost (e.g., exact filename/title match). */
  bonus?: number;
}

export interface RrfFusedEntry<T> {
  id: string;
  item: T;
  rrfScore: number;
  ftsRank?: number;
  vecRank?: number;
}

export interface RrfFusionOptions {
  k?: number;
  ftsWeight?: number;
  vecWeight?: number;
  /** Optional tie-breaker comparator when fused scores are equal. */
  tieBreak?: (a: RrfFusedEntry<unknown>, b: RrfFusedEntry<unknown>) => number;
}

/**
 * Fuses two 1-based ranked candidate lists using:
 * `score(d) = w_fts / (k + rank_fts) + w_vec / (k + rank_vec) + bonus`
 *
 * When an ID appears in both lists, the lexical item payload is preserved by default
 * (callers can enrich it with vector chunk provenance afterwards).
 */
export function fuseReciprocalRank<T>(
  ftsList: readonly RrfRankedItem<T>[],
  vecList: readonly RrfRankedItem<T>[],
  options: RrfFusionOptions = {},
): RrfFusedEntry<T>[] {
  const k = Math.max(1, options.k ?? RRF_K);
  const wFts = options.ftsWeight ?? DEFAULT_RRF_FTS_WEIGHT;
  const wVec = options.vecWeight ?? DEFAULT_RRF_VEC_WEIGHT;

  const byId = new Map<string, RrfFusedEntry<T>>();

  for (let i = 0; i < ftsList.length; i += 1) {
    const entry = ftsList[i]!;
    const rank = i + 1;
    const contribution = wFts / (k + rank) + (entry.bonus ?? 0);
    const existing = byId.get(entry.id);
    if (!existing) {
      byId.set(entry.id, {
        id: entry.id,
        item: entry.item,
        rrfScore: contribution,
        ftsRank: rank,
      });
    }
  }

  for (let i = 0; i < vecList.length; i += 1) {
    const entry = vecList[i]!;
    const rank = i + 1;
    const contribution = wVec / (k + rank) + (entry.bonus ?? 0);
    const existing = byId.get(entry.id);
    if (existing) {
      if (existing.vecRank === undefined) {
        existing.vecRank = rank;
        existing.rrfScore += contribution;
      }
    } else {
      byId.set(entry.id, {
        id: entry.id,
        item: entry.item,
        rrfScore: contribution,
        vecRank: rank,
      });
    }
  }

  return [...byId.values()].sort((a, b) => {
    const diff = b.rrfScore - a.rrfScore;
    if (Math.abs(diff) > 1e-12) return diff;
    if (options.tieBreak) return options.tieBreak(a, b);
    return a.id.localeCompare(b.id);
  });
}
