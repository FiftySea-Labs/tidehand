import { tMobile, type MobileLanguage } from '../../i18n';

/**
 * Policy engine for domestic non-GMS Android foreground keepalive service.
 * Pure TypeScript so Node unit tests verify every decision path cleanly.
 */
export type NonGmsKeepaliveMode = 'auto' | 'always' | 'off';

export const NON_GMS_KEEPALIVE_STORAGE_KEY = 'tidehand.mobile.nonGmsKeepalive.v1';

export function normalizeKeepaliveMode(raw: unknown): NonGmsKeepaliveMode {
  if (raw === 'always' || raw === 'off' || raw === 'auto') return raw;
  return 'auto';
}

export function shouldRunNonGmsKeepalive(params: {
  platform: 'ios' | 'android' | 'web';
  gmsAvailable: boolean;
  mode: NonGmsKeepaliveMode;
  hasPairedHosts: boolean;
}): boolean {
  if (params.platform !== 'android') return false;
  if (!params.hasPairedHosts) return false;
  if (params.mode === 'off') return false;
  if (params.mode === 'always') return true;
  // Auto mode activates strictly on non-GMS devices where FCM is unavailable.
  return !params.gmsAvailable;
}

export function formatKeepaliveNotificationCopy(
  language: MobileLanguage,
  activeHostName: string | undefined,
  onlineHostCount: number,
): { title: string; body: string } {
  const host = activeHostName?.trim() || 'Mac';
  return {
    title: tMobile(language, 'mobile.keepalive.title'),
    body:
      onlineHostCount > 0
        ? tMobile(language, 'mobile.keepalive.connectedBody', { host })
        : tMobile(language, 'mobile.keepalive.reconnectingBody', { host }),
  };
}
