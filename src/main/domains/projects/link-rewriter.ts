/**
 * Automatic `[[wiki-link]]` and relative Markdown link rewriter when files or folders
 * inside a Project are renamed or moved.
 *
 * Strictly preserves YAML frontmatter, fenced code blocks, and inline code spans,
 * skips ambiguous bare-stem wiki-links, respects `immutableDirs` and `excludedSubdirs`,
 * and records a Local File History snapshot before modifying any referencing document.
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
import { writeFileAtomicChecked } from './manifest';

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

/**
 * Splits Markdown body into alternating code-protected and rewritable prose segments,
 * skipping fenced code blocks (``` / ~~~) and inline code spans (`...`).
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
      if (chunk[i] === '`') {
        let ticks = 1;
        while (chunk[i + ticks] === '`') ticks++;
        const closer = '`'.repeat(ticks);
        const closeIdx = chunk.indexOf(closer, i + ticks);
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
    const fenceOpen = /^\s*(`{3,}|~{3,})/.exec(lineNoNl);
    if (!inFence && fenceOpen) {
      flushProse();
      inFence = true;
      fenceChar = fenceOpen[1]![0]!;
      fenceLen = fenceOpen[1]!.length;
      codeAcc += line;
      continue;
    }
    if (inFence) {
      codeAcc += line;
      const fenceClose = /^\s*(`{3,}|~{3,})\s*$/.exec(lineNoNl);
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

  // Bare stem / basename wiki-link: `[[OldName]]` or `[[OldName.md]]`
  const oldStemLower = pair.oldStem.toLowerCase();
  const oldBaseLower = pair.oldBase.toLowerCase();
  if (lower !== oldStemLower && lower !== oldBaseLower) return {};

  // Check stem uniqueness across the whole project to avoid silently retargeting ambiguous bare links.
  if ((stemCounts.get(oldStemLower) ?? 0) > 1) {
    return { ambiguous: true };
  }
  // If file was moved to a different folder with same name, bare stem still resolves; only update if stem/base changed.
  if (
    pair.oldStem.toLowerCase() === pair.newStem.toLowerCase() &&
    pair.oldBase.toLowerCase() === pair.newBase.toLowerCase()
  ) {
    return {};
  }
  const next = hasExplicitMdExt ? pair.newBase : pair.newStem;
  return next !== trimmed ? { nextTarget: next } : {};
}

function rewriteMarkdownUrl(sourceRelPath: string, rawUrl: string, pair: MovedPair): string | undefined {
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

  const encodedNext = isBracketed
    ? `<${nextRel}${anchor}>`
    : `${nextRel.includes(' ') ? nextRel.replace(/ /g, '%20') : nextRel}${anchor}`;
  return encodedNext !== rawUrl ? encodedNext : undefined;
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

  const allFiles = listProjectFileRelPaths(realRoot);
  const immutableDirs = readProjectImmutableDirsSync(realRoot);
  const excludedSubdirs = params.excludedSubdirs ?? [];

  // Build moved pairs (1 entry for single file; all moved descendants for a directory move/rename).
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
    for (const rel of allFiles) {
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

  // Count markdown stems across the project (accounting for the moved files' old stems) for ambiguity safety.
  const stemCounts = new Map<string, number>();
  const movedNewSet = new Set(movedPairs.map((p) => p.newRel.toLowerCase()));
  for (const rel of allFiles) {
    if (!MD_EXTS.has(extname(rel).toLowerCase())) continue;
    if (movedNewSet.has(rel.toLowerCase())) continue;
    const s = stemOf(rel).toLowerCase();
    stemCounts.set(s, (stemCounts.get(s) ?? 0) + 1);
  }
  for (const pair of movedPairs) {
    if (!MD_EXTS.has(extname(pair.oldRel).toLowerCase())) continue;
    const s = pair.oldStem.toLowerCase();
    stemCounts.set(s, (stemCounts.get(s) ?? 0) + 1);
  }

  let filesUpdated = 0;
  let linksRewritten = 0;
  let skippedAmbiguous = 0;
  const touchedFiles: string[] = [];

  for (const rel of allFiles) {
    if (!MD_EXTS.has(extname(rel).toLowerCase())) continue;
    if (excludedSubdirs.length > 0 && isPathInExcludedSubdir(realRoot, rel, excludedSubdirs)) continue;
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
              const res = rewriteWikiLinkTarget(target, pair, stemCounts);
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

        // 2. Rewrite `[label](url "title")` & `![alt](<url with spaces> "title")`
        text = text.replace(
          /(!?\[[^\]]*\]\()(<[^>\n]+>|[^)\s]+)((?:\s+"[^"]*")?\))/g,
          (full, prefix: string, url: string, suffix: string) => {
            for (const pair of movedPairs) {
              const nextUrl = rewriteMarkdownUrl(rel, url, pair);
              if (nextUrl) {
                docRewrites += 1;
                return `${prefix}${nextUrl}${suffix}`;
              }
            }
            return full;
          },
        );

        return text;
      })
      .join('');

    if (docRewrites === 0) continue;

    const nextContent = `${rawFrontmatter}${rewrittenBody}`;
    if (nextContent === rawContent) continue;

    try {
      captureProjectFileSnapshot({
        dataRoot: params.dataRoot,
        project: params.project,
        relPath: rel,
        beforeContent: rawContent,
        afterContent: nextContent,
        source: 'link_rewrite',
        nowMs: params.nowMs,
        forceNewSnapshot: true,
      });
      writeFileAtomicChecked(abs, nextContent);
      filesUpdated += 1;
      linksRewritten += docRewrites;
      touchedFiles.push(rel);
    } catch {
      // Best-effort per file; continue updating remaining files.
    }
  }

  return { filesUpdated, linksRewritten, skippedAmbiguous, touchedFiles };
}
