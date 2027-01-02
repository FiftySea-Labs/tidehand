import type { DesktopTranslate } from '@tidehand/i18n/desktop';
import type { UpdateStateData } from './types';

export function formatUpdateBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatUpdateSpeed(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '';
  if (bytesPerSecond < 1024) return `${Math.round(bytesPerSecond)} B/s`;
  if (bytesPerSecond < 1024 * 1024) return `${(bytesPerSecond / 1024).toFixed(0)} KB/s`;
  return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`;
}

export function formatUpdateEta(remainingBytes: number, bytesPerSecond: number): string {
  if (!Number.isFinite(remainingBytes) || remainingBytes <= 0) return '';
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '';
  const seconds = Math.ceil(remainingBytes / bytesPerSecond);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remSec = seconds % 60;
  if (minutes < 60) return remSec > 0 ? `${minutes}m ${remSec}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMin = minutes % 60;
  return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`;
}

export function resolveTargetUpdateVersion(state: UpdateStateData): string | undefined {
  return state.downloadedRelease?.version ?? state.availableRelease?.version ?? state.pendingRestart?.targetVersion;
}

/**
 * Determines whether the calm sidebar footer update badge should surface.
 * Stays invisible at rest (`idle`, `checking`, `up_to_date`, `unsupported`, `error`)
 * and respects `skippedVersion` until a newer version is offered.
 */
export function isSidebarUpdateBadgeVisible(state: UpdateStateData | undefined): boolean {
  if (!state) return false;
  if (state.pendingRestart) return true;
  if (state.status === 'downloading' || state.status === 'superseding' || state.status === 'installing') {
    return true;
  }
  if (state.status !== 'available' && state.status !== 'downloaded' && state.status !== 'paused') {
    return false;
  }
  const version = resolveTargetUpdateVersion(state);
  if (version && state.skippedVersion && version === state.skippedVersion) {
    return false;
  }
  return true;
}

export function formatUpdateBlockerSummary(
  t: DesktopTranslate,
  state: Pick<
    UpdateStateData,
    | 'activeRunCount'
    | 'activeFileTransferCount'
    | 'activeRuntimeDownloadCount'
    | 'activeTerminalCount'
    | 'browserTakeoverActive'
    | 'blockerReasons'
  >,
  overrideReasons?: readonly string[],
): string {
  const reasons = overrideReasons ?? state.blockerReasons;
  const parts: string[] = [];
  if (state.activeRunCount > 0 || reasons.includes('active_runs')) {
    parts.push(t('desktop.settingsGeneral.activeRunS', { activeRunCount: Math.max(1, state.activeRunCount) }));
  }
  if (state.activeFileTransferCount > 0 || reasons.includes('active_file_transfers')) {
    parts.push(t('desktop.settingsGeneral.activeMobileFileTransfer'));
  }
  if (state.activeRuntimeDownloadCount > 0 || reasons.includes('runtime_download')) {
    parts.push(t('desktop.settingsGeneral.modelRuntimeDownload'));
  }
  if ((state.activeTerminalCount ?? 0) > 0 || reasons.includes('active_terminals')) {
    parts.push(t('desktop.settingsGeneral.activeTerminalSession'));
  }
  if (state.browserTakeoverActive || reasons.includes('browser_takeover')) {
    parts.push(t('desktop.settingsGeneral.activeBrowserTakeover'));
  }
  return parts.length > 0 ? parts.join(' · ') : t('desktop.settingsGeneral.activeBackgroundWork');
}
