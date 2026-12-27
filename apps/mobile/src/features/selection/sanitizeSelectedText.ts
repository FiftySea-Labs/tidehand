/**
 * Strips Unicode Object Replacement Characters (`\uFFFC`) emitted by RN inline views
 * (favicons, file chips, mention pills), paired narrow non-breaking inline-code padding
 * sentinels (`\u202F\u2060` / `\u2060\u202F`, preserving standalone `\u202F` in prose
 * and source code), display-only zero-width break hints (`\u200B`), and Word Joiners
 * (`\u2060`), and normalizes CRLF line endings while preserving intentional alignment
 * tabs inside projected segments.
 */
export function stripInvisibleTextArtifacts(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .replace(/\u202F\u2060|\u2060\u202F/g, '')
    .replace(/\uFFFC/g, '')
    .replace(/[\u200B\u2060]/g, '')
    .replace(/\r\n?/g, '\n');
}

/**
 * Sanitizes selected text extracted from native iOS/Android text views before
 * writing to the OS clipboard, composer quote collar, side question, or share sheet.
 *
 * Removes invisible inline-view placeholders, normalizes CRLF line endings, and converts
 * native hanging-indent list-marker alignment tabs (`•\t`, `1.\t`, `[x]\t`) into single
 * spaces without altering tabs inside code blocks.
 */
export function sanitizeSelectedText(raw: string | null | undefined): string {
  const stripped = stripInvisibleTextArtifacts(raw);
  if (!stripped) return '';
  return stripped.replace(/(^|\n)([•◦]|\d+\.|\[[ x]\])\t/g, '$1$2 ');
}

/**
 * Trims edge whitespace from sanitized selected text and returns `null` when empty.
 */
export function normalizeSelectedExcerpt(raw: string | null | undefined): string | null {
  const clean = sanitizeSelectedText(raw).trim();
  return clean.length > 0 ? clean : null;
}

/**
 * Formats a side-question prompt that anchors the BOT strictly on a selected excerpt.
 */
export function buildExcerptSideQuestionPrompt(params: { prefix: string; excerpt: string; question: string }): string {
  const cleanExcerpt = sanitizeSelectedText(params.excerpt).trim();
  const cleanQuestion = params.question.trim();
  if (!cleanExcerpt) return cleanQuestion;
  const quotedLines = cleanExcerpt
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
  if (!cleanQuestion) return `${params.prefix}\n${quotedLines}`;
  return `${params.prefix}\n${quotedLines}\n\n${cleanQuestion}`;
}
