import { chunkChannelText } from '../text-chunker';

const CJK_RE = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff]/;

export const WEIXIN_DEFAULT_CHUNK_LIMIT = 1800;

function removeMarkdownImages(markdown: string): string {
  let output = '';
  let offset = 0;
  while (offset < markdown.length) {
    const start = markdown.indexOf('![', offset);
    if (start < 0) return output + markdown.slice(offset);
    const altEnd = markdown.indexOf(']', start + 2);
    if (altEnd < 0) return output + markdown.slice(offset);
    if (markdown[altEnd + 1] !== '(') {
      output += markdown.slice(offset, altEnd + 1);
      offset = altEnd + 1;
      continue;
    }
    const destEnd = markdown.indexOf(')', altEnd + 2);
    if (destEnd < 0) return output + markdown.slice(offset);
    output += markdown.slice(offset, start);
    offset = destEnd + 1;
  }
  return output;
}

function filterPlainSegment(segment: string): string {
  return removeMarkdownImages(segment)
    .replace(/^#{5,6}\s+/gm, '')
    .replace(/~~([^~\n]+)~~/g, '$1')
    .replace(/(\*{1,3}|_{1,3})([^*_\n]+)\1/g, (whole, marker: string, body: string) =>
      CJK_RE.test(body) && marker.length !== 2 ? body : whole,
    );
}

function filterInlineCodeAware(line: string): string {
  let output = '';
  let offset = 0;
  while (offset < line.length) {
    const start = line.indexOf('`', offset);
    if (start < 0) return output + filterPlainSegment(line.slice(offset));
    output += filterPlainSegment(line.slice(offset, start));
    let markerEnd = start;
    while (line[markerEnd] === '`') markerEnd += 1;
    const marker = line.slice(start, markerEnd);
    const end = line.indexOf(marker, markerEnd);
    if (end < 0) return output + line.slice(start);
    output += line.slice(start, end + marker.length);
    offset = end + marker.length;
  }
  return output;
}

/**
 * Strips unsupported Markdown constructs for personal WeChat readability while
 * preserving fenced code blocks and inline code spans verbatim.
 */
export function filterWechatMarkdown(markdown: string): string {
  const lines = markdown.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  let inFence = false;
  return lines
    .map((line) => {
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        return line;
      }
      return inFence ? line : filterInlineCodeAware(line);
    })
    .join('')
    .trim();
}

/**
 * Splits text safely along Unicode code point boundaries (<= 1800 chars by default),
 * closing and reopening fenced code blocks across chunks when necessary.
 */
export function chunkWechatText(rawText: string, maxCodePoints = WEIXIN_DEFAULT_CHUNK_LIMIT): string[] {
  const limit = Math.max(200, Math.min(3400, Math.floor(maxCodePoints)));
  return chunkChannelText(rawText, { maxChars: limit });
}
