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
    // Support ASCII, Unicode (e.g. CJK), and quoted YAML keys, plus zero-indent sequence items (`- item`).
    if (/^(?:"[^"\n]+"|'[^'\n]+'|[^\s:#-][^:\n]*)\s*:/.test(line)) {
      hasKey = true;
      inBlock = true;
      continue;
    }
    if (inBlock && (/^[ \t]+/.test(line) || /^-\s+/.test(line))) continue;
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

export const MOBILE_PROJECT_WIKI_LINK_SCHEME = 'tidehand-wiki://';

/**
 * Decodes a `tidehand-wiki://` URL emitted by `formatProjectWikiLinksForPreview`.
 */
export function parseProjectWikiLinkUrl(url: string): string | null {
  if (!url.startsWith(MOBILE_PROJECT_WIKI_LINK_SCHEME)) return null;
  const encoded = url.slice(MOBILE_PROJECT_WIKI_LINK_SCHEME.length);
  if (!encoded) return null;
  try {
    return decodeURIComponent(encoded).trim() || null;
  } catch {
    return encoded.trim() || null;
  }
}

/**
 * Strips any `#heading` anchor and normalizes a raw wiki-link target into a
 * candidate relative file path stem for project lookup.
 */
export function normalizeProjectWikiTarget(rawTarget: string): { pathTarget: string; anchor?: string } {
  const trimmed = rawTarget.trim();
  const hashIdx = trimmed.indexOf('#');
  const rawPath = (hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed).trim();
  const anchor = hashIdx >= 0 ? trimmed.slice(hashIdx + 1).trim() || undefined : undefined;
  const pathTarget = rawPath.replace(/\\/g, '/').replace(/^\/+/, '');
  return { pathTarget, ...(anchor ? { anchor } : {}) };
}

/**
 * Matches a normalized wiki-link path target against candidate project file paths,
 * preferring exact path match, `.md`-appended path match, basename/stem match, or
 * path suffix match (case-insensitive).
 */
export function matchProjectWikiCandidate(pathTarget: string, candidateRelPaths: readonly string[]): string | null {
  const target = pathTarget.trim().replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  if (!target) return null;
  const withMd = target.endsWith('.md') || target.endsWith('.markdown') ? target : `${target}.md`;
  let stemHit: string | null = null;
  let suffixHit: string | null = null;
  for (const rel of candidateRelPaths) {
    const norm = rel.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
    if (norm === target || norm === withMd) return rel;
    const base = norm.includes('/') ? norm.slice(norm.lastIndexOf('/') + 1) : norm;
    const stem = base.replace(/\.(md|markdown)$/i, '');
    if (!stemHit && (base === target || base === withMd || stem === target)) {
      stemHit = rel;
    }
    if (!suffixHit && (norm.endsWith(`/${target}`) || norm.endsWith(`/${withMd}`))) {
      suffixHit = rel;
    }
  }
  return suffixHit ?? stemHit;
}

export function detectOpenWikiQuery(text: string, cursor: number): { start: number; query: string } | null {
  const before = text.slice(0, Math.max(0, Math.min(cursor, text.length)));
  const lastOpen = before.lastIndexOf('[[');
  if (lastOpen < 0) return null;
  const fragment = before.slice(lastOpen + 2);
  if (/[\]\n|]/.test(fragment) || fragment.length > 60) return null;
  return { start: lastOpen, query: fragment };
}

export interface MobileDocFindMatch {
  lineNumber: number;
  offset: number;
  length: number;
  preview: string;
}

export function findMatchesInMarkdown(content: string, rawQuery: string, limit = 40): MobileDocFindMatch[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return [];
  const lines = content.split('\n');
  const out: MobileDocFindMatch[] = [];
  let offset = 0;
  for (let i = 0; i < lines.length && out.length < limit; i++) {
    const line = lines[i] ?? '';
    const idx = line.toLowerCase().indexOf(q);
    if (idx >= 0) {
      out.push({
        lineNumber: i + 1,
        offset: offset + idx,
        length: q.length,
        preview: line.trim().slice(0, 120),
      });
    }
    offset += line.length + 1;
  }
  return out;
}

/**
 * Formats Obsidian-style `[[target]]` / `[[target|label]]` wiki-links into clickable
 * `tidehand-wiki://` Markdown links for preview while strictly preserving fenced code
 * blocks and inline code spans.
 */
export function formatProjectWikiLinksForPreview(content: string): string {
  const lines = content.split('\n');
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;

  const replaceSegment = (segment: string) =>
    segment.replace(/\[\[([^\]|\n]+?)(?:\|([^\]\n]+?))?\]\]/g, (_m, rawTarget: string, rawLabel?: string) => {
      const target = rawTarget.trim();
      const label = (rawLabel ?? target).trim().replace(/[[\]]/g, '');
      if (!target || !label) return '';
      return `[${label}](${MOBILE_PROJECT_WIKI_LINK_SCHEME}${encodeURIComponent(target)})`;
    });

  return lines
    .flatMap((line) => {
      const fenceMatch = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
      if (fenceMatch?.[1]) {
        const ch = fenceMatch[1][0] as '`' | '~';
        const len = fenceMatch[1].length;
        if (!fenceChar) {
          fenceChar = ch;
          fenceLen = len;
          return [line];
        }
        if (fenceChar === ch && len >= fenceLen && /^[ \t]*$/.test(line.slice(fenceMatch[0].length))) {
          fenceChar = null;
          fenceLen = 0;
        }
        return [line];
      }
      if (fenceChar) return [line];
      // Strip TideHand PDF highlight sync HTML comment anchors from display preview while keeping raw Markdown intact.
      if (/^[ \t]*<!--\s*\/?tidehand:hl:[a-zA-Z0-9_-]+\s*-->[ \t]*$/.test(line)) {
        return [];
      }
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
      return [out];
    })
    .join('\n');
}
