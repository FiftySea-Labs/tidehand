import type { Store } from '../../../shared/host';
import type { ProjectFileIndexRecord, ProjectRecord, ProjectSearchResult } from '../../../shared/projects';
import { findFirstTermIndex, matchesAllTerms } from '../../storage/fts-query';
import type { searchCursor } from '../search-cursor';

export function projectBodyPage(
  store: Store,
  project: ProjectRecord,
  records: ProjectFileIndexRecord[],
  query: string,
  terms: string[],
  cursor: ReturnType<typeof searchCursor>,
  limit: number,
): Pick<ProjectSearchResult, 'hits' | 'files' | 'nextCursor' | 'partial'> {
  const hits: ProjectSearchResult['hits'] = [];
  const files: ProjectSearchResult['files'] = [];
  const visible = new Map(records.map((record) => [record.relPath, record]));
  const chunks =
    store.searchProjectBodyChunks?.(project.id, query) ??
    records.map((rec) => ({
      relPath: rec.relPath,
      startLine: rec.bodyStartLine ?? 1,
      body: rec.bodyText ?? '',
    }));
  let offset = 0;
  for (const chunk of chunks) {
    const rec = visible.get(chunk.relPath);
    if (!rec || !matchesAllTerms(chunk.body, terms)) continue;
    const { relPath, ext, mtimeMs, size } = rec;
    const name = rec.name || relPath.split('/').at(-1)!;
    const title = rec.title || name;
    let page: number | undefined;
    let lineNumber = chunk.startLine;
    for (const line of chunk.body.split('\n')) {
      const sourceLine = lineNumber++;
      if (ext === '.pdf') page = Number(/^--- \[p\.(\d+)\] ---/.exec(line)?.[1]) || page;
      if (!matchesAllTerms(line, terms) || offset++ < cursor.offset) continue;
      if (hits.length >= limit) return { hits, files, nextCursor: cursor.at(cursor.offset + limit) };
      const { index, term } = findFirstTermIndex(line, terms);
      const start = Math.max(0, index - 42);
      const end = index + term.length + 96;
      const snippet = (start ? '…' : '') + line.slice(start, end).trim() + (line.length > end ? '…' : '');
      const hit = {
        relPath,
        title,
        ext,
        mtimeMs,
        snippet,
        lineNumber: sourceLine,
        page,
        matchedCompanion: !!rec.sidecarRelPath,
        matches: [{ lineNumber: sourceLine, page, snippet }],
      };
      hits.push({ ...hit, projectId: project.id, projectName: project.name });
      files.push({ ...hit, name, size, matchedBy: ['body'] });
    }
  }
  return { hits, files, partial: !store.searchProjectBodyChunks };
}
