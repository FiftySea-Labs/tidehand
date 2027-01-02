import { onCleanup, Show } from 'solid-js';
import { resolveRailIconOpticalScale } from '../../app/activity-rail-config';
import { createHostQuery } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { type RailTooltipContent, useRailTooltip } from '../../ui/RailTooltip';
import { isSidebarUpdateBadgeVisible, resolveTargetUpdateVersion } from './format';
import type { UpdateStateData } from './types';
import { openUpdateDialog } from './update-dialog-store';

/**
 * Calm bare-at-rest update badge inside the primary Activity Rail or legacy footer.
 * Hidden when no actionable update exists or the user skipped the offered version.
 */
export function SidebarUpdateBadge(props: { desktop: boolean; variant?: 'pill' | 'rail' }) {
  const { t } = usePreferences();
  const railTip = useRailTooltip();
  const tooltipKey = 'rail-updates';
  onCleanup(() => {
    if (railTip?.activeKey() === tooltipKey) railTip.dismiss(true);
  });
  const updates = createHostQuery<UpdateStateData>('updates.getState', () => (props.desktop ? {} : undefined), true);

  const visible = () => isSidebarUpdateBadgeVisible(updates.data());

  const label = () => {
    const state = updates.data();
    if (!state) return '';
    if (state.pendingRestart?.phase === 'draining') {
      return t('desktop.settingsGeneral.updateBadgeWaiting');
    }
    if (state.status === 'downloaded') {
      return t('desktop.settingsGeneral.updateBadgeRestart');
    }
    if (state.status === 'downloading' || state.status === 'superseding') {
      const pct = state.downloadProgress ? Math.round(state.downloadProgress.percent) : 0;
      return pct > 0
        ? t('desktop.settingsGeneral.updateBadgeDownloadingPct', { pct })
        : t('desktop.settingsGeneral.updateBadgeDownloading');
    }
    if (state.status === 'paused') {
      const pct = state.downloadProgress ? Math.round(state.downloadProgress.percent) : 0;
      return pct > 0
        ? t('desktop.settingsGeneral.updateBadgePausedPct', { pct })
        : t('desktop.settingsGeneral.updateBadgePaused');
    }
    if (state.status === 'installing') {
      return t('desktop.settingsGeneral.updateBadgeInstalling');
    }
    return t('desktop.settingsGeneral.updateBadgeAvailable');
  };

  const dotClass = () => {
    const state = updates.data();
    if (!state) return 'sidebar-update-dot';
    if (state.pendingRestart?.phase === 'draining' || state.status === 'paused')
      return 'sidebar-update-dot is-draining';
    if (state.status === 'downloaded') return 'sidebar-update-dot is-ready';
    return 'sidebar-update-dot';
  };

  const tooltip = () => {
    const state = updates.data();
    const version = state ? resolveTargetUpdateVersion(state) : undefined;
    return version
      ? t('desktop.settingsGeneral.versionAvailable', { version })
      : t('desktop.settingsGeneral.softwareUpdates');
  };

  const railTooltipContent = (): RailTooltipContent => ({
    label: label(),
    meta: tooltip(),
  });

  return (
    <Show when={props.desktop && visible()}>
      <Show
        when={props.variant === 'rail'}
        fallback={
          <button
            type="button"
            class="sidebar-update-pill"
            data-testid="sidebar-update-badge"
            title={tooltip()}
            aria-label={tooltip()}
            onClick={() => openUpdateDialog('update')}
          >
            <span class={dotClass()} aria-hidden="true" />
            <span class="sidebar-update-pill-label">{label()}</span>
          </button>
        }
      >
        <button
          type="button"
          class="rail-item rail-update-btn"
          data-testid="sidebar-update-badge"
          data-rail-focusable="true"
          title={railTip ? undefined : `${label()} · ${tooltip()}`}
          aria-label={`${label()} · ${tooltip()}`}
          aria-describedby={railTip?.activeKey() === tooltipKey ? railTip.tooltipId : undefined}
          onPointerEnter={(event) =>
            railTip?.onTriggerPointerEnter(tooltipKey, event.currentTarget, railTooltipContent, event)
          }
          onPointerLeave={() => railTip?.onTriggerPointerLeave(tooltipKey)}
          onPointerDown={() => railTip?.onTriggerPointerDown()}
          onFocus={(event) => railTip?.onTriggerFocus(tooltipKey, event.currentTarget, railTooltipContent)}
          onBlur={() => railTip?.onTriggerBlur(tooltipKey)}
          onClick={() => openUpdateDialog('update')}
        >
          <span class="rail-item-glyph" aria-hidden="true">
            <span
              class="rail-item-glyph-scale"
              style={{ '--rail-glyph-scale': String(resolveRailIconOpticalScale('download')) }}
            >
              <Icon name="download" size="xl" />
            </span>
          </span>
          <span class={[dotClass(), 'rail-update-dot']} aria-hidden="true" />
        </button>
      </Show>
    </Show>
  );
}
