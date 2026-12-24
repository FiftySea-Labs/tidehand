/**
 * Strips raw Markdown formatting tokens so single-line reply quote collars render clean human prose
 * instead of leaking `**bold**`, backticks, heading hashes, or link brackets, while preserving
 * intra-word underscores (`snake_case`, env vars) and inline `#` characters.
 */
export function stripMarkdownForQuotePreview(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, ' $1 ')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/\*\*(?!\s)(.*?)(?<!\s)\*\*/g, '$1')
    .replace(/(?<![\p{L}\p{N}_])__(?!\s)(.*?)(?<!\s)__(?![\p{L}\p{N}_])/gu, '$1')
    .replace(/\*(?!\s)(.*?)(?<!\s)\*/g, '$1')
    .replace(/(?<![\p{L}\p{N}_])_(?!\s)(.*?)(?<!\s)_(?![\p{L}\p{N}_])/gu, '$1')
    .replace(/~~(.*?)~~/g, '$1')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}
