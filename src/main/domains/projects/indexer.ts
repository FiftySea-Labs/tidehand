import { existsSync, readdirSync, readFileSync, realpathSync, statSync, type Stats } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, posix, relative, sep } from 'node:path';
import { pinyin } from 'pinyin-pro';
import type { Store } from '../../../shared/host';
import type {
  ProjectBacklinkEntry,
  ProjectFileIndexRecord,
  ProjectFrontmatterValue,
  ProjectPropertiesSummary,
  ProjectPropertyFieldType,
  ProjectPropertySummaryItem,
  ProjectRecord,
  ProjectSearchFileHit,
  ProjectSearchResult,
} from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import { normalizeProjectRelPath } from '../../policy/project-scope';
import {
  isSensitiveCredentialPath,
  isSensitiveWorkspacePath,
  isZeroFloorProtectedPath,
} from '../../policy/sensitive-paths';
import {
  extractFrontmatterSlices,
  extractMarkdownLinks,
  flattenFrontmatterTokens,
  parseMarkdownFrontmatterYaml,
} from './frontmatter';
import { listProjectConversations } from './lifecycle';

const INDEX_IGNORED_DIRS = new Set([
  '.tidehand',
  '.git',
  '.obsidian',
  '.DS_Store',
  'Thumbs.db',
  'node_modules',
  'dist',
  'out',
  '.next',
  '.turbo',
  'coverage',
]);

const TEXT_INDEX_EXTS = new Set([
  '.md',
  '.markdown',
  '.txt',
  '.csv',
  '.tsv',
  '.json',
  '.yaml',
  '.yml',
  '.toml',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.py',
  '.go',
  '.rs',
  '.sql',
  '.sh',
  '.html',
  '.css',
]);

const MAX_INDEXED_FILES = 2000;
const MAX_READ_TEXT_BYTES = 128 * 1024;
const MAX_BODY_INDEX_CHARS = 24 * 1024;
const INDEX_FRESHNESS_MS = 10_000;

const lastSyncedAtByProject = new Map<string, number>();

export function invalidateProjectIndexCache(projectId: string): void {
  lastSyncedAtByProject.delete(projectId);
}

function indexRecordId(projectId: string, relPath: string): string {
  return `${projectId}:${relPath}`;
}

function isWithinRoot(realRoot: string, candidate: string): boolean {
  const rel = relative(realRoot, candidate);
  return rel === '' || (!isAbsolute(rel) && !rel.startsWith('..') && !rel.startsWith(`..${sep}`));
}

function hasBlockedSegment(relPath: string): boolean {
  return relPath
    .split('/')
    .filter(Boolean)
    .some((s) => {
      const lower = s.toLowerCase();
      return lower === '.tidehand' || lower === '.git' || s.startsWith('.');
    });
}

function extractTitleFromContent(
  content: string,
  fm: Record<string, ProjectFrontmatterValue> | undefined,
  name: string,
): string {
  if (typeof fm?.title === 'string' && fm.title.trim()) return fm.title.trim();
  const { body } = extractFrontmatterSlices(content);
  const heading = body.match(/^#\s+(.+)$/m);
  if (heading?.[1]) return heading[1].trim();
  return name.replace(/\.(md|markdown)$/i, '');
}

function buildFileIndexRecord(
  projectId: string,
  realRoot: string,
  relPath: string,
  absPath: string,
  st: Stats,
  nowMs: number,
): ProjectFileIndexRecord {
  const name = basename(relPath);
  const ext = extname(name).toLowerCase();
  let title = name.replace(/\.[^.]+$/, '') || name;
  let frontmatter: Record<string, ProjectFrontmatterValue> | undefined;
  let frontmatterTokens: string | undefined;
  let outboundLinks: string[] | undefined;
  let bodyText: string | undefined;

  if (TEXT_INDEX_EXTS.has(ext) && st.size <= 2 * 1024 * 1024) {
    try {
      const rawBuf = readFileSync(absPath);
      const rawText = rawBuf.subarray(0, MAX_READ_TEXT_BYTES).toString('utf8');
      if (ext === '.md' || ext === '.markdown') {
        frontmatter = parseMarkdownFrontmatterYaml(rawText);
        title = extractTitleFromContent(rawText, frontmatter, name);
        frontmatterTokens = flattenFrontmatterTokens(frontmatter) || undefined;
        const links = extractMarkdownLinks(rawText);
        if (links.length > 0) outboundLinks = links;
        const { body } = extractFrontmatterSlices(rawText);
        bodyText = body.slice(0, MAX_BODY_INDEX_CHARS);
      } else {
        bodyText = rawText.slice(0, MAX_BODY_INDEX_CHARS);
      }
    } catch {
      // Best-effort text extraction for search indexing.
    }
  }

  let sidecarRelPath: string | undefined;
  if (ext === '.pdf') {
    const candidate = `${relPath.slice(0, -4)}.notes.md`;
    if (existsSync(join(realRoot, candidate))) {
      sidecarRelPath = candidate;
    }
  }

  return {
    id: indexRecordId(projectId, relPath),
    projectId,
    relPath,
    name,
    mtimeMs: st.mtimeMs,
    size: st.size,
    ext,
    title,
    ...(frontmatter ? { frontmatter } : {}),
    ...(frontmatterTokens ? { frontmatterTokens } : {}),
    ...(outboundLinks ? { outboundLinks } : {}),
    ...(bodyText ? { bodyText } : {}),
    ...(sidecarRelPath ? { sidecarRelPath } : {}),
    updatedAt: nowMs,
  };
}

/**
 * Incrementally synchronizes `project_file_index` in local SQLite for a project directory.
 * Only files whose `mtimeMs` or `size` changed are re-read from disk.
 */
export function syncProjectIndex(
  store: Store,
  project: ProjectRecord,
  options: { force?: boolean; nowMs?: number } = {},
): { indexedCount: number; updatedCount: number; removedCount: number } {
  const nowMs = options.nowMs ?? Date.now();
  const prevSync = lastSyncedAtByProject.get(project.id);
  const existingMap = new Map<string, ProjectFileIndexRecord>();
  for (const rec of store.list<ProjectFileIndexRecord>(STORE_TABLES.project_file_index)) {
    if (rec.projectId === project.id) {
      existingMap.set(rec.relPath, rec);
    }
  }

  if (!options.force && prevSync && nowMs - prevSync < INDEX_FRESHNESS_MS && existingMap.size > 0) {
    return { indexedCount: existingMap.size, updatedCount: 0, removedCount: 0 };
  }

  if (!existsSync(project.rootPath)) {
    return { indexedCount: existingMap.size, updatedCount: 0, removedCount: 0 };
  }

  let realRoot: string;
  try {
    realRoot = realpathSync(project.rootPath);
  } catch {
    return { indexedCount: existingMap.size, updatedCount: 0, removedCount: 0 };
  }

  const seenPaths = new Set<string>();
  const visitedDirs = new Set<string>([realRoot]);
  const toUpsert: ProjectFileIndexRecord[] = [];

  const walk = (absDir: string, relDir: string) => {
    if (seenPaths.size >= MAX_INDEXED_FILES) return;
    let dirents;
    try {
      dirents = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      if (seenPaths.size >= MAX_INDEXED_FILES) break;
      const name = d.name;
      if (INDEX_IGNORED_DIRS.has(name) || name.startsWith('.')) continue;
      if (d.isSymbolicLink()) continue;
      const childAbs = join(absDir, name);
      const childRel = relDir ? `${relDir}/${name}` : name;
      if (hasBlockedSegment(childRel) || isSensitiveWorkspacePath(childRel)) continue;

      let realChild: string;
      let st: Stats;
      try {
        realChild = realpathSync(childAbs);
        if (!isWithinRoot(realRoot, realChild)) continue;
        const realRel = relative(realRoot, realChild).split(sep).join('/');
        if (hasBlockedSegment(realRel) || isSensitiveWorkspacePath(realRel)) continue;
        if (isSensitiveCredentialPath(realChild) || isZeroFloorProtectedPath(realChild)) continue;
        st = statSync(realChild);
      } catch {
        continue;
      }

      if (st.isDirectory()) {
        if (visitedDirs.has(realChild)) continue;
        visitedDirs.add(realChild);
        walk(realChild, childRel);
      } else if (st.isFile()) {
        seenPaths.add(childRel);
        const existing = existingMap.get(childRel);
        if (!options.force && existing && existing.mtimeMs === st.mtimeMs && existing.size === st.size) {
          continue;
        }
        toUpsert.push(buildFileIndexRecord(project.id, realRoot, childRel, realChild, st, nowMs));
      }
    }
  };

  walk(realRoot, '');

  const toRemove: string[] = [];
  for (const [relPath, rec] of existingMap) {
    if (!seenPaths.has(relPath)) {
      toRemove.push(rec.id);
    }
  }

  if (toUpsert.length > 0 || toRemove.length > 0) {
    store.transaction(() => {
      for (const rec of toUpsert) {
        store.put(STORE_TABLES.project_file_index, rec);
      }
      for (const id of toRemove) {
        store.remove(STORE_TABLES.project_file_index, id);
      }
    });
  }

  lastSyncedAtByProject.set(project.id, nowMs);
  return {
    indexedCount: seenPaths.size,
    updatedCount: toUpsert.length,
    removedCount: toRemove.length,
  };
}

/**
 * O(1) incremental index update for a single project file right after mutation.
 */
export function indexSingleProjectFile(
  store: Store,
  project: ProjectRecord,
  rawRelPath: string,
  nowMs = Date.now(),
): void {
  const relPath = normalizeProjectRelPath(rawRelPath);
  if (!relPath || hasBlockedSegment(relPath) || isSensitiveWorkspacePath(relPath)) return;
  try {
    const realRoot = realpathSync(project.rootPath);
    const absPath = join(realRoot, relPath);
    if (!existsSync(absPath)) {
      store.remove(STORE_TABLES.project_file_index, indexRecordId(project.id, relPath));
      return;
    }
    const realTarget = realpathSync(absPath);
    if (!isWithinRoot(realRoot, realTarget)) return;
    if (isSensitiveCredentialPath(realTarget) || isZeroFloorProtectedPath(realTarget)) return;
    const st = statSync(realTarget);
    if (!st.isFile()) return;
    const rec = buildFileIndexRecord(project.id, realRoot, relPath, realTarget, st, nowMs);
    store.put(STORE_TABLES.project_file_index, rec);
  } catch {
    // Non-fatal index sync error.
  }
}

export function removeSingleProjectFileIndex(store: Store, projectId: string, rawRelPath: string): void {
  const relPath = normalizeProjectRelPath(rawRelPath);
  if (!relPath) return;
  store.remove(STORE_TABLES.project_file_index, indexRecordId(projectId, relPath));
  // Also clear nested children when a directory was removed or moved.
  const prefix = `${relPath}/`;
  for (const rec of store.list<ProjectFileIndexRecord>(STORE_TABLES.project_file_index)) {
    if (rec.projectId === projectId && rec.relPath.startsWith(prefix)) {
      store.remove(STORE_TABLES.project_file_index, rec.id);
    }
  }
}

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

/**
 * Unified full-project search across filenames, titles, Markdown/CSV/code bodies, YAML frontmatter
 * attributes (`tag:AI`, `status:tracking`, `in:02-Targets`, `ext:pdf`), pinyin, and project conversations.
 */
export function searchProject(
  store: Store,
  project: ProjectRecord,
  params: {
    query?: string;
    limit?: number;
    dirPrefix?: string;
    ext?: string;
    properties?: Record<string, string>;
  } = {},
): ProjectSearchResult {
  const syncRes = syncProjectIndex(store, project);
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
  const limit = Math.max(1, Math.min(100, params.limit ?? 30));

  const allRecords = store
    .list<ProjectFileIndexRecord>(STORE_TABLES.project_file_index)
    .filter((rec) => rec.projectId === project.id);

  // Use SQLite FTS5 as fast candidate pre-filter when free text >= 3 chars and not pure ASCII pinyin.
  let ftsMatchedIds: Set<string> | undefined;
  if (parsed.text && Array.from(parsed.text).length >= 3 && store.search) {
    try {
      const ftsRows = store.search<ProjectFileIndexRecord>(STORE_TABLES.project_file_index, project.id, parsed.text);
      ftsMatchedIds = new Set(ftsRows.map((r) => r.id));
    } catch {
      ftsMatchedIds = undefined;
    }
  }

  const lowerText = parsed.text.toLowerCase();
  const scored: Array<{ score: number; hit: ProjectSearchFileHit }> = [];

  for (const rec of allRecords) {
    if (effectiveDir && rec.relPath !== effectiveDir && !rec.relPath.startsWith(`${effectiveDir}/`)) continue;
    if (effectiveExt && rec.ext !== effectiveExt) continue;
    if (!matchesPropertyFilters(rec.frontmatter, effectiveProps)) continue;

    const name = rec.name ?? basename(rec.relPath);
    const title = rec.title ?? name;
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
      if (ftsMatchedIds?.has(rec.id) || bodyLower.includes(lowerText)) {
        score += 40;
        matchedBy.push('body');
      }
      if (score === 0 && (matchesPinyin(name, parsed.text) || matchesPinyin(title, parsed.text))) {
        score += 45;
        matchedBy.push('pinyin');
      }
      if (score === 0) continue;
    }

    const { snippet, lineNumber } = buildBodySnippetAndLine(rec.bodyText, parsed.text);
    scored.push({
      score,
      hit: {
        relPath: rec.relPath,
        name,
        ext: rec.ext,
        title,
        snippet: snippet || (rec.frontmatterTokens ? rec.frontmatterTokens.slice(0, 120) : rec.relPath),
        ...(lineNumber ? { lineNumber } : {}),
        mtimeMs: rec.mtimeMs,
        size: rec.size,
        ...(rec.frontmatter ? { frontmatter: rec.frontmatter } : {}),
        matchedBy,
      },
    });
  }

  scored.sort(
    (a, b) => b.score - a.score || b.hit.mtimeMs - a.hit.mtimeMs || a.hit.relPath.localeCompare(b.hit.relPath),
  );

  const conversations = parsed.text ? listProjectConversations(store, project, { query: parsed.text, limit: 12 }) : [];

  return {
    query: rawQuery,
    files: scored.slice(0, limit).map((s) => s.hit),
    conversations,
    totalIndexedFiles: syncRes.indexedCount,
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

  // Direct relative path resolution from source file directory.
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
 * Returns all project documents that link to `targetRelPath` via `[[wiki-links]]` or relative links.
 */
export function listProjectBacklinks(
  store: Store,
  project: ProjectRecord,
  rawTargetRelPath: string,
): ProjectBacklinkEntry[] {
  syncProjectIndex(store, project);
  const targetRelPath = normalizeProjectRelPath(rawTargetRelPath);
  if (!targetRelPath) return [];

  const out: ProjectBacklinkEntry[] = [];
  for (const rec of store.list<ProjectFileIndexRecord>(STORE_TABLES.project_file_index)) {
    if (rec.projectId !== project.id || rec.relPath === targetRelPath) continue;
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
 * autocomplete suggestions and cross-folder property filtering.
 */
export function getProjectPropertiesSummary(store: Store, project: ProjectRecord): ProjectPropertiesSummary {
  const syncRes = syncProjectIndex(store, project);
  const propValues = new Map<string, ProjectFrontmatterValue[]>();
  const tagCounts = new Map<string, number>();

  for (const rec of store.list<ProjectFileIndexRecord>(STORE_TABLES.project_file_index)) {
    if (rec.projectId !== project.id || !rec.frontmatter) continue;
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
    totalIndexedFiles: syncRes.indexedCount,
  };
}
