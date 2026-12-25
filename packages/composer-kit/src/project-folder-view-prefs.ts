/**
 * Client-local per-folder view preference persistence for TideHand Projects.
 *
 * Pure TypeScript (no DOM / React Native / Node dependencies) so Desktop (`localStorage`)
 * and Mobile (MMKV `tidehand.prefs.v1`) share identical key scoping, validation, merge
 * semantics, and bounded LRU eviction.
 */

export type ProjectFolderViewModePref = 'list' | 'table' | 'gallery' | 'calendar';
export type ProjectCalendarSubModePref = 'month' | 'timeline';
export type ProjectCalendarSubModeState = 'auto' | ProjectCalendarSubModePref;
export type ProjectTimelineAxisKindPref = 'iso_date' | 'narrative';

export interface ProjectFolderViewPreference {
  viewMode?: ProjectFolderViewModePref;
  calendarSubMode?: ProjectCalendarSubModePref;
  calendarDateField?: string;
  updatedAt: number;
}

export interface ProjectFolderViewPreferencePatch {
  viewMode?: ProjectFolderViewModePref;
  calendarSubMode?: ProjectCalendarSubModePref;
  calendarDateField?: string;
}

export interface SyncKeyValueStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface StoredFolderViewPrefsBucketV1 {
  version: 1;
  entries: Record<string, ProjectFolderViewPreference>;
}

export const PROJECT_FOLDER_VIEW_PREFS_STORAGE_PREFIX = 'tidehand:project-folder-views:v1:';
export const MAX_PROJECT_FOLDER_VIEW_PREFS_PER_HOST = 300;

const VALID_VIEW_MODES = new Set<ProjectFolderViewModePref>(['list', 'table', 'gallery', 'calendar']);
const VALID_CALENDAR_SUB_MODES = new Set<ProjectCalendarSubModePref>(['month', 'timeline']);
const DATE_FIELD_KEY_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export function normalizeProjectFolderHostId(hostId: string | undefined): string {
  const trimmed = hostId?.trim();
  return trimmed ? trimmed : 'local';
}

export function normalizeProjectFolderRelDir(relDir: string | undefined): string {
  if (!relDir) return '';
  return relDir
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\/+|\/+$/g, '');
}

export function getProjectFolderViewPrefsStorageKey(hostId: string | undefined): string {
  return `${PROJECT_FOLDER_VIEW_PREFS_STORAGE_PREFIX}${normalizeProjectFolderHostId(hostId)}`;
}

export function makeProjectFolderViewEntryKey(projectId: string, relDir: string | undefined): string {
  return `${projectId.trim()}::${normalizeProjectFolderRelDir(relDir)}`;
}

export function isValidProjectFolderViewMode(value: unknown): value is ProjectFolderViewModePref {
  return typeof value === 'string' && VALID_VIEW_MODES.has(value as ProjectFolderViewModePref);
}

export function isValidProjectCalendarSubMode(value: unknown): value is ProjectCalendarSubModePref {
  return typeof value === 'string' && VALID_CALENDAR_SUB_MODES.has(value as ProjectCalendarSubModePref);
}

export function isValidProjectCalendarDateField(value: unknown): value is string {
  return typeof value === 'string' && DATE_FIELD_KEY_RE.test(value.trim());
}

function sanitizePreferenceEntry(raw: unknown): ProjectFolderViewPreference | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const viewMode = isValidProjectFolderViewMode(obj.viewMode) ? obj.viewMode : undefined;
  const calendarSubMode = isValidProjectCalendarSubMode(obj.calendarSubMode) ? obj.calendarSubMode : undefined;
  const calendarDateField =
    typeof obj.calendarDateField === 'string' && isValidProjectCalendarDateField(obj.calendarDateField)
      ? obj.calendarDateField.trim()
      : undefined;
  if (!viewMode && !calendarSubMode && !calendarDateField) return null;
  const updatedAt =
    typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt > 0 ? obj.updatedAt : 0;
  return {
    ...(viewMode ? { viewMode } : {}),
    ...(calendarSubMode ? { calendarSubMode } : {}),
    ...(calendarDateField ? { calendarDateField } : {}),
    updatedAt,
  };
}

interface ParsedBucketCacheEntry {
  raw: string | null;
  bucket: Record<string, ProjectFolderViewPreference>;
}

const parsedBucketCache = new WeakMap<SyncKeyValueStorageLike, Map<string, ParsedBucketCacheEntry>>();

function readCachedBucket(
  storage: SyncKeyValueStorageLike,
  storageKey: string,
): Record<string, ProjectFolderViewPreference> {
  const raw = storage.getItem(storageKey);
  let byKey = parsedBucketCache.get(storage);
  const cached = byKey?.get(storageKey);
  if (cached && cached.raw === raw) {
    return cached.bucket;
  }
  const bucket = parseProjectFolderViewPrefsBucket(raw);
  if (!byKey) {
    byKey = new Map();
    parsedBucketCache.set(storage, byKey);
  }
  byKey.set(storageKey, { raw, bucket });
  return bucket;
}

export function parseProjectFolderViewPrefsBucket(
  raw: string | null | undefined,
): Record<string, ProjectFolderViewPreference> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Partial<StoredFolderViewPrefsBucketV1> | null;
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) return {};
    if (!parsed.entries || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) return {};
    const out: Record<string, ProjectFolderViewPreference> = {};
    for (const [k, v] of Object.entries(parsed.entries)) {
      if (!k?.includes('::')) continue;
      const sanitized = sanitizePreferenceEntry(v);
      if (sanitized) out[k] = sanitized;
    }
    return out;
  } catch {
    return {};
  }
}

export function serializeProjectFolderViewPrefsBucket(entries: Record<string, ProjectFolderViewPreference>): string {
  const payload: StoredFolderViewPrefsBucketV1 = {
    version: 1,
    entries,
  };
  return JSON.stringify(payload);
}

function pruneBucketToMaxEntries(
  entries: Record<string, ProjectFolderViewPreference>,
  maxEntries: number,
): Record<string, ProjectFolderViewPreference> {
  const keys = Object.keys(entries);
  if (keys.length <= maxEntries) return entries;
  const kept = keys
    .sort((a, b) => (entries[b]?.updatedAt ?? 0) - (entries[a]?.updatedAt ?? 0))
    .slice(0, Math.max(1, maxEntries));
  const next: Record<string, ProjectFolderViewPreference> = {};
  for (const k of kept) {
    const item = entries[k];
    if (item) next[k] = item;
  }
  return next;
}

export function readProjectFolderViewPref(
  storage: SyncKeyValueStorageLike | null | undefined,
  hostId: string | undefined,
  projectId: string,
  relDir: string | undefined,
): ProjectFolderViewPreference | null {
  if (!storage || !projectId.trim()) return null;
  try {
    const entries = readCachedBucket(storage, getProjectFolderViewPrefsStorageKey(hostId));
    return entries[makeProjectFolderViewEntryKey(projectId, relDir)] ?? null;
  } catch {
    return null;
  }
}

export function patchProjectFolderViewPref(
  storage: SyncKeyValueStorageLike | null | undefined,
  hostId: string | undefined,
  projectId: string,
  relDir: string | undefined,
  patch: ProjectFolderViewPreferencePatch,
  options?: { nowMs?: number; maxEntries?: number },
): ProjectFolderViewPreference | null {
  if (!storage || !projectId.trim()) return null;
  const viewMode =
    patch.viewMode !== undefined && isValidProjectFolderViewMode(patch.viewMode) ? patch.viewMode : undefined;
  const calendarSubMode =
    patch.calendarSubMode !== undefined && isValidProjectCalendarSubMode(patch.calendarSubMode)
      ? patch.calendarSubMode
      : undefined;
  const calendarDateField =
    patch.calendarDateField !== undefined && isValidProjectCalendarDateField(patch.calendarDateField)
      ? patch.calendarDateField.trim()
      : undefined;
  if (!viewMode && !calendarSubMode && !calendarDateField) {
    return readProjectFolderViewPref(storage, hostId, projectId, relDir);
  }

  const storageKey = getProjectFolderViewPrefsStorageKey(hostId);
  const entryKey = makeProjectFolderViewEntryKey(projectId, relDir);
  try {
    const entries = parseProjectFolderViewPrefsBucket(storage.getItem(storageKey));
    const prev = entries[entryKey];
    const nextEntry: ProjectFolderViewPreference = {
      ...(prev ?? {}),
      ...(viewMode ? { viewMode } : {}),
      ...(calendarSubMode ? { calendarSubMode } : {}),
      ...(calendarDateField ? { calendarDateField } : {}),
      updatedAt: options?.nowMs ?? Date.now(),
    };
    entries[entryKey] = nextEntry;
    const pruned = pruneBucketToMaxEntries(entries, options?.maxEntries ?? MAX_PROJECT_FOLDER_VIEW_PREFS_PER_HOST);
    const serialized = serializeProjectFolderViewPrefsBucket(pruned);
    storage.setItem(storageKey, serialized);
    let byKey = parsedBucketCache.get(storage);
    if (!byKey) {
      byKey = new Map();
      parsedBucketCache.set(storage, byKey);
    }
    byKey.set(storageKey, { raw: serialized, bucket: pruned });
    return nextEntry;
  } catch {
    return null;
  }
}

export function clearProjectFolderViewPrefsForHost(
  storage: SyncKeyValueStorageLike | null | undefined,
  hostId: string | undefined,
): void {
  if (!storage) return;
  const storageKey = getProjectFolderViewPrefsStorageKey(hostId);
  parsedBucketCache.get(storage)?.delete(storageKey);
  try {
    storage.removeItem(storageKey);
  } catch {
    // Ignore storage removal errors.
  }
}

/**
 * Resolves the effective Calendar presentation (`month` vs `timeline`).
 * Narrative axes always render as a timeline without mutating any saved preference.
 */
export function resolveEffectiveProjectCalendarMode(
  subMode: ProjectCalendarSubModeState,
  axisKind?: ProjectTimelineAxisKindPref,
): ProjectCalendarSubModePref {
  if (axisKind === 'narrative') return 'timeline';
  if (subMode === 'month' || subMode === 'timeline') return subMode;
  return 'month';
}
