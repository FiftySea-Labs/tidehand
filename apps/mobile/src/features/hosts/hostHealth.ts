import { tMobile, type MobileLanguage } from '../../i18n';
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
    parts.push(tMobile(language, 'mobile.pair.running', { activeRunCount: summary.activeRunCount }));
  }
  if (typeof summary.onlineDeviceCount === 'number' && summary.onlineDeviceCount > 0) {
    parts.push(tMobile(language, 'mobile.pair.connected', { onlineDeviceCount: summary.onlineDeviceCount }));
  }
  if (typeof summary.uptimeSec === 'number' && summary.uptimeSec >= 60) {
    const hours = Math.floor(summary.uptimeSec / 3600);
    const mins = Math.floor((summary.uptimeSec % 3600) / 60);
    const up = hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;
    parts.push(tMobile(language, 'mobile.pair.up', { up }));
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}
