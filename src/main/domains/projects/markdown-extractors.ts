/**
 * Code-fence-aware Markdown extractors for Obsidian-compatible knowledge indexing:
 * - Inline `#tags` (including nested `#parent/child` and Unicode/CJK tags)
 * - YAML frontmatter `aliases` / `alias`
 * - Markdown task checkboxes (`- [ ]` / `- [x]`) with optional due date & inline tags
 */

import type { ProjectFrontmatterValue, ProjectIndexedTaskItem } from '../../../shared/projects';
import { extractFrontmatterSlices } from './frontmatter';

const MAX_INLINE_TAGS_PER_FILE = 64;
const MAX_ALIASES_PER_FILE = 24;
const MAX_TASKS_PER_FILE = 120;

const INLINE_TAG_RE =
  /(?:^|[\s([（【,;，；])#([A-Za-z\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af][A-Za-z0-9_\-/\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]{0,63})/g;
const TASK_LINE_RE = /^(\s*(?:[-*+]|\d+[.)])\s+)\[([ xX])\]\s+(.+)$/;
const TASK_DUE_RE = /(?:📅|🗓️?|@due\(|due::\s*|due:)\s*(\d{4}-\d{2}-\d{2})\)?/i;

function stripInlineCodeAndUrls(line: string): string {
  return line
    .replace(/`[^`]*`/g, ' ')
    .replace(/https?:\/\/[^\s)]+/gi, ' ')
    .replace(/\[[^\]]*\]\([^)]*\)/g, ' ');
}

function normalizeTag(raw: string): string | undefined {
  const clean = raw
    .trim()
    .replace(/^#+/, '')
    .replace(/\/+$/g, '')
    .replace(/\/{2,}/g, '/');
  if (!clean || clean.length > 64) return undefined;
  // Ignore pure hex color codes like #fff, #1a2b3c
  if (/^[0-9a-fA-F]{3}$|^[0-9a-fA-F]{6}$|^[0-9a-fA-F]{8}$/.test(clean)) return undefined;
  // Ignore pure numbers like #123
  if (/^\d+$/.test(clean)) return undefined;
  return clean;
}

/**
 * Iterates body lines while tracking fenced code blocks (` ``` ` / `~~~`) and returning
 * 1-based source file line numbers (accounting for stripped YAML frontmatter).
 */
function forEachProseLine(rawMarkdown: string, visitor: (line: string, lineNumber: number) => void): void {
  const { body } = extractFrontmatterSlices(rawMarkdown);
  const prefixLen = rawMarkdown.length - body.length;
  const bodyStartLine = prefixLen > 0 ? rawMarkdown.slice(0, prefixLen).split('\n').length : 1;
  const lines = body.split(/\r?\n/);

  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (!inFence) {
      const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (open && !(open[1]![0] === '`' && open[2]!.includes('`'))) {
        inFence = true;
        fenceChar = open[1]![0]!;
        fenceLen = open[1]!.length;
        continue;
      }
    } else {
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
      if (close && close[1]![0] === fenceChar && close[1]!.length >= fenceLen) {
        inFence = false;
      }
      continue;
    }
    visitor(line, bodyStartLine + i);
  }
}

export function extractInlineMarkdownTags(rawMarkdown: string): string[] {
  const tags = new Set<string>();
  forEachProseLine(rawMarkdown, (line) => {
    if (tags.size >= MAX_INLINE_TAGS_PER_FILE) return;
    // Skip ATX headings (`# Heading`) — heading marks are followed by whitespace, not tag chars,
    // but stripping leading heading hashes keeps safety airtight.
    const withoutHeading = line.replace(/^\s*#{1,6}\s+/, '');
    const cleaned = stripInlineCodeAndUrls(withoutHeading);
    INLINE_TAG_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = INLINE_TAG_RE.exec(cleaned)) !== null) {
      const tag = normalizeTag(m[1] ?? '');
      if (tag) {
        tags.add(tag);
        if (tags.size >= MAX_INLINE_TAGS_PER_FILE) break;
      }
    }
  });
  return [...tags];
}

export function extractFrontmatterAliases(fm?: Record<string, ProjectFrontmatterValue>): string[] {
  if (!fm) return [];
  const raw = fm.aliases ?? fm.alias;
  if (raw === undefined || raw === null) return [];
  const items = Array.isArray(raw) ? raw : String(raw).split(/[,，]/);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const clean = String(item).trim().slice(0, 120);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= MAX_ALIASES_PER_FILE) break;
  }
  return out;
}

export function extractMarkdownTasks(rawMarkdown: string): ProjectIndexedTaskItem[] {
  const tasks: ProjectIndexedTaskItem[] = [];
  forEachProseLine(rawMarkdown, (line, lineNumber) => {
    if (tasks.length >= MAX_TASKS_PER_FILE) return;
    const m = TASK_LINE_RE.exec(line);
    if (!m) return;
    const checked = m[2]!.toLowerCase() === 'x';
    const rawText = (m[3] ?? '').trim();
    if (!rawText) return;
    const dueMatch = TASK_DUE_RE.exec(rawText);
    const dueDate = dueMatch?.[1];
    const inlineTags: string[] = [];
    const cleaned = stripInlineCodeAndUrls(rawText);
    INLINE_TAG_RE.lastIndex = 0;
    let tm: RegExpExecArray | null;
    while ((tm = INLINE_TAG_RE.exec(cleaned)) !== null) {
      const tag = normalizeTag(tm[1] ?? '');
      if (tag && !inlineTags.includes(tag)) inlineTags.push(tag);
    }
    tasks.push({
      lineNumber,
      text: rawText.slice(0, 280),
      checked,
      ...(dueDate ? { dueDate } : {}),
      ...(inlineTags.length > 0 ? { tags: inlineTags } : {}),
    });
  });
  return tasks;
}

/**
 * Merges YAML frontmatter tags and body inline tags into a deduplicated list.
 */
export function collectAllTagsForRecord(
  fm?: Record<string, ProjectFrontmatterValue>,
  inlineTags?: readonly string[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (raw: string) => {
    const clean = normalizeTag(raw);
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(clean);
  };
  if (fm) {
    const raw = fm.tags ?? fm.tag;
    if (Array.isArray(raw)) {
      for (const item of raw) add(String(item));
    } else if (typeof raw === 'string') {
      for (const item of raw.split(/[,，\s]+/)) add(item);
    }
  }
  for (const tag of inlineTags ?? []) add(tag);
  return out;
}

/**
 * Checks whether a tag matches a filter needle (exact match OR nested prefix match:
 * filter `work` matches both `work` and `work/daily`, or substring match).
 */
export function tagMatchesFilter(tag: string, rawNeedle: string): boolean {
  const t = tag.toLowerCase().replace(/^#+/, '');
  const n = rawNeedle.toLowerCase().replace(/^#+/, '').trim();
  if (!n) return true;
  return t === n || t.startsWith(`${n}/`) || t.includes(n);
}
