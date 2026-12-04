import type { JSX } from '@solidjs/web';
import { createEffect, Errored, Show } from 'solid-js';
import { desktopBridge, invoke } from '../app/host';
import { go } from '../app/navigation';
import { usePreferences } from '../i18n/preferences';
import { createRendererLogger } from '../lib/logger';
import { Action } from './components';
import { Icon } from './icons';

const log = createRendererLogger('section-error-boundary');

function reportSectionError(scope: string, err: unknown): void {
  const error = err instanceof Error ? err : new Error(String(err ?? 'Unknown section error'));
  log.error(`Scoped render error in ${scope}`, error, { errRef: `renderer/SECTION_BOUNDARY:${scope}` });
  if (desktopBridge()) {
    void invoke('telemetry.reportRendererCrash', {
      name: error.name,
      message: error.message,
      stack: error.stack,
      mechanism: `renderer.section_boundary.${scope}`,
      errRef: `renderer/SECTION_BOUNDARY:${scope}`,
    }).catch(() => {});
  }
}

const reportedErrorObjects = new WeakSet<object>();

function reportSectionErrorOnce(scope: string, err: unknown): void {
  if (err && typeof err === 'object') {
    if (reportedErrorObjects.has(err)) return;
    reportedErrorObjects.add(err);
  }
  reportSectionError(scope, err);
}

/**
 * Scoped SolidJS 2.0 `<Errored>` boundary that isolates failures in Settings
 * subpages or modal overlays so active workspace conversations stay intact.
 */
export function SectionErrorBoundary(props: {
  scope: string;
  onFallbackClose?: () => void;
  showOverviewLink?: boolean;
  children: JSX.Element;
}) {
  const { t } = usePreferences();

  return (
    <Errored
      fallback={(err, reset) => {
        let lastReportedMessage: string | undefined;
        createEffect(
          () => err(),
          (current) => {
            if (current && typeof current === 'object') {
              reportSectionErrorOnce(props.scope, current);
              return;
            }
            const key = String(current ?? '');
            if (key === lastReportedMessage) return;
            lastReportedMessage = key;
            reportSectionError(props.scope, current);
          },
        );
        return (
          <div class="section-error-card" role="alert">
            <div class="section-error-head">
              <span class="section-error-icon" aria-hidden="true">
                <Icon name="alertCircle" size="md" />
              </span>
              <div class="section-error-copy">
                <strong>{t('desktop.settingsBoundary.title')}</strong>
                <p class="muted">{t('desktop.settingsBoundary.description')}</p>
              </div>
            </div>
            <div class="section-error-actions">
              <Action primary onClick={() => reset()}>
                {t('desktop.settingsBoundary.retry')}
              </Action>
              <Show when={props.showOverviewLink}>
                <Action
                  onClick={() => {
                    reset();
                    go('settings/overview');
                  }}
                >
                  {t('desktop.settingsBoundary.backOverview')}
                </Action>
              </Show>
              <Show when={props.onFallbackClose}>
                <Action onClick={() => props.onFallbackClose?.()}>{t('common.action.close')}</Action>
              </Show>
              <Action
                onClick={() => {
                  reset();
                  go('settings/diagnostics');
                }}
              >
                {t('desktop.settingsBoundary.openDiagnostics')}
              </Action>
            </div>
          </div>
        );
      }}
    >
      {props.children}
    </Errored>
  );
}
