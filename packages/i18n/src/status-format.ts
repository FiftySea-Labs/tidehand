import { enDomain } from './catalogs/en/domain';
import { zhCNDomain } from './catalogs/zh-CN/domain';
import type { SupportedLocale } from './locale';
import { createTranslate } from './message';

const domainTranslators = new Map<SupportedLocale, ReturnType<typeof createTranslate<typeof enDomain>>>();

function domainTranslator(locale: SupportedLocale) {
  const cached = domainTranslators.get(locale);
  if (cached) return cached;
  const created = createTranslate({
    source: enDomain,
    translations: { 'zh-CN': zhCNDomain },
    locale,
  });
  domainTranslators.set(locale, created);
  return created;
}

export function formatStatusLabel(value: string, locale: SupportedLocale): string {
  const key = `domain.status.${value}` as keyof typeof enDomain;
  if (Object.hasOwn(enDomain, key)) {
    return (domainTranslator(locale) as (k: keyof typeof enDomain) => string)(key);
  }
  return value;
}
