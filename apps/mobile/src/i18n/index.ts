import {
  type AppFormat,
  clearFormatCaches,
  createFormat,
  formatHostError,
  formatStatusLabel,
  type FormatHostErrorOptions,
  type HostErrorDetails,
  type MessageParams,
  type SupportedLocale,
} from '@tidehand/i18n';
import {
  enMobileCatalog,
  type MobileMessageKey as FullMobileMessageKey,
  type MobileMessages,
  type MobileStaticKey,
  translateForMobile,
  zhCNMobileCatalog,
} from '@tidehand/i18n/mobile';

export type MobileLanguage = SupportedLocale;
export type MobileCatalogKey = FullMobileMessageKey;
export type MobileStaticCatalogKey = MobileStaticKey;

type StripBasePrefix<K extends string> = K extends `mobile.base.${infer Rest}` ? Rest : never;
export type MobileMessageKey = StripBasePrefix<FullMobileMessageKey>;

let activeMobileLanguage: MobileLanguage = 'en';

export function setCurrentMobileLanguage(lang: MobileLanguage): void {
  activeMobileLanguage = lang;
}

export function currentMobileLanguage(): MobileLanguage {
  return activeMobileLanguage;
}

type MobileParamsArg<K extends FullMobileMessageKey> =
  Record<never, never> extends MessageParams<MobileMessages[K]>
    ? [params?: MessageParams<MobileMessages[K]>]
    : [params: MessageParams<MobileMessages[K]>];

/**
 * Strongly-typed mobile translation helper supporting named `{param}` interpolation
 * and CLDR plurals via `@tidehand/i18n/mobile`.
 */
export function tMobile<K extends FullMobileMessageKey>(
  lang: MobileLanguage,
  key: K,
  ...args: MobileParamsArg<K>
): string {
  const translate = translateForMobile(lang);
  return translate(key, ...args);
}

/**
 * Legacy-key compatible wrapper (`translateMobile(lang, 'appName')`) delegating to
 * `mobile.base.*` in `@tidehand/i18n/mobile`, with optional interpolation support.
 */
export function translateMobile(
  lang: MobileLanguage,
  key: MobileMessageKey,
  params?: Record<string, string | number>,
): string {
  const fullKey = `mobile.base.${key}` as FullMobileMessageKey;
  const translate = translateForMobile(lang) as (
    k: FullMobileMessageKey,
    p?: Record<string, string | number>,
  ) => string;
  return params ? translate(fullKey, params) : translate(fullKey);
}

export function formatMobileError(
  lang: MobileLanguage,
  error: unknown,
  details?: HostErrorDetails,
  options?: FormatHostErrorOptions,
) {
  return formatHostError(error, lang, details, options);
}

export function formatMobileStatus(lang: MobileLanguage, value: string): string {
  return formatStatusLabel(value, lang);
}

export function mobileFormat(lang: MobileLanguage): AppFormat {
  return createFormat(lang);
}

export function currentMobileI18n() {
  const lang = activeMobileLanguage;
  return {
    language: lang,
    t: translateForMobile(lang),
    format: createFormat(lang),
    formatError: (error: unknown, details?: HostErrorDetails, options?: FormatHostErrorOptions) =>
      formatHostError(error, lang, details, options),
    formatStatus: (value: string) => formatStatusLabel(value, lang),
  };
}

function extractBaseDictionary(catalog: Record<string, unknown>): Record<MobileMessageKey, string> {
  const out: Record<string, string> = {};
  const prefix = 'mobile.base.';
  for (const [k, v] of Object.entries(catalog)) {
    if (k.startsWith(prefix) && typeof v === 'string') {
      out[k.slice(prefix.length)] = v;
    }
  }
  return out as Record<MobileMessageKey, string>;
}

export const en: Record<MobileMessageKey, string> = extractBaseDictionary(enMobileCatalog);
export const zhCN: Record<MobileMessageKey, string> = extractBaseDictionary(zhCNMobileCatalog);

export { clearFormatCaches, enMobileCatalog, translateForMobile, zhCNMobileCatalog, type MobileMessages };
