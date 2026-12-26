import { create } from 'zustand';
import { HOST_ERROR_CODE_PATTERN, type HostErrorDetails } from '@tidehand/i18n';
import type { EffectiveAclView } from '@tidehand/remote-protocol';
import { formatMobileError, tMobile, type MobileLanguage } from '../../i18n';
import type { MobileRunInspectDetail } from '../bots/controlAndInsightsStore';
import { canChatInGroup, canChatWithBot, canRunFlow, isOwnerAcl } from '../security/aclPermissions';

export type MobileRunFilterView = 'background' | 'live' | 'attention' | 'all';
export type MobileRunStatusTone = 'success' | 'danger' | 'warning' | 'live' | 'muted';

export interface MobileRunRequestMeta {
  executor?: {
    kind?: 'bot' | 'flow' | string;
    id?: string;
  };
  target?: {
    sessionId?: string;
    groupChatId?: string;
    groupSessionId?: string;
  };
  origin?: {
    kind?: string;
    principalId?: string;
    scheduleId?: string;
    scheduleName?: string;
  };
  trigger?: string;
  prompt?: string;
  input?: Record<string, unknown>;
}

export interface MobileRunResultMeta {
  definitionVersion?: number;
  noUpdate?: boolean;
  preRunSkipped?: boolean;
  outputMode?: 'markdown' | 'json' | 'table';
  summary?: string;
  unattendedBlocked?: boolean | Record<string, unknown>;
  stepResults?: Array<{
    stepId?: string;
    title?: string;
    status?: string;
    durationMs?: number;
    error?: string;
    output?: string;
  }>;
  artifacts?: Array<{
    id: string;
    name: string;
    mimeType?: string;
    bytes?: number;
    kind?: string;
  }>;
}

export interface MobileRunSummary {
  id: string;
  version?: number;
  status: string;
  lastSeq?: number;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  updatedAt?: number;
  request?: MobileRunRequestMeta;
  text?: string;
  error?: string;
  errorDetail?: {
    code?: string;
    causeCode?: string;
    reason?: string;
    errRef?: string;
    protocolCode?: string | number;
    protocolMessage?: string;
    field?: string;
    stderrTail?: string[];
    toolLoop?: HostErrorDetails['toolLoop'];
    toolDenial?: HostErrorDetails['toolDenial'];
    message?: string;
    category?: string;
    [key: string]: unknown;
  };
  errorDismissed?: boolean;
  actualModel?:
    | string
    | {
        modelId?: string;
        connectionName?: string;
        [key: string]: unknown;
      };
  totalStepCount?: number;
  restorePaused?: boolean;
  restorePauseReason?: string;
  timing?: {
    durationMs?: number;
    ttftMs?: number;
    tokensPerSec?: number;
  };
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    reportedCostUsd?: number;
  };
  wrapUpNudges?: Array<{
    tier: 'soft' | 'final';
    reason: string;
    effectiveWaves: number;
    rawWaves: number;
    effectiveCalls: number;
    rawCalls: number;
    elapsedMs: number;
  }>;
  result?: MobileRunResultMeta;
}

export interface MobileRunDetail extends MobileRunSummary {
  reasoning?: string;
  steps?: Array<{
    id: string;
    name?: string;
    label?: string;
    title?: string;
    status: string;
    summary?: string;
    inputPreview?: string;
    outputPreview?: string;
    error?: string;
    durationMs?: number;
  }>;
  stepNotes?: Array<{
    id: string;
    afterStepCount: number;
    text: string;
    createdAt: number;
  }>;
  uiBlocks?: MobileRunInspectDetail['uiBlocks'];
  stepsTruncated?: boolean;
  reasoningTruncated?: boolean;
}

export interface MobileRunChildRecord {
  id: string;
  rootRunId: string;
  parentRunId: string;
  childRunId: string;
  executor: { kind: string; id: string };
  target: { kind: 'bot' | 'flow' | string; id: string };
  required: boolean;
  status: string;
  targetName?: string;
  durationMs?: number;
  resultExcerpt?: string;
  error?: string;
  needsVerification?: boolean;
}

export interface MobileRunEventRecord {
  seq: number;
  type: string;
  createdAt?: number;
  at?: number;
  payload?: Record<string, unknown>;
}

export interface MobileRunListParams {
  botId?: string;
  flowId?: string;
  sessionId?: string;
  groupChatId?: string;
  groupSessionId?: string;
  status?: string;
  limit?: number;
}

export const NOISE_RUN_TRIGGERS = new Set<string>(['bot_message', 'group_message', 'memory_review', 'memory_curation']);

export const ACTIVE_RUN_STATUSES = new Set<string>([
  'queued',
  'preparing',
  'dispatching',
  'running',
  'waiting_input',
  'waiting_approval',
  'cancelling',
]);

export const FAILED_RUN_STATUSES = new Set<string>(['failed', 'interrupted', 'cancelled']);

export const ATTENTION_RUN_STATUSES = new Set<string>([
  'failed',
  'partial',
  'interrupted',
  'cancelled',
  'waiting_approval',
  'waiting_input',
]);

export function isActiveRunStatus(status: string | undefined): boolean {
  return Boolean(status && ACTIVE_RUN_STATUSES.has(status));
}

export function isFailedRunStatus(status: string | undefined): boolean {
  return Boolean(status && FAILED_RUN_STATUSES.has(status));
}

export function isAttentionRunStatus(status: string | undefined): boolean {
  return Boolean(status && ATTENTION_RUN_STATUSES.has(status));
}

export function formatMobileActualModel(actualModel: MobileRunSummary['actualModel']): string | undefined {
  if (typeof actualModel === 'string') {
    const trimmed = actualModel.trim();
    return trimmed || undefined;
  }
  if (!actualModel || typeof actualModel !== 'object') return undefined;
  const modelId = typeof actualModel.modelId === 'string' ? actualModel.modelId.trim() : '';
  const connName = typeof actualModel.connectionName === 'string' ? actualModel.connectionName.trim() : '';
  if (modelId && connName) return `${modelId} · ${connName}`;
  return modelId || connName || undefined;
}

export function resolveRunStatusTone(status: string | undefined): MobileRunStatusTone {
  if (status === 'succeeded' || status === 'partial') return 'success';
  if (isFailedRunStatus(status)) return 'danger';
  if (status === 'waiting_approval' || status === 'waiting_input') return 'warning';
  if (isActiveRunStatus(status)) return 'live';
  return 'muted';
}

export function formatMobileRunStatusLabel(status: string | undefined, language: MobileLanguage): string {
  switch (status) {
    case 'succeeded':
      return tMobile(language, 'mobile.runs.statusSucceeded');
    case 'partial':
      return tMobile(language, 'mobile.runs.statusPartial');
    case 'failed':
      return tMobile(language, 'mobile.runs.statusFailed');
    case 'interrupted':
      return tMobile(language, 'mobile.runs.statusInterrupted');
    case 'cancelled':
      return tMobile(language, 'mobile.runs.statusCancelled');
    case 'queued':
      return tMobile(language, 'mobile.runs.statusQueued');
    case 'waiting_approval':
      return tMobile(language, 'mobile.runs.statusWaitingApproval');
    case 'waiting_input':
      return tMobile(language, 'mobile.runs.statusWaitingInput');
    case 'preparing':
    case 'dispatching':
    case 'running':
    case 'cancelling':
      return tMobile(language, 'mobile.runs.statusRunning');
    default:
      return status || tMobile(language, 'mobile.runs.statusRunning');
  }
}

export function formatMobileRunTriggerLabel(trigger: string | undefined, language: MobileLanguage): string {
  switch (trigger) {
    case 'schedule':
      return tMobile(language, 'mobile.runs.triggerSchedule');
    case 'schedule_trial':
      return tMobile(language, 'mobile.runs.triggerScheduleTrial');
    case 'flow_manual':
      return tMobile(language, 'mobile.runs.triggerFlowManual');
    case 'object_call':
      return tMobile(language, 'mobile.runs.triggerObjectCall');
    case 'proactive':
      return tMobile(language, 'mobile.runs.triggerProactive');
    case 'follow_up':
      return tMobile(language, 'mobile.runs.triggerFollowUp');
    case 'flow_retrospective':
      return tMobile(language, 'mobile.runs.triggerRetrospective');
    case 'bot_message':
      return tMobile(language, 'mobile.runs.triggerBotMessage');
    case 'group_message':
      return tMobile(language, 'mobile.runs.triggerGroupMessage');
    case 'memory_review':
    case 'memory_curation':
      return tMobile(language, 'mobile.runs.triggerMemory');
    default:
      return trigger || tMobile(language, 'mobile.runs.filterBackground');
  }
}

export function shouldAutoUnfilterDeepLinkedRun(
  run: Pick<MobileRunSummary, 'request'> | undefined,
  currentView: MobileRunFilterView,
): boolean {
  if (currentView !== 'background' || !run?.request?.trigger) return false;
  return NOISE_RUN_TRIGGERS.has(run.request.trigger);
}

export function filterMobileRuns(
  runs: readonly MobileRunSummary[],
  params: {
    view: MobileRunFilterView;
    query?: string;
    botId?: string;
    flowId?: string;
    resolveExecutorName: (run: MobileRunSummary) => string;
    language: MobileLanguage;
  },
): MobileRunSummary[] {
  const q = (params.query ?? '').trim().toLowerCase();
  return runs.filter((run) => {
    if (params.botId) {
      if (run.request?.executor?.kind !== 'bot' || run.request?.executor?.id !== params.botId) {
        return false;
      }
    }
    if (params.flowId) {
      if (run.request?.executor?.kind !== 'flow' || run.request?.executor?.id !== params.flowId) {
        return false;
      }
    }
    if (params.view === 'live' && !isActiveRunStatus(run.status)) return false;
    if (params.view === 'background' && run.request?.trigger && NOISE_RUN_TRIGGERS.has(run.request.trigger)) {
      return false;
    }
    if (params.view === 'attention' && !isAttentionRunStatus(run.status)) return false;
    if (!q) return true;
    const executorName = params.resolveExecutorName(run).toLowerCase();
    const triggerLabel = formatMobileRunTriggerLabel(run.request?.trigger, params.language).toLowerCase();
    const excerpt = (run.text ?? run.result?.summary ?? '').slice(0, 240).toLowerCase();
    const errorText = (run.error ?? run.errorDetail?.message ?? '').toLowerCase();
    return (
      executorName.includes(q) ||
      triggerLabel.includes(q) ||
      excerpt.includes(q) ||
      errorText.includes(q) ||
      run.id.toLowerCase().includes(q)
    );
  });
}

export function summarizeMobileRunExcerpt(
  run: MobileRunSummary,
  language: MobileLanguage,
): { text: string; tone: 'muted' | 'danger' | 'default' } {
  if (run.result?.preRunSkipped) {
    return { text: tMobile(language, 'mobile.runs.zeroTokenSkip'), tone: 'muted' };
  }
  if (run.result?.noUpdate) {
    return { text: tMobile(language, 'mobile.runs.noUpdate'), tone: 'muted' };
  }
  if (isFailedRunStatus(run.status) && (run.error || run.errorDetail?.message)) {
    const rawCode = typeof run.error === 'string' ? run.error.trim() : '';
    const rawErr =
      rawCode && HOST_ERROR_CODE_PATTERN.test(rawCode)
        ? formatMobileError(language, rawCode, run.errorDetail as HostErrorDetails | undefined).message
        : run.errorDetail?.message || rawCode;
    const normalized = rawErr.replace(/\s+/g, ' ').trim();
    return { text: normalized.slice(0, 120), tone: 'danger' };
  }
  const rawBody = (run.result?.summary || run.text || '').trim();
  if (!rawBody) return { text: '', tone: 'muted' };
  const cleaned = rawBody
    .replace(/[#*_>`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return {
    text: cleaned.length > 100 ? `${cleaned.slice(0, 99)}…` : cleaned,
    tone: 'default',
  };
}

export function formatCompactRunDuration(
  durationMs?: number,
  startedAt?: number,
  endedAt?: number,
  nowMs = Date.now(),
): string | null {
  const ms =
    typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0
      ? durationMs
      : typeof startedAt === 'number' && startedAt > 0
        ? Math.max(0, (typeof endedAt === 'number' && endedAt >= startedAt ? endedAt : nowMs) - startedAt)
        : null;
  if (ms === null) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

export function formatCompactRunTime(
  timestampMs: number | undefined,
  language: MobileLanguage,
  nowMs = Date.now(),
): string {
  if (!timestampMs || !Number.isFinite(timestampMs)) return '';
  const date = new Date(timestampMs);
  const now = new Date(nowMs);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  if (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  ) {
    return `${hh}:${mm}`;
  }
  const yesterday = new Date(nowMs - 86_400_000);
  if (
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate()
  ) {
    return tMobile(language, 'mobile.runs.yesterdayAt', { time: `${hh}:${mm}` });
  }
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${month}/${day} ${hh}:${mm}`;
}

export function canCancelMobileRun(
  run: Pick<MobileRunSummary, 'status' | 'request'> | null | undefined,
  acl: EffectiveAclView | null | undefined,
  isOnline: boolean,
): boolean {
  if (!run || !isOnline || !isActiveRunStatus(run.status)) return false;
  if (isOwnerAcl(acl)) return true;
  const originPrincipal = run.request?.origin?.principalId;
  if (!acl?.principalId || !originPrincipal || originPrincipal !== acl.principalId) {
    return false;
  }
  const execKind = run.request?.executor?.kind;
  const execId = run.request?.executor?.id;
  if (execKind === 'flow') return canRunFlow(acl, execId);
  if (run.request?.target?.groupChatId) {
    return canChatInGroup(acl, run.request.target.groupChatId) && canChatWithBot(acl, execId);
  }
  return canChatWithBot(acl, execId);
}

/**
 * Assembles a portable Markdown export for non-Flow runs (BOT / Group) where
 * host `flows.exportMarkdown` is not applicable.
 */
export function buildClientRunMarkdown(
  run: MobileRunDetail,
  executorName: string,
  children: readonly MobileRunChildRecord[],
  language: MobileLanguage,
): string {
  const lines: string[] = [
    `# ${executorName}`,
    '',
    `- **Run ID**: \`${run.id}\``,
    `- **Status**: ${formatMobileRunStatusLabel(run.status, language)}`,
    `- **Trigger**: ${formatMobileRunTriggerLabel(run.request?.trigger, language)}`,
  ];
  const duration = formatCompactRunDuration(run.timing?.durationMs, run.startedAt, run.endedAt);
  if (duration) lines.push(`- **Duration**: ${duration}`);
  const modelLabel = formatMobileActualModel(run.actualModel);
  if (modelLabel) lines.push(`- **Model**: ${modelLabel}`);
  if (run.usage?.totalTokens) lines.push(`- **Tokens**: ${run.usage.totalTokens.toLocaleString()}`);
  if (run.error || run.errorDetail?.message) {
    lines.push('', '## Error', '', run.errorDetail?.message || run.error || '');
  }
  if (run.text?.trim()) {
    lines.push('', '## Output', '', run.text.trim());
  }
  if (run.steps && run.steps.length > 0) {
    lines.push('', '## Steps', '');
    for (const step of run.steps) {
      const title = step.label || step.title || step.name || 'Step';
      const detail = step.error || step.summary || '';
      lines.push(`- [${step.status}] **${title}**${detail ? ` — ${detail}` : ''}`);
    }
  }
  if (children.length > 0) {
    lines.push('', '## Delegated Runs', '');
    for (const child of children) {
      const name = child.targetName || child.target.id;
      const summary = child.error || child.resultExcerpt || '';
      lines.push(`- [${child.status}] **${name}** (\`${child.childRunId}\`)${summary ? ` — ${summary}` : ''}`);
    }
  }
  return lines.join('\n');
}

interface RunHistoryCacheState {
  runsByHost: Record<string, MobileRunSummary[]>;
  setHostRuns: (hostId: string, runs: MobileRunSummary[]) => void;
  clearHostRuns: (hostId: string) => void;
}

export const useRunHistoryStore = create<RunHistoryCacheState>((set) => ({
  runsByHost: {},
  setHostRuns: (hostId, runs) =>
    set((state) => ({
      runsByHost: { ...state.runsByHost, [hostId]: runs },
    })),
  clearHostRuns: (hostId) =>
    set((state) => {
      if (!(hostId in state.runsByHost)) return state;
      const next = { ...state.runsByHost };
      delete next[hostId];
      return { runsByHost: next };
    }),
}));
