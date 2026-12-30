import { basename, dirname, extname, posix } from 'node:path';
import { pinyin } from 'pinyin-pro';
import type { Store } from '../../../shared/host';
import type {
  ProjectBacklinkEntry,
  ProjectFileFtsHit,
  ProjectFileIndexRecord,
  ProjectFrontmatterValue,
  ProjectPropertiesSummary,
  ProjectPropertyFieldType,
  ProjectPropertySummaryItem,
  ProjectRecord,
  ProjectSearchFileHit,
  ProjectSearchHit,
  ProjectSearchKind,
  ProjectSearchOptions,
  ProjectSearchResult,
} from '../../../shared/projects';
import { searchCursor } from '../search-cursor';
import { projectBodyPage } from './search-body';
import {
  intersectProjectDirectories,
  splitProjectSearchScope,
  projectPathRank,
  projectSearchDirectories,
  quickOpenTarget,
} from '../../../shared/project-search-scope';
import { STORE_TABLES } from '../../../shared/store-tables';
import { isPathInExcludedSubdir, normalizeProjectRelPath } from '../../policy/project-scope';
import {
  evaluateRangeCondition,
  extractIsoDateDay,
  findFirstTermIndex,
  matchesAllTerms,
  parseFtsQuery,
  parseRangeFilterExpr,
} from '../../storage/fts-query';
import { fuseReciprocalRank, type RrfRankedItem } from '../../storage/hybrid-rank';
import { getVectorBackendForStore, type VectorSearchHit } from '../../storage/vector-store';
import type { SemanticIndexer } from '../semantic-indexer';
import { extractMatchedPageFromText, matchesSearchKinds, readPdfParsedSidecar, syncProjectIndex } from './indexer-core';
import { collectAllTagsForRecord, tagMatchesFilter } from './markdown-extractors';
import { listProjectConversations } from './lifecycle';

const DATE_LIKE_FILTER_KEYS = new Set(['date', 'updated', 'due', 'created', 'mtime']);

function resolveRecordDateValue(rec: ProjectFileIndexRecord): string | undefined {
  const fm = rec.frontmatter;
  if (fm) {
    for (const key of ['date', 'updated', 'due', 'created']) {
      for (const [k, v] of Object.entries(fm)) {
        if (k.toLowerCase() === key) {
          const day = extractIsoDateDay(v);
          if (day) return day;
        }
      }
    }
  }
  const baseName = rec.name ?? basename(rec.relPath);
  const nameDate = /(\d{4}-\d{2}-\d{2})/.exec(baseName);
  if (nameDate?.[1]) {
    const day = extractIsoDateDay(nameDate[1]);
    if (day) return day;
  }
  return extractIsoDateDay(rec.mtimeMs);
}

function parseProjectSearchQuery(rawQuery: string): {
  text: string;
  properties: Record<string, string>;
  propertyClauses: Array<{ key: string; value: string }>;
  dirPrefix: string | null;
  ext?: string;
} {
  const properties: Record<string, string> = {};
  const propertyClauses: Array<{ key: string; value: string }> = [];
  const { directory: dirPrefix, terms } = splitProjectSearchScope(rawQuery);
  let ext: string | undefined;
  const freeTerms: string[] = [];

  for (const rawTok of terms) {
    // Preserve explicit `"quoted phrases"` intact for free-text FTS phrase matching.
    if (rawTok.startsWith('"') && rawTok.endsWith('"') && rawTok.length >= 2) {
      freeTerms.push(rawTok);
      continue;
    }
    const tok = rawTok;
    if (tok.startsWith('#') && tok.length > 1) {
      const tagVal = tok.slice(1);
      properties.tag = tagVal;
      propertyClauses.push({ key: 'tag', value: tagVal });
      continue;
    }
    const colon = tok.indexOf(':');
    if (colon > 0 && colon < tok.length - 1) {
      const k = tok.slice(0, colon).toLowerCase();
      const v = tok
        .slice(colon + 1)
        .replace(/^"|"$/g, '')
        .trim();
      if (!v) continue;
      if (k === 'ext' || k === 'type') {
        ext = v.startsWith('.') ? v.toLowerCase() : `.${v.toLowerCase()}`;
      } else {
        properties[k] = v;
        propertyClauses.push({ key: k, value: v });
      }
      continue;
    }
    freeTerms.push(rawTok);
  }

  return { text: freeTerms.join(' ').trim(), properties, propertyClauses, dirPrefix, ext };
}

function matchesPropertyFilters(
  rec: ProjectFileIndexRecord,
  clauses: ReadonlyArray<{ key: string; value: string }>,
  dateFrom?: string,
  dateTo?: string,
): boolean {
  const fm = rec.frontmatter;
  const lowerMap = new Map<string, ProjectFrontmatterValue>();
  if (fm) {
    for (const [k, v] of Object.entries(fm)) {
      lowerMap.set(k.toLowerCase(), v);
    }
  }

  if (dateFrom || dateTo) {
    const rangeExpr = `${dateFrom ?? ''}..${dateTo ?? ''}`;
    const cond = parseRangeFilterExpr(rangeExpr, true);
    if (cond) {
      const resolvedDate = resolveRecordDateValue(rec);
      if (!evaluateRangeCondition(cond, resolvedDate)) return false;
    }
  }

  if (clauses.length === 0) return true;
  for (const { key: filterKey, value: expected } of clauses) {
    const keyLower = filterKey.toLowerCase();
    const needle = expected.toLowerCase();
    if (keyLower === 'tag' || keyLower === 'tags') {
      const allTags = collectAllTagsForRecord(fm, rec.inlineTags);
      if (allTags.length === 0) return false;
      if (!allTags.some((t) => tagMatchesFilter(t, needle))) return false;
      continue;
    }

    const preferDate = DATE_LIKE_FILTER_KEYS.has(keyLower);
    const rangeCond = parseRangeFilterExpr(expected, preferDate);
    let val: unknown = lowerMap.get(keyLower);
    if (val === undefined && keyLower === 'date') {
      val = resolveRecordDateValue(rec);
    } else if (val === undefined && keyLower === 'mtime') {
      val = extractIsoDateDay(rec.mtimeMs);
    }
    if (val === undefined) return false;

    if (rangeCond) {
      if (!evaluateRangeCondition(rangeCond, val)) return false;
      continue;
    }
    if (Array.isArray(val)) {
      if (!val.some((v) => v.toLowerCase().includes(needle))) return false;
    } else if (!String(val).toLowerCase().includes(needle)) {
      return false;
    }
  }
  return true;
}

// Prefer the typed phrase. Otherwise walk a sliding window over one occurrence
// per term, advancing only the earliest term until no complete window remains.
function closestBodyMatch(text: string, terms: readonly string[]) {
  if (terms.length === 1) return findFirstTermIndex(text, terms);
  const lower = text.toLowerCase();
  const phrase = terms.join(' ');
  const exact = lower.indexOf(phrase.toLowerCase());
  if (exact >= 0) return { index: exact, term: phrase, complete: true };
  const positions = terms.map((term) => ({ term: term.toLowerCase(), index: lower.indexOf(term.toLowerCase()) }));
  if (positions.some((item) => item.index < 0)) return findFirstTermIndex(text, terms);
  let first = 0;
  let length = Infinity;
  while (true) {
    let earliest = positions[0]!;
    let end = earliest.index + earliest.term.length;
    for (const item of positions) {
      if (item.index < earliest.index) earliest = item;
      end = Math.max(end, item.index + item.term.length);
    }
    if (end - earliest.index < length) {
      first = earliest.index;
      length = end - first;
    }
    earliest.index = lower.indexOf(earliest.term, earliest.index + 1);
    if (earliest.index < 0) break;
  }
  return { index: first, term: text.slice(first, first + Math.min(length, 144)), complete: true };
}

function buildBodySnippetAndLine(
  bodyText: string | undefined,
  terms: readonly string[],
): { snippet: string; lineNumber?: number; complete?: boolean } {
  if (!bodyText) return { snippet: '' };
  if (terms.length === 0) {
    const first = bodyText.replace(/\s+/g, ' ').trim();
    return { snippet: first.length > 140 ? `${first.slice(0, 139)}…` : first, lineNumber: 1 };
  }
  const hit = closestBodyMatch(bodyText, terms);
  if (hit.index < 0) {
    const first = bodyText.replace(/\s+/g, ' ').trim();
    return { snippet: first.length > 140 ? `${first.slice(0, 139)}…` : first };
  }
  const lineNumber = bodyText.slice(0, hit.index).split('\n').length;
  const start = Math.max(0, hit.index - 42);
  const end = Math.min(bodyText.length, hit.index + hit.term.length + 96);
  const slice = bodyText.slice(start, end).replace(/\s+/g, ' ').trim();
  return {
    snippet: `${start > 0 ? '…' : ''}${slice}${end < bodyText.length ? '…' : ''}`,
    lineNumber,
    complete: 'complete' in hit && hit.complete === true,
  };
}

function matchesPinyin(source: string, query: string): boolean {
  if (!/^[a-z0-9_-]+$/i.test(query) || query.length < 2) return false;
  if (!/[\u4e00-\u9fff]/.test(source)) return false;
  const q = query.toLowerCase();
  try {
    const full = pinyin(source, { toneType: 'none', type: 'array' }).join('').toLowerCase();
    if (full.includes(q)) return true;
    const initials = pinyin(source, { pattern: 'first', toneType: 'none', type: 'array' }).join('').toLowerCase();
    return initials.includes(q);
  } catch {
    return false;
  }
}

export interface SearchProjectParams extends ProjectSearchOptions {
  principalId?: string;
  aclVersion?: number;
  query?: string;
  limit?: number;
  dirPrefix?: string;
  ext?: string;
  dateFrom?: string;
  dateTo?: string;
  properties?: Record<string, string>;
  kinds?: readonly ProjectSearchKind[];
  excludedSubdirs?: readonly string[];
  dataRoot?: string;
  searchFtsOverride?: (params: { projectId?: string; query: string; limit: number }) => ProjectFileFtsHit[];
}

/**
 * Unified full-project search across filenames, titles, Markdown/CSV/code bodies, PDF sidecars,
 * companion notes (OCR / audio transcripts), YAML frontmatter attributes (`tag:AI`, `status:tracking`,
 * `in:02-Targets`, `ext:pdf`), pinyin, and project conversations, strictly enforcing `excludedSubdirs`.
 */
export function searchProject(
  store: Store,
  project: ProjectRecord,
  params: SearchProjectParams = {},
): ProjectSearchResult {
  syncProjectIndex(store, project, { dataRoot: params.dataRoot });
  const rawQuery = (params.query ?? '').trim();
  const quick = params.mode === 'quick';
  const target = quickOpenTarget(rawQuery);
  const parsed = parseProjectSearchQuery(quick ? target.query : rawQuery);
  const effectiveDir = intersectProjectDirectories(parsed.dirPrefix, normalizeProjectRelPath(params.dirPrefix ?? ''));
  const directories = projectSearchDirectories(effectiveDir, params.dirPrefixes);
  const withinScope = (path: string) => directories.some((dir) => !dir || path === dir || path.startsWith(dir + '/'));
  const effectiveExt = params.ext
    ? params.ext.startsWith('.')
      ? params.ext.toLowerCase()
      : `.${params.ext.toLowerCase()}`
    : parsed.ext;
  const effectiveProps: Record<string, string> = {
    ...parsed.properties,
    ...(params.properties ?? {}),
  };
  const effectivePropClauses: Array<{ key: string; value: string }> = [
    ...parsed.propertyClauses,
    ...Object.entries(params.properties ?? {}).map(([key, value]) => ({ key, value })),
  ];
  const limit = Math.max(1, Math.min(100, Math.floor(params.limit ?? 30)));
  const excludedSubdirs = params.excludedSubdirs ?? [];

  const allRecords = store
    .list<ProjectFileIndexRecord>(STORE_TABLES.project_file_index)
    .filter((rec) => rec.projectId === project.id);

  const visibleRecords =
    excludedSubdirs.length > 0
      ? allRecords.filter((rec) => !isPathInExcludedSubdir(project.rootPath, rec.relPath, excludedSubdirs))
      : allRecords;

  if (
    !directories.length ||
    (!rawQuery &&
      !effectiveDir &&
      !effectiveExt &&
      !params.dateFrom &&
      !params.dateTo &&
      Object.keys(effectiveProps).length === 0)
  ) {
    return {
      query: rawQuery,
      files: [],
      hits: [],
      conversations: [],
      totalIndexedFiles: visibleRecords.length,
      indexedCount: visibleRecords.length,
      parsedFilters: { text: '', properties: {} },
    };
  }

  const parsedTerms = parseFtsQuery(parsed.text).allTerms;
  const eligible = visibleRecords.filter((rec) => {
    if (!withinScope(rec.relPath)) return false;
    const ext = (rec.ext || extname(rec.relPath)).toLowerCase();
    return (
      (!effectiveExt || ext === effectiveExt) &&
      matchesSearchKinds(ext, params.kinds) &&
      matchesPropertyFilters(rec, effectivePropClauses, params.dateFrom, params.dateTo)
    );
  });
  const versioned = !!(params.mode || params.dirPrefixes || params.cursor);
  const cursor = searchCursor(
    versioned
      ? [
          project.id,
          project.version,
          params.principalId,
          params.aclVersion,
          excludedSubdirs,
          params.mode,
          rawQuery,
          directories,
          params.kinds,
          effectiveExt,
          effectiveProps,
          params.dateFrom,
          params.dateTo,
          params.recentPaths,
          eligible.map((r) => [r.relPath, r.mtimeMs, r.updatedAt, r.sha256]),
        ]
      : null,
    params.cursor,
  );
  if (cursor.stale || params.mode === 'body') {
    const page =
      cursor.stale || !parsedTerms.length
        ? { files: [], hits: [] }
        : projectBodyPage(store, project, eligible, parsed.text, parsedTerms, cursor, limit);
    return {
      ...page,
      query: rawQuery,
      conversations: [],
      totalIndexedFiles: visibleRecords.length,
      indexedCount: eligible.length,
      indexState: cursor.stale ? 'stale' : 'ready',
      parsedFilters: {
        text: parsed.text,
        properties: effectiveProps,
        ...(effectiveDir ? { dirPrefix: effectiveDir } : {}),
      },
    };
  }

  // Consult host-local `project_file_chunks_fts` (multi-term AND, 1-2 char CJK, chunked large files, PDF/Office sidecars).
  const ftsByRel = new Map<string, ProjectFileFtsHit>();
  if (parsed.text && !quick) {
    const fetchLimit = Math.min(200, limit * 4);
    try {
      const ftsRows = params.searchFtsOverride
        ? params.searchFtsOverride({ projectId: project.id, query: parsed.text, limit: fetchLimit })
        : store.searchProjectFilesFts
          ? store.searchProjectFilesFts({ projectId: project.id, query: parsed.text, limit: fetchLimit })
          : [];
      for (const row of ftsRows) {
        if (!ftsByRel.has(row.relPath)) ftsByRel.set(row.relPath, row);
      }
    } catch {
      // Fallback to in-record matching below.
    }
  }

  const lowerText = parsed.text.toLowerCase();
  const scored: Array<{ score: number; fileHit: ProjectSearchFileHit; searchHit: ProjectSearchHit }> = [];

  const folders = new Set<string>();
  for (const rec of eligible) {
    const ext = (rec.ext || extname(rec.relPath)).toLowerCase();
    const name = rec.name ?? basename(rec.relPath);
    const title = rec.title ?? name;
    const ftsHit = ftsByRel.get(rec.relPath);
    const matchedBy: ProjectSearchFileHit['matchedBy'] = [];
    let score = 0;

    if (quick) {
      if (parsed.text && !params.kinds?.length && !effectiveExt) {
        for (let dir = posix.dirname(rec.relPath); dir !== '.' && dir !== '/'; dir = posix.dirname(dir)) {
          if (withinScope(dir) && (projectPathRank(dir, parsed.text) || matchesPinyin(dir, parsed.text)))
            folders.add(dir);
        }
      }
      const rank = projectPathRank(rec.relPath, parsed.text);
      if (!rank && !matchesPinyin(rec.relPath, parsed.text)) continue;
      const score = rank || 2;
      const common = {
        relPath: rec.relPath,
        title: name,
        ext,
        snippet: '',
        mtimeMs: rec.mtimeMs,
        lineNumber: target.lineNumber,
      };
      scored.push({
        score,
        fileHit: { ...common, name, size: rec.size, matchedBy: [rank ? 'name' : 'pinyin'] },
        searchHit: { ...common, projectId: project.id, projectName: project.name, score },
      });
      continue;
    }
    if (parsedTerms.length === 0) {
      score = 10;
      if (Object.keys(effectiveProps).length > 0 || params.dateFrom || params.dateTo) matchedBy.push('frontmatter');
    } else {
      const nameLower = name.toLowerCase();
      const relLower = rec.relPath.toLowerCase();
      const titleLower = title.toLowerCase();
      const fmLower = (rec.frontmatterTokens ?? '').toLowerCase();
      const bodyLower = (rec.bodyText ?? '').toLowerCase();
      const combinedSurface = `${nameLower}\n${relLower}\n${titleLower}\n${fmLower}\n${bodyLower}`;

      if (relLower === lowerText || relLower.replace(/\.(?:md|markdown)$/, '') === lowerText) {
        score += 400;
        matchedBy.push('name');
      } else if (nameLower === lowerText) {
        score += 120;
        matchedBy.push('name');
      } else if (matchesAllTerms(`${nameLower} ${relLower}`, parsedTerms)) {
        score += 80;
        matchedBy.push('name');
      }
      if (matchesAllTerms(titleLower, parsedTerms)) {
        score += 70;
        matchedBy.push('title');
      }
      if (rec.aliases && rec.aliases.length > 0) {
        const exactAlias = rec.aliases.some((a) => a.toLowerCase() === lowerText);
        const partialAlias = !exactAlias && rec.aliases.some((a) => matchesAllTerms(a.toLowerCase(), parsedTerms));
        if (exactAlias) {
          score += 110;
          if (!matchedBy.includes('title')) matchedBy.push('title');
        } else if (partialAlias) {
          score += 65;
          if (!matchedBy.includes('title')) matchedBy.push('title');
        }
      }
      if (fmLower && matchesAllTerms(fmLower, parsedTerms)) {
        score += 55;
        matchedBy.push('frontmatter');
      }
      if (ftsHit || (bodyLower && matchesAllTerms(bodyLower, parsedTerms))) {
        score += 45;
        matchedBy.push('body');
      }
      // Cross-field AND fallback (e.g. one term in title/filename and another in body/frontmatter).
      if (score === 0 && parsedTerms.length > 1 && matchesAllTerms(combinedSurface, parsedTerms)) {
        score += 40;
        matchedBy.push('body');
      }
      if (
        score === 0 &&
        parsedTerms.length === 1 &&
        (matchesPinyin(name, parsed.text) || matchesPinyin(title, parsed.text))
      ) {
        score += 45;
        matchedBy.push('pinyin');
      }
      if (score === 0) continue;
    }

    let page: number | undefined = ftsHit?.matches?.find((m) => typeof m.page === 'number')?.page;
    if (!page && ext === '.pdf' && parsedTerms.length > 0 && rec.sha256) {
      const sidecar = readPdfParsedSidecar(params.dataRoot, project.id, rec.sha256);
      if (sidecar?.pages) {
        const joined = sidecar.pages.map((p) => `--- [p.${p.page}] ---\n${p.text}`).join('\n\n');
        for (const term of parsedTerms) {
          page = extractMatchedPageFromText(joined, term);
          if (page) break;
        }
      }
    }
    if (!page && ftsHit?.snippet) {
      const pageMarker = ftsHit.snippet.match(/\[p\.(\d+)\]/);
      if (pageMarker?.[1]) {
        const parsedPage = Number(pageMarker[1]);
        if (Number.isInteger(parsedPage) && parsedPage > 0) page = parsedPage;
      }
    }
    if (!page && parsedTerms.length > 0 && rec.bodyText) {
      for (const term of parsedTerms) {
        page = extractMatchedPageFromText(rec.bodyText, term);
        if (page) break;
      }
    }

    const {
      snippet: bodySnippet,
      lineNumber: fallbackLineNumber,
      complete,
    } = buildBodySnippetAndLine(rec.bodyText, parsedTerms);
    // Older Markdown records lack the offset. Preserve the physical FTS match until reindexing.
    const offsetKnown = rec.bodyStartLine !== undefined || (ext !== '.md' && ext !== '.markdown');
    const sourceLine =
      fallbackLineNumber && offsetKnown ? fallbackLineNumber + (rec.bodyStartLine ?? 1) - 1 : undefined;
    const useWindow = complete && sourceLine !== undefined && !page && !rec.sidecarRelPath;
    const resolvedLineNumber = useWindow ? sourceLine : (ftsHit?.lineNumber ?? sourceLine);
    const ftsSnippetMatchesAny =
      Boolean(ftsHit?.snippet) &&
      (parsedTerms.length === 0 || findFirstTermIndex(ftsHit!.snippet, parsedTerms).index >= 0);
    const resolvedSnippet =
      (ftsSnippetMatchesAny && !useWindow ? ftsHit!.snippet : bodySnippet) ||
      ftsHit?.snippet ||
      (rec.frontmatterTokens ? rec.frontmatterTokens.slice(0, 120) : rec.relPath);
    const resolvedMatches = useWindow
      ? [
          { lineNumber: resolvedLineNumber, snippet: resolvedSnippet },
          ...(ftsHit?.matches ?? []).filter((m) => m.lineNumber !== resolvedLineNumber),
        ]
      : ftsHit?.matches && ftsHit.matches.length > 0
        ? ftsHit.matches
        : undefined;

    const fileHit: ProjectSearchFileHit = {
      relPath: rec.relPath,
      name,
      ext,
      title,
      snippet: resolvedSnippet,
      ...(resolvedLineNumber ? { lineNumber: resolvedLineNumber } : {}),
      ...(resolvedMatches ? { matches: resolvedMatches } : {}),
      ...(page ? { page } : {}),
      ...(rec.sidecarRelPath ? { matchedCompanion: true } : {}),
      mtimeMs: rec.mtimeMs,
      size: rec.size,
      ...(rec.frontmatter ? { frontmatter: rec.frontmatter } : {}),
      matchedBy,
    };

    const searchHit: ProjectSearchHit = {
      projectId: project.id,
      projectName: project.name,
      relPath: rec.relPath,
      title: ftsHit?.title || title,
      ext,
      snippet: resolvedSnippet,
      score,
      ...(resolvedLineNumber ? { lineNumber: resolvedLineNumber } : {}),
      ...(resolvedMatches ? { matches: resolvedMatches } : {}),
      ...(page ? { page } : {}),
      ...(rec.sidecarRelPath ? { matchedCompanion: true } : {}),
      ...(rec.mtimeMs ? { mtimeMs: rec.mtimeMs } : {}),
    };

    scored.push({ score, fileHit, searchHit });
  }

  const recent = new Map(params.recentPaths?.map((path, i) => [path, i]));
  const recency = (path: string) => recent.get(path) ?? Infinity;
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      (quick && recency(a.fileHit.relPath) - recency(b.fileHit.relPath)) ||
      b.fileHit.mtimeMs - a.fileHit.mtimeMs ||
      a.fileHit.relPath.localeCompare(b.fileHit.relPath),
  );

  const top = scored.slice(cursor.offset, cursor.offset + limit);
  const conversations =
    parsed.text && !quick && !cursor.offset && (!versioned || (!effectiveDir && !params.dirPrefixes))
      ? listProjectConversations(store, project, {
          query: parsed.text,
          limit: 12,
          excludedSubdirs,
          callerPrincipalId: params.principalId,
          includeArchived: params.mode === 'all',
        })
      : [];

  return {
    query: rawQuery,
    ...(versioned
      ? {
          indexState: 'ready' as const,
          nextCursor: scored.length > cursor.offset + limit ? cursor.at(cursor.offset + limit) : undefined,
          directories: [...folders]
            .sort((a, b) => projectPathRank(b, parsed.text) - projectPathRank(a, parsed.text))
            .slice(0, 10),
        }
      : {}),
    files: top.map((s) => s.fileHit),
    hits: top.map((s) => s.searchHit),
    conversations,
    totalIndexedFiles: visibleRecords.length,
    indexedCount: visibleRecords.length,
    parsedFilters: {
      text: parsed.text,
      properties: effectiveProps,
      ...(effectiveDir ? { dirPrefix: effectiveDir } : {}),
      ...(effectiveExt ? { ext: effectiveExt } : {}),
    },
  };
}

export interface SearchProjectHybridParams extends SearchProjectParams {
  semanticIndexer?: SemanticIndexer;
}

/**
 * Asynchronous hybrid FTS5 + local Int8 vector search using Reciprocal Rank Fusion (RRF).
 * Enforces `excludedSubdirs`, `#tag`, `in:dir`, `ext:`, `kinds`, and `dateFrom`/`dateTo`
 * strictly BEFORE Top-K vector cutoff, and degrades silently to synchronous `searchProject`
 * when embeddings are disabled, blocked by Fence 8, timed out, or unavailable.
 */
export async function searchProjectHybrid(
  store: Store,
  project: ProjectRecord,
  params: SearchProjectHybridParams = {},
): Promise<ProjectSearchResult> {
  const limit = Math.max(1, Math.min(100, Math.floor(params.limit ?? 30)));
  const expandedLimit = Math.min(100, Math.max(limit * 2, 40));
  const lexical = searchProject(store, project, { ...params, limit: expandedLimit });

  const semanticIndexer = params.semanticIndexer;
  const queryText = lexical.parsedFilters.text.trim();
  if (!queryText || !semanticIndexer?.isEnabledSync()) {
    return {
      ...lexical,
      files: lexical.files.slice(0, limit),
      hits: lexical.hits.slice(0, limit),
    };
  }

  const backend = getVectorBackendForStore(store);
  if (!backend) {
    return {
      ...lexical,
      files: lexical.files.slice(0, limit),
      hits: lexical.hits.slice(0, limit),
    };
  }

  const queryEmbed = await semanticIndexer.embedQuery(queryText, { projectId: project.id });
  if (!queryEmbed) {
    return {
      ...lexical,
      files: lexical.files.slice(0, limit),
      hits: lexical.hits.slice(0, limit),
    };
  }

  const parsed = parseProjectSearchQuery((params.query ?? '').trim());
  const effectiveDir = intersectProjectDirectories(parsed.dirPrefix, normalizeProjectRelPath(params.dirPrefix ?? ''));
  const effectiveExt = params.ext
    ? params.ext.startsWith('.')
      ? params.ext.toLowerCase()
      : `.${params.ext.toLowerCase()}`
    : parsed.ext;
  const effectivePropClauses: Array<{ key: string; value: string }> = [
    ...parsed.propertyClauses,
    ...Object.entries(params.properties ?? {}).map(([key, value]) => ({ key, value })),
  ];
  const excludedSubdirs = params.excludedSubdirs ?? [];

  // Pre-compute eligible file map enforcing ALL structural/ACL filters BEFORE Top-K cutoff.
  const eligibleByRel = new Map<string, ProjectFileIndexRecord>();
  for (const rec of store.list<ProjectFileIndexRecord>(STORE_TABLES.project_file_index)) {
    if (rec.projectId !== project.id) continue;
    if (excludedSubdirs.length > 0 && isPathInExcludedSubdir(project.rootPath, rec.relPath, excludedSubdirs)) {
      continue;
    }
    if (effectiveDir && rec.relPath !== effectiveDir && !rec.relPath.startsWith(`${effectiveDir}/`)) continue;
    const ext = (rec.ext || extname(rec.relPath)).toLowerCase();
    if (effectiveExt && ext !== effectiveExt) continue;
    if (!matchesSearchKinds(ext, params.kinds)) continue;
    if (!matchesPropertyFilters(rec, effectivePropClauses, params.dateFrom, params.dateTo)) continue;
    eligibleByRel.set(rec.relPath, rec);
  }

  const chunkHits = backend.query({
    entityKind: 'project_chunk',
    ownerId: project.id,
    modelFingerprint: queryEmbed.modelFingerprint,
    queryVector: queryEmbed.vector,
    limit: Math.min(limit * 4, 80),
    dedupeByEntityId: true,
    predicate: (meta) => eligibleByRel.has(meta.entityId),
  });

  if (chunkHits.length === 0) {
    return {
      ...lexical,
      files: lexical.files.slice(0, limit),
      hits: lexical.hits.slice(0, limit),
    };
  }

  // Deduplicate chunk hits per file, retaining the highest-similarity chunk for line provenance.
  const bestChunkByRel = new Map<string, VectorSearchHit>();
  for (const hit of chunkHits) {
    const prev = bestChunkByRel.get(hit.entityId);
    if (!prev || hit.similarity > prev.similarity) {
      bestChunkByRel.set(hit.entityId, hit);
    }
  }
  const vecRankedFiles = [...bestChunkByRel.values()].sort(
    (a, b) => b.similarity - a.similarity || b.updatedAt - a.updatedAt || a.entityId.localeCompare(b.entityId),
  );

  type MergedEntry = {
    fileHit: ProjectSearchFileHit;
    searchHit: ProjectSearchHit;
    mtimeMs: number;
  };

  const lexicalByRel = new Map<string, { fileHit: ProjectSearchFileHit; searchHit: ProjectSearchHit }>();
  const ftsRrfItems: RrfRankedItem<MergedEntry>[] = [];
  for (let i = 0; i < lexical.files.length; i += 1) {
    const fileHit = lexical.files[i]!;
    const searchHit = lexical.hits[i]!;
    lexicalByRel.set(fileHit.relPath, { fileHit, searchHit });
    // Preserve mild domain bonus for exact filename/title matches.
    const exactBonus = fileHit.matchedBy.includes('name') ? 0.004 : fileHit.matchedBy.includes('title') ? 0.002 : 0;
    ftsRrfItems.push({
      id: fileHit.relPath,
      item: { fileHit, searchHit, mtimeMs: fileHit.mtimeMs },
      bonus: exactBonus,
    });
  }

  const vecRrfItems: RrfRankedItem<MergedEntry>[] = [];
  for (const chunk of vecRankedFiles) {
    const rec = eligibleByRel.get(chunk.entityId);
    if (!rec) continue;
    const lex = lexicalByRel.get(rec.relPath);
    if (lex) {
      const mergedMatchedBy = lex.fileHit.matchedBy.includes('semantic')
        ? lex.fileHit.matchedBy
        : ([...lex.fileHit.matchedBy, 'semantic'] as ProjectSearchFileHit['matchedBy']);
      const startLine = lex.fileHit.startLine ?? chunk.startLine;
      const endLine = lex.fileHit.endLine ?? chunk.endLine;
      vecRrfItems.push({
        id: rec.relPath,
        item: {
          fileHit: {
            ...lex.fileHit,
            matchedBy: mergedMatchedBy,
            ...(startLine ? { startLine } : {}),
            ...(endLine ? { endLine } : {}),
          },
          searchHit: {
            ...lex.searchHit,
            ...(startLine ? { startLine } : {}),
            ...(endLine ? { endLine } : {}),
          },
          mtimeMs: rec.mtimeMs,
        },
      });
      continue;
    }

    const name = rec.name ?? basename(rec.relPath);
    const ext = (rec.ext || extname(rec.relPath)).toLowerCase();
    const title = rec.title ?? name;
    const snippet =
      chunk.snippetPreview || (rec.bodyText ? rec.bodyText.replace(/\s+/g, ' ').trim().slice(0, 140) : rec.relPath);
    let page: number | undefined;
    const pageMarker = snippet.match(/\[p\.(\d+)\]/);
    if (pageMarker?.[1]) {
      const parsedPage = Number(pageMarker[1]);
      if (Number.isInteger(parsedPage) && parsedPage > 0) page = parsedPage;
    }

    const fileHit: ProjectSearchFileHit = {
      relPath: rec.relPath,
      name,
      ext,
      title,
      snippet,
      ...(chunk.startLine ? { lineNumber: chunk.startLine, startLine: chunk.startLine } : {}),
      ...(chunk.endLine ? { endLine: chunk.endLine } : {}),
      ...(chunk.startLine ? { matches: [{ lineNumber: chunk.startLine, ...(page ? { page } : {}), snippet }] } : {}),
      ...(page ? { page } : {}),
      ...(rec.sidecarRelPath ? { matchedCompanion: true } : {}),
      mtimeMs: rec.mtimeMs,
      size: rec.size,
      ...(rec.frontmatter ? { frontmatter: rec.frontmatter } : {}),
      matchedBy: ['semantic'],
    };

    const searchHit: ProjectSearchHit = {
      projectId: project.id,
      projectName: project.name,
      relPath: rec.relPath,
      title,
      ext,
      snippet,
      ...(chunk.startLine ? { lineNumber: chunk.startLine, startLine: chunk.startLine } : {}),
      ...(chunk.endLine ? { endLine: chunk.endLine } : {}),
      ...(chunk.startLine ? { matches: [{ lineNumber: chunk.startLine, ...(page ? { page } : {}), snippet }] } : {}),
      ...(page ? { page } : {}),
      ...(rec.sidecarRelPath ? { matchedCompanion: true } : {}),
      ...(rec.mtimeMs ? { mtimeMs: rec.mtimeMs } : {}),
    };

    vecRrfItems.push({
      id: rec.relPath,
      item: { fileHit, searchHit, mtimeMs: rec.mtimeMs },
    });
  }

  const fused = fuseReciprocalRank(ftsRrfItems, vecRrfItems, {
    tieBreak: (a, b) => (b.item as MergedEntry).mtimeMs - (a.item as MergedEntry).mtimeMs || a.id.localeCompare(b.id),
  });

  // Enrich lexical hits that also matched semantically so `matchedBy` & `startLine`/`endLine` reflect both arms.
  const top = fused.slice(0, limit).map((entry) => {
    const bestChunk = bestChunkByRel.get(entry.id);
    const baseFile = entry.item.fileHit;
    const baseHit = entry.item.searchHit;
    const hasSemantic = Boolean(bestChunk);
    const matchedBy =
      hasSemantic && !baseFile.matchedBy.includes('semantic')
        ? ([...baseFile.matchedBy, 'semantic'] as ProjectSearchFileHit['matchedBy'])
        : baseFile.matchedBy;
    const startLine = baseFile.startLine ?? bestChunk?.startLine;
    const endLine = baseFile.endLine ?? bestChunk?.endLine;
    const scaledScore = Math.round(entry.rrfScore * 10_000) / 100;
    return {
      fileHit: {
        ...baseFile,
        matchedBy,
        ...(startLine ? { startLine } : {}),
        ...(endLine ? { endLine } : {}),
      },
      searchHit: {
        ...baseHit,
        score: scaledScore,
        ...(startLine ? { startLine } : {}),
        ...(endLine ? { endLine } : {}),
      },
    };
  });

  return {
    ...lexical,
    files: top.map((item) => item.fileHit),
    hits: top.map((item) => item.searchHit),
  };
}

function linkTargetsFile(
  sourceRelPath: string,
  rawLink: string,
  targetRelPath: string,
  targetAliases?: readonly string[],
): boolean {
  const targetClean = normalizeProjectRelPath(targetRelPath).toLowerCase();
  const targetBase = basename(targetClean);
  const targetStem = targetBase.replace(/\.(md|markdown)$/i, '');
  const cleanLink = rawLink.replace(/\\/g, '/').trim().toLowerCase();
  if (!cleanLink) return false;

  if (cleanLink.startsWith('./') || cleanLink.startsWith('../')) {
    const sourceDir = dirname(sourceRelPath) === '.' ? '' : dirname(sourceRelPath);
    const resolved = posix.normalize(sourceDir ? `${sourceDir}/${cleanLink}` : cleanLink).replace(/^\/+/, '');
    if (resolved === targetClean || `${resolved}.md` === targetClean) return true;
  }

  const normalizedLink = normalizeProjectRelPath(cleanLink);
  if (normalizedLink === targetClean || `${normalizedLink}.md` === targetClean) return true;
  if (normalizedLink === targetBase || normalizedLink === targetStem) return true;
  if (targetAliases?.some((alias) => alias.trim().toLowerCase() === cleanLink)) return true;
  return false;
}

/**
 * Returns all project documents that link to `targetRelPath` via `[[wiki-links]]` or relative links,
 * including Obsidian frontmatter `aliases`, strictly respecting `excludedSubdirs`.
 */
export function listProjectBacklinks(
  store: Store,
  project: ProjectRecord,
  rawTargetRelPath: string,
  options: { excludedSubdirs?: readonly string[]; dataRoot?: string } = {},
): ProjectBacklinkEntry[] {
  const targetRelPath = normalizeProjectRelPath(rawTargetRelPath);
  if (!targetRelPath) return [];
  const excludedSubdirs = options.excludedSubdirs ?? [];
  if (excludedSubdirs.length > 0 && isPathInExcludedSubdir(project.rootPath, targetRelPath, excludedSubdirs)) {
    return [];
  }
  syncProjectIndex(store, project, { dataRoot: options.dataRoot });

  const allRecords = store
    .list<ProjectFileIndexRecord>(STORE_TABLES.project_file_index)
    .filter((rec) => rec.projectId === project.id);
  const targetRec = allRecords.find((rec) => rec.relPath === targetRelPath);
  const targetAliases = targetRec?.aliases;

  const out: ProjectBacklinkEntry[] = [];
  for (const rec of allRecords) {
    if (rec.relPath === targetRelPath) continue;
    if (excludedSubdirs.length > 0 && isPathInExcludedSubdir(project.rootPath, rec.relPath, excludedSubdirs)) continue;
    if (!rec.outboundLinks || rec.outboundLinks.length === 0) continue;
    const hitLink = rec.outboundLinks.find((lnk) => linkTargetsFile(rec.relPath, lnk, targetRelPath, targetAliases));
    if (!hitLink) continue;
    const { snippet } = buildBodySnippetAndLine(rec.bodyText, [hitLink]);
    out.push({
      relPath: rec.relPath,
      name: rec.name ?? basename(rec.relPath),
      title: rec.title ?? basename(rec.relPath),
      ...(snippet ? { snippet } : {}),
      mtimeMs: rec.mtimeMs,
    });
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

function inferFieldType(key: string, values: ProjectFrontmatterValue[]): ProjectPropertyFieldType {
  const k = key.toLowerCase();
  if (k === 'tags' || k === 'tag') return 'tags';
  if (values.some((v) => Array.isArray(v))) return 'tags';
  if (values.every((v) => typeof v === 'boolean')) return 'boolean';
  if (values.every((v) => typeof v === 'number')) return 'number';
  if (values.every((v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v))) return 'date';
  const distinct = new Set(values.map((v) => String(v)));
  if (distinct.size >= 2 && distinct.size <= 8 && values.length >= 2) return 'select';
  return 'text';
}

/**
 * Summarizes all YAML frontmatter properties and tags used across the project for
 * autocomplete suggestions and cross-folder property filtering, respecting `excludedSubdirs`.
 */
export function getProjectPropertiesSummary(
  store: Store,
  project: ProjectRecord,
  options: { excludedSubdirs?: readonly string[]; dataRoot?: string } = {},
): ProjectPropertiesSummary {
  syncProjectIndex(store, project, { dataRoot: options.dataRoot });
  const excludedSubdirs = options.excludedSubdirs ?? [];
  const propValues = new Map<string, ProjectFrontmatterValue[]>();
  const tagCounts = new Map<string, number>();

  const allRecords = store
    .list<ProjectFileIndexRecord>(STORE_TABLES.project_file_index)
    .filter((rec) => rec.projectId === project.id);
  const visibleRecords =
    excludedSubdirs.length > 0
      ? allRecords.filter((rec) => !isPathInExcludedSubdir(project.rootPath, rec.relPath, excludedSubdirs))
      : allRecords;

  for (const rec of visibleRecords) {
    if (rec.frontmatter) {
      for (const [key, val] of Object.entries(rec.frontmatter)) {
        const bucket = propValues.get(key) ?? [];
        bucket.push(val);
        propValues.set(key, bucket);
      }
    }
    const mergedTags = collectAllTagsForRecord(rec.frontmatter, rec.inlineTags);
    for (const tag of mergedTags) {
      tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
    }
  }

  const properties: ProjectPropertySummaryItem[] = [];
  for (const [key, values] of propValues) {
    const sampleSet = new Set<string>();
    for (const v of values) {
      if (Array.isArray(v)) {
        for (const item of v) if (sampleSet.size < 20) sampleSet.add(item);
      } else if (sampleSet.size < 20) {
        sampleSet.add(String(v));
      }
    }
    properties.push({
      key,
      inferredType: inferFieldType(key, values),
      count: values.length,
      sampleValues: [...sampleSet],
    });
  }
  properties.sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));

  const tags = [...tagCounts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));

  return {
    properties,
    tags,
    totalIndexedFiles: visibleRecords.length,
  };
}
