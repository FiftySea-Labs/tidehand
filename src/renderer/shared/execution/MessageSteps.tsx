import type { DesktopTranslate } from '@tidehand/i18n/desktop';
import { createSignal, For, Show } from 'solid-js';
import type { FlowStepKindShared } from '../../../shared/flow-graph';
import type { Run, RunStep } from '../../../shared/host';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';

export interface DeclaredFlowStep {
  id: string;
  title?: string;
  instruction: string;
  required: boolean;
  kind?: FlowStepKindShared;
}

export interface StepOutcomeRecord {
  status: string;
  required: boolean;
  error?: string;
}

function formatDuration(startedAt?: number, endedAt?: number): string {
  if (!startedAt) return '';
  const seconds = Math.max(1, Math.round(((endedAt ?? Date.now()) - startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return `${mins}m ${rem}s`;
}

function stepIcon(step: RunStep): 'check' | 'close' | 'clock' | 'terminal' {
  if (step.status === 'confirmed') return 'check';
  if (step.status === 'failed') return 'close';
  if (step.status === 'unknown') return 'clock';
  return 'terminal';
}

function declaredStepIcon(status?: string): 'check' | 'close' | 'clock' | 'checklist' {
  if (status === 'succeeded') return 'check';
  if (status === 'failed') return 'close';
  if (status === 'running') return 'clock';
  return 'checklist';
}

function formatStepError(
  error: string | undefined,
  errorDetail: string | undefined,
  i18nT: DesktopTranslate,
): string {
  if (!error) return '';
  let label = error;
  switch (error) {
    case 'INVALID_FIELD':
      label = i18nT('desktop.execution.invalidParameter');
      break;
    case 'FLOW_INPUT_REQUIRED':
      label = i18nT('desktop.execution.missingRequiredInput');
      break;
    case 'INVALID_FLOW_INPUT':
      label = i18nT('desktop.execution.invalidFlowInput');
      break;
    case 'MCP_INVALID_TOOL_INPUT':
      label = i18nT('domain.status.MCP_INVALID_TOOL_INPUT');
      break;
    case 'TOOL_APPROVAL_DENIED':
      label = i18nT('desktop.execution.approvalDeclined');
      break;
    case 'TOOL_PERMISSION_REQUIRED':
      label = i18nT('desktop.execution.permissionRequired');
      break;
    case 'RESOURCE_OUT_OF_SCOPE':
      label = i18nT('desktop.execution.pathOutsideAllowedScope');
      break;
    case 'SENSITIVE_PATH_BLOCKED':
      label = i18nT('desktop.execution.protectedPathBlocked');
      break;
    case 'WORKSPACE_NOT_BOUND':
      label = i18nT('desktop.execution.workspaceNotBound');
      break;
    case 'EDIT_TARGET_NOT_FOUND':
      label = i18nT('desktop.execution.targetTextNotFound');
      break;
    case 'INVALID_DIRECTORY':
      label = i18nT('desktop.execution.invalidDirectory');
      break;
    case 'OBJECT_CALL_CYCLE':
      label = i18nT('desktop.execution.callCycleBlocked');
      break;
    case 'OBJECT_CALL_DEPTH':
      label = i18nT('desktop.execution.maxCallDepthExceeded');
      break;
    default:
      break;
  }
  return errorDetail ? `${label} · ${errorDetail}` : label;
}

/**
 * Compact reasoning and tool-step summary bar shared by BOT conversations and Flow runs.
 * Optionally renders declared Flow step completion progress alongside live tool/child steps.
 */
export function MessageSteps(props: {
  run?: Run;
  active?: boolean;
  declaredSteps?: DeclaredFlowStep[];
  stepResults?: Record<string, StepOutcomeRecord>;
  defaultOpen?: boolean;
}) {
  const { t, tr, i18nT } = usePreferences();
  const [open, setOpen] = createSignal(props.defaultOpen ?? false);

  const reasoning = () => props.run?.reasoning?.trim() ?? '';
  const steps = () => props.run?.steps ?? [];
  const declared = () => props.declaredSteps ?? [];
  const hasContent = () => reasoning().length > 0 || steps().length > 0 || declared().length > 0;
  const duration = () => formatDuration(props.run?.startedAt ?? props.run?.createdAt, props.run?.endedAt);

  const summaryLabel = () => {
    const parts: string[] = [];
    if (reasoning()) {
      parts.push(
        props.active
          ? i18nT('desktop.execution.thinking')
          : duration()
            ? i18nT('desktop.execution.thoughtFor', { duration: duration() })
            : i18nT('desktop.execution.thought'),
      );
    }
    if (steps().length > 0) {
      const running = steps().find((step) => step.status === 'running');
      if (props.active && running) {
        parts.push(running.label);
      } else {
        parts.push(i18nT('desktop.execution.stepsCount', { count: steps().length }));
      }
    } else if (declared().length > 0) {
      parts.push(i18nT('desktop.execution.plannedStepsCount', { count: declared().length }));
    }
    if (!reasoning() && !props.active && duration()) {
      parts.push(duration());
    }
    return parts.join(' · ');
  };

  return (
    <Show when={hasContent()}>
      <div class={['message-steps', { 'is-active': props.active, 'is-open': open() }]}>
        <button
          type="button"
          class="message-steps-toggle"
          aria-expanded={open() ? 'true' : 'false'}
          onClick={() => setOpen((v) => !v)}
        >
          <span class={['steps-dot', { 'is-pulsing': props.active }]} aria-hidden="true" />
          <span class="message-steps-summary">{summaryLabel()}</span>
          <Icon name={open() ? 'up' : 'down'} />
        </button>
        <Show when={open()}>
          <div class="message-steps-body">
            <Show when={declared().length > 0}>
              <ul class="step-list step-list-declared">
                <For each={declared()}>
                  {(item, index) => {
                    const outcome = () => props.stepResults?.[item.id];
                    const state = () => {
                      if (outcome()?.status) return outcome()!.status;
                      if (props.run?.status === 'succeeded') return 'succeeded';
                      if (props.active) return 'running';
                      return 'pending';
                    };
                    const cls = () =>
                      state() === 'succeeded' ? 'confirmed' : state() === 'failed' ? 'failed' : 'pending';
                    return (
                      <li class={`step-row step-${cls()}`}>
                        <Icon name={declaredStepIcon(state())} />
                        <span class="step-copy">
                          <strong>
                            {index() + 1}. {item.instruction}
                            <Show when={!item.required}>
                              <span class="muted"> · {i18nT('common.state.optional')}</span>
                            </Show>
                          </strong>
                          <Show when={outcome()?.error}>
                            <small class="step-error">{outcome()!.error}</small>
                          </Show>
                        </span>
                      </li>
                    );
                  }}
                </For>
              </ul>
            </Show>
            <Show when={reasoning()}>
              <div class="reasoning-rail">
                <p class="live-wrap">{reasoning()}</p>
              </div>
            </Show>
            <Show when={steps().length > 0}>
              <ul class="step-list">
                <For each={steps()}>
                  {(step) => (
                    <li class={`step-row step-${step.status}`}>
                      <Icon name={stepIcon(step)} />
                      <span class="step-copy">
                        <strong>
                          {step.label}
                          <Show when={step.startedAt && step.endedAt}>
                            <span class="muted"> · {formatDuration(step.startedAt, step.endedAt)}</span>
                          </Show>
                        </strong>
                        <Show when={step.summary}>
                          <small class="muted">{step.summary}</small>
                        </Show>
                        <Show when={step.error}>
                          <small class="step-error">{formatStepError(step.error, step.errorDetail, i18nT)}</small>
                        </Show>
                      </span>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
            <Show when={props.run?.id}>
              <a class="message-meta-link" href={href(`runs/${props.run!.id}`)}>
                {t('runDetails')}
              </a>
            </Show>
          </div>
        </Show>
      </div>
    </Show>
  );
}
