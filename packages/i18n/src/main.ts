import { enAttention } from './catalogs/en/attention';
import { enCommon } from './catalogs/en/common';
import { enErrors } from './catalogs/en/errors';
import { enMain } from './catalogs/en/main/index';
import { enPresets } from './catalogs/en/presets';
import { zhCNAttention } from './catalogs/zh-CN/attention';
import { zhCNCommon } from './catalogs/zh-CN/common';
import { zhCNErrors } from './catalogs/zh-CN/errors';
import { zhCNMain } from './catalogs/zh-CN/main/index';
import { zhCNPresets } from './catalogs/zh-CN/presets';
import type { SupportedLocale } from './locale';
import { createTranslate, type NoParamKey, type Translate } from './message';

export const enMainCatalog = {
  ...enCommon,
  ...enAttention,
  ...enPresets,
  ...enErrors,
  ...enMain,
} as const;

export const zhCNMainCatalog = {
  ...zhCNCommon,
  ...zhCNAttention,
  ...zhCNPresets,
  ...zhCNErrors,
  ...zhCNMain,
} as const;

export type MainMessages = typeof enMainCatalog;
export type MainMessageKey = keyof MainMessages & string;
export type MainStaticKey = NoParamKey<MainMessages>;
export type MainTranslate = Translate<MainMessages>;

const mainTranslators = new Map<SupportedLocale, MainTranslate>();

export function translateForMain(locale: SupportedLocale): MainTranslate {
  const cached = mainTranslators.get(locale);
  if (cached) return cached;
  const created = createTranslate({
    source: enMainCatalog,
    translations: { 'zh-CN': zhCNMainCatalog },
    locale,
  });
  mainTranslators.set(locale, created);
  return created;
}
