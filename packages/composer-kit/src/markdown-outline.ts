/**
 * Cross-platform Markdown outline, heading slug matching, task-checkbox toggling,
 * and document word/reading-time statistics.
 */

export interface DocumentOutlineHeading {
  level: number;
  text: string;
  slug: string;
  line: number;
}

export interface MarkdownDocumentStats {
  /** Total word count (each CJK ideograph counts as 1 word; Latin/numeric tokens count as 1 word). */
  words: number;
  /** Visible non-frontmatter characters (excluding line breaks). */
  chars: number;
  /** Non-frontmatter line count. */
  lines: number;
  /** Estimated reading time in minutes (minimum 1 for non-empty text, 0 for empty). */
  readingMinutes: number;
}

const CJK_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g;
const LATIN_WORD_RE = /[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g;

/**
 * Generates a normalized anchor slug compatible with GitHub / Obsidian `#heading` links
 * while preserving CJK characters.
 */
export function slugifyMarkdownHeading(rawText: string): string {
  const stripped = rawText
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/[*_~]+/g, '')
    .trim()
    .toLowerCase();

  return stripped
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * Extracts H1–H6 ATX headings and Setext (`===`/`---`) headings from Markdown,
 * skipping YAML frontmatter and fenced code blocks (```` ``` ```` and `~~~`).
 */
export function extractDocumentOutline(content: string): DocumentOutlineHeading[] {
  const lines = content.split(/\r?\n/);
  const out: DocumentOutlineHeading[] = [];
  const slugCounts = new Map<string, number>();

  let inFrontmatter = false;
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;

  const pushHeading = (level: number, rawText: string, line: number) => {
    const cleanText = rawText.trim();
    if (!cleanText) return;
    const baseSlug = slugifyMarkdownHeading(cleanText) || `heading-${line}`;
    const count = slugCounts.get(baseSlug) ?? 0;
    slugCounts.set(baseSlug, count + 1);
    const slug = count === 0 ? baseSlug : `${baseSlug}-${count}`;
    out.push({ level, text: cleanText, slug, line });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (i === 0 && line.trim() === '---') {
      inFrontmatter = true;
      continue;
    }
    if (inFrontmatter) {
      if (line.trim() === '---') inFrontmatter = false;
      continue;
    }

    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch?.[1]) {
      const ch = fenceMatch[1][0] as '`' | '~';
      const len = fenceMatch[1].length;
      if (!fenceChar) {
        fenceChar = ch;
        fenceLen = len;
        continue;
      }
      if (fenceChar === ch && len >= fenceLen && line.trim().length === len) {
        fenceChar = null;
        fenceLen = 0;
        continue;
      }
    }
    if (fenceChar) continue;

    const atx = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (atx?.[1] && atx[2]) {
      pushHeading(atx[1].length, atx[2], i + 1);
      continue;
    }

    // Setext heading: non-empty line followed by `===` or `---` (not inside a list/quote).
    if (i + 1 < lines.length && line.trim() && !/^\s*[-*+>]|^\s*\d+\./.test(line)) {
      const next = (lines[i + 1] ?? '').trim();
      if (/^={3,}$/.test(next)) {
        pushHeading(1, line, i + 1);
        i += 1;
      } else if (/^-{3,}$/.test(next)) {
        pushHeading(2, line, i + 1);
        i += 1;
      }
    }
  }

  return out;
}

/**
 * Finds the best matching heading for a `#anchor` target (case-insensitive exact text or slug match).
 */
export function findOutlineHeadingByAnchor(
  headings: readonly DocumentOutlineHeading[],
  rawAnchor: string,
): DocumentOutlineHeading | undefined {
  const clean = rawAnchor.trim();
  if (!clean) return undefined;
  let decoded = clean;
  try {
    decoded = decodeURIComponent(clean);
  } catch {
    // Keep raw anchor when not percent-encoded.
  }
  const lower = decoded.toLowerCase();
  const targetSlug = slugifyMarkdownHeading(decoded);
  return (
    headings.find((h) => h.slug === lower) ??
    headings.find((h) => h.slug === targetSlug) ??
    headings.find((h) => h.text.toLowerCase() === lower) ??
    headings.find((h) => slugifyMarkdownHeading(h.text) === targetSlug)
  );
}

/**
 * Toggles the N-th Markdown task checkbox (`- [ ]` / `- [x]`) outside YAML frontmatter
 * and fenced code blocks. Returns the updated document string or `null` if unchanged.
 */
export function toggleMarkdownTaskCheckboxAt(content: string, targetIndex: number): string | null {
  if (targetIndex < 0) return null;
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.split(/\r?\n/);

  let inFrontmatter = false;
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let seen = 0;
  let changed = false;

  const updated = lines.map((line, i) => {
    if (changed) return line;
    if (i === 0 && line.trim() === '---') {
      inFrontmatter = true;
      return line;
    }
    if (inFrontmatter) {
      if (line.trim() === '---') inFrontmatter = false;
      return line;
    }
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch?.[1]) {
      const ch = fenceMatch[1][0] as '`' | '~';
      const len = fenceMatch[1].length;
      if (!fenceChar) {
        fenceChar = ch;
        fenceLen = len;
        return line;
      }
      if (fenceChar === ch && len >= fenceLen && line.trim().length === len) {
        fenceChar = null;
        fenceLen = 0;
        return line;
      }
    }
    if (fenceChar) return line;

    // Match unordered (`- [ ]`), ordered (`1. [ ]`), and blockquote-nested (`> - [ ]`) GFM task items.
    const m = line.match(/^((?:\s*>\s*)*\s*(?:[-*+]|\d+[.)])\s+)\[([ xX])\](\s+.*|$)$/);
    if (!m) return line;
    if (seen === targetIndex) {
      changed = true;
      const nextMark = m[2]?.toLowerCase() === 'x' ? ' ' : 'x';
      return `${m[1]}[${nextMark}]${m[3]}`;
    }
    seen += 1;
    return line;
  });

  return changed ? updated.join(eol) : null;
}

/**
 * Computes CJK-aware word count, character count, line count, and reading time (excluding YAML frontmatter).
 */
export function computeMarkdownDocumentStats(content: string): MarkdownDocumentStats {
  let body = content;
  if (body.startsWith('---\n') || body.startsWith('---\r\n')) {
    const close = body.slice(3).match(/\r?\n---(?:\r?\n|$)/);
    if (close && close.index !== undefined) {
      body = body.slice(3 + close.index + close[0].length);
    }
  }
  const trimmed = body.trim();
  if (!trimmed) {
    return { words: 0, chars: 0, lines: body ? body.split(/\r?\n/).length : 0, readingMinutes: 0 };
  }
  const cjkCount = (trimmed.match(CJK_RE) ?? []).length;
  const withoutCjk = trimmed.replace(CJK_RE, ' ');
  const latinCount = (withoutCjk.match(LATIN_WORD_RE) ?? []).length;
  const words = cjkCount + latinCount;
  const chars = trimmed.replace(/\r?\n/g, '').length;
  const lines = body.split(/\r?\n/).length;
  // Blend typical reading speed (~260 words/min across mixed CJK/English editorial prose).
  const readingMinutes = Math.max(1, Math.ceil(words / 260));
  return { words, chars, lines, readingMinutes };
}
