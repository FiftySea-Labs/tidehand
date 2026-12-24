import type { DatabaseSync, StatementSync } from 'node:sqlite';

export const DEFAULT_STATEMENT_CACHE_MAX_ENTRIES = 256;

const statementCaches = new WeakMap<DatabaseSync, Map<string, StatementSync>>();

/**
 * Returns a cached `StatementSync` for `(db, sql)`, preparing it once and
 * reusing it across calls while bounding per-database entries with LRU eviction
 * so dynamic SQL queries cannot grow memory unbounded.
 */
export function prepareCached(
  db: DatabaseSync,
  sql: string,
  maxEntries = DEFAULT_STATEMENT_CACHE_MAX_ENTRIES,
): StatementSync {
  let cache = statementCaches.get(db);
  if (!cache) {
    cache = new Map<string, StatementSync>();
    statementCaches.set(db, cache);
  }
  const existing = cache.get(sql);
  if (existing) {
    cache.delete(sql);
    cache.set(sql, existing);
    return existing;
  }
  const stmt = db.prepare(sql);
  const limit = Math.max(1, maxEntries);
  while (cache.size >= limit) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
  cache.set(sql, stmt);
  return stmt;
}

/** Clears cached prepared statements for a database (e.g. before closing). */
export function clearStatementCache(db: DatabaseSync): void {
  statementCaches.delete(db);
}

/** Returns the current number of cached prepared statements for a database. */
export function getStatementCacheSize(db: DatabaseSync): number {
  return statementCaches.get(db)?.size ?? 0;
}
