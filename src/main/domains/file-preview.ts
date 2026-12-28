import { extname } from 'node:path';
import { detectExternalHtmlResources } from '@tidehand/remote-protocol';
import { MAX_ATTACHMENT_BYTES } from '../../shared/attachments';
import { DEFAULT_FILE_FORMAT_REGISTRY, isBinaryProbeBuffer } from '../../shared/file-formats';
import {
  classifyLibraryCategory,
  type LibraryCategory,
  type LibraryPreviewDocxData,
  type LibraryPreviewEpubData,
  type LibraryPreviewPptxData,
  type LibraryPreviewSheetData,
} from '../../shared/library';
import { INLINE_PLAYABLE_AUDIO_MIMES, INLINE_PLAYABLE_VIDEO_MIMES } from '../desktop/preview-protocol';
import { MAX_EPUB_READ_BYTES, previewEpubBuffer } from './epub-reader';
import { previewDocxBuffer, previewPptxBuffer, previewSpreadsheetBuffer } from './office-docs-tools';

const INLINE_PLAYABLE_VIDEO_EXTS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.ogv']);
const INLINE_PLAYABLE_AUDIO_EXTS = new Set(['.mp3', '.m4a', '.wav', '.ogg', '.flac', '.aac', '.opus', '.weba']);

const PREVIEW_EXT_MIMES: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.opus': 'audio/ogg',
  '.weba': 'audio/webm',
  '.mp4': 'video/mp4',
  '.m4v': 'video/x-m4v',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.ogv': 'video/ogg',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
};

/**
 * Resolves a concrete preview MIME type for media/PDF files whose generic attachment
 * classification may fall back to `application/octet-stream` (notably audio files).
 */
export function resolvePreviewMimeType(name?: string, fallbackMime?: string): string {
  const cleaned = (fallbackMime ?? '').trim().toLowerCase().split(';')[0]?.trim() ?? '';
  if (cleaned && cleaned !== 'application/octet-stream') return cleaned;
  const ext = extname((name ?? '').trim()).toLowerCase();
  return PREVIEW_EXT_MIMES[ext] ?? (cleaned || 'application/octet-stream');
}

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

/**
 * Returns true when a file is an audio container supported by Electron/Chromium `<audio>`
 * and allowed on the `tidehand-preview://` Range streaming protocol.
 */
export function isInlinePlayableAudio(name?: string, mimeType?: string): boolean {
  const cleanedMime = (mimeType ?? '').trim().toLowerCase().split(';')[0]?.trim() ?? '';
  if (INLINE_PLAYABLE_AUDIO_MIMES.has(cleanedMime)) return true;
  if (cleanedMime.startsWith('audio/')) return false;
  const ext = extname((name ?? '').trim()).toLowerCase();
  return INLINE_PLAYABLE_AUDIO_EXTS.has(ext);
}

export const MAX_LOCAL_AUDIO_PREVIEW_BYTES = 200 * 1024 * 1024;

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
export const MAX_EPUB_PREVIEW_BYTES = MAX_EPUB_READ_BYTES;

export type UnifiedFilePreviewKind =
  | 'image'
  | 'video'
  | 'audio'
  | 'pdf'
  | 'epub'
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
  epub?: LibraryPreviewEpubData;
  blockedExternalCount?: number;
  blockedExternalOrigins?: string[];
  reason?: string;
}

export function isBinaryPreviewBuffer(bytes: Buffer): boolean {
  return isBinaryProbeBuffer(bytes);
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
    requestedChapter?: number;
    isRemote?: boolean;
    thumbnail?: boolean;
  },
): UnifiedFilePreviewBody {
  const ext = extname(meta.name).toLowerCase();
  const category = meta.category ?? classifyLibraryCategory(meta.name, meta.mimeType);
  const isRemote = Boolean(options?.isRemote);
  const thumbnail = Boolean(options?.thumbnail);
  const requestedSheet = options?.requestedSheet;
  const requestedChapter = options?.requestedChapter;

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

  if (isInlinePlayableAudio(meta.name, meta.mimeType)) {
    if (thumbnail) {
      return { previewKind: 'unsupported', reason: 'BINARY_PREVIEW_UNSUPPORTED' };
    }
    const audioCap = isRemote ? MAX_ATTACHMENT_BYTES : MAX_LOCAL_AUDIO_PREVIEW_BYTES;
    if (bytes.byteLength > audioCap) {
      return { previewKind: 'unsupported', reason: 'FILE_TOO_LARGE_FOR_PREVIEW' };
    }
    if (isRemote) {
      return { previewKind: 'audio', reason: 'TRANSFER_REQUIRED' };
    }
    return { previewKind: 'audio' };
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
      const maxBlocks = thumbnail ? 8 : isRemote ? 200 : 400;
      const docx = previewDocxBuffer(new Uint8Array(bytes), maxBlocks);
      if (thumbnail) {
        return {
          previewKind: 'docx',
          docx: {
            paragraphs: docx.paragraphs.slice(0, 8).map((p) => (p.length > 200 ? `${p.slice(0, 200)}…` : p)),
            truncated: docx.truncated || docx.paragraphs.length > 8,
            totalBlocks: docx.totalBlocks,
          },
        };
      }
      if (isRemote) {
        // Hard UTF-8 serialized byte ceiling well below gateway 700 KiB frame limit.
        const REMOTE_OFFICE_PREVIEW_UTF8_BYTES = 420_000;
        let usedBytes = 0;
        const trimmedBlocks: typeof docx.blocks = [];
        const trimmedParas: string[] = [];
        let truncatedByBudget = docx.truncated;
        for (const block of docx.blocks) {
          let nextBlock: (typeof docx.blocks)[number];
          const nextParas: string[] = [];
          if (block.kind === 'heading' || block.kind === 'paragraph' || block.kind === 'comment') {
            const text = block.text.length > 2000 ? `${block.text.slice(0, 2000)}…` : block.text;
            nextBlock = { ...block, text };
            nextParas.push(
              block.kind === 'comment'
                ? block.author
                  ? `[Comment · ${block.author}] ${text}`
                  : `[Comment] ${text}`
                : text,
            );
          } else {
            const rows = block.rows
              .slice(0, 40)
              .map((r) => r.slice(0, 20).map((c) => (c.length > 400 ? `${c.slice(0, 400)}…` : c)));
            nextBlock = { ...block, rows };
            for (const row of rows) nextParas.push(row.join(' | '));
          }
          const deltaBytes =
            Buffer.byteLength(JSON.stringify(nextBlock), 'utf8') + Buffer.byteLength(JSON.stringify(nextParas), 'utf8');
          if (trimmedBlocks.length > 0 && usedBytes + deltaBytes > REMOTE_OFFICE_PREVIEW_UTF8_BYTES) {
            truncatedByBudget = true;
            break;
          }
          trimmedBlocks.push(nextBlock);
          trimmedParas.push(...nextParas);
          usedBytes += deltaBytes;
        }
        return {
          previewKind: 'docx',
          docx: {
            paragraphs: trimmedParas,
            blocks: trimmedBlocks,
            truncated: truncatedByBudget,
            totalBlocks: docx.totalBlocks,
          },
        };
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
      const maxSlides = thumbnail ? 2 : isRemote ? 80 : 120;
      const pptx = previewPptxBuffer(new Uint8Array(bytes), maxSlides);
      if (thumbnail) {
        return {
          previewKind: 'pptx',
          pptx: {
            slides: pptx.slides.map((s) => ({
              index: s.index,
              title: s.title.slice(0, 120),
              lines: s.lines.slice(0, 5).map((l) => (l.length > 160 ? `${l.slice(0, 160)}…` : l)),
            })),
            truncated: pptx.truncated,
            totalSlides: pptx.totalSlides,
          },
        };
      }
      if (isRemote) {
        const REMOTE_OFFICE_PREVIEW_UTF8_BYTES = 420_000;
        let usedBytes = 0;
        const slides: typeof pptx.slides = [];
        let truncatedByBudget = pptx.truncated;
        for (const s of pptx.slides) {
          const title = s.title.slice(0, 300);
          const lines = s.lines.map((l) => (l.length > 600 ? `${l.slice(0, 600)}…` : l));
          const notes = s.notes ? (s.notes.length > 1200 ? `${s.notes.slice(0, 1200)}…` : s.notes) : undefined;
          const tables = s.tables
            ?.slice(0, 4)
            .map((t) =>
              t.slice(0, 20).map((r) => r.slice(0, 12).map((c) => (c.length > 240 ? `${c.slice(0, 240)}…` : c))),
            );
          const nextSlide = {
            index: s.index,
            title,
            lines,
            ...(tables && tables.length > 0 ? { tables } : {}),
            ...(notes ? { notes } : {}),
            ...(s.imageCount ? { imageCount: s.imageCount } : {}),
          };
          const slideBytes = Buffer.byteLength(JSON.stringify(nextSlide), 'utf8');
          if (slides.length > 0 && usedBytes + slideBytes > REMOTE_OFFICE_PREVIEW_UTF8_BYTES) {
            truncatedByBudget = true;
            break;
          }
          slides.push(nextSlide);
          usedBytes += slideBytes;
        }
        return {
          previewKind: 'pptx',
          pptx: { slides, truncated: truncatedByBudget, totalSlides: pptx.totalSlides },
        };
      }
      return { previewKind: 'pptx', pptx };
    } catch {
      return { previewKind: 'unsupported', reason: 'OFFICE_PREVIEW_FAILED' };
    }
  }

  if (ext === '.epub') {
    if (bytes.byteLength > MAX_EPUB_PREVIEW_BYTES) {
      return { previewKind: 'unsupported', reason: 'FILE_TOO_LARGE_FOR_PREVIEW' };
    }
    try {
      const epub = previewEpubBuffer(new Uint8Array(bytes), {
        chapter: requestedChapter,
        maxBlocks: thumbnail ? 8 : isRemote ? 300 : 600,
        remoteUtf8BudgetBytes: isRemote ? 420_000 : undefined,
        thumbnail,
      });
      return { previewKind: 'epub', epub };
    } catch (err) {
      const code =
        err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : 'EPUB_PREVIEW_FAILED';
      return { previewKind: 'unsupported', reason: code };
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
      language: DEFAULT_FILE_FORMAT_REGISTRY.getHighlightLanguage(ext),
      truncated,
    };
  }

  return { previewKind: 'unsupported', reason: 'BINARY_PREVIEW_UNSUPPORTED' };
}
