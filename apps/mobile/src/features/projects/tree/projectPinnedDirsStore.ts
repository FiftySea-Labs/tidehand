import { normalizeProjectFolderRelDir } from '@tidehand/composer-kit';
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { ReiconName } from '../../../components/Reicon';
import type { MobileKeyValueStorage } from '../../../transport/mmkvStorage';
import { clearMobileProjectPadWorkbenchForHost } from '../layout/projectPadLayoutStore';

const PINNED_DIRS_PREFS_KEY = 'tidehand.mobile.projectPinnedDirs.v1';
const MAX_PINNED_DIRS_PER_PROJECT = 24;
const MAX_SCOPES = 64;

let resolvedBacking: Pick<MobileKeyValueStorage, 'getItemSync' | 'setItem'> | null | undefined;
function getBacking(): Pick<MobileKeyValueStorage, 'getItemSync' | 'setItem'> | null {
  if (resolvedBacking !== undefined) return resolvedBacking;
  try {
    // Lazy-require so Node unit tests never import native Expo FileSystem/SecureStore modules.
    const mod = require('../../../transport/persistentStorage') as {
      getSharedMobilePrefsStorage?: () => MobileKeyValueStorage;
    };
    resolvedBacking = mod.getSharedMobilePrefsStorage?.() ?? null;
  } catch {
    // Fall back to in-memory mirror when native runtime storage is unavailable.
    resolvedBacking = null;
  }
  return resolvedBacking;
}

let hydrated = false;
let epoch = 0;
const cacheByScope = new Map<string, string[]>();
const listeners = new Set<() => void>();
const EMPTY_DIRS: readonly string[] = [];

function emit() {
  epoch += 1;
  for (const fn of listeners) fn();
}

function sanitizeDirList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = normalizeProjectFolderRelDir(item);
    if (!clean || clean === '.' || clean.includes('..') || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= MAX_PINNED_DIRS_PER_PROJECT) break;
  }
  return out;
}

function ensureHydrated() {
  if (hydrated) return;
  hydrated = true;
  try {
    const raw = getBacking()?.getItemSync(PINNED_DIRS_PREFS_KEY);
    if (!raw || typeof raw !== 'string') return;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return;
    for (const [scopeKey, list] of Object.entries(parsed)) {
      const clean = sanitizeDirList(list);
      if (clean.length > 0) cacheByScope.set(scopeKey, clean);
    }
  } catch {
    // Ignore malformed preference snapshots.
  }
}

function persist() {
  try {
    while (cacheByScope.size > MAX_SCOPES) {
      const oldest = cacheByScope.keys().next().value;
      if (!oldest) break;
      cacheByScope.delete(oldest);
    }
    const obj: Record<string, string[]> = {};
    for (const [k, v] of cacheByScope.entries()) {
      if (v.length > 0) obj[k] = v;
    }
    const backing = getBacking();
    if (backing) {
      void Promise.resolve(backing.setItem(PINNED_DIRS_PREFS_KEY, JSON.stringify(obj))).catch(() => {
        // Best-effort MMKV persistence.
      });
    }
  } catch {
    // Best-effort persistence.
  }
}

export function buildMobileProjectPinScopeKey(params: {
  hostId?: string;
  fenceKey?: string;
  projectId?: string;
}): string {
  if (!params.projectId) return '';
  const fence = params.fenceKey?.trim() || `${params.hostId?.trim() || 'default'}:owner:0`;
  return `${fence}::${params.projectId}`;
}

export function readMobilePinnedProjectDirs(scopeKey: string): readonly string[] {
  if (!scopeKey) return EMPTY_DIRS;
  ensureHydrated();
  return cacheByScope.get(scopeKey) ?? EMPTY_DIRS;
}

export function toggleMobilePinnedProjectDir(scopeKey: string, relDir: string): boolean {
  const clean = normalizeProjectFolderRelDir(relDir);
  if (!scopeKey || !clean || clean.includes('..')) return false;
  ensureHydrated();
  const current = cacheByScope.get(scopeKey) ?? [];
  const exists = current.includes(clean);
  const next = exists ? current.filter((d) => d !== clean) : [...current, clean].slice(-MAX_PINNED_DIRS_PER_PROJECT);
  if (next.length > 0) cacheByScope.set(scopeKey, next);
  else cacheByScope.delete(scopeKey);
  persist();
  emit();
  return !exists;
}

export function remapMobilePinnedProjectDirsOnMove(scopeKey: string, oldRelPath: string, newRelPath: string): void {
  const src = normalizeProjectFolderRelDir(oldRelPath);
  const dst = normalizeProjectFolderRelDir(newRelPath);
  if (!scopeKey || !src) return;
  ensureHydrated();
  const current = cacheByScope.get(scopeKey);
  if (!current || current.length === 0) return;
  let changed = false;
  const next = sanitizeDirList(
    current.map((dir) => {
      if (dir === src) {
        changed = true;
        return dst;
      }
      if (dir.startsWith(`${src}/`)) {
        changed = true;
        const suffix = dir.slice(src.length);
        return dst ? `${dst}${suffix}` : suffix.replace(/^\/+/, '');
      }
      return dir;
    }),
  );
  if (!changed) return;
  if (next.length > 0) cacheByScope.set(scopeKey, next);
  else cacheByScope.delete(scopeKey);
  persist();
  emit();
}

export function removeMobilePinnedProjectDirPrefix(scopeKey: string, deletedRelPath: string): void {
  const target = normalizeProjectFolderRelDir(deletedRelPath);
  if (!scopeKey || !target) return;
  ensureHydrated();
  const current = cacheByScope.get(scopeKey);
  if (!current || current.length === 0) return;
  const next = current.filter((d) => d !== target && !d.startsWith(`${target}/`));
  if (next.length === current.length) return;
  if (next.length > 0) cacheByScope.set(scopeKey, next);
  else cacheByScope.delete(scopeKey);
  persist();
  emit();
}

export function clearMobilePinnedProjectDirsForHost(hostId?: string): void {
  clearMobileProjectPadWorkbenchForHost(hostId);
  ensureHydrated();
  const cleanHost = hostId?.trim();
  if (!cleanHost) {
    if (cacheByScope.size === 0) return;
    cacheByScope.clear();
    persist();
    emit();
    return;
  }
  const prefix = `${cleanHost}:`;
  let changed = false;
  for (const key of [...cacheByScope.keys()]) {
    if (key.startsWith(prefix)) {
      cacheByScope.delete(key);
      changed = true;
    }
  }
  if (!changed) return;
  persist();
  emit();
}

export function subscribeMobilePinnedProjectDirs(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getMobilePinnedProjectDirsEpoch(): number {
  ensureHydrated();
  return epoch;
}

export function useMobilePinnedProjectDirs(scopeKey: string): {
  pinnedDirs: readonly string[];
  isDirPinned: (relDir: string) => boolean;
  toggleDirPin: (relDir: string) => boolean;
} {
  const rev = useSyncExternalStore(subscribeMobilePinnedProjectDirs, getMobilePinnedProjectDirsEpoch);
  const pinnedDirs = useMemo(() => {
    void rev;
    return readMobilePinnedProjectDirs(scopeKey);
  }, [rev, scopeKey]);
  const isDirPinned = useCallback(
    (relDir: string) => pinnedDirs.includes(normalizeProjectFolderRelDir(relDir)),
    [pinnedDirs],
  );
  const toggleDirPin = useCallback((relDir: string) => toggleMobilePinnedProjectDir(scopeKey, relDir), [scopeKey]);
  return { pinnedDirs, isDirPinned, toggleDirPin };
}

/**
 * 12-kind semantic file-type icon resolver shared across iPad tree, Phone browser,
 * Pinned section, Document tabs, and Breadcrumb sibling menus.
 */
export function resolveProjectEntryIcon(entry: { kind?: 'file' | 'dir'; ext?: string }): ReiconName {
  if (entry.kind === 'dir') return 'folder';
  const ext = (entry.ext ?? '').toLowerCase();
  if (ext === '.pdf') return 'filePdf';
  if (ext === '.csv' || ext === '.tsv' || ext === '.xlsx' || ext === '.xls' || ext === '.ods') return 'table';
  if (ext === '.pptx' || ext === '.ppt' || ext === '.key' || ext === '.odp') return 'presentation';
  if (ext === '.mp4' || ext === '.mov' || ext === '.webm' || ext === '.mkv' || ext === '.m4v') return 'film';
  if (ext === '.mp3' || ext === '.m4a' || ext === '.wav' || ext === '.flac' || ext === '.aac' || ext === '.ogg') {
    return 'fileAudio';
  }
  if (
    ext === '.png' ||
    ext === '.jpg' ||
    ext === '.jpeg' ||
    ext === '.webp' ||
    ext === '.gif' ||
    ext === '.svg' ||
    ext === '.heic'
  ) {
    return 'image';
  }
  if (ext === '.sql' || ext === '.sqlite' || ext === '.db') return 'database';
  if (ext === '.zip' || ext === '.tar' || ext === '.gz' || ext === '.tgz' || ext === '.7z') return 'archive';
  if (ext === '.epub') return 'library';
  if (
    ext === '.ts' ||
    ext === '.tsx' ||
    ext === '.js' ||
    ext === '.jsx' ||
    ext === '.mjs' ||
    ext === '.py' ||
    ext === '.go' ||
    ext === '.rs' ||
    ext === '.swift' ||
    ext === '.kt' ||
    ext === '.java' ||
    ext === '.c' ||
    ext === '.cpp' ||
    ext === '.json' ||
    ext === '.yaml' ||
    ext === '.yml' ||
    ext === '.toml' ||
    ext === '.html' ||
    ext === '.htm' ||
    ext === '.css' ||
    ext === '.sh'
  ) {
    return 'fileCode';
  }
  if (ext === '.md' || ext === '.markdown' || ext === '.txt' || ext === '.docx' || ext === '.doc' || ext === '.rtf') {
    return 'fileText';
  }
  return 'file';
}

export function parentFolderBadgeLabel(relPath: string): string | undefined {
  const clean = normalizeProjectFolderRelDir(relPath);
  const slashIdx = clean.lastIndexOf('/');
  if (slashIdx <= 0) return undefined;
  return clean.slice(0, slashIdx).split('/').pop() || undefined;
}

export interface ClickablePathSegment {
  label: string;
  relDir: string;
}

export function splitClickablePathSegments(relDir: string): ClickablePathSegment[] {
  const clean = normalizeProjectFolderRelDir(relDir);
  if (!clean) return [];
  const parts = clean.split('/').filter(Boolean);
  const out: ClickablePathSegment[] = [];
  let acc = '';
  for (const part of parts) {
    acc = acc ? `${acc}/${part}` : part;
    out.push({ label: part, relDir: acc });
  }
  return out;
}
