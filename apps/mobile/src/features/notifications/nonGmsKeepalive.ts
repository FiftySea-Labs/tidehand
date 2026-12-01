import type { MobileLanguage } from '../../i18n';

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
  if (language === 'zh-CN') {
    return {
      title: '搭把手 · 后台加密连接运行中',
      body:
        onlineHostCount > 0
          ? `已连接 ${host}，无 GMS 模式下保持审批与结果通知`
          : `正在保持与 ${host} 的后台重连`,
    };
  }
  return {
    title: 'TideHand · Encrypted link active',
    body:
      onlineHostCount > 0
        ? `Connected to ${host} for instant approval & run alerts`
        : `Maintaining background reconnect to ${host}`,
  };
}
