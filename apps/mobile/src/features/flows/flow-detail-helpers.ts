import type { AvatarLiveState } from '@tidehand/avatar-kit';
import { formatCompactDuration } from '@tidehand/i18n';
import type { FlowEdge, FlowGraphOp, FlowStepExecutionState, FlowStepKindShared } from '@tidehand/remote-protocol';
import type { AnchoredHeaderMenuItem } from '../../components/AnchoredHeaderMenu';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileFlowRunRecord, MobileFlowStepSummary, MobileFlowSummary } from './flowStore';

export function resolveFlowNotifyGuardLabel(
  flow: MobileFlowSummary | null | undefined,
  language: MobileLanguage,
): string | undefined {
  if (flow?.preRunGuard && flow.preRunGuard.mode !== 'none') {
    return tMobile(language, 'mobile.flows.preRunGuardTitle');
  }
  if (flow?.notifyPolicy === 'on_error_only') return tMobile(language, 'mobile.flows.notifyOnErrorOnly');
  if (flow?.notifyPolicy === 'never') return tMobile(language, 'mobile.flows.notifyNever');
  return undefined;
}

export function buildFlowDetailMenuItems(params: {
  language: MobileLanguage;
  paused: boolean;
  allowManageFlow: boolean;
  allowEditSchedule: boolean;
  canRunWithModel?: boolean;
  hasFlowId: boolean;
  retroSupported: boolean;
  hasFailedRunOnCurrentVersion: boolean;
  hasPendingSuggestion: boolean;
  retroRunning: boolean;
  onViewDefinition: () => void;
  onRunWithModel?: () => void;
  onTriggerRetrospective: () => void;
  onEditFlow: () => void;
  onTogglePaused: () => void;
  onExportFlow: () => void;
  onAddSchedule: () => void;
}): AnchoredHeaderMenuItem[] {
  const { language } = params;
  const items: AnchoredHeaderMenuItem[] = [
    ...(params.canRunWithModel && params.onRunWithModel
      ? [
          {
            key: 'run-with-model',
            icon: 'sparkles' as const,
            label: tMobile(language, 'mobile.flows.runWithModel'),
            onPress: params.onRunWithModel,
          },
        ]
      : []),
    {
      key: 'definition',
      icon: 'fileText',
      label: tMobile(language, 'mobile.flows.viewDefinitionVersions'),
      onPress: params.onViewDefinition,
    },
  ];
  if (params.allowManageFlow) {
    if (params.retroSupported && params.hasFailedRunOnCurrentVersion && !params.hasPendingSuggestion) {
      items.push({
        key: 'analyze-failures',
        icon: 'sparkles',
        label: params.retroRunning
          ? tMobile(language, 'mobile.flows.analyzingFailures')
          : tMobile(language, 'mobile.flows.analyzeFailures'),
        onPress: params.onTriggerRetrospective,
      });
    }
    items.push(
      {
        key: 'edit',
        icon: 'sliders',
        label: tMobile(language, 'mobile.flows.editOrArchiveFlow'),
        onPress: params.onEditFlow,
      },
      {
        key: 'pause',
        icon: params.paused ? 'play' : 'stop',
        label: params.paused
          ? tMobile(language, 'mobile.flows.resumeFlow')
          : tMobile(language, 'mobile.flows.pauseFlow'),
        onPress: params.onTogglePaused,
      },
      {
        key: 'export',
        icon: 'copy',
        label: tMobile(language, 'mobile.flows.exportFlowJson'),
        onPress: params.onExportFlow,
      },
    );
  }
  if (params.allowEditSchedule && params.hasFlowId) {
    items.push({
      key: 'schedule',
      icon: 'clock',
      label: tMobile(language, 'mobile.flows.addScheduleForThisFlow'),
      onPress: params.onAddSchedule,
    });
  }
  return items;
}

export type RunFilter = 'all' | 'active' | 'attention';
export type FlowTriggerFilter = 'all' | 'flow_manual' | 'schedule' | 'object_call';

export const STEP_KIND_CHOICES: readonly FlowStepKindShared[] = [
  'instruction',
  'object_call',
  'tool',
  'condition',
  'approval',
  'flow_call',
  'map',
];

export function resolveFlowEntityStatus(
  flow: Pick<MobileFlowSummary, 'archived' | 'paused' | 'latestRunStatus'>,
  isStarting = false,
): AvatarLiveState {
  if (flow.archived || flow.paused) return 'offline';
  const status = flow.latestRunStatus;
  if (status === 'waiting_approval' || status === 'waiting_input') return 'waiting';
  if (isStarting || status === 'running' || status === 'preparing' || status === 'dispatching' || status === 'queued') {
    return 'working';
  }
  return 'idle';
}

export function formatRunStatusLabel(status: string, language: MobileLanguage): string {
  const key = status.toLowerCase();
  if (key === 'succeeded' || key === 'completed' || key === 'done') return tMobile(language, 'domain.status.succeeded');
  if (key === 'failed' || key === 'error') return tMobile(language, 'domain.status.failed');
  if (key === 'running' || key === 'preparing') return tMobile(language, 'domain.status.running');
  if (key === 'queued' || key === 'pending') return tMobile(language, 'domain.status.queued');
  if (key === 'cancelled' || key === 'canceled') return tMobile(language, 'domain.status.cancelled');
  if (key === 'waiting_approval' || key === 'waiting_input') return tMobile(language, 'mobile.flows.approval2');
  return status;
}

export function formatTriggerLabel(trigger: string | undefined, language: MobileLanguage): string {
  if (trigger === 'schedule_trial') return tMobile(language, 'mobile.flows.triggerTrial');
  if (trigger === 'schedule') return tMobile(language, 'mobile.flows.triggerScheduled');
  if (trigger === 'object_call') return tMobile(language, 'mobile.flows.triggerBotCall');
  return tMobile(language, 'mobile.flows.triggerManual');
}

export function normalizeFlowRunTriggerCategory(trigger: string | undefined): Exclude<FlowTriggerFilter, 'all'> {
  if (trigger === 'schedule' || trigger === 'schedule_trial') return 'schedule';
  if (trigger === 'object_call') return 'object_call';
  return 'flow_manual';
}

export function hasMultipleFlowRunTriggers(runs: readonly MobileFlowRunRecord[]): boolean {
  const seen = new Set<string>();
  for (const run of runs) {
    seen.add(normalizeFlowRunTriggerCategory(run.request?.trigger));
    if (seen.size > 1) return true;
  }
  return false;
}

export function extractQueuedFlowRuns(runs: readonly MobileFlowRunRecord[]): MobileFlowRunRecord[] {
  return runs
    .filter((run) => run.status === 'queued')
    .sort((a, b) => Number(Boolean(b.restorePaused)) - Number(Boolean(a.restorePaused)) || a.createdAt - b.createdAt);
}

export function formatDuration(startedAt?: number, endedAt?: number, now = Date.now()): string {
  return formatCompactDuration(startedAt, endedAt, { now });
}

export function summarizeInput(input: Record<string, unknown> | undefined): string {
  if (!input) return '';
  return Object.entries(input)
    .filter(
      ([key, value]) =>
        value !== undefined && value !== null && value !== '' && !/token|password|secret|key|credential/i.test(key),
    )
    .slice(0, 2)
    .map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)
    .join(' · ')
    .slice(0, 56);
}

export function stepKindLabel(kind: FlowStepKindShared, lang: MobileLanguage): string {
  switch (kind) {
    case 'object_call':
      return tMobile(lang, 'domain.nav.bot');
    case 'flow_call':
      return tMobile(lang, 'mobile.flows.subFlow2');
    case 'tool':
      return tMobile(lang, 'mobile.flows.tool');
    case 'condition':
      return tMobile(lang, 'mobile.flows.condition');
    case 'approval':
      return tMobile(lang, 'mobile.flows.approval3');
    case 'map':
      return tMobile(lang, 'mobile.flows.batchMap');
    default:
      return tMobile(lang, 'mobile.flows.step5');
  }
}

export function filterFlowRuns(
  runs: readonly MobileFlowRunRecord[],
  runFilter: RunFilter,
  triggerFilter: FlowTriggerFilter = 'all',
): MobileFlowRunRecord[] {
  return runs.filter((run) => {
    if (triggerFilter !== 'all' && normalizeFlowRunTriggerCategory(run.request?.trigger) !== triggerFilter) {
      return false;
    }
    if (runFilter === 'active') {
      return ['running', 'queued', 'preparing', 'waiting_approval', 'waiting_input'].includes(run.status);
    }
    if (runFilter === 'attention') {
      return ['failed', 'error', 'partial', 'interrupted', 'cancelled', 'waiting_approval', 'waiting_input'].includes(
        run.status,
      );
    }
    return true;
  });
}

export function resolveLatestFlowStepResults(
  isLiveActive: boolean,
  liveStepResults: Record<string, FlowStepExecutionState> | undefined,
  history: readonly MobileFlowRunRecord[],
): Record<string, FlowStepExecutionState> | undefined {
  if (isLiveActive && liveStepResults && typeof liveStepResults === 'object') {
    return liveStepResults;
  }
  const first = history[0]?.result?.stepResults;
  if (first && typeof first === 'object' && !Array.isArray(first)) {
    return first as Record<string, FlowStepExecutionState>;
  }
  return undefined;
}

export function buildAddStepGraphOps(params: {
  steps?: readonly MobileFlowStepSummary[];
  edges?: readonly FlowEdge[];
  kind: FlowStepKindShared;
  language: MobileLanguage;
}): FlowGraphOp[] {
  const steps = params.steps ?? [];
  const edges = params.edges ?? [];
  const stepNum = steps.length + 1;
  const lastStep = steps[steps.length - 1];
  const isDualBranchSource = lastStep?.kind === 'condition' || lastStep?.kind === 'approval';
  let branch: 'yes' | 'no' | undefined;
  let shouldConnect = Boolean(lastStep);
  if (lastStep && isDualBranchSource) {
    const existingOut = edges.filter((e) => e.from === lastStep.id);
    const hasYes = existingOut.some((e) => e.branch === 'yes') || Boolean(lastStep.onTrueStepId);
    const hasNo = existingOut.some((e) => e.branch === 'no') || Boolean(lastStep.onFalseStepId);
    if (!hasYes) branch = 'yes';
    else if (!hasNo) branch = 'no';
    else shouldConnect = false;
  }
  return [
    {
      op: 'add',
      ref: 'new_step',
      kind: params.kind,
      title: `${stepKindLabel(params.kind, params.language)} ${stepNum}`,
      instruction:
        params.kind === 'map'
          ? tMobile(params.language, 'mobile.flows.batchMapInstructionDefault', {
              itemPath: '{{item_path}}',
              itemIndex: '{{item_index}}',
              itemTotal: '{{item_total}}',
            })
          : tMobile(params.language, 'mobile.flows.describeWhatThisStepShould'),
      required: true,
      ...(params.kind === 'condition' ? { conditionExpr: 'score >= 80' } : {}),
      ...(params.kind === 'approval'
        ? { approvalPrompt: tMobile(params.language, 'mobile.flows.approvalPrompt') }
        : {}),
      ...(params.kind === 'map'
        ? {
            mapSource: { kind: 'project_glob' as const, glob: '**/*.md' },
            mapConcurrency: 2,
            mapMaxItems: 50,
            mapErrorPolicy: 'continue_on_error' as const,
          }
        : {}),
    },
    ...(shouldConnect && lastStep
      ? [{ op: 'connect' as const, from: lastStep.id, to: 'new_step', ...(branch ? { branch } : {}) }]
      : []),
    { op: 'tidy' },
  ];
}
