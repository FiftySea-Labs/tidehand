/**
 * Host-local chunked FTS5 index for TideHand Projects (`project_file_chunks_fts`).
 *
 * Splits UTF-8 text bodies up to 4 MiB into line-aligned 16 KiB chunks with exact
 * 1-based line provenance, supporting multi-term AND matching across chunks and
 * 1-2 character CJK fallback without writing anything into user project folders.
 */

import type { DatabaseSync } from 'node:sqlite';
import type { ProjectFileFtsEntry, ProjectFileFtsHit } from '../../shared/projects';
import { buildFts5MatchExpr, findFirstTermIndex, parseFtsQuery } from './fts-query';

const FTS_CHUNK_TARGET_CHARS = 16 * 1024;
const FTS_MAX_CHUNKS_PER_FILE = 256;

interface ChunkRow {
  project_id: string;
  rel_path: string;
  chunk_index: number;
  start_line: number;
  end_line: number;
  title: string;
  frontmatter_text: string;
  body: string;
  rank_score?: number;
}

export function splitBodyIntoFtsChunks(
  body: string,
  baseStartLine = 1,
): Array<{ startLine: number; endLine: number; text: string }> {
  const originLine = Math.max(1, Math.floor(baseStartLine));
  if (!body) return [{ startLine: originLine, endLine: originLine, text: '' }];
  const lines = body.split('\n');
  const chunks: Array<{ startLine: number; endLine: number; text: string }> = [];
  let currentLines: string[] = [];
  let currentChars = 0;
  let startLine = originLine;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const addLen = line.length + (currentLines.length > 0 ? 1 : 0);
    if (
      currentLines.length > 0 &&
      currentChars + addLen > FTS_CHUNK_TARGET_CHARS &&
      chunks.length < FTS_MAX_CHUNKS_PER_FILE - 1
    ) {
      chunks.push({
        startLine,
        endLine: startLine + currentLines.length - 1,
        text: currentLines.join('\n'),
      });
      currentLines = [line];
      currentChars = line.length;
      startLine = originLine + i;
    } else {
      currentLines.push(line);
      currentChars += addLen;
    }
  }
  if (currentLines.length > 0) {
    chunks.push({
      startLine,
      endLine: startLine + currentLines.length - 1,
      text: currentLines.join('\n'),
    });
  }
  return chunks.length > 0 ? chunks : [{ startLine: originLine, endLine: originLine, text: '' }];
}

function buildChunkSnippetAndLine(
  chunk: { startLine: number; title: string; fmText: string; body: string },
  terms: readonly string[],
): { snippet: string; lineNumber?: number; page?: number; matchedTermsCount: number } {
  const bodyLower = chunk.body.toLowerCase();
  const fmLower = chunk.fmText.toLowerCase();
  const titleLower = chunk.title.toLowerCase();
  let matchedTermsCount = 0;
  for (const term of terms) {
    const t = term.toLowerCase();
    if (bodyLower.includes(t) || fmLower.includes(t) || titleLower.includes(t)) {
      matchedTermsCount += 1;
    }
  }

  const bodyHit = findFirstTermIndex(chunk.body, terms);
  if (bodyHit.index >= 0) {
    const before = chunk.body.slice(0, bodyHit.index);
    const lineOffset = before.split('\n').length - 1;
    const lineNumber = chunk.startLine + lineOffset;
    let page: number | undefined;
    const pageMatches = [...before.matchAll(/--- \[p\.(\d+)\] ---/g)];
    if (pageMatches.length > 0) {
      const pNum = Number(pageMatches[pageMatches.length - 1]?.[1]);
      if (Number.isInteger(pNum) && pNum > 0) page = pNum;
    }
    const start = Math.max(0, bodyHit.index - 42);
    const end = Math.min(chunk.body.length, bodyHit.index + bodyHit.term.length + 96);
    const slice = chunk.body.slice(start, end).replace(/\s+/g, ' ').trim();
    return {
      snippet: `${start > 0 ? '…' : ''}${slice}${end < chunk.body.length ? '…' : ''}`,
      lineNumber,
      ...(page ? { page } : {}),
      matchedTermsCount,
    };
  }

  for (const src of [chunk.fmText, chunk.title]) {
    const clean = src.replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const hit = findFirstTermIndex(clean, terms);
    if (hit.index >= 0) {
      const start = Math.max(0, hit.index - 36);
      const end = Math.min(clean.length, start + 140);
      return {
        snippet: `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`,
        matchedTermsCount,
      };
    }
  }

  const fallback = (chunk.body || chunk.fmText || chunk.title).replace(/\s+/g, ' ').trim();
  return {
    snippet: fallback.length > 140 ? `${fallback.slice(0, 139)}…` : fallback,
    ...(chunk.body ? { lineNumber: chunk.startLine } : {}),
    matchedTermsCount,
  };
}

export function createProjectFileFtsIndex(db: DatabaseSync) {
  const deleteOne = db.prepare('DELETE FROM project_file_chunks_fts WHERE project_id=? AND rel_path=?');
  const deleteAll = db.prepare('DELETE FROM project_file_chunks_fts WHERE project_id=?');
  const insertChunk = db.prepare(
    `INSERT INTO project_file_chunks_fts (
      project_id, rel_path, chunk_index, start_line, end_line, title, frontmatter_text, body
    ) VALUES (?,?,?,?,?,?,?,?)`,
  );
  const searchSingleScoped = db.prepare(`SELECT
      project_id, rel_path, chunk_index, start_line, end_line, title, frontmatter_text, body,
      bm25(project_file_chunks_fts, 0, 0, 0, 0, 0, 5.0, 3.0, 1.0) AS rank_score
    FROM project_file_chunks_fts
    WHERE project_file_chunks_fts MATCH ? AND project_id = ?
    ORDER BY rank_score, rel_path, chunk_index LIMIT ?`);
  const searchSingleAll = db.prepare(`SELECT
      project_id, rel_path, chunk_index, start_line, end_line, title, frontmatter_text, body,
      bm25(project_file_chunks_fts, 0, 0, 0, 0, 0, 5.0, 3.0, 1.0) AS rank_score
    FROM project_file_chunks_fts
    WHERE project_file_chunks_fts MATCH ?
    ORDER BY rank_score, project_id, rel_path, chunk_index LIMIT ?`);
  const shortScoped = db.prepare(`SELECT
      project_id, rel_path, chunk_index, start_line, end_line, title, frontmatter_text, body
    FROM project_file_chunks_fts
    WHERE project_id = ? AND instr(lower(title || ' ' || frontmatter_text || ' ' || body), lower(?)) > 0
    ORDER BY rel_path, chunk_index LIMIT ?`);
  const shortAll = db.prepare(`SELECT
      project_id, rel_path, chunk_index, start_line, end_line, title, frontmatter_text, body
    FROM project_file_chunks_fts
    WHERE instr(lower(title || ' ' || frontmatter_text || ' ' || body), lower(?)) > 0
    ORDER BY project_id, rel_path, chunk_index LIMIT ?`);
  const readFileChunks = db.prepare(`SELECT
      project_id, rel_path, chunk_index, start_line, end_line, title, frontmatter_text, body
    FROM project_file_chunks_fts
    WHERE project_id = ? AND rel_path = ?
    ORDER BY chunk_index ASC`);

  function aggregateChunks(rows: ChunkRow[], allTerms: readonly string[], capped: number): ProjectFileFtsHit[] {
    const byFile = new Map<
      string,
      {
        projectId: string;
        relPath: string;
        title: string;
        bestRank?: number;
        matches: Array<{
          lineNumber?: number;
          page?: number;
          snippet: string;
          matchedTermsCount: number;
          rank: number;
        }>;
      }
    >();
    for (const row of rows) {
      const pid = String(row.project_id);
      const rel = String(row.rel_path);
      const key = `${pid}\u0000${rel}`;
      const info = buildChunkSnippetAndLine(
        {
          startLine: Number(row.start_line) || 1,
          title: String(row.title ?? ''),
          fmText: String(row.frontmatter_text ?? ''),
          body: String(row.body ?? ''),
        },
        allTerms,
      );
      if (info.matchedTermsCount === 0) continue;
      const rankVal = typeof row.rank_score === 'number' ? row.rank_score : 0;
      let entry = byFile.get(key);
      if (!entry) {
        entry = {
          projectId: pid,
          relPath: rel,
          title: String(row.title ?? ''),
          bestRank: typeof row.rank_score === 'number' ? row.rank_score : undefined,
          matches: [],
        };
        byFile.set(key, entry);
      } else {
        if (!entry.title && row.title) entry.title = String(row.title);
        if (typeof row.rank_score === 'number' && (entry.bestRank === undefined || row.rank_score < entry.bestRank)) {
          entry.bestRank = row.rank_score;
        }
      }
      entry.matches.push({
        ...(info.lineNumber ? { lineNumber: info.lineNumber } : {}),
        ...(info.page ? { page: info.page } : {}),
        snippet: info.snippet,
        matchedTermsCount: info.matchedTermsCount,
        rank: rankVal,
      });
    }
    return [...byFile.values()]
      .map((item) => {
        item.matches.sort(
          (a, b) =>
            b.matchedTermsCount - a.matchedTermsCount || a.rank - b.rank || (a.lineNumber ?? 0) - (b.lineNumber ?? 0),
        );
        const topMatches = item.matches.slice(0, 3).map(({ lineNumber, page, snippet }) => ({
          ...(lineNumber ? { lineNumber } : {}),
          ...(page ? { page } : {}),
          snippet,
        }));
        const primary = topMatches[0];
        return {
          projectId: item.projectId,
          relPath: item.relPath,
          title: item.title,
          snippet: primary?.snippet ?? item.title,
          ...(primary?.lineNumber ? { lineNumber: primary.lineNumber } : {}),
          ...(topMatches.length > 0 ? { matches: topMatches } : {}),
          ...(item.bestRank !== undefined ? { rank: item.bestRank } : {}),
        };
      })
      .sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0) || a.relPath.localeCompare(b.relPath))
      .slice(0, capped);
  }

  return {
    // Keep line provenance from the chunk index even beyond the small preview in each file record.
    *bodyChunks(projectId: string, query: string) {
      const parsed = parseFtsQuery(query);
      if (!parsed.allTerms.length) return;
      const where = parsed.trigramTerms.length ? 'project_file_chunks_fts MATCH ?' : 'instr(lower(body),lower(?))>0';
      const match = parsed.trigramTerms.length
        ? 'body : (' + buildFts5MatchExpr(parsed.trigramTerms) + ')'
        : parsed.shortTerms[0]!;
      const sql = db.prepare(`SELECT rel_path, start_line, body FROM project_file_chunks_fts
        WHERE project_id=? AND ${where} ORDER BY rel_path, chunk_index`);
      for (const row of sql.iterate(projectId, match)) {
        yield { relPath: String(row.rel_path), startLine: Number(row.start_line), body: String(row.body) };
      }
    },
    upsert(entry: ProjectFileFtsEntry): void {
      deleteOne.run(entry.projectId, entry.relPath);
      const chunks = splitBodyIntoFtsChunks(entry.body, entry.bodyStartLine ?? 1);
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i]!;
        insertChunk.run(
          entry.projectId,
          entry.relPath,
          i,
          chunk.startLine,
          chunk.endLine,
          i === 0 ? entry.title : '',
          i === 0 ? entry.frontmatterText : '',
          chunk.text,
        );
      }
    },
    deleteOne(projectId: string, relPath: string): void {
      deleteOne.run(projectId, relPath);
    },
    deleteAll(projectId: string): void {
      deleteAll.run(projectId);
    },
    search(params: { projectId?: string; query: string; limit?: number }): ProjectFileFtsHit[] {
      const parsed = parseFtsQuery(params.query);
      if (parsed.allTerms.length === 0) return [];
      const capped = Math.max(1, Math.min(200, Math.floor(params.limit ?? 40)));
      const projectId = params.projectId?.trim() || undefined;

      if (parsed.trigramTerms.length === 1 && parsed.shortTerms.length === 0) {
        const matchExpr = buildFts5MatchExpr(parsed.trigramTerms);
        const chunkCap = Math.min(600, capped * 4);
        const rows = (projectId
          ? searchSingleScoped.all(matchExpr, projectId, chunkCap)
          : searchSingleAll.all(matchExpr, chunkCap)) as unknown as ChunkRow[];
        return aggregateChunks(rows, parsed.allTerms, capped);
      }

      if (parsed.trigramTerms.length === 0 && parsed.shortTerms.length === 1) {
        const chunkCap = Math.min(600, capped * 4);
        const rows = (projectId
          ? shortScoped.all(projectId, parsed.shortTerms[0]!, chunkCap)
          : shortAll.all(parsed.shortTerms[0]!, chunkCap)) as unknown as ChunkRow[];
        return aggregateChunks(rows, parsed.allTerms, capped);
      }

      // Multi-term AND across the entire file via SQL INTERSECT (avoids LIMIT starvation across large repos).
      const intersectClauses: string[] = [];
      const intersectParams: Array<string | number> = [];
      for (const tTerm of parsed.trigramTerms) {
        if (projectId) {
          intersectClauses.push(
            'SELECT project_id, rel_path FROM project_file_chunks_fts WHERE project_file_chunks_fts MATCH ? AND project_id = ?',
          );
          intersectParams.push(buildFts5MatchExpr([tTerm]), projectId);
        } else {
          intersectClauses.push(
            'SELECT project_id, rel_path FROM project_file_chunks_fts WHERE project_file_chunks_fts MATCH ?',
          );
          intersectParams.push(buildFts5MatchExpr([tTerm]));
        }
      }
      for (const sTerm of parsed.shortTerms) {
        if (projectId) {
          intersectClauses.push(
            "SELECT project_id, rel_path FROM project_file_chunks_fts WHERE project_id = ? AND instr(lower(title || ' ' || frontmatter_text || ' ' || body), lower(?)) > 0",
          );
          intersectParams.push(projectId, sTerm);
        } else {
          intersectClauses.push(
            "SELECT project_id, rel_path FROM project_file_chunks_fts WHERE instr(lower(title || ' ' || frontmatter_text || ' ' || body), lower(?)) > 0",
          );
          intersectParams.push(sTerm);
        }
      }
      const intersectSql = `SELECT project_id, rel_path FROM (${intersectClauses.join(' INTERSECT ')}) LIMIT ?`;
      const matchedFiles = (
        db.prepare(intersectSql).all(...intersectParams, Math.min(400, capped * 2)) as Array<{
          project_id: string;
          rel_path: string;
        }>
      ).map((r) => ({ projectId: String(r.project_id), relPath: String(r.rel_path) }));

      const bestRankByFile = new Map<string, number>();
      if (parsed.trigramTerms.length > 0 && matchedFiles.length > 0) {
        const orExpr = parsed.trigramTerms.map((t) => `"${t.replaceAll('"', '""')}"`).join(' OR ');
        const rankStmt = db.prepare(
          `SELECT bm25(project_file_chunks_fts, 0, 0, 0, 0, 0, 5.0, 3.0, 1.0) AS rank_score
           FROM project_file_chunks_fts
           WHERE project_file_chunks_fts MATCH ? AND project_id = ? AND rel_path = ?
           ORDER BY rank_score ASC
           LIMIT 1`,
        );
        for (const file of matchedFiles) {
          const row = rankStmt.get(orExpr, file.projectId, file.relPath) as { rank_score?: number } | undefined;
          if (typeof row?.rank_score === 'number') {
            bestRankByFile.set(`${file.projectId}\u0000${file.relPath}`, row.rank_score);
          }
        }
      }

      const collectedChunks: ChunkRow[] = [];
      for (const file of matchedFiles) {
        const fileChunks = readFileChunks.all(file.projectId, file.relPath) as unknown as ChunkRow[];
        const fileTitle = fileChunks[0]?.title ? String(fileChunks[0].title) : '';
        const fileRank = bestRankByFile.get(`${file.projectId}\u0000${file.relPath}`);
        for (const ch of fileChunks) {
          collectedChunks.push({
            ...ch,
            title: ch.title || fileTitle,
            ...(fileRank !== undefined ? { rank_score: fileRank } : {}),
          });
        }
      }
      return aggregateChunks(collectedChunks, parsed.allTerms, capped);
    },
  };
}
