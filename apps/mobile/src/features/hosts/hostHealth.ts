import type { MobileLanguage } from '../../i18n';
import { formatRemoteHostBuild } from '../diagnostics/buildInfo';

export interface HostHealthSummaryLike {
  hostVersion?: string;
  hostCommit?: string;
  activeRunCount: number;
  onlineDeviceCount?: number;
  uptimeSec?: number;
  syncRevision?: number;
  platform?: string;
}

/**
 * Formats a compact, secret-free read-only host health line for the connected
 * Mac card and Host Switcher (M08 / P2-3).
 */
export function formatHostHealthSummary(
  summary: HostHealthSummaryLike | null | undefined,
  language: MobileLanguage,
): string | null {
  if (!summary) return null;
  const parts: string[] = [];
  const buildLabel = formatRemoteHostBuild(summary);
  if (buildLabel) parts.push(buildLabel);
  if (summary.activeRunCount > 0) {
    parts.push(
      language === 'zh-CN' ? `${summary.activeRunCount} 个运行中` : `${summary.activeRunCount} running`,
    );
  }
  if (typeof summary.onlineDeviceCount === 'number' && summary.onlineDeviceCount > 0) {
    parts.push(
      language === 'zh-CN'
        ? `${summary.onlineDeviceCount} 台在线设备`
        : `${summary.onlineDeviceCount} connected`,
    );
  }
  if (typeof summary.uptimeSec === 'number' && summary.uptimeSec >= 60) {
    const hours = Math.floor(summary.uptimeSec / 3600);
    const mins = Math.floor((summary.uptimeSec % 3600) / 60);
    const up = hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;
    parts.push(language === 'zh-CN' ? `已运行 ${up}` : `up ${up}`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}
