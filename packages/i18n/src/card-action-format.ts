import { enCommon } from './catalogs/en/common';
import { zhCNCommon } from './catalogs/zh-CN/common';
import { normalizeLocale, type SupportedLocale } from './locale';

const COMMON_CATALOGS: Record<SupportedLocale, Readonly<Record<keyof typeof enCommon, unknown>>> = {
  en: enCommon,
  'zh-CN': zhCNCommon,
};

const ACTION_FALLBACK_KEYS: Readonly<Record<string, keyof typeof enCommon>> = {
  skip: 'common.cardAction.skip',
  submit: 'common.action.submit',
  confirm: 'common.action.confirm',
  cancel: 'common.action.cancel',
  approve: 'common.cardAction.approve',
  reject: 'common.cardAction.reject',
  continue: 'common.action.continue',
  retry: 'common.action.retry',
  dismiss: 'common.action.dismiss',
  done: 'common.action.done',
  yes: 'common.state.yes',
  no: 'common.state.no',
  save: 'common.action.save',
  apply: 'common.cardAction.apply',
  keep: 'common.cardAction.keep',
  delete: 'common.action.delete',
  close: 'common.action.close',
};

export interface LocalizedCardActionDisplayOptions {
  locale: SupportedLocale;
  booleanLabels: { trueLabel: string; falseLabel: string };
  resolveActionLabel: (actionName: string) => string | undefined;
  genericTitles: readonly string[];
}

/**
 * Builds catalog-backed localization options for `@tidehand/remote-protocol`
 * card-action formatters without hardcoding localized strings outside `@tidehand/i18n`.
 */
export function createCardActionDisplayOptions(localeInput?: string): LocalizedCardActionDisplayOptions {
  const locale = normalizeLocale(localeInput);
  const catalog = COMMON_CATALOGS[locale] ?? enCommon;
  return {
    locale,
    booleanLabels: {
      trueLabel: String(catalog['common.cardAction.toggleOn']),
      falseLabel: String(catalog['common.cardAction.toggleOff']),
    },
    resolveActionLabel: (actionName: string) => {
      const key = ACTION_FALLBACK_KEYS[actionName.trim().toLowerCase()];
      return key ? String(catalog[key]) : undefined;
    },
    genericTitles: [
      String(enCommon['common.cardAction.genericTitle']),
      String(zhCNCommon['common.cardAction.genericTitle']),
    ],
  };
}
