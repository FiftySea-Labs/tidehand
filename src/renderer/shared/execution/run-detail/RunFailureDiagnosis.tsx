import { formatToolDenialSummary, formatToolLoopSummary, type HostErrorDetails } from '@tidehand/i18n';
import { createEffect, createMemo, createSignal, Show } from 'solid-js';
import type { Run } from '../../../../shared/host';
import { href } from '../../../app/navigation';
import { useI18n } from '../../../i18n/preferences';
import { Icon } from '../../../ui/icons';
import { SwitchOfferBanner } from '../../../features/operations/SwitchOfferBanner';
import type { FailedStepAnchor } from './run-detail-utils';

function isModelErrorCode(code: string | undefined): boolean {
  if (!code) return false;
  return (
    (code.startsWith('MODEL_RUNTIME_') && code !== 'MODEL_RUNTIME_CANCELLED') ||
    code === 'MODEL_NO_ELIGIBLE_CANDIDATE' ||
    code === 'MODEL_SELECTION_REQUIRED' ||
    code === 'MODEL_TOOLS_UNVERIFIED' ||
    code === 'MODEL_AUTH_REQUIRED' ||
    code === 'MODEL_AUTH_FAILED' ||
    code === 'MODEL_CONNECTION_DISABLED' ||
    code === 'MODEL_DISABLED'
  );
}

/**
 * Structured failure diagnosis banner for failed, interrupted, or cancelled runs.
 * Presents human-readable error messaging first, links directly to the failing step
 * and correlated error logs, embeds one-time route switch offers, and keeps raw
 * diagnostic traces collapsed behind an expandable disclosure.
 */
export function RunFailureDiagnosis(props: {
  run: Run;
  failedStep?: FailedStepAnchor;
  logCount: number;
  errorLogCount: number;
  showModelSettings?: boolean;
  onLocateFailedStep?: (key: string) => void;
  onViewErrorLogs?: () => void;
  onSwitched?: (runId: string) => void;
}) {
  const { t, formatError } = useI18n();
  const [copiedRef, setCopiedRef] = createSignal(false);
  const [rawOpen, setRawOpen] = createSignal(false);
  const runId = createMemo(() => props.run.id);

  createEffect(runId, (nextRunId, prevRunId) => {
    if (nextRunId === prevRunId) return;
    setCopiedRef(false);
    setRawOpen(false);
  });

  const formatted = () => formatError(props.run.error, props.run.errorDetail as HostErrorDetails | undefined);

  const rawDiagnosticText = () => {
    const d = props.run.errorDetail;
    const toolLoopSummary = formatToolLoopSummary(d?.toolLoop);
    const toolDenialSummary = formatToolDenialSummary(d?.toolDenial);
    const parts = [
      props.run.error ? `Code: ${props.run.error}` : undefined,
      d?.reason && d.reason !== props.run.error ? `Reason: ${d.reason}` : undefined,
      toolLoopSummary ? `Tool Loop: ${toolLoopSummary}` : undefined,
      toolDenialSummary ? `Tool Denial: ${toolDenialSummary}` : undefined,
      d?.errRef ? `Error Ref: ${d.errRef}` : undefined,
      d?.protocolCode !== undefined ? `Protocol Code: ${d.protocolCode}` : undefined,
      d?.protocolMessage ? `Message: ${d.protocolMessage}` : undefined,
      d?.field ? `Field: ${d.field}` : undefined,
      d?.stderrTail?.length ? `Stderr:\n${d.stderrTail.join('\n')}` : undefined,
    ].filter(Boolean);
    return parts.join('\n');
  };

  async function copyRef() {
    const value = props.run.errorDetail?.errRef ?? props.run.error;
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedRef(true);
      setTimeout(() => setCopiedRef(false), 1500);
    } catch {
      // Clipboard may be unavailable without window focus.
    }
  }

  return (
    <Show when={props.run.error || props.run.errorDetail?.protocolMessage}>
      <section class="run-diag-banner" role="alert">
        <div class="run-diag-top">
          <div class="run-diag-copy">
            <strong class="run-diag-headline">{formatted().message}</strong>
            <Show
              when={
                props.run.errorDetail?.protocolMessage && props.run.errorDetail.protocolMessage !== formatted().message
              }
            >
              <p class="run-diag-sub">{props.run.errorDetail!.protocolMessage}</p>
            </Show>
          </div>
          <Show when={props.run.errorDetail?.errRef || props.run.error}>
            <button type="button" class="run-err-ref" onClick={() => void copyRef()} title={t('errors.ui.copyRef')}>
              {copiedRef() ? t('common.action.copied') : (props.run.errorDetail?.errRef ?? props.run.error)}
            </button>
          </Show>
        </div>

        <div class="run-diag-actions">
          <Show when={props.failedStep}>
            {(anchor) => (
              <Show when={props.onLocateFailedStep}>
                <button type="button" class="run-locate-chip" onClick={() => props.onLocateFailedStep?.(anchor().key)}>
                  <Icon name="down" />
                  <span>{t('desktop.operations.locateFailedStep', { step: anchor().label })}</span>
                </button>
              </Show>
            )}
          </Show>

          <Show when={props.showModelSettings !== false && isModelErrorCode(props.run.error)}>
            <a class="run-diag-pill-link" href={href('settings/models')}>
              <span>{t('desktop.operations.openModelSettings')}</span>
              <Icon name="next" />
            </a>
          </Show>

          <Show when={rawDiagnosticText()}>
            <button
              type="button"
              class="run-diag-text-btn"
              aria-expanded={rawOpen() ? 'true' : 'false'}
              onClick={() => setRawOpen((v) => !v)}
            >
              <span>{t('desktop.operations.diagnosticDetails')}</span>
              <Icon name={rawOpen() ? 'up' : 'down'} />
            </button>
          </Show>

          <Show when={props.logCount > 0 && props.onViewErrorLogs}>
            <button
              type="button"
              class="run-diag-text-btn run-diag-logs-link"
              onClick={() => props.onViewErrorLogs?.()}
            >
              <span>
                {props.errorLogCount > 0
                  ? t('desktop.operations.viewCorrelatedLogsWithErrors', {
                      total: props.logCount,
                      errors: props.errorLogCount,
                    })
                  : t('desktop.operations.viewCorrelatedLogs', { total: props.logCount })}
              </span>
            </button>
          </Show>
        </div>

        <Show when={rawOpen() && rawDiagnosticText()}>
          <pre class="run-code-mini run-diag-raw">{rawDiagnosticText()}</pre>
        </Show>

        <SwitchOfferBanner run={props.run} onSwitched={props.onSwitched} />
      </section>
    </Show>
  );
}
