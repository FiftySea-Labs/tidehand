import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync, statSync, watch, type FSWatcher } from 'node:fs';
import type { Store } from '../../../shared/host';
import type { TurnContextSection } from '../../context/turn-context';
import {
  PROJECT_AUTOMATIONS_FILE,
  PROJECT_MANIFEST_FILE,
  PROJECT_MEMORY_DIR,
  PROJECT_MEMORY_INDEX_FILE,
  PROJECT_METADATA_DIR,
  type ProjectFsDeltaEvent,
  type ProjectRecord,
} from '../../../shared/projects';
import { isPathInExcludedSubdir, normalizeProjectRelPath } from '../../policy/project-scope';
import { getProjectExcludedSubdirs, isOwnerPolicy, type PrincipalAclPolicy } from '../../remote/acl';
import { sanitizeContextRefsInput } from '../bots/types';
import { resolveInstructionsFileName } from './manifest';
import { buildProjectTopicShiftTurnContext, resolveSessionProjectForCaller } from './rollover';

const WATCH_IGNORED_SEGMENTS = new Set([
  '.git',
  'node_modules',
  '.worktree',
  '.DS_Store',
  'dist',
  'out',
  '.vite',
  '.next',
  '.turbo',
  'coverage',
]);

const DEFAULT_DEBOUNCE_MS = 300;
const DEFAULT_MAX_ACTIVE_ROOTS = 12;
const MAX_DELTA_REL_PATHS = 100;
const MAX_RECENT_EDITS_PER_PROJECT = 128;
const MAX_INTERNAL_WRITE_MARKS_PER_PROJECT = 512;
const INTERNAL_WRITE_GRACE_MS = 1_500;

export function isIgnoredProjectWatchPath(rawFilename: string | Buffer | null | undefined): boolean {
  if (!rawFilename) return false;
  const raw = typeof rawFilename === 'string' ? rawFilename : rawFilename.toString('utf8');
  if (!raw) return false;
  const parts = raw.replace(/\\/g, '/').split('/').filter(Boolean);
  for (const segment of parts) {
    if (WATCH_IGNORED_SEGMENTS.has(segment)) return true;
    if (segment.includes('.tmp.') || segment.endsWith('.tmp') || segment.endsWith('~')) return true;
  }
  return false;
}

export function normalizeWatchRelPath(rawFilename: string | Buffer | null | undefined): string | undefined {
  if (!rawFilename) return undefined;
  const raw = typeof rawFilename === 'string' ? rawFilename : rawFilename.toString('utf8');
  if (!raw.trim()) return undefined;
  const normalized = normalizeProjectRelPath(raw);
  return normalized || undefined;
}

interface PendingDeltaBatch {
  relPaths: Set<string>;
  fullRefresh: boolean;
  manifestChanged: boolean;
  automationsChanged: boolean;
  memoryChanged: boolean;
}

interface ActiveProjectRootWatcher {
  projectId: string;
  root: string;
  watcher: FSWatcher;
  refIds: Set<string>;
  batch: PendingDeltaBatch;
  debounceTimer?: ReturnType<typeof setTimeout>;
}

export interface CreateProjectWatcherOptions {
  onDelta?: (event: ProjectFsDeltaEvent) => void;
  debounceMs?: number;
  maxActiveRoots?: number;
  now?: () => number;
}

function emptyBatch(): PendingDeltaBatch {
  return {
    relPaths: new Set(),
    fullRefresh: false,
    manifestChanged: false,
    automationsChanged: false,
    memoryChanged: false,
  };
}

const MANIFEST_REL_PATH = `${PROJECT_METADATA_DIR}/${PROJECT_MANIFEST_FILE}`;
const AUTOMATIONS_REL_PATH = `${PROJECT_METADATA_DIR}/${PROJECT_AUTOMATIONS_FILE}`;
const MEMORY_REL_PREFIX = `${PROJECT_METADATA_DIR}/${PROJECT_MEMORY_DIR}`;

function classifyMetadataRelPath(relPath: string, batch: PendingDeltaBatch): void {
  if (relPath === MANIFEST_REL_PATH) {
    batch.manifestChanged = true;
  } else if (relPath === AUTOMATIONS_REL_PATH) {
    batch.automationsChanged = true;
  } else if (relPath === MEMORY_REL_PREFIX || relPath.startsWith(`${MEMORY_REL_PREFIX}/`)) {
    batch.memoryChanged = true;
  } else if (relPath === PROJECT_METADATA_DIR) {
    // Directory-level event on `.tidehand` (common on Linux or atomic renames): treat conservatively.
    batch.manifestChanged = true;
    batch.automationsChanged = true;
    batch.memoryChanged = true;
  }
}

/**
 * Ref-counted, path-level live filesystem watcher for active Projects.
 * Coalesces bursts over 300ms, caps active roots at 12, ignores VCS/build/temp files,
 * and tracks recent external edits so AI turns receive concise `<turn-context>` updates
 * without invalidating frozen Layer 1/2 KV prompt caches.
 */
export function createProjectWatcher(options: CreateProjectWatcherOptions = {}) {
  const debounceMs = Math.max(10, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
  const maxActiveRoots = Math.max(1, options.maxActiveRoots ?? DEFAULT_MAX_ACTIVE_ROOTS);
  const nowFn = options.now ?? Date.now;

  const byProjectId = new Map<string, ActiveProjectRootWatcher>();
  const tokenToProjectId = new Map<string, string>();
  const tokenToOwnerKey = new Map<string, string>();
  const ownerKeyToTokens = new Map<string, Set<string>>();
  const recentExternalEdits = new Map<string, Map<string, number>>();
  const internalWriteMarks = new Map<string, Map<string, number>>();
  let closed = false;

  function registerOwnerToken(watchId: string, ownerKey?: string): void {
    const cleanOwner = typeof ownerKey === 'string' ? ownerKey.trim() : '';
    if (!cleanOwner) return;
    tokenToOwnerKey.set(watchId, cleanOwner);
    let set = ownerKeyToTokens.get(cleanOwner);
    if (!set) {
      set = new Set();
      ownerKeyToTokens.set(cleanOwner, set);
    }
    set.add(watchId);
  }

  function unregisterOwnerToken(watchId: string): void {
    const ownerKey = tokenToOwnerKey.get(watchId);
    if (!ownerKey) return;
    tokenToOwnerKey.delete(watchId);
    const set = ownerKeyToTokens.get(ownerKey);
    if (!set) return;
    set.delete(watchId);
    if (set.size === 0) ownerKeyToTokens.delete(ownerKey);
  }

  function markInternalWrite(projectId: string, relPath: string): void {
    const clean = normalizeProjectRelPath(relPath);
    if (!clean) return;
    const nowMs = nowFn();
    let map = internalWriteMarks.get(projectId);
    if (!map) {
      map = new Map();
      internalWriteMarks.set(projectId, map);
    }
    // Re-insert so Map iteration order tracks recency; prune expired entries from oldest first.
    map.delete(clean);
    for (const [key, markedAt] of map.entries()) {
      if (nowMs - markedAt > INTERNAL_WRITE_GRACE_MS) {
        map.delete(key);
      } else {
        break;
      }
    }
    if (map.size >= MAX_INTERNAL_WRITE_MARKS_PER_PROJECT) {
      for (const [key, markedAt] of map.entries()) {
        if (nowMs - markedAt > INTERNAL_WRITE_GRACE_MS) map.delete(key);
      }
      while (map.size >= MAX_INTERNAL_WRITE_MARKS_PER_PROJECT) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
    }
    map.set(clean, nowMs);
  }

  function isRecentlyMarkedInternal(projectId: string, relPath: string, nowMs: number): boolean {
    const map = internalWriteMarks.get(projectId);
    if (!map) return false;
    const markedAt = map.get(relPath);
    if (markedAt === undefined) return false;
    if (nowMs - markedAt <= INTERNAL_WRITE_GRACE_MS) {
      return true;
    }
    map.delete(relPath);
    if (map.size === 0) internalWriteMarks.delete(projectId);
    return false;
  }

  function recordExternalEdit(projectId: string, relPath: string, ts = nowFn()): void {
    const clean = normalizeProjectRelPath(relPath);
    if (!clean) return;
    if (isRecentlyMarkedInternal(projectId, clean, ts)) return;
    let map = recentExternalEdits.get(projectId);
    if (!map) {
      map = new Map();
      recentExternalEdits.set(projectId, map);
    }
    // Re-insert so insertion order reflects recency.
    map.delete(clean);
    map.set(clean, ts);
    while (map.size > MAX_RECENT_EDITS_PER_PROJECT) {
      const oldest = map.keys().next().value;
      if (!oldest) break;
      map.delete(oldest);
    }
  }

  function flushEntry(entry: ActiveProjectRootWatcher): void {
    entry.debounceTimer = undefined;
    if (closed || !byProjectId.has(entry.projectId)) return;
    const batch = entry.batch;
    entry.batch = emptyBatch();

    const relPaths = [...batch.relPaths].slice(0, MAX_DELTA_REL_PATHS);
    const event: ProjectFsDeltaEvent = {
      projectId: entry.projectId,
      relPaths,
      fullRefresh: batch.fullRefresh,
      manifestChanged: batch.manifestChanged,
      automationsChanged: batch.automationsChanged,
      memoryChanged: batch.memoryChanged,
    };

    const ts = nowFn();
    for (const rel of relPaths) {
      recordExternalEdit(entry.projectId, rel, ts);
    }
    if (event.memoryChanged && !relPaths.includes(`${MEMORY_REL_PREFIX}/${PROJECT_MEMORY_INDEX_FILE}`)) {
      recordExternalEdit(entry.projectId, `${MEMORY_REL_PREFIX}/${PROJECT_MEMORY_INDEX_FILE}`, ts);
    }

    options.onDelta?.(event);
  }

  function scheduleFlush(entry: ActiveProjectRootWatcher): void {
    if (closed) return;
    if (entry.debounceTimer) clearTimeout(entry.debounceTimer);
    entry.debounceTimer = setTimeout(() => flushEntry(entry), debounceMs);
    entry.debounceTimer.unref?.();
  }

  function recordRawWatchEvent(entry: ActiveProjectRootWatcher, rawFilename: string | Buffer | null | undefined): void {
    if (isIgnoredProjectWatchPath(rawFilename)) return;
    const relPath = normalizeWatchRelPath(rawFilename);
    if (!relPath) {
      entry.batch.fullRefresh = true;
    } else {
      classifyMetadataRelPath(relPath, entry.batch);
      if (entry.batch.relPaths.size >= MAX_DELTA_REL_PATHS) {
        entry.batch.fullRefresh = true;
      } else {
        entry.batch.relPaths.add(relPath);
      }
    }
    scheduleFlush(entry);
  }

  function tearDownProject(projectId: string): void {
    const entry = byProjectId.get(projectId);
    if (!entry) return;
    byProjectId.delete(projectId);
    if (entry.debounceTimer) {
      clearTimeout(entry.debounceTimer);
      entry.debounceTimer = undefined;
    }
    for (const token of entry.refIds) {
      tokenToProjectId.delete(token);
      unregisterOwnerToken(token);
    }
    try {
      entry.watcher.close();
    } catch {
      // Ignore already-closed OS watcher descriptors.
    }
  }

  function start(projectId: string, rootPath: string, ownerKey?: string): { watchId: string; active: boolean } {
    if (closed || !projectId || !rootPath) return { watchId: '', active: false };
    let realRoot: string;
    try {
      if (!existsSync(rootPath) || !statSync(rootPath).isDirectory()) {
        return { watchId: '', active: false };
      }
      realRoot = realpathSync(rootPath);
    } catch {
      return { watchId: '', active: false };
    }

    const existing = byProjectId.get(projectId);
    if (existing) {
      const watchId = randomUUID();
      existing.refIds.add(watchId);
      tokenToProjectId.set(watchId, projectId);
      registerOwnerToken(watchId, ownerKey);
      return { watchId, active: true };
    }

    if (byProjectId.size >= maxActiveRoots) {
      return { watchId: '', active: false };
    }

    const watchId = randomUUID();
    const onWatchEvent = (_eventType: string, filename: string | Buffer | null) => {
      const current = byProjectId.get(projectId);
      if (current) recordRawWatchEvent(current, filename);
    };
    try {
      const entry: ActiveProjectRootWatcher = {
        projectId,
        root: realRoot,
        watcher: undefined as unknown as FSWatcher,
        refIds: new Set([watchId]),
        batch: emptyBatch(),
      };
      let watcher: FSWatcher;
      try {
        watcher = watch(realRoot, { recursive: true, persistent: false }, onWatchEvent);
      } catch (err) {
        const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
        if (code === 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM' || code === 'ENOSPC' || code === 'EPERM') {
          watcher = watch(realRoot, { recursive: false, persistent: false }, onWatchEvent);
        } else {
          throw err;
        }
      }
      entry.watcher = watcher;
      watcher.on('error', () => {
        tearDownProject(projectId);
      });
      byProjectId.set(projectId, entry);
      tokenToProjectId.set(watchId, projectId);
      registerOwnerToken(watchId, ownerKey);
      return { watchId, active: true };
    } catch {
      return { watchId: '', active: false };
    }
  }

  function stop(watchId: string): { stopped: boolean } {
    const projectId = tokenToProjectId.get(watchId);
    if (!projectId) return { stopped: false };
    tokenToProjectId.delete(watchId);
    unregisterOwnerToken(watchId);
    const entry = byProjectId.get(projectId);
    if (!entry) return { stopped: true };
    entry.refIds.delete(watchId);
    if (entry.refIds.size === 0) {
      tearDownProject(projectId);
    }
    return { stopped: true };
  }

  function releaseOwner(ownerKey: string): number {
    const cleanOwner = typeof ownerKey === 'string' ? ownerKey.trim() : '';
    if (!cleanOwner) return 0;
    const tokens = ownerKeyToTokens.get(cleanOwner);
    if (!tokens || tokens.size === 0) return 0;
    let released = 0;
    for (const watchId of [...tokens]) {
      if (stop(watchId).stopped) released += 1;
    }
    ownerKeyToTokens.delete(cleanOwner);
    return released;
  }

  function stopForProject(projectId: string): void {
    tearDownProject(projectId);
    recentExternalEdits.delete(projectId);
    internalWriteMarks.delete(projectId);
  }

  function getRecentExternalEditsSince(projectId: string, sinceMs: number): string[] {
    const map = recentExternalEdits.get(projectId);
    if (!map || map.size === 0) return [];
    const out: string[] = [];
    for (const [relPath, editedAt] of map.entries()) {
      if (editedAt > sinceMs) out.push(relPath);
    }
    return out;
  }

  function closeAll(): void {
    closed = true;
    for (const projectId of [...byProjectId.keys()]) {
      tearDownProject(projectId);
    }
    tokenToProjectId.clear();
    tokenToOwnerKey.clear();
    ownerKeyToTokens.clear();
  }

  return {
    start,
    stop,
    releaseOwner,
    stopForProject,
    closeAll,
    markInternalWrite,
    recordExternalEdit,
    getRecentExternalEditsSince,
    hasWatchId: (watchId: string) => tokenToProjectId.has(watchId),
    internalWriteMarksSize: (projectId?: string) => {
      if (projectId !== undefined) return internalWriteMarks.get(projectId)?.size ?? 0;
      let total = 0;
      for (const map of internalWriteMarks.values()) total += map.size;
      return total;
    },
    activeRootCount: () => byProjectId.size,
  };
}

export type ProjectWatcher = ReturnType<typeof createProjectWatcher>;

/**
 * Builds a concise `<turn-context>` section when `PROJECT.md` (or configured instructions),
 * `MEMORY.md`, or the currently focused project file was modified externally since the
 * previous turn, keeping frozen Layer 1/2 KV prompt caches completely intact.
 */
export function buildProjectExternalEditsTurnContext(params: {
  project: ProjectRecord;
  sinceMs: number;
  getRecentExternalEditsSince: (projectId: string, sinceMs: number) => string[];
  focusedRelPaths?: readonly string[];
  excludedSubdirs?: readonly string[];
  isNonOwner: boolean;
  isExternalGroup: boolean;
}): TurnContextSection | undefined {
  if (params.sinceMs <= 0) return undefined;
  const recent = params.getRecentExternalEditsSince(params.project.id, params.sinceMs);
  if (recent.length === 0) return undefined;

  const instructionsFile = resolveInstructionsFileName(params.project.rootPath);
  const memoryIndexRel = `${PROJECT_METADATA_DIR}/${PROJECT_MEMORY_DIR}/${PROJECT_MEMORY_INDEX_FILE}`;
  const focusedSet = new Set(
    (params.focusedRelPaths ?? []).map((p) => normalizeProjectRelPath(p)).filter((p) => p.length > 0),
  );
  const excluded = params.excludedSubdirs ?? [];

  const relevant: string[] = [];
  for (const rel of recent) {
    if (excluded.length > 0 && isPathInExcludedSubdir(params.project.rootPath, rel, excluded)) {
      continue;
    }
    const isInstructions = rel === instructionsFile;
    const isMemory = rel === memoryIndexRel || rel.startsWith(`${PROJECT_METADATA_DIR}/${PROJECT_MEMORY_DIR}/`);
    const isFocused = focusedSet.has(rel);

    if ((isInstructions || isMemory) && (params.isNonOwner || params.isExternalGroup)) {
      continue;
    }
    if (isInstructions || isMemory || isFocused) {
      relevant.push(rel);
    }
  }

  if (relevant.length === 0) return undefined;
  const unique = [...new Set(relevant)].slice(0, 8);
  return {
    kind: 'project_external_edits',
    lines: [
      `External file edits since last turn in project "${params.project.name}": ${unique.join(', ')}. Re-read these files before relying on earlier snippets from this conversation.`,
    ],
  };
}

/**
 * Convenience wrapper for BOT `run-lifecycle.ts` so external-edit `<turn-context>` injection
 * stays a single call while enforcing project resolution and `excludedSubdirs` redaction.
 */
export function buildBotProjectExternalEditsTurnContext(params: {
  store: Store;
  botId: string;
  sessionProjectId?: string;
  sinceMs: number;
  rawContextRefs: unknown;
  isGroupChannel: boolean;
  nonOwnerRun: boolean;
  callerPolicy?: PrincipalAclPolicy;
  getProjectRecentExternalEditsSince?: (projectId: string, sinceMs: number) => string[];
}): TurnContextSection | undefined {
  if (!params.getProjectRecentExternalEditsSince || params.isGroupChannel) return undefined;
  const project = resolveSessionProjectForCaller(
    params.store,
    'bot',
    params.botId,
    params.sessionProjectId,
    params.nonOwnerRun ? params.callerPolicy : undefined,
  );
  if (!project) return undefined;
  const focusedRelPaths = sanitizeContextRefsInput(params.rawContextRefs)
    .filter((ref) => (ref.kind === 'file' || ref.kind === 'dir') && ref.id.trim())
    .map((ref) => ref.id);
  const excludedSubdirs =
    params.nonOwnerRun && params.callerPolicy && !isOwnerPolicy(params.callerPolicy)
      ? getProjectExcludedSubdirs(params.callerPolicy, project.id)
      : [];
  return buildProjectExternalEditsTurnContext({
    project,
    sinceMs: params.sinceMs,
    getRecentExternalEditsSince: params.getProjectRecentExternalEditsSince,
    focusedRelPaths,
    excludedSubdirs,
    isNonOwner: params.nonOwnerRun,
    isExternalGroup: params.isGroupChannel,
  });
}

export function collectBotProjectTurnContextSections(
  params: Parameters<typeof buildProjectTopicShiftTurnContext>[0] & {
    sinceMs: number;
    getProjectRecentExternalEditsSince?: (projectId: string, sinceMs: number) => string[];
  },
): TurnContextSection[] {
  const sections: TurnContextSection[] = [];
  const topicShift = buildProjectTopicShiftTurnContext(params);
  if (topicShift) sections.push(topicShift);
  const externalEdits = buildBotProjectExternalEditsTurnContext({
    store: params.store,
    botId: params.botId,
    sessionProjectId: params.session.projectId,
    sinceMs: params.sinceMs,
    rawContextRefs: params.rawContextRefs,
    isGroupChannel: params.isGroupChannel,
    nonOwnerRun: params.nonOwnerRun,
    callerPolicy: params.callerPolicy,
    getProjectRecentExternalEditsSince: params.getProjectRecentExternalEditsSince,
  });
  if (externalEdits) sections.push(externalEdits);
  return sections;
}
