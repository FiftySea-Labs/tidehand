import type { EffectiveAclView, ProjectGrantMode } from '@tidehand/remote-protocol';
import {
  clearQuickCaptureWidgetSnapshot,
  syncQuickCaptureWidgetSnapshot,
  type NativeQuickCaptureModuleShape,
  type QuickCaptureWidgetSnapshot,
} from '../../../../modules/tidehand-quick-capture';
import type { MobileLanguage } from '../../../i18n';
import { canEditProjectRemotely, type MobileProjectSummary } from '../projectClient';

interface PrefsStorageLike {
  getItemSync: (key: string) => string | null;
  setItem: (key: string, value: string) => void | Promise<void>;
  removeItem: (key: string) => void | Promise<void>;
}

let boundPrefsStorageGetter: (() => PrefsStorageLike | null) | null = null;
let boundActiveHostIdGetter: (() => string | null) | null = null;

export function bindQuickCapturePrefsStorage(getter: () => PrefsStorageLike | null): void {
  boundPrefsStorageGetter = getter;
}

export function bindQuickCaptureActiveHostIdGetter(getter: () => string | null): void {
  boundActiveHostIdGetter = getter;
}

function getActiveHostId(): string | null {
  if (boundActiveHostIdGetter) {
    try {
      const id = boundActiveHostIdGetter();
      return typeof id === 'string' && id.trim() ? id.trim() : null;
    } catch {
      return null;
    }
  }
  if (typeof navigator === 'undefined' || (navigator as { product?: string }).product !== 'ReactNative') {
    return null;
  }
  try {
    const mod = require('../../../stores/remoteStores') as {
      useHostSessionStore?: { getState: () => { activeHost?: { hostId?: string } | null } };
    };
    const id = mod.useHostSessionStore?.getState().activeHost?.hostId;
    return typeof id === 'string' && id.trim() ? id.trim() : null;
  } catch {
    return null;
  }
}

function getPrefsStorage(): PrefsStorageLike | null {
  if (boundPrefsStorageGetter) {
    try {
      return boundPrefsStorageGetter();
    } catch {
      return null;
    }
  }
  if (typeof navigator === 'undefined' || (navigator as { product?: string }).product !== 'ReactNative') {
    return null;
  }
  try {
    const mod = require('../../../transport/persistentStorage') as {
      getSharedMobilePrefsStorage: () => PrefsStorageLike;
    };
    return mod.getSharedMobilePrefsStorage();
  } catch {
    return null;
  }
}

export const APP_LOCK_PREF_KEY = 'tidehand.mobile.applock.v1';
export const QUICK_CAPTURE_DEFAULT_PROJECT_KEY = 'tidehand.quick_capture.default_project.v1';
export const QUICK_CAPTURE_LAST_DATE_KEY = 'tidehand.quick_capture.last_date.v1';

const prefsListeners = new Set<() => void>();

function emitPrefsChanged(): void {
  for (const listener of prefsListeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors.
    }
  }
}

export function subscribeQuickCaptureWidgetPrefs(listener: () => void): () => void {
  prefsListeners.add(listener);
  return () => prefsListeners.delete(listener);
}

/**
 * Notifies the widget sync bridge whenever the Mobile AppLock timeout preference changes.
 */
export function notifyAppLockPreferenceChanged(): void {
  emitPrefsChanged();
}

export function formatLocalCalendarDate(nowMs = Date.now()): string {
  const d = new Date(nowMs);
  const y = String(d.getFullYear());
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function isAppLockEnabledFromRaw(raw: string | null | undefined): boolean {
  return raw === 'immediate' || raw === '1m' || raw === '5m';
}

export function readAppLockEnabledPref(): boolean {
  try {
    const raw = getPrefsStorage()?.getItemSync(APP_LOCK_PREF_KEY);
    return isAppLockEnabledFromRaw(raw);
  } catch {
    return false;
  }
}

export function getQuickCaptureDefaultProjectId(): string | null {
  try {
    const raw = getPrefsStorage()?.getItemSync(QUICK_CAPTURE_DEFAULT_PROJECT_KEY);
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    return trimmed || null;
  } catch {
    return null;
  }
}

export function setQuickCaptureDefaultProjectId(projectId: string | null): void {
  try {
    const storage = getPrefsStorage();
    if (!storage) {
      emitPrefsChanged();
      return;
    }
    if (!projectId?.trim()) {
      void Promise.resolve(storage.removeItem(QUICK_CAPTURE_DEFAULT_PROJECT_KEY)).catch(() => {});
    } else {
      void Promise.resolve(storage.setItem(QUICK_CAPTURE_DEFAULT_PROJECT_KEY, projectId.trim())).catch(() => {});
    }
  } catch {
    // Ignore storage failures in headless environments.
  }
  emitPrefsChanged();
}

export function getQuickCaptureLastDate(): string | null {
  try {
    const raw = getPrefsStorage()?.getItemSync(QUICK_CAPTURE_LAST_DATE_KEY);
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    return /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? trimmed : null;
  } catch {
    return null;
  }
}

export function hasQuickCaptureDoneToday(nowMs = Date.now()): boolean {
  try {
    const raw = getQuickCaptureLastDate();
    return raw === formatLocalCalendarDate(nowMs);
  } catch {
    return false;
  }
}

export function markQuickCaptureDoneToday(nowMs = Date.now()): void {
  try {
    const today = formatLocalCalendarDate(nowMs);
    const storage = getPrefsStorage();
    if (storage) {
      void Promise.resolve(storage.setItem(QUICK_CAPTURE_LAST_DATE_KEY, today)).catch(() => {});
    }
  } catch {
    // Ignore storage failures.
  }
  emitPrefsChanged();
}

/**
 * Resolves the effective grant mode for a project by prioritizing the live
 * `effectiveAcl.projectModes` map when present so ACL downgrades/revocations
 * take effect immediately even before the roster project summary refreshes.
 */
export function resolveEffectiveProjectGrantMode(
  project: Pick<MobileProjectSummary, 'id' | 'remoteGrantMode'>,
  effectiveAcl: EffectiveAclView | null | undefined,
): ProjectGrantMode | undefined {
  if (!effectiveAcl) return undefined;
  if (effectiveAcl.isOwner) return project.remoteGrantMode;
  return effectiveAcl.projectModes ? (effectiveAcl.projectModes[project.id] ?? 'none') : project.remoteGrantMode;
}

/**
 * Filters projects eligible for OS widget default targets & Siri suggestions.
 *
 * Strict privacy fence:
 * - Unconditionally excludes `privacyIsolated === true` projects.
 * - Excludes archived projects and projects the active principal cannot write to.
 */
export function filterWidgetEligibleProjects(
  projects: readonly MobileProjectSummary[],
  effectiveAcl: EffectiveAclView | null | undefined,
): MobileProjectSummary[] {
  return projects.filter((project) => {
    if (project.archived || project.privacyIsolated === true) return false;
    const effectiveGrant = resolveEffectiveProjectGrantMode(project, effectiveAcl);
    return canEditProjectRemotely(effectiveAcl, effectiveGrant);
  });
}

export interface BuildQuickCaptureWidgetSnapshotInput {
  projects: readonly MobileProjectSummary[];
  effectiveAcl: EffectiveAclView | null | undefined;
  preferredProjectId?: string | null;
  appLockEnabled: boolean;
  todayCaptured: boolean;
  capturedDate?: string | null;
  locale?: MobileLanguage;
  nowMs?: number;
}

/**
 * Pure builder producing the minimal, strictly non-sensitive JSON payload synced to
 * iOS App Group UserDefaults and Android SharedPreferences.
 *
 * Never includes note content, diary text, file paths, or `privacyIsolated` project names.
 */
export function buildQuickCaptureWidgetSnapshot(
  input: BuildQuickCaptureWidgetSnapshotInput,
): QuickCaptureWidgetSnapshot {
  const eligible = filterWidgetEligibleProjects(input.projects, input.effectiveAcl);
  const preferredId = input.preferredProjectId?.trim() || null;

  let chosen: MobileProjectSummary | null = null;
  if (preferredId) {
    chosen = eligible.find((p) => p.id === preferredId) ?? null;
  }
  if (!chosen && eligible.length > 0) {
    // Pick the most recently active non-isolated writable project.
    chosen = [...eligible].sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))[0] ?? null;
  }

  const nowMs = Math.floor(input.nowMs ?? Date.now());
  const todayCaptured = Boolean(input.todayCaptured);
  const normalizedCapturedDate =
    typeof input.capturedDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.capturedDate.trim())
      ? input.capturedDate.trim()
      : null;
  const capturedDate = todayCaptured ? (normalizedCapturedDate ?? formatLocalCalendarDate(nowMs)) : null;

  return {
    defaultProjectId: chosen ? chosen.id.slice(0, 64) : null,
    defaultProjectName: chosen ? chosen.name.trim().slice(0, 48) : null,
    appLockEnabled: Boolean(input.appLockEnabled),
    todayCaptured,
    capturedDate,
    updatedAt: nowMs,
    ...(input.locale ? { locale: input.locale } : {}),
  };
}

export async function syncQuickCaptureWidgetSnapshotNow(
  input: BuildQuickCaptureWidgetSnapshotInput,
  nativeOverride?: NativeQuickCaptureModuleShape | null,
): Promise<QuickCaptureWidgetSnapshot> {
  const snapshot = buildQuickCaptureWidgetSnapshot(input);
  await syncQuickCaptureWidgetSnapshot(snapshot, nativeOverride);
  return snapshot;
}

export interface ClearQuickCaptureWidgetStateOptions {
  activeHostId?: string | null;
  nativeOverride?: NativeQuickCaptureModuleShape | null;
}

/**
 * Wipes persisted OS widget snapshot metadata and local quick-capture widget markers.
 * Invoked on host unpair, revocation, and ACL downgrade via `projectOfflineCache.wipeHost`.
 *
 * When `hostId` is provided, only wipes native widget state if `hostId` matches the
 * currently active host (or no active host remains), preventing background host unpairs
 * from erasing the active host's widget snapshot. Does not emit prefs change notifications
 * so clearing never triggers an immediate re-write race.
 */
export async function clearQuickCaptureWidgetStateForHost(
  hostId?: string | null,
  options?: ClearQuickCaptureWidgetStateOptions,
): Promise<boolean> {
  const targetHostId = typeof hostId === 'string' ? hostId.trim() || null : null;
  const currentActiveHostId =
    options?.activeHostId !== undefined
      ? typeof options.activeHostId === 'string'
        ? options.activeHostId.trim() || null
        : null
      : getActiveHostId();

  if (targetHostId && currentActiveHostId && targetHostId !== currentActiveHostId) {
    return false;
  }

  try {
    const storage = getPrefsStorage();
    if (storage) {
      await Promise.all([
        Promise.resolve(storage.removeItem(QUICK_CAPTURE_DEFAULT_PROJECT_KEY)).catch(() => {}),
        Promise.resolve(storage.removeItem(QUICK_CAPTURE_LAST_DATE_KEY)).catch(() => {}),
      ]);
    }
  } catch {
    // Best-effort cleanup.
  }
  await clearQuickCaptureWidgetSnapshot(options?.nativeOverride);
  return true;
}

export type QuickCaptureWidgetSyncAction = 'skip' | 'clear' | 'sync';

/**
 * Pure cold-start / hydration gate for `QuickCaptureWidgetSyncBridge`:
 * - Never clears or overwrites persisted widget metadata while `bootReady === false`.
 * - Clears widget metadata only after boot completes with no active host or in demo mode.
 * - Skips syncing while a paired host is still hydrating (`hydrationState === 'empty'` with 0 projects).
 */
export function resolveQuickCaptureWidgetSyncAction(params: {
  bootReady: boolean;
  hasActiveHost: boolean;
  demoMode: boolean;
  hydrationState: string;
  projectCount: number;
}): QuickCaptureWidgetSyncAction {
  if (!params.bootReady) return 'skip';
  if (!params.hasActiveHost || params.demoMode) return 'clear';
  if (params.hydrationState === 'empty' && params.projectCount === 0) return 'skip';
  return 'sync';
}

/**
 * Drains a pending native Siri AppIntent deep link and routes it through the
 * deep-link interceptor while respecting `AppLockGate`.
 *
 * When `appLocked` is true, leaves the native slot unconsumed so the intent is
 * routed immediately after biometric/passcode unlock without bypassing AppLockGate.
 */
export async function drainPendingQuickCaptureIntent(params: {
  appLocked: boolean;
  consumeUrl: () => Promise<string | null>;
  interceptDeepLink: (url: string) => string;
  navigate: (href: string) => void;
}): Promise<string | null> {
  if (params.appLocked) return null;
  const rawUrl = await params.consumeUrl();
  if (!rawUrl) return null;
  const href = params.interceptDeepLink(rawUrl);
  if (!href || href === '/') return null;
  params.navigate(href);
  return href;
}
