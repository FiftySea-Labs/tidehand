import type { SupportedLocale } from '@tidehand/i18n';
import { type DesktopTranslate, getLoadedDesktopTranslator, loadDesktopLocale } from '@tidehand/i18n/desktop-lazy';
import { type FormatHostErrorOptions, formatHostError, type HostErrorDetails } from '@tidehand/i18n/errors';
import { type AppFormat, createFormat } from '@tidehand/i18n/format';
import { formatStatusLabel } from '@tidehand/i18n/status';
import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  type ParentProps,
  useContext,
} from 'solid-js';
import type { AppearanceMode } from '../../shared/appearance';
import type { TideHandBridge } from '../../shared/host';
import { useAppearance } from '../theme/context';

export type Language = SupportedLocale;
export type Theme = AppearanceMode;

declare global {
  interface Window {
    tidehand?: TideHandBridge;
  }
}

const preferenceKey = 'tidehand.preferences';

const identityFallbackTranslator = ((key: string) => key) as DesktopTranslate;

export function readStoredLanguage(): Language {
  try {
    const saved = JSON.parse(localStorage.getItem(preferenceKey) ?? 'null');
    return saved?.language === 'zh-CN' ? 'zh-CN' : 'en';
  } catch {
    return 'en';
  }
}

export type PreferenceBridgeEvent = {
  language?: 'en' | 'zh-CN';
  behavior?: { remoteChatContentEnabled?: unknown };
  hostContextChanged?: boolean;
  runtime?: unknown;
  appearance?: unknown;
};

/**
 * Applies preference-relevant main-process push events without issuing IPC calls
 * on unrelated high-frequency broadcasts (e.g. streaming `{ runtime }` or `{ appearance }` updates).
 */
export function applyPreferenceBridgeEvent(
  event: PreferenceBridgeEvent,
  handlers: {
    setLanguage: (lang: Language) => void;
    setRemoteChatContent: (enabled: boolean) => void;
    refreshRemoteChatContent: () => void;
  },
): void {
  if (event.language === 'en' || event.language === 'zh-CN') {
    handlers.setLanguage(event.language);
  }
  if (typeof event.behavior?.remoteChatContentEnabled === 'boolean') {
    handlers.setRemoteChatContent(event.behavior.remoteChatContentEnabled);
    return;
  }
  if (event.hostContextChanged) {
    handlers.refreshRemoteChatContent();
  }
}

function createPreferences() {
  const appearance = useAppearance();
  const initialLanguage = readStoredLanguage();
  const [language, setLanguageSignal] = createSignal<Language>(initialLanguage);
  const [localeLoadVersion, setLocaleLoadVersion] = createSignal(0);
  const [remoteChatContentEnabled, setRemoteChatContentSignal] = createSignal<boolean>(false);
  const theme = () => appearance.preference().mode;
  const setTheme = (mode: Theme) => appearance.update({ mode });

  // Persist user-initiated language changes through the authoritative desktop host
  // so main-process settings, menus, tray, and all open windows stay in sync.
  const setLanguage = (next: Language) => {
    setLanguageSignal(next);
    if (window.tidehand) {
      void window.tidehand.invoke('settings.setLanguage', { language: next }).catch(() => {
        // Fallback to presentation:set effect below if host is not yet ready.
      });
    }
  };

  const bridge = window.tidehand;
  if (bridge) {
    const syncRemoteContent = () => {
      void bridge
        .invoke('settings.get', {})
        .then((response) => {
          if (!response.ok || !response.value || typeof response.value !== 'object') return;
          const val = response.value as { behavior?: { remoteChatContentEnabled?: unknown } };
          if (typeof val.behavior?.remoteChatContentEnabled === 'boolean') {
            setRemoteChatContentSignal(val.behavior.remoteChatContentEnabled);
          }
        })
        .catch(() => {});
    };
    const unlisten = bridge.subscribe((event) => {
      applyPreferenceBridgeEvent(event, {
        setLanguage: setLanguageSignal,
        setRemoteChatContent: setRemoteChatContentSignal,
        refreshRemoteChatContent: syncRemoteContent,
      });
    });
    onCleanup(unlisten);
    void bridge
      .invoke('settings.get', {})
      .then((response) => {
        if (!response.ok || !response.value || typeof response.value !== 'object') return;
        const val = response.value as { language?: unknown; behavior?: { remoteChatContentEnabled?: unknown } };
        if (typeof val.behavior?.remoteChatContentEnabled === 'boolean') {
          setRemoteChatContentSignal(val.behavior.remoteChatContentEnabled);
        }
        const stored = val.language;
        if (stored === 'en' || stored === 'zh-CN') {
          setLanguageSignal(stored);
        } else {
          // One-time migration: persist existing localStorage language to authoritative host storage.
          const current = language();
          if (current === 'zh-CN') {
            void bridge.invoke('settings.setLanguage', { language: current }).catch(() => {});
          }
        }
      })
      .catch(() => {});
  }

  let lastLoadedTranslator: DesktopTranslate | undefined =
    getLoadedDesktopTranslator(initialLanguage) ??
    getLoadedDesktopTranslator('en') ??
    getLoadedDesktopTranslator('zh-CN');

  // Ensure the active locale chunk is loaded lazily; while switching locales, keep the previous
  // loaded translator active for the brief chunk-load window so raw i18n keys never flash.
  createEffect(
    () => language(),
    (lang) => {
      if (getLoadedDesktopTranslator(lang)) return;
      let cancelled = false;
      void loadDesktopLocale(lang)
        .then(() => {
          if (!cancelled) setLocaleLoadVersion((v) => v + 1);
        })
        .catch(() => {
          // Keep previously loaded locale fallback if dynamic locale chunk fails.
        });
      return () => {
        cancelled = true;
      };
    },
  );

  const desktopTranslator = createMemo<DesktopTranslate>(() => {
    void localeLoadVersion();
    const target = language();
    const loaded = getLoadedDesktopTranslator(target);
    if (loaded) {
      lastLoadedTranslator = loaded;
      return loaded;
    }
    return lastLoadedTranslator ?? identityFallbackTranslator;
  });
  const t: DesktopTranslate = (key, ...params) => desktopTranslator()(key, ...params);
  const format = createMemo<AppFormat>(() => createFormat(language()));
  const formatError = (error: unknown, details?: HostErrorDetails, options?: FormatHostErrorOptions) =>
    formatHostError(error, language(), details, options);
  const formatStatus = (value: string) => formatStatusLabel(value, language());

  createEffect(
    () => ({ value: language(), translator: desktopTranslator() }),
    ({ value, translator }) => {
      document.documentElement.lang = value;
      document.title = translator('common.appName');
    },
  );
  createEffect(
    () => ({ language: language(), theme: theme() }),
    (value) => {
      try {
        localStorage.setItem(preferenceKey, JSON.stringify(value));
      } catch {
        // Preferences remain available for this window if storage is unavailable.
      }
      window.tidehand?.setPresentation(value.language, value.theme);
    },
  );

  return {
    language,
    theme,
    remoteChatContentEnabled,
    setRemoteChatContentEnabled: setRemoteChatContentSignal,
    setLanguage,
    setTheme,
    t,
    format,
    formatError,
    formatStatus,
  };
}

const PreferencesContext = createContext<ReturnType<typeof createPreferences>>();

export function PreferencesProvider(props: ParentProps) {
  return <PreferencesContext value={createPreferences()}>{props.children}</PreferencesContext>;
}

export function usePreferences() {
  return useContext(PreferencesContext);
}

/**
 * Typed internationalization hook backed by `@tidehand/i18n/desktop`.
 */
export function useI18n() {
  const prefs = useContext(PreferencesContext);
  if (!prefs) {
    const fallbackT = getLoadedDesktopTranslator('en') ?? identityFallbackTranslator;
    const fallbackFmt = createFormat('en');
    return {
      language: () => 'en' as Language,
      setLanguage: (_next: Language) => {},
      t: fallbackT,
      format: () => fallbackFmt,
      formatError: (error: unknown, details?: HostErrorDetails, options?: FormatHostErrorOptions) =>
        formatHostError(error, 'en', details, options),
      formatStatus: (value: string) => formatStatusLabel(value, 'en'),
    };
  }
  return {
    language: prefs.language,
    setLanguage: prefs.setLanguage,
    t: prefs.t,
    format: prefs.format,
    formatError: prefs.formatError,
    formatStatus: prefs.formatStatus,
  };
}
