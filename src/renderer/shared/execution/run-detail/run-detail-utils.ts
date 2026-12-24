import { createSignal } from 'solid-js';
import type { DesktopTranslate } from '@tidehand/i18n/desktop';
import type { FlowStepExecutionState } from '../../../../shared/flow-graph';
import type { Data, Run, RunStatus, RunStep } from '../../../../shared/host';
import type { LogRecord } from '../../../../shared/diagnostics';
import type { DeclaredFlowStep } from '../MessageSteps';

const SENSITIVE_KEY_RE = /token|password|passwd|secret|api.?key|authorization|credential|cookie|private.?key/i;
const INLINE_SECRET_RE =
  /(?:sk-ant-|sk-proj-|sk-or-|sk-|gh[pousr]_|github_pat_|xox[abeoprs]-|Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;

const PENDING_DRAFT_PREFIX = 'tidehand:pending-bot-draft:';
const [botDraftVersion, setBotDraftVersion] = createSignal(0);

export function useBotDraftVersion() {
  return botDraftVersion;
}

export type FailedStepAnchor = {
  key: string;
  label: string;
  kind: 'declared' | 'step';
};

export type RunRetryStrategy =
  | { kind: 'custom' }
  | { kind: 'schedule'; scheduleId: string }
  | { kind: 'flow' }
  | { kind: 'conversation'; botId: string; sessionId: string };

/**
 * Resolves the authoritative retry strategy for a settled Run on the Run Detail canvas.
 * Prevents non-chat triggers (such as `schedule`, `schedule_trial`, `proactive`, `follow_up`,
 * `object_call`, or `group_message`) from being routed to `conversations.retry`.
 */
export function resolveRunRetryStrategy(params: {
  run: Run;
  isActive: boolean;
  hasCustomRerun?: boolean;
  botArchived?: boolean;
  flowArchived?: boolean;
}): RunRetryStrategy | undefined {
  const { run, isActive, hasCustomRerun, botArchived, flowArchived } = params;
  if (isActive) return undefined;

  const isFlow = run.request.executor.kind === 'flow';
  if (hasCustomRerun) {
    if (isFlow && flowArchived) return undefined;
    if (!isFlow && botArchived) return undefined;
    return { kind: 'custom' };
  }

  const trigger = run.request.trigger;
  const rawScheduleId = typeof run.request.origin?.scheduleId === 'string' ? run.request.origin.scheduleId.trim() : '';

  if (trigger === 'schedule' || trigger === 'schedule_trial') {
    if (rawScheduleId) {
      if (isFlow ? !flowArchived : !botArchived) {
        return { kind: 'schedule', scheduleId: rawScheduleId };
      }
      return undefined;
    }
    return isFlow && !flowArchived ? { kind: 'flow' } : undefined;
  }

  if (isFlow) {
    return !flowArchived ? { kind: 'flow' } : undefined;
  }

  if (
    trigger === 'bot_message' &&
    run.request.origin?.delegationWakeup !== true &&
    run.request.target.sessionId &&
    !botArchived
  ) {
    return {
      kind: 'conversation',
      botId: run.request.executor.id,
      sessionId: run.request.target.sessionId,
    };
  }

  return undefined;
}

/**
 * Stages a prefilled composer draft for a target BOT scoped to a host (default `'local'`)
 * before navigating to its workspace. The user reviews and sends it explicitly so no
 * unexpected model execution occurs.
 */
export function stageBotDraft(botId: string, text: string, hostScope = 'local'): void {
  if (!botId || !text.trim() || typeof sessionStorage === 'undefined') return;
  const scope = hostScope.trim() || 'local';
  try {
    sessionStorage.setItem(`${PENDING_DRAFT_PREFIX}${scope}:${botId}`, text);
  } catch {
    // Ignore storage quota or private browsing errors.
  }
  setBotDraftVersion((v) => v + 1);
}

/**
 * Reads and clears any staged composer draft for the given BOT and host scope.
 */
export function consumeBotDraft(botId: string, hostScope = 'local'): string | undefined {
  if (!botId || typeof sessionStorage === 'undefined') return undefined;
  const scope = hostScope.trim() || 'local';
  const key = `${PENDING_DRAFT_PREFIX}${scope}:${botId}`;
  try {
    const value = sessionStorage.getItem(key);
    if (!value) return undefined;
    sessionStorage.removeItem(key);
    return value;
  } catch {
    return undefined;
  }
}

export function isFailedRunStatus(status: RunStatus | string): boolean {
  return status === 'failed' || status === 'interrupted' || status === 'cancelled';
}

export function isAttentionRunStatus(status: RunStatus | string): boolean {
  return (
    status === 'failed' ||
    status === 'partial' ||
    status === 'interrupted' ||
    status === 'cancelled' ||
    status === 'waiting_approval' ||
    status === 'waiting_input'
  );
}

export function formatRunTriggerLabel(trigger: Run['request']['trigger'], t: DesktopTranslate): string {
  switch (trigger) {
    case 'bot_message':
      return t('desktop.base.chat');
    case 'group_message':
      return t('desktop.nav.groupChat');
    case 'flow_manual':
      return t('desktop.base.manual');
    case 'object_call':
      return t('desktop.operations.delegation');
    case 'schedule':
      return t('desktop.base.scheduled');
    case 'schedule_trial':
      return t('desktop.operations.scheduleTrial');
    case 'proactive':
      return t('desktop.operations.proactive');
    case 'follow_up':
      return t('desktop.base.followUps');
    case 'memory_review':
    case 'memory_curation':
      return t('desktop.bots.experienceReview');
    case 'flow_retrospective':
      return t('inbox.kind.flow_optimization');
    case 'flow_builder':
      return t('desktop.flows.builder.title');
    case 'session_title':
      return t('common.session.autoTitleSetting');
  }
}

export function formatCompactDuration(startedAt?: number, endedAt?: number, durationMs?: number): string {
  const ms =
    typeof durationMs === 'number' && Number.isFinite(durationMs)
      ? Math.max(0, durationMs)
      : startedAt
        ? Math.max(0, (endedAt ?? Date.now()) - startedAt)
        : undefined;
  if (ms === undefined) return '';
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec < 10 ? sec.toFixed(1) : Math.round(sec)}s`;
  const totalSec = Math.round(sec);
  return `${Math.floor(totalSec / 60)}m ${totalSec % 60}s`;
}

export function redactJsonForDisplay(data: Data | undefined): string {
  if (!data || Object.keys(data).length === 0) return '';
  try {
    return JSON.stringify(data, (key, value) => (SENSITIVE_KEY_RE.test(key) ? '[REDACTED]' : value), 2);
  } catch {
    return '';
  }
}

export function redactInlineSecrets(raw: string): string {
  return raw.replace(INLINE_SECRET_RE, '[REDACTED]');
}

/**
 * Turns internal tool identifiers (e.g. `mcp__github__list_issues` or `workspace_read_file`)
 * into readable labels when a human step label is not present.
 */
export function formatReadableToolName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) return rawName;
  if (trimmed.startsWith('mcp__')) {
    const parts = trimmed.slice(5).split('__').filter(Boolean);
    if (parts.length >= 2) {
      const server = parts[0];
      const tool = parts.slice(1).join(' ').replace(/[_-]+/g, ' ');
      return `${server} · ${tool}`;
    }
  }
  return trimmed.replace(/[_-]+/g, ' ');
}

export function formatModelCompact(model: Data | undefined): string {
  if (!model) return '';
  const modelId = typeof model.modelId === 'string' ? model.modelId : undefined;
  const conn = typeof model.connectionName === 'string' ? model.connectionName : undefined;
  const harness = typeof model.harness === 'string' ? model.harness : undefined;
  return [modelId, conn, !conn ? harness : undefined].filter(Boolean).join(' · ');
}

export function getRunTotalTokens(run: Run): number | undefined {
  const u = run.usage;
  if (!u) return undefined;
  if (typeof u.totalTokens === 'number' && u.totalTokens > 0) return u.totalTokens;
  const sum =
    (u.inputTokens ?? 0) +
    (u.outputTokens ?? 0) +
    (u.cacheReadTokens ?? u.cachedTokens ?? 0) +
    (u.cacheWriteTokens ?? 0) +
    (u.reasoningTokens ?? 0);
  return sum > 0 ? sum : undefined;
}

/**
 * Locates the primary failed step (preferring declared Flow DAG steps, then tool/child steps)
 * so failure banners can jump directly to the failing item in the timeline.
 */
export function findFailedStepAnchor(
  run: Run,
  declaredSteps?: readonly DeclaredFlowStep[],
  stepResults?: Record<string, FlowStepExecutionState>,
): FailedStepAnchor | undefined {
  if (declaredSteps?.length && stepResults) {
    for (let index = 0; index < declaredSteps.length; index++) {
      const step = declaredSteps[index]!;
      const outcome = stepResults[step.id];
      if (outcome?.status === 'failed') {
        const title = step.title?.trim() || step.instruction.trim().slice(0, 40);
        return {
          key: `declared:${step.id}`,
          label: `${index + 1}. ${title}`,
          kind: 'declared',
        };
      }
    }
  }
  const steps = run.steps ?? [];
  if (steps.length === 0) return undefined;

  const isRunLevelInterruption =
    run.status === 'cancelled' || run.error === 'APP_INTERRUPTED' || run.error === 'RUN_CANCELLED';
  if (isRunLevelInterruption) {
    // For app-exit/cancellation interruptions, only point to a step that was actively
    // in-flight (`unknown`) when interrupted; never blame an earlier completed `failed` step.
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      const step = steps[i]!;
      if (step.status === 'unknown') {
        return {
          key: `step:${step.id}`,
          label: step.label || formatReadableToolName(step.name),
          kind: 'step',
        };
      }
    }
    return undefined;
  }

  let lastFailIdx = -1;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i]!;
    if (step.status === 'failed' || step.status === 'unknown') {
      lastFailIdx = i;
      break;
    }
  }
  if (lastFailIdx < 0) return undefined;

  const failedRuntimeStep = steps[lastFailIdx]!;
  if (failedRuntimeStep.status === 'failed') {
    // If the same tool self-corrected and succeeded in a subsequent step, treat the
    // earlier tool failure as recovered rather than blaming it for a later run error.
    const recoveredLater = steps
      .slice(lastFailIdx + 1)
      .some((later: RunStep) => later.name === failedRuntimeStep.name && later.status === 'confirmed');
    if (recoveredLater) return undefined;
  }

  return {
    key: `step:${failedRuntimeStep.id}`,
    label: failedRuntimeStep.label || formatReadableToolName(failedRuntimeStep.name),
    kind: 'step',
  };
}

/**
 * Generates a concise single-line preview for run list rails based on status and content.
 */
export function summarizeRunListExcerpt(
  run: Run,
  t: DesktopTranslate,
  formatErrorMessage?: (error: unknown, detail?: Run['errorDetail']) => string,
): { text: string; tone: 'error' | 'quiet' | 'normal' } | undefined {
  if (run.result?.preRunSkipped === true) {
    const reason = typeof run.result.noUpdateReason === 'string' ? ` · ${run.result.noUpdateReason}` : '';
    return { text: `${t('desktop.flows.0TokenSkip')}${reason}`.slice(0, 96), tone: 'quiet' };
  }
  if (run.result?.noUpdate === true) {
    const reason = typeof run.result.noUpdateReason === 'string' ? ` · ${run.result.noUpdateReason}` : '';
    return { text: `${t('desktop.flows.noUpdate')}${reason}`.slice(0, 96), tone: 'quiet' };
  }
  if (isFailedRunStatus(run.status) && run.error) {
    const readable = formatErrorMessage ? formatErrorMessage(run.error, run.errorDetail) : run.error;
    return { text: readable.replace(/\s+/g, ' ').slice(0, 96), tone: 'error' };
  }
  const body = run.text?.trim();
  if (body) {
    const clean = body
      .replace(/^#+\s*/gm, '')
      .replace(/[*`_>|]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (clean) return { text: clean.slice(0, 96), tone: 'normal' };
  }
  return undefined;
}

/**
 * Assembles a compact, secret-redacted troubleshooting prompt for handing a failed run
 * to a BOT composer for root-cause investigation.
 */
export function buildFailureDiagnosisPrompt(params: {
  t: DesktopTranslate;
  executorName: string;
  executorKind: 'bot' | 'flow';
  run: Run;
  humanError: string;
  failedStepLabel?: string;
  failedStepError?: string;
  errorLogs?: readonly LogRecord[];
}): string {
  const { t, executorName, executorKind, run, humanError, failedStepLabel, failedStepError, errorLogs } = params;
  const kindLabel = executorKind === 'flow' ? t('domain.nav.flows') : t('domain.nav.bot');
  const lines: string[] = [
    t('desktop.operations.diagnosePromptIntro', { kind: kindLabel }),
    '',
    t('desktop.operations.diagnosePromptExecutor', { name: executorName, runId: run.id }),
    t('desktop.operations.diagnosePromptStatus', { status: run.status }),
    t('desktop.operations.diagnosePromptSummary', { summary: redactInlineSecrets(humanError) }),
  ];

  if (run.error) lines.push(t('desktop.operations.diagnosePromptErrorCode', { code: run.error }));
  if (run.errorDetail?.errRef)
    lines.push(t('desktop.operations.diagnosePromptErrorRef', { errRef: run.errorDetail.errRef }));
  if (failedStepLabel) lines.push(t('desktop.operations.diagnosePromptFailedStep', { step: failedStepLabel }));
  if (failedStepError) {
    lines.push(
      t('desktop.operations.diagnosePromptStepDetail', { detail: redactInlineSecrets(failedStepError).slice(0, 500) }),
    );
  }
  if (run.errorDetail?.protocolMessage) {
    lines.push(
      t('desktop.operations.diagnosePromptProtocol', {
        message: redactInlineSecrets(run.errorDetail.protocolMessage).slice(0, 500),
      }),
    );
  }
  if (errorLogs?.length) {
    lines.push('');
    lines.push(t('desktop.operations.diagnosePromptLogs'));
    lines.push('```text');
    for (const rec of errorLogs.slice(0, 5)) {
      lines.push(`${rec.iso.slice(11, 19)} [${rec.level}] ${rec.scope}: ${redactInlineSecrets(rec.msg).slice(0, 260)}`);
    }
    lines.push('```');
  }
  return lines.join('\n');
}
