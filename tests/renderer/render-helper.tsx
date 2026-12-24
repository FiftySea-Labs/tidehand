import { render } from '@solidjs/web';
import type { JSX } from '@solidjs/web';
import { AppearanceProvider } from '../../src/renderer/theme/context';
import { PreferencesProvider } from '../../src/renderer/i18n/preferences';
import { RemoteContextProvider } from '../../src/renderer/app/remote-context';
import { ToastHost, toast } from '../../src/renderer/ui/toast';
import { clearAllQueryCache, setQueryCacheHostScope } from '../../src/renderer/app/query-cache';
import type { RemoteHostPublicEntry } from '../../src/renderer/features/remote/remote-clients-types';
import { DEFAULT_APPEARANCE_PREFERENCE, listAllThemeSummaries } from '../../src/shared/appearance';
import type { Data, HostResponse, TideHandBridge } from '../../src/shared/host';

export type BridgeInvokeHandler = (action: string, input?: Data) => HostResponse | Promise<HostResponse>;

export interface MockBridgeController {
  bridge: TideHandBridge;
  calls: Array<{ action: string; input: Data | undefined }>;
  emit: (event: Parameters<Parameters<TideHandBridge['subscribe']>[0]>[0]) => void;
  restore: () => void;
}

/**
 * Polyfills browser APIs absent from jsdom that TideHand renderer components rely on.
 */
export function ensureDomPolyfills(): void {
  if (typeof window.matchMedia !== 'function') {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
    });
  }

  if (typeof globalThis.ResizeObserver !== 'function') {
    class FakeResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    Object.defineProperty(globalThis, 'ResizeObserver', {
      configurable: true,
      writable: true,
      value: FakeResizeObserver,
    });
  }

  if (typeof Element !== 'undefined' && typeof Element.prototype.scrollIntoView !== 'function') {
    Element.prototype.scrollIntoView = () => {};
  }

  if (typeof HTMLDialogElement !== 'undefined') {
    if (typeof HTMLDialogElement.prototype.showModal !== 'function') {
      HTMLDialogElement.prototype.showModal = function showModal() {
        this.setAttribute('open', '');
      };
    }
    if (typeof HTMLDialogElement.prototype.close !== 'function') {
      HTMLDialogElement.prototype.close = function close() {
        this.removeAttribute('open');
      };
    }
  }
}

/**
 * Installs a deterministic mock `window.tidehand` bridge for jsdom component tests.
 */
export function installMockBridge(options?: {
  language?: 'en' | 'zh-CN';
  handlers?: Record<string, (input?: Data) => unknown | Promise<unknown>>;
  onInvoke?: BridgeInvokeHandler;
}): MockBridgeController {
  ensureDomPolyfills();
  clearAllQueryCache();
  const previousBridge = window.tidehand;
  const previousPrefs = localStorage.getItem('tidehand.preferences');
  const previousLang = document.documentElement.lang;
  const previousTheme = document.documentElement.dataset.theme;
  const previousTitle = document.title;
  const language = options?.language ?? 'en';
  const calls: Array<{ action: string; input: Data | undefined }> = [];
  const listeners = new Set<Parameters<TideHandBridge['subscribe']>[0]>();

  const defaultHandlers: Record<string, (input?: Data) => unknown> = {
    'settings.get': () => ({ language, behavior: { remoteChatContentEnabled: false } }),
    'settings.setLanguage': () => ({ ok: true }),
    'appearance.get': () => ({
      preference: { ...DEFAULT_APPEARANCE_PREFERENCE, mode: 'light' },
      themes: listAllThemeSummaries([]),
      customThemes: [],
      supportsVibrancy: false,
      fonts: { interfaceFonts: ['Geist'], codeFonts: ['Menlo'] },
      system: { dark: false, highContrast: false, reduceMotion: false },
    }),
    'attention.sessionApprovals': () => ({ scopes: [] }),
    'dictation.getState': () => ({
      config: { enabled: false, mode: 'local', language: 'auto', localModel: 'base' },
      availability: { supported: false, localModelDownloaded: false },
    }),
  };

  const bridge: TideHandBridge = {
    setPresentation: () => {},
    getAppearanceBootstrap: () => undefined,
    async invoke(action: string, input?: Data): Promise<HostResponse> {
      calls.push({ action, input });
      if (options?.onInvoke) {
        return await options.onInvoke(action, input);
      }
      const custom = options?.handlers?.[action];
      if (custom) {
        try {
          return { ok: true, value: await custom(input) };
        } catch (err) {
          const code = err instanceof Error ? err.message : 'MOCK_ERROR';
          const details =
            err && typeof err === 'object' && 'details' in err && (err as { details?: unknown }).details
              ? (err as { details: Data }).details
              : undefined;
          return { ok: false, error: details ? { code, details } : { code } };
        }
      }
      const fallback = defaultHandlers[action];
      if (fallback) {
        return { ok: true, value: fallback(input) };
      }
      return { ok: true, value: {} };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  localStorage.setItem('tidehand.preferences', JSON.stringify({ language, theme: 'light' }));
  window.tidehand = bridge;

  return {
    bridge,
    calls,
    emit(event) {
      for (const listener of listeners) listener(event);
    },
    restore() {
      listeners.clear();
      clearAllQueryCache();
      if (previousBridge === undefined) {
        delete window.tidehand;
      } else {
        window.tidehand = previousBridge;
      }
      if (previousPrefs === null) {
        localStorage.removeItem('tidehand.preferences');
      } else {
        localStorage.setItem('tidehand.preferences', previousPrefs);
      }
      document.documentElement.lang = previousLang;
      if (previousTheme === undefined) {
        delete document.documentElement.dataset.theme;
      } else {
        document.documentElement.dataset.theme = previousTheme;
      }
      document.title = previousTitle;
    },
  };
}

export interface RenderedView {
  container: HTMLElement;
  unmount: () => void;
  bridge: MockBridgeController;
}

/**
 * Mounts a SolidJS 2.0 component inside TideHand's real Appearance, Preferences,
 * and RemoteContext providers backed by a mock bridge.
 */
export function renderWithProviders(
  ui: () => JSX.Element,
  options?: {
    language?: 'en' | 'zh-CN';
    handlers?: Record<string, (input?: Data) => unknown | Promise<unknown>>;
    onInvoke?: BridgeInvokeHandler;
    remoteHost?: RemoteHostPublicEntry;
    canManage?: boolean;
  },
): RenderedView {
  const bridge = installMockBridge({
    language: options?.language,
    handlers: options?.handlers,
    onInvoke: options?.onInvoke,
  });
  if (options?.remoteHost?.hostId) {
    setQueryCacheHostScope(options.remoteHost.hostId);
  }

  const container = document.createElement('div');
  document.body.appendChild(container);

  const dispose = render(
    () => (
      <AppearanceProvider>
        <PreferencesProvider>
          <RemoteContextProvider
            activeHost={() => options?.remoteHost}
            canManage={() => options?.canManage ?? true}
            onSwitchToLocal={async () => {}}
          >
            {ui()}
            <ToastHost inline />
          </RemoteContextProvider>
        </PreferencesProvider>
      </AppearanceProvider>
    ),
    container,
  );

  return {
    container,
    bridge,
    unmount() {
      dispose();
      toast.reset();
      container.remove();
      bridge.restore();
    },
  };
}

/**
 * Flushes pending microtasks and macrotasks so Solid effects and async mock IPC settle.
 */
export async function flushUi(rounds = 3): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}
