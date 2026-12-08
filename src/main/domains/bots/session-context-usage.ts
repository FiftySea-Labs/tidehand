import type { Data, Run, Runs, Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { extractReportedContextTokens, latestCompaction } from '../context';

/**
 * Returns the reported context token count from the most recent post-compaction succeeded BOT run
 * in the given session. Used by compaction checks and as the settled fallback for context meters.
 */
export function resolveLatestSettledSessionTokens(store: Store, botId: string, sessionId: string): number | undefined {
  const compaction = latestCompaction(store, botId, sessionId);
  const db = (store as Store & { db?: import('node:sqlite').DatabaseSync }).db;
  let recent: Run | undefined;
  if (db) {
    const row = db
      .prepare(
        `SELECT body FROM records
         WHERE scope = 'runs'
           AND json_extract(body, '$.request.executor.kind') = 'bot'
           AND json_extract(body, '$.request.executor.id') = ?
           AND json_extract(body, '$.request.target.sessionId') = ?
           AND json_extract(body, '$.status') = 'succeeded'
         ORDER BY COALESCE(json_extract(body, '$.endedAt'), json_extract(body, '$.createdAt')) DESC
         LIMIT 1`,
      )
      .get(botId, sessionId) as { body?: string } | undefined;
    if (row?.body) recent = JSON.parse(row.body) as Run;
  } else {
    recent = store
      .list<Run>(STORE_TABLES.runs)
      .filter(
        (r) =>
          r.request.executor.kind === 'bot' &&
          r.request.executor.id === botId &&
          r.request.target.sessionId === sessionId &&
          r.status === 'succeeded',
      )
      .sort((a, b) => (b.endedAt ?? b.createdAt) - (a.endedAt ?? a.createdAt))[0];
  }
  if (!recent) return undefined;
  // Ignore stale pre-compaction reported token counts until a newer turn completes after compaction.
  if (compaction && compaction.createdAt >= (recent.endedAt ?? recent.createdAt)) {
    return undefined;
  }
  return extractReportedContextTokens(recent.usage ?? (recent.result?.usage as Data | undefined));
}

/**
 * Resolves the freshest reported context tokens for UI inspection, preferring live in-flight run
 * usage when a turn is actively running and falling back to the last completed run otherwise.
 */
export function resolveSessionReportedContext(
  store: Store,
  runs: Runs,
  botId: string,
  sessionId: string,
): { tokens: number; live: boolean } | undefined {
  const live = runs.liveSessionUsage?.(botId, sessionId);
  const liveTokens = live ? extractReportedContextTokens(live.usage as Data) : undefined;
  if (liveTokens !== undefined) {
    return { tokens: liveTokens, live: true };
  }
  const settledTokens = resolveLatestSettledSessionTokens(store, botId, sessionId);
  return settledTokens !== undefined ? { tokens: settledTokens, live: false } : undefined;
}
