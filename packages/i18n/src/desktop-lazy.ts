/**
 * Lazy-loading entry for Desktop i18n catalogs.
 * Dynamically imports only the active locale's catalog chunk so the inactive
 * ~360-376 KiB locale stays out of the initial renderer bundle until switched.
 */

import type { DesktopMessageKey, DesktopMessages, DesktopStaticKey, DesktopTranslate } from './desktop';
import type { SupportedLocale } from './locale';
import { createTranslate } from './message';

export type { DesktopMessageKey, DesktopMessages, DesktopStaticKey, DesktopTranslate };

const loadedTranslators = new Map<SupportedLocale, DesktopTranslate>();
const inflightLoads = new Map<SupportedLocale, Promise<DesktopTranslate>>();

/**
 * Returns the cached synchronous translator for `locale` if already loaded.
 */
export function getLoadedDesktopTranslator(locale: SupportedLocale): DesktopTranslate | undefined {
  return loadedTranslators.get(locale);
}

/**
 * Returns whether `locale`'s desktop catalog has already been loaded and cached.
 */
export function hasLoadedDesktopLocale(locale: SupportedLocale): boolean {
  return loadedTranslators.has(locale);
}

/**
 * Registers a pre-built translator for `locale` (used by synchronous test setups).
 */
export function registerDesktopTranslator(locale: SupportedLocale, translator: DesktopTranslate): void {
  loadedTranslators.set(locale, translator);
}

/**
 * Dynamically loads and caches only the requested desktop locale chunk.
 */
export function loadDesktopLocale(locale: SupportedLocale): Promise<DesktopTranslate> {
  const cached = loadedTranslators.get(locale);
  if (cached) return Promise.resolve(cached);

  const pending = inflightLoads.get(locale);
  if (pending) return pending;

  const task = (async (): Promise<DesktopTranslate> => {
    if (locale === 'zh-CN') {
      const [{ zhCNDesktop }, { zhCNSharedCatalog }] = await Promise.all([
        import('./catalogs/zh-CN/desktop/index'),
        import('./shared-zh-CN'),
      ]);
      const catalog = {
        ...zhCNSharedCatalog,
        ...zhCNDesktop,
      } as unknown as DesktopMessages;
      const translator = createTranslate({
        source: catalog,
        translations: {},
        locale: 'zh-CN',
        sourceLocale: 'zh-CN',
      });
      loadedTranslators.set('zh-CN', translator);
      return translator;
    }

    const [{ enDesktop }, { enSharedCatalog }] = await Promise.all([
      import('./catalogs/en/desktop/index'),
      import('./shared-en'),
    ]);
    const catalog = {
      ...enSharedCatalog,
      ...enDesktop,
    } as DesktopMessages;
    const translator = createTranslate({
      source: catalog,
      translations: {},
      locale: 'en',
      sourceLocale: 'en',
    });
    loadedTranslators.set('en', translator);
    return translator;
  })().finally(() => {
    inflightLoads.delete(locale);
  });

  inflightLoads.set(locale, task);
  return task;
}
