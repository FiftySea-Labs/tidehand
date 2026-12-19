import { Document, isMap, parseDocument } from 'yaml';
import { HostError } from '../../../shared/host';
import type {
  ProjectDirectoryPropertySchema,
  ProjectFrontmatterValue,
  ProjectManifestV1,
} from '../../../shared/projects';
import { normalizeProjectRelPath } from '../../policy/project-scope';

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
