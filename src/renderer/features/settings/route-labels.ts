import type { DesktopTranslate } from '@tidehand/i18n/desktop';
import { routeStrategy } from '../../../shared/model-routing';

export function strategyLabel(strategy: string, i18nT: DesktopTranslate): string {
  const key = routeStrategy(strategy) ?? strategy;
  switch (key) {
    case 'expiring':
      return i18nT('domain.appearance.auto');
    case 'order':
    case 'configured_order':
      return i18nT('desktop.settingsModels.byOrder');
    case 'cheapest':
      return i18nT('desktop.settingsModels.lowestCost');
    case 'rotate':
      return i18nT('desktop.settingsModels.roundRobin');
    case 'weighted':
      return i18nT('desktop.settingsModels.weighted');
    case 'headroom':
      return i18nT('desktop.settingsModels.mostRemaining');
    case 'drain':
      return i18nT('desktop.settingsModels.useUntilExhausted');
    case 'quota_unavailable':
      return i18nT('desktop.settingsModels.quotaUnavailableConfiguredOrder');
    case 'price_unavailable':
      return i18nT('desktop.settingsModels.pricesUnavailableConfiguredOrder');
    case 'continuity':
      return i18nT('desktop.settingsModels.continueOnTheCurrentSource');
    default:
      return strategy;
  }
}

export function strategyDescription(strategy: string, i18nT: DesktopTranslate): string {
  const key = routeStrategy(strategy) ?? strategy;
  switch (key) {
    case 'expiring':
      return i18nT('desktop.settingsModels.prioritizesSubscriptionQuotaThatResets');
    case 'order':
    case 'configured_order':
      return i18nT('desktop.settingsModels.alwaysPicksTheFirstAvailable');
    case 'cheapest':
      return i18nT('desktop.settingsModels.picksTheSourceWithThe');
    case 'rotate':
      return i18nT('desktop.settingsModels.distributesAcceptedRunsEvenlyAcross');
    case 'weighted':
      return i18nT('desktop.settingsModels.distributesRunsSmoothlyAccordingTo');
    case 'headroom':
      return i18nT('desktop.settingsModels.picksTheAvailableSourceWith');
    case 'drain':
      return i18nT('desktop.settingsModels.staysOnTheCurrentSource');
    default:
      return '';
  }
}
