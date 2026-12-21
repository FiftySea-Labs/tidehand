import { classifyInlineLink, renderMentionDisplayText, splitMentionSegments } from '@tidehand/composer-kit';
import type { SelectableSegment, SelectableSegmentStyle } from 'tidehand-selectable-text';
import { stripOuterInlineMarkdown, type InlineMarkdownSpan, type RichListItem } from '../bots/botChatStore';
import { parseInlineSpansCached, parseRichBlocksCached } from '../bots/richContentCache';
import type { RichContentBlock } from '../bots/richMarkdownBlocks';
import { sanitizeSelectedText } from './sanitizeSelectedText';

export const LIGHTWEIGHT_PROJECTION_CHAR_LIMIT = 24_000;
export const MAX_INLINE_NATIVE_RUN_CHARS = 4_000;

function pushSegment(
  out: SelectableSegment[],
  text: string,
  style: SelectableSegmentStyle,
  extra?: { indent?: number; paragraphSpacingBefore?: number; linkUrl?: string },
): void {
  const clean = sanitizeSelectedText(text);
  if (!clean) return;
  const indent = extra?.indent && extra.indent > 0 ? extra.indent : undefined;
  const paragraphSpacingBefore =
    extra?.paragraphSpacingBefore && extra.paragraphSpacingBefore > 0 ? extra.paragraphSpacingBefore : undefined;
  const linkUrl = extra?.linkUrl || undefined;
  const prev = out[out.length - 1];
  if (
    prev &&
    prev.style === style &&
    prev.indent === indent &&
    prev.paragraphSpacingBefore === undefined &&
    paragraphSpacingBefore === undefined &&
    prev.linkUrl === linkUrl
  ) {
    prev.text += clean;
    return;
  }
  out.push({
    text: clean,
    style,
    ...(indent !== undefined ? { indent } : {}),
    ...(paragraphSpacingBefore !== undefined ? { paragraphSpacingBefore } : {}),
    ...(linkUrl !== undefined ? { linkUrl } : {}),
  });
}

function appendMentionAwareText(
  out: SelectableSegment[],
  text: string,
  baseStyle: SelectableSegmentStyle,
  extra?: { indent?: number; paragraphSpacingBefore?: number },
): void {
  if (!text) return;
  const parts = splitMentionSegments(text);
  let first = true;
  for (const part of parts) {
    const segExtra = first ? extra : extra?.indent ? { indent: extra.indent } : undefined;
    first = false;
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
  extra?: { indent?: number; paragraphSpacingBefore?: number },
): void {
  if (!text) return;
  const mentionParts = splitMentionSegments(text);
  let first = true;
  for (const part of mentionParts) {
    const segExtra = first ? extra : extra?.indent ? { indent: extra.indent } : undefined;
    first = false;
    if (part.kind === 'mention') {
      pushSegment(out, part.text, 'mention', segExtra);
    } else if (part.text) {
      appendInlineSpans(out, parseInlineSpansCached(part.text), baseStyle, segExtra);
    }
  }
}

function appendInlineSpans(
  out: SelectableSegment[],
  spans: readonly InlineMarkdownSpan[],
  baseStyle: SelectableSegmentStyle,
  extra?: { indent?: number; paragraphSpacingBefore?: number },
): void {
  let first = true;
  for (const span of spans) {
    const segExtra = first ? extra : extra?.indent ? { indent: extra.indent } : undefined;
    first = false;
    switch (span.kind) {
      case 'bold_italic':
        pushSegment(out, span.text, baseStyle === 'body' ? 'bold_italic' : baseStyle, segExtra);
        break;
      case 'bold':
        pushSegment(out, span.text, baseStyle === 'body' ? 'bold' : baseStyle, segExtra);
        break;
      case 'italic':
        pushSegment(out, span.text, baseStyle === 'body' ? 'italic' : baseStyle, segExtra);
        break;
      case 'strike':
        pushSegment(out, span.text, 'strike', segExtra);
        break;
      case 'code':
        pushSegment(out, span.text, 'inline_code', segExtra);
        break;
      case 'math':
        pushSegment(out, span.text, 'inline_code', segExtra);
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
  return 'heading3';
}

function appendBlockToSegments(out: SelectableSegment[], block: RichContentBlock, isFirstBlock: boolean): void {
  const pushGap = () => {
    if (!isFirstBlock && out.length > 0) {
      pushSegment(out, '\n\n', 'body');
    }
  };

  if (block.kind === 'hr') {
    pushGap();
    pushSegment(out, '────────', 'muted');
    return;
  }

  if (block.kind === 'math') {
    pushGap();
    pushSegment(out, block.expression, 'code_block', { paragraphSpacingBefore: isFirstBlock ? 0 : 4 });
    return;
  }

  if (block.kind === 'image') {
    pushGap();
    const label = (block.alt || block.url || 'image').trim();
    pushSegment(out, `[${label}]`, 'muted');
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
      pushSegment(out, `${langLabel}\n`, 'muted');
    }
    pushSegment(out, block.code, 'code_block');
    return;
  }

  if (block.kind === 'heading') {
    pushGap();
    const style = headingStyleForLevel(block.level);
    appendRichInlineText(out, block.text, style, { paragraphSpacingBefore: isFirstBlock ? 0 : 4 });
    return;
  }

  if (block.kind === 'blockquote') {
    pushGap();
    const indent = Math.max(1, block.depth ?? 1) * 14;
    appendRichInlineText(out, block.text, 'quote', { indent });
    return;
  }

  if (block.kind === 'table') {
    pushGap();
    const headerLine = block.headers
      .map((h) => renderMentionDisplayText(stripOuterInlineMarkdown(h)).trim())
      .join('  ·  ');
    if (headerLine) {
      pushSegment(out, headerLine, 'bold');
    }
    for (const row of block.rows) {
      const cells = block.headers.map((_, idx) =>
        renderMentionDisplayText(stripOuterInlineMarkdown(row[idx] ?? '')).trim(),
      );
      pushSegment(out, `\n${cells.join('  ·  ')}`, 'body');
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
      const indent = item.depth > 0 ? item.depth * 16 : 0;
      const marker =
        item.checked !== undefined
          ? item.checked
            ? '[x] '
            : '[ ] '
          : item.ordered
            ? `${item.index ?? idx + 1}. `
            : item.depth % 2 === 1
              ? '◦ '
              : '• ';
      pushSegment(out, marker, 'muted', indent > 0 ? { indent } : undefined);
      appendRichInlineText(out, item.text, item.checked ? 'muted' : 'body', indent > 0 ? { indent } : undefined);
    });
    return;
  }

  // Paragraph
  pushGap();
  appendRichInlineText(out, block.text, 'body');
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
  options?: { mode?: SelectableProjectionMode },
): SelectableSegment[] {
  const mode = options?.mode ?? 'markdown';
  const cleaned = sanitizeSelectedText(rawText);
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
    appendBlockToSegments(out, block, idx === 0);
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

function inlineSpansHaveComplexViews(text: string, hasPdfCitations: boolean): boolean {
  if (hasPdfCitations && text.includes('[')) return true;
  if (text.includes('@[')) return true;
  const spans = parseInlineSpansCached(text);
  for (const span of spans) {
    if (span.kind === 'link' || span.kind === 'image' || span.kind === 'math') {
      return true;
    }
  }
  return false;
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
  },
): InlineSelectableBlockGroup[] {
  if (!options?.enabled || blocks.length === 0) {
    return blocks.map((block, blockIndex) => ({ kind: 'standard_block', blockIndex, block }));
  }

  const maxChars = options.maxRunChars ?? MAX_INLINE_NATIVE_RUN_CHARS;
  const groups: InlineSelectableBlockGroup[] = [];
  let pendingBlocks: RichContentBlock[] = [];
  let pendingStart = 0;
  let pendingChars = 0;

  const flushPending = () => {
    if (pendingBlocks.length === 0) return;
    const segments: SelectableSegment[] = [];
    pendingBlocks.forEach((b, idx) => {
      appendBlockToSegments(segments, b, idx === 0);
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
