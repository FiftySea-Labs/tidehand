/**
 * Host-local edit history snapshots for TideHand Projects (`Local File History`).
 *
 * Strictly stores snapshots inside `<dataRoot>/projects/<projectId>/file-history/<pathHash>/`
 * with zero files written into user project folders or `.tidehand/`.
 * Coalesces rapid saves from the same source within a 5-minute window, retains up to 30
 * snapshots per file and 50 MiB LRU per project, and generates `TurnChangeFileDiff`-compatible
 * unified diffs & hunks for Desktop and Mobile diff viewers.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { createTwoFilesPatch, parsePatch } from 'diff';
import {
  HostError,
  type TurnChangeDiffHunk,
  type TurnChangeDiffLine,
  type TurnChangeFileDiff,
} from '../../../shared/host';
import type { ProjectRecord } from '../../../shared/projects';
import {
  isPathInExcludedSubdir,
  isPathInImmutableDir,
  normalizeProjectRelPath,
  readProjectImmutableDirsSync,
} from '../../policy/project-scope';

export const FILE_HISTORY_COALESCE_MS = 5 * 60 * 1000;
export const FILE_HISTORY_MAX_PER_FILE = 30;
export const FILE_HISTORY_MAX_PROJECT_BYTES = 50 * 1024 * 1024;
const MAX_SNAPSHOT_FILE_BYTES = 2 * 1024 * 1024;

export type ProjectFileHistorySource = 'desktop' | 'mobile' | 'restore' | 'link_rewrite';

export interface ProjectFileHistoryEntry {
  id: string;
  relPath: string;
  sha256: string;
  bytes: number;
  savedAt: number;
  source: ProjectFileHistorySource;
  summary: string;
}

export interface ProjectFileHistoryDiffResult {
  snapshot: ProjectFileHistoryEntry;
  relPath: string;
  diff: TurnChangeFileDiff;
  snapshotContent: string;
  currentContent: string;
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function sanitizeSegment(raw: string): string {
  const clean = raw.trim();
  if (!clean || /[/\\\0]|\.\./.test(clean)) {
    throw new HostError('INVALID_FIELD', { field: 'projectId' });
  }
  return clean;
}

export function projectFileHistoryRootDir(dataRoot: string, projectId: string): string {
  return join(dataRoot, 'projects', sanitizeSegment(projectId), 'file-history');
}

function fileHistoryBucketDir(dataRoot: string, projectId: string, relPath: string): string {
  const pathHash = sha256Text(normalizeProjectRelPath(relPath));
  return join(projectFileHistoryRootDir(dataRoot, projectId), pathHash);
}

function readBucketIndex(bucketDir: string): ProjectFileHistoryEntry[] {
  const indexPath = join(bucketDir, 'index.json');
  if (!existsSync(indexPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(indexPath, 'utf8')) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is ProjectFileHistoryEntry =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as ProjectFileHistoryEntry).id === 'string' &&
        typeof (item as ProjectFileHistoryEntry).sha256 === 'string',
    );
  } catch {
    return [];
  }
}

function writeBucketIndex(bucketDir: string, entries: readonly ProjectFileHistoryEntry[]): void {
  mkdirSync(bucketDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(bucketDir, 'index.json'), JSON.stringify(entries, null, 2), { encoding: 'utf8', mode: 0o600 });
}

function parseHunksFromUnified(unified: string): { hunks: TurnChangeDiffHunk[]; additions: number; deletions: number } {
  const parsed = parsePatch(unified);
  const hunks: TurnChangeDiffHunk[] = [];
  let additions = 0;
  let deletions = 0;
  for (const patch of parsed) {
    for (const hunk of patch.hunks) {
      let oldLine = hunk.oldStart;
      let newLine = hunk.newStart;
      const lines: TurnChangeDiffLine[] = [];
      for (const raw of hunk.lines) {
        if (raw.startsWith('+')) {
          additions += 1;
          lines.push({ type: 'add', newLine: newLine++, text: raw.slice(1) });
        } else if (raw.startsWith('-')) {
          deletions += 1;
          lines.push({ type: 'del', oldLine: oldLine++, text: raw.slice(1) });
        } else if (raw.startsWith(' ')) {
          lines.push({ type: 'context', oldLine: oldLine++, newLine: newLine++, text: raw.slice(1) });
        }
      }
      hunks.push({
        header: `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
        oldStart: hunk.oldStart,
        oldLines: hunk.oldLines,
        newStart: hunk.newStart,
        newLines: hunk.newLines,
        lines,
      });
    }
  }
  return { hunks, additions, deletions };
}

export function buildProjectFileDiff(relPath: string, beforeText: string, afterText: string): TurnChangeFileDiff {
  const unifiedDiff = createTwoFilesPatch(relPath, relPath, beforeText, afterText, 'snapshot', 'current', {
    context: 3,
  });
  const { hunks, additions, deletions } = parseHunksFromUnified(unifiedDiff);
  return {
    path: relPath,
    status: 'modified',
    additions,
    deletions,
    beforeSha256: sha256Text(beforeText),
    afterSha256: sha256Text(afterText),
    hunks,
    unifiedDiff,
  };
}

function computeDeltaRatio(beforeText: string, afterText: string): number {
  const maxLen = Math.max(beforeText.length, afterText.length, 1);
  return Math.abs(afterText.length - beforeText.length) / maxLen;
}

function enforceProjectHistoryBudget(dataRoot: string, projectId: string): void {
  const rootDir = projectFileHistoryRootDir(dataRoot, projectId);
  if (!existsSync(rootDir)) return;
  const allItems: Array<{ bucketDir: string; entry: ProjectFileHistoryEntry }> = [];
  let totalBytes = 0;

  try {
    for (const dirName of readdirSync(rootDir)) {
      const bucketDir = join(rootDir, dirName);
      const entries = readBucketIndex(bucketDir);
      for (const entry of entries) {
        totalBytes += entry.bytes;
        allItems.push({ bucketDir, entry });
      }
    }
  } catch {
    return;
  }

  if (totalBytes <= FILE_HISTORY_MAX_PROJECT_BYTES) return;
  allItems.sort((a, b) => a.entry.savedAt - b.entry.savedAt);

  const removedByBucket = new Map<string, Set<string>>();
  for (const item of allItems) {
    if (totalBytes <= FILE_HISTORY_MAX_PROJECT_BYTES) break;
    totalBytes -= item.entry.bytes;
    let set = removedByBucket.get(item.bucketDir);
    if (!set) {
      set = new Set<string>();
      removedByBucket.set(item.bucketDir, set);
    }
    set.add(item.entry.id);
    try {
      rmSync(join(item.bucketDir, `${item.entry.id}.txt`), { force: true });
    } catch {
      // Best-effort cleanup.
    }
  }

  for (const [bucketDir, removedIds] of removedByBucket) {
    const remaining = readBucketIndex(bucketDir).filter((e) => !removedIds.has(e.id));
    if (remaining.length === 0) {
      try {
        rmSync(bucketDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup.
      }
    } else {
      writeBucketIndex(bucketDir, remaining);
    }
  }
}

/**
 * Captures a pre-write snapshot of an existing project text file before overwriting it.
 * Never throws into the caller's write path on cache IO errors.
 */
export function captureProjectFileSnapshot(params: {
  dataRoot?: string;
  project: ProjectRecord;
  relPath: string;
  beforeContent: string;
  afterContent: string;
  source: ProjectFileHistorySource;
  nowMs?: number;
  forceNewSnapshot?: boolean;
}): ProjectFileHistoryEntry | undefined {
  const { dataRoot, project, beforeContent, afterContent, source } = params;
  if (!dataRoot) return undefined;
  const relPath = normalizeProjectRelPath(params.relPath);
  if (!relPath) return undefined;

  const beforeSha = sha256Text(beforeContent);
  const afterSha = sha256Text(afterContent);
  if (beforeSha === afterSha) return undefined;

  const bytes = Buffer.byteLength(beforeContent, 'utf8');
  if (bytes > MAX_SNAPSHOT_FILE_BYTES) return undefined;

  try {
    const nowMs = params.nowMs ?? Date.now();
    const bucketDir = fileHistoryBucketDir(dataRoot, project.id, relPath);
    const entries = readBucketIndex(bucketDir);
    const latest = entries[0];

    // Coalesce rapid manual saves from the same source within 5 minutes unless content shifted significantly or forced.
    if (
      !params.forceNewSnapshot &&
      latest &&
      latest.source === source &&
      source !== 'restore' &&
      source !== 'link_rewrite' &&
      nowMs - latest.savedAt < FILE_HISTORY_COALESCE_MS &&
      computeDeltaRatio(beforeContent, afterContent) < 0.3
    ) {
      return latest;
    }

    const id = `snap-${nowMs}-${randomUUID().slice(0, 8)}`;
    const firstNonEmpty = beforeContent
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0 && l !== '---');
    const summary = (firstNonEmpty ?? relPath).slice(0, 80);

    mkdirSync(bucketDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(bucketDir, `${id}.txt`), beforeContent, { encoding: 'utf8', mode: 0o600 });

    const entry: ProjectFileHistoryEntry = {
      id,
      relPath,
      sha256: beforeSha,
      bytes,
      savedAt: nowMs,
      source,
      summary,
    };

    const nextEntries = [entry, ...entries];
    if (nextEntries.length > FILE_HISTORY_MAX_PER_FILE) {
      const evicted = nextEntries.splice(FILE_HISTORY_MAX_PER_FILE);
      for (const old of evicted) {
        try {
          rmSync(join(bucketDir, `${old.id}.txt`), { force: true });
        } catch {
          // Best-effort cleanup.
        }
      }
    }
    writeBucketIndex(bucketDir, nextEntries);
    enforceProjectHistoryBudget(dataRoot, project.id);
    return entry;
  } catch {
    return undefined;
  }
}

function resolveSafeHistoryPath(
  rootPath: string,
  relPath: string,
): { relPath: string; absPath: string; realRoot: string } {
  const realRoot = realpathSync(rootPath);
  const cleanRel = normalizeProjectRelPath(relPath);
  if (!cleanRel || cleanRel.includes('..')) {
    throw new HostError('INVALID_FIELD', { field: 'relPath' });
  }
  const absPath = join(realRoot, cleanRel);
  const relCheck = relative(realRoot, absPath);
  if (isAbsolute(relCheck) || relCheck.startsWith('..') || relCheck.startsWith(`..${sep}`)) {
    throw new HostError('SENSITIVE_PATH_BLOCKED', { relPath: cleanRel });
  }
  if (existsSync(absPath)) {
    const realTarget = realpathSync(absPath);
    const realRel = relative(realRoot, realTarget);
    if (isAbsolute(realRel) || realRel.startsWith('..') || realRel.startsWith(`..${sep}`)) {
      throw new HostError('SENSITIVE_PATH_BLOCKED', { relPath: cleanRel });
    }
  }
  return { relPath: cleanRel, absPath, realRoot };
}

function assertHistoryFileAccessible(
  project: ProjectRecord,
  rawRelPath: string,
  options: { excludedSubdirs?: readonly string[]; requireWritable?: boolean; isOwner?: boolean },
): { relPath: string; absPath: string; realRoot: string } {
  const cleanRel = normalizeProjectRelPath(rawRelPath);
  if (!cleanRel) throw new HostError('INVALID_FIELD', { field: 'relPath' });
  if (
    options.excludedSubdirs &&
    options.excludedSubdirs.length > 0 &&
    isPathInExcludedSubdir(project.rootPath, cleanRel, options.excludedSubdirs)
  ) {
    throw new HostError('FILE_NOT_FOUND', { relPath: cleanRel });
  }
  const resolved = resolveSafeHistoryPath(project.rootPath, cleanRel);
  if (isPathInExcludedSubdir(resolved.realRoot, resolved.absPath, options.excludedSubdirs)) {
    throw new HostError('FILE_NOT_FOUND', { relPath: resolved.relPath });
  }
  if (options.requireWritable && !options.isOwner) {
    const immutableDirs = readProjectImmutableDirsSync(resolved.realRoot);
    if (isPathInImmutableDir(resolved.realRoot, resolved.absPath, immutableDirs).blocked) {
      throw new HostError('IMMUTABLE_SOURCE_DIR', { relPath: resolved.relPath });
    }
  }
  return resolved;
}

export function listProjectFileHistory(params: {
  dataRoot?: string;
  project: ProjectRecord;
  relPath: string;
  limit?: number;
  excludedSubdirs?: readonly string[];
}): { relPath: string; entries: ProjectFileHistoryEntry[] } {
  const { relPath } = assertHistoryFileAccessible(params.project, params.relPath, {
    excludedSubdirs: params.excludedSubdirs,
  });
  if (!params.dataRoot) return { relPath, entries: [] };
  const cap = Math.max(1, Math.min(FILE_HISTORY_MAX_PER_FILE, Math.floor(params.limit ?? 20)));
  const bucketDir = fileHistoryBucketDir(params.dataRoot, params.project.id, relPath);
  const entries = readBucketIndex(bucketDir).slice(0, cap);
  return { relPath, entries };
}

export function readProjectFileHistorySnapshot(params: {
  dataRoot?: string;
  project: ProjectRecord;
  relPath: string;
  snapshotId: string;
  excludedSubdirs?: readonly string[];
}): { entry: ProjectFileHistoryEntry; content: string; relPath: string; absPath: string } {
  const { relPath, absPath } = assertHistoryFileAccessible(params.project, params.relPath, {
    excludedSubdirs: params.excludedSubdirs,
  });
  const snapshotId = params.snapshotId.trim();
  if (!snapshotId || /[/\\\0]|\.\./.test(snapshotId)) {
    throw new HostError('INVALID_FIELD', { field: 'snapshotId' });
  }
  if (!params.dataRoot) throw new HostError('FILE_NOT_FOUND', { relPath, snapshotId });
  const bucketDir = fileHistoryBucketDir(params.dataRoot, params.project.id, relPath);
  const entries = readBucketIndex(bucketDir);
  const entry = entries.find((e) => e.id === snapshotId);
  if (!entry) throw new HostError('FILE_NOT_FOUND', { relPath, snapshotId });
  const snapPath = join(bucketDir, `${entry.id}.txt`);
  if (!existsSync(snapPath)) throw new HostError('FILE_NOT_FOUND', { relPath, snapshotId });
  const content = readFileSync(snapPath, 'utf8');
  return { entry, content, relPath, absPath };
}

export function diffProjectFileHistorySnapshot(params: {
  dataRoot?: string;
  project: ProjectRecord;
  relPath: string;
  snapshotId: string;
  excludedSubdirs?: readonly string[];
}): ProjectFileHistoryDiffResult {
  const { entry, content: snapshotContent, relPath, absPath } = readProjectFileHistorySnapshot(params);
  let currentContent = '';
  if (existsSync(absPath)) {
    const st = statSync(absPath);
    if (st.isFile() && st.size <= MAX_SNAPSHOT_FILE_BYTES) {
      currentContent = readFileSync(absPath, 'utf8');
    }
  }
  const diff = buildProjectFileDiff(relPath, snapshotContent, currentContent);
  return {
    snapshot: entry,
    relPath,
    diff,
    snapshotContent,
    currentContent,
  };
}

export function deleteProjectFileHistory(dataRoot: string | undefined, projectId: string): void {
  if (!dataRoot) return;
  try {
    rmSync(projectFileHistoryRootDir(dataRoot, projectId), { recursive: true, force: true });
  } catch {
    // Best-effort cleanup on project deletion.
  }
}
