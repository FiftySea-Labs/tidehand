import { classifyInlineLink, renderMentionDisplayText, splitMentionSegments } from '@tidehand/composer-kit';
import type { SelectableSegment, SelectableSegmentStyle } from 'tidehand-selectable-text';
import { stripOuterInlineMarkdown, type InlineMarkdownSpan, type RichListItem } from '../bots/botChatStore';
import {
  MOBILE_LIST_INDENT,
  resolveMobileProseRhythm,
  type MobileProseDensity,
  type MobileProseRhythm,
} from '../bots/inlineTextLayout';
import { parseInlineSpansCached, parseRichBlocksCached } from '../bots/richContentCache';
import type { RichContentBlock } from '../bots/richMarkdownBlocks';
import { sanitizeSelectedText, stripInvisibleTextArtifacts } from './sanitizeSelectedText';

export const LIGHTWEIGHT_PROJECTION_CHAR_LIMIT = 24_000;
export const MAX_INLINE_NATIVE_RUN_CHARS = 4_000;

const UNORDERED_MARKER_HANGING_INDENT = MOBILE_LIST_INDENT.unordered;
const ORDERED_MARKER_HANGING_INDENT = MOBILE_LIST_INDENT.ordered;
const WIDE_ORDERED_MARKER_HANGING_INDENT = MOBILE_LIST_INDENT.orderedWide;
const EXTRA_WIDE_ORDERED_MARKER_HANGING_INDENT = MOBILE_LIST_INDENT.orderedExtraWide;
const TASK_MARKER_HANGING_INDENT = MOBILE_LIST_INDENT.task;

interface SegmentLayoutExtra {
  indent?: number;
  hangingIndent?: number;
  paragraphSpacingBefore?: number;
  linkUrl?: string;
}

function pushSegment(
  out: SelectableSegment[],
  text: string,
  style: SelectableSegmentStyle,
  extra?: SegmentLayoutExtra,
): void {
  const clean = stripInvisibleTextArtifacts(text);
  if (!clean) return;
  const indent = extra?.indent && extra.indent > 0 ? extra.indent : undefined;
  const hangingIndent = extra?.hangingIndent && extra.hangingIndent > 0 ? extra.hangingIndent : undefined;
  const paragraphSpacingBefore =
    extra?.paragraphSpacingBefore && extra.paragraphSpacingBefore > 0 ? extra.paragraphSpacingBefore : undefined;
  const linkUrl = extra?.linkUrl || undefined;
  const prev = out[out.length - 1];
  if (
    prev &&
    prev.style === style &&
    prev.indent === indent &&
    prev.hangingIndent === hangingIndent &&
    prev.paragraphSpacingBefore === undefined &&
    paragraphSpacingBefore === undefined &&
    prev.linkUrl === linkUrl &&
    clean !== '\n' &&
    !prev.text.endsWith('\n')
  ) {
    prev.text += clean;
    return;
  }
  out.push({
    text: clean,
    style,
    ...(indent !== undefined ? { indent } : {}),
    ...(hangingIndent !== undefined ? { hangingIndent } : {}),
    ...(paragraphSpacingBefore !== undefined ? { paragraphSpacingBefore } : {}),
    ...(linkUrl !== undefined ? { linkUrl } : {}),
  });
}

function continuationExtra(extra?: SegmentLayoutExtra): SegmentLayoutExtra | undefined {
  if (!extra) return undefined;
  if (!extra.indent && !extra.hangingIndent) return undefined;
  return {
    ...(extra.indent ? { indent: extra.indent } : {}),
    ...(extra.hangingIndent ? { hangingIndent: extra.hangingIndent } : {}),
  };
}

function appendMentionAwareText(
  out: SelectableSegment[],
  text: string,
  baseStyle: SelectableSegmentStyle,
  extra?: SegmentLayoutExtra,
): void {
  if (!text) return;
  const parts = splitMentionSegments(text);
  const startLen = out.length;
  const contExtra = continuationExtra(extra);
  for (const part of parts) {
    const segExtra = out.length === startLen ? extra : contExtra;
    if (part.kind === 'mention') {
      pushSegment(out, part.text, 'mention', segExtra);
    } else {
      pushSegment(out, part.text, baseStyle, segExtra);
    }
  }
}

function appendRichInlineText(
  out: SelectableSegment[],
  text: string,
  baseStyle: SelectableSegmentStyle,
  extra?: SegmentLayoutExtra,
): void {
  if (!text) return;
  appendInlineSpans(out, parseInlineSpansCached(text), baseStyle, extra);
}

function appendInlineSpans(
  out: SelectableSegment[],
  spans: readonly InlineMarkdownSpan[],
  baseStyle: SelectableSegmentStyle,
  extra?: SegmentLayoutExtra,
): void {
  const startLen = out.length;
  const contExtra = continuationExtra(extra);
  for (const span of spans) {
    const segExtra = out.length === startLen ? extra : contExtra;
    switch (span.kind) {
      case 'bold_italic': {
        const nextStyle = baseStyle === 'body' ? 'bold_italic' : baseStyle;
        if (span.children?.length) {
          appendInlineSpans(out, span.children, nextStyle, segExtra);
        } else {
          pushSegment(out, span.text, nextStyle, segExtra);
        }
        break;
      }
      case 'bold': {
        const nextStyle = baseStyle === 'italic' ? 'bold_italic' : baseStyle === 'body' ? 'bold' : baseStyle;
        if (span.children?.length) {
          appendInlineSpans(out, span.children, nextStyle, segExtra);
        } else {
          pushSegment(out, span.text, nextStyle, segExtra);
        }
        break;
      }
      case 'italic': {
        const nextStyle = baseStyle === 'bold' ? 'bold_italic' : baseStyle === 'body' ? 'italic' : baseStyle;
        if (span.children?.length) {
          appendInlineSpans(out, span.children, nextStyle, segExtra);
        } else {
          pushSegment(out, span.text, nextStyle, segExtra);
        }
        break;
      }
      case 'strike':
        if (span.children?.length) {
          appendInlineSpans(out, span.children, 'strike', segExtra);
        } else {
          pushSegment(out, span.text, 'strike', segExtra);
        }
        break;
      case 'code':
        pushSegment(out, span.text, 'inline_code', segExtra);
        break;
      case 'math':
        pushSegment(out, span.text, 'inline_code', segExtra);
        break;
      case 'mention':
        pushSegment(out, span.text, 'mention', segExtra);
        break;
      case 'image': {
        const label = (span.alt || span.url || '').trim();
        if (label) pushSegment(out, `[${label}]`, 'muted', segExtra);
        break;
      }
      case 'link': {
        const cleanLabel = stripOuterInlineMarkdown(span.label);
        const classified = classifyInlineLink(span.url, cleanLabel);
        const display = classified
          ? `${classified.displayText}${classified.suffix ? (classified.suffix.startsWith('#') ? ` ${classified.suffix}` : classified.suffix) : ''}`
          : cleanLabel || span.url;
        pushSegment(out, display, 'link', {
          ...segExtra,
          linkUrl: classified?.action === 'external' ? classified.href : undefined,
        });
        break;
      }
      default:
        appendMentionAwareText(out, span.text, baseStyle, segExtra);
        break;
    }
  }
}

function headingStyleForLevel(level: number): SelectableSegmentStyle {
  if (level <= 1) return 'heading1';
  if (level === 2) return 'heading2';
  if (level === 3) return 'heading3';
  if (level === 4) return 'heading4';
  if (level === 5) return 'heading5';
  return 'heading6';
}

function appendBlockToSegments(
  out: SelectableSegment[],
  block: RichContentBlock,
  isFirstBlock: boolean,
  rhythm: MobileProseRhythm,
  prevBlockKind?: RichContentBlock['kind'],
): void {
  const hasPrevious = !isFirstBlock && out.length > 0;
  const blockGap = hasPrevious
    ? prevBlockKind === 'heading'
      ? Math.max(6, rhythm.blockGap + rhythm.headingBottomPull)
      : rhythm.blockGap
    : 0;
  const pushGap = () => {
    if (hasPrevious) {
      pushSegment(out, '\n', 'body');
    }
  };

  if (block.kind === 'hr') {
    pushGap();
    pushSegment(out, '────────', 'muted', blockGap > 0 ? { paragraphSpacingBefore: blockGap } : undefined);
    return;
  }

  if (block.kind === 'math') {
    pushGap();
    pushSegment(out, block.expression, 'code_block', blockGap > 0 ? { paragraphSpacingBefore: blockGap } : undefined);
    return;
  }

  if (block.kind === 'image') {
    pushGap();
    const label = (block.alt || block.url || 'image').trim();
    pushSegment(out, `[${label}]`, 'muted', blockGap > 0 ? { paragraphSpacingBefore: blockGap } : undefined);
    return;
  }

  if (block.kind === 'a2ui') {
    // Never expose raw A2UI protocol JSON inside text selection or Copy All output.
    return;
  }

  if (
    block.kind === 'code' ||
    block.kind === 'mermaid' ||
    block.kind === 'chart' ||
    block.kind === 'svg' ||
    block.kind === 'html'
  ) {
    pushGap();
    const langLabel = block.kind === 'code' ? block.language || 'code' : block.kind;
    if (langLabel) {
      pushSegment(out, langLabel, 'muted', blockGap > 0 ? { paragraphSpacingBefore: blockGap } : undefined);
      pushSegment(out, '\n', 'body');
      pushSegment(out, block.code, 'code_block');
    } else {
      pushSegment(out, block.code, 'code_block', blockGap > 0 ? { paragraphSpacingBefore: blockGap } : undefined);
    }
    return;
  }

  if (block.kind === 'heading') {
    pushGap();
    const style = headingStyleForLevel(block.level);
    const headingTopExtra = block.level <= 2 ? rhythm.headingTopMajor : rhythm.headingTopMinor;
    const headingGap = hasPrevious ? rhythm.blockGap + headingTopExtra : 0;
    appendRichInlineText(out, block.text, style, headingGap > 0 ? { paragraphSpacingBefore: headingGap } : undefined);
    return;
  }

  if (block.kind === 'blockquote') {
    pushGap();
    const indent = Math.max(1, block.depth ?? 1) * 14;
    appendRichInlineText(out, block.text, 'quote', {
      indent,
      ...(blockGap > 0 ? { paragraphSpacingBefore: blockGap } : {}),
    });
    return;
  }

  if (block.kind === 'table') {
    pushGap();
    const headerLine = block.headers
      .map((h) => renderMentionDisplayText(stripOuterInlineMarkdown(h)).trim())
      .join('  ·  ');
    let firstTableRow = true;
    if (headerLine) {
      pushSegment(out, headerLine, 'bold', blockGap > 0 ? { paragraphSpacingBefore: blockGap } : undefined);
      firstTableRow = false;
    }
    for (const row of block.rows) {
      const cells = block.headers.map((_, idx) =>
        renderMentionDisplayText(stripOuterInlineMarkdown(row[idx] ?? '')).trim(),
      );
      if (!firstTableRow) {
        pushSegment(out, '\n', 'body');
      }
      pushSegment(
        out,
        cells.join('  ·  '),
        'body',
        firstTableRow && blockGap > 0 ? { paragraphSpacingBefore: blockGap } : undefined,
      );
      firstTableRow = false;
    }
    return;
  }

  if (block.kind === 'list') {
    pushGap();
    const items: RichListItem[] =
      block.richItems && block.richItems.length > 0
        ? block.richItems
        : block.items.map((text, idx) => ({
            text,
            depth: 0,
            ordered: block.ordered,
            index: block.ordered ? idx + 1 : undefined,
          }));
    items.forEach((item, idx) => {
      if (idx > 0) {
        pushSegment(out, '\n', 'body');
      }
      const indent = item.depth > 0 ? item.depth * MOBILE_LIST_INDENT.nestedStep : 0;
      const orderedNumber = item.index ?? idx + 1;
      const hangingIndent =
        item.checked !== undefined
          ? TASK_MARKER_HANGING_INDENT
          : item.ordered
            ? orderedNumber >= 1000
              ? EXTRA_WIDE_ORDERED_MARKER_HANGING_INDENT
              : orderedNumber >= 100
                ? WIDE_ORDERED_MARKER_HANGING_INDENT
                : ORDERED_MARKER_HANGING_INDENT
            : UNORDERED_MARKER_HANGING_INDENT;
      const marker =
        item.checked !== undefined
          ? item.checked
            ? '[x]\t'
            : '[ ]\t'
          : item.ordered
            ? `${orderedNumber}.\t`
            : item.depth % 2 === 1
              ? '◦\t'
              : '•\t';
      const spacingBefore = idx === 0 ? blockGap : rhythm.listGap;
      const markerExtra: SegmentLayoutExtra = {
        ...(indent > 0 ? { indent } : {}),
        hangingIndent,
        ...(spacingBefore > 0 ? { paragraphSpacingBefore: spacingBefore } : {}),
      };
      const itemTextExtra: SegmentLayoutExtra = {
        ...(indent > 0 ? { indent } : {}),
        hangingIndent,
      };
      const itemStyle: SelectableSegmentStyle = item.checked ? 'muted_body' : 'body';

      pushSegment(out, marker, 'list_marker', markerExtra);

      const lines = item.text.split('\n');
      appendRichInlineText(out, lines[0] ?? '', itemStyle, itemTextExtra);
      for (let lineIdx = 1; lineIdx < lines.length; lineIdx += 1) {
        pushSegment(out, '\n', 'body');
        appendRichInlineText(out, lines[lineIdx] ?? '', itemStyle, { indent: indent + hangingIndent });
      }
    });
    return;
  }

  // Paragraph
  pushGap();
  appendRichInlineText(out, block.text, 'body', blockGap > 0 ? { paragraphSpacingBefore: blockGap } : undefined);
}

export type SelectableProjectionMode = 'markdown' | 'code' | 'plain';

/**
 * Projects Markdown, source code, or plain text into flat native `SelectableSegment[]`
 * suitable for `TideHandSelectableDocumentView`.
 *
 * Keeps huge documents fast (`< 50ms`) by degrading gracefully above 24,000 chars.
 */
export function projectTextToSelectableSegments(
  rawText: string,
  options?: { mode?: SelectableProjectionMode; density?: MobileProseDensity },
): SelectableSegment[] {
  const mode = options?.mode ?? 'markdown';
  const rhythm = resolveMobileProseRhythm(options?.density);
  const cleaned = stripInvisibleTextArtifacts(rawText);
  if (!cleaned.trim()) return [];

  if (mode === 'code') {
    return [{ text: cleaned, style: 'code_block' }];
  }

  if (mode === 'plain' || cleaned.length > LIGHTWEIGHT_PROJECTION_CHAR_LIMIT) {
    const out: SelectableSegment[] = [];
    appendMentionAwareText(out, cleaned, 'body');
    return out;
  }

  const blocks = parseRichBlocksCached(cleaned);
  if (blocks.length === 0) {
    return [{ text: renderMentionDisplayText(cleaned), style: 'body' }];
  }

  const out: SelectableSegment[] = [];
  blocks.forEach((block, idx) => {
    appendBlockToSegments(out, block, idx === 0, rhythm, idx > 0 ? blocks[idx - 1]?.kind : undefined);
  });
  return out;
}

/**
 * Joins projected segments into plain text (used for Copy All and non-native fallback).
 */
export function selectableSegmentsToPlainText(segments: readonly SelectableSegment[]): string {
  return sanitizeSelectedText(segments.map((s) => s.text).join(''));
}

// --- Phase 2: In-Place Stream Native Selection Grouping (iOS UITextView) ---

function spansContainComplexViews(spans: readonly InlineMarkdownSpan[]): boolean {
  for (const span of spans) {
    if (span.kind === 'link' || span.kind === 'image' || span.kind === 'math' || span.kind === 'mention') {
      return true;
    }
    if (
      (span.kind === 'bold' || span.kind === 'italic' || span.kind === 'bold_italic' || span.kind === 'strike') &&
      span.children?.length &&
      spansContainComplexViews(span.children)
    ) {
      return true;
    }
  }
  return false;
}

function inlineSpansHaveComplexViews(text: string, hasPdfCitations: boolean): boolean {
  if (hasPdfCitations && text.includes('[')) return true;
  if (text.includes('@[')) return true;
  return spansContainComplexViews(parseInlineSpansCached(text));
}

/**
 * Returns true when a Markdown block can safely render inside the native iOS in-place
 * `TideHandInlineSelectableTextView` without losing interactive chips (favicons, file
 * pills, KaTeX trees, PDF citations, or task checkboxes).
 */
export function canUseInlineNativeTextBlock(block: RichContentBlock, options?: { hasPdfCitations?: boolean }): boolean {
  const hasPdf = Boolean(options?.hasPdfCitations);
  if (block.kind === 'paragraph' || block.kind === 'heading') {
    return !inlineSpansHaveComplexViews(block.text, hasPdf);
  }
  if (block.kind === 'list') {
    const items = block.richItems && block.richItems.length > 0 ? block.richItems : null;
    if (items) {
      for (const item of items) {
        if (item.checked !== undefined) return false;
        if (inlineSpansHaveComplexViews(item.text, hasPdf)) return false;
      }
      return true;
    }
    return block.items.every((text) => !inlineSpansHaveComplexViews(text, hasPdf));
  }
  return false;
}

function estimateBlockChars(block: RichContentBlock): number {
  if (block.kind === 'paragraph' || block.kind === 'heading' || block.kind === 'blockquote') {
    return block.text.length;
  }
  if (block.kind === 'list') {
    const items = block.richItems && block.richItems.length > 0 ? block.richItems.map((i) => i.text) : block.items;
    return items.reduce((sum, item) => sum + item.length + 4, 0);
  }
  return 0;
}

export type InlineSelectableBlockGroup =
  | {
      kind: 'inline_native_run';
      startBlockIndex: number;
      blocks: RichContentBlock[];
      segments: SelectableSegment[];
    }
  | {
      kind: 'standard_block';
      blockIndex: number;
      block: RichContentBlock;
    };

/**
 * Groups consecutive eligible settled Markdown blocks into continuous native iOS
 * `UITextView` runs so users can drag selection handles seamlessly across headings,
 * paragraphs, and list items right inside the chat stream.
 */
export function groupInlineSelectableMarkdownBlocks(
  blocks: readonly RichContentBlock[],
  options?: {
    enabled: boolean;
    hasPdfCitations?: boolean;
    trackHeadings?: boolean;
    maxRunChars?: number;
    density?: MobileProseDensity;
  },
): InlineSelectableBlockGroup[] {
  if (!options?.enabled || blocks.length === 0) {
    return blocks.map((block, blockIndex) => ({ kind: 'standard_block', blockIndex, block }));
  }

  const rhythm = resolveMobileProseRhythm(options.density);
  const maxChars = options.maxRunChars ?? MAX_INLINE_NATIVE_RUN_CHARS;
  const groups: InlineSelectableBlockGroup[] = [];
  let pendingBlocks: RichContentBlock[] = [];
  let pendingStart = 0;
  let pendingChars = 0;

  const flushPending = () => {
    if (pendingBlocks.length === 0) return;
    const segments: SelectableSegment[] = [];
    pendingBlocks.forEach((b, idx) => {
      appendBlockToSegments(segments, b, idx === 0, rhythm, idx > 0 ? pendingBlocks[idx - 1]?.kind : undefined);
    });
    groups.push({
      kind: 'inline_native_run',
      startBlockIndex: pendingStart,
      blocks: pendingBlocks,
      segments,
    });
    pendingBlocks = [];
    pendingChars = 0;
  };

  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    // Keep headings individually measurable when chat outline navigation is tracking offsets.
    const headingBlocked = Boolean(options.trackHeadings && block.kind === 'heading');
    const eligible =
      !headingBlocked && canUseInlineNativeTextBlock(block, { hasPdfCitations: options.hasPdfCitations });
    if (!eligible) {
      flushPending();
      groups.push({ kind: 'standard_block', blockIndex: i, block });
      continue;
    }

    const chars = estimateBlockChars(block);
    if (chars > maxChars) {
      flushPending();
      groups.push({ kind: 'standard_block', blockIndex: i, block });
      continue;
    }

    if (pendingBlocks.length > 0 && pendingChars + chars > maxChars) {
      flushPending();
    }
    if (pendingBlocks.length === 0) {
      pendingStart = i;
    }
    pendingBlocks.push(block);
    pendingChars += chars;
  }

  flushPending();
  return groups;
}
