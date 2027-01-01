/**
 * Host-local sidecar storage for normalized `[0..1]` coordinate PDF highlights & notes.
 *
 * Stored exclusively at `<dataRoot>/projects/<projectId>/parsed/<sha256>/annotations.json`
 * (atomic `0o600` tmp + rename):
 * - Zero writes to the user's project folder (100% compatible with `immutableDirs`).
 * - Content-addressed by PDF SHA-256 so highlights persist transparently across file renames
 *   and directory moves.
 * - Optional `syncToCompanionNotes` idempotently inserts/updates a tagged block in the
 *   sibling `<pdf>.notes.md` file (which is exempted from `immutableDirs`).
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { HostError } from '../../../shared/host';
import {
  PROJECT_PDF_HIGHLIGHT_COLORS,
  type ProjectPdfAnnotation,
  type ProjectPdfHighlightColor,
  type ProjectPdfHighlightRect,
  type ProjectRecord,
} from '../../../shared/projects';
import { companionNotesRelPathFor, isPathInExcludedSubdir, normalizeProjectRelPath } from '../../policy/project-scope';
import { resolveSafeProjectPath } from './files';
import { writeFileAtomicChecked } from './manifest';

export const MAX_PDF_ANNOTATIONS_PER_FILE = 500;
export const MAX_PDF_ANNOTATION_RECTS = 64;
export const MAX_PDF_ANNOTATION_QUOTE_CHARS = 2_000;
export const MAX_PDF_ANNOTATION_NOTE_CHARS = 4_000;
export const MAX_PDF_ANNOTATIONS_JSON_BYTES = 420 * 1024;
const MAX_PDF_HASH_BYTES = 60 * 1024 * 1024;
const MAX_PDF_SHA256_LRU = 32;

const VALID_COLORS = new Set<string>(PROJECT_PDF_HIGHLIGHT_COLORS);
const SAFE_ANNOTATION_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;

// Bounded LRU cache keyed by (absPath, size, mtimeMs) to avoid re-hashing large PDFs on every RPC.
const pdfSha256Lru = new Map<string, string>();

function computePdfSha256Cached(absPath: string, size: number, mtimeMs: number): string {
  const key = `${absPath}\u0000${size}\u0000${mtimeMs}`;
  const cached = pdfSha256Lru.get(key);
  if (cached) {
    pdfSha256Lru.delete(key);
    pdfSha256Lru.set(key, cached);
    return cached;
  }
  const sha256 = createHash('sha256').update(readFileSync(absPath)).digest('hex');
  pdfSha256Lru.set(key, sha256);
  while (pdfSha256Lru.size > MAX_PDF_SHA256_LRU) {
    const oldest = pdfSha256Lru.keys().next().value;
    if (oldest !== undefined) pdfSha256Lru.delete(oldest);
    else break;
  }
  return sha256;
}

interface PersistedPdfAnnotationsFileV1 {
  version: 1;
  sha256: string;
  updatedAt: number;
  annotations: ProjectPdfAnnotation[];
}

export function getPdfAnnotationsSidecarPath(dataRoot: string, projectId: string, sha256: string): string {
  return join(dataRoot, 'projects', projectId, 'parsed', sha256, 'annotations.json');
}

function roundCoord(v: number): number {
  const clamped = Math.max(0, Math.min(1, v));
  return Math.round(clamped * 10_000) / 10_000;
}

export function normalizePdfHighlightRects(raw: unknown): ProjectPdfHighlightRect[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new HostError('INVALID_FIELD', { field: 'rects', reason: 'At least one highlight rect is required.' });
  }
  const out: ProjectPdfHighlightRect[] = [];
  for (const item of raw.slice(0, MAX_PDF_ANNOTATION_RECTS)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const xRaw = Number(obj.x);
    const yRaw = Number(obj.y);
    const wRaw = Number(obj.w);
    const hRaw = Number(obj.h);
    if (![xRaw, yRaw, wRaw, hRaw].every((n) => Number.isFinite(n))) continue;
    const x = roundCoord(xRaw);
    const y = roundCoord(yRaw);
    const w = roundCoord(Math.min(wRaw, 1 - x));
    const h = roundCoord(Math.min(hRaw, 1 - y));
    if (w <= 0 || h <= 0) continue;
    out.push({ x, y, w, h });
  }
  if (out.length === 0) {
    throw new HostError('INVALID_FIELD', { field: 'rects', reason: 'No valid normalized [0..1] rects provided.' });
  }
  return out;
}

function resolvePdfFileAndSha256(
  project: ProjectRecord,
  rawRelPath: string,
  excludedSubdirs?: readonly string[],
): { realRoot: string; relPath: string; absPath: string; sha256: string } {
  if (
    excludedSubdirs &&
    excludedSubdirs.length > 0 &&
    isPathInExcludedSubdir(project.rootPath, rawRelPath, excludedSubdirs)
  ) {
    throw new HostError('FILE_NOT_FOUND', { relPath: normalizeProjectRelPath(rawRelPath) });
  }
  const { realRoot, relPath, absPath } = resolveSafeProjectPath(project.rootPath, rawRelPath, { mustExist: true });
  if (isPathInExcludedSubdir(realRoot, absPath, excludedSubdirs)) {
    throw new HostError('FILE_NOT_FOUND', { relPath });
  }
  if (extname(absPath).toLowerCase() !== '.pdf') {
    throw new HostError('INVALID_FIELD', { field: 'relPath', reason: 'Expected a .pdf file.' });
  }
  const st = statSync(absPath);
  if (!st.isFile()) {
    throw new HostError('INVALID_FIELD', { field: 'relPath', reason: 'Path is not a file.' });
  }
  if (st.size > MAX_PDF_HASH_BYTES) {
    throw new HostError('FILE_TOO_LARGE', { maxBytes: MAX_PDF_HASH_BYTES });
  }
  const sha256 = computePdfSha256Cached(absPath, st.size, st.mtimeMs);
  return { realRoot, relPath, absPath, sha256 };
}

function readAnnotationsSidecar(filePath: string, sha256: string): ProjectPdfAnnotation[] {
  if (!existsSync(filePath)) return [];
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<PersistedPdfAnnotationsFileV1>;
    if (raw?.version !== 1 || !Array.isArray(raw.annotations)) return [];
    if (raw.sha256 && raw.sha256 !== sha256) return [];
    return raw.annotations.filter(
      (a): a is ProjectPdfAnnotation =>
        Boolean(a) &&
        typeof a.id === 'string' &&
        typeof a.page === 'number' &&
        a.page >= 1 &&
        typeof a.color === 'string' &&
        VALID_COLORS.has(a.color) &&
        Array.isArray(a.rects) &&
        a.rects.length > 0 &&
        typeof a.quote === 'string',
    );
  } catch {
    return [];
  }
}

function writeAnnotationsSidecarAtomic(filePath: string, payload: PersistedPdfAnnotationsFileV1): void {
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  if (Buffer.byteLength(serialized, 'utf8') >= MAX_PDF_ANNOTATIONS_JSON_BYTES) {
    throw new HostError('LIMIT_EXCEEDED', {
      resource: 'pdfAnnotations',
      maxBytes: MAX_PDF_ANNOTATIONS_JSON_BYTES,
      reason: 'PDF annotations sidecar exceeded 420 KiB limit.',
    });
  }
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // Ignore chmod errors on non-POSIX filesystems.
    }
    renameSync(tmpPath, filePath);
    try {
      chmodSync(filePath, 0o600);
    } catch {
      // Ignore chmod errors on non-POSIX filesystems.
    }
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup.
    }
    throw err;
  }
}

function escapeHtmlCommentMarkers(raw: string): string {
  return raw.replaceAll('<!--', '&lt;!--').replaceAll('-->', '--&gt;');
}

function formatCompanionNoteBlock(annotation: ProjectPdfAnnotation): string {
  const startMarker = `<!-- tidehand:hl:${annotation.id} -->`;
  const endMarker = `<!-- /tidehand:hl:${annotation.id} -->`;
  const cleanQuote = escapeHtmlCommentMarkers(
    annotation.quote
      .replace(/\r?\n+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  );
  const lines = [startMarker, `> [p.${annotation.page}] ${cleanQuote}`];
  if (annotation.note?.trim()) {
    lines.push('', escapeHtmlCommentMarkers(annotation.note.trim()));
  }
  lines.push(endMarker);
  return lines.join('\n');
}

function syncAnnotationToCompanionNotes(params: {
  project: ProjectRecord;
  pdfRelPath: string;
  annotation: ProjectPdfAnnotation;
  excludedSubdirs?: readonly string[];
  onBeforeWrite?: (relPath: string) => void;
}): string {
  const companionRel = companionNotesRelPathFor(params.pdfRelPath);
  if (
    params.excludedSubdirs &&
    params.excludedSubdirs.length > 0 &&
    isPathInExcludedSubdir(params.project.rootPath, companionRel, params.excludedSubdirs)
  ) {
    throw new HostError('FORBIDDEN', { reason: 'Companion notes path is excluded.' });
  }
  const resolved = resolveSafeProjectPath(params.project.rootPath, companionRel, { mustExist: false });
  if (isPathInExcludedSubdir(resolved.realRoot, resolved.absPath, params.excludedSubdirs)) {
    throw new HostError('FORBIDDEN', { reason: 'Companion notes path is excluded.' });
  }

  const block = formatCompanionNoteBlock(params.annotation);
  const startMarker = `<!-- tidehand:hl:${params.annotation.id} -->`;
  const endMarker = `<!-- /tidehand:hl:${params.annotation.id} -->`;

  let nextContent: string;
  if (existsSync(resolved.absPath)) {
    const existing = readFileSync(resolved.absPath, 'utf8');
    const startIdx = existing.indexOf(startMarker);
    if (startIdx >= 0) {
      const endIdx = existing.indexOf(endMarker, startIdx + startMarker.length);
      if (endIdx >= 0) {
        nextContent = existing.slice(0, startIdx) + block + existing.slice(endIdx + endMarker.length);
      } else {
        // Legacy or hand-edited block without closing marker: replace through next blank-line separator or EOF.
        const nextPara = existing.indexOf('\n\n', startIdx + startMarker.length);
        const replaceEnd = nextPara >= 0 ? nextPara : existing.length;
        nextContent = existing.slice(0, startIdx) + block + existing.slice(replaceEnd);
      }
    } else {
      const trimmed = existing.trimEnd();
      nextContent = trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
    }
  } else {
    const pdfName = basename(params.pdfRelPath);
    nextContent = `# ${pdfName} — Reading Notes\n\n${block}\n`;
  }

  params.onBeforeWrite?.(resolved.relPath);
  writeFileAtomicChecked(resolved.absPath, nextContent);
  return resolved.relPath;
}

export function listProjectPdfAnnotations(params: {
  dataRoot?: string;
  project: ProjectRecord;
  relPath: string;
  excludedSubdirs?: readonly string[];
}): { relPath: string; sha256: string; annotations: ProjectPdfAnnotation[] } {
  const { relPath, sha256 } = resolvePdfFileAndSha256(params.project, params.relPath, params.excludedSubdirs);
  if (!params.dataRoot) {
    return { relPath, sha256, annotations: [] };
  }
  const sidecarPath = getPdfAnnotationsSidecarPath(params.dataRoot, params.project.id, sha256);
  const annotations = readAnnotationsSidecar(sidecarPath, sha256).sort(
    (a, b) => a.page - b.page || a.createdAt - b.createdAt,
  );
  return { relPath, sha256, annotations };
}

export function upsertProjectPdfAnnotation(params: {
  dataRoot?: string;
  project: ProjectRecord;
  relPath: string;
  annotation: {
    id?: string;
    page: number;
    color?: string;
    rects: unknown;
    quote: string;
    note?: string;
  };
  syncToCompanionNotes?: boolean;
  excludedSubdirs?: readonly string[];
  nowMs?: number;
  onBeforeCompanionWrite?: (relPath: string) => void;
}): {
  relPath: string;
  sha256: string;
  annotation: ProjectPdfAnnotation;
  annotations: ProjectPdfAnnotation[];
  syncedCompanionRelPath?: string;
} {
  if (!params.dataRoot) {
    throw new HostError('STORAGE_UNAVAILABLE', { reason: 'Host dataRoot is required for PDF annotations.' });
  }
  const { relPath, sha256 } = resolvePdfFileAndSha256(params.project, params.relPath, params.excludedSubdirs);
  const page = Math.floor(Number(params.annotation.page));
  if (!Number.isFinite(page) || page < 1 || page > 100_000) {
    throw new HostError('INVALID_FIELD', { field: 'page', reason: 'Page must be a positive integer.' });
  }
  const rawColor = (params.annotation.color ?? 'amber').trim().toLowerCase();
  if (!VALID_COLORS.has(rawColor)) {
    throw new HostError('INVALID_FIELD', {
      field: 'color',
      reason: `Color must be one of: ${PROJECT_PDF_HIGHLIGHT_COLORS.join(', ')}.`,
    });
  }
  const color = rawColor as ProjectPdfHighlightColor;
  const rects = normalizePdfHighlightRects(params.annotation.rects);
  const quote = String(params.annotation.quote ?? '')
    .replace(/\0/g, '')
    .trim()
    .slice(0, MAX_PDF_ANNOTATION_QUOTE_CHARS);
  if (!quote) {
    throw new HostError('INVALID_FIELD', { field: 'quote', reason: 'Quote text is required.' });
  }
  const noteRaw =
    typeof params.annotation.note === 'string'
      ? params.annotation.note.replace(/\0/g, '').trim().slice(0, MAX_PDF_ANNOTATION_NOTE_CHARS)
      : undefined;

  const sidecarPath = getPdfAnnotationsSidecarPath(params.dataRoot, params.project.id, sha256);
  const existing = readAnnotationsSidecar(sidecarPath, sha256);
  const now = params.nowMs ?? Date.now();

  let id = typeof params.annotation.id === 'string' ? params.annotation.id.trim() : '';
  if (id && !SAFE_ANNOTATION_ID_RE.test(id)) {
    throw new HostError('INVALID_FIELD', { field: 'id', reason: 'Invalid annotation ID format.' });
  }
  if (!id) {
    id = `hl_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  }

  const existingIdx = existing.findIndex((item) => item.id === id);
  if (existingIdx < 0 && existing.length >= MAX_PDF_ANNOTATIONS_PER_FILE) {
    throw new HostError('LIMIT_EXCEEDED', {
      resource: 'pdfAnnotations',
      limit: MAX_PDF_ANNOTATIONS_PER_FILE,
    });
  }

  const nextItem: ProjectPdfAnnotation = {
    id,
    page,
    color,
    rects,
    quote,
    ...(noteRaw ? { note: noteRaw } : {}),
    createdAt: existingIdx >= 0 ? existing[existingIdx]!.createdAt : now,
    updatedAt: now,
  };

  const nextList = [...existing];
  if (existingIdx >= 0) {
    nextList[existingIdx] = nextItem;
  } else {
    nextList.push(nextItem);
  }
  nextList.sort((a, b) => a.page - b.page || a.createdAt - b.createdAt);

  writeAnnotationsSidecarAtomic(sidecarPath, {
    version: 1,
    sha256,
    updatedAt: now,
    annotations: nextList,
  });

  let syncedCompanionRelPath: string | undefined;
  if (params.syncToCompanionNotes) {
    syncedCompanionRelPath = syncAnnotationToCompanionNotes({
      project: params.project,
      pdfRelPath: relPath,
      annotation: nextItem,
      excludedSubdirs: params.excludedSubdirs,
      onBeforeWrite: params.onBeforeCompanionWrite,
    });
  }

  return {
    relPath,
    sha256,
    annotation: nextItem,
    annotations: nextList,
    ...(syncedCompanionRelPath ? { syncedCompanionRelPath } : {}),
  };
}

export function deleteProjectPdfAnnotation(params: {
  dataRoot?: string;
  project: ProjectRecord;
  relPath: string;
  annotationId: string;
  excludedSubdirs?: readonly string[];
  nowMs?: number;
}): { relPath: string; sha256: string; deleted: boolean; annotations: ProjectPdfAnnotation[] } {
  if (!params.dataRoot) {
    throw new HostError('STORAGE_UNAVAILABLE', { reason: 'Host dataRoot is required for PDF annotations.' });
  }
  const { relPath, sha256 } = resolvePdfFileAndSha256(params.project, params.relPath, params.excludedSubdirs);
  const id = params.annotationId.trim();
  if (!id || !SAFE_ANNOTATION_ID_RE.test(id)) {
    throw new HostError('INVALID_FIELD', { field: 'annotationId' });
  }
  const sidecarPath = getPdfAnnotationsSidecarPath(params.dataRoot, params.project.id, sha256);
  const existing = readAnnotationsSidecar(sidecarPath, sha256);
  const nextList = existing.filter((item) => item.id !== id);
  const deleted = nextList.length !== existing.length;
  if (deleted) {
    writeAnnotationsSidecarAtomic(sidecarPath, {
      version: 1,
      sha256,
      updatedAt: params.nowMs ?? Date.now(),
      annotations: nextList,
    });
  }
  return { relPath, sha256, deleted, annotations: nextList };
}

const SAFE_SHA256_DIR_RE = /^[a-f0-9]{64}$/i;

function parsedAnnotationsRoot(dataRoot: string, projectId: string): string {
  return join(dataRoot, 'projects', projectId, 'parsed');
}

/** Counts PDF files that have at least one persisted highlight/note sidecar under `projectId`. */
export function countProjectPdfAnnotationFiles(dataRoot: string | undefined, projectId: string): number {
  if (!dataRoot || !projectId) return 0;
  const parsedRoot = parsedAnnotationsRoot(dataRoot, projectId);
  if (!existsSync(parsedRoot)) return 0;
  let count = 0;
  try {
    for (const entry of readdirSync(parsedRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !SAFE_SHA256_DIR_RE.test(entry.name)) continue;
      const sidecarPath = join(parsedRoot, entry.name, 'annotations.json');
      if (readAnnotationsSidecar(sidecarPath, entry.name).length > 0) count += 1;
    }
  } catch {
    return count;
  }
  return count;
}

/**
 * Migrates host-local PDF annotation sidecars from removed project IDs into a newly imported project ID.
 * Merges by annotation ID if the target already has entries for the same PDF SHA-256 and cleans up moved files.
 */
export function rebindProjectPdfAnnotations(
  dataRoot: string | undefined,
  oldProjectIds: readonly string[],
  newProjectId: string,
  nowMs = Date.now(),
): number {
  if (!dataRoot || !newProjectId || oldProjectIds.length === 0) return 0;
  let migratedFiles = 0;
  for (const oldId of oldProjectIds) {
    if (!oldId || oldId === newProjectId) continue;
    const oldRoot = parsedAnnotationsRoot(dataRoot, oldId);
    if (!existsSync(oldRoot)) continue;
    try {
      for (const entry of readdirSync(oldRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || !SAFE_SHA256_DIR_RE.test(entry.name)) continue;
        const sha256 = entry.name;
        const srcPath = join(oldRoot, sha256, 'annotations.json');
        const incoming = readAnnotationsSidecar(srcPath, sha256);
        if (incoming.length === 0) continue;
        const dstPath = getPdfAnnotationsSidecarPath(dataRoot, newProjectId, sha256);
        const existing = readAnnotationsSidecar(dstPath, sha256);
        const mergedById = new Map<string, ProjectPdfAnnotation>();
        for (const item of existing) mergedById.set(item.id, item);
        for (const item of incoming) {
          if (!mergedById.has(item.id)) mergedById.set(item.id, item);
        }
        const merged = [...mergedById.values()].slice(0, MAX_PDF_ANNOTATIONS_PER_FILE);
        writeAnnotationsSidecarAtomic(dstPath, {
          version: 1,
          sha256,
          updatedAt: nowMs,
          annotations: merged,
        });
        migratedFiles += 1;
        try {
          unlinkSync(srcPath);
          rmdirSync(join(oldRoot, sha256));
        } catch {
          // Best-effort cleanup; parsed dir may also hold cached text sidecars.
        }
      }
      try {
        rmdirSync(oldRoot);
      } catch {
        // Non-empty directory; leave untouched.
      }
    } catch {
      // Ignore unreadable legacy sidecar roots without failing project import.
    }
  }
  return migratedFiles;
}
