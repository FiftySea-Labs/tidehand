import { enAttention } from './catalogs/en/attention';
import { enCommon } from './catalogs/en/common';
import { enControlActions } from './catalogs/en/control-actions';
import { enDomain } from './catalogs/en/domain';
import { enErrors } from './catalogs/en/errors';
import { enFormat } from './catalogs/en/format';
import { enInbox } from './catalogs/en/inbox';
import { enOnboarding } from './catalogs/en/onboarding';
import { enPresets } from './catalogs/en/presets';
import { enSchedule } from './catalogs/en/schedule';
import { zhCNAttention } from './catalogs/zh-CN/attention';
import { zhCNCommon } from './catalogs/zh-CN/common';
import { zhCNControlActions } from './catalogs/zh-CN/control-actions';
import { zhCNDomain } from './catalogs/zh-CN/domain';
import { zhCNErrors } from './catalogs/zh-CN/errors';
import { zhCNFormat } from './catalogs/zh-CN/format';
import { zhCNInbox } from './catalogs/zh-CN/inbox';
import { zhCNOnboarding } from './catalogs/zh-CN/onboarding';
import { zhCNPresets } from './catalogs/zh-CN/presets';
import { zhCNSchedule } from './catalogs/zh-CN/schedule';
import type { SupportedLocale } from './locale';
import { createTranslate, type NoParamKey, type Translate } from './message';

export const enSharedCatalog = {
  ...enCommon,
  ...enAttention,
  ...enControlActions,
  ...enDomain,
  ...enPresets,
  ...enErrors,
  ...enSchedule,
  ...enFormat,
  ...enInbox,
  ...enOnboarding,
} as const;

export const zhCNSharedCatalog = {
  ...zhCNCommon,
  ...zhCNAttention,
  ...zhCNControlActions,
  ...zhCNDomain,
  ...zhCNPresets,
  ...zhCNErrors,
  ...zhCNSchedule,
  ...zhCNFormat,
  ...zhCNInbox,
  ...zhCNOnboarding,
} as const;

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
