/**
 * Unified right-rail document context (`projects-v10`):
 * - `projects.files.context`: single round-trip returning Backlinks (alias-aware), Outgoing Links,
 *   Unlinked Mentions (prose mentions without `[[...]]`), and Related Notes (local vector similarity
 *   with zero-egress tag/link overlap fallback).
 * - `projects.files.linkMention`: atomically converts an unlinked mention on a specific line into
 *   a `[[wiki-link]]` while preserving code fences, inline code, existing links, and File History.
 */

import { readFileSync } from 'node:fs';
import { basename, dirname, posix } from 'node:path';
import { HostError, type Data, type Handlers, type Store } from '../../../shared/host';
import type {
  ProjectFileContextResult,
  ProjectFileIndexRecord,
  ProjectOutgoingLinkItem,
  ProjectRecord,
  ProjectRelatedNoteItem,
  ProjectUnlinkedMentionItem,
} from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import {
  isPathInExcludedSubdir,
  isPathInImmutableDir,
  normalizeProjectRelPath,
  readProjectImmutableDirsSync,
} from '../../policy/project-scope';
import { OWNER_PRINCIPAL_ID, getProjectExcludedSubdirs, type RemoteAclStore } from '../../remote/acl';
import { getVectorBackendForStore } from '../../storage/vector-store';
import { resolveCallerPrincipalId } from '../entity-list-enrichment';
import { integer, text } from '../common';
import { captureProjectFileSnapshot, type ProjectFileHistorySource } from './file-history';
import { resolveSafeProjectPath } from './files';
import { extractFrontmatterSlices } from './frontmatter';
import { invalidateProjectIndexCache, syncProjectIndex } from './indexer-core';
import { listProjectBacklinks } from './indexer-search';
import { writeFileAtomicChecked } from './manifest';
import { collectAllTagsForRecord } from './markdown-extractors';

const MAX_UNLINKED_MENTIONS = 25;
const MAX_RELATED_NOTES = 8;

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function resolveOutgoingLinkTarget(
  sourceRelPath: string,
  rawTarget: string,
  visibleRecords: readonly ProjectFileIndexRecord[],
): ProjectOutgoingLinkItem {
  const clean = rawTarget.replace(/\\/g, '/').trim();
  const lower = clean.toLowerCase();
  const sourceDir = dirname(sourceRelPath) === '.' ? '' : dirname(sourceRelPath);

  let match: ProjectFileIndexRecord | undefined;
  if (lower.startsWith('./') || lower.startsWith('../')) {
    const resolved = posix.normalize(sourceDir ? `${sourceDir}/${lower}` : lower).replace(/^\/+/, '');
    match = visibleRecords.find(
      (rec) => rec.relPath.toLowerCase() === resolved || rec.relPath.toLowerCase() === `${resolved}.md`,
    );
  }
  if (!match) {
    const norm = normalizeProjectRelPath(lower);
    match =
      visibleRecords.find((rec) => rec.relPath.toLowerCase() === norm || rec.relPath.toLowerCase() === `${norm}.md`) ??
      visibleRecords.find((rec) => {
        const b = basename(rec.relPath).toLowerCase();
        const stem = b.replace(/\.(md|markdown)$/i, '');
        return b === norm || stem === norm;
      }) ??
      visibleRecords.find((rec) => rec.aliases?.some((a) => a.trim().toLowerCase() === lower));
  }

  return {
    rawTarget: clean,
    ...(match ? { resolvedRelPath: match.relPath, title: match.title ?? basename(match.relPath) } : {}),
    exists: Boolean(match),
  };
}

function buildMentionRegex(term: string): RegExp {
  const escaped = escapeRegExp(term);
  const asciiWord = /^[A-Za-z0-9]/.test(term) && /[A-Za-z0-9]$/.test(term);
  return new RegExp(asciiWord ? `\\b${escaped}\\b` : escaped, 'i');
}

function findUnlinkedMentionInLine(line: string, term: string): { start: number; end: number; matched: string } | null {
  const re = buildMentionRegex(term);
  // Protect inline code, wiki-links, and markdown links on this line.
  const protectedRanges: Array<{ from: number; to: number }> = [];
  for (const pat of [/`[^`]*`/g, /\[\[[^\]]*\]\]/g, /\[[^\]]*\]\([^)]*\)/g, /https?:\/\/[^\s)]+/gi]) {
    let m: RegExpExecArray | null;
    while ((m = pat.exec(line)) !== null) {
      protectedRanges.push({ from: m.index, to: m.index + m[0].length });
    }
  }
  const overlapsProtected = (a: number, b: number) => protectedRanges.some((r) => a < r.to && b > r.from);

  let offset = 0;
  while (offset < line.length) {
    const slice = line.slice(offset);
    const m = re.exec(slice);
    if (!m || m.index === undefined) return null;
    const start = offset + m.index;
    const end = start + m[0].length;
    if (!overlapsProtected(start, end)) {
      return { start, end, matched: m[0] };
    }
    offset = end;
  }
  return null;
}

function computeUnlinkedMentions(
  targetRec: ProjectFileIndexRecord,
  visibleRecords: readonly ProjectFileIndexRecord[],
  backlinkPaths: ReadonlySet<string>,
): ProjectUnlinkedMentionItem[] {
  const stem = basename(targetRec.relPath).replace(/\.(md|markdown)$/i, '');
  const terms: string[] = [];
  const seenTerms = new Set<string>();
  const addTerm = (raw?: string) => {
    const t = (raw ?? '').trim();
    if (t.length < 2 || /^\d{1,3}$/.test(t)) return;
    const key = t.toLowerCase();
    if (seenTerms.has(key)) return;
    seenTerms.add(key);
    terms.push(t);
  };
  addTerm(targetRec.title);
  addTerm(stem);
  for (const alias of targetRec.aliases ?? []) addTerm(alias);
  if (terms.length === 0) return [];

  const mentions: ProjectUnlinkedMentionItem[] = [];
  for (const rec of visibleRecords) {
    if (rec.relPath === targetRec.relPath || backlinkPaths.has(rec.relPath)) continue;
    if (rec.ext !== '.md' && rec.ext !== '.markdown') continue;
    if (!rec.bodyText) continue;

    const lines = rec.bodyText.split(/\r?\n/);
    let inFence = false;
    let foundInFile = false;
    for (let i = 0; i < lines.length && !foundInFile; i += 1) {
      const line = lines[i] ?? '';
      if (/^ {0,3}(?:`{3,}|~{3,})/.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      for (const term of terms) {
        const hit = findUnlinkedMentionInLine(line, term);
        if (hit) {
          const trimmed = line.trim();
          mentions.push({
            relPath: rec.relPath,
            title: rec.title ?? basename(rec.relPath),
            matchedTerm: hit.matched,
            lineNumber: i + 1,
            snippet: trimmed.length > 140 ? `${trimmed.slice(0, 139)}…` : trimmed,
          });
          foundInFile = true;
          break;
        }
      }
    }
    if (mentions.length >= MAX_UNLINKED_MENTIONS) break;
  }
  return mentions;
}

function computeRelatedNotes(
  store: Store,
  project: ProjectRecord,
  targetRec: ProjectFileIndexRecord,
  visibleRecords: readonly ProjectFileIndexRecord[],
): ProjectRelatedNoteItem[] {
  const byRel = new Map<string, ProjectRelatedNoteItem>();
  const visibleByRel = new Map<string, ProjectFileIndexRecord>(visibleRecords.map((r) => [r.relPath, r]));

  // 1. Local vector similarity (if embeddings already exist for this project file; zero external egress).
  try {
    const vectorBackend = getVectorBackendForStore(store);
    const anyBackend = vectorBackend as unknown as {
      findSimilarByEntity?: (params: {
        entityType: string;
        entityId: string;
        limit: number;
      }) => Array<{ entityId: string; score: number }>;
    };
    const prefix = `${project.id}:`;
    if (typeof anyBackend?.findSimilarByEntity === 'function') {
      const hits = anyBackend.findSimilarByEntity({
        entityType: 'project_file',
        entityId: `${prefix}${targetRec.relPath}`,
        limit: MAX_RELATED_NOTES + 6,
      });
      for (const hit of hits) {
        if (!hit.entityId.startsWith(prefix)) continue;
        const rel = hit.entityId.slice(prefix.length).split('#')[0] ?? '';
        if (!rel || rel === targetRec.relPath) continue;
        const rec = visibleByRel.get(rel);
        if (!rec) continue;
        const existing = byRel.get(rel);
        if (!existing || hit.score > existing.score) {
          byRel.set(rel, {
            relPath: rel,
            title: rec.title ?? basename(rel),
            score: Math.round(hit.score * 100) / 100,
            reason: 'semantic',
          });
        }
      }
    }
  } catch {
    // Soft fallback to tag/link/keyword overlap when vector store is unavailable.
  }

  // 2. Deterministic local tag + shared-link overlap fallback/enrichment.
  const targetTags = new Set(
    collectAllTagsForRecord(targetRec.frontmatter, targetRec.inlineTags).map((t) => t.toLowerCase()),
  );
  const targetLinks = new Set((targetRec.outboundLinks ?? []).map((l) => l.toLowerCase()));

  for (const rec of visibleRecords) {
    if (rec.relPath === targetRec.relPath) continue;
    if (rec.ext !== '.md' && rec.ext !== '.markdown') continue;
    const recTags = collectAllTagsForRecord(rec.frontmatter, rec.inlineTags);
    const sharedTags = recTags.filter((t) => targetTags.has(t.toLowerCase()));
    const sharedLinks = (rec.outboundLinks ?? []).filter((l) => targetLinks.has(l.toLowerCase()));
    const score = sharedTags.length * 0.35 + sharedLinks.length * 0.45;
    if (score <= 0) continue;

    const existing = byRel.get(rec.relPath);
    if (existing) {
      if (sharedTags.length > 0) existing.sharedTags = sharedTags.slice(0, 4);
    } else {
      byRel.set(rec.relPath, {
        relPath: rec.relPath,
        title: rec.title ?? basename(rec.relPath),
        score: Math.min(0.95, Math.round(score * 100) / 100),
        reason: 'tags_and_links',
        ...(sharedTags.length > 0 ? { sharedTags: sharedTags.slice(0, 4) } : {}),
      });
    }
  }

  return [...byRel.values()]
    .sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath))
    .slice(0, MAX_RELATED_NOTES);
}

export interface CreateProjectContextHandlersOptions {
  store: Store;
  aclStore: Pick<RemoteAclStore, 'resolvePolicy'>;
  dataRoot?: string;
  getProject: (projectId: string) => ProjectRecord;
  markInternalWrite: (projectId: string, relPath: string) => void;
  scheduleDelta: (project: ProjectRecord, relPaths: string[], fullRefresh?: boolean) => void;
  now: () => number;
}

export function createProjectContextHandlers(opts: CreateProjectContextHandlersOptions): Handlers {
  function excludedFor(input: Data, projectId: string): string[] {
    const pid = resolveCallerPrincipalId(input);
    return pid === OWNER_PRINCIPAL_ID ? [] : getProjectExcludedSubdirs(opts.aclStore.resolvePolicy(pid), projectId);
  }

  return {
    'projects.files.context': (input): ProjectFileContextResult => {
      const projectId = text(input.projectId, 'projectId', 200);
      const rawRelPath = text(input.relPath, 'relPath', 1000);
      const relPath = normalizeProjectRelPath(rawRelPath);
      const project = opts.getProject(projectId);
      const excludedSubdirs = excludedFor(input, projectId);
      if (excludedSubdirs.length > 0 && isPathInExcludedSubdir(project.rootPath, relPath, excludedSubdirs)) {
        return { relPath, backlinks: [], outgoingLinks: [], unlinkedMentions: [], relatedNotes: [] };
      }

      syncProjectIndex(opts.store, project, { dataRoot: opts.dataRoot });
      const allRecords = opts.store
        .list<ProjectFileIndexRecord>(STORE_TABLES.project_file_index)
        .filter((rec) => rec.projectId === project.id);
      const visibleRecords =
        excludedSubdirs.length > 0
          ? allRecords.filter((rec) => !isPathInExcludedSubdir(project.rootPath, rec.relPath, excludedSubdirs))
          : allRecords;

      const targetRec = visibleRecords.find((rec) => rec.relPath === relPath);
      const backlinks = listProjectBacklinks(opts.store, project, relPath, {
        excludedSubdirs,
        dataRoot: opts.dataRoot,
      });
      if (!targetRec) {
        return { relPath, backlinks, outgoingLinks: [], unlinkedMentions: [], relatedNotes: [] };
      }

      const seenOut = new Set<string>();
      const outgoingLinks: ProjectOutgoingLinkItem[] = [];
      for (const rawTarget of targetRec.outboundLinks ?? []) {
        const key = rawTarget.trim().toLowerCase();
        if (!key || seenOut.has(key)) continue;
        seenOut.add(key);
        outgoingLinks.push(resolveOutgoingLinkTarget(relPath, rawTarget, visibleRecords));
      }

      const backlinkSet = new Set(backlinks.map((b) => b.relPath));
      const unlinkedMentions = computeUnlinkedMentions(targetRec, visibleRecords, backlinkSet);
      const relatedNotes = computeRelatedNotes(opts.store, project, targetRec, visibleRecords);

      return {
        relPath,
        backlinks,
        outgoingLinks,
        unlinkedMentions,
        relatedNotes,
      };
    },

    'projects.files.linkMention': (input) => {
      const projectId = text(input.projectId, 'projectId', 200);
      const sourceRelPath = text(input.sourceRelPath, 'sourceRelPath', 1000);
      const matchedTerm = text(input.matchedTerm, 'matchedTerm', 200);
      const targetLink = text(input.targetLink, 'targetLink', 240).trim();
      if (!targetLink || /[\r\n[\]|]/.test(targetLink)) {
        throw new HostError('INVALID_FIELD', { field: 'targetLink', reason: 'Invalid wiki-link target.' });
      }
      const bodyLineNumber = integer(input.lineNumber, 'lineNumber', 1, 100_000);

      const project = opts.getProject(projectId);
      const excludedSubdirs = excludedFor(input, projectId);
      const safe = resolveSafeProjectPath(project.rootPath, sourceRelPath, { mustExist: true });
      if (excludedSubdirs.length > 0 && isPathInExcludedSubdir(safe.realRoot, safe.absPath, excludedSubdirs)) {
        throw new HostError('FILE_NOT_FOUND', { relPath: sourceRelPath });
      }
      const callerId = resolveCallerPrincipalId(input);
      const immutableDirs = readProjectImmutableDirsSync(project.rootPath);
      if (callerId !== OWNER_PRINCIPAL_ID && isPathInImmutableDir(safe.realRoot, safe.absPath, immutableDirs).blocked) {
        throw new HostError('FILE_READ_ONLY', { relPath: safe.relPath });
      }

      const rawContent = readFileSync(safe.absPath, 'utf8');
      const { body } = extractFrontmatterSlices(rawContent);
      const prefixLen = rawContent.length - body.length;
      const bodyStartLine = prefixLen > 0 ? rawContent.slice(0, prefixLen).split('\n').length : 1;
      const eol = rawContent.includes('\r\n') ? '\r\n' : '\n';
      const allLines = rawContent.split(/\r?\n/);

      // Compute which body lines are inside fenced code blocks so we never mutate code or frontmatter.
      const fencedLines = new Set<number>();
      let inFence = false;
      let fenceChar = '';
      let fenceLen = 0;
      for (let i = bodyStartLine - 1; i < allLines.length; i += 1) {
        const ln = allLines[i] ?? '';
        if (!inFence) {
          const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(ln);
          if (open && !(open[1]![0] === '`' && open[2]!.includes('`'))) {
            inFence = true;
            fenceChar = open[1]![0]!;
            fenceLen = open[1]!.length;
            fencedLines.add(i);
          }
        } else {
          fencedLines.add(i);
          const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(ln);
          if (close && close[1]![0] === fenceChar && close[1]!.length >= fenceLen) {
            inFence = false;
          }
        }
      }

      // Only allow prose lines strictly inside the Markdown body (never frontmatter or fenced code).
      const candidateIndices = [bodyStartLine + bodyLineNumber - 2, bodyLineNumber - 1].filter(
        (idx, pos, arr) =>
          idx >= bodyStartLine - 1 && idx < allLines.length && !fencedLines.has(idx) && arr.indexOf(idx) === pos,
      );
      let replacedIdx = -1;
      let nextLineText = '';
      for (const idx of candidateIndices) {
        const line = allLines[idx] ?? '';
        const hit = findUnlinkedMentionInLine(line, matchedTerm);
        if (hit) {
          const cleanTarget = targetLink.replace(/\.(md|markdown)$/i, '');
          const replacement =
            cleanTarget.toLowerCase() === hit.matched.toLowerCase()
              ? `[[${cleanTarget}]]`
              : `[[${cleanTarget}|${hit.matched}]]`;
          nextLineText = `${line.slice(0, hit.start)}${replacement}${line.slice(hit.end)}`;
          replacedIdx = idx;
          break;
        }
      }
      if (replacedIdx < 0) {
        throw new HostError('FILE_CONFLICT', {
          relPath: safe.relPath,
          reason: 'Mention text was no longer found on the expected line.',
        });
      }

      allLines[replacedIdx] = nextLineText;
      const nextContent = allLines.join(eol);
      const origin = input.origin as Data | undefined;
      const historySource: ProjectFileHistorySource =
        origin && (origin.remote === true || origin.clientKind === 'mobile' || typeof origin.transport === 'string')
          ? 'mobile'
          : 'desktop';
      if (opts.dataRoot) {
        captureProjectFileSnapshot({
          dataRoot: opts.dataRoot,
          project,
          relPath: safe.relPath,
          beforeContent: rawContent,
          afterContent: nextContent,
          source: historySource,
          nowMs: opts.now(),
        });
      }

      opts.markInternalWrite(projectId, safe.relPath);
      const written = writeFileAtomicChecked(safe.absPath, nextContent);
      invalidateProjectIndexCache(projectId);
      opts.scheduleDelta(project, [safe.relPath], false);
      return { relPath: safe.relPath, sha256: written.sha256 };
    },
  };
}
