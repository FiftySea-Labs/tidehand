import { extname } from 'node:path';
import { detectExternalHtmlResources } from '@tidehand/remote-protocol';
import { MAX_ATTACHMENT_BYTES } from '../../shared/attachments';
import {
  classifyLibraryCategory,
  type LibraryCategory,
  type LibraryPreviewDocxData,
  type LibraryPreviewPptxData,
  type LibraryPreviewSheetData,
} from '../../shared/library';
import { INLINE_PLAYABLE_VIDEO_MIMES } from '../desktop/preview-protocol';
import { previewDocxBuffer, previewPptxBuffer, previewSpreadsheetBuffer } from './office-docs-tools';

const INLINE_PLAYABLE_VIDEO_EXTS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.ogv']);

/**
 * Returns true when a file is a video container supported by Electron/Chromium `<video>`
 * and allowed on the `tidehand-preview://` protocol. Containers like `.avi`/`.3gp`/`.mpeg`
 * intentionally return false so callers fall back cleanly to external open / export.
 */
export function isInlinePlayableVideo(name?: string, mimeType?: string): boolean {
  const cleanedMime = (mimeType ?? '').trim().toLowerCase().split(';')[0]?.trim() ?? '';
  if (INLINE_PLAYABLE_VIDEO_MIMES.has(cleanedMime)) return true;
  if (cleanedMime.startsWith('video/')) return false;
  const ext = extname((name ?? '').trim()).toLowerCase();
  return INLINE_PLAYABLE_VIDEO_EXTS.has(ext);
}

export const MAX_INLINE_TEXT_PREVIEW_BYTES = 256 * 1024;
export const MAX_HTML_PREVIEW_BYTES = 2 * 1024 * 1024;
/** Kept safely below gateway.ts 700 KiB plaintext frame ceiling after JSON escaping & metadata overhead. */
export const MAX_REMOTE_HTML_PREVIEW_BYTES = 580 * 1024;
export const MAX_THUMBNAIL_TEXT_PREVIEW_BYTES = 2 * 1024;
export const MAX_THUMBNAIL_PDF_PREVIEW_BYTES = 4 * 1024 * 1024;
export const MAX_REMOTE_INLINE_TEXT_PREVIEW_BYTES = 180 * 1024;
export const MAX_INLINE_BINARY_PREVIEW_BYTES = 15 * 1024 * 1024;
export const MAX_LOCAL_PDF_PREVIEW_BYTES = 30 * 1024 * 1024;
export const MAX_REMOTE_INLINE_BINARY_PREVIEW_BYTES = 450 * 1024;
export const MAX_OFFICE_PREVIEW_BYTES = 16 * 1024 * 1024;

export const CODE_LANG_BY_EXT: Readonly<Record<string, string>> = {
  '.ts': 'ts',
  '.tsx': 'ts',
  '.js': 'js',
  '.jsx': 'js',
  '.mjs': 'js',
  '.cjs': 'js',
  '.json': 'json',
  '.jsonl': 'json',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.toml': 'toml',
  '.py': 'py',
  '.rb': 'rb',
  '.go': 'go',
  '.rs': 'rs',
  '.java': 'java',
  '.kt': 'kt',
  '.swift': 'swift',
  '.sql': 'sql',
  '.sh': 'bash',
  '.zsh': 'bash',
  '.bash': 'bash',
  '.css': 'css',
  '.scss': 'css',
  '.xml': 'xml',
  '.diff': 'diff',
  '.patch': 'diff',
};

export type UnifiedFilePreviewKind =
  | 'image'
  | 'video'
  | 'pdf'
  | 'markdown'
  | 'text'
  | 'html'
  | 'sheet'
  | 'docx'
  | 'pptx'
  | 'unsupported';

export interface UnifiedFilePreviewBody {
  previewKind: UnifiedFilePreviewKind;
  dataUrl?: string;
  previewUrl?: string;
  text?: string;
  language?: string;
  truncated?: boolean;
  sheet?: LibraryPreviewSheetData;
  docx?: LibraryPreviewDocxData;
  pptx?: LibraryPreviewPptxData;
  blockedExternalCount?: number;
  blockedExternalOrigins?: string[];
  reason?: string;
}

export function isBinaryPreviewBuffer(bytes: Buffer): boolean {
  const probe = Math.min(bytes.byteLength, 8192);
  let suspicious = 0;
  for (let i = 0; i < probe; i++) {
    const b = bytes[i]!;
    if (b === 0) return true;
    if (b < 7 || (b > 14 && b < 32)) suspicious++;
  }
  return probe > 0 && suspicious / probe > 0.15;
}

/**
 * Shared zero-dependency file preview builder consumed by both Library previews and
 * chat attachment/artifact modals (images/SVG, PDF, XLSX/CSV/TSV, DOCX, PPTX, HTML, Markdown, code/text).
 */
export function buildUnifiedFilePreview(
  meta: { name: string; mimeType: string; category?: LibraryCategory },
  bytes: Buffer,
  options?: {
    requestedSheet?: string;
    isRemote?: boolean;
    thumbnail?: boolean;
  },
): UnifiedFilePreviewBody {
  const ext = extname(meta.name).toLowerCase();
  const category = meta.category ?? classifyLibraryCategory(meta.name, meta.mimeType);
  const isRemote = Boolean(options?.isRemote);
  const thumbnail = Boolean(options?.thumbnail);
  const requestedSheet = options?.requestedSheet;

  const maxBinaryBytes = isRemote ? MAX_REMOTE_INLINE_BINARY_PREVIEW_BYTES : MAX_INLINE_BINARY_PREVIEW_BYTES;
  const maxTextBytes = thumbnail
    ? MAX_THUMBNAIL_TEXT_PREVIEW_BYTES
    : isRemote
      ? MAX_REMOTE_INLINE_TEXT_PREVIEW_BYTES
      : MAX_INLINE_TEXT_PREVIEW_BYTES;

  if (category === 'image') {
    const mime = meta.mimeType.startsWith('image/') ? meta.mimeType : ext === '.svg' ? 'image/svg+xml' : 'image/png';
    const isSvg = mime === 'image/svg+xml' || ext === '.svg';
    const svgText =
      isSvg && !thumbnail && bytes.byteLength <= maxTextBytes && !bytes.includes(0x00)
        ? bytes.toString('utf8')
        : undefined;
    if (bytes.byteLength <= maxBinaryBytes) {
      return {
        previewKind: 'image',
        dataUrl: `data:${mime};base64,${bytes.toString('base64')}`,
        ...(svgText !== undefined ? { text: svgText, language: 'xml' } : {}),
      };
    }
    if (isRemote && bytes.byteLength <= MAX_INLINE_BINARY_PREVIEW_BYTES) {
      return { previewKind: 'image', reason: 'TRANSFER_REQUIRED' };
    }
    return { previewKind: 'unsupported', reason: 'FILE_TOO_LARGE_FOR_PREVIEW' };
  }

  if (isInlinePlayableVideo(meta.name, meta.mimeType)) {
    if (thumbnail) {
      return { previewKind: 'unsupported', reason: 'BINARY_PREVIEW_UNSUPPORTED' };
    }
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      return { previewKind: 'unsupported', reason: 'FILE_TOO_LARGE_FOR_PREVIEW' };
    }
    if (isRemote) {
      return { previewKind: 'video', reason: 'TRANSFER_REQUIRED' };
    }
    return { previewKind: 'video' };
  }

  if (category === 'pdf') {
    // Local full-view PDFs stream via `tidehand-preview://` up to 30 MiB without serializing base64 over IPC.
    if (!isRemote && !thumbnail) {
      if (bytes.byteLength <= MAX_LOCAL_PDF_PREVIEW_BYTES) {
        return { previewKind: 'pdf' };
      }
      return { previewKind: 'unsupported', reason: 'FILE_TOO_LARGE_FOR_PREVIEW' };
    }
    const pdfLimit = thumbnail ? Math.min(maxBinaryBytes, MAX_THUMBNAIL_PDF_PREVIEW_BYTES) : maxBinaryBytes;
    if (bytes.byteLength <= pdfLimit) {
      return {
        previewKind: 'pdf',
        dataUrl: `data:application/pdf;base64,${bytes.toString('base64')}`,
      };
    }
    if (isRemote && bytes.byteLength <= MAX_INLINE_BINARY_PREVIEW_BYTES) {
      return { previewKind: 'pdf', reason: 'TRANSFER_REQUIRED' };
    }
    return { previewKind: 'unsupported', reason: 'FILE_TOO_LARGE_FOR_PREVIEW' };
  }

  if (ext === '.xlsx' || ext === '.csv' || ext === '.tsv') {
    if (bytes.byteLength > MAX_OFFICE_PREVIEW_BYTES) {
      return { previewKind: 'unsupported', reason: 'FILE_TOO_LARGE_FOR_PREVIEW' };
    }
    try {
      const maxRows = thumbnail ? 6 : isRemote ? 80 : 100;
      const sheet = previewSpreadsheetBuffer(new Uint8Array(bytes), ext, requestedSheet, maxRows);
      if (thumbnail || isRemote) {
        const maxCols = thumbnail ? 4 : Number.POSITIVE_INFINITY;
        const maxCell = thumbnail ? 64 : 512;
        sheet.rows = sheet.rows.map((row) =>
          row.slice(0, maxCols).map((cell) => (cell.length > maxCell ? `${cell.slice(0, maxCell)}…` : cell)),
        );
      }
      return { previewKind: 'sheet', sheet };
    } catch {
      return { previewKind: 'unsupported', reason: 'OFFICE_PREVIEW_FAILED' };
    }
  }

  if (ext === '.docx') {
    if (bytes.byteLength > MAX_OFFICE_PREVIEW_BYTES) {
      return { previewKind: 'unsupported', reason: 'FILE_TOO_LARGE_FOR_PREVIEW' };
    }
    try {
      const maxParas = thumbnail ? 8 : isRemote ? 100 : 120;
      const docx = previewDocxBuffer(new Uint8Array(bytes), maxParas);
      if (thumbnail || isRemote) {
        const maxLen = thumbnail ? 200 : 2000;
        docx.paragraphs = docx.paragraphs.map((p) => (p.length > maxLen ? `${p.slice(0, maxLen)}…` : p));
      }
      return { previewKind: 'docx', docx };
    } catch {
      return { previewKind: 'unsupported', reason: 'OFFICE_PREVIEW_FAILED' };
    }
  }

  if (ext === '.pptx') {
    if (bytes.byteLength > MAX_OFFICE_PREVIEW_BYTES) {
      return { previewKind: 'unsupported', reason: 'FILE_TOO_LARGE_FOR_PREVIEW' };
    }
    try {
      const maxSlides = thumbnail ? 2 : isRemote ? 32 : 40;
      const pptx = previewPptxBuffer(new Uint8Array(bytes), maxSlides);
      if (thumbnail || isRemote) {
        const maxTitle = thumbnail ? 120 : 300;
        const maxLine = thumbnail ? 160 : 600;
        pptx.slides = pptx.slides.map((s) => ({
          ...s,
          title: s.title.slice(0, maxTitle),
          lines: s.lines
            .slice(0, thumbnail ? 5 : s.lines.length)
            .map((l) => (l.length > maxLine ? `${l.slice(0, maxLine)}…` : l)),
        }));
      }
      return { previewKind: 'pptx', pptx };
    } catch {
      return { previewKind: 'unsupported', reason: 'OFFICE_PREVIEW_FAILED' };
    }
  }

  if (ext === '.html' || ext === '.htm') {
    const htmlCap = thumbnail
      ? MAX_THUMBNAIL_TEXT_PREVIEW_BYTES
      : isRemote
        ? MAX_REMOTE_HTML_PREVIEW_BYTES
        : MAX_HTML_PREVIEW_BYTES;
    const truncated = bytes.byteLength > htmlCap;
    const htmlText = bytes.subarray(0, htmlCap).toString('utf8');
    const external = thumbnail ? { count: 0, origins: [] } : detectExternalHtmlResources(htmlText);
    return {
      previewKind: 'html',
      text: htmlText,
      truncated,
      ...(external.count > 0 ? { blockedExternalCount: external.count, blockedExternalOrigins: external.origins } : {}),
    };
  }

  if (ext === '.md' || ext === '.markdown') {
    const truncated = bytes.byteLength > maxTextBytes;
    return {
      previewKind: 'markdown',
      text: bytes.subarray(0, maxTextBytes).toString('utf8'),
      truncated,
    };
  }

  if (!isBinaryPreviewBuffer(bytes)) {
    const truncated = bytes.byteLength > maxTextBytes;
    return {
      previewKind: 'text',
      text: bytes.subarray(0, maxTextBytes).toString('utf8'),
      language: CODE_LANG_BY_EXT[ext],
      truncated,
    };
  }

  return { previewKind: 'unsupported', reason: 'BINARY_PREVIEW_UNSUPPORTED' };
}
