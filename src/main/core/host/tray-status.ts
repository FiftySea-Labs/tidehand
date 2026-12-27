import { resolveLocale } from '@tidehand/i18n';
import type { Store } from '../../../shared/host';
import { buildOverlayStatusProjection } from '../overlay-status';

export interface HostTrayStatusParams {
  store: Store;
  language: string;
  activeRunCount: number;
  scheduleRunning: boolean;
  lanDeviceIds: readonly string[];
  relayDeviceIds: readonly string[];
  downloadedUpdateVersion?: string;
  usageSummary: {
    todayTokens: number;
    todayApiCostUsd: number;
    lowestQuotaRemainingPercent?: number;
  };
}

/**
 * Projects the combined overlay, active-run, remote connection, and usage
 * metrics rendered in the desktop menu-bar / system-tray status popover.
 */
export function buildHostTrayStatus(params: HostTrayStatusParams) {
  const connected = new Set<string>([...params.lanDeviceIds, ...params.relayDeviceIds]);
  const overlay = buildOverlayStatusProjection(params.store, { locale: resolveLocale(params.language) });
  const { todayTokens, todayApiCostUsd, lowestQuotaRemainingPercent } = params.usageSummary;
  return {
    ...overlay,
    activeRunCount: params.activeRunCount,
    scheduleRunning: params.scheduleRunning,
    remoteConnectedCount: connected.size,
    todayTokens,
    todayApiCostUsd,
    ...(lowestQuotaRemainingPercent !== undefined ? { lowestQuotaRemainingPercent } : {}),
    ...(params.downloadedUpdateVersion ? { downloadedUpdateVersion: params.downloadedUpdateVersion } : {}),
  };
}
