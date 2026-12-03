/**
 * First-run non-blocking slim privacy notice pill for official TideHand builds.
 *
 * Visibility invariants:
 * - Completely hidden on community open-source builds (`!anyConfigured`) and when
 *   `DO_NOT_TRACK=1` / `TIDEHAND_TELEMETRY_DISABLED=1` (`envDisabled`).
 * - Shown once until dismissed via "Got it" or "Settings", which persists
 *   `noticeAcknowledged: true`.
 */

import { createSignal, Show } from 'solid-js';
import type { TelemetryPublicState } from '../../../shared/telemetry';
import { createHostQuery, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import './diagnostics.css';

export function TelemetryNoticePill(props: { desktop?: boolean; onOpenSettings: () => void }) {
  const { t } = usePreferences();
  const [dismissedLocally, setDismissedLocally] = createSignal(false);
  const telemetryQuery = createHostQuery<TelemetryPublicState>(
    'telemetry.getState',
    () => (props.desktop ? {} : undefined),
    false,
  );

  const previewNoticeMode =
    typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('previewTelemetryNotice') : null;

  const activeState = () => {
    if (props.desktop) return telemetryQuery.data();
    if (previewNoticeMode === 'non-eea' || previewNoticeMode === 'eea') {
      return {
        configured: true,
        sentryConfigured: true,
        anyConfigured: true,
        envDisabled: false,
        regionRestricted: previewNoticeMode === 'eea',
        diagnosticsEnabled: previewNoticeMode === 'non-eea',
        diagnosticsCustomized: false,
        crashReportsEnabled: false,
        crashReportsCustomized: false,
        noticeAcknowledged: false,
        installIdPreview: 'a4f2c910…',
        recentDispatched: [],
      } satisfies TelemetryPublicState;
    }
    return undefined;
  };

  const visible = () => {
    if (dismissedLocally()) return false;
    const state = activeState();
    if (!state) return false;
    return state.anyConfigured && !state.envDisabled && !state.noticeAcknowledged;
  };

  function acknowledge() {
    setDismissedLocally(true);
    if (props.desktop) {
      void invoke('telemetry.updatePreferences', { noticeAcknowledged: true }).catch(() => {});
    }
  }

  function handleOpenSettings() {
    acknowledge();
    props.onOpenSettings();
  }

  return (
    <Show when={visible()}>
      <div class="telemetry-notice-dock" role="region" aria-label={t('desktop.usage.privacyDiagnosticsSharing')}>
        <div class="telemetry-notice-pill">
          <span class="telemetry-notice-copy">
            {activeState()?.regionRestricted
              ? t('desktop.usage.telemetryNoticeEea')
              : t('desktop.usage.telemetryNoticeNonEea')}
          </span>
          <div class="telemetry-notice-actions">
            <button type="button" class="telemetry-notice-link" onClick={handleOpenSettings}>
              {t('desktop.usage.telemetryNoticeSettings')}
            </button>
            <button type="button" class="telemetry-notice-dismiss" onClick={acknowledge}>
              {t('desktop.usage.telemetryNoticeGotIt')}
            </button>
          </div>
        </div>
      </div>
    </Show>
  );
}
