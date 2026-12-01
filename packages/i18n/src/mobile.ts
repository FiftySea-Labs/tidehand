import { enMobile } from './catalogs/en/mobile/index';
import { zhCNMobile } from './catalogs/zh-CN/mobile/index';
import type { SupportedLocale } from './locale';
import { createTranslate, type NoParamKey, type Translate } from './message';
import { enSharedCatalog, zhCNSharedCatalog } from './shared';

export const enMobileCatalog = {
  ...enSharedCatalog,
  ...enMobile,
} as const;

export const zhCNMobileCatalog = {
  ...zhCNSharedCatalog,
  ...zhCNMobile,
} as const;

export type MobileMessages = typeof enMobileCatalog;
export type MobileMessageKey = keyof MobileMessages & string;
export type MobileStaticKey = NoParamKey<MobileMessages>;
export type MobileTranslate = Translate<MobileMessages>;

const mobileTranslators = new Map<SupportedLocale, MobileTranslate>();

export function translateForMobile(locale: SupportedLocale): MobileTranslate {
  const cached = mobileTranslators.get(locale);
  if (cached) return cached;
  const created = createTranslate({
    source: enMobileCatalog,
    translations: { 'zh-CN': zhCNMobileCatalog },
    locale,
  });
  mobileTranslators.set(locale, created);
  return created;
}
