/**
 * Pure Markdown preprocessing helpers shared by Mobile & iPad Project viewers.
 */

export function stripProjectFrontmatter(content: string): string {
  const clean = content.startsWith('\uFEFF') ? content.slice(1) : content;
  const openMatch = /^---[ \t]*\r?\n/.exec(clean);
  if (!openMatch) return content;
  const rest = clean.slice(openMatch[0].length);
  const endMatch = /(?:^|\r?\n)---[ \t]*(?:\r?\n|$)/.exec(rest);
  if (!endMatch || endMatch.index === undefined) return content;
  return rest.slice(endMatch.index + endMatch[0].length).replace(/^\r?\n+/, '');
}

/**
 * Formats Obsidian-style `[[target]]` / `[[target|label]]` wiki-links for read-only
 * Markdown preview while strictly preserving fenced code blocks and inline code spans.
 */
export function formatProjectWikiLinksForPreview(content: string): string {
  const lines = content.split('\n');
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;

  const replaceSegment = (segment: string) =>
    segment.replace(/\[\[([^\]|\n]+?)(?:\|([^\]\n]+?))?\]\]/g, (_m, rawTarget: string, rawLabel?: string) => {
      const label = (rawLabel ?? rawTarget).trim();
      return label ? `\`${label.replace(/`/g, '')}\`` : '';
    });

  return lines
    .map((line) => {
      const fenceMatch = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
      if (fenceMatch?.[1]) {
        const ch = fenceMatch[1][0] as '`' | '~';
        const len = fenceMatch[1].length;
        if (!fenceChar) {
          fenceChar = ch;
          fenceLen = len;
          return line;
        }
        if (fenceChar === ch && len >= fenceLen && /^[ \t]*$/.test(line.slice(fenceMatch[0].length))) {
          fenceChar = null;
          fenceLen = 0;
        }
        return line;
      }
      if (fenceChar) return line;
      let out = '';
      let cursor = 0;
      while (cursor < line.length) {
        const tickStart = line.indexOf('`', cursor);
        if (tickStart === -1) {
          out += replaceSegment(line.slice(cursor));
          break;
        }
        if (tickStart > cursor) out += replaceSegment(line.slice(cursor, tickStart));
        let tickEnd = tickStart;
        while (tickEnd < line.length && line[tickEnd] === '`') tickEnd += 1;
        const delim = line.slice(tickStart, tickEnd);
        const closeIdx = line.indexOf(delim, tickEnd);
        if (closeIdx === -1) {
          out += line.slice(tickStart);
          break;
        }
        out += line.slice(tickStart, closeIdx + delim.length);
        cursor = closeIdx + delim.length;
      }
      return out;
    })
    .join('\n');
}
