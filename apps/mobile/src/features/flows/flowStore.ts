import { type EntityAvatarConfig, resolveFlowAvatar } from '@tidehand/avatar-kit';
import type { ScheduleChannelDelivery, ScheduleChannelDeliveryReceipt } from '@tidehand/remote-protocol';
import { translateForShared, type SupportedLocale } from '@tidehand/i18n';
import { enSharedCatalog, type SharedStaticKey } from '@tidehand/i18n/shared';
import {
  buildInitialFlowInputValues,
  detectLoopEdges,
  formatRemoteScheduleHuman,
  normalizeFlowInputFields,
  normalizeFlowInputPresets,
  prepareFlowInputPayload,
  resolveFlowGraph,
  type FlowEdge,
  type FlowExecutionMode,
  type FlowGraphLayout,
  type FlowGraphOp,
  type FlowInputFieldType,
  type FlowInputPresetItem,
  type FlowInputValidationError,
  type FlowMapErrorPolicy,
  type FlowMapSource,
  type FlowPoint,
  type FlowStepExecutionState,
  type FlowStepKindShared,
  type FlowStepUsageSummary,
  type NormalizedFlowInputField,
  type RemoteRpcClient,
  type RemoteScheduleSummaryInput,
} from '@tidehand/remote-protocol';
import type { MobileFlowTemplate } from '../bots/controlAndInsightsStore';

export type MobileFlowInputField = NormalizedFlowInputField;
export type MobileFlowInputPreset = FlowInputPresetItem;
export type MobileFlowOutputMode = 'markdown' | 'json' | 'table';
export type MobileFlowNotifyPolicy = 'always' | 'on_error_only' | 'never';
export type MobileFlowPreRunGuardMode = 'none' | 'workspace_changed' | 'git_dirty' | 'file_exists';
export interface MobileFlowPreRunGuard {
  mode: MobileFlowPreRunGuardMode;
  path?: string;
  applyOnManual?: boolean;
}
export type MobileFlowStepKind = FlowStepKindShared;
export type MobileFlowStepExecutionState = FlowStepExecutionState;

export type MobileScheduleReadinessBlockerCode =
  | 'EXECUTOR_ASK_POLICY'
  | 'BOT_NOT_TRUSTED_FOR_SCHEDULE'
  | 'FLOW_NOT_TRUSTED_FOR_SCHEDULE'
  | 'FLOW_UNPINNED_DELEGATION_STEP'
  | 'FLOW_CHILD_BOT_NOT_TRUSTED'
  | 'FLOW_CHILD_FLOW_NOT_TRUSTED'
  | 'FLOW_APPROVAL_STEP_BLOCKED'
  | 'FLOW_MCP_GRANT_MISSING'
  | 'FLOW_MCP_SERVER_UNHEALTHY'
  | 'FLOW_MCP_DRIFT_DETECTED'
  | 'FLOW_MCP_IRREVERSIBLE_TOOL'
  | 'WORKSPACE_SKILLS_UNTRUSTED'
  | 'FLOW_NESTING_DEPTH_EXCEEDED'
  | 'FLOW_CHILD_PRIVILEGE_DRIFT';

export interface MobileScheduleReadinessBlocker {
  code: MobileScheduleReadinessBlockerCode;
  severity: 'blocking' | 'warning';
  executor: { kind: 'bot' | 'flow'; id: string };
  executorName: string;
  currentPolicy: 'ask' | 'workspace_auto' | 'trusted';
  canUpgradeToTrusted: boolean;
  stepId?: string;
  stepTitle?: string;
  toolName?: string;
  serverId?: string;
  serverName?: string;
}

export interface MobileScheduleReadinessReport {
  ready: boolean;
  target: { kind: 'bot' | 'flow'; id: string };
  targetName: string;
  blockers: MobileScheduleReadinessBlocker[];
}

export interface MobileFlowStepSummary {
  id: string;
  title?: string;
  instruction: string;
  required?: boolean;
  kind?: MobileFlowStepKind;
  targetBotId?: string;
  targetFlowId?: string;
  toolName?: string;
  repeatable?: boolean;
  conditionExpr?: string;
  onTrueStepId?: string;
  onFalseStepId?: string;
  approvalPrompt?: string;
  answerSpec?: string;
  maxIterations?: number;
  mapSource?: FlowMapSource;
  mapConcurrency?: number;
  mapMaxItems?: number;
  mapErrorPolicy?: FlowMapErrorPolicy;
  mapItemRetries?: number;
  mapOutputKey?: string;
  position?: FlowPoint;
}

export interface MobileFlowHandoffLink {
  targetKind: 'bot' | 'group';
  targetId: string;
  targetName: string;
  sessionId: string;
  createdAt: number;
}

export interface MobileFlowRunRecord {
  id: string;
  status: string;
  lastSeq?: number;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  updatedAt?: number;
  text?: string;
  reasoning?: string;
  error?: string;
  errorDetail?: string | Record<string, unknown>;
  request?: {
    trigger?: string;
    input?: Record<string, unknown>;
  };
  actualModel?: Record<string, unknown>;
  usage?: FlowStepUsageSummary;
  restorePaused?: boolean;
  restorePauseReason?: string;
  result?: Record<string, unknown>;
  uiBlocks?: Array<Record<string, unknown>>;
  steps?: Array<{
    id?: string;
    name?: string;
    label?: string;
    title?: string;
    status?: string;
    summary?: string;
    error?: string;
  }>;
}

export interface MobileFlowGroup {
  id: string;
  version: number;
  name: string;
  order: number;
  createdAt: number;
  updatedAt: number;
}

export interface MobileFlowSummary {
  id: string;
  version: number;
  name: string;
  goal?: string;
  avatar?: EntityAvatarConfig;
  groupId?: string;
  output?: string;
  completion?: string;
  outputMode?: MobileFlowOutputMode;
  permissionPolicy?: 'ask' | 'workspace_auto' | 'trusted';
  selection?: Record<string, unknown>;
  notifyPolicy?: MobileFlowNotifyPolicy;
  preRunGuard?: MobileFlowPreRunGuard;
  hasWorkspace?: boolean;
  workspaceLabel?: string;
  allowShell?: boolean;
  allowWorkspaceWrite?: boolean;
  allowWebSearch?: boolean;
  silentWhenNoUpdate?: boolean;
  archived?: boolean;
  steps?: MobileFlowStepSummary[];
  edges?: FlowEdge[];
  layout?: FlowGraphLayout;
  executionMode?: FlowExecutionMode;
  paused?: boolean;
  inputFields?: MobileFlowInputField[];
  inputPresets?: MobileFlowInputPreset[];
  latestRunStatus?: string;
  latestRunAt?: number;
  latestRunId?: string;
  activeRunStatus?: string;
  activeStepProgress?: string;
  updatedAt?: number;
  /** Sanitized offline-cache fallback metadata used before live Flow detail loads. */
  cachedStepCount?: number;
  cachedHasInputs?: boolean;
}

export type MobileScheduleOccurrenceTrigger = 'schedule' | 'schedule_trial';

export interface MobileScheduleLastOccurrence {
  status: 'claimed' | 'skipped' | 'missed' | 'blocked';
  trigger?: MobileScheduleOccurrenceTrigger;
  runStatus?: string;
  nominalLocal?: string;
  actualStartedAt?: number;
  scheduledForUtc?: number;
  runId?: string;
  reason?: string;
}

export interface MobileScheduleSummary extends RemoteScheduleSummaryInput {
  id: string;
  version: number;
  name: string;
  ownerPrincipalId?: string;
  owner?: { kind: 'bot' | 'flow'; id: string };
  mode?: 'bot' | 'flow';
  targetId?: string;
  sessionId?: string;
  instruction?: string;
  input?: Record<string, unknown>;
  timeZone?: string;
  enabled: boolean;
  catchUp?: boolean;
  silentByDefault?: boolean;
  channelDelivery?: ScheduleChannelDelivery;
  modelOverride?: Record<string, unknown>;
  nextAt?: number;
  lastOutcome?: string;
  lastOccurrence?: MobileScheduleLastOccurrence;
}

export interface MobileScheduleOccurrence {
  id: string;
  scheduleId: string;
  scheduleVersion: number;
  scheduledForUtc?: number;
  nominalLocal: string;
  status: 'claimed' | 'skipped' | 'missed' | 'blocked';
  trigger?: MobileScheduleOccurrenceTrigger;
  actualStartedAt?: number;
  reason?: string;
  runId?: string;
  channelDeliveries?: ScheduleChannelDeliveryReceipt[];
  runStatus?: string;
}

/**
 * Normalizes a raw host `Flow` DTO into `MobileFlowSummary`, bridging desktop
 * `FlowField` (`name`/`textarea`/`multiple`/`file`/`image`/`json`/`directory`)
 * and legacy mobile `{ key, label, multiline }` shapes cleanly (BUG-1).
 */
export function normalizeMobileFlow(raw: unknown): MobileFlowSummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : '';
  if (!id) return null;

  const inputFields = normalizeFlowInputFields(obj.inputFields);
  const inputPresets = normalizeFlowInputPresets(obj.inputPresets);
  const outputMode: MobileFlowOutputMode | undefined =
    obj.outputMode === 'json' || obj.outputMode === 'table' || obj.outputMode === 'markdown'
      ? obj.outputMode
      : undefined;
  const VALID_STEP_KINDS = new Set<MobileFlowStepKind>([
    'instruction',
    'object_call',
    'tool',
    'condition',
    'approval',
    'flow_call',
    'map',
  ]);
  const steps: MobileFlowStepSummary[] | undefined = Array.isArray(obj.steps)
    ? obj.steps
        .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
        .map((s, idx) => {
          const rawPos = s.position && typeof s.position === 'object' ? (s.position as Record<string, unknown>) : null;
          const position: FlowPoint | undefined =
            rawPos &&
            typeof rawPos.x === 'number' &&
            Number.isFinite(rawPos.x) &&
            typeof rawPos.y === 'number' &&
            Number.isFinite(rawPos.y)
              ? { x: rawPos.x, y: rawPos.y }
              : undefined;
          const kind: MobileFlowStepKind =
            typeof s.kind === 'string' && VALID_STEP_KINDS.has(s.kind as MobileFlowStepKind)
              ? (s.kind as MobileFlowStepKind)
              : 'instruction';
          const rawMapSrc =
            s.mapSource && typeof s.mapSource === 'object' && !Array.isArray(s.mapSource)
              ? (s.mapSource as Record<string, unknown>)
              : null;
          const mapSource: FlowMapSource | undefined =
            rawMapSrc?.kind === 'project_glob' && typeof rawMapSrc.glob === 'string' && rawMapSrc.glob.trim()
              ? {
                  kind: 'project_glob',
                  glob: rawMapSrc.glob.trim(),
                  ...(typeof rawMapSrc.baseDir === 'string' && rawMapSrc.baseDir.trim()
                    ? { baseDir: rawMapSrc.baseDir.trim() }
                    : {}),
                }
              : rawMapSrc?.kind === 'upstream_array'
                ? {
                    kind: 'upstream_array',
                    ...(typeof rawMapSrc.field === 'string' && rawMapSrc.field.trim()
                      ? { field: rawMapSrc.field.trim() }
                      : {}),
                    ...(typeof rawMapSrc.fromStepId === 'string' && rawMapSrc.fromStepId.trim()
                      ? { fromStepId: rawMapSrc.fromStepId.trim() }
                      : {}),
                  }
                : undefined;
          return {
            id: typeof s.id === 'string' ? s.id : `step-${idx}`,
            ...(typeof s.title === 'string' && s.title.trim() ? { title: s.title.trim() } : {}),
            instruction: typeof s.instruction === 'string' ? s.instruction : '',
            required: s.required !== false,
            kind,
            ...(typeof s.targetBotId === 'string' ? { targetBotId: s.targetBotId } : {}),
            ...(typeof s.targetFlowId === 'string' ? { targetFlowId: s.targetFlowId } : {}),
            ...(typeof s.toolName === 'string' ? { toolName: s.toolName } : {}),
            ...(s.repeatable === true ? { repeatable: true } : {}),
            ...(typeof s.conditionExpr === 'string' ? { conditionExpr: s.conditionExpr } : {}),
            ...(typeof s.onTrueStepId === 'string' ? { onTrueStepId: s.onTrueStepId } : {}),
            ...(typeof s.onFalseStepId === 'string' ? { onFalseStepId: s.onFalseStepId } : {}),
            ...(typeof s.approvalPrompt === 'string' ? { approvalPrompt: s.approvalPrompt } : {}),
            ...(typeof s.answerSpec === 'string' ? { answerSpec: s.answerSpec } : {}),
            ...(typeof s.maxIterations === 'number' && Number.isFinite(s.maxIterations)
              ? { maxIterations: s.maxIterations }
              : {}),
            ...(mapSource ? { mapSource } : {}),
            ...(typeof s.mapConcurrency === 'number' && Number.isFinite(s.mapConcurrency)
              ? { mapConcurrency: s.mapConcurrency }
              : {}),
            ...(typeof s.mapMaxItems === 'number' && Number.isFinite(s.mapMaxItems)
              ? { mapMaxItems: s.mapMaxItems }
              : {}),
            ...(s.mapErrorPolicy === 'fail_fast' || s.mapErrorPolicy === 'continue_on_error'
              ? { mapErrorPolicy: s.mapErrorPolicy }
              : {}),
            ...(typeof s.mapItemRetries === 'number' && Number.isFinite(s.mapItemRetries)
              ? { mapItemRetries: s.mapItemRetries }
              : {}),
            ...(typeof s.mapOutputKey === 'string' && s.mapOutputKey.trim()
              ? { mapOutputKey: s.mapOutputKey.trim() }
              : {}),
            ...(position ? { position } : {}),
          };
        })
    : undefined;

  const edges: FlowEdge[] | undefined = Array.isArray(obj.edges)
    ? obj.edges
        .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object'))
        .map((e, idx) => ({
          id: typeof e.id === 'string' && e.id.trim() ? e.id.trim() : `edge-${idx}`,
          from: typeof e.from === 'string' ? e.from : '',
          to: typeof e.to === 'string' ? e.to : '',
          ...(e.branch === 'yes' || e.branch === 'no' ? { branch: e.branch as 'yes' | 'no' } : {}),
        }))
        .filter((e) => Boolean(e.from && e.to))
    : undefined;

  const rawLayout = obj.layout && typeof obj.layout === 'object' ? (obj.layout as Record<string, unknown>) : null;
  const layout: FlowGraphLayout | undefined = rawLayout ? (rawLayout as FlowGraphLayout) : undefined;
  const executionMode: FlowExecutionMode | undefined =
    obj.executionMode === 'dag' || obj.executionMode === 'single_turn' ? obj.executionMode : undefined;
  const permissionPolicy: 'ask' | 'workspace_auto' | 'trusted' | undefined =
    obj.permissionPolicy === 'ask' || obj.permissionPolicy === 'workspace_auto' || obj.permissionPolicy === 'trusted'
      ? obj.permissionPolicy
      : undefined;
  const notifyPolicy: MobileFlowNotifyPolicy | undefined =
    obj.notifyPolicy === 'always' || obj.notifyPolicy === 'on_error_only' || obj.notifyPolicy === 'never'
      ? obj.notifyPolicy
      : undefined;
  const rawGuard =
    obj.preRunGuard && typeof obj.preRunGuard === 'object' && !Array.isArray(obj.preRunGuard)
      ? (obj.preRunGuard as Record<string, unknown>)
      : null;
  const preRunGuard: MobileFlowPreRunGuard | undefined =
    rawGuard &&
    (rawGuard.mode === 'none' ||
      rawGuard.mode === 'workspace_changed' ||
      rawGuard.mode === 'git_dirty' ||
      rawGuard.mode === 'file_exists')
      ? {
          mode: rawGuard.mode,
          ...(typeof rawGuard.path === 'string' && rawGuard.path.trim() ? { path: rawGuard.path.trim() } : {}),
          ...(rawGuard.applyOnManual === true ? { applyOnManual: true } : {}),
        }
      : undefined;
  const selection =
    obj.selection && typeof obj.selection === 'object' && !Array.isArray(obj.selection)
      ? (obj.selection as Record<string, unknown>)
      : undefined;

  return {
    id,
    version: typeof obj.version === 'number' ? obj.version : 1,
    name: typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : id,
    goal: typeof obj.goal === 'string' ? obj.goal : undefined,
    avatar: resolveFlowAvatar({ id, avatar: obj.avatar }),
    ...(typeof obj.groupId === 'string' && obj.groupId.trim() ? { groupId: obj.groupId.trim() } : {}),
    output: typeof obj.output === 'string' ? obj.output : undefined,
    completion: typeof obj.completion === 'string' ? obj.completion : undefined,
    outputMode,
    ...(obj.allowWebSearch === true ? { allowWebSearch: true } : {}),
    ...(typeof obj.allowShell === 'boolean' ? { allowShell: obj.allowShell } : {}),
    ...(obj.allowWorkspaceWrite === true ? { allowWorkspaceWrite: true } : {}),
    ...(permissionPolicy ? { permissionPolicy } : {}),
    ...(selection ? { selection } : {}),
    ...(notifyPolicy ? { notifyPolicy } : {}),
    ...(preRunGuard ? { preRunGuard } : {}),
    ...(typeof obj.hasWorkspace === 'boolean' ? { hasWorkspace: obj.hasWorkspace } : {}),
    ...(typeof obj.workspaceLabel === 'string' && obj.workspaceLabel.trim()
      ? { workspaceLabel: obj.workspaceLabel.trim() }
      : {}),
    ...(obj.silentWhenNoUpdate === true ? { silentWhenNoUpdate: true } : {}),
    ...(obj.archived === true ? { archived: true } : {}),
    steps,
    ...(edges !== undefined ? { edges } : {}),
    ...(layout ? { layout } : {}),
    ...(executionMode ? { executionMode } : {}),
    ...(obj.paused === true ? { paused: true } : {}),
    inputFields,
    inputPresets,
    latestRunStatus: typeof obj.latestRunStatus === 'string' ? obj.latestRunStatus : undefined,
    ...(typeof obj.latestRunAt === 'number' ? { latestRunAt: obj.latestRunAt } : {}),
    ...(typeof obj.latestRunId === 'string' && obj.latestRunId ? { latestRunId: obj.latestRunId } : {}),
    ...(typeof obj.activeRunStatus === 'string' && obj.activeRunStatus ? { activeRunStatus: obj.activeRunStatus } : {}),
    ...(typeof obj.activeStepProgress === 'string' && obj.activeStepProgress
      ? { activeStepProgress: obj.activeStepProgress }
      : {}),
    ...(typeof obj.updatedAt === 'number' ? { updatedAt: obj.updatedAt } : {}),
  };
}

export function normalizeMobileFlowList(raw: unknown): MobileFlowSummary[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(normalizeMobileFlow).filter((item): item is MobileFlowSummary => Boolean(item));
}

function translateOptionalSharedKey(key: unknown, language: SupportedLocale): string | undefined {
  if (typeof key !== 'string') return undefined;
  const trimmed = key.trim();
  if (!trimmed || !Object.hasOwn(enSharedCatalog, trimmed)) return undefined;
  return translateForShared(language)(trimmed as SharedStaticKey);
}

/**
 * Normalizes a host Flow template DTO (`flows.templates` returns `nameKey`/`descriptionKey`,
 * while `onboarding.templates` returns localized `name`/`description`) into a safe, localized
 * `MobileFlowTemplate` so template pills never render blank or pass `undefined` into form state.
 */
export function normalizeMobileFlowTemplate(raw: unknown, language: SupportedLocale): MobileFlowTemplate | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : '';
  if (!id) return null;

  const rawName = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : undefined;
  const nameKey = typeof obj.nameKey === 'string' && obj.nameKey.trim() ? obj.nameKey.trim() : undefined;
  const name = rawName ?? translateOptionalSharedKey(nameKey, language) ?? id;

  const rawDesc = typeof obj.description === 'string' && obj.description.trim() ? obj.description.trim() : undefined;
  const descriptionKey =
    typeof obj.descriptionKey === 'string' && obj.descriptionKey.trim() ? obj.descriptionKey.trim() : undefined;
  const description = rawDesc ?? translateOptionalSharedKey(descriptionKey, language);

  const outputMode: MobileFlowOutputMode | undefined =
    obj.outputMode === 'json' || obj.outputMode === 'table' || obj.outputMode === 'markdown'
      ? obj.outputMode
      : undefined;

  const VALID_TEMPLATE_STEP_KINDS = new Set(['instruction', 'object_call', 'tool', 'condition', 'approval']);
  const steps = Array.isArray(obj.steps)
    ? obj.steps
        .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object' && !Array.isArray(s)))
        .map((s, idx) => {
          const kind =
            typeof s.kind === 'string' && VALID_TEMPLATE_STEP_KINDS.has(s.kind)
              ? (s.kind as MobileFlowTemplate['steps'][number]['kind'])
              : 'instruction';
          return {
            id: typeof s.id === 'string' && s.id.trim() ? s.id.trim() : `step_${idx + 1}`,
            ...(typeof s.title === 'string' && s.title.trim() ? { title: s.title.trim() } : {}),
            instruction: typeof s.instruction === 'string' ? s.instruction : '',
            kind,
            required: s.required !== false,
          };
        })
    : [];

  const inputFields = Array.isArray(obj.inputFields)
    ? obj.inputFields.filter((f): f is Record<string, unknown> =>
        Boolean(f && typeof f === 'object' && !Array.isArray(f)),
      )
    : undefined;

  return {
    id,
    name,
    ...(nameKey ? { nameKey } : {}),
    ...(description ? { description } : {}),
    ...(descriptionKey ? { descriptionKey } : {}),
    ...(typeof obj.category === 'string' && obj.category.trim() ? { category: obj.category.trim() } : {}),
    goal: typeof obj.goal === 'string' ? obj.goal : '',
    steps,
    ...(inputFields ? { inputFields } : {}),
    ...(typeof obj.output === 'string' ? { output: obj.output } : {}),
    ...(typeof obj.completion === 'string' ? { completion: obj.completion } : {}),
    ...(outputMode ? { outputMode } : {}),
    ...(obj.silentWhenNoUpdate === true ? { silentWhenNoUpdate: true } : {}),
    ...(typeof obj.suggestedCron === 'string' && obj.suggestedCron.trim()
      ? { suggestedCron: obj.suggestedCron.trim() }
      : {}),
  };
}

export function normalizeMobileFlowTemplates(raw: unknown, language: SupportedLocale): MobileFlowTemplate[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((entry) => normalizeMobileFlowTemplate(entry, language))
    .filter((item): item is MobileFlowTemplate => Boolean(item));
}

/**
 * Client-side validator for dynamic Flow `inputFields` before dispatching
 * `flows.start` (M11 §3.2). Returns a map of field name -> error code.
 */
export function validateFlowInputs(
  fields: readonly (MobileFlowInputField | Record<string, unknown>)[],
  values: Record<string, unknown>,
): Record<string, FlowInputValidationError> {
  return prepareFlowInputPayload(fields, values).errors;
}

export { buildInitialFlowInputValues, prepareFlowInputPayload };

function deriveLastOutcomeFromOccurrence(occ: MobileScheduleLastOccurrence | undefined): string | undefined {
  if (!occ) return undefined;
  if (occ.runStatus === 'failed') return 'failed';
  if (occ.status === 'blocked' || occ.status === 'missed' || occ.status === 'skipped') return occ.status;
  if (occ.runStatus === 'completed' || occ.runStatus === 'succeeded') return 'succeeded';
  return undefined;
}

/**
 * Normalizes desktop host `schedules.list` payloads (which return `{ rules, occurrences }`)
 * as well as flat `MobileScheduleSummary[]` arrays from `remote.syncSnapshot` into a safe array,
 * merging the latest occurrence summary onto each rule for backward compatibility with older hosts.
 */
export function normalizeScheduleList(raw: unknown): MobileScheduleSummary[] {
  const rawObj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  const list = Array.isArray(raw) ? raw : rawObj && Array.isArray(rawObj.rules) ? rawObj.rules : [];
  const occurrences = rawObj && Array.isArray(rawObj.occurrences) ? rawObj.occurrences : [];

  const latestBySchedule = new Map<string, MobileScheduleLastOccurrence>();
  for (const entry of occurrences) {
    if (!entry || typeof entry !== 'object') continue;
    const occ = entry as Record<string, unknown>;
    const sid = typeof occ.scheduleId === 'string' ? occ.scheduleId : '';
    if (!sid) continue;
    const occTime = Number(occ.actualStartedAt ?? occ.scheduledForUtc ?? 0);
    const occNominal = typeof occ.nominalLocal === 'string' ? occ.nominalLocal : '';
    const prev = latestBySchedule.get(sid);
    const prevTime = prev ? Number(prev.actualStartedAt ?? prev.scheduledForUtc ?? 0) : -1;
    const prevNominal = prev?.nominalLocal ?? '';
    if (!prev || occTime > prevTime || (occTime === prevTime && occNominal.localeCompare(prevNominal) > 0)) {
      const status =
        occ.status === 'skipped' || occ.status === 'missed' || occ.status === 'blocked' ? occ.status : 'claimed';
      latestBySchedule.set(sid, {
        status,
        ...(occ.trigger === 'schedule_trial' ? { trigger: 'schedule_trial' } : {}),
        ...(typeof occ.runStatus === 'string' ? { runStatus: occ.runStatus } : {}),
        ...(typeof occ.nominalLocal === 'string' ? { nominalLocal: occ.nominalLocal } : {}),
        ...(typeof occ.actualStartedAt === 'number' ? { actualStartedAt: occ.actualStartedAt } : {}),
        ...(typeof occ.scheduledForUtc === 'number' ? { scheduledForUtc: occ.scheduledForUtc } : {}),
        ...(typeof occ.runId === 'string' ? { runId: occ.runId } : {}),
        ...(typeof occ.reason === 'string' ? { reason: occ.reason } : {}),
      });
    }
  }

  return list
    .filter((item): item is MobileScheduleSummary =>
      Boolean(item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string'),
    )
    .map((rule) => {
      const mergedOcc = rule.lastOccurrence ?? latestBySchedule.get(rule.id);
      const derivedOutcome = rule.lastOutcome ?? deriveLastOutcomeFromOccurrence(mergedOcc);
      if (!mergedOcc && !derivedOutcome) return rule;
      return {
        ...rule,
        ...(derivedOutcome ? { lastOutcome: derivedOutcome } : {}),
        ...(mergedOcc ? { lastOccurrence: mergedOcc } : {}),
      };
    });
}

/**
 * Mobile Flow & Schedule management controller (M11 + Phase 0 alignment).
 */
export function createFlowController(
  client: RemoteRpcClient,
  makeId: () => string = () => `flw-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
) {
  return {
    async listOverview(): Promise<{ flows: MobileFlowSummary[]; schedules: MobileScheduleSummary[] }> {
      await client.subscribe(['flows:overview']);
      const [rawFlows, rawSchedules] = await Promise.all([
        client.invoke<unknown>('flows.list', { includeArchived: true }),
        client.invoke<unknown>('schedules.list', {}),
      ]);
      const flows = normalizeMobileFlowList(rawFlows);
      const schedules = normalizeScheduleList(rawSchedules);
      return { flows, schedules };
    },

    describeSchedule(rule: MobileScheduleSummary, lang: 'en' | 'zh-CN'): string {
      return formatRemoteScheduleHuman(rule, lang);
    },

    async getFlow(flowId: string): Promise<MobileFlowSummary> {
      const rawFlow = await client.invoke<unknown>('flows.get', { flowId });
      return normalizeMobileFlow(rawFlow) ?? { id: flowId, version: 1, name: flowId };
    },

    async listFlowHistory(flowId: string, limit = 20): Promise<MobileFlowRunRecord[]> {
      const history = await client.invoke<MobileFlowRunRecord[]>('flows.history', { flowId, limit });
      return Array.isArray(history) ? history : [];
    },

    async getFlowDetail(
      flowId: string,
    ): Promise<{ flow: MobileFlowSummary; history: MobileFlowRunRecord[]; historyError?: unknown }> {
      const [flowRes, historyRes] = await Promise.allSettled([
        client.invoke<unknown>('flows.get', { flowId }),
        client.invoke<MobileFlowRunRecord[]>('flows.history', { flowId, limit: 20 }),
      ]);
      if (flowRes.status === 'rejected') {
        throw flowRes.reason;
      }
      const flow = normalizeMobileFlow(flowRes.value) ?? { id: flowId, version: 1, name: flowId };
      if (historyRes.status === 'rejected') {
        return { flow, history: [], historyError: historyRes.reason };
      }
      return { flow, history: Array.isArray(historyRes.value) ? historyRes.value : [] };
    },

    async getFlowVersion(flowId: string, version: number): Promise<MobileFlowSummary | null> {
      const raw = await client.invoke<{ definition?: unknown } | Record<string, unknown>>('flows.version', {
        flowId,
        version,
      });
      const def = raw && typeof raw === 'object' && 'definition' in raw ? raw.definition : raw;
      return normalizeMobileFlow(def);
    },

    async startFlow(params: {
      flowId: string;
      input: Record<string, unknown>;
      attachmentIds?: string[];
      fields?: readonly (MobileFlowInputField | Record<string, unknown>)[];
      fromStepId?: string;
      onlyStepId?: string;
      modelOverride?: Record<string, unknown>;
    }): Promise<{ runId: string }> {
      let inputPayload = params.input;
      if (params.fields?.length) {
        const prepared = prepareFlowInputPayload(params.fields, params.input);
        if (Object.keys(prepared.errors).length > 0) {
          throw Object.assign(new Error('FLOW_INPUT_INVALID'), {
            code: 'FLOW_INPUT_REQUIRED',
            details: prepared.errors,
          });
        }
        inputPayload = prepared.payload;
      }
      const res = await client.invoke<{ runId: string }>('flows.start', {
        flowId: params.flowId,
        input: inputPayload,
        requestId: makeId(),
        ...(params.attachmentIds?.length ? { attachmentIds: params.attachmentIds } : {}),
        ...(params.fromStepId ? { fromStepId: params.fromStepId } : {}),
        ...(params.onlyStepId ? { onlyStepId: params.onlyStepId } : {}),
        ...(params.modelOverride ? { modelOverride: params.modelOverride } : {}),
      });
      if (res?.runId) {
        await client.subscribe([`run:${res.runId}`]);
      }
      return res;
    },

    async rerun(
      runId: string,
      options?: { fromStepId?: string; onlyStepId?: string; modelOverride?: Record<string, unknown> },
    ) {
      const res = await client.invoke<{ runId: string }>('flows.rerun', {
        runId,
        reuseInput: true,
        requestId: makeId(),
        ...(options?.fromStepId ? { fromStepId: options.fromStepId } : {}),
        ...(options?.onlyStepId ? { onlyStepId: options.onlyStepId } : {}),
        ...(options?.modelOverride ? { modelOverride: options.modelOverride } : {}),
      });
      if (res?.runId) await client.subscribe([`run:${res.runId}`]);
      return res;
    },

    async setPaused(flowId: string, expectedVersion: number, paused: boolean): Promise<MobileFlowSummary | null> {
      const raw = await client.invoke<unknown>('flows.setPaused', {
        flowId,
        expectedVersion,
        paused,
      });
      return normalizeMobileFlow(raw);
    },

    async applyOps(
      flowId: string,
      expectedVersion: number,
      ops: readonly FlowGraphOp[],
    ): Promise<MobileFlowSummary | null> {
      const raw = await client.invoke<unknown>('flows.applyOps', {
        flowId,
        expectedVersion,
        ops,
      });
      return normalizeMobileFlow(raw);
    },

    async exportFile(
      flowId: string,
    ): Promise<{ formatVersion: number; exportedAt: string; flow: Record<string, unknown> }> {
      return client.invoke<{ formatVersion: number; exportedAt: string; flow: Record<string, unknown> }>(
        'flows.exportFile',
        { flowId },
      );
    },

    async importFile(
      payload: Record<string, unknown>,
      name?: string,
    ): Promise<{ flow: MobileFlowSummary | null; pausedByDefault: boolean; warnings?: string[] }> {
      const res = await client.invoke<{ flow?: unknown; pausedByDefault?: boolean; warnings?: string[] }>(
        'flows.importFile',
        {
          payload,
          ...(name ? { name } : {}),
        },
      );
      return {
        flow: normalizeMobileFlow(res?.flow),
        pausedByDefault: res?.pausedByDefault !== false,
        ...(Array.isArray(res?.warnings)
          ? { warnings: res.warnings.filter((w): w is string => typeof w === 'string') }
          : {}),
      };
    },

    async cancelRun(runId: string) {
      return client.invoke('runs.cancel', { runId });
    },

    async resumePausedRun(runId: string) {
      return client.invoke('runs.resumePausedQueue', { runId });
    },

    async handoffToBot(
      runId: string,
      botId: string,
      options?: {
        targetKind?: 'bot' | 'group';
        groupChatId?: string;
        sessionMode?: 'new' | 'latest';
        note?: string;
      },
    ) {
      const targetKind = options?.targetKind ?? (options?.groupChatId ? 'group' : 'bot');
      return client.invoke<{
        targetKind?: 'bot' | 'group';
        botId?: string;
        groupChatId?: string;
        sessionId?: string;
        groupSessionId?: string;
        roundId?: string;
        runId?: string;
        runIds?: string[];
        round?: { id?: string; activeRunIds?: string[]; targetBotIds?: string[] };
      }>('flows.handoffToBot', {
        runId,
        targetKind,
        ...(targetKind === 'group' ? { groupChatId: options?.groupChatId ?? botId } : { botId }),
        ...(options?.sessionMode ? { sessionMode: options.sessionMode } : {}),
        ...(options?.note ? { note: options.note } : {}),
        requestId: makeId(),
      });
    },

    async setScheduleEnabled(id: string, enabled: boolean, expectedVersion: number) {
      return client.invoke('schedules.setEnabled', { id, enabled, expectedVersion });
    },

    async runScheduleNow(id: string, expectedVersion?: number) {
      return client.invoke<{
        id?: string;
        runId?: string;
        sessionId?: string;
        request?: {
          sessionId?: string;
          target?: { kind?: string; botId?: string; sessionId?: string };
        };
      }>('schedules.runNow', {
        id,
        ...(typeof expectedVersion === 'number' ? { expectedVersion } : {}),
        requestId: makeId(),
      });
    },

    async listScheduleOccurrences(scheduleId: string, limit = 15): Promise<MobileScheduleOccurrence[]> {
      const res = await client.invoke<unknown>('schedules.occurrences', { scheduleId, limit });
      return Array.isArray(res) ? (res as MobileScheduleOccurrence[]) : [];
    },
  };
}

export interface EditableFlowField {
  name: string;
  type: FlowInputFieldType;
  required: boolean;
  optionsText: string;
  defaultValue?: unknown;
  placeholder?: string;
  multiple?: boolean;
}

const MULTIPLE_CAPABLE_FIELD_TYPES = new Set<FlowInputFieldType>(['select', 'file', 'image']);

/**
 * Hydrates Flow input fields into editor rows while faithfully retaining
 * host-configured metadata (`defaultValue`, `placeholder`, `multiple`).
 */
export function hydrateEditableFlowFields(rawFields: readonly unknown[] | undefined): EditableFlowField[] {
  return (rawFields ?? [])
    .filter((raw): raw is Record<string, unknown> => Boolean(raw && typeof raw === 'object'))
    .map((obj) => {
      const name = String(obj.name ?? obj.key ?? '').trim();
      const type = (typeof obj.type === 'string' ? obj.type : 'text') as FlowInputFieldType;
      const opts = Array.isArray(obj.options) ? obj.options.map(String) : [];
      return {
        name,
        type,
        required: obj.required === true,
        optionsText: opts.join(', '),
        ...(obj.defaultValue !== undefined ? { defaultValue: obj.defaultValue } : {}),
        ...(typeof obj.placeholder === 'string' && obj.placeholder.length > 0 ? { placeholder: obj.placeholder } : {}),
        ...(obj.multiple === true ? { multiple: true } : {}),
      };
    })
    .filter((f) => f.name.length > 0);
}

/**
 * Updates an editable input field's type and clears incompatible `defaultValue` / `multiple`
 * while preserving `placeholder`.
 */
export function changeEditableFlowFieldType(field: EditableFlowField, nextType: FlowInputFieldType): EditableFlowField {
  if (field.type === nextType) return field;
  const textCompatible =
    (field.type === 'text' || field.type === 'textarea') && (nextType === 'text' || nextType === 'textarea');
  return {
    ...field,
    type: nextType,
    ...(textCompatible ? {} : { defaultValue: undefined }),
    ...(MULTIPLE_CAPABLE_FIELD_TYPES.has(nextType) ? {} : { multiple: undefined }),
  };
}

/**
 * Serializes editor rows back into host `inputFields` DTOs without clobbering
 * `defaultValue`, `placeholder`, or `multiple`.
 */
export function serializeEditableFlowFields(fields: readonly EditableFlowField[]): Array<Record<string, unknown>> {
  return fields
    .filter((f) => f.name.trim().length > 0)
    .map((f) => {
      const opts = f.optionsText
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean);
      return {
        name: f.name.trim(),
        type: f.type,
        required: f.required,
        ...(f.type === 'select' ? { options: opts.length ? opts : ['default'] } : {}),
        ...(f.defaultValue !== undefined ? { defaultValue: f.defaultValue } : {}),
        ...(typeof f.placeholder === 'string' && f.placeholder.length > 0 ? { placeholder: f.placeholder } : {}),
        ...(f.multiple === true && MULTIPLE_CAPABLE_FIELD_TYPES.has(f.type) ? { multiple: true } : {}),
      };
    });
}

export interface VerticalPipelineLoopRef {
  targetStepId: string;
  targetTitle: string;
  maxIterations?: number;
}

export type VerticalPipelineItem =
  | {
      type: 'step';
      key: string;
      step: MobileFlowStepSummary;
      order: number;
      depth: number;
      loops: VerticalPipelineLoopRef[];
    }
  | {
      type: 'branchHeader';
      key: string;
      branch: 'yes' | 'no';
      depth: number;
    };

/**
 * Orders a Visual Flow DAG into a portrait-friendly vertical pipeline:
 * - Indents `Yes` / `No` branches beneath `condition` / `approval` nodes
 * - Un-indents Diamond Join nodes (non-loop in-degree > 1) back to parent depth
 * - Annotates loop back-edges with the loop target node's `maxIterations` cap
 */
export function buildVerticalPipelineItems(
  rawSteps: readonly MobileFlowStepSummary[] | undefined,
  rawEdges: readonly FlowEdge[] | undefined,
): VerticalPipelineItem[] {
  const stepsList = rawSteps ?? [];
  if (stepsList.length === 0) return [];
  const stepById = new Map(stepsList.map((s) => [s.id, s]));
  const indexById = new Map(stepsList.map((s, idx) => [s.id, idx + 1]));
  const graphSteps = stepsList.map((s) => ({
    id: s.id,
    title: s.title,
    instruction: s.instruction,
    required: s.required !== false,
    kind: s.kind ?? 'instruction',
    onTrueStepId: s.onTrueStepId,
    onFalseStepId: s.onFalseStepId,
    position: s.position,
  }));
  const resolved = resolveFlowGraph(graphSteps, rawEdges);
  const loopIds = detectLoopEdges(resolved.steps, resolved.edges);

  const forwardOut = new Map<string, FlowEdge[]>();
  const loopOut = new Map<string, FlowEdge[]>();
  const forwardInCount = new Map<string, number>();
  for (const edge of resolved.edges) {
    if (loopIds.has(edge.id)) {
      const list = loopOut.get(edge.from) ?? [];
      list.push(edge);
      loopOut.set(edge.from, list);
    } else {
      const list = forwardOut.get(edge.from) ?? [];
      list.push(edge);
      forwardOut.set(edge.from, list);
      forwardInCount.set(edge.to, (forwardInCount.get(edge.to) ?? 0) + 1);
    }
  }

  const roots = stepsList.filter((s) => (forwardInCount.get(s.id) ?? 0) === 0);
  const ordered: VerticalPipelineItem[] = [];
  const visited = new Set<string>();

  function visit(stepId: string, depth: number, deferredJoins: Set<string>) {
    if (visited.has(stepId)) return;
    const step = stepById.get(stepId);
    if (!step) return;
    visited.add(stepId);

    const loops: VerticalPipelineLoopRef[] = (loopOut.get(stepId) ?? []).map((e) => {
      const target = stepById.get(e.to);
      return {
        targetStepId: e.to,
        targetTitle: target?.title?.trim() || e.to,
        maxIterations: target?.maxIterations ?? step.maxIterations,
      };
    });

    ordered.push({
      type: 'step',
      key: `step:${step.id}`,
      step,
      order: indexById.get(step.id) ?? ordered.length + 1,
      depth,
      loops,
    });

    const outgoing = forwardOut.get(stepId) ?? [];
    const isBranching = step.kind === 'condition' || step.kind === 'approval';
    if (isBranching) {
      const branchDeferred = new Set<string>();
      const yesEdges = outgoing.filter((e) => e.branch === 'yes');
      const noEdges = outgoing.filter((e) => e.branch === 'no');
      const otherEdges = outgoing.filter((e) => e.branch !== 'yes' && e.branch !== 'no');
      const branchDepth = Math.min(depth + 1, 2);

      const walkBranchEdge = (toId: string) => {
        if ((forwardInCount.get(toId) ?? 0) > 1) {
          branchDeferred.add(toId);
          return;
        }
        visit(toId, branchDepth, branchDeferred);
      };

      if (yesEdges.length > 0) {
        ordered.push({ type: 'branchHeader', key: `branch:${step.id}:yes`, branch: 'yes', depth: branchDepth });
        for (const e of yesEdges) walkBranchEdge(e.to);
      }
      if (noEdges.length > 0) {
        ordered.push({ type: 'branchHeader', key: `branch:${step.id}:no`, branch: 'no', depth: branchDepth });
        for (const e of noEdges) walkBranchEdge(e.to);
      }
      for (const e of otherEdges) {
        if (depth > 0 && (forwardInCount.get(e.to) ?? 0) > 1) {
          deferredJoins.add(e.to);
        } else {
          visit(e.to, depth, deferredJoins);
        }
      }
      for (const joinId of branchDeferred) {
        if (visited.has(joinId)) continue;
        if (depth > 0 && (forwardInCount.get(joinId) ?? 0) > 2) {
          deferredJoins.add(joinId);
        } else {
          visit(joinId, depth, deferredJoins);
        }
      }
    } else {
      for (const e of outgoing) {
        if (depth > 0 && (forwardInCount.get(e.to) ?? 0) > 1) {
          deferredJoins.add(e.to);
        } else {
          visit(e.to, depth, deferredJoins);
        }
      }
    }
  }

  const rootDeferred = new Set<string>();
  for (const root of roots) visit(root.id, 0, rootDeferred);
  for (const joinId of rootDeferred) {
    if (!visited.has(joinId)) visit(joinId, 0, rootDeferred);
  }
  for (const step of stepsList) {
    if (!visited.has(step.id)) visit(step.id, 0, rootDeferred);
  }
  return ordered;
}
