/**
 * Host-local edit history snapshots for TideHand Projects (`Local File History`).
 *
 * Strictly stores snapshots inside `<dataRoot>/projects/<projectId>/file-history/<pathHash>/`
 * with zero files written into user project folders or `.tidehand/`.
 * Uses caller-supplied `resolveSafeProjectPath` (never weakening path/symlink/sensitive-file checks),
 * atomic index writes, 5-minute coalescing (line-delta aware & monotonic-clock safe),
 * 30 snapshots/file & 50 MiB/project LRU (including orphan cleanup), path migration on rename/move,
 * and bounded `TurnChangeFileDiff` responses strictly under the 700 KiB remote frame ceiling.
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
const MAX_REMOTE_DIFF_UTF8_BYTES = 420_000;
const SNAPSHOT_ID_RE = /^snap-\d+-[a-z0-9]{6,16}$/i;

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
  truncated?: boolean;
}

export type SafeProjectPathResolver = (
  rootPath: string,
  relPath: string,
) => { realRoot: string; relPath: string; absPath: string };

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
        SNAPSHOT_ID_RE.test((item as ProjectFileHistoryEntry).id) &&
        typeof (item as ProjectFileHistoryEntry).sha256 === 'string',
    );
  } catch {
    return [];
  }
}

function writeFileAtomicPrivate(targetPath: string, content: string): void {
  const tmpPath = `${targetPath}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpPath, targetPath);
}

function writeBucketIndex(bucketDir: string, entries: readonly ProjectFileHistoryEntry[]): void {
  mkdirSync(bucketDir, { recursive: true, mode: 0o700 });
  writeFileAtomicPrivate(join(bucketDir, 'index.json'), JSON.stringify(entries, null, 2));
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

function computeChangedLineRatio(beforeText: string, afterText: string): number {
  const aLines = beforeText.split('\n');
  const bLines = afterText.split('\n');
  const maxLines = Math.max(aLines.length, bLines.length, 1);
  let changed = Math.abs(aLines.length - bLines.length);
  const minLines = Math.min(aLines.length, bLines.length);
  for (let i = 0; i < minLines; i++) {
    if (aLines[i] !== bLines[i]) changed += 1;
  }
  return changed / maxLines;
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
      const validFiles = new Set(entries.map((e) => `${e.id}.txt`));
      // Sweep orphan `.txt` or `.tmp` files not referenced by index.json.
      try {
        for (const fName of readdirSync(bucketDir)) {
          if (fName === 'index.json') continue;
          if (!validFiles.has(fName)) {
            rmSync(join(bucketDir, fName), { force: true });
          }
        }
      } catch {
        // Best-effort orphan sweep.
      }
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

    // Coalesce rapid manual saves from the same source within 5 minutes unless content shifted significantly,
    // clock moved backwards, or forced.
    if (
      !params.forceNewSnapshot &&
      latest &&
      latest.source === source &&
      source !== 'restore' &&
      source !== 'link_rewrite' &&
      nowMs >= latest.savedAt &&
      nowMs - latest.savedAt < FILE_HISTORY_COALESCE_MS &&
      computeChangedLineRatio(beforeContent, afterContent) < 0.3
    ) {
      return latest;
    }

    const id = `snap-${nowMs}-${randomUUID().replace(/-/g, '').slice(0, 8)}`;
    const firstNonEmpty = beforeContent
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0 && l !== '---');
    const summary = (firstNonEmpty ?? relPath).slice(0, 80);

    mkdirSync(bucketDir, { recursive: true, mode: 0o700 });
    writeFileAtomicPrivate(join(bucketDir, `${id}.txt`), beforeContent);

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

/**
 * Migrates snapshot buckets when a file or folder is renamed/moved so edit history stays attached.
 */
export function migrateProjectFileHistoryPath(params: {
  dataRoot?: string;
  projectId: string;
  oldRelPath: string;
  newRelPath: string;
}): void {
  if (!params.dataRoot) return;
  const oldClean = normalizeProjectRelPath(params.oldRelPath);
  const newClean = normalizeProjectRelPath(params.newRelPath);
  if (!oldClean || !newClean || oldClean === newClean) return;

  const rootDir = projectFileHistoryRootDir(params.dataRoot, params.projectId);
  if (!existsSync(rootDir)) return;

  try {
    const oldPrefix = `${oldClean}/`;
    for (const dirName of readdirSync(rootDir)) {
      const bucketDir = join(rootDir, dirName);
      const entries = readBucketIndex(bucketDir);
      if (entries.length === 0) continue;
      const sampleRel = normalizeProjectRelPath(entries[0]!.relPath);
      let targetRel: string | undefined;
      if (sampleRel === oldClean) {
        targetRel = newClean;
      } else if (sampleRel.startsWith(oldPrefix)) {
        targetRel = `${newClean}/${sampleRel.slice(oldPrefix.length)}`;
      }
      if (!targetRel) continue;

      const updatedEntries = entries.map((e) => ({ ...e, relPath: targetRel! }));
      const nextBucketDir = fileHistoryBucketDir(params.dataRoot, params.projectId, targetRel);
      if (nextBucketDir === bucketDir) {
        writeBucketIndex(bucketDir, updatedEntries);
        continue;
      }
      if (!existsSync(nextBucketDir)) {
        renameSync(bucketDir, nextBucketDir);
        writeBucketIndex(nextBucketDir, updatedEntries);
      } else {
        // Merge if target bucket already exists.
        const merged = [...readBucketIndex(nextBucketDir), ...updatedEntries]
          .sort((a, b) => b.savedAt - a.savedAt)
          .slice(0, FILE_HISTORY_MAX_PER_FILE);
        for (const e of updatedEntries) {
          const srcTxt = join(bucketDir, `${e.id}.txt`);
          const dstTxt = join(nextBucketDir, `${e.id}.txt`);
          if (existsSync(srcTxt) && !existsSync(dstTxt)) {
            renameSync(srcTxt, dstTxt);
          }
        }
        writeBucketIndex(nextBucketDir, merged);
        rmSync(bucketDir, { recursive: true, force: true });
      }
    }
  } catch {
    // Non-fatal history bucket migration error.
  }
}

function resolveHistoryPathGuarded(
  project: ProjectRecord,
  rawRelPath: string,
  resolveSafePath: SafeProjectPathResolver,
  options: { excludedSubdirs?: readonly string[]; requireWritable?: boolean; isOwner?: boolean },
): { relPath: string; absPath: string; realRoot: string; blockedByExcluded: boolean } {
  const cleanRel = normalizeProjectRelPath(rawRelPath);
  if (!cleanRel) throw new HostError('INVALID_FIELD', { field: 'relPath' });
  if (
    options.excludedSubdirs &&
    options.excludedSubdirs.length > 0 &&
    isPathInExcludedSubdir(project.rootPath, cleanRel, options.excludedSubdirs)
  ) {
    return { relPath: cleanRel, absPath: '', realRoot: project.rootPath, blockedByExcluded: true };
  }
  const resolved = resolveSafePath(project.rootPath, cleanRel);
  if (isPathInExcludedSubdir(resolved.realRoot, resolved.absPath, options.excludedSubdirs)) {
    return { ...resolved, blockedByExcluded: true };
  }
  if (options.requireWritable && !options.isOwner) {
    const immutableDirs = readProjectImmutableDirsSync(resolved.realRoot);
    if (isPathInImmutableDir(resolved.realRoot, resolved.absPath, immutableDirs).blocked) {
      throw new HostError('IMMUTABLE_SOURCE_DIR', { relPath: resolved.relPath });
    }
  }
  return { ...resolved, blockedByExcluded: false };
}

export function listProjectFileHistory(params: {
  dataRoot?: string;
  project: ProjectRecord;
  relPath: string;
  resolveSafePath: SafeProjectPathResolver;
  limit?: number;
  excludedSubdirs?: readonly string[];
}): { relPath: string; entries: ProjectFileHistoryEntry[] } {
  const resolved = resolveHistoryPathGuarded(params.project, params.relPath, params.resolveSafePath, {
    excludedSubdirs: params.excludedSubdirs,
  });
  // Anti-oracle: excludedSubdirs returns the exact same empty shape as any non-existent path.
  if (resolved.blockedByExcluded || !params.dataRoot) {
    return { relPath: resolved.relPath, entries: [] };
  }
  const cap = Math.max(1, Math.min(FILE_HISTORY_MAX_PER_FILE, Math.floor(params.limit ?? 20)));
  const bucketDir = fileHistoryBucketDir(params.dataRoot, params.project.id, resolved.relPath);
  const entries = readBucketIndex(bucketDir).slice(0, cap);
  return { relPath: resolved.relPath, entries };
}

export function readProjectFileHistorySnapshot(params: {
  dataRoot?: string;
  project: ProjectRecord;
  relPath: string;
  snapshotId: string;
  resolveSafePath: SafeProjectPathResolver;
  excludedSubdirs?: readonly string[];
}): { entry: ProjectFileHistoryEntry; content: string; relPath: string; absPath: string } {
  const resolved = resolveHistoryPathGuarded(params.project, params.relPath, params.resolveSafePath, {
    excludedSubdirs: params.excludedSubdirs,
  });
  if (resolved.blockedByExcluded) {
    throw new HostError('FILE_NOT_FOUND', { relPath: resolved.relPath });
  }
  const snapshotId = params.snapshotId.trim();
  if (!SNAPSHOT_ID_RE.test(snapshotId)) {
    throw new HostError('INVALID_FIELD', { field: 'snapshotId' });
  }
  if (!params.dataRoot) throw new HostError('FILE_NOT_FOUND', { relPath: resolved.relPath });
  const bucketDir = fileHistoryBucketDir(params.dataRoot, params.project.id, resolved.relPath);
  const entries = readBucketIndex(bucketDir);
  const entry = entries.find((e) => e.id === snapshotId);
  if (!entry) throw new HostError('FILE_NOT_FOUND', { relPath: resolved.relPath });
  const snapPath = join(bucketDir, `${entry.id}.txt`);
  if (!existsSync(snapPath)) throw new HostError('FILE_NOT_FOUND', { relPath: resolved.relPath });
  const content = readFileSync(snapPath, 'utf8');
  return { entry, content, relPath: resolved.relPath, absPath: resolved.absPath };
}

export function diffProjectFileHistorySnapshot(params: {
  dataRoot?: string;
  project: ProjectRecord;
  relPath: string;
  snapshotId: string;
  resolveSafePath: SafeProjectPathResolver;
  isRemote?: boolean;
  excludedSubdirs?: readonly string[];
}): ProjectFileHistoryDiffResult {
  const { entry, content: snapshotContent, relPath, absPath } = readProjectFileHistorySnapshot(params);
  let currentContent = '';
  if (existsSync(absPath)) {
    const st = statSync(absPath);
    if (!st.isFile()) {
      throw new HostError('RESOURCE_UNREADABLE', { relPath });
    }
    if (st.size > MAX_SNAPSHOT_FILE_BYTES) {
      throw new HostError('FILE_TOO_LARGE', { relPath, bytes: st.size, maxBytes: MAX_SNAPSHOT_FILE_BYTES });
    }
    currentContent = readFileSync(absPath, 'utf8');
  }

  let diff = buildProjectFileDiff(relPath, snapshotContent, currentContent);
  let truncated = false;

  if (params.isRemote && Buffer.byteLength(JSON.stringify(diff), 'utf8') > MAX_REMOTE_DIFF_UTF8_BYTES) {
    truncated = true;
    const boundedHunks: TurnChangeDiffHunk[] = [];
    let used = 0;
    const hunkBudget = Math.floor(MAX_REMOTE_DIFF_UTF8_BYTES * 0.45);
    for (const h of diff.hunks) {
      const hBytes = Buffer.byteLength(JSON.stringify(h), 'utf8');
      if (used + hBytes <= hunkBudget) {
        boundedHunks.push(h);
        used += hBytes;
        continue;
      }
      // Trim lines inside an oversized hunk so even a single giant hunk strictly respects the remote budget.
      const trimmedLines: TurnChangeDiffLine[] = [];
      let hunkUsed = Buffer.byteLength(h.header, 'utf8') + 64;
      for (const line of h.lines) {
        const lineBytes = Buffer.byteLength(JSON.stringify(line), 'utf8');
        if (used + hunkUsed + lineBytes > hunkBudget) break;
        trimmedLines.push(line);
        hunkUsed += lineBytes;
      }
      if (trimmedLines.length > 0) {
        boundedHunks.push({ ...h, lines: trimmedLines });
        used += hunkUsed;
      }
      break;
    }
    const maxUnifiedBytes = Math.floor(MAX_REMOTE_DIFF_UTF8_BYTES * 0.4);
    let boundedUnified = diff.unifiedDiff;
    if (Buffer.byteLength(boundedUnified, 'utf8') > maxUnifiedBytes) {
      const rawBuf = Buffer.from(boundedUnified, 'utf8').subarray(0, maxUnifiedBytes);
      boundedUnified = `${rawBuf.toString('utf8').replace(/\uFFFD+$/, '')}\n…[diff truncated for remote transport]`;
    }
    diff = {
      ...diff,
      hunks: boundedHunks,
      unifiedDiff: boundedUnified,
    };
  }

  return {
    snapshot: entry,
    relPath,
    diff,
    ...(truncated ? { truncated: true } : {}),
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
