import type { DesktopTranslate } from '@tidehand/i18n/desktop';
import { routeStrategy } from '../../../shared/model-routing';

export function strategyLabel(strategy: string, t: DesktopTranslate): string {
  const key = routeStrategy(strategy) ?? strategy;
  switch (key) {
    case 'expiring':
      return t('domain.appearance.auto');
    case 'order':
    case 'configured_order':
      return t('desktop.settingsModels.byOrder');
    case 'cheapest':
      return t('desktop.settingsModels.lowestCost');
    case 'rotate':
      return t('desktop.settingsModels.roundRobin');
    case 'weighted':
      return t('desktop.settingsModels.weighted');
    case 'headroom':
      return t('desktop.settingsModels.mostRemaining');
    case 'drain':
      return t('desktop.settingsModels.useUntilExhausted');
    case 'quota_unavailable':
      return t('desktop.settingsModels.quotaUnavailableConfiguredOrder');
    case 'price_unavailable':
      return t('desktop.settingsModels.pricesUnavailableConfiguredOrder');
    case 'continuity':
      return t('desktop.settingsModels.continueOnTheCurrentSource');
    default:
      return strategy;
  }
}

export function strategyDescription(strategy: string, t: DesktopTranslate): string {
  const key = routeStrategy(strategy) ?? strategy;
  switch (key) {
    case 'expiring':
      return t('desktop.settingsModels.prioritizesSubscriptionQuotaThatResets');
    case 'order':
    case 'configured_order':
      return t('desktop.settingsModels.alwaysPicksTheFirstAvailable');
    case 'cheapest':
      return t('desktop.settingsModels.picksTheSourceWithThe');
    case 'rotate':
      return t('desktop.settingsModels.distributesAcceptedRunsEvenlyAcross');
    case 'weighted':
      return t('desktop.settingsModels.distributesRunsSmoothlyAccordingTo');
    case 'headroom':
      return t('desktop.settingsModels.picksTheAvailableSourceWith');
    case 'drain':
      return t('desktop.settingsModels.staysOnTheCurrentSource');
    default:
      return '';
  }
}
