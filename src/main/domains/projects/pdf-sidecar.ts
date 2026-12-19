import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HostError } from '../../../shared/host';
import {
  extractPdfPages,
  MAX_PDF_DEEP_READ_BYTES,
  type ExtractPdfPagesOptions,
  type PdfOutlineItem,
  type PdfPageEntry,
} from '../pdf-extract';

export const PDF_SIDECAR_SCHEMA_VERSION = 1;

export interface PdfSidecarPagesV1 {
  version: 1;
  sha256: string;
  pageCount: number;
  outline: PdfOutlineItem[];
  pages: PdfPageEntry[];
  engine: 'pdftotext' | 'pdfjs' | 'builtin';
  truncated: boolean;
  extractedAt: number;
}

function sanitizePathSegment(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[/\\\0]|\.\./.test(trimmed)) {
    throw new HostError('INVALID_FIELD', { field: label });
  }
  return trimmed;
}

/**
 * Computes the host-only parsed sidecar directory for a project PDF:
 * `<dataRoot>/projects/<projectId>/parsed/<fileSha256>`
 *
 * Strictly stored under host `dataRoot` — never inside the user's project folder.
 */
export function projectPdfParsedDir(dataRoot: string, projectId: string, fileSha256: string): string {
  const safeProjectId = sanitizePathSegment(projectId, 'projectId');
  const safeSha = sanitizePathSegment(fileSha256.toLowerCase(), 'sha256');
  return join(dataRoot, 'projects', safeProjectId, 'parsed', safeSha);
}

/**
 * Returns the host-only `pages.json` path for a project PDF sidecar.
 */
export function projectPdfPagesJsonPath(dataRoot: string, projectId: string, fileSha256: string): string {
  return join(projectPdfParsedDir(dataRoot, projectId, fileSha256), 'pages.json');
}

/**
 * Returns the host-only cached PNG render path for a 1-indexed PDF page:
 * `<dataRoot>/projects/<projectId>/parsed/<fileSha256>/renders/p<N>.png`
 */
export function projectPdfRenderCachePath(
  dataRoot: string,
  projectId: string,
  fileSha256: string,
  pageNumber: number,
): string {
  const safePage = Math.max(1, Math.floor(pageNumber));
  return join(projectPdfParsedDir(dataRoot, projectId, fileSha256), 'renders', `p${safePage}.png`);
}

function computeBoundedPdfSha256(filePath: string): string {
  let info: ReturnType<typeof statSync>;
  try {
    info = statSync(filePath);
  } catch {
    throw new HostError('RESOURCE_UNREADABLE');
  }
  if (!info.isFile()) {
    throw new HostError('RESOURCE_UNREADABLE');
  }
  if (info.size > MAX_PDF_DEEP_READ_BYTES) {
    throw new HostError('FILE_TOO_LARGE', { maxBytes: MAX_PDF_DEEP_READ_BYTES });
  }
  let buf: Buffer;
  try {
    buf = readFileSync(filePath);
  } catch {
    throw new HostError('RESOURCE_UNREADABLE');
  }
  if (buf.length > MAX_PDF_DEEP_READ_BYTES) {
    throw new HostError('FILE_TOO_LARGE', { maxBytes: MAX_PDF_DEEP_READ_BYTES });
  }
  if (!buf.subarray(0, 8).toString('latin1').startsWith('%PDF-')) {
    throw new HostError('INVALID_PDF_FILE');
  }
  return createHash('sha256').update(buf).digest('hex');
}

function isValidPdfSidecar(raw: unknown, expectedSha256: string): raw is PdfSidecarPagesV1 {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  return (
    obj.version === PDF_SIDECAR_SCHEMA_VERSION &&
    typeof obj.sha256 === 'string' &&
    obj.sha256.toLowerCase() === expectedSha256.toLowerCase() &&
    typeof obj.pageCount === 'number' &&
    obj.pageCount >= 1 &&
    Array.isArray(obj.outline) &&
    Array.isArray(obj.pages)
  );
}

/**
 * Reads an existing cached `pages.json` sidecar for `(projectId, fileSha256)` if valid.
 * Useful for Wave 3A FTS5 indexing to read pre-extracted PDF pages without re-parsing.
 */
export function readCachedProjectPdfSidecar(
  dataRoot: string,
  projectId: string,
  fileSha256: string,
): PdfSidecarPagesV1 | null {
  try {
    const filePath = projectPdfPagesJsonPath(dataRoot, projectId, fileSha256);
    if (!existsSync(filePath)) return null;
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    return isValidPdfSidecar(parsed, fileSha256) ? parsed : null;
  } catch {
    return null;
  }
}

function writeSidecarAtomic(targetPath: string, sidecar: PdfSidecarPagesV1): void {
  const dir = join(targetPath, '..');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${targetPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmpPath, JSON.stringify(sidecar), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, targetPath);
  } catch {
    try {
      if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort tmp cleanup.
    }
  }
}

/**
 * Returns cached per-page PDF extraction + outline from host `dataRoot`, extracting and
 * caching atomically on miss. Never writes any file into the user's project directory.
 */
export async function getOrExtractProjectPdfSidecar(params: {
  dataRoot?: string;
  projectId?: string;
  filePath: string;
  extractOptions?: ExtractPdfPagesOptions;
}): Promise<PdfSidecarPagesV1> {
  const fileSha256 = computeBoundedPdfSha256(params.filePath);
  if (params.dataRoot && params.projectId) {
    const cached = readCachedProjectPdfSidecar(params.dataRoot, params.projectId, fileSha256);
    if (cached) return cached;
  }

  const extracted = await extractPdfPages(params.filePath, {
    includeOutline: true,
    ...params.extractOptions,
  });

  const sidecar: PdfSidecarPagesV1 = {
    version: PDF_SIDECAR_SCHEMA_VERSION,
    sha256: extracted.sha256,
    pageCount: extracted.pageCount,
    outline: extracted.outline,
    pages: extracted.pages,
    engine: extracted.engine,
    truncated: extracted.truncated,
    extractedAt: Date.now(),
  };

  if (params.dataRoot && params.projectId) {
    try {
      const targetPath = projectPdfPagesJsonPath(params.dataRoot, params.projectId, sidecar.sha256);
      writeSidecarAtomic(targetPath, sidecar);
    } catch {
      // Non-fatal: still return extracted data even if host cache dir is unwritable.
    }
  }

  return sidecar;
}
