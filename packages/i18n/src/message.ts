/**
 * Zero-dependency strongly-typed translation engine supporting compile-time
 * key prefix checks, named `{param}` interpolation, CLDR plural forms, and
 * ordered fallback chains.
 */

import { FALLBACK_CHAIN, type SupportedLocale } from './locale';
import { pluralCategory } from './plural';

export interface PluralMessage {
  readonly zero?: string;
  readonly one?: string;
  readonly two?: string;
  readonly few?: string;
  readonly many?: string;
  readonly other: string;
}

export type Message = string | PluralMessage;

type Placeholder<Text extends string> = Text extends `${string}{${infer Name}}${infer Rest}`
  ? Name | Placeholder<Rest>
  : never;

type MessageText<M extends Message> = M extends string ? M : Extract<M[keyof M], string>;

export type MessageValue = string | number;

export type MessageParams<M extends Message> = (M extends string
  ? Record<never, never>
  : { readonly count: number }) & {
  readonly [Name in Placeholder<MessageText<M>>]: MessageValue;
};

type ParamsArgument<M extends Message> =
  Record<never, never> extends MessageParams<M> ? [params?: MessageParams<M>] : [params: MessageParams<M>];

export type MessageCatalog = Readonly<Record<string, Message>>;

export type PartialTranslation<Source extends MessageCatalog> = {
  readonly [Key in keyof Source]?: Source[Key] extends string ? string : PluralMessage;
};

export type ExactTranslation<Source extends MessageCatalog> = {
  readonly [Key in keyof Source]: Source[Key] extends string ? string : PluralMessage;
};

/**
 * Keys in a catalog that require zero interpolation parameters.
 */
export type NoParamKey<Source extends MessageCatalog> = {
  [Key in keyof Source & string]: Record<never, never> extends MessageParams<Source[Key]> ? Key : never;
}[keyof Source & string];

/**
 * Declares a domain catalog while enforcing at compile time that every key
 * starts with `${Prefix}.`.
 */
export function defineMessages<const Prefix extends string, const Messages extends MessageCatalog>(
  _prefix: Prefix,
  messages: Messages & { readonly [Key in keyof Messages]: Key extends `${Prefix}.${string}` ? Message : never },
): Messages {
  return messages;
}

/**
 * Declares a translation module that matches every key and shape (string vs plural)
 * of its English source catalog.
 */
export function defineTranslation<const Source extends MessageCatalog>(
  _source: Source,
  translation: ExactTranslation<Source>,
): ExactTranslation<Source> {
  return translation;
}

export type Translate<Source extends MessageCatalog> = <Key extends keyof Source & string>(
  key: Key,
  ...params: ParamsArgument<Source[Key]>
) => string;

function selectPluralForm(message: PluralMessage, count: number, locale: string): string {
  const category = pluralCategory(locale, count);
  return message[category] ?? message.other;
}

function interpolate(text: string, values: Readonly<Record<string, MessageValue>>): string {
  return text.replace(/\{(\w+)\}/g, (placeholder, name: string) => {
    if (!Object.hasOwn(values, name)) return placeholder;
    const value = values[name];
    return value === undefined ? placeholder : String(value);
  });
}

const warnedMissing = new Set<string>();

function warnMissingOnce(locale: string, key: string): void {
  const token = `${locale}:${key}`;
  if (warnedMissing.has(token)) return;
  warnedMissing.add(token);
  if (typeof process !== 'undefined' && process.env?.NODE_ENV === 'production') return;
  console.warn(`[i18n] Missing translation for "${key}" in locale "${locale}".`);
}

export function createTranslate<Source extends MessageCatalog>(input: {
  source: Source;
  translations: Readonly<Partial<Record<SupportedLocale, PartialTranslation<Source>>>>;
  locale: SupportedLocale;
  sourceLocale?: SupportedLocale;
  onMissing?: (locale: SupportedLocale, key: string) => void;
}): Translate<Source> {
  const sourceLocale = input.sourceLocale ?? 'en';
  const chain = FALLBACK_CHAIN[input.locale] ?? [input.locale, sourceLocale];

  return function translate<Key extends keyof Source & string>(key: Key, ...args: ParamsArgument<Source[Key]>): string {
    const params = args[0] as Readonly<Record<string, MessageValue>> | undefined;
    let resolved: Message | undefined;
    let resolvedLocale: SupportedLocale = sourceLocale;

    for (const candidateLocale of chain) {
      const catalog = candidateLocale === sourceLocale ? input.source : input.translations[candidateLocale];
      const entry = catalog?.[key];
      if (entry !== undefined) {
        resolved = entry;
        resolvedLocale = candidateLocale;
        break;
      }
      if (candidateLocale === input.locale && candidateLocale !== sourceLocale) {
        if (input.onMissing) input.onMissing(input.locale, key);
        else warnMissingOnce(input.locale, key);
      }
    }

    if (resolved === undefined) {
      resolved = input.source[key];
      resolvedLocale = sourceLocale;
    }
    if (resolved === undefined) return key;

    const rawCount = params?.count;
    const count = typeof rawCount === 'number' ? rawCount : 0;
    const template = typeof resolved === 'string' ? resolved : selectPluralForm(resolved, count, resolvedLocale);
    return params ? interpolate(template, params) : template;
  };
}
