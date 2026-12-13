import {
  type AppFormat,
  createFormat,
  type FormatHostErrorOptions,
  formatHostError,
  formatStatusLabel,
  type HostErrorDetails,
  type SupportedLocale,
} from '@tidehand/i18n';
import { type DesktopTranslate, translateForDesktop } from '@tidehand/i18n/desktop';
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

function readLanguage(): Language {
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
  const [language, setLanguageSignal] = createSignal<Language>(readLanguage());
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

  const desktopTranslator = createMemo(() => translateForDesktop(language()));
  const t: DesktopTranslate = (key, ...params) => desktopTranslator()(key, ...params);
  const format = createMemo<AppFormat>(() => createFormat(language()));
  const formatError = (error: unknown, details?: HostErrorDetails, options?: FormatHostErrorOptions) =>
    formatHostError(error, language(), details, options);
  const formatStatus = (value: string) => formatStatusLabel(value, language());

  createEffect(
    () => language(),
    (value) => {
      document.documentElement.lang = value;
      document.title = translateForDesktop(value)('common.appName');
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
    const fallbackT = translateForDesktop('en');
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
