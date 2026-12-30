/**
 * Automatic `[[wiki-link]]` and relative Markdown link rewriter when files or folders
 * inside a Project are renamed or moved.
 *
 * Security & correctness guarantees:
 * - Strictly excludes `excludedSubdirs` BEFORE computing bare-stem ambiguity counts (zero existence oracle).
 * - Preserves YAML frontmatter, fenced code blocks (supporting inline triple-backticks), and inline code
 *   (handling backslash-escaped backticks).
 * - Rewrites both incoming links pointing to moved files AND outgoing relative Markdown links inside moved files.
 * - Supports filenames containing parentheses (e.g. `diagram (1).png`) and `<angle bracket>` links.
 * - Strictly skips `immutableDirs` and `excludedSubdirs`, invokes `onBeforeWrite` before touching disk,
 *   and captures a Local File History snapshot before rewriting any document.
 */

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, posix } from 'node:path';
import type { ProjectRecord } from '../../../shared/projects';
import {
  isPathInExcludedSubdir,
  isPathInImmutableDir,
  normalizeProjectRelPath,
  readProjectImmutableDirsSync,
} from '../../policy/project-scope';
import { captureProjectFileSnapshot } from './file-history';
import { extractFrontmatterSlices } from './frontmatter';
import { listProjectFileRelPaths } from './indexer-core';
import { sha256Utf8, writeFileAtomicChecked } from './manifest';

const MAX_REWRITE_DOC_BYTES = 2 * 1024 * 1024;
const MD_EXTS = new Set(['.md', '.markdown']);

export interface RewriteProjectLinksResult {
  filesUpdated: number;
  linksRewritten: number;
  skippedAmbiguous: number;
  touchedFiles: string[];
}

interface MovedPair {
  oldRel: string;
  newRel: string;
  oldStem: string;
  newStem: string;
  oldBase: string;
  newBase: string;
  oldDir: string;
  newDir: string;
}

function stemOf(relPath: string): string {
  const b = basename(relPath);
  return b.replace(/\.(md|markdown)$/i, '');
}

function dirOf(relPath: string): string {
  const d = dirname(relPath);
  return d === '.' ? '' : d;
}

function isEscapedAt(text: string, idx: number): boolean {
  let bs = 0;
  let k = idx - 1;
  while (k >= 0 && text[k] === '\\') {
    bs += 1;
    k -= 1;
  }
  return bs % 2 === 1;
}

/**
 * Splits Markdown body into alternating code-protected and rewritable prose segments.
 * Handles fenced code blocks (not confused by inline ```code``` on one line) and
 * inline code spans (not confused by backslash-escaped backticks).
 */
function buildProseAndCodeSegmentsExact(body: string): Array<{ isCode: boolean; text: string }> {
  const segments: Array<{ isCode: boolean; text: string }> = [];
  const rawLines = body.match(/[^\n]*\n|[^\n]+$/g) ?? (body ? [body] : []);
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let proseAcc = '';
  let codeAcc = '';

  const flushProse = () => {
    if (!proseAcc) return;
    const chunk = proseAcc;
    proseAcc = '';
    let i = 0;
    let plainStart = 0;
    while (i < chunk.length) {
      if (chunk[i] === '`' && !isEscapedAt(chunk, i)) {
        let ticks = 1;
        while (chunk[i + ticks] === '`') ticks++;
        // Find an exact-length matching closing run of backticks (CommonMark rule).
        let searchPos = i + ticks;
        let closeIdx = -1;
        while (searchPos < chunk.length) {
          const cand = chunk.indexOf('`', searchPos);
          if (cand < 0) break;
          let runLen = 1;
          while (chunk[cand + runLen] === '`') runLen++;
          if (runLen === ticks) {
            closeIdx = cand;
            break;
          }
          searchPos = cand + runLen;
        }
        if (closeIdx >= 0) {
          if (i > plainStart) segments.push({ isCode: false, text: chunk.slice(plainStart, i) });
          segments.push({ isCode: true, text: chunk.slice(i, closeIdx + ticks) });
          i = closeIdx + ticks;
          plainStart = i;
          continue;
        }
        i += ticks;
        continue;
      }
      i += 1;
    }
    if (plainStart < chunk.length) segments.push({ isCode: false, text: chunk.slice(plainStart) });
  };

  const flushCode = () => {
    if (!codeAcc) return;
    segments.push({ isCode: true, text: codeAcc });
    codeAcc = '';
  };

  for (const line of rawLines) {
    const lineNoNl = line.endsWith('\n') ? line.slice(0, -1) : line;
    if (!inFence) {
      const fenceOpen = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lineNoNl);
      // CommonMark: backtick fence info strings cannot contain backticks (so ```inline``` is NOT a fence).
      if (fenceOpen && !(fenceOpen[1]![0] === '`' && fenceOpen[2]!.includes('`'))) {
        flushProse();
        inFence = true;
        fenceChar = fenceOpen[1]![0]!;
        fenceLen = fenceOpen[1]!.length;
        codeAcc += line;
        continue;
      }
    } else {
      codeAcc += line;
      const fenceClose = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(lineNoNl);
      if (fenceClose && fenceClose[1]![0] === fenceChar && fenceClose[1]!.length >= fenceLen) {
        inFence = false;
        flushCode();
      }
      continue;
    }
    proseAcc += line;
  }
  flushProse();
  flushCode();
  return segments;
}

function rewriteWikiLinkTarget(
  rawTarget: string,
  pair: MovedPair,
  stemCounts: ReadonlyMap<string, number>,
  baseCounts: ReadonlyMap<string, number>,
): { nextTarget?: string; ambiguous?: boolean } {
  const trimmed = rawTarget.replace(/\\/g, '/').trim();
  if (!trimmed) return {};
  const lower = trimmed.toLowerCase();
  const oldRelLower = pair.oldRel.toLowerCase();
  const oldRelNoExtLower = oldRelLower.replace(/\.(md|markdown)$/i, '');
  const hasExplicitMdExt = /\.(md|markdown)$/i.test(trimmed);

  // Path-qualified wiki-link: `02-Characters/OldName` or `02-Characters/OldName.md`
  if (trimmed.includes('/')) {
    const normalized = normalizeProjectRelPath(trimmed).toLowerCase();
    if (normalized === oldRelLower || normalized === oldRelNoExtLower) {
      const next = hasExplicitMdExt ? pair.newRel : pair.newRel.replace(/\.(md|markdown)$/i, '');
      return next !== trimmed ? { nextTarget: next } : {};
    }
    return {};
  }

  // Bare stem / basename wiki-link: `[[OldName]]`, `[[OldName.md]]`, or `![[diagram.png]]`
  const oldStemLower = pair.oldStem.toLowerCase();
  const oldBaseLower = pair.oldBase.toLowerCase();
  if (lower !== oldStemLower && lower !== oldBaseLower) return {};

  // If only the parent directory changed (basename & stem unchanged), bare link still resolves—do not touch or flag ambiguous.
  if (
    pair.oldStem.toLowerCase() === pair.newStem.toLowerCase() &&
    pair.oldBase.toLowerCase() === pair.newBase.toLowerCase()
  ) {
    return {};
  }

  const isMdMoved = MD_EXTS.has(extname(pair.oldRel).toLowerCase());
  const ambiguityCount = isMdMoved ? (stemCounts.get(oldStemLower) ?? 0) : (baseCounts.get(oldBaseLower) ?? 0);
  if (ambiguityCount > 1) {
    return { ambiguous: true };
  }
  const next = isMdMoved ? (hasExplicitMdExt ? pair.newBase : pair.newStem) : pair.newBase;
  return next !== trimmed ? { nextTarget: next } : {};
}

function rewriteIncomingMarkdownUrl(sourceRelPath: string, rawUrl: string, pair: MovedPair): string | undefined {
  const isBracketed = rawUrl.startsWith('<') && rawUrl.endsWith('>');
  const inner = isBracketed ? rawUrl.slice(1, -1).trim() : rawUrl.trim();
  if (!inner || /^(?:https?:|mailto:|tel:|data:|#)/i.test(inner)) return undefined;

  const hashIdx = inner.indexOf('#');
  const pathPartEncoded = hashIdx >= 0 ? inner.slice(0, hashIdx) : inner;
  const anchor = hashIdx >= 0 ? inner.slice(hashIdx) : '';
  if (!pathPartEncoded) return undefined;

  let decoded: string;
  try {
    decoded = decodeURIComponent(pathPartEncoded);
  } catch {
    decoded = pathPartEncoded;
  }

  const sourceDir = dirOf(sourceRelPath);
  const resolved = posix
    .normalize(decoded.startsWith('/') ? decoded.slice(1) : sourceDir ? `${sourceDir}/${decoded}` : decoded)
    .replace(/^\/+/, '');
  const resolvedLower = resolved.toLowerCase();
  const oldRelLower = pair.oldRel.toLowerCase();
  const oldNoExtLower = oldRelLower.replace(/\.(md|markdown)$/i, '');
  const hadMdExt = /\.(md|markdown)$/i.test(decoded);
  if (resolvedLower !== oldRelLower && resolvedLower !== oldNoExtLower) return undefined;

  let nextRel = posix.relative(sourceDir || '.', pair.newRel);
  if (!nextRel) return undefined;
  if (!hadMdExt && MD_EXTS.has(extname(pair.newRel).toLowerCase())) {
    nextRel = nextRel.replace(/\.(md|markdown)$/i, '');
  }
  if (decoded.startsWith('./') && !nextRel.startsWith('.')) {
    nextRel = `./${nextRel}`;
  }

  const needsBrackets = isBracketed || nextRel.includes('(') || nextRel.includes(')');
  const encodedNext = needsBrackets
    ? `<${nextRel}${anchor}>`
    : `${nextRel.includes(' ') ? nextRel.replace(/ /g, '%20') : nextRel}${anchor}`;
  return encodedNext !== rawUrl ? encodedNext : undefined;
}

/**
 * Rewrites outgoing relative Markdown links inside a file that itself moved from `oldDir` to `newDir`.
 */
function rewriteOutgoingMarkdownUrlForMovedSource(
  rawUrl: string,
  selfPair: MovedPair,
  movedByOldLower: ReadonlyMap<string, MovedPair>,
): string | undefined {
  if (selfPair.oldDir === selfPair.newDir) return undefined;
  const isBracketed = rawUrl.startsWith('<') && rawUrl.endsWith('>');
  const inner = isBracketed ? rawUrl.slice(1, -1).trim() : rawUrl.trim();
  if (!inner || /^(?:https?:|mailto:|tel:|data:|#|\/)/i.test(inner)) return undefined;

  const hashIdx = inner.indexOf('#');
  const pathPartEncoded = hashIdx >= 0 ? inner.slice(0, hashIdx) : inner;
  const anchor = hashIdx >= 0 ? inner.slice(hashIdx) : '';
  if (!pathPartEncoded) return undefined;

  let decoded: string;
  try {
    decoded = decodeURIComponent(pathPartEncoded);
  } catch {
    decoded = pathPartEncoded;
  }

  const targetOldRel = posix.normalize(selfPair.oldDir ? `${selfPair.oldDir}/${decoded}` : decoded).replace(/^\/+/, '');
  if (targetOldRel.startsWith('..')) return undefined;

  // If the target also moved (e.g. sibling inside a moved directory), point to its new location.
  const movedTarget = movedByOldLower.get(targetOldRel.toLowerCase());
  const finalTargetRel = movedTarget ? movedTarget.newRel : targetOldRel;
  let nextRel = posix.relative(selfPair.newDir || '.', finalTargetRel);
  if (!nextRel) return undefined;
  if (decoded.startsWith('./') && !nextRel.startsWith('.')) {
    nextRel = `./${nextRel}`;
  }
  const needsBrackets = isBracketed || nextRel.includes('(') || nextRel.includes(')');
  const encodedNext = needsBrackets
    ? `<${nextRel}${anchor}>`
    : `${nextRel.includes(' ') ? nextRel.replace(/ /g, '%20') : nextRel}${anchor}`;
  return encodedNext !== rawUrl ? encodedNext : undefined;
}

/**
 * Scans prose for Markdown links `[label](url "title")`, properly supporting `<angle bracket>`
 * URLs and single-level balanced parentheses inside filenames like `diagram (1).png`.
 */
function replaceMarkdownLinksInProse(
  text: string,
  transformUrl: (rawUrl: string) => string | undefined,
): {
  nextText: string;
  count: number;
} {
  let out = '';
  let pos = 0;
  let count = 0;
  const len = text.length;

  while (pos < len) {
    const openBracket = text.indexOf('[', pos);
    if (openBracket < 0) {
      out += text.slice(pos);
      break;
    }
    const closeBracket = text.indexOf('](', openBracket + 1);
    if (closeBracket < 0 || text.slice(openBracket + 1, closeBracket).includes('\n')) {
      out += text.slice(pos, openBracket + 1);
      pos = openBracket + 1;
      continue;
    }
    const urlStart = closeBracket + 2;
    let urlEnd = -1;
    let closeParen = -1;

    if (text[urlStart] === '<') {
      const gt = text.indexOf('>', urlStart + 1);
      if (gt > urlStart) {
        urlEnd = gt + 1;
        const tailClose = text.indexOf(')', urlEnd);
        if (tailClose >= urlEnd && !text.slice(urlEnd, tailClose).includes('\n')) {
          closeParen = tailClose;
        }
      }
    } else {
      let depth = 0;
      let cursor = urlStart;
      while (cursor < len) {
        const ch = text[cursor]!;
        if (ch === '\n') break;
        if (ch === '(') {
          depth += 1;
        } else if (ch === ')') {
          if (depth === 0) {
            urlEnd = cursor;
            closeParen = cursor;
            break;
          }
          depth -= 1;
        } else if ((ch === ' ' || ch === '\t') && depth === 0) {
          // Optional title `"..."` follows whitespace.
          urlEnd = cursor;
          const restClose = text.indexOf(')', cursor);
          if (restClose > cursor && /^\s+"[^"\n]*"\s*$/.test(text.slice(cursor, restClose))) {
            closeParen = restClose;
          } else {
            // Unencoded spaces inside filename (e.g. `foo (1).png`): keep scanning if balanced parens exist.
            urlEnd = -1;
          }
          if (closeParen >= 0) break;
        }
        cursor += 1;
      }
    }

    if (urlEnd < 0 || closeParen < 0) {
      out += text.slice(pos, urlStart);
      pos = urlStart;
      continue;
    }

    const rawUrl = text.slice(urlStart, urlEnd);
    const nextUrl = transformUrl(rawUrl);
    if (nextUrl) {
      count += 1;
      out += text.slice(pos, urlStart) + nextUrl + text.slice(urlEnd, closeParen + 1);
    } else {
      out += text.slice(pos, closeParen + 1);
    }
    pos = closeParen + 1;
  }

  return { nextText: out, count };
}

/**
 * Rewrites `[[wiki-links]]` and relative Markdown links across the project after a file
 * or directory has already been renamed/moved on disk from `oldRelPath` to `newRelPath`.
 */
export function rewriteProjectLinksAfterMove(params: {
  project: ProjectRecord;
  oldRelPath: string;
  newRelPath: string;
  dataRoot?: string;
  excludedSubdirs?: readonly string[];
  nowMs?: number;
  onBeforeWrite?: (relPath: string) => void;
  onSnapshot?: (link: { path: string; id: string; after: string }) => void;
}): RewriteProjectLinksResult {
  const oldClean = normalizeProjectRelPath(params.oldRelPath);
  const newClean = normalizeProjectRelPath(params.newRelPath);
  if (!oldClean || !newClean || oldClean === newClean) {
    return { filesUpdated: 0, linksRewritten: 0, skippedAmbiguous: 0, touchedFiles: [] };
  }

  let realRoot: string;
  try {
    realRoot = realpathSync(params.project.rootPath);
  } catch {
    return { filesUpdated: 0, linksRewritten: 0, skippedAmbiguous: 0, touchedFiles: [] };
  }

  const excludedSubdirs = params.excludedSubdirs ?? [];
  // Filter excludedSubdirs BEFORE any ambiguity counting so callers can never probe hidden directories.
  const visibleFiles = listProjectFileRelPaths(realRoot).filter(
    (rel) => excludedSubdirs.length === 0 || !isPathInExcludedSubdir(realRoot, rel, excludedSubdirs),
  );
  const immutableDirs = readProjectImmutableDirsSync(realRoot);

  const movedPairs: MovedPair[] = [];
  const newAbs = join(realRoot, newClean);
  let isDir = false;
  try {
    isDir = existsSync(newAbs) && statSync(newAbs).isDirectory();
  } catch {
    isDir = false;
  }

  if (isDir) {
    const prefix = `${newClean}/`;
    for (const rel of visibleFiles) {
      if (rel.startsWith(prefix)) {
        const suffix = rel.slice(prefix.length);
        const prevRel = `${oldClean}/${suffix}`;
        movedPairs.push({
          oldRel: prevRel,
          newRel: rel,
          oldStem: stemOf(prevRel),
          newStem: stemOf(rel),
          oldBase: basename(prevRel),
          newBase: basename(rel),
          oldDir: dirOf(prevRel),
          newDir: dirOf(rel),
        });
      }
    }
  } else {
    movedPairs.push({
      oldRel: oldClean,
      newRel: newClean,
      oldStem: stemOf(oldClean),
      newStem: stemOf(newClean),
      oldBase: basename(oldClean),
      newBase: basename(newClean),
      oldDir: dirOf(oldClean),
      newDir: dirOf(newClean),
    });
  }

  if (movedPairs.length === 0) {
    return { filesUpdated: 0, linksRewritten: 0, skippedAmbiguous: 0, touchedFiles: [] };
  }

  const movedByNewLower = new Map<string, MovedPair>();
  const movedByOldLower = new Map<string, MovedPair>();
  for (const pair of movedPairs) {
    movedByNewLower.set(pair.newRel.toLowerCase(), pair);
    movedByOldLower.set(pair.oldRel.toLowerCase(), pair);
  }

  // Count visible markdown stems & non-MD basenames (excluding hidden subdirs) for safe bare-link disambiguation.
  const stemCounts = new Map<string, number>();
  const baseCounts = new Map<string, number>();
  for (const rel of visibleFiles) {
    if (movedByNewLower.has(rel.toLowerCase())) continue;
    if (MD_EXTS.has(extname(rel).toLowerCase())) {
      const s = stemOf(rel).toLowerCase();
      stemCounts.set(s, (stemCounts.get(s) ?? 0) + 1);
    } else {
      const b = basename(rel).toLowerCase();
      baseCounts.set(b, (baseCounts.get(b) ?? 0) + 1);
    }
  }
  for (const pair of movedPairs) {
    if (MD_EXTS.has(extname(pair.oldRel).toLowerCase())) {
      const s = pair.oldStem.toLowerCase();
      stemCounts.set(s, (stemCounts.get(s) ?? 0) + 1);
    } else {
      const b = pair.oldBase.toLowerCase();
      baseCounts.set(b, (baseCounts.get(b) ?? 0) + 1);
    }
  }

  let filesUpdated = 0;
  let linksRewritten = 0;
  let skippedAmbiguous = 0;
  const touchedFiles: string[] = [];

  for (const rel of visibleFiles) {
    if (!MD_EXTS.has(extname(rel).toLowerCase())) continue;
    const abs = join(realRoot, rel);
    if (isPathInImmutableDir(realRoot, abs, immutableDirs).blocked) continue;

    let rawContent: string;
    try {
      const st = statSync(abs);
      if (!st.isFile() || st.size > MAX_REWRITE_DOC_BYTES) continue;
      rawContent = readFileSync(abs, 'utf8');
    } catch {
      continue;
    }

    const selfMovedPair = movedByNewLower.get(rel.toLowerCase());
    const { body } = extractFrontmatterSlices(rawContent);
    const rawFrontmatter = rawContent.slice(0, rawContent.length - body.length);
    const segments = buildProseAndCodeSegmentsExact(body);
    let docRewrites = 0;

    const rewrittenBody = segments
      .map((seg) => {
        if (seg.isCode) return seg.text;
        let text = seg.text;

        // 1. Rewrite `[[target#heading|alias]]` & `![[target]]`
        text = text.replace(
          /(!?)\[\[([^\]|\n#]+?)((?:#[^\]|\n]+)?(?:\|[^\]\n]+)?)\]\]/g,
          (full, bang: string, target: string, tail: string) => {
            for (const pair of movedPairs) {
              const res = rewriteWikiLinkTarget(target, pair, stemCounts, baseCounts);
              if (res.ambiguous) {
                skippedAmbiguous += 1;
                return full;
              }
              if (res.nextTarget) {
                docRewrites += 1;
                return `${bang}[[${res.nextTarget}${tail}]]`;
              }
            }
            return full;
          },
        );

        // 2. Rewrite incoming & outgoing relative Markdown links
        const mdReplaced = replaceMarkdownLinksInProse(text, (rawUrl) => {
          if (selfMovedPair) {
            const outUpdated = rewriteOutgoingMarkdownUrlForMovedSource(rawUrl, selfMovedPair, movedByOldLower);
            if (outUpdated) return outUpdated;
          }
          for (const pair of movedPairs) {
            const inUpdated = rewriteIncomingMarkdownUrl(rel, rawUrl, pair);
            if (inUpdated) return inUpdated;
          }
          return undefined;
        });
        docRewrites += mdReplaced.count;
        return mdReplaced.nextText;
      })
      .join('');

    if (docRewrites === 0) continue;

    const nextContent = `${rawFrontmatter}${rewrittenBody}`;
    if (nextContent === rawContent) continue;

    try {
      params.onBeforeWrite?.(rel);
      const snapshot = captureProjectFileSnapshot({
        dataRoot: params.dataRoot,
        project: params.project,
        relPath: rel,
        beforeContent: rawContent,
        afterContent: nextContent,
        source: 'link_rewrite',
        nowMs: params.nowMs,
        forceNewSnapshot: true,
      });
      const result = writeFileAtomicChecked(abs, nextContent, sha256Utf8(rawContent));
      if (snapshot) params.onSnapshot?.({ path: rel, id: snapshot.id, after: result.sha256 });
      filesUpdated += 1;
      linksRewritten += docRewrites;
      touchedFiles.push(rel);
    } catch {
      // Best-effort per file; continue updating remaining files.
    }
  }

  return { filesUpdated, linksRewritten, skippedAmbiguous, touchedFiles };
}
