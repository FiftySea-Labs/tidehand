/**
 * Pure Markdown preprocessing helpers shared by Mobile & iPad Project viewers.
 */

export interface ProjectFrontmatterInspection {
  hasFrontmatter: boolean;
  hasBom: boolean;
  frontmatterBlock: string;
  inner: string;
  trailingSeparator: string;
  body: string;
}

function isValidFrontmatterInner(inner: string): boolean {
  const lines = inner.length > 0 ? inner.split(/\r?\n/) : [];
  let hasKey = false;
  let inBlock = false;
  for (const line of lines) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (/^[A-Za-z0-9_.-]+\s*:/.test(line)) {
      hasKey = true;
      inBlock = true;
      continue;
    }
    if (inBlock && /^[ \t]+/.test(line)) continue;
    return false;
  }
  return hasKey;
}

/**
 * Inspects a Markdown document for a valid leading YAML frontmatter block,
 * rejecting plain Markdown prose wrapped between two `---` horizontal rules.
 */
export function inspectProjectFrontmatter(content: string): ProjectFrontmatterInspection {
  const hasBom = content.startsWith('\uFEFF');
  const clean = hasBom ? content.slice(1) : content;
  const openMatch = /^---[ \t]*\r?\n/.exec(clean);
  if (!openMatch) {
    return { hasFrontmatter: false, hasBom, frontmatterBlock: '', inner: '', trailingSeparator: '', body: content };
  }
  const rest = clean.slice(openMatch[0].length);
  const endMatch = /(?:^|\r?\n)---[ \t]*(?:\r?\n|$)/.exec(rest);
  if (!endMatch || endMatch.index === undefined) {
    return { hasFrontmatter: false, hasBom, frontmatterBlock: '', inner: '', trailingSeparator: '', body: content };
  }
  const inner = rest.slice(0, endMatch.index);
  if (!isValidFrontmatterInner(inner)) {
    return { hasFrontmatter: false, hasBom, frontmatterBlock: '', inner: '', trailingSeparator: '', body: content };
  }
  const afterCloseIdx = openMatch[0].length + endMatch.index + endMatch[0].length;
  const trailingSeparator = /^\r?\n+/.exec(clean.slice(afterCloseIdx))?.[0] ?? '';
  const splitIdx = afterCloseIdx + trailingSeparator.length;
  return {
    hasFrontmatter: true,
    hasBom,
    frontmatterBlock: `${hasBom ? '\uFEFF' : ''}${clean.slice(0, splitIdx)}`,
    inner,
    trailingSeparator,
    body: clean.slice(splitIdx),
  };
}

/**
 * Splits a Markdown document into its verbatim leading YAML frontmatter block
 * (including closing delimiter and trailing newlines) and the remaining body.
 * Returns an empty `frontmatterBlock` when no valid leading frontmatter exists.
 */
export function splitProjectFrontmatter(content: string): { frontmatterBlock: string; body: string } {
  const { frontmatterBlock, body } = inspectProjectFrontmatter(content);
  return { frontmatterBlock, body };
}

/**
 * Recombines a preserved YAML frontmatter block with an edited Markdown body.
 */
export function joinProjectFrontmatter(frontmatterBlock: string, body: string): string {
  if (!frontmatterBlock) return body;
  if (!body) return frontmatterBlock;
  if (frontmatterBlock.endsWith('\n')) return `${frontmatterBlock}${body}`;
  return `${frontmatterBlock}\n\n${body}`;
}

export function stripProjectFrontmatter(content: string): string {
  return splitProjectFrontmatter(content).body;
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
