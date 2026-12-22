import { createSignal, For, Show } from 'solid-js';
import { usePreferences } from '../../../i18n/preferences';
import { Action } from '../../../ui/components';
import { timestamp } from '../../../ui/live';
import type { RemoteAuditRow } from './types';

export function RemoteAuditSection(props: { rows: RemoteAuditRow[]; locale: string }) {
  const { t } = usePreferences();
  const [showAuditLog, setShowAuditLog] = createSignal(false);

  return (
    <section class="remote-section" data-setting-target="remote.audit">
      <div class="remote-section-head">
        <h3>{t('desktop.settingsRemote.remoteActivityLog')}</h3>
        <Action onClick={() => setShowAuditLog((v) => !v)}>
          {showAuditLog() ? t('desktop.settingsRemote.hide') : t('desktop.settingsRemote.viewLog')}
        </Action>
      </div>
      <Show when={showAuditLog()}>
        <Show
          when={props.rows.length > 0}
          fallback={<p class="muted remote-device-meta">{t('desktop.settingsRemote.noRemoteActivityRecordedYet')}</p>}
        >
          <ul class="live-rows">
            <For each={props.rows}>
              {(row) => (
                <li class="live-row remote-audit-row">
                  <div class="remote-device-main">
                    <div class="remote-device-title">
                      <span class={row.outcome === 'ok' ? 'status-dot active' : 'status-dot warn'} />
                      <strong>{row.deviceName}</strong>
                      <span
                        class={
                          row.outcome === 'denied' ||
                          row.event === 'privilege.elevated' ||
                          row.event === 'acl.high_risk_granted'
                            ? 'status-chip warn'
                            : 'status-chip'
                        }
                      >
                        {row.event === 'privilege.elevated'
                          ? t('desktop.settingsRemote.auditPrivilegeElevated')
                          : row.event === 'acl.high_risk_granted'
                            ? t('desktop.settingsRemote.auditHighRiskGranted')
                            : row.event}
                      </span>
                    </div>
                    <p class="muted remote-device-meta">{row.summary}</p>
                  </div>
                  <span class="muted remote-audit-time">{timestamp(row.ts, props.locale)}</span>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </Show>
    </section>
  );
}
