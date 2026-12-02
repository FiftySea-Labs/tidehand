import { enDesktop } from './catalogs/en/desktop/index';
import { zhCNDesktop } from './catalogs/zh-CN/desktop/index';
import type { SupportedLocale } from './locale';
import { createTranslate, type NoParamKey, type Translate } from './message';
import { enSharedCatalog, zhCNSharedCatalog } from './shared';

export const enDesktopCatalog = {
  ...enSharedCatalog,
  ...enDesktop,
} as const;

export const zhCNDesktopCatalog = {
  ...zhCNSharedCatalog,
  ...zhCNDesktop,
} as const;

export type DesktopMessages = typeof enDesktopCatalog;
export type DesktopMessageKey = keyof DesktopMessages & string;
export type DesktopStaticKey = NoParamKey<DesktopMessages>;
export type DesktopTranslate = Translate<DesktopMessages>;

const desktopTranslators = new Map<SupportedLocale, DesktopTranslate>();

export function translateForDesktop(locale: SupportedLocale): DesktopTranslate {
  const cached = desktopTranslators.get(locale);
  if (cached) return cached;
  const created = createTranslate({
    source: enDesktopCatalog,
    translations: { 'zh-CN': zhCNDesktopCatalog },
    locale,
  });
  desktopTranslators.set(locale, created);
  return created;
}
