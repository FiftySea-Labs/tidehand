import { enDomain } from './catalogs/en/domain';
import type { SupportedLocale } from './locale';
import { translateForShared } from './shared';

export function formatStatusLabel(value: string, locale: SupportedLocale): string {
  const key = `domain.status.${value}` as keyof typeof enDomain;
  if (Object.hasOwn(enDomain, key)) {
    return (translateForShared(locale) as (k: keyof typeof enDomain) => string)(key);
  }
  return value;
}
