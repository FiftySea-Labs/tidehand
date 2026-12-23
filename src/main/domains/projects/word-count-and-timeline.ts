/**
 * Zero-extra-I/O cross-file word count aggregation & generic Calendar/Timeline
 * index queries for TideHand Projects (`projects-v6`).
 */

import { basename } from 'node:path';
import { HostError, type Store } from '../../../shared/host';
import type {
  ProjectDirectoryPropertySchema,
  ProjectFileEntry,
  ProjectFileIndexRecord,
  ProjectFrontmatterValue,
  ProjectRecord,
  ProjectTimelineAxisKind,
  ProjectTimelineItem,
  ProjectTimelineListResult,
  ProjectWordCountSubdirItem,
  ProjectWordCountSummary,
} from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import { isCompanionNotesPath, isPathInExcludedSubdir, normalizeProjectRelPath } from '../../policy/project-scope';
import { resolveSafeProjectPath } from './files';
import { isCountableTextExt, syncProjectIndex } from './indexer-core';
import { readProjectManifest } from './manifest';

const MAX_TIMELINE_DEPTH = 4;
const MAX_TIMELINE_ITEMS = 500;
const ISO_DATE_RE = /^(\d{4}-\d{2}-\d{2})(?:[T\s].*)?$/;
const FILENAME_ISO_DATE_RE = /\b(\d{4}-\d{2}-\d{2})\b/;
const NARRATIVE_FIELD_NAMES = new Set(['timeline_day', 'chapter', 'arc', 'scene', 'episode']);
const PREFERRED_DATE_FIELD_NAMES = ['date', 'due', 'next_review', 'timeline_day', 'updated', 'created', 'chapter'];

/**
 * Validates that a `YYYY-MM-DD` string represents a real Gregorian calendar date
 * (rejecting impossible dates such as `2026-02-31` or `2026-99-99`).
 */
export function isValidIsoDate(yyyyMmDd: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(yyyyMmDd);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

function validateAndResolveQueryDir(
  project: ProjectRecord,
  rawRelDir: string | undefined,
  excludedSubdirs?: readonly string[],
): string {
  const cleanDir = normalizeProjectRelPath(rawRelDir ?? '');
  if (
    cleanDir &&
    excludedSubdirs &&
    excludedSubdirs.length > 0 &&
    isPathInExcludedSubdir(project.rootPath, cleanDir, excludedSubdirs)
  ) {
    throw new HostError('FILE_NOT_FOUND', { relPath: cleanDir });
  }
  const resolved = resolveSafeProjectPath(project.rootPath, cleanDir, {
    allowEmpty: true,
    mustExist: false,
  });
  if (resolved.relPath && isPathInExcludedSubdir(resolved.realRoot, resolved.absPath, excludedSubdirs)) {
    throw new HostError('FILE_NOT_FOUND', { relPath: resolved.relPath });
  }
  return resolved.relPath;
}

function isUnderRelDir(relPath: string, relDir: string): boolean {
  if (!relDir) return true;
  return relPath.startsWith(`${relDir}/`);
}

function relativeDepthUnder(relPath: string, relDir: string): number {
  const tail = relDir ? relPath.slice(relDir.length + 1) : relPath;
  if (!tail) return 0;
  return tail.split('/').length - 1;
}

function numericField(fm: Record<string, ProjectFrontmatterValue> | undefined, key: string): number | undefined {
  const val = fm?.[key];
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim()) {
    const n = Number(val.trim());
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function listAccessibleIndexedRecords(
  store: Store,
  project: ProjectRecord,
  options: { relDir?: string; excludedSubdirs?: readonly string[]; dataRoot?: string; nowMs?: number },
): ProjectFileIndexRecord[] {
  syncProjectIndex(store, project, {
    force: false,
    nowMs: options.nowMs ?? Date.now(),
    dataRoot: options.dataRoot,
  });
  const cleanDir = normalizeProjectRelPath(options.relDir ?? '');
  const excluded = options.excludedSubdirs;
  const rows: ProjectFileIndexRecord[] = [];
  for (const row of store.list<ProjectFileIndexRecord>(STORE_TABLES.project_file_index)) {
    if (row.projectId !== project.id) continue;
    if (!isUnderRelDir(row.relPath, cleanDir)) continue;
    if (excluded && excluded.length > 0 && isPathInExcludedSubdir(project.rootPath, row.relPath, excluded)) {
      continue;
    }
    rows.push(row);
  }
  return rows;
}

/**
 * Enriches `listProjectDir` entries with O(1) per-file `wordCount` (and recursive directory
 * aggregate `wordCount` excluding `excludedSubdirs`) directly from `project_file_index`.
 */
export function enrichDirEntriesWithWordCount(
  store: Store,
  project: ProjectRecord,
  result: { entries: ProjectFileEntry[]; pinnedEntries: ProjectFileEntry[] },
  excludedSubdirs?: readonly string[],
): void {
  const fileWords = new Map<string, number>();
  const dirPrefixes = result.entries.filter((e) => e.kind === 'dir').map((e) => e.relPath);
  const dirTotals = new Map<string, number>();

  for (const row of store.list<ProjectFileIndexRecord>(STORE_TABLES.project_file_index)) {
    if (row.projectId !== project.id || typeof row.wordCount !== 'number') continue;
    if (
      excludedSubdirs &&
      excludedSubdirs.length > 0 &&
      isPathInExcludedSubdir(project.rootPath, row.relPath, excludedSubdirs)
    ) {
      continue;
    }
    fileWords.set(row.relPath, row.wordCount);
    for (const dirRel of dirPrefixes) {
      if (row.relPath.startsWith(`${dirRel}/`)) {
        dirTotals.set(dirRel, (dirTotals.get(dirRel) ?? 0) + row.wordCount);
      }
    }
  }

  for (const entry of result.entries) {
    if (entry.kind === 'file') {
      const wc = fileWords.get(entry.relPath);
      if (wc !== undefined) entry.wordCount = wc;
    } else {
      const total = dirTotals.get(entry.relPath);
      if (total !== undefined && total > 0) entry.wordCount = total;
    }
  }
  for (const entry of result.pinnedEntries) {
    const wc = fileWords.get(entry.relPath);
    if (wc !== undefined) entry.wordCount = wc;
  }
}

/**
 * Aggregates word counts, character counts, file counts, optional `word_target` totals,
 * and immediate subdirectory rollups strictly from `project_file_index`.
 */
export function getProjectWordCountSummary(
  store: Store,
  project: ProjectRecord,
  options: { relDir?: string; excludedSubdirs?: readonly string[]; dataRoot?: string; nowMs?: number } = {},
): ProjectWordCountSummary {
  const cleanDir = validateAndResolveQueryDir(project, options.relDir, options.excludedSubdirs);
  const rows = listAccessibleIndexedRecords(store, project, { ...options, relDir: cleanDir });

  let totalWords = 0;
  let totalChars = 0;
  let fileCount = 0;
  let targetWordsTotal = 0;
  let hasTarget = false;

  const subdirMap = new Map<string, { words: number; fileCount: number; targetWords: number; hasTarget: boolean }>();

  for (const row of rows) {
    if (!isCountableTextExt(row.ext) && typeof row.wordCount !== 'number') continue;
    if (isCompanionNotesPath(row.name ?? basename(row.relPath))) continue;
    const words = typeof row.wordCount === 'number' ? row.wordCount : 0;
    const chars = typeof row.charCount === 'number' ? row.charCount : 0;
    const target = numericField(row.frontmatter, 'word_target');

    totalWords += words;
    totalChars += chars;
    fileCount += 1;
    if (target !== undefined && target > 0) {
      targetWordsTotal += target;
      hasTarget = true;
    }

    const tail = cleanDir ? row.relPath.slice(cleanDir.length + 1) : row.relPath;
    const slashIdx = tail.indexOf('/');
    if (slashIdx > 0) {
      const immediateSub = cleanDir ? `${cleanDir}/${tail.slice(0, slashIdx)}` : tail.slice(0, slashIdx);
      const bucket = subdirMap.get(immediateSub) ?? { words: 0, fileCount: 0, targetWords: 0, hasTarget: false };
      bucket.words += words;
      bucket.fileCount += 1;
      if (target !== undefined && target > 0) {
        bucket.targetWords += target;
        bucket.hasTarget = true;
      }
      subdirMap.set(immediateSub, bucket);
    }
  }

  const bySubdir: ProjectWordCountSubdirItem[] = [...subdirMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
    .map(([relDir, stats]) => ({
      relDir,
      words: stats.words,
      fileCount: stats.fileCount,
      ...(stats.hasTarget ? { targetWords: stats.targetWords } : {}),
    }));

  return {
    relDir: cleanDir,
    totalWords,
    totalChars,
    fileCount,
    ...(hasTarget ? { targetWords: targetWordsTotal } : {}),
    bySubdir,
  };
}

function resolveSchemaForDir(
  schemas: Record<string, ProjectDirectoryPropertySchema> | undefined,
  relDir: string,
): ProjectDirectoryPropertySchema | undefined {
  if (!schemas) return undefined;
  const clean = normalizeProjectRelPath(relDir);
  if (schemas[clean]) return schemas[clean];
  // Match longest directory prefix when navigating inside nested subfolders (e.g. `01-Daily/2026`).
  let best: ProjectDirectoryPropertySchema | undefined;
  let bestLen = -1;
  for (const [key, schema] of Object.entries(schemas)) {
    const cleanKey = normalizeProjectRelPath(key);
    if (!cleanKey) continue;
    if ((clean === cleanKey || clean.startsWith(`${cleanKey}/`)) && cleanKey.length > bestLen) {
      best = schema;
      bestLen = cleanKey.length;
    }
  }
  return best;
}

function extractValueForField(row: ProjectFileIndexRecord, field: string): string | undefined {
  if (field === 'filename_date') {
    const m = (row.name ?? basename(row.relPath)).match(FILENAME_ISO_DATE_RE);
    return m?.[1] && isValidIsoDate(m[1]) ? m[1] : undefined;
  }
  const raw = row.frontmatter?.[field];
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim();
    const iso = trimmed.match(ISO_DATE_RE);
    if (iso?.[1]) {
      return isValidIsoDate(iso[1]) ? iso[1] : undefined;
    }
    return trimmed;
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return String(raw);
  }
  // Fallback for `date` field: check filename YYYY-MM-DD so nested daily notes without frontmatter still appear.
  if (field === 'date') {
    const m = (row.name ?? basename(row.relPath)).match(FILENAME_ISO_DATE_RE);
    if (m?.[1] && isValidIsoDate(m[1])) return m[1];
  }
  return undefined;
}

/**
 * Generic index-backed Calendar / Timeline folder query (`projects.files.listTimeline`).
 * Traverses nested folders (depth `<= 4`, max `500` items), auto-infers the best date or
 * narrative axis field without hardcoding folder names, and enforces `excludedSubdirs`.
 */
export function listProjectTimeline(
  store: Store,
  project: ProjectRecord,
  options: {
    relDir?: string;
    dateField?: string;
    dateFrom?: string;
    dateTo?: string;
    limit?: number;
    excludedSubdirs?: readonly string[];
    dataRoot?: string;
    nowMs?: number;
  } = {},
): ProjectTimelineListResult {
  const cleanDir = validateAndResolveQueryDir(project, options.relDir, options.excludedSubdirs);
  const limit = Math.max(1, Math.min(options.limit ?? MAX_TIMELINE_ITEMS, MAX_TIMELINE_ITEMS));
  const manifest = readProjectManifest(project.rootPath).data;
  const schema = resolveSchemaForDir(manifest?.propertySchemas, cleanDir);

  const allRows = listAccessibleIndexedRecords(store, project, {
    relDir: cleanDir,
    excludedSubdirs: options.excludedSubdirs,
    dataRoot: options.dataRoot,
    nowMs: options.nowMs,
  }).filter((row) => {
    if (!isCountableTextExt(row.ext)) return false;
    if (isCompanionNotesPath(row.name ?? basename(row.relPath))) return false;
    return relativeDepthUnder(row.relPath, cleanDir) <= MAX_TIMELINE_DEPTH;
  });

  // Collect candidate axis fields in deterministic priority order.
  const candidateSet = new Set<string>();
  const addCandidate = (k: string | undefined) => {
    if (k?.trim()) candidateSet.add(k.trim());
  };
  addCandidate(schema?.dateField);
  for (const field of schema?.fields ?? []) {
    if (field.type === 'date' || NARRATIVE_FIELD_NAMES.has(field.key)) {
      addCandidate(field.key);
    }
  }
  const isoFieldHits = new Map<string, number>();
  const narrativeFieldHits = new Map<string, number>();
  let filenameDateHits = 0;

  for (const row of allRows) {
    const fnMatch = (row.name ?? basename(row.relPath)).match(FILENAME_ISO_DATE_RE);
    if (fnMatch?.[1] && isValidIsoDate(fnMatch[1])) {
      filenameDateHits += 1;
    }
    if (!row.frontmatter) continue;
    for (const [k, v] of Object.entries(row.frontmatter)) {
      if (typeof v === 'string') {
        const isoMatch = v.trim().match(ISO_DATE_RE);
        if (isoMatch?.[1]) {
          if (isValidIsoDate(isoMatch[1])) {
            isoFieldHits.set(k, (isoFieldHits.get(k) ?? 0) + 1);
          }
          continue;
        }
      }
      if (NARRATIVE_FIELD_NAMES.has(k) && v !== undefined && String(v).trim() !== '') {
        narrativeFieldHits.set(k, (narrativeFieldHits.get(k) ?? 0) + 1);
      }
    }
  }
  for (const pref of PREFERRED_DATE_FIELD_NAMES) {
    if (isoFieldHits.has(pref) || narrativeFieldHits.has(pref)) addCandidate(pref);
  }
  for (const k of isoFieldHits.keys()) addCandidate(k);
  for (const k of narrativeFieldHits.keys()) addCandidate(k);
  if (filenameDateHits > 0 && !candidateSet.has('date')) {
    addCandidate('filename_date');
  }
  if (candidateSet.size === 0) {
    candidateSet.add('date');
  }

  const availableDateFields = [...candidateSet];
  const inferredDateField =
    options.dateField?.trim() ||
    schema?.dateField ||
    schema?.fields.find((f) => f.type === 'date')?.key ||
    availableDateFields[0] ||
    'date';

  if (!availableDateFields.includes(inferredDateField)) {
    availableDateFields.unshift(inferredDateField);
  }

  let isoCount = 0;
  let nonIsoCount = 0;
  const resolvedItems: ProjectTimelineItem[] = [];

  for (const row of allRows) {
    const resolvedDate = extractValueForField(row, inferredDateField);
    if (resolvedDate) {
      if (isValidIsoDate(resolvedDate)) isoCount += 1;
      else nonIsoCount += 1;
    }
    resolvedItems.push({
      relPath: row.relPath,
      name: row.name ?? basename(row.relPath),
      title: row.title || (row.name ?? basename(row.relPath)).replace(/\.(md|markdown|txt)$/i, ''),
      ext: row.ext,
      mtimeMs: row.mtimeMs,
      size: row.size,
      ...(typeof row.wordCount === 'number' ? { wordCount: row.wordCount } : {}),
      ...(row.frontmatter ? { frontmatter: row.frontmatter } : {}),
      ...(resolvedDate ? { resolvedDate } : {}),
      dateFieldUsed: inferredDateField,
    });
  }

  const schemaDeclaresDate = schema?.fields.some((f) => f.key === inferredDateField && f.type === 'date');
  const axisKind: ProjectTimelineAxisKind =
    NARRATIVE_FIELD_NAMES.has(inferredDateField) || (!schemaDeclaresDate && nonIsoCount > isoCount && nonIsoCount > 0)
      ? 'narrative'
      : 'iso_date';

  const from = options.dateFrom?.trim();
  const to = options.dateTo?.trim();
  const hasDateBounds = Boolean(from || to);
  let filtered = resolvedItems;
  if (axisKind === 'iso_date' && hasDateBounds) {
    filtered = resolvedItems.filter((item) => {
      // Retain undated items so Month Calendar views can surface them in the Undated section below the grid.
      if (!item.resolvedDate || !isValidIsoDate(item.resolvedDate)) return true;
      if (from && item.resolvedDate < from) return false;
      if (to && item.resolvedDate > to) return false;
      return true;
    });
  }

  if (axisKind === 'iso_date') {
    filtered.sort((a, b) => {
      const aValid = Boolean(a.resolvedDate && isValidIsoDate(a.resolvedDate));
      const bValid = Boolean(b.resolvedDate && isValidIsoDate(b.resolvedDate));
      if (aValid && bValid) {
        // Bounded ranges (e.g. Month Grid) sort ascending; unbounded timelines sort newest-first so >500-item vaults surface recent notes.
        const cmp = hasDateBounds
          ? a.resolvedDate!.localeCompare(b.resolvedDate!)
          : b.resolvedDate!.localeCompare(a.resolvedDate!);
        if (cmp !== 0) return cmp;
      } else if (aValid) {
        return -1;
      } else if (bValid) {
        return 1;
      }
      return b.mtimeMs - a.mtimeMs || a.relPath.localeCompare(b.relPath, undefined, { numeric: true });
    });
  } else {
    filtered.sort((a, b) => {
      const av = numericField(a.frontmatter, 'volume');
      const bv = numericField(b.frontmatter, 'volume');
      if (av !== undefined || bv !== undefined) {
        if (av === undefined) return 1;
        if (bv === undefined) return -1;
        if (av !== bv) return av - bv;
      }
      const ac = numericField(a.frontmatter, 'chapter');
      const bc = numericField(b.frontmatter, 'chapter');
      if (ac !== undefined || bc !== undefined) {
        if (ac === undefined) return 1;
        if (bc === undefined) return -1;
        if (ac !== bc) return ac - bc;
      }
      if (a.resolvedDate && b.resolvedDate) {
        const cmp = a.resolvedDate.localeCompare(b.resolvedDate, undefined, { numeric: true, sensitivity: 'base' });
        if (cmp !== 0) return cmp;
      } else if (a.resolvedDate) {
        return -1;
      } else if (b.resolvedDate) {
        return 1;
      }
      return a.relPath.localeCompare(b.relPath, undefined, { numeric: true, sensitivity: 'base' });
    });
  }

  const truncated = filtered.length > limit;
  return {
    relDir: cleanDir,
    inferredDateField,
    availableDateFields,
    axisKind,
    items: truncated ? filtered.slice(0, limit) : filtered,
    truncated,
  };
}
