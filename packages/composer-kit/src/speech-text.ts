import { renderMentionDisplayText } from './wire';

export const DEFAULT_SPEECH_MAX_CHUNK_CHARS = 320;
export const DEFAULT_SPEECH_MAX_TOTAL_CHARS = 24_000;
export const DEFAULT_SPEECH_EXCERPT_MAX_CHARS = 96;

export type SpeechLanguageCode = 'zh-CN' | 'en-US';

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
