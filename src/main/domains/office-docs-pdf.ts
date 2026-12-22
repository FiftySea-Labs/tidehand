import { extname } from 'node:path';
import { z } from 'zod';
import { HostError, type Data, type Execution } from '../../shared/host';
import { extractPdfPages, type PdfOutlineItem, type PdfPageEntry } from './pdf-extract';
import {
  MAX_PDF_RENDER_PAGES_PER_CALL,
  renderPdfPagesToPng,
  type RenderPdfPagesOptions,
  type RenderPdfPagesResult,
} from './pdf-page-renderer';
import { computePdfLowTextMetrics, getOrExtractProjectPdfSidecar } from './projects/pdf-sidecar';

export const docsInspectPdfSchema = z.strictObject({
  path: z.string().trim().min(1).max(4096).describe('Workspace-relative or authorized absolute path to a .pdf file.'),
  maxChars: z
    .number()
    .int()
    .min(500)
    .max(48_000)
    .optional()
    .describe('Max characters of extracted text to return (default 16000).'),
  startPage: z
    .number()
    .int()
    .min(1)
    .max(500)
    .optional()
    .describe('Optional 1-indexed starting page number to inspect (inclusive).'),
  endPage: z
    .number()
    .int()
    .min(1)
    .max(500)
    .optional()
    .describe('Optional 1-indexed ending page number to inspect (inclusive).'),
  includeOutline: z.boolean().optional().describe('Include the PDF document table-of-contents outline when available.'),
  renderPages: z
    .array(z.number().int().min(1).max(500))
    .min(1)
    .max(MAX_PDF_RENDER_PAGES_PER_CALL)
    .optional()
    .describe(
      'Optional list of up to 4 1-indexed page numbers to rasterize as PNG images for vision inspection (e.g. financial tables or charts).',
    ),
});

export interface InspectPdfParsedInput {
  path: string;
  maxChars?: number;
  startPage?: number;
  endPage?: number;
  includeOutline?: boolean;
  renderPages?: number[];
}

export async function runDocsInspectPdf(deps: {
  realPath: string;
  relPath: string;
  size: number;
  projectId?: string;
  dataRoot?: string;
  execution: Execution;
  parsed: InspectPdfParsedInput;
  redact: (text: string) => string;
  intent: () => void;
  pdfPageRenderer?: (
    filePath: string,
    pages: readonly number[],
    options?: RenderPdfPagesOptions,
  ) => Promise<RenderPdfPagesResult>;
}): Promise<Data> {
  const { realPath, relPath, size, projectId, dataRoot, execution, parsed, redact, intent, pdfPageRenderer } = deps;
  if (extname(realPath).toLowerCase() !== '.pdf') {
    throw new HostError('INVALID_FIELD', { field: 'path', reason: 'Expected a .pdf file.' });
  }
  intent();
  const maxChars = parsed.maxChars ?? 16_000;
  const extracted: {
    pageCount: number;
    outline: PdfOutlineItem[];
    pages: PdfPageEntry[];
    truncated: boolean;
    sha256: string;
    lowTextPages?: number[];
    isScannedSuspected?: boolean;
  } =
    projectId && dataRoot
      ? await getOrExtractProjectPdfSidecar({
          dataRoot,
          projectId,
          filePath: realPath,
        })
      : await extractPdfPages(realPath, { includeOutline: parsed.includeOutline === true });

  const totalPages = Math.max(1, extracted.pageCount);
  const lowTextMetrics =
    Array.isArray(extracted.lowTextPages) && typeof extracted.isScannedSuspected === 'boolean'
      ? { lowTextPages: extracted.lowTextPages, isScannedSuspected: extracted.isScannedSuspected }
      : computePdfLowTextMetrics(extracted.pages, totalPages);
  const requestedStart = parsed.startPage ?? 1;
  const requestedEnd = parsed.endPage ?? totalPages;
  const startPage = Math.max(1, Math.min(requestedStart, totalPages));
  const endPage = Math.max(startPage, Math.min(requestedEnd, totalPages));

  const selectedPages = extracted.pages.filter((p) => p.page >= startPage && p.page <= endPage);
  const formattedBlocks: string[] = [];
  let usedChars = 0;
  let truncated = extracted.truncated;
  const scannedNotice = lowTextMetrics.isScannedSuspected
    ? `Scanned PDF suspected (low-text pages: ${lowTextMetrics.lowTextPages.slice(0, 12).join(', ')}${lowTextMetrics.lowTextPages.length > 12 ? ', ...' : ''}). Consider running PDF OCR or renderPages.`
    : undefined;
  if (scannedNotice) {
    formattedBlocks.push(scannedNotice);
    usedChars += scannedNotice.length;
  }
  for (const p of selectedPages) {
    const header = `--- [Page ${p.page} / ${totalPages}] ---`;
    const body = redact(p.text);
    const block = `${header}\n${body}`;
    const sepLen = formattedBlocks.length > 0 ? 2 : 0;
    if (usedChars + sepLen + block.length > maxChars) {
      const remaining = maxChars - usedChars - sepLen;
      if (remaining > header.length + 1) {
        formattedBlocks.push(block.slice(0, remaining));
      }
      truncated = true;
      break;
    }
    formattedBlocks.push(block);
    usedChars += sepLen + block.length;
  }

  const combinedText = formattedBlocks.join('\n\n');
  const baseResult: Data = {
    path: relPath,
    bytes: size,
    sha256: extracted.sha256,
    pageCount: totalPages,
    startPage,
    endPage,
    truncated,
    lowTextPages: lowTextMetrics.lowTextPages,
    isScannedSuspected: lowTextMetrics.isScannedSuspected,
    ...(scannedNotice ? { scannedHint: scannedNotice } : {}),
    citationHint: 'Cite specific pages in your notes and answers using [p.N] or [filename.pdf p.N].',
    text: combinedText,
    ...(parsed.includeOutline ? { outline: extracted.outline } : {}),
  };

  if (parsed.renderPages && parsed.renderPages.length > 0) {
    const renderFn = pdfPageRenderer ?? renderPdfPagesToPng;
    const rendered = await renderFn(realPath, parsed.renderPages, {
      dataRoot,
      projectId,
      signal: execution.signal,
    });
    if (rendered.pages.length > 0) {
      const renderedSummary = rendered.pages.map((item) => ({
        page: item.page,
        width: item.width,
        height: item.height,
        dpi: item.dpi,
        bytes: item.pngBuffer.byteLength,
        mimeType: 'image/png',
        engine: item.engine,
      }));
      return {
        ...baseResult,
        renderedPages: renderedSummary,
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ...baseResult,
              renderedPages: renderedSummary,
            }),
          },
          ...rendered.pages.map((item) => ({
            type: 'image' as const,
            data: item.pngBuffer.toString('base64'),
            mimeType: 'image/png',
          })),
        ],
      };
    }
    if (rendered.unavailableReason) {
      return {
        ...baseResult,
        renderedPages: [],
        renderUnavailableReason: rendered.unavailableReason,
      };
    }
  }

  return baseResult;
}
