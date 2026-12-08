import { resolveLocale } from '@tidehand/i18n';
import { translateForMain } from '@tidehand/i18n/main';
import { extractAttentionPresentation, resolveLocalizedText, type LocalizedText } from '@tidehand/remote-protocol';
import type { Data, Item } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { clipInboxText as clip, type InboxSourceContext } from './inbox-types';

export type InboxAttentionSummaryInput = {
  kind: 'approval' | 'input';
  details: Data;
};

export type InboxAttentionSummary = {
  title: string;
  summary: string;
  titleLocalized?: LocalizedText;
  titleTarget?: string;
};

export type InboxTranslateFn = (key: string, params?: Record<string, string | number>) => string;

/** Resolves a main-process translator bound to the host desktop language preference. */
export function createInboxTranslator(store: InboxSourceContext['store']): InboxTranslateFn {
  const desktopSettings = store.get<Item & { language?: string }>(STORE_TABLES.settings, 'desktop');
  const t = translateForMain(resolveLocale(desktopSettings?.language));
  return (key, params) => (t as (k: string, p?: Record<string, string | number>) => string)(key, params);
}

/** Summarizes an attention record into host-localized inbox copy plus structured localization metadata. */
export function summarizeAttention(
  att: InboxAttentionSummaryInput,
  translateAny: InboxTranslateFn,
): InboxAttentionSummary {
  const pres = extractAttentionPresentation(att.details);
  if (pres) {
    const intent = resolveLocalizedText(pres.intentTitle, translateAny);
    const target = pres.targetLabel ? ` · ${pres.targetLabel}` : '';
    const body = pres.notification?.body ? resolveLocalizedText(pres.notification.body, translateAny) : '';
    return {
      title: clip(`${intent}${target}`, 160),
      summary: clip(body || `${intent}${target}`, 240),
      titleLocalized: pres.intentTitle,
      ...(pres.targetLabel ? { titleTarget: pres.targetLabel } : {}),
    };
  }
  const fallback =
    clip(att.details.summary, 180) ||
    clip(att.details.title, 180) ||
    clip(att.details.toolName, 120) ||
    (att.kind === 'approval' ? 'Tool approval requested' : 'Input requested');
  return { title: fallback, summary: fallback };
}
