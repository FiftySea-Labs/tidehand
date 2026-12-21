/**
 * Sanitizes selected text extracted from native iOS/Android text views before
 * writing to the OS clipboard, composer quote collar, side question, or share sheet.
 *
 * Strips Unicode Object Replacement Characters (`\uFFFC`) emitted by RN inline views
 * (favicons, file chips, mention pills) and Word Joiners (`\u2060`), and normalizes
 * CRLF line endings.
 */
export function sanitizeSelectedText(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .replace(/\uFFFC/g, '')
    .replace(/\u2060/g, '')
    .replace(/\r\n?/g, '\n');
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
