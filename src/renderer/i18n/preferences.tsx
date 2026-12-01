import { createContext, createEffect, createSignal, onCleanup, useContext, type ParentProps } from 'solid-js';
import type { AppearanceMode } from '../../shared/appearance';
import type { TideHandBridge } from '../../shared/host';
import { useAppearance } from '../theme/context';
import { en, type Message } from './en';
import { zh } from './zh';

export type Language = 'en' | 'zh-CN';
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
    const unlisten = bridge.subscribe((event) => {
      if (event.language === 'en' || event.language === 'zh-CN') {
        setLanguageSignal(event.language);
      }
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

  const t = (key: Message) => (language() === 'zh-CN' ? zh : en)[key];
  createEffect(
    () => language(),
    (value) => {
      document.documentElement.lang = value;
      document.title = value === 'zh-CN' ? zh.app : en.app;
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

  const tr = (english: string, chinese: string) => (language() === 'zh-CN' ? chinese : english);
  return {
    language,
    theme,
    remoteChatContentEnabled,
    setRemoteChatContentEnabled: setRemoteChatContentSignal,
    setLanguage,
    setTheme,
    t,
    tr,
  };
}

const PreferencesContext = createContext<ReturnType<typeof createPreferences>>();

export function PreferencesProvider(props: ParentProps) {
  return <PreferencesContext value={createPreferences()}>{props.children}</PreferencesContext>;
}

export function usePreferences() {
  return useContext(PreferencesContext);
}
