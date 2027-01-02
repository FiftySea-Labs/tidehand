import { normalizeProjectFolderRelDir } from '@tidehand/composer-kit';
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { MobileKeyValueStorage } from '../../../transport/mmkvStorage';
import {
  clampDualDocRatio,
  clampFloatingChatSize,
  clampPdfNotesWidth,
  clampProjectRailWidth,
  createDefaultProjectPadLayoutPrefs,
} from './projectPadLayoutGeometry';
import {
  PAD_SPLIT_CHAT_MAX_WIDTH,
  PAD_SPLIT_CHAT_MIN_WIDTH,
  type PersistedProjectPadLayoutPrefs,
  type ProjectFloatingAnchor,
  type ProjectMinimizedCorner,
  type ProjectPadExpandedChatPref,
} from './projectPadLayoutTypes';

const PAD_LAYOUT_PREFS_KEY = 'tidehand.mobile.projectPadLayout.v1';
const PAD_TABS_STATE_KEY = 'tidehand.mobile.projectPadTabs.v1';
const PAD_LAST_ACTIVE_PROJECT_KEY = 'tidehand.mobile.lastActiveProject.v1';

const MAX_SCOPES = 64;
const MAX_PERSISTED_OPEN_TABS = 14;
const MAX_PERSISTED_CLOSED_TABS = 10;

export interface PersistedProjectTabsSnapshot {
  tabs: string[];
  closedTabs: string[];
  activeRelPath?: string;
  secondaryRelPath?: string;
}

let resolvedBacking: Pick<MobileKeyValueStorage, 'getItemSync' | 'setItem'> | null | undefined;
let resolvedEncryptedTabsBacking: Pick<MobileKeyValueStorage, 'getItemSync' | 'setItem'> | null | undefined;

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

function getEncryptedTabsBacking(): Pick<MobileKeyValueStorage, 'getItemSync' | 'setItem'> | null {
  if (resolvedEncryptedTabsBacking !== undefined) return resolvedEncryptedTabsBacking;
  try {
    const mod = require('../../../transport/persistentStorage') as {
      getSharedMobileEncryptedMetaStorage?: (secrets: unknown) => MobileKeyValueStorage;
      createMobileSecretStorage?: () => unknown;
    };
    if (mod.getSharedMobileEncryptedMetaStorage && mod.createMobileSecretStorage) {
      resolvedEncryptedTabsBacking = mod.getSharedMobileEncryptedMetaStorage(mod.createMobileSecretStorage());
    } else {
      resolvedEncryptedTabsBacking = getBacking();
    }
  } catch {
    // Fall back to in-memory mirror when native SecureStore is unavailable (e.g. Node unit tests).
    resolvedEncryptedTabsBacking = null;
  }
  return resolvedEncryptedTabsBacking;
}

/**
 * Strips the volatile `:aclVersion` segment (`host:principal:aclVersion::projectId` -> `host:principal::projectId`)
 * for pure UI layout preferences so unrelated ACL updates never reset the user's dragged pane widths,
 * while keeping document tab paths strictly fenced to the exact `aclVersion`.
 */
export function normalizeProjectPadLayoutScopeKey(scopeKey: string): string {
  if (!scopeKey) return '';
  const match = /^(.+?):([^:]+):\d+::(.+)$/.exec(scopeKey);
  return match ? `${match[1]}:${match[2]}::${match[3]}` : scopeKey;
}

/**
 * Segment-based relative path validator: blocks `..` / `.` traversal segments, backslashes, and NUL bytes,
 * while preserving legitimate filenames containing double dots (such as `2026..2027-roadmap.md`).
 */
export function isSafeProjectRelPath(raw: string): string | null {
  if (!raw || raw.includes('\\') || raw.includes('\0')) return null;
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, '');
  if (!trimmed) return null;
  const rawSegments = trimmed.split('/');
  if (rawSegments.some((seg) => !seg || seg === '.' || seg === '..')) return null;
  const clean = normalizeProjectFolderRelDir(trimmed);
  if (!clean || clean === '.' || clean.split('/').some((seg) => !seg || seg === '.' || seg === '..')) return null;
  return clean;
}

let hydrated = false;
let epoch = 0;
const layoutByScope = new Map<string, PersistedProjectPadLayoutPrefs>();
const tabsByScope = new Map<string, PersistedProjectTabsSnapshot>();
const lastActiveByHostScope = new Map<string, string>();
const autoResumeSuppressedHostScopes = new Set<string>();
const recentlyDeletedProjectKeys = new Set<string>();
const listeners = new Set<() => void>();

function emit() {
  epoch += 1;
  for (const fn of listeners) fn();
}

function isValidAnchor(v: unknown): v is ProjectFloatingAnchor {
  return v === 'bottom-right' || v === 'bottom-left' || v === 'top-right' || v === 'top-left';
}

function isValidMinimizedCorner(v: unknown): v is ProjectMinimizedCorner {
  return v === 'bottom-right' || v === 'bottom-left';
}

function isValidExpandedPref(v: unknown): v is ProjectPadExpandedChatPref {
  return v === 'floating' || v === 'split';
}

function sanitizeLayoutPrefs(raw: unknown): PersistedProjectPadLayoutPrefs {
  const defaults = createDefaultProjectPadLayoutPrefs();
  if (!raw || typeof raw !== 'object') return defaults;
  const obj = raw as Record<string, unknown>;
  const rectRaw =
    obj.floatingRect && typeof obj.floatingRect === 'object' ? (obj.floatingRect as Record<string, unknown>) : {};
  const size = clampFloatingChatSize(
    typeof rectRaw.width === 'number' ? rectRaw.width : defaults.floatingRect.width,
    typeof rectRaw.height === 'number' ? rectRaw.height : defaults.floatingRect.height,
    0,
    0,
  );
  const splitRaw =
    typeof obj.splitChatWidth === 'number' && Number.isFinite(obj.splitChatWidth)
      ? Math.max(PAD_SPLIT_CHAT_MIN_WIDTH, Math.min(PAD_SPLIT_CHAT_MAX_WIDTH, Math.round(obj.splitChatWidth)))
      : defaults.splitChatWidth;

  return {
    railWidth: clampProjectRailWidth(typeof obj.railWidth === 'number' ? obj.railWidth : defaults.railWidth),
    railCollapsed: Boolean(obj.railCollapsed),
    splitChatWidth: splitRaw,
    expandedChatMode: isValidExpandedPref(obj.expandedChatMode) ? obj.expandedChatMode : undefined,
    floatingRect: {
      anchor: isValidAnchor(rectRaw.anchor) ? rectRaw.anchor : defaults.floatingRect.anchor,
      offsetX:
        typeof rectRaw.offsetX === 'number' && Number.isFinite(rectRaw.offsetX) ? Math.round(rectRaw.offsetX) : 0,
      offsetY:
        typeof rectRaw.offsetY === 'number' && Number.isFinite(rectRaw.offsetY) ? Math.round(rectRaw.offsetY) : 0,
      width: size.width,
      height: size.height,
    },
    minimizedCorner: isValidMinimizedCorner(obj.minimizedCorner) ? obj.minimizedCorner : defaults.minimizedCorner,
    dualDocRatio: clampDualDocRatio(typeof obj.dualDocRatio === 'number' ? obj.dualDocRatio : defaults.dualDocRatio),
    pdfNotesWidth: clampPdfNotesWidth(
      typeof obj.pdfNotesWidth === 'number' ? obj.pdfNotesWidth : defaults.pdfNotesWidth,
    ),
    contextRailOpen: Boolean(obj.contextRailOpen),
  };
}

function sanitizeRelPathList(raw: unknown, limit: number): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = isSafeProjectRelPath(item);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= limit) break;
  }
  return out;
}

function sanitizeTabsSnapshot(raw: unknown): PersistedProjectTabsSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const tabs = sanitizeRelPathList(obj.tabs, MAX_PERSISTED_OPEN_TABS);
  const closedTabs = sanitizeRelPathList(obj.closedTabs, MAX_PERSISTED_CLOSED_TABS).filter((p) => !tabs.includes(p));
  const rawActive = typeof obj.activeRelPath === 'string' ? isSafeProjectRelPath(obj.activeRelPath) : null;
  const rawSecondary = typeof obj.secondaryRelPath === 'string' ? isSafeProjectRelPath(obj.secondaryRelPath) : null;
  const activeRelPath = rawActive && tabs.includes(rawActive) ? rawActive : undefined;
  const secondaryRelPath = rawSecondary && rawSecondary !== activeRelPath ? rawSecondary : undefined;
  if (tabs.length === 0 && closedTabs.length === 0) return null;
  return { tabs, closedTabs, activeRelPath, secondaryRelPath };
}

function ensureHydrated() {
  if (hydrated) return;
  hydrated = true;
  const backing = getBacking();
  if (backing) {
    try {
      const rawLayout = backing.getItemSync(PAD_LAYOUT_PREFS_KEY);
      if (rawLayout) {
        const parsed = JSON.parse(rawLayout) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object') {
          for (const [k, v] of Object.entries(parsed)) {
            layoutByScope.set(normalizeProjectPadLayoutScopeKey(k), sanitizeLayoutPrefs(v));
          }
        }
      }
    } catch {
      // Ignore malformed layout snapshot.
    }
    try {
      const rawLast = backing.getItemSync(PAD_LAST_ACTIVE_PROJECT_KEY);
      if (rawLast) {
        const parsed = JSON.parse(rawLast) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object') {
          for (const [k, v] of Object.entries(parsed)) {
            if (typeof v === 'string' && v.trim()) lastActiveByHostScope.set(k, v.trim());
          }
        }
      }
    } catch {
      // Ignore malformed last-active snapshot.
    }
  }
  const tabsBacking = getEncryptedTabsBacking();
  if (tabsBacking) {
    try {
      const rawTabs = tabsBacking.getItemSync(PAD_TABS_STATE_KEY);
      if (rawTabs) {
        const parsed = JSON.parse(rawTabs) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object') {
          for (const [k, v] of Object.entries(parsed)) {
            const clean = sanitizeTabsSnapshot(v);
            if (clean) tabsByScope.set(k, clean);
          }
        }
      }
    } catch {
      // Ignore malformed tabs snapshot.
    }
  }
}

function trimMapCapacity<V>(map: Map<string, V>, max: number) {
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (!oldest) break;
    map.delete(oldest);
  }
}

function persistLayouts() {
  try {
    trimMapCapacity(layoutByScope, MAX_SCOPES);
    const backing = getBacking();
    if (!backing) return;
    const obj = Object.fromEntries(layoutByScope.entries());
    void Promise.resolve(backing.setItem(PAD_LAYOUT_PREFS_KEY, JSON.stringify(obj))).catch(() => {
      // Best-effort MMKV write.
    });
  } catch {
    // Best-effort write.
  }
}

function persistTabs() {
  try {
    trimMapCapacity(tabsByScope, MAX_SCOPES);
    const backing = getEncryptedTabsBacking();
    if (!backing) return;
    const obj = Object.fromEntries(tabsByScope.entries());
    void Promise.resolve(backing.setItem(PAD_TABS_STATE_KEY, JSON.stringify(obj))).catch(() => {
      // Best-effort encrypted MMKV write.
    });
  } catch {
    // Best-effort write.
  }
}

function persistLastActive() {
  try {
    trimMapCapacity(lastActiveByHostScope, MAX_SCOPES);
    const backing = getBacking();
    if (!backing) return;
    const obj = Object.fromEntries(lastActiveByHostScope.entries());
    void Promise.resolve(backing.setItem(PAD_LAST_ACTIVE_PROJECT_KEY, JSON.stringify(obj))).catch(() => {
      // Best-effort MMKV write.
    });
  } catch {
    // Best-effort write.
  }
}

export function buildMobileProjectHostPrincipalScope(params: {
  demoMode?: boolean;
  hostId?: string | null;
  principalId?: string | null;
}): string {
  if (params.demoMode) return 'demo:owner';
  const host = params.hostId?.trim() || 'default';
  const principal = params.principalId?.trim() || 'owner';
  return `${host}:${principal}`;
}

export function readProjectPadLayoutPrefs(scopeKey: string, viewportWidth?: number): PersistedProjectPadLayoutPrefs {
  ensureHydrated();
  const norm = normalizeProjectPadLayoutScopeKey(scopeKey);
  if (!norm) return createDefaultProjectPadLayoutPrefs(viewportWidth);
  return layoutByScope.get(norm) ?? createDefaultProjectPadLayoutPrefs(viewportWidth);
}

export function patchProjectPadLayoutPrefs(
  scopeKey: string,
  patch: Partial<PersistedProjectPadLayoutPrefs>,
): PersistedProjectPadLayoutPrefs {
  ensureHydrated();
  const norm = normalizeProjectPadLayoutScopeKey(scopeKey);
  const current = readProjectPadLayoutPrefs(norm);
  const next = sanitizeLayoutPrefs({
    ...current,
    ...patch,
    floatingRect: patch.floatingRect ? { ...current.floatingRect, ...patch.floatingRect } : current.floatingRect,
  });
  if (norm) {
    layoutByScope.set(norm, next);
    persistLayouts();
    emit();
  }
  return next;
}

export function readPersistedProjectTabs(scopeKey: string): PersistedProjectTabsSnapshot | null {
  if (!scopeKey) return null;
  ensureHydrated();
  return tabsByScope.get(scopeKey) ?? null;
}

export function writePersistedProjectTabs(scopeKey: string, snapshot: PersistedProjectTabsSnapshot | null): void {
  if (!scopeKey) return;
  ensureHydrated();
  const clean = snapshot ? sanitizeTabsSnapshot(snapshot) : null;
  if (clean) tabsByScope.set(scopeKey, clean);
  else tabsByScope.delete(scopeKey);
  persistTabs();
}

export function readLastActiveMobileProjectId(hostPrincipalScope: string): string | null {
  if (!hostPrincipalScope) return null;
  ensureHydrated();
  const id = lastActiveByHostScope.get(hostPrincipalScope) ?? null;
  if (id && recentlyDeletedProjectKeys.has(`${hostPrincipalScope}::${id}`)) return null;
  return id;
}

export function writeLastActiveMobileProjectId(hostPrincipalScope: string, projectId: string): void {
  const clean = projectId.trim();
  if (!hostPrincipalScope || !clean) return;
  ensureHydrated();
  autoResumeSuppressedHostScopes.delete(hostPrincipalScope);
  recentlyDeletedProjectKeys.delete(`${hostPrincipalScope}::${clean}`);
  if (lastActiveByHostScope.get(hostPrincipalScope) === clean) return;
  lastActiveByHostScope.set(hostPrincipalScope, clean);
  persistLastActive();
  emit();
}

export function markMobileProjectRemovedForAutoResume(hostPrincipalScope: string, projectId: string): void {
  if (!hostPrincipalScope || !projectId) return;
  ensureHydrated();
  recentlyDeletedProjectKeys.add(`${hostPrincipalScope}::${projectId}`);
  autoResumeSuppressedHostScopes.add(hostPrincipalScope);
  if (lastActiveByHostScope.get(hostPrincipalScope) === projectId) {
    lastActiveByHostScope.delete(hostPrincipalScope);
    persistLastActive();
    emit();
  }
}

export function clearMobileProjectPersistedTabsForHost(hostId?: string): void {
  ensureHydrated();
  const cleanHost = hostId?.trim();
  if (!cleanHost) {
    if (tabsByScope.size === 0) return;
    tabsByScope.clear();
    persistTabs();
    emit();
    return;
  }
  const prefix = `${cleanHost}:`;
  const livePrefix = `live:${cleanHost}:`;
  let changed = false;
  for (const key of [...tabsByScope.keys()]) {
    if (key.startsWith(prefix) || key.startsWith(livePrefix)) {
      tabsByScope.delete(key);
      changed = true;
    }
  }
  if (changed) {
    persistTabs();
    emit();
  }
}

/**
 * Suppresses automatic last-active project resume on the Projects tab until the user
 * explicitly opens a project again (used when choosing "All projects overview" or tapping `<` Back).
 */
export function suppressMobileProjectAutoResume(hostPrincipalScope: string): void {
  if (!hostPrincipalScope) return;
  autoResumeSuppressedHostScopes.add(hostPrincipalScope);
}

export function isMobileProjectAutoResumeSuppressed(hostPrincipalScope: string): boolean {
  if (!hostPrincipalScope) return false;
  return autoResumeSuppressedHostScopes.has(hostPrincipalScope);
}

export function clearMobileProjectPadWorkbenchForHost(hostId?: string): void {
  ensureHydrated();
  const cleanHost = hostId?.trim();
  if (!cleanHost) {
    layoutByScope.clear();
    tabsByScope.clear();
    lastActiveByHostScope.clear();
    autoResumeSuppressedHostScopes.clear();
    recentlyDeletedProjectKeys.clear();
    persistLayouts();
    persistTabs();
    persistLastActive();
    emit();
    return;
  }
  const prefix = `${cleanHost}:`;
  const livePrefix = `live:${cleanHost}:`;
  const matchesHost = (key: string) => key.startsWith(prefix) || key.startsWith(livePrefix);
  let layoutChanged = false;
  let tabsChanged = false;
  let lastChanged = false;
  for (const key of [...layoutByScope.keys()]) {
    if (matchesHost(key)) {
      layoutByScope.delete(key);
      layoutChanged = true;
    }
  }
  for (const key of [...tabsByScope.keys()]) {
    if (matchesHost(key)) {
      tabsByScope.delete(key);
      tabsChanged = true;
    }
  }
  for (const key of [...lastActiveByHostScope.keys()]) {
    if (matchesHost(key)) {
      lastActiveByHostScope.delete(key);
      lastChanged = true;
    }
  }
  for (const key of [...autoResumeSuppressedHostScopes]) {
    if (matchesHost(key)) autoResumeSuppressedHostScopes.delete(key);
  }
  for (const key of [...recentlyDeletedProjectKeys]) {
    if (matchesHost(key)) recentlyDeletedProjectKeys.delete(key);
  }
  if (layoutChanged) persistLayouts();
  if (tabsChanged) persistTabs();
  if (lastChanged) persistLastActive();
  if (layoutChanged || tabsChanged || lastChanged) emit();
}

export function subscribeProjectPadLayoutStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getProjectPadLayoutStoreEpoch(): number {
  ensureHydrated();
  return epoch;
}

export function useProjectPadLayoutPrefs(
  scopeKey: string,
  viewportWidth: number,
): [PersistedProjectPadLayoutPrefs, (patch: Partial<PersistedProjectPadLayoutPrefs>) => void] {
  const rev = useSyncExternalStore(subscribeProjectPadLayoutStore, getProjectPadLayoutStoreEpoch);
  const prefs = useMemo(() => {
    void rev;
    return readProjectPadLayoutPrefs(scopeKey, viewportWidth);
  }, [rev, scopeKey, viewportWidth]);

  const patchPrefs = useCallback(
    (patch: Partial<PersistedProjectPadLayoutPrefs>) => {
      patchProjectPadLayoutPrefs(scopeKey, patch);
    },
    [scopeKey],
  );

  return [prefs, patchPrefs];
}
