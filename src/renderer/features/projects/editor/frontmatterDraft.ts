import { Document, isMap, parseDocument } from 'yaml';
import type { ProjectFrontmatterValue } from '../../../../shared/projects';

const VALID_KEY_RE = /^[a-zA-Z0-9_.-]+$/;

function locateFrontmatter(content: string): {
  eol: '\r\n' | '\n';
  blockText: string;
  bodyText: string;
} | null {
  if (!content.startsWith('---\n') && !content.startsWith('---\r\n')) return null;
  const eol: '\r\n' | '\n' = content.startsWith('---\r\n') ? '\r\n' : '\n';
  const start = 3 + eol.length;
  const closeMatch = content.slice(start - eol.length).match(/\r?\n---(?=\r?\n|$)/);
  if (!closeMatch || closeMatch.index === undefined) return null;
  const blockEnd = start - eol.length + closeMatch.index;
  const afterDelimiter = blockEnd + closeMatch[0].length;
  const bodyStart =
    content.slice(afterDelimiter, afterDelimiter + 2) === '\r\n'
      ? afterDelimiter + 2
      : content.slice(afterDelimiter, afterDelimiter + 1) === '\n'
        ? afterDelimiter + 1
        : afterDelimiter;
  return {
    eol,
    blockText: content.slice(start, blockEnd),
    bodyText: content.slice(bodyStart),
  };
}

/**
 * Losslessly patches YAML frontmatter inside an in-memory Markdown draft without touching disk.
 * Used when the user edits Properties while the document already has unsaved body edits,
 * eliminating `FILE_CONFLICT` caused by out-of-band frontmatter writes.
 */
export function applyFrontmatterPatchToDraft(
  content: string,
  patch: Record<string, ProjectFrontmatterValue | null>,
): string {
  const located = locateFrontmatter(content);
  const eol: '\r\n' | '\n' = located?.eol ?? (content.includes('\r\n') ? '\r\n' : '\n');
  const bodyText = located ? located.bodyText : content;

  const doc = located ? parseDocument(located.blockText) : new Document({});
  if (doc.errors.length > 0) {
    throw new Error(`Invalid YAML frontmatter: ${doc.errors[0]?.message ?? 'parse error'}`);
  }
  if (!doc.contents || !isMap(doc.contents)) {
    doc.contents = doc.createNode({});
  }

  for (const [key, value] of Object.entries(patch)) {
    if (!VALID_KEY_RE.test(key)) continue;
    if (value === null || value === undefined || (Array.isArray(value) && value.length === 0)) {
      doc.delete(key);
    } else {
      doc.set(key, value);
    }
  }

  const remainingKeys = isMap(doc.contents) ? doc.contents.items.length : 0;
  if (remainingKeys === 0) {
    return bodyText;
  }

  const renderedYaml = doc.toString({ lineWidth: 0 }).replace(/\r?\n$/, '');
  const normalizedYaml = eol === '\r\n' ? renderedYaml.replace(/\n/g, '\r\n') : renderedYaml;
  return `---${eol}${normalizedYaml}${eol}---${eol}${bodyText}`;
}

/**
 * Extracts a display-ready frontmatter map from an in-memory Markdown draft so the
 * Properties panel reflects local un-saved frontmatter edits immediately.
 */
export function parseDraftFrontmatter(content: string): Record<string, ProjectFrontmatterValue> | undefined {
  const located = locateFrontmatter(content);
  if (!located) return undefined;
  try {
    const doc = parseDocument(located.blockText);
    if (doc.errors.length > 0) return undefined;
    const js = doc.toJS();
    if (!js || typeof js !== 'object' || Array.isArray(js)) return undefined;
    const out: Record<string, ProjectFrontmatterValue> = {};
    for (const [k, v] of Object.entries(js as Record<string, unknown>)) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        out[k] = v;
      } else if (v instanceof Date && !Number.isNaN(v.getTime())) {
        out[k] = v.toISOString().slice(0, 10);
      } else if (Array.isArray(v)) {
        const items = v.map((item) => String(item).trim()).filter(Boolean);
        if (items.length > 0) out[k] = items;
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}
