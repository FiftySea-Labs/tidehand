/**
 * Reactive Appearance context and resolved-theme subscription hook.
 *
 * Keeps the renderer optimistically responsive with a coalescing sequential write queue
 * while syncing authoritatively with the Electron main process (`appearance.*`).
 */

import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  useContext,
  type ParentProps,
} from 'solid-js';
import {
  type AppearanceBootstrapSnapshot,
  type AppearancePreference,
  type AppearanceSnapshot,
  type AppearanceUpdatePatch,
  DEFAULT_APPEARANCE_PREFERENCE,
  isAppearanceCustomized,
  listAllThemeSummaries,
  resolveAppearanceTokens,
  type SystemAppearanceState,
  type ThemeId,
  type ThemePresetSummary,
} from '../../shared/appearance';
import type { CustomThemeDocumentV1, ThemeValidationIssue } from '../../shared/custom-theme';
import {
  applyAppearanceToDom,
  bootstrapAppearanceSync,
  computeThemeSignature,
  readBrowserSystemAppearance,
  readLegacyThemeMode,
  writeCachedAppearancePreference,
} from './apply';

export interface FontCatalog {
  interfaceFonts: string[];
  codeFonts: string[];
}

export interface ImportThemeResponse {
  status: 'canceled' | 'imported' | 'needs_fix' | 'invalid';
  themeId?: ThemeId;
  name?: string;
  issues?: ThemeValidationIssue[];
  strippedProtectedKeys?: string[];
  rawJson?: string;
  error?: string;
  snapshot?: AppearanceSnapshot;
}

let cachedInitialSnapshot: AppearanceBootstrapSnapshot | undefined;

export function primeInitialAppearance(): AppearanceBootstrapSnapshot {
  cachedInitialSnapshot ??= bootstrapAppearanceSync();
  return cachedInitialSnapshot;
}

function createAppearanceStore() {
  const initial = primeInitialAppearance();
  const initialCustomThemes = initial.customThemes ?? [];
  const [preference, setPreference] = createSignal<AppearancePreference>(initial.preference);
  const [customThemes, setCustomThemes] = createSignal<CustomThemeDocumentV1[]>(initialCustomThemes);
  const [themes, setThemes] = createSignal<ThemePresetSummary[]>(listAllThemeSummaries(initialCustomThemes));
  const [supportsVibrancy, setSupportsVibrancy] = createSignal<boolean>(false);
  const [fonts, setFonts] = createSignal<FontCatalog>({
    interfaceFonts: ['SF Pro Text', 'Inter', 'PingFang SC', 'Helvetica Neue'],
    codeFonts: ['SF Mono', 'JetBrains Mono', 'Fira Code', 'Menlo', 'Monaco'],
  });
  const [system, setSystem] = createSignal<SystemAppearanceState>(initial.system);
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal<string | undefined>();

  let confirmed = initial.preference;
  let inFlight = false;
  let queuedReset = false;
  let queuedPatch: AppearanceUpdatePatch | null = null;

  const darkQuery =
    typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : undefined;
  const contrastQuery =
    typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-contrast: more)') : undefined;
  const motionQuery =
    typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : undefined;

  const handleMediaChange = () => {
    setSystem(readBrowserSystemAppearance());
  };
  darkQuery?.addEventListener('change', handleMediaChange);
  contrastQuery?.addEventListener('change', handleMediaChange);
  motionQuery?.addEventListener('change', handleMediaChange);
  onCleanup(() => {
    darkQuery?.removeEventListener('change', handleMediaChange);
    contrastQuery?.removeEventListener('change', handleMediaChange);
    motionQuery?.removeEventListener('change', handleMediaChange);
  });

  const resolved = createMemo(() => resolveAppearanceTokens(preference(), system(), customThemes()));
  const themeSignature = createMemo(() => computeThemeSignature(resolved()));
  const customized = createMemo(() => isAppearanceCustomized(preference()));

  createEffect(
    () => resolved(),
    (next) => {
      applyAppearanceToDom(next, { suppressTransitions: true });
      writeCachedAppearancePreference(next.preference);
    },
  );

  function hasPendingWork(): boolean {
    return inFlight || queuedReset || queuedPatch !== null;
  }

  function acceptHostSnapshot(snapshot: AppearanceSnapshot) {
    confirmed = snapshot.preference;
    setThemes(snapshot.themes);
    setCustomThemes(snapshot.customThemes ?? []);
    setSupportsVibrancy(Boolean(snapshot.supportsVibrancy));
    if (!hasPendingWork()) {
      setPreference(snapshot.preference);
    }
  }

  if (window.tidehand) {
    void window.tidehand.invoke('appearance.get', {}).then(async (response) => {
      if (!response.ok || !response.value) return;
      const snapshot = response.value as AppearanceSnapshot;
      acceptHostSnapshot(snapshot);
      if (snapshot.preference.version === 0 && !hasPendingWork()) {
        const legacyMode = readLegacyThemeMode();
        if (legacyMode && legacyMode !== snapshot.preference.mode) {
          const migrated = await window.tidehand?.invoke('appearance.migrateLegacy', { mode: legacyMode });
          if (migrated?.ok && migrated.value) {
            acceptHostSnapshot(migrated.value as AppearanceSnapshot);
          }
        }
      }
    });

    void window.tidehand.invoke('appearance.listFonts', {}).then((response) => {
      if (response.ok && response.value) {
        setFonts(response.value as FontCatalog);
      }
    });

    const unlisten = window.tidehand.subscribe((event) => {
      if (event.appearance) {
        acceptHostSnapshot(event.appearance);
      }
    });
    onCleanup(unlisten);
  }

  async function sendWithConflictRetry(
    action: 'appearance.update' | 'appearance.reset',
    patch?: AppearanceUpdatePatch,
  ): Promise<{ ok: boolean; value?: unknown; error?: { code: string } }> {
    const payload =
      action === 'appearance.update'
        ? { expectedVersion: confirmed.version, patch }
        : { expectedVersion: confirmed.version };
    const first = await window.tidehand!.invoke(action, payload);
    if (first.ok || first.error?.code !== 'VERSION_CONFLICT') return first;
    const fresh = await window.tidehand!.invoke('appearance.get', {});
    if (!fresh.ok || !fresh.value) return first;
    confirmed = (fresh.value as AppearanceSnapshot).preference;
    const retryPayload =
      action === 'appearance.update'
        ? { expectedVersion: confirmed.version, patch }
        : { expectedVersion: confirmed.version };
    return window.tidehand!.invoke(action, retryPayload);
  }

  async function drainQueue(): Promise<void> {
    if (inFlight) return;
    if (!window.tidehand) {
      confirmed = preference();
      queuedReset = false;
      queuedPatch = null;
      return;
    }
    inFlight = true;
    setSaving(true);
    try {
      while (queuedReset || queuedPatch !== null) {
        const doReset = queuedReset;
        const patch = queuedPatch;
        queuedReset = false;
        queuedPatch = null;

        const response = doReset
          ? await sendWithConflictRetry('appearance.reset')
          : await sendWithConflictRetry('appearance.update', patch ?? {});
        if (response.ok && response.value) {
          const snapshot = response.value as AppearanceSnapshot;
          confirmed = snapshot.preference;
          setThemes(snapshot.themes);
          setCustomThemes(snapshot.customThemes ?? []);
          setSupportsVibrancy(Boolean(snapshot.supportsVibrancy));
          if (!queuedReset && queuedPatch === null) {
            setPreference(snapshot.preference);
          }
        } else {
          setPreference(confirmed);
          setError(response.error?.code ?? 'APPEARANCE_SAVE_FAILED');
          break;
        }
      }
    } catch {
      setPreference(confirmed);
      setError('APPEARANCE_SAVE_FAILED');
    } finally {
      inFlight = false;
      setSaving(false);
    }
  }

  function update(patch: AppearanceUpdatePatch) {
    setError(undefined);
    setPreference((prev) => ({ ...prev, ...patch }));
    queuedPatch = { ...(queuedPatch ?? {}), ...patch };
    void drainQueue();
  }

  function reset() {
    setError(undefined);
    setPreference((prev) => ({ ...DEFAULT_APPEARANCE_PREFERENCE, version: prev.version }));
    queuedReset = true;
    queuedPatch = null;
    void drainQueue();
  }

  async function importTheme(
    input: { rawJson?: string; filePath?: string; autoFix?: boolean } = {},
  ): Promise<ImportThemeResponse> {
    if (!window.tidehand) return { status: 'invalid', error: 'Desktop host unavailable.' };
    const response = await window.tidehand.invoke('appearance.importTheme', input);
    if (!response.ok) {
      return { status: 'invalid', error: response.error.code ?? 'IMPORT_FAILED' };
    }
    if (!response.value) {
      return { status: 'invalid', error: 'IMPORT_FAILED' };
    }
    const result = response.value as ImportThemeResponse;
    if (result.snapshot) acceptHostSnapshot(result.snapshot);
    return result;
  }

  async function exportTheme(): Promise<{ exported: boolean; path?: string }> {
    if (!window.tidehand) return { exported: false };
    const response = await window.tidehand.invoke('appearance.exportTheme', {});
    if (!response.ok || !response.value) return { exported: false };
    return response.value as { exported: boolean; path?: string };
  }

  async function deleteCustomTheme(themeId: ThemeId): Promise<boolean> {
    if (!window.tidehand) return false;
    const response = await window.tidehand.invoke('appearance.deleteCustomTheme', { themeId });
    if (response.ok && response.value) {
      acceptHostSnapshot(response.value as AppearanceSnapshot);
      return true;
    }
    return false;
  }

  async function openThemesDir(): Promise<void> {
    await window.tidehand?.invoke('appearance.openThemesDir', {});
  }

  return {
    preference,
    themes,
    customThemes,
    supportsVibrancy,
    fonts,
    system,
    resolved,
    themeSignature,
    customized,
    saving,
    error,
    update,
    reset,
    importTheme,
    exportTheme,
    deleteCustomTheme,
    openThemesDir,
  };
}

const AppearanceContext = createContext<ReturnType<typeof createAppearanceStore>>();

export function AppearanceProvider(props: ParentProps) {
  return <AppearanceContext value={createAppearanceStore()}>{props.children}</AppearanceContext>;
}

export function useAppearance() {
  const ctx = useContext(AppearanceContext);
  if (!ctx) throw new Error('useAppearance must be used inside AppearanceProvider');
  return ctx;
}

export function useResolvedTheme() {
  const { resolved, themeSignature } = useAppearance();
  return {
    resolved,
    scheme: () => resolved().resolvedScheme,
    highContrast: () => resolved().resolvedHighContrast,
    reducedMotion: () => resolved().resolvedReducedMotion,
    tokens: () => resolved().tokens,
    themeSignature,
  };
}
