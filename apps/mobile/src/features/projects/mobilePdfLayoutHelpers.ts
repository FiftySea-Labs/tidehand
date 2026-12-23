/**
 * Pure layout, citation, and quote-clipping helpers for Mobile (Phone) & iPad PDF views.
 */

export type MobilePdfViewMode = 'source' | 'split' | 'notes';

export const IPAD_PDF_SPLIT_MIN_WIDTH = 720;

const FENCED_CODE_RE = /```[\s\S]*?```|~~~[\s\S]*?~~~/g;
const MOBILE_PDF_CITE_RE = /\[(?:([^\]\n]+?)\s+)?p\.(\d+)(?:\s*[-–—]\s*\d+)?\](?!\()/gi;

/**
 * Computes PDF-first asymmetric split dimensions for iPad (Pad) vs Phone:
 * - Below 720pt (Phone or narrow iPad split): single-pane (`canSplit: false`, PDF or Notes).
 * - At/above 720pt (iPad): PDF claims ~66%+ (`flex: 1`) while Companion Notes takes a bounded
 *   ergonomic width (`[280, min(360, floor(width * 0.36))]`) so the PDF stays crisp and readable.
 */
export function computeMobilePdfSplitMetrics(params: { isWide: boolean; containerWidth: number }): {
  canSplit: boolean;
  notesPaneWidth: number;
  pdfPaneWidth: number;
  horizontalPadding: number;
} {
  const width = Math.max(0, Math.round(params.containerWidth));
  const canSplit = Boolean(params.isWide) && width >= IPAD_PDF_SPLIT_MIN_WIDTH;
  if (!canSplit) {
    return {
      canSplit: false,
      notesPaneWidth: width,
      pdfPaneWidth: width,
      horizontalPadding: 8,
    };
  }
  const gap = 10;
  const maxNotes = Math.min(360, Math.max(276, Math.floor(width * 0.36)));
  const notesPaneWidth = Math.max(276, Math.min(maxNotes, Math.round(width * 0.34)));
  const pdfPaneWidth = Math.max(360, width - notesPaneWidth - gap);
  return {
    canSplit: true,
    notesPaneWidth,
    pdfPaneWidth,
    horizontalPadding: 10,
  };
}

/**
 * Picks the initial PDF mode per opened file:
 * - On iPad (canSplit) with existing companion notes -> `'split'` (PDF-first asymmetric layout).
 * - Otherwise -> `'source'` (unobstructed full-width PDF reading).
 */
export function resolveInitialMobilePdfMode(params: {
  canSplit: boolean;
  hasCompanionNotes: boolean;
}): MobilePdfViewMode {
  if (params.canSplit && params.hasCompanionNotes) return 'split';
  return 'source';
}

/**
 * Extracts unique sorted positive `[p.N]` page numbers cited inside companion notes.
 */
export function extractMobileCitedPdfPages(markdown: string | null | undefined, currentPdfName?: string): number[] {
  if (!markdown) return [];
  const cleaned = markdown.replace(FENCED_CODE_RE, '');
  const curNameLower = currentPdfName?.trim().toLowerCase();
  const pages = new Set<number>();
  for (const match of cleaned.matchAll(MOBILE_PDF_CITE_RE)) {
    const explicitFile = match[1]?.trim();
    if (explicitFile && curNameLower) {
      const explicitBase = explicitFile.replace(/\\/g, '/').split('/').pop()?.toLowerCase();
      if (explicitBase !== curNameLower && explicitFile.toLowerCase() !== curNameLower) continue;
    }
    const page = Number.parseInt(match[2] ?? '', 10);
    if (Number.isInteger(page) && page >= 1) pages.add(page);
  }
  return Array.from(pages).sort((a, b) => a - b);
}

/**
 * Builds the companion notes Markdown content when clipping a quoted PDF excerpt.
 */
export function formatMobileClippedPdfQuote(params: {
  fileName: string;
  headingSuffix: string;
  existingContent?: string | null;
  page: number;
  quote: string;
}): string {
  const stem = params.fileName.replace(/\.[^/.]+$/, '') || params.fileName;
  const suffix = params.headingSuffix.trim() || 'Notes';
  const base = params.existingContent?.trimEnd()
    ? `${params.existingContent.trimEnd()}\n\n`
    : `# ${stem} ${suffix}\n\n`;
  const lines = params.quote
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join('\n');
  return `${base}${lines}\n> — [p.${params.page}]\n`;
}

export function flattenMobilePdfOutline(
  items: ReadonlyArray<{
    title: string;
    page?: number;
    children?: ReadonlyArray<{ title: string; page?: number; children?: unknown[] }>;
  }>,
  depth = 0,
): Array<{ title: string; page?: number; depth: number }> {
  const out: Array<{ title: string; page?: number; depth: number }> = [];
  for (const item of items) {
    out.push({ title: item.title, page: item.page, depth });
    if (Array.isArray(item.children) && item.children.length > 0) {
      out.push(
        ...flattenMobilePdfOutline(
          item.children as ReadonlyArray<{
            title: string;
            page?: number;
            children?: ReadonlyArray<{ title: string; page?: number; children?: unknown[] }>;
          }>,
          depth + 1,
        ),
      );
    }
  }
  return out;
}
