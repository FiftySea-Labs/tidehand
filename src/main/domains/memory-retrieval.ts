import type { MemoryTier, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { queryMemoriesForBot } from '../storage/domain-indexed-queries';
import { parseTimeBoundMs } from '../storage/fts-query';
import { fuseReciprocalRank, type RrfRankedItem } from '../storage/hybrid-rank';
import { deleteVectorEmbeddingsForEntity, getVectorBackendForStore } from '../storage/vector-store';
import { lookupText } from './common';
import {
  effectiveStatus,
  effectiveTier,
  isMemoryEffectiveForPrompt,
  localDateString,
  normalizeMemoryRecord,
  type Memory,
  type MemoryStatus,
} from './memory-model';
import type { SemanticIndexer } from './semantic-indexer';

const RETRIEVAL_RESPONSE_BUDGET_BYTES = 8_192;

export interface EffectiveMemoryLookupItem {
  id: string;
  text: string;
  tier: MemoryTier;
  pinned?: boolean;
  until?: string;
  ownerPrincipalId?: string;
  visibility?: 'private' | 'shared';
  updatedAt: number;
}

/**
 * Looks up a single BOT memory by ID and classifies its lifecycle status
 * (`active`, `paused`, `retired`, or `deleted`), enforcing strict `botId` isolation.
 */
export function getBotMemoryWithStatus(
  store: Store,
  botId: string,
  memoryId: string,
): { memory: Memory | null; status: MemoryStatus | 'deleted' } {
  const row = store.get<Memory>(STORE_TABLES.memories, memoryId);
  if (!row || row.botId !== botId) {
    return { memory: null, status: 'deleted' };
  }
  const normalized = normalizeMemoryRecord(row);
  return {
    memory: normalized,
    status: effectiveStatus(normalized),
  };
}

export interface MemorySearchBounds {
  after?: string;
  before?: string;
}

/**
 * Read-only FTS5 retrieval for BOT tools: strictly scoped to active non-expired
 * memories of `botId`, never exposing paused/retired entries, revisions, or cross-BOT data.
 */
export function searchEffectiveBotMemories(
  store: Store,
  nowMs: number,
  botId: string,
  query: string,
  limit = 8,
  bounds?: MemorySearchBounds,
): { memories: EffectiveMemoryLookupItem[]; hasMore: boolean } {
  const localToday = localDateString(nowMs);
  const needle = query.trim().slice(0, 200);
  const cap = Math.max(1, Math.min(10, Math.trunc(limit)));
  const afterMs = parseTimeBoundMs(bounds?.after, 'start', nowMs);
  const beforeMs = parseTimeBoundMs(bounds?.before, 'end', nowMs);
  const matches = needle
    ? lookupText<Memory>(store, STORE_TABLES.memories, botId, needle, 'text')
    : queryMemoriesForBot<Memory>(store, botId);
  const filtered = matches.map(normalizeMemoryRecord).filter((row) => {
    if (row.botId !== botId || !isMemoryEffectiveForPrompt(row, localToday)) return false;
    if (afterMs !== undefined && row.updatedAt < afterMs) return false;
    if (beforeMs !== undefined && row.updatedAt > beforeMs) return false;
    return true;
  });
  // Preserve FTS relevance order when searching with a query; sort newest-first when listing without query.
  if (!needle) {
    filtered.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  }

  const results: EffectiveMemoryLookupItem[] = [];
  let hasMore = filtered.length > cap;
  for (const row of filtered.slice(0, cap)) {
    const item: EffectiveMemoryLookupItem = {
      id: row.id,
      text: row.text,
      tier: effectiveTier(row),
      ...(row.pinned ? { pinned: true } : {}),
      ...(row.until ? { until: row.until } : {}),
      ...(row.ownerPrincipalId ? { ownerPrincipalId: row.ownerPrincipalId } : {}),
      ...(row.visibility ? { visibility: row.visibility } : {}),
      updatedAt: row.updatedAt,
    };
    if (
      Buffer.byteLength(JSON.stringify({ memories: [...results, item], hasMore: true }), 'utf8') >
      RETRIEVAL_RESPONSE_BUDGET_BYTES
    ) {
      hasMore = true;
      break;
    }
    results.push(item);
  }
  return { memories: results, hasMore };
}

/**
 * Synchronizes a memory's vector embedding after mutation: active memories are
 * enqueued for async embedding via `afterCommit`; paused/retired memories immediately
 * remove any existing vector rows.
 */
export function syncMemoryVectorIndex(
  store: Store,
  semanticIndexer: SemanticIndexer | undefined,
  memory: Memory,
): void {
  if (effectiveStatus(memory) === 'active') {
    semanticIndexer?.enqueueMemory(memory.botId, memory.id);
  } else {
    deleteVectorEmbeddingsForEntity(store, 'memory', memory.botId, memory.id);
  }
}

export function deleteMemoryVectorIndex(store: Store, botId: string, memoryId: string): void {
  deleteVectorEmbeddingsForEntity(store, 'memory', botId, memoryId);
}

/**
 * Hybrid FTS5 + local Int8 vector search for BOT memories using RRF fusion.
 * Enforces `isMemoryEffectiveForPrompt`, `after`/`before` time bounds, and `canRead`
 * ACL checks strictly BEFORE Top-K vector cutoff, degrading silently to pure FTS5 on
 * disabled/unconfigured/timeout/error states.
 */
export async function searchEffectiveBotMemoriesHybrid(
  store: Store,
  nowMs: number,
  botId: string,
  query: string,
  limit = 8,
  bounds?: MemorySearchBounds,
  options?: {
    semanticIndexer?: SemanticIndexer;
    canRead?: (mem: Memory) => boolean;
    projectId?: string;
    sessionId?: string;
  },
): Promise<{ memories: EffectiveMemoryLookupItem[]; hasMore: boolean }> {
  const localToday = localDateString(nowMs);
  const needle = query.trim().slice(0, 200);
  const cap = Math.max(1, Math.min(10, Math.trunc(limit)));
  const afterMs = parseTimeBoundMs(bounds?.after, 'start', nowMs);
  const beforeMs = parseTimeBoundMs(bounds?.before, 'end', nowMs);
  const canRead = options?.canRead;

  const isEligible = (row: Memory): boolean => {
    if (row.botId !== botId || !isMemoryEffectiveForPrompt(row, localToday)) return false;
    if (afterMs !== undefined && row.updatedAt < afterMs) return false;
    if (beforeMs !== undefined && row.updatedAt > beforeMs) return false;
    if (canRead && !canRead(row)) return false;
    return true;
  };

  const lexicalRaw = needle
    ? lookupText<Memory>(store, STORE_TABLES.memories, botId, needle, 'text')
    : queryMemoriesForBot<Memory>(store, botId);
  const lexicalFiltered = lexicalRaw.map(normalizeMemoryRecord).filter(isEligible);
  if (!needle) {
    lexicalFiltered.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  }

  let ordered: Memory[] = lexicalFiltered;

  const semanticIndexer = options?.semanticIndexer;
  if (needle && semanticIndexer?.isEnabledSync()) {
    const backend = getVectorBackendForStore(store);
    const queryEmbed = backend
      ? await semanticIndexer.embedQuery(needle, {
          projectId: options?.projectId,
          sessionId: options?.sessionId,
        })
      : null;
    if (backend && queryEmbed) {
      const memCache = new Map<string, Memory | null>();
      const loadEligible = (memoryId: string): Memory | null => {
        if (memCache.has(memoryId)) return memCache.get(memoryId)!;
        const raw = store.get<Memory>(STORE_TABLES.memories, memoryId);
        if (!raw) {
          memCache.set(memoryId, null);
          return null;
        }
        const normalized = normalizeMemoryRecord(raw);
        const ok = isEligible(normalized) ? normalized : null;
        memCache.set(memoryId, ok);
        return ok;
      };

      const vecHits = backend.query({
        entityKind: 'memory',
        ownerId: botId,
        modelFingerprint: queryEmbed.modelFingerprint,
        queryVector: queryEmbed.vector,
        limit: Math.min(cap * 4, 40),
        // Enforce active/non-expired, time bounds, and principal ACL strictly BEFORE Top-K cutoff.
        predicate: (meta) => loadEligible(meta.entityId) !== null,
      });

      if (vecHits.length > 0) {
        const ftsItems: RrfRankedItem<Memory>[] = lexicalFiltered.map((row) => ({ id: row.id, item: row }));
        const vecItems: RrfRankedItem<Memory>[] = [];
        for (const hit of vecHits) {
          const mem = loadEligible(hit.entityId);
          if (mem) vecItems.push({ id: mem.id, item: mem });
        }
        ordered = fuseReciprocalRank(ftsItems, vecItems, {
          tieBreak: (a, b) => (b.item as Memory).updatedAt - (a.item as Memory).updatedAt || a.id.localeCompare(b.id),
        }).map((entry) => entry.item);
      }
    }
  }

  const results: EffectiveMemoryLookupItem[] = [];
  let hasMore = ordered.length > cap;
  for (const row of ordered.slice(0, cap)) {
    const item: EffectiveMemoryLookupItem = {
      id: row.id,
      text: row.text,
      tier: effectiveTier(row),
      ...(row.pinned ? { pinned: true } : {}),
      ...(row.until ? { until: row.until } : {}),
      ...(row.ownerPrincipalId ? { ownerPrincipalId: row.ownerPrincipalId } : {}),
      ...(row.visibility ? { visibility: row.visibility } : {}),
      updatedAt: row.updatedAt,
    };
    if (
      Buffer.byteLength(JSON.stringify({ memories: [...results, item], hasMore: true }), 'utf8') >
      RETRIEVAL_RESPONSE_BUDGET_BYTES
    ) {
      hasMore = true;
      break;
    }
    results.push(item);
  }
  return { memories: results, hasMore };
}

/**
 * Read-only bounded pagination over active non-expired effective memories of `botId` for BOT tools.
 */
export function listEffectiveBotMemoriesPage(
  store: Store,
  nowMs: number,
  botId: string,
  cursor?: string,
  limit = 15,
): { memories: EffectiveMemoryLookupItem[]; hasMore: boolean; nextCursor: string | null } {
  const localToday = localDateString(nowMs);
  const cap = Math.max(1, Math.min(20, Math.trunc(limit)));
  const active = queryMemoriesForBot<Memory>(store, botId)
    .map(normalizeMemoryRecord)
    .filter((row) => isMemoryEffectiveForPrompt(row, localToday))
    .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  const startIndex = cursor ? Math.max(0, active.findIndex((row) => row.id === cursor) + 1) : 0;
  const slice = active.slice(startIndex, startIndex + cap + 1);
  let hasMore = slice.length > cap;
  const results: EffectiveMemoryLookupItem[] = [];
  for (const row of slice.slice(0, cap)) {
    const item: EffectiveMemoryLookupItem = {
      id: row.id,
      text: row.text,
      tier: effectiveTier(row),
      ...(row.pinned ? { pinned: true } : {}),
      ...(row.until ? { until: row.until } : {}),
      ...(row.ownerPrincipalId ? { ownerPrincipalId: row.ownerPrincipalId } : {}),
      ...(row.visibility ? { visibility: row.visibility } : {}),
      updatedAt: row.updatedAt,
    };
    if (
      Buffer.byteLength(JSON.stringify({ memories: [...results, item], hasMore: true, nextCursor: row.id }), 'utf8') >
      RETRIEVAL_RESPONSE_BUDGET_BYTES
    ) {
      hasMore = true;
      break;
    }
    results.push(item);
  }
  return {
    memories: results,
    hasMore,
    nextCursor: hasMore ? (results.at(-1)?.id ?? null) : null,
  };
}
