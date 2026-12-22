import { renderMentionDisplayText } from './wire';

export const DEFAULT_SPEECH_MAX_CHUNK_CHARS = 320;
export const DEFAULT_SPEECH_MAX_TOTAL_CHARS = 24_000;
export const PROJECT_SPEECH_MAX_TOTAL_CHARS = 200_000;
export const DEFAULT_SPEECH_EXCERPT_MAX_CHARS = 96;

export type SpeechLanguageCode = 'zh-CN' | 'en-US';

export interface ProjectSpeechChunk {
  text: string;
  paragraphIndex: number;
  charStart: number;
}

export interface PreparedProjectSpeech {
  cleanedText: string;
  chunks: ProjectSpeechChunk[];
  startChunkIndex: number;
}

/**
 * Strips Markdown formatting, fenced code blocks, and math delimiters so on-device
 * speech synthesis reads natural prose cleanly without spelling out punctuation.
 *
 * Preserves structured `@[Label](kind:id)` display labels, numeric ranges such as
 * `10~20`, and currency expressions such as `$12.08 / $15.98`.
 */
export function stripMarkdownForSpeech(markdown: string): string {
  if (!markdown) return '';

  return (
    renderMentionDisplayText(markdown)
      // Remove fenced code blocks (backticks and tildes).
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/~~~[\s\S]*?~~~/g, ' ')
      // Unwrap inline code spans.
      .replace(/`([^`]+)`/g, '$1')
      // Drop markdown images and unwrap markdown links.
      .replace(/!\[[^\]]*\]\([^)]+\)/g, ' ')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      // Unwrap display and inline LaTeX math delimiters cleanly.
      .replace(/\$\$([\s\S]*?)\$\$/g, '$1')
      .replace(/\\\[([\s\S]*?)\\\]/g, '$1')
      .replace(/\\\(([^\n]*?)\\\)/g, '$1')
      // Guarded single-dollar inline math: avoids currency like `$12.08 / $15.98`.
      .replace(/(^|[^\w$\\])\$(?!\s)([^$\n]*?[^\s\\$])\$(?!\d)/g, '$1$2')
      // Strip headings, blockquotes, horizontal rules, and bullet markers.
      .replace(/^#{1,6}\s+/gm, '')
      .replace(/^\s*>\s?/gm, '')
      .replace(/^\s*[-*_]{3,}\s*$/gm, ' ')
      .replace(/^\s*[-*+]\s+/gm, '')
      // Strip strikethrough while keeping single `~` in numeric ranges like `10~20`.
      .replace(/~~([^~]+)~~/g, '$1')
      // Strip emphasis asterisks and standalone underscores.
      .replace(/\*{1,3}/g, ' ')
      .replace(/(^|[^\w])_{1,3}|_{1,3}(?=[^\w]|$)/g, '$1 ')
      // Collapse whitespace.
      .replace(/\s+/g, ' ')
      .trim()
  );
}

/**
 * Splits cleaned speech text into bounded chunks along sentence, clause, or
 * whitespace boundaries to prevent long-utterance stalls in desktop and mobile
 * speech engines.
 */
export function splitSpeechChunks(
  text: string,
  maxChunkChars = DEFAULT_SPEECH_MAX_CHUNK_CHARS,
  maxTotalChars = DEFAULT_SPEECH_MAX_TOTAL_CHARS,
): string[] {
  const normalized = text.replace(/\s+/g, ' ').trim().slice(0, maxTotalChars).trim();
  if (!normalized) return [];
  const limit = Math.max(40, Math.floor(maxChunkChars));
  const chunks: string[] = [];
  let cursor = 0;

  while (cursor < normalized.length) {
    while (cursor < normalized.length && normalized[cursor] === ' ') cursor += 1;
    if (cursor >= normalized.length) break;

    const remaining = normalized.length - cursor;
    if (remaining <= limit) {
      const tail = normalized.slice(cursor).trim();
      if (tail) chunks.push(tail);
      break;
    }

    const windowText = normalized.slice(cursor, cursor + limit + 1);
    let splitAt = -1;

    // 1. Prefer sentence boundary in the back half of the window.
    // For ASCII terminators (., !, ?), require whitespace, end-of-text, or a closing quote/bracket
    // after the punctuation so decimals/versions/filenames like v3.14 or AGENTS.md stay intact.
    const minPreferred = Math.floor(limit * 0.45);
    for (let i = limit; i >= minPreferred; i -= 1) {
      const ch = windowText[i - 1];
      if (ch === '。' || ch === '！' || ch === '？') {
        splitAt = i;
        break;
      }
      if (ch === '.' || ch === '!' || ch === '?') {
        const nextCh = windowText[i];
        if (
          nextCh === undefined ||
          nextCh === ' ' ||
          nextCh === ')' ||
          nextCh === ']' ||
          nextCh === '"' ||
          nextCh === "'" ||
          nextCh === '”' ||
          nextCh === '’'
        ) {
          splitAt = i;
          break;
        }
      }
    }

    // 2. Fall back to clause punctuation.
    if (splitAt === -1) {
      for (let i = limit; i >= minPreferred; i -= 1) {
        const ch = windowText[i - 1];
        if (ch === '，' || ch === '；' || ch === '、' || ch === ',' || ch === ';' || ch === ':') {
          splitAt = i;
          break;
        }
      }
    }

    // 3. Fall back to whitespace boundary.
    if (splitAt === -1) {
      const spaceIdx = windowText.lastIndexOf(' ', limit);
      if (spaceIdx >= minPreferred) {
        splitAt = spaceIdx;
      }
    }

    // 4. Hard slice if no punctuation/space exists.
    if (splitAt === -1) {
      splitAt = limit;
    }

    const piece = normalized.slice(cursor, cursor + splitAt).trim();
    if (piece) chunks.push(piece);
    cursor += splitAt;
  }

  return chunks;
}

/**
 * Builds a single-line truncated speech excerpt for floating Read Aloud controls.
 */
export function buildSpeechExcerpt(
  cleanedText: string,
  explicitExcerpt?: string,
  maxChars = DEFAULT_SPEECH_EXCERPT_MAX_CHARS,
): string {
  const source = (explicitExcerpt ?? cleanedText).replace(/\s+/g, ' ').trim();
  const limit = Math.max(8, Math.floor(maxChars));
  if (source.length <= limit) return source;
  return `${source.slice(0, limit - 1).trimEnd()}…`;
}

/**
 * Detects whether cleaned speech prose should use Chinese (`zh-CN`) or English (`en-US`)
 * synthesis voice selection.
 */
export function detectSpeechLanguage(text: string): SpeechLanguageCode {
  return /[\u4e00-\u9fff]/.test(text) ? 'zh-CN' : 'en-US';
}

const TABLE_SEPARATOR_LINE_RE = /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/;
const YAML_KEY_LINE_RE = /^(?:[A-Za-z_][A-Za-z0-9_.-]*|["'][^"']+["'])\s*:(?:\s|$)/;
const MARKDOWN_HEADING_RE = /^#{1,6}\s/;

function isLikelyYamlFrontmatterBody(rawBody: string): boolean {
  const lines = rawBody.split(/\r?\n/);
  if (lines.length === 0 || lines[0]!.trim().length === 0) return false;
  let hasMapping = false;
  let sawBlankLine = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      sawBlankLine = true;
      continue;
    }
    if (MARKDOWN_HEADING_RE.test(trimmed)) return false;
    if (trimmed.startsWith('#')) continue;
    if (YAML_KEY_LINE_RE.test(line)) {
      hasMapping = true;
      continue;
    }
    const isIndented = /^[ \t]+/.test(line);
    const isListItem = /^[ \t]*-\s+/.test(line);
    if (isIndented || isListItem) {
      if (!hasMapping) return false;
      continue;
    }
    if (sawBlankLine || !isIndented) return false;
  }
  return hasMapping;
}

function stripYamlFrontmatterWithOffset(markdown: string): { body: string; offset: number } {
  const hasBom = markdown.startsWith('\uFEFF');
  const startIdx = hasBom ? 1 : 0;
  const rest = markdown.slice(startIdx);
  const openMatch = /^---[ \t]*\r?\n/.exec(rest);
  if (!openMatch) return { body: rest, offset: startIdx };
  const afterOpen = rest.slice(openMatch[0].length);
  const closeMatch = /(?:^|\r?\n)---[ \t]*(?:\r?\n|$)/.exec(afterOpen);
  if (!closeMatch || closeMatch.index === undefined) return { body: rest, offset: startIdx };
  const frontmatterBody = afterOpen.slice(0, closeMatch.index);
  if (!isLikelyYamlFrontmatterBody(frontmatterBody)) {
    return { body: rest, offset: startIdx };
  }
  const consumed = openMatch[0].length + closeMatch.index + closeMatch[0].length;
  return { body: rest.slice(consumed), offset: startIdx + consumed };
}

function cleanWikiLinksForSpeech(input: string): string {
  return input.replace(/!?\[\[([^\]|\n]+?)(?:\|([^\]\n]+?))?\]\]/g, (full, rawTarget: string, rawAlias?: string) => {
    if (full.startsWith('!')) return ' ';
    const alias = rawAlias?.trim();
    if (alias) return alias;
    const target = rawTarget.trim();
    const hashIdx = target.indexOf('#');
    if (hashIdx === 0) return target.slice(1).trim();
    if (hashIdx > 0) return target.slice(0, hashIdx).trim();
    return target;
  });
}

function cleanProjectParagraphForSpeech(rawParagraph: string): string {
  const withoutTableDividers = rawParagraph
    .split(/\r?\n/)
    .filter((line) => !TABLE_SEPARATOR_LINE_RE.test(line))
    .map((line) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('|') && trimmed.endsWith('|') && trimmed.length > 2) {
        return trimmed
          .slice(1, -1)
          .split('|')
          .map((cell) => cell.trim())
          .filter(Boolean)
          .join(', ');
      }
      return line;
    })
    .join('\n');
  return stripMarkdownForSpeech(cleanWikiLinksForSpeech(withoutTableDividers));
}

/**
 * Strips YAML frontmatter, resolves `[[Target#Heading|Alias]]` wiki-links, skips
 * fenced code blocks and Markdown table separator rows, and splits long Project
 * Markdown documents into speech chunks up to `200_000` characters with source
 * paragraph and character-offset metadata.
 */
export function prepareProjectMarkdownForSpeech(
  markdown: string,
  options?: {
    startOffset?: number;
    startParagraphIndex?: number;
    maxChunkChars?: number;
    maxTotalChars?: number;
  },
): PreparedProjectSpeech {
  if (!markdown) return { cleanedText: '', chunks: [], startChunkIndex: 0 };

  const maxChunkChars = options?.maxChunkChars ?? DEFAULT_SPEECH_MAX_CHUNK_CHARS;
  const maxTotalChars = Math.max(maxChunkChars, Math.floor(options?.maxTotalChars ?? PROJECT_SPEECH_MAX_TOTAL_CHARS));

  const { body, offset: bodyStartOffset } = stripYamlFrontmatterWithOffset(markdown);
  const lines = body.split(/\r?\n/);

  // Group non-code lines into blank-line-separated paragraphs while preserving exact source offsets.
  const paragraphs: Array<{ text: string; paragraphIndex: number; charStart: number }> = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let curLines: string[] = [];
  let curStart = bodyStartOffset;
  let cursor = bodyStartOffset;
  let paragraphIndex = 0;

  const flushParagraph = () => {
    if (curLines.length === 0) return;
    const raw = curLines.join('\n');
    const cleaned = cleanProjectParagraphForSpeech(raw);
    if (cleaned) {
      paragraphs.push({ text: cleaned, paragraphIndex, charStart: curStart });
      paragraphIndex += 1;
    }
    curLines = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const lineStart = cursor;
    // Advance cursor past line + newline separator (`\n` or `\r\n`).
    const rawSliceIdx = markdown.indexOf('\n', lineStart);
    cursor = rawSliceIdx >= 0 ? rawSliceIdx + 1 : markdown.length;

    const fenceMatch = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch?.[1]) {
      const ch = fenceMatch[1][0] as '`' | '~';
      const len = fenceMatch[1].length;
      if (!fenceChar) {
        if (!(ch === '`' && line.slice(fenceMatch[0].length).includes('`'))) {
          flushParagraph();
          fenceChar = ch;
          fenceLen = len;
          continue;
        }
      } else if (fenceChar === ch && len >= fenceLen && /^[ \t]*$/.test(line.slice(fenceMatch[0].length))) {
        fenceChar = null;
        fenceLen = 0;
        continue;
      }
    }
    if (fenceChar) continue;

    if (line.trim().length === 0) {
      flushParagraph();
      continue;
    }

    if (curLines.length === 0) {
      curStart = lineStart;
    }
    curLines.push(line);
  }
  flushParagraph();

  if (paragraphs.length === 0) {
    return { cleanedText: '', chunks: [], startChunkIndex: 0 };
  }

  // Apply startParagraphIndex / startOffset filtering BEFORE enforcing the 200k-char cap so
  // very long documents (> 200k chars) can start reading cleanly at any later offset.
  let startParaIdx = 0;
  if (typeof options?.startParagraphIndex === 'number' && options.startParagraphIndex > 0) {
    const hit = paragraphs.findIndex((p) => p.paragraphIndex >= options.startParagraphIndex!);
    startParaIdx = hit >= 0 ? hit : Math.max(0, paragraphs.length - 1);
  } else if (typeof options?.startOffset === 'number' && options.startOffset > 0) {
    let hit = 0;
    for (let i = 0; i < paragraphs.length; i += 1) {
      if (paragraphs[i]!.charStart <= options.startOffset) hit = i;
      else break;
    }
    startParaIdx = hit;
  }

  const chunks: ProjectSpeechChunk[] = [];
  let totalChars = 0;
  for (let pIdx = startParaIdx; pIdx < paragraphs.length; pIdx += 1) {
    const para = paragraphs[pIdx]!;
    const budget = maxTotalChars - totalChars;
    if (budget <= 0) break;
    const subChunks = splitSpeechChunks(para.text, maxChunkChars, budget);
    let localOffset = 0;
    for (const piece of subChunks) {
      chunks.push({
        text: piece,
        paragraphIndex: para.paragraphIndex,
        charStart: para.charStart + localOffset,
      });
      totalChars += piece.length + 1;
      localOffset += piece.length + 1;
    }
  }

  let startChunkIndex = 0;
  if (
    !(typeof options?.startParagraphIndex === 'number' && options.startParagraphIndex > 0) &&
    typeof options?.startOffset === 'number' &&
    options.startOffset > 0
  ) {
    let hit = 0;
    for (let i = 0; i < chunks.length; i += 1) {
      if (chunks[i]!.charStart <= options.startOffset) hit = i;
      else break;
    }
    startChunkIndex = hit;
  }

  return {
    cleanedText: chunks.map((c) => c.text).join(' '),
    chunks,
    startChunkIndex,
  };
}
