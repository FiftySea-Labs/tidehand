import { createSignal, For, Show } from 'solid-js';
import type { FlowStepKindShared } from '../../../shared/flow-graph';
import type { Run, RunStep } from '../../../shared/host';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Collapse } from '../../ui/Collapse';
import { Icon } from '../../ui/icons';
import { StreamingIndicator } from '../../ui/StreamingIndicator';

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
  tr: (en: string, zh: string) => string,
): string {
  if (!error) return '';
  let label = error;
  switch (error) {
    case 'INVALID_FIELD':
      label = tr('Invalid parameter', '参数无效');
      break;
    case 'FLOW_INPUT_REQUIRED':
      label = tr('Missing required input', '缺少必填输入');
      break;
    case 'INVALID_FLOW_INPUT':
      label = tr('Invalid Flow input', '流程输入无效');
      break;
    case 'MCP_INVALID_TOOL_INPUT':
      label = tr('Invalid tool arguments', '工具参数不匹配');
      break;
    case 'TOOL_APPROVAL_DENIED':
      label = tr('Approval declined', '未获得用户批准');
      break;
    case 'TOOL_PERMISSION_REQUIRED':
      label = tr('Permission required', '缺少工具权限');
      break;
    case 'RESOURCE_OUT_OF_SCOPE':
      label = tr('Path outside allowed scope', '路径超出授权范围');
      break;
    case 'SENSITIVE_PATH_BLOCKED':
      label = tr('Protected path blocked', '敏感路径已拦截');
      break;
    case 'WORKSPACE_NOT_BOUND':
      label = tr('Workspace not bound', '未绑定工作区');
      break;
    case 'EDIT_TARGET_NOT_FOUND':
      label = tr('Target text not found', '未找到待替换文本');
      break;
    case 'INVALID_DIRECTORY':
      label = tr('Invalid directory', '目录无效');
      break;
    case 'OBJECT_CALL_CYCLE':
      label = tr('Call cycle blocked', '已拦截循环调用');
      break;
    case 'OBJECT_CALL_DEPTH':
      label = tr('Max call depth exceeded', '超出最大调用深度');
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
  const { t, tr } = usePreferences();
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
          ? tr('Thinking…', '正在思考…')
          : tr(duration() ? `Thought for ${duration()}` : 'Thought', duration() ? `已思考 ${duration()}` : '思考过程'),
      );
    }
    if (steps().length > 0) {
      const running = steps().find((step) => step.status === 'running');
      if (props.active && running) {
        parts.push(running.label);
      } else {
        parts.push(tr(`${steps().length} step${steps().length > 1 ? 's' : ''}`, `${steps().length} 个执行步骤`));
      }
    } else if (declared().length > 0) {
      parts.push(
        tr(`${declared().length} planned step${declared().length > 1 ? 's' : ''}`, `${declared().length} 个计划步骤`),
      );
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
          <span class="message-steps-chevron" aria-hidden="true">
            <Icon name="next" />
          </span>
          <Show when={props.active} fallback={<span class="message-steps-summary">{summaryLabel()}</span>}>
            <StreamingIndicator compact label={summaryLabel()} class="message-steps-live" />
          </Show>
        </button>
        <Collapse open={open()}>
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
                          <span class="step-row-head">
                            <strong>
                              {index() + 1}. {item.instruction}
                              <Show when={!item.required}>
                                <span class="muted"> · {tr('Optional', '可选')}</span>
                              </Show>
                            </strong>
                          </span>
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
                        <span class="step-row-head">
                          <strong>{step.label}</strong>
                          <Show when={step.startedAt && step.endedAt}>
                            <span class="step-duration">{formatDuration(step.startedAt, step.endedAt)}</span>
                          </Show>
                        </span>
                        <Show when={step.summary}>
                          <small class="muted">{step.summary}</small>
                        </Show>
                        <Show when={step.error}>
                          <small class="step-error">{formatStepError(step.error, step.errorDetail, tr)}</small>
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
        </Collapse>
      </div>
    </Show>
  );
}
