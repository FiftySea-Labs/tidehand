import { hasVisibleRunActivity } from '@tidehand/composer-kit';
import { formatToolDenialSummary, formatToolLoopSummary, type HostErrorDetails } from '@tidehand/i18n';
import { deriveMessageTriggerMeta, isRetryRestricted, type DismissedBotReply } from '@tidehand/remote-protocol';
import type { JSX } from '@solidjs/web';
import { createEffect, createMemo, createSignal, Show } from 'solid-js';
import type { Run } from '../../../shared/host';
import { invoke } from '../../app/host';
import { href } from '../../app/navigation';
import { useRemoteContext } from '../../app/remote-context';
import { canConfigureHostModelsForHost } from '../../app/remote-privilege-gates';
import { MessageTriggerAttribution } from '../../features/bots/MessageTriggerAttribution';
import { SwitchOfferBanner } from '../../features/operations/SwitchOfferBanner';
import { useI18n } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { timestamp } from '../../ui/live';
import { resolveDesktopFailedTurnScheduleId } from './failedTurnRecovery';
import { MessageSteps } from './MessageSteps';
import './chat-turn-error-card.css';

export function DismissedReplyRow(props: { reply: DismissedBotReply; retrying?: boolean; onRetry?: () => void }) {
  const { t } = useI18n();
  return (
    <div class="chat-dismissed-reply">
      <span aria-hidden="true">
        <Icon name="alertCircle" size="sm" />
      </span>
      <span>
        {t(props.reply.status === 'interrupted' ? 'errors.turn.replyInterrupted' : 'errors.turn.replyFailed')}
      </span>
      <Show when={props.onRetry && !isRetryRestricted(props.reply.error)}>
        <span aria-hidden="true">·</span>
        <button type="button" disabled={props.retrying} onClick={() => props.onRetry?.()}>
          {t('common.action.retry')}
        </button>
      </Show>
    </div>
  );
}

function isModelConfigErrorCode(code: string | undefined): boolean {
  if (!code) return false;
  return (
    (code.startsWith('MODEL_RUNTIME_') && code !== 'MODEL_RUNTIME_CANCELLED') ||
    code === 'MODEL_NO_ELIGIBLE_CANDIDATE' ||
    code === 'MODEL_SELECTION_REQUIRED' ||
    code === 'MODEL_CONNECTION_MISSING' ||
    code === 'MODEL_NOT_FOUND' ||
    code === 'MODEL_ROUTE_UNAVAILABLE' ||
    code === 'MODEL_EFFORT_UNAVAILABLE' ||
    code === 'MODEL_FAST_UNAVAILABLE' ||
    code === 'MODEL_TOOLS_UNVERIFIED' ||
    code === 'MODEL_AUTH_REQUIRED' ||
    code === 'MODEL_AUTH_FAILED' ||
    code === 'MODEL_CONNECTION_DISABLED' ||
    code === 'MODEL_DISABLED' ||
    code === 'MODEL_QUOTA_EXHAUSTED' ||
    code === 'MODEL_QUOTA_BELOW_RESERVE' ||
    code === 'MODEL_PAYMENT_REQUIRED' ||
    code === 'MODEL_CREDITS_DISABLED' ||
    code === 'MODEL_ACCOUNT_PAUSED'
  );
}

function formatDurationCompact(ms: number | undefined): string | undefined {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return undefined;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Calm inline error card rendered inside the conversation stream when a BOT turn
 * settles as failed or interrupted. Uses neutral surface styling with semantic
 * red reserved strictly for the leading alert icon, keeps primary recovery actions
 * unified inside the card, preserves any pre-failure thinking/tool rail above it,
 * and folds technical diagnostic fields behind an expandable disclosure.
 */
export function ChatTurnErrorCard(props: {
  run: Run;
  retrying?: boolean;
  actorName?: string;
  actorAvatar?: JSX.Element;
  hasSessionModelOverride?: boolean;
  onResetModelAndRetry?: () => void;
  onRetry?: () => void;
  onEditAndResend?: () => void;
  onDismiss?: () => void;
  onSwitched?: (runId: string) => void;
}) {
  const { t, language, formatError } = useI18n();
  const remote = useRemoteContext();
  const [detailsOpen, setDetailsOpen] = createSignal(false);
  const [copiedSummary, setCopiedSummary] = createSignal(false);
  let cardRef: HTMLElement | undefined;

  const runId = createMemo(() => props.run.id);
  let prevRunId: string | undefined = props.run.id;
  createEffect(runId, (id) => {
    if (id === prevRunId) return;
    prevRunId = id;
    setDetailsOpen(false);
    setCopiedSummary(false);
  });

  const scheduleId = () => resolveDesktopFailedTurnScheduleId(props.run);
  const isScheduleTurn = () =>
    Boolean(scheduleId()) || props.run.request.trigger === 'schedule' || props.run.request.trigger === 'schedule_trial';
  const failedTrigger = createMemo(() => deriveMessageTriggerMeta(props.run.request));
  const failedTimestampMs = () => props.run.startedAt ?? props.run.createdAt ?? props.run.endedAt;
  const formatted = () =>
    formatError(props.run.error, props.run.errorDetail as HostErrorDetails | undefined, {
      actionMode: isScheduleTurn() ? 'schedule' : 'retry',
    });
  const errorCode = () => props.run.error ?? '';
  const osPermission = () => props.run.errorDetail?.osPermission;
  const isOsPermissionError = () => Boolean(osPermission() || errorCode() === 'OS_PERMISSION_REQUIRED');
  const isModelConfigError = () => isModelConfigErrorCode(errorCode());
  const canOpenModelSettings = () => isModelConfigError() && canConfigureHostModelsForHost(remote.activeHost());
  const showResetModelAndRetry = () =>
    Boolean(
      props.hasSessionModelOverride && props.onResetModelAndRetry && isModelConfigError() && isRetryableTrigger(),
    );
  const isRetryableTrigger = () =>
    props.run.request.trigger === 'bot_message' || props.run.request.trigger === 'group_message';
  const showRetryAction = () => Boolean(props.onRetry && !isRetryRestricted(errorCode()) && isRetryableTrigger());
  const showEditAndResendAction = () => Boolean(props.onEditAndResend && isRetryableTrigger());

  const titleText = () =>
    props.run.status === 'interrupted' ? t('errors.turn.interruptedTitle') : t('errors.turn.title');

  const hasPriorActivity = () =>
    hasVisibleRunActivity({
      reasoning: props.run.reasoning,
      steps: props.run.steps,
      stepNotes: props.run.stepNotes,
    });

  const modelSummary = () => {
    const m = props.run.actualModel;
    if (!m) return undefined;
    const parts = [m.connectionName, m.modelId].filter(Boolean).join(' · ');
    const harness = m.harness ? ` (${m.harness})` : '';
    const dur = formatDurationCompact(props.run.timing?.durationMs);
    const base = `${parts}${harness}`.trim();
    if (!base) return dur;
    return dur ? `${base} · ${dur}` : base;
  };

  const errRef = () => props.run.errorDetail?.errRef;

  const diagnosticLines = () => {
    const d = props.run.errorDetail;
    const lines: string[] = [];
    const model = modelSummary();
    if (model) lines.push(`${t('errors.turn.modelLabel')}: ${model}`);
    const ref = errRef();
    const code = errorCode();
    const codeDisplay =
      ref && code && ref.includes(code)
        ? ref
        : [code || undefined, ref ? `ref: ${ref}` : undefined].filter(Boolean).join(' · ');
    if (codeDisplay) lines.push(`${t('errors.turn.codeLabel')}: ${codeDisplay}`);
    const toolLoopSummary = formatToolLoopSummary(d?.toolLoop);
    const toolDenialSummary = formatToolDenialSummary(d?.toolDenial);
    const structuredSummary = toolLoopSummary ?? toolDenialSummary;
    if (d?.protocolMessage && d.protocolMessage !== formatted().message) {
      lines.push(`${t('errors.turn.detailLabel')}: ${d.protocolMessage}`);
    } else if (d?.reason && d.reason !== code && d.reason !== formatted().message) {
      const detailText = structuredSummary ? `${d.reason} (${structuredSummary})` : d.reason;
      lines.push(`${t('errors.turn.detailLabel')}: ${detailText}`);
    } else if (structuredSummary) {
      lines.push(`${t('errors.turn.detailLabel')}: ${structuredSummary}`);
    }
    if (d?.field) {
      lines.push(`${t('errors.turn.fieldLabel')}: ${d.field}`);
    }
    if (d?.stderrTail?.length) {
      lines.push(`${t('errors.turn.stderrLabel')}: ${d.stderrTail.slice(-3).join(' | ')}`);
    }
    return lines;
  };

  async function copyDiagnosticSummary() {
    const payload = diagnosticLines().join('\n') || errRef() || errorCode();
    if (!payload) return;
    try {
      await navigator.clipboard.writeText(payload);
      setCopiedSummary(true);
      setTimeout(() => setCopiedSummary(false), 1_500);
    } catch {
      // Clipboard may be unavailable without window focus.
    }
  }

  return (
    <div class={['chat-error-wrap', { 'has-trigger-boundary': Boolean(failedTrigger()) }]}>
      <Show when={props.actorName}>
        {(actorName) => (
          <div class="message-author group-failed-author">
            <Show when={props.actorAvatar}>{(avatar) => avatar()}</Show>
            <span>{actorName()}</span>
            <Show when={failedTimestampMs()}>
              {(ts) => <time class="chat-error-trigger-time">{timestamp(ts(), language())}</time>}
            </Show>
          </div>
        )}
      </Show>
      <Show when={failedTrigger()}>
        {(trigger) => (
          <div class="chat-error-trigger-bar">
            <MessageTriggerAttribution trigger={trigger()} runId={props.run.id} omitLeadingSeparator />
            <Show when={failedTimestampMs()}>
              {(ts) => <time class="chat-error-trigger-time">{timestamp(ts(), language())}</time>}
            </Show>
          </div>
        )}
      </Show>

      <Show when={hasPriorActivity()}>
        <div class="chat-error-prior-steps">
          <MessageSteps run={props.run} hideRunDetailsLink />
        </div>
      </Show>

      <section ref={cardRef} class="chat-error-card" role="alert">
        <span class="chat-error-icon" aria-hidden="true">
          <Icon name="alertCircle" />
        </span>

        <div class="chat-error-body">
          <div class="chat-error-head">
            <div class="chat-error-copy">
              <strong class="chat-error-title">{titleText()}</strong>
              <p class="chat-error-desc">{formatted().message}</p>
            </div>
            <Show when={props.onDismiss}>
              {(dismiss) => (
                <button
                  type="button"
                  class="chat-error-dismiss"
                  onClick={() => dismiss()()}
                  aria-label={t('errors.turn.dismiss')}
                  title={t('errors.turn.dismiss')}
                >
                  <Icon name="close" />
                </button>
              )}
            </Show>
          </div>

          <div class="chat-error-actions">
            <Show when={isOsPermissionError()}>
              <button
                type="button"
                class="chat-error-btn is-primary"
                onClick={() => {
                  const area = osPermission()?.settingsArea ?? 'automation';
                  void invoke('systemPermissions.openSettings', { area }).catch(() => {
                    window.location.hash = href('settings/permissions/system');
                  });
                }}
              >
                <Icon name="shield" />
                <span>{t('errors.turn.openSystemSettings')}</span>
              </button>
            </Show>

            <Show when={showResetModelAndRetry()}>
              <button
                type="button"
                class="chat-error-btn is-primary"
                disabled={props.retrying}
                onClick={() => props.onResetModelAndRetry?.()}
              >
                <Icon name="refresh" />
                <span>{t('errors.turn.resetModelAndRetry')}</span>
              </button>
            </Show>

            <Show when={canOpenModelSettings()}>
              <a
                class={showResetModelAndRetry() ? 'chat-error-btn is-secondary' : 'chat-error-btn is-primary'}
                href={href('settings/models')}
              >
                <Icon name="sliders" />
                <span>{t('errors.turn.modelSettings')}</span>
              </a>
            </Show>

            <Show when={showRetryAction()}>
              <button
                type="button"
                class={
                  canOpenModelSettings() || isOsPermissionError()
                    ? 'chat-error-btn is-secondary'
                    : 'chat-error-btn is-primary'
                }
                disabled={props.retrying}
                onClick={() => props.onRetry?.()}
              >
                <Icon name="refresh" />
                <span>{t('common.action.retry')}</span>
              </button>
            </Show>

            <Show when={showEditAndResendAction()}>
              <button type="button" class="chat-error-btn is-secondary" onClick={() => props.onEditAndResend?.()}>
                <span>{t('errors.turn.editAndResend')}</span>
              </button>
            </Show>

            <Show when={scheduleId()}>
              {(sid) => (
                <a class="chat-error-btn is-secondary" href={href(`schedules/${sid()}`)}>
                  <Icon name="clock" />
                  <span>{t('errors.turn.viewSchedule')}</span>
                </a>
              )}
            </Show>

            <button
              type="button"
              class="chat-error-disclosure-btn"
              aria-expanded={detailsOpen() ? 'true' : 'false'}
              onClick={() => {
                const next = !detailsOpen();
                setDetailsOpen(next);
                if (next) {
                  setTimeout(() => {
                    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
                    cardRef?.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' });
                  }, 260);
                }
              }}
            >
              <span>{t('errors.turn.technicalDetails')}</span>
              <Icon name={detailsOpen() ? 'up' : 'down'} />
            </button>
          </div>

          <div class={['chat-error-tech-collapse', { 'is-open': detailsOpen() }]}>
            <div class="chat-error-tech-collapse-inner">
              <div class="chat-error-tech-box">
                <div class="chat-error-tech-lines">
                  {diagnosticLines().map((line) => (
                    <div class="chat-error-tech-line">{line}</div>
                  ))}
                </div>
                <div class="chat-error-tech-foot">
                  <button type="button" class="chat-error-copy-btn" onClick={() => void copyDiagnosticSummary()}>
                    <Icon name={copiedSummary() ? 'check' : 'copy'} />
                    <span>{copiedSummary() ? t('common.action.copied') : t('errors.turn.copySummary')}</span>
                  </button>
                  <div class="chat-error-tech-links">
                    <a class="chat-error-tech-link" href={href(`runs/${props.run.id}`)}>
                      <span>{t('errors.turn.runDetails')}</span>
                      <Icon name="arrowUpRight" />
                    </a>
                    <span class="chat-error-tech-sep" aria-hidden="true">
                      ·
                    </span>
                    <a class="chat-error-tech-link" href={href('settings/diagnostics')}>
                      <span>{t('errors.ui.diagnostics')}</span>
                      <Icon name="arrowUpRight" />
                    </a>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <Show
            when={
              !props.run.needsVerification && props.run.switchOffer && props.run.request.trigger !== 'group_message'
            }
          >
            <div class="chat-error-switch-offer">
              <SwitchOfferBanner run={props.run} onSwitched={props.onSwitched} />
            </div>
          </Show>
        </div>
      </section>
    </div>
  );
}
