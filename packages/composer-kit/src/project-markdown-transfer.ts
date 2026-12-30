import { extractDocumentOutline, findOutlineHeadingByAnchor } from './markdown-outline';
import { resolveProjectRelativeHref } from './project-rel-path';

type Destination = { from: number; to: number; href: string; wiki: boolean };
type Concern = { at: number; reason: 'partial' | 'definition' | 'anchor' | 'wiki' | 'unverified' };

export interface MarkdownTransferSelection {
  text: string;
  /** UTF-16 offsets of complete Markdown destinations, relative to the selected text. */
  links: Destination[];
  unresolved: Concern[];
  keepSource: boolean;
}

interface TransferContext {
  /** Only exact paths confirmed by the host for the current project and identity. */
  readablePaths: ReadonlySet<string>;
  quoted?: boolean;
}

function classify(sourcePath: string | undefined, link: Destination) {
  const inner = link.href.startsWith('<') && link.href.endsWith('>') ? link.href.slice(1, -1) : link.href;
  if (!link.wiki && /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(inner)) return;
  if (inner.startsWith('#')) return { anchor: inner.slice(1) };
  const path = inner.split(/[?#]/, 1)[0]!;
  if (link.wiki) {
    // Bare wiki titles require a unique name or alias match. An exact path lookup alone cannot prove this.
    if (!path.includes('/') || path.split('/').some((part) => !part || part.startsWith('.')) || path.includes('\\')) {
      return { reason: 'wiki' as const };
    }
    return { path: /\.[^/.]+$/.test(path) ? path : path + '.md' };
  }
  if (!sourcePath && !path.startsWith('/')) return { reason: 'unverified' as const };
  const resolved = resolveProjectRelativeHref(sourcePath ?? '', inner);
  if (!resolved || resolved.split('/').some((part) => part.startsWith('.')) || /%(?:2f|5c)/i.test(path)) {
    return { reason: 'unverified' as const };
  }
  return { path: resolved, rawPath: path };
}

/** Never ask the host to look up malformed paths, escapes, external URLs or ambiguous titles. */
export function markdownTransferTargets(sourcePath: string, selection: MarkdownTransferSelection): string[] {
  const paths = new Set<string>();
  for (const link of selection.links) {
    const path = classify(sourcePath, link)?.path;
    if (path) paths.add(path);
  }
  return [...paths];
}

function encodeSegment(segment: string) {
  // Preserve readable Unicode. Escape newly introduced URI and Markdown delimiters.
  return segment.replace(/[\s%?#()<>[\]\\&|]/gu, (ch) =>
    ch === '(' ? '%28' : ch === ')' ? '%29' : encodeURIComponent(ch),
  );
}

function relativeDestination(targetPath: string, resolved: string, rawPath: string, href: string) {
  if (resolveProjectRelativeHref(targetPath, href) === resolved) return href;
  const parent = targetPath.split('/').slice(0, -1);
  const parts = resolved.split('/');
  let common = 0;
  while (common < parent.length && parent[common] === parts[common]) common++;
  const next = [...Array(parent.length - common).fill('..'), ...parts.slice(common).map(encodeSegment)];
  // Reuse the source spelling (percent escapes, literal Unicode, backslash escapes and spaces) of the suffix.
  const suffix = rawPath.split('/').filter((part) => part && part !== '.');
  for (let i = 1; i <= suffix.length && i <= parts.length - common; i++) {
    const part = suffix.at(-i)!;
    if (resolveProjectRelativeHref('', part) !== parts.at(-i)) break;
    next[next.length - i] = part;
  }
  // Explicit relative prefixes also distinguish these links from project-root wiki paths in the editor.
  const prefix = next.length && next[0] !== '..' ? './' : '';
  const path = prefix + (next.join('/') || '.') + (rawPath.endsWith('/') ? '/' : '');
  const replacement = href.replace(rawPath, () => path);
  return resolveProjectRelativeHref(targetPath, replacement) === resolved ? replacement : undefined;
}

/** The caller can copy the original selection literally if unresolved references remain. Never remove it then. */
export function planMarkdownTransfer(
  sourcePath: string | undefined,
  targetPath: string,
  selection: MarkdownTransferSelection,
  context: TransferContext,
) {
  const unresolved = [...selection.unresolved];
  const changes: Array<{ from: number; to: number; insert: string }> = [];
  let headings: ReturnType<typeof extractDocumentOutline> | undefined;
  for (const link of selection.links) {
    const dest = classify(sourcePath, link);
    if (!dest) continue;
    const at = link.from;
    if (dest.reason) {
      unresolved.push({ at, reason: dest.reason });
    } else if (dest.anchor !== undefined) {
      headings ??= extractDocumentOutline(selection.text);
      if (context.quoted || !findOutlineHeadingByAnchor(headings, dest.anchor))
        unresolved.push({ at, reason: 'anchor' });
    } else if (!dest.path || !context.readablePaths.has(dest.path)) {
      unresolved.push({ at, reason: 'unverified' });
    } else if (dest.rawPath && !dest.rawPath.startsWith('/')) {
      const insert = relativeDestination(targetPath, dest.path, dest.rawPath, link.href);
      if (!insert) unresolved.push({ at, reason: 'unverified' });
      else if (insert !== link.href) changes.push({ from: link.from, to: link.to, insert });
    }
  }
  let body = '';
  let offset = 0;
  for (const change of changes) {
    body += selection.text.slice(offset, change.from) + change.insert;
    offset = change.to;
  }
  body += selection.text.slice(offset);
  return {
    body,
    changes,
    rewritten: changes.length,
    unresolved,
    keepSource: selection.keepSource || unresolved.length > 0,
  };
}
