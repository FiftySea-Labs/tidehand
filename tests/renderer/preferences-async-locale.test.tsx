import { translateForDesktop, type DesktopTranslate } from '@tidehand/i18n/desktop';
import type { SupportedLocale } from '@tidehand/i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { usePreferences } from '../../src/renderer/i18n/preferences';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const lazyMock = vi.hoisted(() => {
  const loaded = new Map<SupportedLocale, DesktopTranslate>();
  const pending = new Map<SupportedLocale, Deferred<DesktopTranslate>>();
  const loadCalls: SupportedLocale[] = [];

  return {
    loaded,
    pending,
    loadCalls,
    reset() {
      loaded.clear();
      pending.clear();
      loadCalls.length = 0;
    },
    getLoadedDesktopTranslator(locale: SupportedLocale): DesktopTranslate | undefined {
      return loaded.get(locale);
    },
    hasLoadedDesktopLocale(locale: SupportedLocale): boolean {
      return loaded.has(locale);
    },
    registerDesktopTranslator(locale: SupportedLocale, translator: DesktopTranslate): void {
      loaded.set(locale, translator);
    },
    loadDesktopLocale(locale: SupportedLocale): Promise<DesktopTranslate> {
      loadCalls.push(locale);
      const cached = loaded.get(locale);
      if (cached) return Promise.resolve(cached);
      let deferred = pending.get(locale);
      if (!deferred) {
        deferred = createDeferred<DesktopTranslate>();
        pending.set(locale, deferred);
      }
      return deferred.promise;
    },
  };
});

vi.mock('@tidehand/i18n/desktop-lazy', () => ({
  getLoadedDesktopTranslator: lazyMock.getLoadedDesktopTranslator,
  hasLoadedDesktopLocale: lazyMock.hasLoadedDesktopLocale,
  registerDesktopTranslator: lazyMock.registerDesktopTranslator,
  loadDesktopLocale: lazyMock.loadDesktopLocale,
}));

const enTranslator = translateForDesktop('en');
const zhCNTranslator = translateForDesktop('zh-CN');

let rendered: RenderedView | undefined;

beforeEach(() => {
  lazyMock.reset();
});

afterEach(() => {
  rendered?.unmount();
  rendered = undefined;
});

function LocaleHarness(props: { onExpose: (api: ReturnType<typeof usePreferences>) => void }) {
  const prefs = usePreferences()!;
  props.onExpose(prefs);
  return (
    <div>
      <span data-testid="lang">{prefs.language()}</span>
      <span data-testid="app-name">{prefs.t('common.appName')}</span>
      <span data-testid="settings-label">{prefs.t('desktop.base.settings')}</span>
    </div>
  );
}

describe('PreferencesProvider async locale loading', () => {
  it('switches en -> zh-CN -> en without flashing raw keys while the zh-CN chunk loads', async () => {
    // Only English is primed at boot; zh-CN must be loaded asynchronously.
    lazyMock.registerDesktopTranslator('en', enTranslator);

    let prefsApi!: ReturnType<typeof usePreferences>;
    rendered = renderWithProviders(
      () => (
        <LocaleHarness
          onExpose={(api) => {
            prefsApi = api;
          }}
        />
      ),
      { language: 'en' },
    );
    await flushUi();

    expect(rendered.container.querySelector('[data-testid="lang"]')?.textContent).toBe('en');
    expect(rendered.container.querySelector('[data-testid="app-name"]')?.textContent).toBe(
      enTranslator('common.appName'),
    );
    expect(rendered.container.querySelector('[data-testid="settings-label"]')?.textContent).toBe(
      enTranslator('desktop.base.settings'),
    );

    // Switch to zh-CN while its chunk is still in flight.
    prefsApi!.setLanguage('zh-CN');
    await flushUi();

    expect(lazyMock.loadCalls).toContain('zh-CN');
    expect(rendered.container.querySelector('[data-testid="lang"]')?.textContent).toBe('zh-CN');
    // Previous loaded translator stays active during chunk load (no raw key flash).
    expect(rendered.container.querySelector('[data-testid="app-name"]')?.textContent).toBe(
      enTranslator('common.appName'),
    );
    expect(rendered.container.querySelector('[data-testid="settings-label"]')?.textContent).toBe(
      enTranslator('desktop.base.settings'),
    );

    // Resolve the zh-CN locale chunk.
    const zhDeferred = lazyMock.pending.get('zh-CN');
    expect(zhDeferred).toBeDefined();
    lazyMock.registerDesktopTranslator('zh-CN', zhCNTranslator);
    zhDeferred!.resolve(zhCNTranslator);
    await flushUi();

    expect(rendered.container.querySelector('[data-testid="app-name"]')?.textContent).toBe(
      zhCNTranslator('common.appName'),
    );
    expect(rendered.container.querySelector('[data-testid="settings-label"]')?.textContent).toBe(
      zhCNTranslator('desktop.base.settings'),
    );
    expect(document.documentElement.lang).toBe('zh-CN');
    expect(document.title).toBe(zhCNTranslator('common.appName'));

    // Switch back to en (already cached, resolves synchronously).
    prefsApi!.setLanguage('en');
    await flushUi();

    expect(rendered.container.querySelector('[data-testid="lang"]')?.textContent).toBe('en');
    expect(rendered.container.querySelector('[data-testid="app-name"]')?.textContent).toBe(
      enTranslator('common.appName'),
    );
    expect(rendered.container.querySelector('[data-testid="settings-label"]')?.textContent).toBe(
      enTranslator('desktop.base.settings'),
    );
    expect(document.documentElement.lang).toBe('en');
    expect(document.title).toBe(enTranslator('common.appName'));
  });

  it('cancels stale in-flight locale loads on out-of-order switching (en -> zh-CN -> en)', async () => {
    lazyMock.registerDesktopTranslator('en', enTranslator);

    let prefsApi!: ReturnType<typeof usePreferences>;
    rendered = renderWithProviders(
      () => (
        <LocaleHarness
          onExpose={(api) => {
            prefsApi = api;
          }}
        />
      ),
      { language: 'en' },
    );
    await flushUi();

    // Start loading zh-CN, then immediately switch back to en before zh-CN resolves.
    prefsApi!.setLanguage('zh-CN');
    await flushUi();

    const staleZhLoad = lazyMock.pending.get('zh-CN');
    expect(staleZhLoad).toBeDefined();

    prefsApi!.setLanguage('en');
    await flushUi();

    // Now the stale zh-CN promise resolves out of order.
    lazyMock.registerDesktopTranslator('zh-CN', zhCNTranslator);
    staleZhLoad!.resolve(zhCNTranslator);
    await flushUi();

    // Active language and rendered strings must remain English.
    expect(rendered.container.querySelector('[data-testid="lang"]')?.textContent).toBe('en');
    expect(rendered.container.querySelector('[data-testid="app-name"]')?.textContent).toBe(
      enTranslator('common.appName'),
    );
    expect(rendered.container.querySelector('[data-testid="settings-label"]')?.textContent).toBe(
      enTranslator('desktop.base.settings'),
    );
    expect(document.documentElement.lang).toBe('en');
    expect(document.title).toBe(enTranslator('common.appName'));
  });

  it('resolves to the latest requested locale when two async locale loads complete out of order', async () => {
    // Neither locale is initially cached so both transitions trigger async loads.
    let prefsApi!: ReturnType<typeof usePreferences>;
    rendered = renderWithProviders(
      () => (
        <LocaleHarness
          onExpose={(api) => {
            prefsApi = api;
          }}
        />
      ),
      { language: 'en' },
    );
    await flushUi();

    const enLoad = lazyMock.pending.get('en');
    expect(enLoad).toBeDefined();

    // Switch to zh-CN while initial en load is still pending.
    prefsApi!.setLanguage('zh-CN');
    await flushUi();

    const zhLoad = lazyMock.pending.get('zh-CN');
    expect(zhLoad).toBeDefined();

    // Resolve the newer zh-CN load first, then resolve the stale en load second.
    lazyMock.registerDesktopTranslator('zh-CN', zhCNTranslator);
    zhLoad!.resolve(zhCNTranslator);
    await flushUi();

    expect(rendered.container.querySelector('[data-testid="app-name"]')?.textContent).toBe(
      zhCNTranslator('common.appName'),
    );

    lazyMock.registerDesktopTranslator('en', enTranslator);
    enLoad!.resolve(enTranslator);
    await flushUi();

    // Stale en resolution must not overwrite the active zh-CN translation.
    expect(rendered.container.querySelector('[data-testid="lang"]')?.textContent).toBe('zh-CN');
    expect(rendered.container.querySelector('[data-testid="app-name"]')?.textContent).toBe(
      zhCNTranslator('common.appName'),
    );
    expect(document.documentElement.lang).toBe('zh-CN');
    expect(document.title).toBe(zhCNTranslator('common.appName'));
  });
});
