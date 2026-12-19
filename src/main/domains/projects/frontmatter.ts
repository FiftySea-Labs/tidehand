import { Document, isMap, parseDocument } from 'yaml';
import { HostError } from '../../../shared/host';
import type {
  FrontmatterValue,
  ProjectDirectoryPropertySchema,
  ProjectFrontmatterValue,
  ProjectManifestV1,
} from '../../../shared/projects';
import { normalizeProjectRelPath } from '../../policy/project-scope';

const FRONTMATTER_KEY_RE = /^([a-zA-Z0-9_.-]+):(.*)$/;
const VALID_KEY_RE = /^[a-zA-Z0-9_.-]+$/;
const NUMBER_RE = /^-?\d+(?:\.\d+)?$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

export type ParsedFrontmatterMap = Record<string, FrontmatterValue>;
export type DisplayFrontmatterMap = Record<string, string | string[] | number | boolean>;

function detectEol(text: string): '\r\n' | '\n' {
  const idx = text.indexOf('\n');
  if (idx > 0 && text[idx - 1] === '\r') return '\r\n';
  return '\n';
}

function unquoteYamlString(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\(["\\ntr])/g, (_, ch: string) => (ch === 'n' ? '\n' : ch === 't' ? '\t' : ch === 'r' ? '\r' : ch));
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function stripInlineComment(raw: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === '\\' && inDouble) {
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(raw[i - 1]!))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function splitInlineYamlArray(inner: string): string[] {
  const items: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === '\\' && inDouble && i + 1 < inner.length) {
      current += ch + inner[i + 1]!;
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (ch === ',' && !inSingle && !inDouble) {
      const cleaned = unquoteYamlString(current);
      if (cleaned) items.push(cleaned);
      current = '';
      continue;
    }
    current += ch;
  }
  const tail = unquoteYamlString(current);
  if (tail) items.push(tail);
  return items;
}

function parseYamlScalar(rawInput: string): FrontmatterValue {
  const trimmed = stripInlineComment(rawInput).trim();
  if (!trimmed || trimmed === 'null' || trimmed === '~') return null;
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return splitInlineYamlArray(trimmed.slice(1, -1));
  }
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return unquoteYamlString(trimmed);
  }
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (ISO_DATE_RE.test(trimmed)) return trimmed;
  if (NUMBER_RE.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  return trimmed;
}

function locateFrontmatterBlock(content: string): {
  eol: '\r\n' | '\n';
  headerEndIdx: number;
  blockText: string;
  bodyText: string;
} | null {
  const eol = detectEol(content);
  if (!content.startsWith('---\n') && !content.startsWith('---\r\n')) return null;
  const openLen = content.startsWith('---\r\n') ? 5 : 4;
  const rest = content.slice(openLen);
  // Empty frontmatter block (`---\n---`)
  if (rest.startsWith('---') && (rest.length === 3 || rest[3] === '\n' || rest[3] === '\r')) {
    const closeMatch = rest.match(/^---(?:\r?\n|$)/);
    const consumed = closeMatch ? closeMatch[0].length : 3;
    return {
      eol,
      headerEndIdx: openLen + consumed,
      blockText: '',
      bodyText: rest.slice(consumed),
    };
  }
  const endMatch = rest.match(/\r?\n---(?:\r?\n|$)/);
  if (!endMatch || endMatch.index === undefined) return null;
  const blockText = rest.slice(0, endMatch.index);
  const bodyStart = endMatch.index + endMatch[0].length;
  return {
    eol,
    headerEndIdx: openLen + bodyStart,
    blockText,
    bodyText: rest.slice(bodyStart),
  };
}

/**
 * Full-featured zero-dependency YAML frontmatter parser supporting scalars,
 * quoted strings with escapes, booleans, numbers, dates, null values,
 * inline bracketed lists, and multi-line `- item` YAML lists.
 */
export function parseMarkdownFrontmatterFull(content: string): ParsedFrontmatterMap | undefined {
  const located = locateFrontmatterBlock(content);
  if (!located || !located.blockText.trim()) return undefined;

  const lines = located.blockText.split(/\r?\n/);
  const result: ParsedFrontmatterMap = {};

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    if (!rawLine.trim() || rawLine.trimStart().startsWith('#')) continue;
    // Skip indented nested lines not directly following a list key
    if (/^\s/.test(rawLine)) continue;

    const match = FRONTMATTER_KEY_RE.exec(rawLine);
    if (!match) continue;
    const key = match[1]!;
    const rawVal = stripInlineComment(match[2] ?? '').trim();

    if (!rawVal) {
      // Collect following indented `- item` list lines (if any).
      const listItems: string[] = [];
      let sawNestedObject = false;
      let j = i + 1;
      while (j < lines.length) {
        const nextLine = lines[j]!;
        if (!nextLine.trim() || nextLine.trimStart().startsWith('#')) {
          j += 1;
          continue;
        }
        if (!/^\s/.test(nextLine)) break;
        const itemMatch = /^\s+-\s*(.*)$/.exec(nextLine);
        if (itemMatch) {
          const itemRaw = stripInlineComment(itemMatch[1] ?? '').trim();
          const parsedItem = unquoteYamlString(itemRaw);
          if (parsedItem) listItems.push(parsedItem);
        } else {
          sawNestedObject = true;
        }
        j += 1;
      }
      if (listItems.length > 0) {
        result[key] = listItems;
        i = j - 1;
      } else if (sawNestedObject) {
        // Leave untouched complex nested YAML blocks out of flat scalar table map.
        i = j - 1;
      } else {
        result[key] = null;
      }
      continue;
    }

    result[key] = parseYamlScalar(rawVal);
  }

  return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * Backwards-compatible frontmatter parser returning display-safe non-null values
 * for `ProjectFileEntry` and `ProjectFileReadResult`.
 */
export function parseMarkdownFrontmatter(content: string): DisplayFrontmatterMap | undefined {
  const full = parseMarkdownFrontmatterFull(content);
  if (!full) return undefined;
  const out: DisplayFrontmatterMap = {};
  for (const [key, val] of Object.entries(full)) {
    if (val === null) continue;
    out[key] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function formatYamlString(val: string): string {
  if (val === '') return '""';
  const needsQuotes =
    /^\s|\s$/.test(val) ||
    val === 'true' ||
    val === 'false' ||
    val === 'null' ||
    val === '~' ||
    NUMBER_RE.test(val) ||
    /[:#[\]{}&*!|>'"%@`,?\n\r]/.test(val);
  if (!needsQuotes) return val;
  const escaped = val
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
  return `"${escaped}"`;
}

function formatYamlEntry(
  key: string,
  value: FrontmatterValue,
  eol: '\r\n' | '\n',
  preferMultilineList = false,
): string {
  if (value === null) {
    return `${key}: null`;
  }
  if (typeof value === 'boolean' || typeof value === 'number') {
    return `${key}: ${String(value)}`;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return `${key}: []`;
    if (preferMultilineList || value.length > 4 || value.some((item) => item.includes(',') || item.length > 28)) {
      return `${key}:${eol}${value.map((item) => `  - ${formatYamlString(item)}`).join(eol)}`;
    }
    return `${key}: [${value.map((item) => formatYamlString(item)).join(', ')}]`;
  }
  return `${key}: ${formatYamlString(value)}`;
}

interface FrontmatterSegment {
  kind: 'raw' | 'entry';
  key?: string;
  lines: string[];
  wasMultilineList?: boolean;
}

function segmentFrontmatterLines(lines: string[]): FrontmatterSegment[] {
  const segments: FrontmatterSegment[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim() || line.trimStart().startsWith('#') || /^\s/.test(line)) {
      segments.push({ kind: 'raw', lines: [line] });
      i += 1;
      continue;
    }
    const match = FRONTMATTER_KEY_RE.exec(line);
    if (!match) {
      segments.push({ kind: 'raw', lines: [line] });
      i += 1;
      continue;
    }
    const key = match[1]!;
    const entryLines = [line];
    let wasMultilineList = false;
    let j = i + 1;
    while (j < lines.length) {
      const next = lines[j]!;
      if (/^\s/.test(next) && next.trim().length > 0) {
        if (/^\s+-\s/.test(next)) wasMultilineList = true;
        entryLines.push(next);
        j += 1;
      } else {
        break;
      }
    }
    segments.push({ kind: 'entry', key, lines: entryLines, wasMultilineList });
    i = j;
  }
  return segments;
}

/**
 * Format-preserving Markdown frontmatter patcher:
 * - Preserves original line endings (`\n` vs `\r\n`), existing key order, comments,
 *   and untouched complex/nested YAML keys.
 * - Prepends a clean `---` block when the document has no frontmatter yet.
 * - Passing `undefined` deletes a key; passing `null` deletes a key cleanly.
 */
export function patchMarkdownFrontmatter(
  sourceText: string,
  patch: Record<string, FrontmatterValue | undefined>,
): string {
  const normalizedEntries: Array<[string, FrontmatterValue | undefined]> = [];
  for (const [rawKey, rawVal] of Object.entries(patch)) {
    const key = rawKey.trim();
    if (!key || !VALID_KEY_RE.test(key)) {
      throw new HostError('INVALID_FIELD', { field: 'patch', key: rawKey });
    }
    if (
      rawVal !== undefined &&
      rawVal !== null &&
      typeof rawVal !== 'string' &&
      typeof rawVal !== 'number' &&
      typeof rawVal !== 'boolean' &&
      !(Array.isArray(rawVal) && rawVal.every((item) => typeof item === 'string'))
    ) {
      throw new HostError('INVALID_FIELD', { field: 'patch', key });
    }
    const cleanVal = Array.isArray(rawVal) ? rawVal.map((item) => item.trim()).filter(Boolean) : rawVal;
    normalizedEntries.push([key, cleanVal]);
  }
  if (normalizedEntries.length === 0) return sourceText;

  const located = locateFrontmatterBlock(sourceText);
  if (!located) {
    const eol = detectEol(sourceText);
    const createdLines: string[] = [];
    for (const [key, val] of normalizedEntries) {
      if (val === undefined || val === null) continue;
      createdLines.push(formatYamlEntry(key, val, eol));
    }
    if (createdLines.length === 0) return sourceText;
    const prefix = `---${eol}${createdLines.join(eol)}${eol}---${eol}`;
    const separator = sourceText.startsWith('\n') || sourceText.startsWith('\r\n') || !sourceText ? '' : eol;
    return `${prefix}${separator}${sourceText}`;
  }

  const { eol, blockText, bodyText } = located;
  const rawLines = blockText ? blockText.split(/\r?\n/) : [];
  const segments = segmentFrontmatterLines(rawLines);
  const patchMap = new Map<string, FrontmatterValue | undefined>(normalizedEntries);
  const handledKeys = new Set<string>();

  const outLines: string[] = [];
  for (const seg of segments) {
    if (seg.kind === 'raw' || !seg.key || !patchMap.has(seg.key)) {
      outLines.push(...seg.lines);
      continue;
    }
    handledKeys.add(seg.key);
    const nextVal = patchMap.get(seg.key);
    if (nextVal === undefined || nextVal === null) {
      // Key deleted cleanly.
      continue;
    }
    outLines.push(...formatYamlEntry(seg.key, nextVal, eol, seg.wasMultilineList).split(eol));
  }

  for (const [key, val] of normalizedEntries) {
    if (handledKeys.has(key) || val === undefined || val === null) continue;
    outLines.push(...formatYamlEntry(key, val, eol).split(eol));
  }

  const nextBlock = outLines.join(eol);
  if (!nextBlock.trim()) {
    return bodyText.replace(/^\r?\n/, '');
  }
  return `---${eol}${nextBlock}${eol}---${eol}${bodyText}`;
}

export interface FrontmatterSlices {
  hasFrontmatter: boolean;
  eol: '\n' | '\r\n';
  rawYaml: string;
  body: string;
}

/**
 * Splits a Markdown document into its leading YAML frontmatter block (if present) and exact body,
 * preserving line endings and untouched body content.
 */
export function extractFrontmatterSlices(content: string): FrontmatterSlices {
  const eol: '\n' | '\r\n' = content.includes('\r\n') ? '\r\n' : '\n';
  if (!content.startsWith('---\n') && !content.startsWith('---\r\n')) {
    return { hasFrontmatter: false, eol, rawYaml: '', body: content };
  }
  const openLen = content.startsWith('---\r\n') ? 5 : 4;
  const rest = content.slice(openLen);
  const closeMatch = rest.match(/(?:^|\r?\n)---(?:\r?\n|$)/);
  if (!closeMatch || closeMatch.index === undefined) {
    return { hasFrontmatter: false, eol, rawYaml: '', body: content };
  }
  const rawYaml = rest.slice(0, closeMatch.index);
  const body = rest.slice(closeMatch.index + closeMatch[0].length);
  return { hasFrontmatter: true, eol, rawYaml, body };
}

function normalizeFrontmatterValue(raw: unknown): ProjectFrontmatterValue | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    return raw.toISOString().slice(0, 10);
  }
  if (Array.isArray(raw)) {
    const items = raw
      .map((entry) => {
        if (entry === null || entry === undefined) return '';
        if (entry instanceof Date && !Number.isNaN(entry.getTime())) return entry.toISOString().slice(0, 10);
        return String(entry).trim();
      })
      .filter(Boolean);
    return items;
  }
  if (typeof raw === 'object') {
    try {
      return JSON.stringify(raw);
    } catch {
      return undefined;
    }
  }
  return String(raw);
}

/**
 * Full YAML frontmatter parser powered by `yaml` (Eemeli Aro), supporting multiline arrays,
 * scalars, dates, booleans, numbers, and quoted strings with safe fallback on malformed YAML.
 */
export function parseMarkdownFrontmatterYaml(content: string): Record<string, ProjectFrontmatterValue> | undefined {
  const slices = extractFrontmatterSlices(content);
  if (!slices.hasFrontmatter || !slices.rawYaml.trim()) return undefined;
  try {
    const doc = parseDocument(slices.rawYaml);
    if (doc.errors.length > 0 && !isMap(doc.contents)) {
      return undefined;
    }
    const jsVal = doc.toJS();
    if (!jsVal || typeof jsVal !== 'object' || Array.isArray(jsVal)) return undefined;
    const out: Record<string, ProjectFrontmatterValue> = {};
    for (const [key, val] of Object.entries(jsVal as Record<string, unknown>)) {
      const cleanKey = key.trim();
      if (!cleanKey) continue;
      const normalized = normalizeFrontmatterValue(val);
      if (normalized !== undefined) out[cleanKey] = normalized;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Applies a partial property patch to Markdown YAML frontmatter using `yaml` AST (`parseDocument`),
 * preserving all existing comments, untouched key ordering, and exact body bytes.
 * Passing `null` or `undefined` deletes a key.
 */
export function applyFrontmatterPatch(
  content: string,
  patch: Record<string, ProjectFrontmatterValue | null | undefined>,
): string {
  const slices = extractFrontmatterSlices(content);
  const doc: Document = slices.hasFrontmatter
    ? parseDocument(slices.rawYaml, { keepSourceTokens: true })
    : new Document({});
  if (doc.errors.length > 0) {
    throw new HostError('INVALID_FRONTMATTER_YAML', {
      reason: doc.errors[0]?.message ?? 'Frontmatter contains invalid YAML syntax.',
    });
  }
  if (!isMap(doc.contents)) {
    doc.contents = doc.createNode({});
  }

  for (const [rawKey, value] of Object.entries(patch)) {
    const key = rawKey.trim();
    if (!key) continue;
    if (value === null || value === undefined) {
      doc.delete(key);
    } else if (Array.isArray(value)) {
      const clean = value.map((v) => String(v).trim()).filter(Boolean);
      if (clean.length === 0) doc.delete(key);
      else doc.set(key, clean);
    } else {
      doc.set(key, value);
    }
  }

  const serializedYaml = doc.toString({ lineWidth: 0 }).trimEnd();
  if (!serializedYaml || serializedYaml === '{}') {
    // All keys were removed; strip the empty frontmatter fence cleanly.
    return slices.body;
  }
  const normalizedYaml = slices.eol === '\r\n' ? serializedYaml.replace(/\r?\n/g, '\r\n') : serializedYaml;
  const separator = slices.hasFrontmatter ? '' : slices.eol;
  return `---${slices.eol}${normalizedYaml}${slices.eol}---${slices.eol}${separator}${slices.body}`;
}

/**
 * Flattens frontmatter keys and values into searchable tokens for FTS5 and property queries
 * (e.g., `status:tracking`, `tag:ai`, `rating:high`).
 */
export function flattenFrontmatterTokens(fm?: Record<string, ProjectFrontmatterValue>): string {
  if (!fm) return '';
  const tokens: string[] = [];
  for (const [key, val] of Object.entries(fm)) {
    const k = key.toLowerCase();
    if (Array.isArray(val)) {
      for (const item of val) {
        const clean = item.trim();
        if (!clean) continue;
        tokens.push(`${k}:${clean}`);
        if (k === 'tags' || k === 'tag') {
          tokens.push(`tag:${clean}`, `#${clean}`);
        }
        tokens.push(clean);
      }
    } else {
      const s = String(val).trim();
      if (!s) continue;
      tokens.push(`${k}:${s}`, s);
    }
  }
  return tokens.join(' ');
}

/**
 * Extracts Obsidian-style `[[wiki-links]]` and relative local Markdown links `[text](./path.md)`
 * for project backlinks indexing.
 */
export function extractMarkdownLinks(content: string): string[] {
  const { body } = extractFrontmatterSlices(content);
  const found = new Set<string>();

  // 1. Wiki-links: [[target]], [[target|alias]], [[target#heading]]
  const wikiRe = /(!)?\[\[([^\]|\n#]+?)(?:#[^\]|\n]+)?(?:\|[^\]\n]+)?\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = wikiRe.exec(body)) !== null) {
    const target = m[2]?.trim();
    if (target) found.add(target);
  }

  // 2. Standard Markdown links: [label](target)
  const mdLinkRe = /!?\[[^\]]*\]\(([^)\s]+?)(?:\s+"[^"]*")?\)/g;
  while ((m = mdLinkRe.exec(body)) !== null) {
    const rawTarget = m[1]?.trim();
    if (!rawTarget) continue;
    if (/^(?:https?:|mailto:|tel:|data:|#)/i.test(rawTarget)) continue;
    const withoutHash = rawTarget.split('#')[0]?.trim();
    if (withoutHash) found.add(withoutHash);
  }

  return [...found].slice(0, 200);
}

/**
 * Finds the most specific directory property schema configured in `.tidehand/project.json`
 * for a given relative path.
 */
export function resolveDirectoryPropertySchema(
  manifest: ProjectManifestV1 | undefined,
  relPath: string,
): ProjectDirectoryPropertySchema | undefined {
  const schemas = manifest?.propertySchemas;
  if (!schemas) return undefined;
  const clean = normalizeProjectRelPath(relPath);
  let bestKey = '';
  let bestSchema: ProjectDirectoryPropertySchema | undefined;
  for (const [rawDir, schema] of Object.entries(schemas)) {
    const dir = normalizeProjectRelPath(rawDir);
    const matches = !dir || clean === dir || clean.startsWith(`${dir}/`);
    if (matches && dir.length >= bestKey.length) {
      bestKey = dir;
      bestSchema = schema;
    }
  }
  return bestSchema;
}
