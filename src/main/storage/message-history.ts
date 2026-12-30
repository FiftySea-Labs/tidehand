import type { DatabaseSync } from 'node:sqlite';
import type { Item } from '../../shared/host';
import { buildFts5MatchExpr, matchesAllTerms, parseFtsQuery } from './fts-query';

/** Yield ranked candidates lazily. The domain applies authorization before counting a page. */
export function* searchMessageHistory(db: DatabaseSync, query: string) {
  const { trigramTerms, shortTerms, allTerms } = parseFtsQuery(query);
  if (!allTerms.length) return;
  const where = trigramTerms.length ? 'records_fts MATCH ?' : 'instr(lower(content),lower(?))>0';
  const rank = trigramTerms.length ? 'rank,' : '';
  const queryArg = trigramTerms.length ? buildFts5MatchExpr(trigramTerms) : shortTerms[0]!;
  const records = db.prepare(`SELECT f.scope, f.item_id, r.body FROM records_fts f
    JOIN records r ON f.scope=r.scope AND f.item_id=r.id
    WHERE f.scope IN ('messages','group_messages') AND ${where}
    AND NOT EXISTS (SELECT 1 FROM records_fts_pending p WHERE p.scope=f.scope AND p.item_id=f.item_id)
    ORDER BY ${rank} f.scope,f.item_id`);
  const pending = db.prepare(`SELECT DISTINCT r.scope,r.id AS item_id,r.body FROM records_fts_pending p
    JOIN records r ON p.scope=r.scope AND p.item_id=r.id
    WHERE p.scope IN ('messages','group_messages') ORDER BY r.scope,r.id`);
  for (const source of [pending.iterate(), records.iterate(queryArg)]) {
    for (const row of source) {
      const body = JSON.parse(String(row.body)) as Item;
      if (matchesAllTerms(String(body.text ?? ''), allTerms))
        yield { scope: String(row.scope), id: String(row.item_id), body };
    }
  }
}
