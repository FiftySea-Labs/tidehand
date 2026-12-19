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
  ProjectSearchResult,
} from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import { isPathInExcludedSubdir, normalizeProjectRelPath } from '../../policy/project-scope';
import { extractMatchedPageFromText, matchesSearchKinds, readPdfParsedSidecar, syncProjectIndex } from './indexer-core';
import { listProjectConversations } from './lifecycle';

function parseProjectSearchQuery(rawQuery: string): {
  text: string;
  properties: Record<string, string>;
  dirPrefix?: string;
  ext?: string;
} {
  const properties: Record<string, string> = {};
  let dirPrefix: string | undefined;
  let ext: string | undefined;
  const freeTerms: string[] = [];

  const tokens = rawQuery.trim().match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
  for (const rawTok of tokens) {
    const tok = rawTok.replace(/^"|"$/g, '');
    if (tok.startsWith('#') && tok.length > 1) {
      properties.tag = tok.slice(1);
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
      if (k === 'in' || k === 'dir' || k === 'path') {
        dirPrefix = normalizeProjectRelPath(v);
      } else if (k === 'ext' || k === 'type') {
        ext = v.startsWith('.') ? v.toLowerCase() : `.${v.toLowerCase()}`;
      } else {
        properties[k] = v;
      }
      continue;
    }
    freeTerms.push(tok);
  }

  return { text: freeTerms.join(' ').trim(), properties, dirPrefix, ext };
}

function matchesPropertyFilters(
  fm: Record<string, ProjectFrontmatterValue> | undefined,
  filters: Record<string, string>,
): boolean {
  const entries = Object.entries(filters);
  if (entries.length === 0) return true;
  if (!fm) return false;
  const lowerMap = new Map<string, ProjectFrontmatterValue>();
  for (const [k, v] of Object.entries(fm)) {
    lowerMap.set(k.toLowerCase(), v);
  }
  for (const [filterKey, expected] of entries) {
    const needle = expected.toLowerCase();
    if (filterKey === 'tag' || filterKey === 'tags') {
      const rawTags = lowerMap.get('tags') ?? lowerMap.get('tag');
      if (!rawTags) return false;
      const list = Array.isArray(rawTags) ? rawTags : [String(rawTags)];
      if (!list.some((t) => t.toLowerCase().includes(needle))) return false;
      continue;
    }
    const val = lowerMap.get(filterKey);
    if (val === undefined) return false;
    if (Array.isArray(val)) {
      if (!val.some((v) => v.toLowerCase().includes(needle))) return false;
    } else if (!String(val).toLowerCase().includes(needle)) {
      return false;
    }
  }
  return true;
}

function buildBodySnippetAndLine(
  bodyText: string | undefined,
  needle: string,
): { snippet: string; lineNumber?: number } {
  if (!bodyText) return { snippet: '' };
  if (!needle) {
    const first = bodyText.replace(/\s+/g, ' ').trim();
    return { snippet: first.length > 140 ? `${first.slice(0, 139)}…` : first, lineNumber: 1 };
  }
  const lower = bodyText.toLowerCase();
  const idx = lower.indexOf(needle.toLowerCase());
  if (idx < 0) {
    const first = bodyText.replace(/\s+/g, ' ').trim();
    return { snippet: first.length > 140 ? `${first.slice(0, 139)}…` : first };
  }
  const lineNumber = bodyText.slice(0, idx).split('\n').length;
  const start = Math.max(0, idx - 42);
  const end = Math.min(bodyText.length, idx + needle.length + 96);
  const slice = bodyText.slice(start, end).replace(/\s+/g, ' ').trim();
  return {
    snippet: `${start > 0 ? '…' : ''}${slice}${end < bodyText.length ? '…' : ''}`,
    lineNumber,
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

export interface SearchProjectParams {
  query?: string;
  limit?: number;
  dirPrefix?: string;
  ext?: string;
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
  const parsed = parseProjectSearchQuery(rawQuery);
  const effectiveDir = params.dirPrefix ? normalizeProjectRelPath(params.dirPrefix) : parsed.dirPrefix;
  const effectiveExt = params.ext
    ? params.ext.startsWith('.')
      ? params.ext.toLowerCase()
      : `.${params.ext.toLowerCase()}`
    : parsed.ext;
  const effectiveProps: Record<string, string> = {
    ...parsed.properties,
    ...(params.properties ?? {}),
  };
  const limit = Math.max(1, Math.min(100, Math.floor(params.limit ?? 30)));
  const excludedSubdirs = params.excludedSubdirs ?? [];

  const allRecords = store
    .list<ProjectFileIndexRecord>(STORE_TABLES.project_file_index)
    .filter((rec) => rec.projectId === project.id);

  const visibleRecords =
    excludedSubdirs.length > 0
      ? allRecords.filter((rec) => !isPathInExcludedSubdir(project.rootPath, rec.relPath, excludedSubdirs))
      : allRecords;

  if (!rawQuery && !effectiveDir && !effectiveExt && Object.keys(effectiveProps).length === 0) {
    return {
      query: '',
      files: [],
      hits: [],
      conversations: [],
      totalIndexedFiles: visibleRecords.length,
      indexedCount: visibleRecords.length,
      parsedFilters: { text: '', properties: {} },
    };
  }

  // Consult host-local `project_files_fts` (covers 1-2 char CJK + 3+ char trigram + PDF sidecar pages + companion notes).
  const ftsByRel = new Map<string, ProjectFileFtsHit>();
  if (parsed.text) {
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
      // Fallback to records_fts / in-record matching below.
    }
  }

  // Also consult `records_fts` when free text >= 3 chars.
  let recordFtsMatchedIds: Set<string> | undefined;
  if (parsed.text && Array.from(parsed.text).length >= 3 && store.search) {
    try {
      const ftsRows = store.search<ProjectFileIndexRecord>(STORE_TABLES.project_file_index, project.id, parsed.text);
      recordFtsMatchedIds = new Set(ftsRows.map((r) => r.id));
    } catch {
      recordFtsMatchedIds = undefined;
    }
  }

  const lowerText = parsed.text.toLowerCase();
  const scored: Array<{ score: number; fileHit: ProjectSearchFileHit; searchHit: ProjectSearchHit }> = [];

  for (const rec of visibleRecords) {
    if (effectiveDir && rec.relPath !== effectiveDir && !rec.relPath.startsWith(`${effectiveDir}/`)) continue;
    const ext = (rec.ext || extname(rec.relPath)).toLowerCase();
    if (effectiveExt && ext !== effectiveExt) continue;
    if (!matchesSearchKinds(ext, params.kinds)) continue;
    if (!matchesPropertyFilters(rec.frontmatter, effectiveProps)) continue;

    const name = rec.name ?? basename(rec.relPath);
    const title = rec.title ?? name;
    const ftsHit = ftsByRel.get(rec.relPath);
    const matchedBy: ProjectSearchFileHit['matchedBy'] = [];
    let score = 0;

    if (!lowerText) {
      score = 10;
      if (Object.keys(effectiveProps).length > 0) matchedBy.push('frontmatter');
    } else {
      const nameLower = name.toLowerCase();
      const relLower = rec.relPath.toLowerCase();
      const titleLower = title.toLowerCase();
      const fmLower = (rec.frontmatterTokens ?? '').toLowerCase();
      const bodyLower = (rec.bodyText ?? '').toLowerCase();

      if (nameLower === lowerText) {
        score += 120;
        matchedBy.push('name');
      } else if (nameLower.includes(lowerText) || relLower.includes(lowerText)) {
        score += 80;
        matchedBy.push('name');
      }
      if (titleLower.includes(lowerText)) {
        score += 70;
        matchedBy.push('title');
      }
      if (fmLower.includes(lowerText)) {
        score += 55;
        matchedBy.push('frontmatter');
      }
      if (ftsHit || recordFtsMatchedIds?.has(rec.id) || bodyLower.includes(lowerText)) {
        score += 45;
        matchedBy.push('body');
      }
      if (score === 0 && (matchesPinyin(name, parsed.text) || matchesPinyin(title, parsed.text))) {
        score += 45;
        matchedBy.push('pinyin');
      }
      if (score === 0) continue;
    }

    let page: number | undefined;
    if (ext === '.pdf' && parsed.text && rec.sha256) {
      const sidecar = readPdfParsedSidecar(params.dataRoot, project.id, rec.sha256);
      if (sidecar?.pages) {
        const joined = sidecar.pages.map((p) => `--- [p.${p.page}] ---\n${p.text}`).join('\n\n');
        page = extractMatchedPageFromText(joined, parsed.text);
      }
    }
    if (!page && ftsHit?.snippet) {
      const pageMarker = ftsHit.snippet.match(/\[p\.(\d+)\]/);
      if (pageMarker?.[1]) {
        const parsedPage = Number(pageMarker[1]);
        if (Number.isInteger(parsedPage) && parsedPage > 0) page = parsedPage;
      }
    }
    if (!page && parsed.text && rec.bodyText) {
      page = extractMatchedPageFromText(rec.bodyText, parsed.text);
    }

    const { snippet: bodySnippet, lineNumber } = buildBodySnippetAndLine(rec.bodyText, parsed.text);
    const resolvedSnippet =
      (ftsHit?.snippet && (!parsed.text || ftsHit.snippet.toLowerCase().includes(lowerText))
        ? ftsHit.snippet
        : bodySnippet) ||
      ftsHit?.snippet ||
      (rec.frontmatterTokens ? rec.frontmatterTokens.slice(0, 120) : rec.relPath);

    const fileHit: ProjectSearchFileHit = {
      relPath: rec.relPath,
      name,
      ext,
      title,
      snippet: resolvedSnippet,
      ...(lineNumber ? { lineNumber } : {}),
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
      ...(page ? { page } : {}),
      ...(rec.sidecarRelPath ? { matchedCompanion: true } : {}),
      ...(rec.mtimeMs ? { mtimeMs: rec.mtimeMs } : {}),
    };

    scored.push({ score, fileHit, searchHit });
  }

  scored.sort(
    (a, b) =>
      b.score - a.score || b.fileHit.mtimeMs - a.fileHit.mtimeMs || a.fileHit.relPath.localeCompare(b.fileHit.relPath),
  );

  const top = scored.slice(0, limit);
  const rawConversations = parsed.text
    ? listProjectConversations(store, project, { query: parsed.text, limit: 12 })
    : [];
  const conversations =
    excludedSubdirs.length > 0
      ? rawConversations.map((conv) => ({
          ...conv,
          referencedRelPaths: conv.referencedRelPaths.filter(
            (rel) => !isPathInExcludedSubdir(project.rootPath, rel, excludedSubdirs),
          ),
        }))
      : rawConversations;

  return {
    query: rawQuery,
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

function linkTargetsFile(sourceRelPath: string, rawLink: string, targetRelPath: string): boolean {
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
  return false;
}

/**
 * Returns all project documents that link to `targetRelPath` via `[[wiki-links]]` or relative links,
 * strictly respecting `excludedSubdirs`.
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

  const out: ProjectBacklinkEntry[] = [];
  for (const rec of store.list<ProjectFileIndexRecord>(STORE_TABLES.project_file_index)) {
    if (rec.projectId !== project.id || rec.relPath === targetRelPath) continue;
    if (excludedSubdirs.length > 0 && isPathInExcludedSubdir(project.rootPath, rec.relPath, excludedSubdirs)) continue;
    if (!rec.outboundLinks || rec.outboundLinks.length === 0) continue;
    const hitLink = rec.outboundLinks.find((lnk) => linkTargetsFile(rec.relPath, lnk, targetRelPath));
    if (!hitLink) continue;
    const { snippet } = buildBodySnippetAndLine(rec.bodyText, hitLink);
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
    if (!rec.frontmatter) continue;
    for (const [key, val] of Object.entries(rec.frontmatter)) {
      const bucket = propValues.get(key) ?? [];
      bucket.push(val);
      propValues.set(key, bucket);
      if (
        (key.toLowerCase() === 'tags' || key.toLowerCase() === 'tag') &&
        (Array.isArray(val) || typeof val === 'string')
      ) {
        const list = Array.isArray(val) ? val : [val];
        for (const t of list) {
          const clean = t.trim();
          if (clean) tagCounts.set(clean, (tagCounts.get(clean) ?? 0) + 1);
        }
      }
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
