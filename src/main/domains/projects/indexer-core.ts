import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
  type Dirent,
} from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path';
import { computeMarkdownDocumentStats } from '@tidehand/composer-kit';
import {
  DEFAULT_FILE_FORMAT_REGISTRY,
  isBinaryProbeBuffer,
  NON_TEXT_FALLBACK_EXTS,
} from '../../../shared/file-formats';
import type { Store } from '../../../shared/host';
import {
  PROJECT_METADATA_DIR,
  type ProjectFileFtsEntry,
  type ProjectFileIndexRecord,
  type ProjectFrontmatterValue,
  type ProjectPdfParsedSidecar,
  type ProjectRecord,
  type ProjectSearchKind,
} from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import { companionNotesRelPathFor, isCompanionNotesPath, normalizeProjectRelPath } from '../../policy/project-scope';
import {
  isSensitiveCredentialPath,
  isSensitiveWorkspacePath,
  isZeroFloorProtectedPath,
} from '../../policy/sensitive-paths';
import { MAX_EPUB_READ_BYTES, parseEpubDocument, renderEpubBookToIndexText } from '../epub-reader';
import {
  MAX_OFFICE_READ_BYTES,
  parseDocxDocument,
  parsePptxPresentation,
  renderDocxBlocksToMarkdown,
  renderPptxSlidesToIndexText,
} from '../office-docs-ooxml-reader';
import { deleteVectorEmbeddingsForEntity, deleteVectorEmbeddingsForEntityPrefix } from '../../storage/vector-store';
import { queryProjectFileIndexByProject } from '../../storage/indexed-queries';
import {
  extractFrontmatterSlices,
  extractMarkdownLinks,
  flattenFrontmatterTokens,
  parseMarkdownFrontmatter,
  parseMarkdownFrontmatterYaml,
} from './frontmatter';
import { extractFrontmatterAliases, extractInlineMarkdownTags, extractMarkdownTasks } from './markdown-extractors';
import { mergePdfSidecarWithOcr, readCachedProjectPdfOcrSidecar, type PdfSidecarPagesV1 } from './pdf-sidecar';
import { DEFAULT_SIDECAR_EXTRACTOR_REGISTRY, getOrExtractFileSidecar } from './sidecar-extractors';

const MAX_TEXT_INDEX_BYTES = 4 * 1024 * 1024;
const MAX_FALLBACK_PROBE_BYTES = 512 * 1024;
const MAX_PDF_SIDECAR_SOURCE_BYTES = 30 * 1024 * 1024;
const MAX_CSV_INDEX_ROWS = 200;
const MAX_FTS_BODY_CHARS = 4 * 1024 * 1024;
const MAX_RECORD_BODY_CHARS = 24 * 1024;
const MAX_FILES_PER_PROJECT_SCAN = 4_000;
const INDEX_FRESHNESS_MS = 10_000;
const OFFICE_INDEX_EXTS = new Set(['.docx', '.pptx']);
const COUNTABLE_TEXT_EXTS = new Set(['.md', '.markdown', '.txt']);
const CURRENT_MD_INDEX_SCHEMA_REV = 3;

export function isCountableTextExt(ext: string): boolean {
  return COUNTABLE_TEXT_EXTS.has(ext.toLowerCase());
}

const IGNORED_SCAN_DIRS = new Set([
  PROJECT_METADATA_DIR,
  '.git',
  '.obsidian',
  '.worktree',
  '.DS_Store',
  'Thumbs.db',
  'node_modules',
  'dist',
  'out',
  '.vite',
  '.next',
  '.turbo',
  'coverage',
]);

function isIndexableCodeExt(ext: string): boolean {
  const desc = DEFAULT_FILE_FORMAT_REGISTRY.resolve(ext);
  if (!desc) return false;
  return desc.indexableText && (desc.strategy === 'code_text' || desc.strategy === 'html');
}

const MEDIA_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.avif',
  '.heic',
  '.mp4',
  '.mov',
  '.webm',
  '.m4v',
  '.mp3',
  '.wav',
  '.m4a',
  '.ogg',
  '.flac',
  '.aac',
]);

const SHEET_EXTS = new Set(['.csv', '.tsv', '.xlsx', '.xls']);

const syncCacheByStore = new WeakMap<Store, Map<string, { syncedAt: number; indexedCount: number; epoch: number }>>();
const invalidationEpochByProject = new Map<string, number>();

export function getProjectIndexInvalidationEpoch(_store: Store, projectId: string): number {
  return invalidationEpochByProject.get(projectId) ?? 0;
}

export function invalidateProjectIndexCache(projectId: string): void {
  invalidationEpochByProject.set(projectId, (invalidationEpochByProject.get(projectId) ?? 0) + 1);
}

export function markProjectIndexSynced(
  projectId: string,
  nowMs: number,
  store?: Store,
  indexedCount?: number,
  expectedEpoch?: number,
): void {
  if (!store || typeof indexedCount !== 'number') return;
  const epoch = invalidationEpochByProject.get(projectId) ?? 0;
  if (expectedEpoch !== undefined && epoch !== expectedEpoch) return;
  let perProject = syncCacheByStore.get(store);
  if (!perProject) {
    perProject = new Map();
    syncCacheByStore.set(store, perProject);
  }
  perProject.set(projectId, { syncedAt: nowMs, indexedCount, epoch });
}

export function indexRecordId(projectId: string, relPath: string): string {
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
    .some((seg) => {
      const lower = seg.toLowerCase();
      return lower === PROJECT_METADATA_DIR || lower === '.git' || seg.startsWith('.');
    });
}

function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function flattenFrontmatterForFts(fm: Record<string, ProjectFrontmatterValue> | undefined): string {
  if (!fm) return '';
  const parts: string[] = [];
  for (const [k, v] of Object.entries(fm)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) {
      parts.push(`${k}: ${v.map((item) => String(item)).join(' ')}`);
    } else {
      parts.push(`${k}: ${String(v)}`);
    }
  }
  return parts.join('\n');
}

function extractTitle(
  content: string,
  fm: Record<string, ProjectFrontmatterValue> | undefined,
  fileName: string,
): string {
  if (typeof fm?.title === 'string' && fm.title.trim()) return fm.title.trim();
  const { body } = extractFrontmatterSlices(content);
  const heading = body.match(/^#\s+(.+)$/m);
  if (heading?.[1]?.trim()) return heading[1].trim();
  return fileName.replace(/\.(md|markdown|txt)$/i, '');
}

function sliceCsvHead(content: string, maxRows = MAX_CSV_INDEX_ROWS): string {
  const lines = content.split(/\r?\n/);
  return lines.slice(0, maxRows + 1).join('\n');
}

/**
 * Canonical host-local path for parsed PDF sidecars (`pages.json`).
 * Strictly stored inside host `dataRoot` — never inside user project folders.
 */
export function getPdfParsedSidecarPath(dataRoot: string, projectId: string, sha256: string): string {
  return join(dataRoot, 'projects', projectId, 'parsed', sha256, 'pages.json');
}

export function readPdfParsedSidecar(
  dataRoot: string | undefined,
  projectId: string,
  sha256: string,
): (ProjectPdfParsedSidecar & { ocrUpdatedAt?: number }) | undefined {
  if (!dataRoot || !sha256) return undefined;
  const sidecarPath = getPdfParsedSidecarPath(dataRoot, projectId, sha256);
  const ocrSidecar = readCachedProjectPdfOcrSidecar(dataRoot, projectId, sha256);
  let base: ProjectPdfParsedSidecar | undefined;
  if (existsSync(sidecarPath)) {
    try {
      const raw = readFileSync(sidecarPath, 'utf8');
      const parsed = JSON.parse(raw) as ProjectPdfParsedSidecar;
      if (parsed && typeof parsed === 'object') base = parsed;
    } catch {
      base = undefined;
    }
  }
  if (!base && !ocrSidecar) return undefined;
  if (!ocrSidecar) return base;
  if (base && Array.isArray(base.pages)) {
    const asV1: PdfSidecarPagesV1 = {
      version: 1,
      sha256,
      pageCount: base.pageCount ?? base.pages.length,
      outline: [],
      pages: base.pages.map((p) => ({ page: p.page, text: p.text, charCount: p.text.length })),
      engine: 'builtin',
      truncated: false,
      extractedAt: 0,
    };
    const merged = mergePdfSidecarWithOcr(asV1, ocrSidecar);
    return {
      pageCount: merged.pageCount,
      pages: merged.pages.map((p) => ({ page: p.page, text: p.text })),
      ocrUpdatedAt: ocrSidecar.updatedAt,
    };
  }
  const ocrPages = Object.values(ocrSidecar.pages)
    .filter((p) => p && typeof p.page === 'number' && typeof p.text === 'string' && p.text.trim())
    .sort((a, b) => a.page - b.page)
    .map((p) => ({ page: p.page, text: p.text }));
  return {
    pageCount: ocrPages.length > 0 ? Math.max(...ocrPages.map((p) => p.page)) : 0,
    pages: ocrPages,
    ocrUpdatedAt: ocrSidecar.updatedAt,
  };
}

export function matchesSearchKinds(ext: string, kinds?: readonly ProjectSearchKind[]): boolean {
  if (!kinds || kinds.length === 0 || kinds.includes('all')) return true;
  const lower = ext.toLowerCase();
  for (const kind of kinds) {
    if (kind === 'md' && (lower === '.md' || lower === '.markdown' || lower === '.txt')) return true;
    if (kind === 'pdf' && lower === '.pdf') return true;
    if (kind === 'media' && MEDIA_EXTS.has(lower)) return true;
    if (kind === 'sheet' && SHEET_EXTS.has(lower)) return true;
    if (kind === 'code' && isIndexableCodeExt(lower)) return true;
  }
  return false;
}

export function extractMatchedPageFromText(bodyText: string, query: string): number | undefined {
  const idx = bodyText.toLowerCase().indexOf(query.toLowerCase());
  if (idx < 0) return undefined;
  const before = bodyText.slice(0, idx);
  const matches = [...before.matchAll(/--- \[p\.(\d+)\] ---/g)];
  if (matches.length === 0) return undefined;
  const last = matches[matches.length - 1];
  const page = Number(last?.[1]);
  return Number.isInteger(page) && page > 0 ? page : undefined;
}

export function listProjectFileRelPaths(realRoot: string): string[] {
  const out: string[] = [];
  const visitedDirs = new Set<string>([realRoot]);
  const stack: Array<{ absDir: string; relDir: string }> = [{ absDir: realRoot, relDir: '' }];
  while (stack.length > 0 && out.length < MAX_FILES_PER_PROJECT_SCAN) {
    const current = stack.pop()!;
    let dirents: Dirent[];
    try {
      dirents = readdirSync(current.absDir, { withFileTypes: true, encoding: 'utf8' });
    } catch {
      continue;
    }
    for (const dirent of dirents) {
      const name = dirent.name;
      if (IGNORED_SCAN_DIRS.has(name) || name.startsWith('.')) continue;
      if (dirent.isSymbolicLink()) continue;
      const childAbs = join(current.absDir, name);
      const childRel = current.relDir ? `${current.relDir}/${name}` : name;
      if (hasBlockedSegment(childRel) || isSensitiveWorkspacePath(childRel)) continue;
      if (dirent.isDirectory()) {
        try {
          const realChild = realpathSync(childAbs);
          if (!isWithinRoot(realRoot, realChild) || visitedDirs.has(realChild)) continue;
          visitedDirs.add(realChild);
          stack.push({ absDir: realChild, relDir: childRel });
        } catch {
          // Skip unreadable or broken symlink directories during indexing.
        }
      } else if (dirent.isFile()) {
        out.push(childRel);
        if (out.length >= MAX_FILES_PER_PROJECT_SCAN) break;
      }
    }
  }
  return out;
}

export function expandCompanionParentRelPaths(realRoot: string, relPaths: readonly string[]): Set<string> {
  const expanded = new Set<string>();
  for (const raw of relPaths) {
    const clean = normalizeProjectRelPath(raw);
    if (!clean) continue;
    expanded.add(clean);
    if (isCompanionNotesPath(clean)) {
      const stemPath = clean.slice(0, -'.notes.md'.length);
      const parentDir = stemPath.includes('/') ? stemPath.slice(0, stemPath.lastIndexOf('/')) : '';
      const stemName = stemPath.includes('/') ? stemPath.slice(stemPath.lastIndexOf('/') + 1) : stemPath;
      const dirAbs = parentDir ? join(realRoot, parentDir) : realRoot;
      if (existsSync(dirAbs)) {
        try {
          for (const entryName of readdirSync(dirAbs)) {
            if (isCompanionNotesPath(entryName)) continue;
            const ext = extname(entryName);
            const entryStem = ext ? entryName.slice(0, -ext.length) : entryName;
            if (entryStem === stemName) {
              expanded.add(parentDir ? `${parentDir}/${entryName}` : entryName);
            }
          }
        } catch {
          // Best effort.
        }
      }
    }
  }
  return expanded;
}

function getEpubParsedSidecarPath(dataRoot: string, projectId: string, sha256: string): string {
  return join(dataRoot, 'projects', projectId, 'sidecars', `${sha256}.epub.json`);
}

function getOrExtractEpubIndexPayload(params: {
  dataRoot?: string;
  projectId: string;
  realFile: string;
  sha256: string;
}): { title?: string; text?: string; chapterCount?: number } | undefined {
  const { dataRoot, projectId, realFile, sha256 } = params;
  const cachePath = dataRoot ? getEpubParsedSidecarPath(dataRoot, projectId, sha256) : undefined;
  if (cachePath && existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(readFileSync(cachePath, 'utf8')) as {
        version?: number;
        title?: string;
        text?: string;
        chapterCount?: number;
      };
      if (parsed?.version === 1 && typeof parsed.text === 'string') {
        return { title: parsed.title, text: parsed.text, chapterCount: parsed.chapterCount };
      }
    } catch {
      // Fall through to re-extract.
    }
  }
  try {
    const raw = new Uint8Array(readFileSync(realFile));
    const book = parseEpubDocument(raw);
    let text = renderEpubBookToIndexText(book);
    if (text.length > MAX_FTS_BODY_CHARS) {
      text = text.slice(0, MAX_FTS_BODY_CHARS);
    }
    if (cachePath) {
      try {
        mkdirSync(dirname(cachePath), { recursive: true, mode: 0o700 });
        writeFileSync(
          cachePath,
          JSON.stringify({
            version: 1,
            sha256,
            title: book.title,
            ...(book.author ? { author: book.author } : {}),
            toc: book.toc,
            chapterCount: book.chapters.length,
            text,
          }),
          { mode: 0o600 },
        );
      } catch {
        // Sidecar cache write is best-effort.
      }
    }
    return { title: book.title, text: text || undefined, chapterCount: book.chapters.length };
  } catch {
    return undefined;
  }
}

function getOfficeParsedSidecarPath(dataRoot: string, projectId: string, sha256: string, ext: string): string {
  const kind = ext === '.pptx' ? 'pptx' : 'docx';
  return join(dataRoot, 'projects', projectId, 'sidecars', `${sha256}.office-${kind}.json`);
}

function getOrExtractOfficeIndexText(params: {
  dataRoot?: string;
  projectId: string;
  realFile: string;
  ext: string;
  sha256: string;
}): string | undefined {
  const { dataRoot, projectId, realFile, ext, sha256 } = params;
  const cachePath = dataRoot ? getOfficeParsedSidecarPath(dataRoot, projectId, sha256, ext) : undefined;
  if (cachePath && existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(readFileSync(cachePath, 'utf8')) as { version?: number; text?: string };
      if (parsed?.version === 1 && typeof parsed.text === 'string') {
        return parsed.text;
      }
    } catch {
      // Fall through to re-extract.
    }
  }
  try {
    const raw = new Uint8Array(readFileSync(realFile));
    let text = '';
    if (ext === '.docx') {
      const doc = parseDocxDocument(raw, { includeComments: true, includeTables: true });
      text = renderDocxBlocksToMarkdown(doc.blocks);
    } else if (ext === '.pptx') {
      const pres = parsePptxPresentation(raw, { includeNotes: true });
      text = renderPptxSlidesToIndexText(pres.slides);
    }
    if (text.length > MAX_FTS_BODY_CHARS) {
      text = text.slice(0, MAX_FTS_BODY_CHARS);
    }
    if (cachePath) {
      try {
        mkdirSync(dirname(cachePath), { recursive: true, mode: 0o700 });
        writeFileSync(cachePath, JSON.stringify({ version: 1, sha256, text }), { mode: 0o600 });
      } catch {
        // Sidecar cache write is best-effort; still return extracted text.
      }
    }
    return text || undefined;
  } catch {
    return undefined;
  }
}

export function prepareIndexPayload(
  project: ProjectRecord,
  realRoot: string,
  relPath: string,
  existing: ProjectFileIndexRecord | undefined,
  options: { dataRoot?: string; nowMs: number; force?: boolean },
): {
  action: 'skip' | 'upsert' | 'delete';
  record?: ProjectFileIndexRecord;
  fts?: ProjectFileFtsEntry;
} {
  const cleanRel = normalizeProjectRelPath(relPath);
  if (!cleanRel || hasBlockedSegment(cleanRel) || isSensitiveWorkspacePath(cleanRel)) {
    return { action: 'delete' };
  }
  const absCandidate = join(realRoot, cleanRel);
  if (!existsSync(absCandidate)) return { action: 'delete' };

  let realFile: string;
  let st: ReturnType<typeof statSync>;
  try {
    realFile = realpathSync(absCandidate);
    if (!isWithinRoot(realRoot, realFile)) return { action: 'delete' };
    const realRel = relative(realRoot, realFile).split(sep).join('/');
    if (!realRel || hasBlockedSegment(realRel) || isSensitiveWorkspacePath(realRel)) return { action: 'delete' };
    if (isSensitiveCredentialPath(realFile) || isZeroFloorProtectedPath(realFile)) return { action: 'delete' };
    st = statSync(realFile);
    if (!st.isFile()) return { action: 'delete' };
  } catch {
    return { action: 'delete' };
  }

  const name = basename(cleanRel);
  const ext = extname(name).toLowerCase();
  const isMd = ext === '.md' || ext === '.markdown';
  const isTxt = ext === '.txt';
  const isCsv = ext === '.csv' || ext === '.tsv';
  const isCode = isIndexableCodeExt(ext);
  const isPdf = ext === '.pdf';
  const isEpub = ext === '.epub';
  const isMedia = MEDIA_EXTS.has(ext);
  const isOfficeDoc = OFFICE_INDEX_EXTS.has(ext);
  const canProbeFallbackText =
    !isMd &&
    !isTxt &&
    !isCsv &&
    !isCode &&
    !isPdf &&
    !isEpub &&
    !isMedia &&
    !isOfficeDoc &&
    !SHEET_EXTS.has(ext) &&
    !DEFAULT_FILE_FORMAT_REGISTRY.isViewOnlyExt(ext) &&
    !NON_TEXT_FALLBACK_EXTS.has(ext) &&
    st.size <= MAX_FALLBACK_PROBE_BYTES;

  let companionRel: string | undefined;
  let companionAbs: string | undefined;
  let companionMtimeMs = 0;
  if (!isMd && !isCompanionNotesPath(name)) {
    const candidateCompanion = companionNotesRelPathFor(cleanRel);
    const absComp = join(realRoot, candidateCompanion);
    if (existsSync(absComp)) {
      try {
        const cst = statSync(absComp);
        if (cst.isFile() && cst.size <= MAX_TEXT_INDEX_BYTES) {
          companionRel = candidateCompanion;
          companionAbs = absComp;
          companionMtimeMs = cst.mtimeMs;
        }
      } catch {
        // Ignore unreadable companion notes.
      }
    }
  }

  const hasSidecarExtractor = Boolean(options.dataRoot && DEFAULT_SIDECAR_EXTRACTOR_REGISTRY.findForExt(ext));
  if (isMd || isTxt || isCsv || isCode || canProbeFallbackText) {
    if (st.size > MAX_TEXT_INDEX_BYTES) {
      // Large engineering text files (e.g. >512 KiB .gcode / .kicad_pcb) fall through to Sidecar extraction when available.
      if (!hasSidecarExtractor) {
        return { action: 'delete' };
      }
    } else {
      if (
        !options.force &&
        existing &&
        existing.mtimeMs === st.mtimeMs &&
        existing.size === st.size &&
        !(isCountableTextExt(ext) && existing.wordCount === undefined) &&
        !(isMd && existing.indexSchemaRev !== CURRENT_MD_INDEX_SCHEMA_REV)
      ) {
        return { action: 'skip' };
      }
      const rawBuf = readFileSync(realFile);
      if (canProbeFallbackText && isBinaryProbeBuffer(rawBuf)) {
        return { action: 'delete' };
      }
      const sha256 = sha256Buffer(rawBuf);
      const rawText = rawBuf.toString('utf8').replace(/^\uFEFF/, '');
      const fm = isMd ? (parseMarkdownFrontmatterYaml(rawText) ?? parseMarkdownFrontmatter(rawText)) : undefined;
      const title = isMd ? extractTitle(rawText, fm, name) : name;
      const inlineTags = isMd ? extractInlineMarkdownTags(rawText) : [];
      const aliases = isMd ? extractFrontmatterAliases(fm) : [];
      const tasks = isMd ? extractMarkdownTasks(rawText) : [];
      const extraTagTokens = inlineTags.map((tag) => `tag:${tag} #${tag}`).join(' ');
      const extraAliasTokens = aliases.join(' ');
      const fmTokens =
        [flattenFrontmatterTokens(fm), extraTagTokens, extraAliasTokens].filter(Boolean).join(' ') || undefined;
      const fmBaseText = [flattenFrontmatterForFts(fm), extraTagTokens, extraAliasTokens].filter(Boolean).join('\n');
      const outboundLinks = isMd ? extractMarkdownLinks(rawText) : [];
      const extractedSidecar =
        hasSidecarExtractor && options.dataRoot
          ? getOrExtractFileSidecar({
              dataRoot: options.dataRoot,
              projectId: project.id,
              filePath: realFile,
              nowMs: options.nowMs,
            })
          : undefined;
      let baseBody: string;
      let bodyStartLine = 1;
      if (isMd) {
        const sliced = extractFrontmatterSlices(rawText);
        baseBody = sliced.body;
        const prefixLen = rawText.length - sliced.body.length;
        if (prefixLen > 0) {
          bodyStartLine = rawText.slice(0, prefixLen).split('\n').length;
        }
      } else if (isCsv) {
        baseBody = sliceCsvHead(rawText);
      } else {
        baseBody = rawText;
      }
      // Keep sidecar summary in `frontmatterText` so source body line numbers remain exact.
      const fmFtsText = extractedSidecar?.summaryMarkdown
        ? [fmBaseText, extractedSidecar.summaryMarkdown].filter(Boolean).join('\n\n')
        : fmBaseText;
      const ftsBody = baseBody.length > MAX_FTS_BODY_CHARS ? baseBody.slice(0, MAX_FTS_BODY_CHARS) : baseBody;
      const recordBody = baseBody.length > MAX_RECORD_BODY_CHARS ? baseBody.slice(0, MAX_RECORD_BODY_CHARS) : baseBody;
      const docStats = isCountableTextExt(ext) ? computeMarkdownDocumentStats(baseBody) : undefined;

      const record: ProjectFileIndexRecord = {
        id: indexRecordId(project.id, cleanRel),
        projectId: project.id,
        relPath: cleanRel,
        name,
        mtimeMs: st.mtimeMs,
        size: st.size,
        sha256,
        ext,
        title,
        ...(fm ? { frontmatter: fm } : {}),
        ...(fmTokens ? { frontmatterTokens: fmTokens } : {}),
        ...(inlineTags.length > 0 ? { inlineTags } : {}),
        ...(aliases.length > 0 ? { aliases } : {}),
        ...(tasks.length > 0 ? { tasks } : {}),
        ...(isMd ? { indexSchemaRev: CURRENT_MD_INDEX_SCHEMA_REV, bodyStartLine } : {}),
        ...(outboundLinks.length > 0 ? { outboundLinks } : {}),
        ...(recordBody ? { bodyText: recordBody } : {}),
        ...(docStats ? { wordCount: docStats.words, charCount: docStats.chars } : {}),
        updatedAt: options.nowMs,
      };
      return {
        action: 'upsert',
        record,
        fts: {
          projectId: project.id,
          relPath: cleanRel,
          title,
          frontmatterText: fmFtsText,
          body: ftsBody,
          bodyStartLine,
        },
      };
    }
  }

  if (isPdf || isMedia) {
    let sha256 = existing?.sha256;
    const needHash =
      options.force || !existing || existing.mtimeMs !== st.mtimeMs || existing.size !== st.size || !sha256;
    if (isPdf && st.size <= MAX_PDF_SIDECAR_SOURCE_BYTES && needHash) {
      sha256 = sha256Buffer(readFileSync(realFile));
    }
    const pdfSidecar = isPdf && sha256 ? readPdfParsedSidecar(options.dataRoot, project.id, sha256) : undefined;
    const sidecarPresent = Boolean(pdfSidecar?.pages?.length);
    const pdfOcrUpdatedAt = pdfSidecar?.ocrUpdatedAt;
    const combinedMtime = Math.max(st.mtimeMs, companionMtimeMs, pdfOcrUpdatedAt ?? 0);
    if (
      !options.force &&
      existing &&
      existing.mtimeMs === combinedMtime &&
      existing.size === st.size &&
      existing.sidecarRelPath === companionRel &&
      existing.pageCount === (pdfSidecar?.pageCount ?? pdfSidecar?.pages?.length) &&
      existing.ocrUpdatedAt === pdfOcrUpdatedAt &&
      (!isPdf || Boolean(existing.pageCount) === sidecarPresent)
    ) {
      return { action: 'skip' };
    }

    const bodyParts: string[] = [];
    let fm: Record<string, ProjectFrontmatterValue> | undefined;
    if (companionAbs) {
      try {
        const notesText = readFileSync(companionAbs, 'utf8');
        fm = parseMarkdownFrontmatterYaml(notesText) ?? parseMarkdownFrontmatter(notesText);
        bodyParts.push(extractFrontmatterSlices(notesText).body);
      } catch {
        // Best effort.
      }
    }
    if (pdfSidecar?.pages && pdfSidecar.pages.length > 0) {
      const joinedPages = pdfSidecar.pages
        .filter((p) => typeof p?.page === 'number' && typeof p?.text === 'string' && p.text.trim())
        .map((p) => `--- [p.${p.page}] ---\n${p.text}`)
        .join('\n\n');
      if (joinedPages) bodyParts.push(joinedPages);
    }

    const bodyJoined = bodyParts.join('\n\n');
    const ftsBody = bodyJoined.length > MAX_FTS_BODY_CHARS ? bodyJoined.slice(0, MAX_FTS_BODY_CHARS) : bodyJoined;
    const recordBody =
      bodyJoined.length > MAX_RECORD_BODY_CHARS ? bodyJoined.slice(0, MAX_RECORD_BODY_CHARS) : bodyJoined;
    const fmTokens = flattenFrontmatterTokens(fm) || undefined;
    const fmFtsText = flattenFrontmatterForFts(fm);
    const title = typeof fm?.title === 'string' && fm.title.trim() ? fm.title.trim() : name;
    const pageCount = pdfSidecar?.pageCount ?? pdfSidecar?.pages?.length;

    const record: ProjectFileIndexRecord = {
      id: indexRecordId(project.id, cleanRel),
      projectId: project.id,
      relPath: cleanRel,
      name,
      mtimeMs: combinedMtime,
      size: st.size,
      ...(sha256 ? { sha256 } : {}),
      ext,
      title,
      ...(fm ? { frontmatter: fm } : {}),
      ...(fmTokens ? { frontmatterTokens: fmTokens } : {}),
      ...(recordBody ? { bodyText: recordBody } : {}),
      ...(companionRel ? { sidecarRelPath: companionRel } : {}),
      ...(pageCount ? { pageCount } : {}),
      ...(pdfOcrUpdatedAt !== undefined ? { ocrUpdatedAt: pdfOcrUpdatedAt } : {}),
      updatedAt: options.nowMs,
    };
    return {
      action: 'upsert',
      record,
      fts: { projectId: project.id, relPath: cleanRel, title, frontmatterText: fmFtsText, body: ftsBody },
    };
  }

  if (isEpub) {
    const combinedMtime = Math.max(st.mtimeMs, companionMtimeMs);
    if (
      !options.force &&
      existing &&
      existing.mtimeMs === combinedMtime &&
      existing.size === st.size &&
      existing.sidecarRelPath === companionRel &&
      existing.sha256
    ) {
      return { action: 'skip' };
    }
    let sha256 = existing?.sha256;
    if (
      st.size <= MAX_EPUB_READ_BYTES &&
      (options.force || !existing || existing.mtimeMs !== combinedMtime || existing.size !== st.size || !sha256)
    ) {
      sha256 = sha256Buffer(readFileSync(realFile));
    }
    const bodyParts: string[] = [];
    let fm: Record<string, ProjectFrontmatterValue> | undefined;
    if (companionAbs) {
      try {
        const notesText = readFileSync(companionAbs, 'utf8');
        fm = parseMarkdownFrontmatterYaml(notesText) ?? parseMarkdownFrontmatter(notesText);
        bodyParts.push(extractFrontmatterSlices(notesText).body);
      } catch {
        // Best effort.
      }
    }
    let epubTitle: string | undefined;
    let chapterCount: number | undefined;
    if (sha256 && st.size <= MAX_EPUB_READ_BYTES) {
      const epubPayload = getOrExtractEpubIndexPayload({
        dataRoot: options.dataRoot,
        projectId: project.id,
        realFile,
        sha256,
      });
      if (epubPayload?.title) epubTitle = epubPayload.title;
      if (epubPayload?.chapterCount) chapterCount = epubPayload.chapterCount;
      if (epubPayload?.text) bodyParts.push(epubPayload.text);
    }
    const bodyJoined = bodyParts.join('\n\n');
    const ftsBody = bodyJoined.length > MAX_FTS_BODY_CHARS ? bodyJoined.slice(0, MAX_FTS_BODY_CHARS) : bodyJoined;
    const recordBody =
      bodyJoined.length > MAX_RECORD_BODY_CHARS ? bodyJoined.slice(0, MAX_RECORD_BODY_CHARS) : bodyJoined;
    const fmTokens = flattenFrontmatterTokens(fm) || undefined;
    const fmFtsText = flattenFrontmatterForFts(fm);
    const title =
      typeof fm?.title === 'string' && fm.title.trim()
        ? fm.title.trim()
        : epubTitle || name.replace(/\.[^.]+$/, '') || name;
    const record: ProjectFileIndexRecord = {
      id: indexRecordId(project.id, cleanRel),
      projectId: project.id,
      relPath: cleanRel,
      name,
      mtimeMs: combinedMtime,
      size: st.size,
      ...(sha256 ? { sha256 } : {}),
      ext,
      title,
      ...(fm ? { frontmatter: fm } : {}),
      ...(fmTokens ? { frontmatterTokens: fmTokens } : {}),
      ...(recordBody ? { bodyText: recordBody } : {}),
      ...(companionRel ? { sidecarRelPath: companionRel } : {}),
      ...(chapterCount ? { pageCount: chapterCount } : {}),
      updatedAt: options.nowMs,
    };
    return {
      action: 'upsert',
      record,
      fts: { projectId: project.id, relPath: cleanRel, title, frontmatterText: fmFtsText, body: ftsBody },
    };
  }

  if (isOfficeDoc) {
    const combinedMtime = Math.max(st.mtimeMs, companionMtimeMs);
    if (
      !options.force &&
      existing &&
      existing.mtimeMs === combinedMtime &&
      existing.size === st.size &&
      existing.sidecarRelPath === companionRel &&
      existing.sha256
    ) {
      return { action: 'skip' };
    }
    let sha256 = existing?.sha256;
    if (
      st.size <= MAX_OFFICE_READ_BYTES &&
      (options.force || !existing || existing.mtimeMs !== combinedMtime || existing.size !== st.size || !sha256)
    ) {
      sha256 = sha256Buffer(readFileSync(realFile));
    }
    const bodyParts: string[] = [];
    let fm: Record<string, ProjectFrontmatterValue> | undefined;
    if (companionAbs) {
      try {
        const notesText = readFileSync(companionAbs, 'utf8');
        fm = parseMarkdownFrontmatterYaml(notesText) ?? parseMarkdownFrontmatter(notesText);
        bodyParts.push(extractFrontmatterSlices(notesText).body);
      } catch {
        // Best effort.
      }
    }
    if (sha256 && st.size <= MAX_OFFICE_READ_BYTES) {
      const officeText = getOrExtractOfficeIndexText({
        dataRoot: options.dataRoot,
        projectId: project.id,
        realFile,
        ext,
        sha256,
      });
      if (officeText) bodyParts.push(officeText);
    }
    const bodyJoined = bodyParts.join('\n\n');
    const ftsBody = bodyJoined.length > MAX_FTS_BODY_CHARS ? bodyJoined.slice(0, MAX_FTS_BODY_CHARS) : bodyJoined;
    const recordBody =
      bodyJoined.length > MAX_RECORD_BODY_CHARS ? bodyJoined.slice(0, MAX_RECORD_BODY_CHARS) : bodyJoined;
    const fmTokens = flattenFrontmatterTokens(fm) || undefined;
    const fmFtsText = flattenFrontmatterForFts(fm);
    const title =
      typeof fm?.title === 'string' && fm.title.trim() ? fm.title.trim() : name.replace(/\.[^.]+$/, '') || name;
    const record: ProjectFileIndexRecord = {
      id: indexRecordId(project.id, cleanRel),
      projectId: project.id,
      relPath: cleanRel,
      name,
      mtimeMs: combinedMtime,
      size: st.size,
      ...(sha256 ? { sha256 } : {}),
      ext,
      title,
      ...(fm ? { frontmatter: fm } : {}),
      ...(fmTokens ? { frontmatterTokens: fmTokens } : {}),
      ...(recordBody ? { bodyText: recordBody } : {}),
      ...(companionRel ? { sidecarRelPath: companionRel } : {}),
      updatedAt: options.nowMs,
    };
    return {
      action: 'upsert',
      record,
      fts: { projectId: project.id, relPath: cleanRel, title, frontmatterText: fmFtsText, body: ftsBody },
    };
  }

  if (!options.force && existing && existing.mtimeMs === st.mtimeMs && existing.size === st.size) {
    return { action: 'skip' };
  }
  const title = name.replace(/\.[^.]+$/, '') || name;
  const extractedSidecar = options.dataRoot
    ? getOrExtractFileSidecar({
        dataRoot: options.dataRoot,
        projectId: project.id,
        filePath: realFile,
        nowMs: options.nowMs,
      })
    : undefined;
  const sidecarBody = extractedSidecar?.summaryMarkdown;
  const record: ProjectFileIndexRecord = {
    id: indexRecordId(project.id, cleanRel),
    projectId: project.id,
    relPath: cleanRel,
    name,
    mtimeMs: st.mtimeMs,
    size: st.size,
    ...(extractedSidecar?.fileSha256 ? { sha256: extractedSidecar.fileSha256 } : {}),
    ext,
    title,
    ...(sidecarBody ? { bodyText: sidecarBody.slice(0, MAX_RECORD_BODY_CHARS) } : {}),
    updatedAt: options.nowMs,
  };
  return {
    action: 'upsert',
    record,
    fts: {
      projectId: project.id,
      relPath: cleanRel,
      title,
      frontmatterText: '',
      body: sidecarBody ? sidecarBody.slice(0, MAX_FTS_BODY_CHARS) : '',
    },
  };
}

/**
 * Incrementally synchronizes both `project_file_index` and `project_files_fts` in local SQLite
 * for a project directory. Only files whose `mtimeMs`, `size`, or sidecar changed are re-read.
 */
export function syncProjectIndex(
  store: Store,
  project: ProjectRecord,
  options: { force?: boolean; nowMs?: number; dataRoot?: string } = {},
): { indexedCount: number; updatedCount: number; removedCount: number } {
  const nowMs = options.nowMs ?? Date.now();
  const currentEpoch = invalidationEpochByProject.get(project.id) ?? 0;
  const cachedSync = syncCacheByStore.get(store)?.get(project.id);
  if (
    !options.force &&
    cachedSync &&
    cachedSync.epoch === currentEpoch &&
    nowMs - cachedSync.syncedAt < INDEX_FRESHNESS_MS &&
    cachedSync.indexedCount > 0
  ) {
    return { indexedCount: cachedSync.indexedCount, updatedCount: 0, removedCount: 0 };
  }

  const existingMap = new Map<string, ProjectFileIndexRecord>();
  for (const rec of queryProjectFileIndexByProject<ProjectFileIndexRecord>(store, project.id)) {
    existingMap.set(rec.relPath, rec);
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

  const diskRelPaths = listProjectFileRelPaths(realRoot);
  const diskSet = new Set(diskRelPaths);
  const toUpsert: Array<{ record: ProjectFileIndexRecord; fts: ProjectFileFtsEntry }> = [];
  const toDelete: Array<{ projectId: string; relPath: string }> = [];

  for (const rel of diskRelPaths) {
    const existing = existingMap.get(rel);
    const outcome = prepareIndexPayload(project, realRoot, rel, existing, {
      dataRoot: options.dataRoot,
      nowMs,
      force: options.force,
    });
    if (outcome.action === 'upsert' && outcome.record && outcome.fts) {
      toUpsert.push({ record: outcome.record, fts: outcome.fts });
    } else if (outcome.action === 'delete' && existing) {
      toDelete.push({ projectId: project.id, relPath: rel });
    }
  }

  for (const rel of existingMap.keys()) {
    if (!diskSet.has(rel)) {
      toDelete.push({ projectId: project.id, relPath: rel });
    }
  }

  if (toUpsert.length > 0 || toDelete.length > 0) {
    store.transaction(() => {
      for (const item of toUpsert) {
        store.put<ProjectFileIndexRecord>(STORE_TABLES.project_file_index, item.record);
        store.upsertProjectFileFts?.(item.fts);
      }
      for (const del of toDelete) {
        store.remove(STORE_TABLES.project_file_index, indexRecordId(del.projectId, del.relPath));
        store.deleteProjectFileFts?.(del.projectId, del.relPath);
        deleteVectorEmbeddingsForEntity(store, 'project_chunk', del.projectId, del.relPath);
      }
    });
  }

  markProjectIndexSynced(project.id, nowMs, store, diskRelPaths.length);
  return {
    indexedCount: diskRelPaths.length,
    updatedCount: toUpsert.length,
    removedCount: toDelete.length,
  };
}

/**
 * O(1) incremental index update for a single project file right after mutation.
 * Also refreshes parent assets when a companion `*.notes.md` file changes.
 */
export function indexSingleProjectFile(
  store: Store,
  project: ProjectRecord,
  rawRelPath: string,
  nowMs = Date.now(),
  dataRoot?: string,
): void {
  const relPath = normalizeProjectRelPath(rawRelPath);
  if (!relPath || hasBlockedSegment(relPath) || isSensitiveWorkspacePath(relPath)) return;
  try {
    const realRoot = realpathSync(project.rootPath);
    const targets = expandCompanionParentRelPaths(realRoot, [relPath]);
    store.transaction(() => {
      for (const rel of targets) {
        const existing = store.get<ProjectFileIndexRecord>(
          STORE_TABLES.project_file_index,
          indexRecordId(project.id, rel),
        );
        const outcome = prepareIndexPayload(project, realRoot, rel, existing, { dataRoot, nowMs });
        if (outcome.action === 'upsert' && outcome.record && outcome.fts) {
          store.put<ProjectFileIndexRecord>(STORE_TABLES.project_file_index, outcome.record);
          store.upsertProjectFileFts?.(outcome.fts);
        } else if (outcome.action === 'delete' && existing) {
          store.remove(STORE_TABLES.project_file_index, indexRecordId(project.id, rel));
          store.deleteProjectFileFts?.(project.id, rel);
          deleteVectorEmbeddingsForEntity(store, 'project_chunk', project.id, rel);
        }
      }
    });
    invalidateProjectIndexCache(project.id);
  } catch {
    // Non-fatal index sync error.
  }
}

export function removeSingleProjectFileIndex(store: Store, projectId: string, rawRelPath: string): void {
  const relPath = normalizeProjectRelPath(rawRelPath);
  if (!relPath) return;
  const prefix = `${relPath}/`;
  store.transaction(() => {
    store.remove(STORE_TABLES.project_file_index, indexRecordId(projectId, relPath));
    store.deleteProjectFileFts?.(projectId, relPath);
    deleteVectorEmbeddingsForEntityPrefix(store, 'project_chunk', projectId, relPath);
    for (const rec of queryProjectFileIndexByProject<ProjectFileIndexRecord>(store, projectId)) {
      if (rec.relPath.startsWith(prefix)) {
        store.remove(STORE_TABLES.project_file_index, rec.id);
        store.deleteProjectFileFts?.(projectId, rec.relPath);
      }
    }
  });
  invalidateProjectIndexCache(projectId);
}
