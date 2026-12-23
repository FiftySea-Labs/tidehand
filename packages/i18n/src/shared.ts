import type { SupportedLocale } from './locale';
import { createTranslate, type NoParamKey, type Translate } from './message';
import { enSharedCatalog } from './shared-en';
import { zhCNSharedCatalog } from './shared-zh-CN';

export { enSharedCatalog, zhCNSharedCatalog };

export type SharedMessages = typeof enSharedCatalog;
export type SharedMessageKey = keyof SharedMessages & string;
export type SharedStaticKey = NoParamKey<SharedMessages>;
export type SharedTranslate = Translate<SharedMessages>;

const sharedTranslators = new Map<SupportedLocale, SharedTranslate>();

export function translateForShared(locale: SupportedLocale): SharedTranslate {
  const cached = sharedTranslators.get(locale);
  if (cached) return cached;
  const created = createTranslate({
    source: enSharedCatalog,
    translations: { 'zh-CN': zhCNSharedCatalog },
    locale,
  });
  sharedTranslators.set(locale, created);
  return created;
}
