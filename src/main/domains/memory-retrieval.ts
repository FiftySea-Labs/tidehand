import type { MemoryTier, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { parseTimeBoundMs } from '../storage/fts-query';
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
    : store.list<Memory>(STORE_TABLES.memories);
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
  const active = store
    .list<Memory>(STORE_TABLES.memories)
    .map(normalizeMemoryRecord)
    .filter((row) => row.botId === botId && isMemoryEffectiveForPrompt(row, localToday))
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
