import {
  formatOverviewCost,
  formatOverviewTokens,
  type RemoteSettingsOverviewSnapshot,
} from '@tidehand/remote-protocol';
import { tMobile, translateMobile, type MobileLanguage } from '../../i18n';
import type { MobileAppearanceMode, MobileThemePresetId } from '../../theme/tokens';
import type { AppLockTimeoutPreset } from '../security/appLock';
import type { MobileChannelSummary } from '../bots/controlAndInsightsStore';
import { resolveMobileWeixinStatus } from '../bots/controlAndInsightsStore';

/**
 * Canonical mobile settings section identifiers shared across phone routes (`/settings/<id>`)
 * and iPad split-view detail selection.
 */
export type MobileSettingsSectionId =
  | 'host'
  | 'usage'
  | 'capabilities'
  | 'appearance'
  | 'notifications'
  | 'app-lock'
  | 'device-capabilities'
  | 'privacy'
  | 'updates'
  | 'diagnostics';

const PRESET_LABEL_KEYS: Record<
  MobileThemePresetId,
  | 'domain.appearance.preset.stone'
  | 'domain.appearance.preset.paper'
  | 'domain.appearance.preset.slate'
  | 'domain.appearance.preset.sage'
  | 'domain.appearance.preset.highContrast'
> = {
  stone: 'domain.appearance.preset.stone',
  paper: 'domain.appearance.preset.paper',
  slate: 'domain.appearance.preset.slate',
  sage: 'domain.appearance.preset.sage',
  'high-contrast': 'domain.appearance.preset.highContrast',
};

export function resolveDefaultSettingsSection(hasActiveHost: boolean): MobileSettingsSectionId {
  return hasActiveHost ? 'host' : 'appearance';
}

/**
 * Computes the left master pane width for iPad split-view Settings so primary
 * row labels (`Usage & Quotas`, `Appearance`, `Device Capabilities`, etc.)
 * stay legible beside right-aligned live summaries on medium and large iPads.
 *
 * Note: `containerWidth` represents the available pane width after deducting
 * the 68pt tablet navigation rail (e.g., `useAdaptiveLayout().width`).
 */
export function resolveSettingsSplitMasterWidth(containerWidth: number): number {
  if (containerWidth >= 1024) return 352;
  if (containerWidth >= 900) return 328;
  return 308;
}

export function formatAppearanceSummary(
  language: MobileLanguage,
  mode: MobileAppearanceMode,
  presetId: MobileThemePresetId,
): string {
  const modeLabel =
    mode === 'auto'
      ? translateMobile(language, 'settingsModeAuto')
      : mode === 'light'
        ? translateMobile(language, 'settingsModeLight')
        : translateMobile(language, 'settingsModeDark');
  const presetLabel = tMobile(language, PRESET_LABEL_KEYS[presetId]);
  return `${modeLabel} · ${presetLabel}`;
}

export function formatAppLockSummary(language: MobileLanguage, preset: AppLockTimeoutPreset): string {
  if (preset === 'off') return translateMobile(language, 'appLockOff');
  if (preset === 'immediate') return translateMobile(language, 'appLockImmediate');
  if (preset === '1m') return translateMobile(language, 'appLock1m');
  return translateMobile(language, 'appLock5m');
}

export function formatNotificationsSummary(input: {
  language: MobileLanguage;
  pushRegistered: boolean;
  ownerAccess: boolean;
  isOnline: boolean;
  pushLevel: 'needs_me' | 'all' | 'off';
  quietHoursEnabled: boolean;
}): string {
  const { language, pushRegistered, ownerAccess, isOnline, pushLevel, quietHoursEnabled } = input;
  if (ownerAccess && isOnline) {
    const levelLabel =
      pushLevel === 'needs_me'
        ? tMobile(language, 'mobile.settings.needsMe')
        : pushLevel === 'all'
          ? tMobile(language, 'mobile.inbox.all')
          : tMobile(language, 'common.state.off');
    if (quietHoursEnabled && pushLevel !== 'off') {
      return `${levelLabel} · ${tMobile(language, 'mobile.settings.quietHoursSuffix')}`;
    }
    return levelLabel;
  }
  return pushRegistered ? tMobile(language, 'mobile.settings.on') : tMobile(language, 'mobile.settings.off');
}

export function formatDeviceCapabilitiesSummary(
  language: MobileLanguage,
  locationEnabled: boolean,
  screenshotQuickAttachEnabled: boolean,
): string {
  return tMobile(language, 'mobile.settings.deviceCapsSummary', {
    location: tMobile(language, locationEnabled ? 'mobile.settings.shortOn' : 'mobile.settings.shortOff'),
    screenshot: tMobile(
      language,
      screenshotQuickAttachEnabled ? 'mobile.settings.shortOn' : 'mobile.settings.shortOff',
    ),
  });
}

export function formatPrivacySummary(input: {
  language: MobileLanguage;
  diagnosticsConfigured: boolean;
  diagnosticsEnabled: boolean;
  sentryConfigured: boolean;
  crashReportsEnabled: boolean;
}): string {
  const states: boolean[] = [];
  if (input.diagnosticsConfigured) states.push(input.diagnosticsEnabled);
  if (input.sentryConfigured) states.push(input.crashReportsEnabled);
  if (states.length === 0) return tMobile(input.language, 'mobile.settings.privacyAllOff');
  const onCount = states.filter(Boolean).length;
  if (onCount === 0) return tMobile(input.language, 'mobile.settings.privacyAllOff');
  if (onCount === states.length) return tMobile(input.language, 'mobile.settings.privacyAllOn');
  return tMobile(input.language, 'mobile.settings.privacyPartial');
}

export function formatUsageRowSummary(snapshot: RemoteSettingsOverviewSnapshot | null | undefined): string | null {
  if (!snapshot?.usage7d) return null;
  const tokens = formatOverviewTokens(snapshot.usage7d.totalTokens);
  const cost = formatOverviewCost(snapshot.usage7d.apiCostUsd, snapshot.usage7d.currency);
  return `${tokens} · ${cost}`;
}

export function formatCapabilitiesRowSummary(
  language: MobileLanguage,
  snapshot: RemoteSettingsOverviewSnapshot | null | undefined,
): string | null {
  if (!snapshot) return null;
  return tMobile(language, 'mobile.settings.capsCountSummary', {
    mcp: snapshot.capabilities.connectedMcpCount,
    skills: snapshot.capabilities.enabledSkillsCount,
  });
}

export function formatHostRowSummary(input: {
  language: MobileLanguage;
  roleLabel: string;
  weixinChannels: readonly MobileChannelSummary[];
  overview: RemoteSettingsOverviewSnapshot | null | undefined;
}): { text: string; tone: 'muted' | 'warning' | 'danger' } {
  const { language, roleLabel, weixinChannels, overview } = input;
  const attentionCount = overview?.attention.length ?? 0;
  if (attentionCount > 0) {
    const topSeverity = overview?.attention[0]?.severity;
    return {
      text: tMobile(
        language,
        attentionCount === 1 ? 'mobile.settings.hostNeedsAttentionBadgeOne' : 'mobile.settings.hostNeedsAttentionBadge',
        { count: attentionCount },
      ),
      tone: topSeverity === 'error' ? 'danger' : 'warning',
    };
  }
  if (weixinChannels.length > 0) {
    const statuses = weixinChannels.map((ch) => resolveMobileWeixinStatus(ch));
    const hasAlert = statuses.some((s) => s.tone === 'danger' || s.tone === 'warning');
    if (hasAlert) {
      return {
        text: `${roleLabel} · ${tMobile(language, 'mobile.settings.weixinAlertSummary')}`,
        tone: statuses.some((s) => s.tone === 'danger') ? 'danger' : 'warning',
      };
    }
    if (statuses.some((s) => s.tone === 'success')) {
      return {
        text: `${roleLabel} · ${tMobile(language, 'mobile.settings.weixinOnlineSummary')}`,
        tone: 'muted',
      };
    }
  }
  return { text: roleLabel, tone: 'muted' };
}

export function formatUpdatesRowSummary(input: {
  language: MobileLanguage;
  appVersion: string;
  hasPendingUpdate: boolean;
}): { text: string; hasUpdate: boolean } {
  if (input.hasPendingUpdate) {
    return {
      text: tMobile(input.language, 'mobile.settings.updateAvailableBadge'),
      hasUpdate: true,
    };
  }
  return {
    text: `v${input.appVersion}`,
    hasUpdate: false,
  };
}
