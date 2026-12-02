import type { EntityAvatarConfig } from '@tidehand/avatar-kit';
import {
  buildInitialFlowInputValues,
  formatRemoteScheduleHuman,
  normalizeFlowInputFields,
  normalizeFlowInputPresets,
  prepareFlowInputPayload,
  type FlowEdge,
  type FlowExecutionMode,
  type FlowGraphLayout,
  type FlowGraphOp,
  type FlowInputPresetItem,
  type FlowInputValidationError,
  type FlowPoint,
  type FlowStepExecutionState,
  type FlowStepKindShared,
  type NormalizedFlowInputField,
  type RemoteRpcClient,
  type RemoteScheduleSummaryInput,
} from '@tidehand/remote-protocol';

export type MobileFlowInputField = NormalizedFlowInputField;
export type MobileFlowInputPreset = FlowInputPresetItem;
export type MobileFlowOutputMode = 'markdown' | 'json' | 'table';
export type MobileFlowStepKind = FlowStepKindShared;
export type MobileFlowStepExecutionState = FlowStepExecutionState;

export interface MobileFlowStepSummary {
  id: string;
  title?: string;
  instruction: string;
  required?: boolean;
  kind?: MobileFlowStepKind;
  targetBotId?: string;
  targetFlowId?: string;
  toolName?: string;
  conditionExpr?: string;
  onTrueStepId?: string;
  onFalseStepId?: string;
  approvalPrompt?: string;
  answerSpec?: string;
  maxIterations?: number;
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
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  updatedAt?: number;
  text?: string;
  error?: string;
  errorDetail?: string;
  request?: {
    trigger?: string;
    input?: Record<string, unknown>;
  };
  actualModel?: Record<string, unknown>;
  result?: Record<string, unknown>;
  steps?: Array<{ id?: string; title?: string; status?: string; summary?: string }>;
}

export interface MobileFlowSummary {
  id: string;
  version: number;
  name: string;
  goal?: string;
  avatar?: EntityAvatarConfig;
  output?: string;
  completion?: string;
  outputMode?: MobileFlowOutputMode;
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
}

export interface MobileScheduleSummary extends RemoteScheduleSummaryInput {
  id: string;
  version: number;
  name: string;
  mode?: 'bot' | 'flow';
  targetId?: string;
  timeZone?: string;
  enabled: boolean;
  nextAt?: number;
  lastOutcome?: string;
}

export interface MobileScheduleOccurrence {
  id: string;
  scheduleId: string;
  scheduleVersion: number;
  scheduledForUtc?: number;
  nominalLocal: string;
  status: 'claimed' | 'skipped' | 'missed' | 'blocked';
  actualStartedAt?: number;
  reason?: string;
  runId?: string;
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
          return {
            id: typeof s.id === 'string' ? s.id : `step-${idx}`,
            ...(typeof s.title === 'string' && s.title.trim() ? { title: s.title.trim() } : {}),
            instruction: typeof s.instruction === 'string' ? s.instruction : '',
            required: s.required !== false,
            kind,
            ...(typeof s.targetBotId === 'string' ? { targetBotId: s.targetBotId } : {}),
            ...(typeof s.targetFlowId === 'string' ? { targetFlowId: s.targetFlowId } : {}),
            ...(typeof s.toolName === 'string' ? { toolName: s.toolName } : {}),
            ...(typeof s.conditionExpr === 'string' ? { conditionExpr: s.conditionExpr } : {}),
            ...(typeof s.onTrueStepId === 'string' ? { onTrueStepId: s.onTrueStepId } : {}),
            ...(typeof s.onFalseStepId === 'string' ? { onFalseStepId: s.onFalseStepId } : {}),
            ...(typeof s.approvalPrompt === 'string' ? { approvalPrompt: s.approvalPrompt } : {}),
            ...(typeof s.answerSpec === 'string' ? { answerSpec: s.answerSpec } : {}),
            ...(typeof s.maxIterations === 'number' && Number.isFinite(s.maxIterations)
              ? { maxIterations: s.maxIterations }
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

  return {
    id,
    version: typeof obj.version === 'number' ? obj.version : 1,
    name: typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : id,
    goal: typeof obj.goal === 'string' ? obj.goal : undefined,
    ...(obj.avatar && typeof obj.avatar === 'object' ? { avatar: obj.avatar as EntityAvatarConfig } : {}),
    output: typeof obj.output === 'string' ? obj.output : undefined,
    completion: typeof obj.completion === 'string' ? obj.completion : undefined,
    outputMode,
    ...(obj.allowWebSearch === true ? { allowWebSearch: true } : {}),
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
  };
}

export function normalizeMobileFlowList(raw: unknown): MobileFlowSummary[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(normalizeMobileFlow).filter((item): item is MobileFlowSummary => Boolean(item));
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

/**
 * Normalizes desktop host `schedules.list` payloads (which return `{ rules, occurrences }`)
 * as well as flat `MobileScheduleSummary[]` arrays from `remote.syncSnapshot` into a safe array.
 */
export function normalizeScheduleList(raw: unknown): MobileScheduleSummary[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { rules?: unknown }).rules)
      ? (raw as { rules: unknown[] }).rules
      : [];
  return list.filter((item): item is MobileScheduleSummary =>
    Boolean(item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string'),
  );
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
        client.invoke<unknown>('flows.list', { includeArchived: false }),
        client.invoke<unknown>('schedules.list', {}),
      ]);
      const flows = normalizeMobileFlowList(rawFlows);
      const schedules = normalizeScheduleList(rawSchedules);
      return { flows, schedules };
    },

    describeSchedule(rule: MobileScheduleSummary, lang: 'en' | 'zh-CN'): string {
      return formatRemoteScheduleHuman(rule, lang);
    },

    async getFlowDetail(flowId: string): Promise<{ flow: MobileFlowSummary; history: MobileFlowRunRecord[] }> {
      const [rawFlow, history] = await Promise.all([
        client.invoke<unknown>('flows.get', { flowId }),
        client.invoke<MobileFlowRunRecord[]>('flows.history', { flowId, limit: 20 }),
      ]);
      const flow = normalizeMobileFlow(rawFlow) ?? { id: flowId, version: 1, name: flowId };
      return { flow, history: Array.isArray(history) ? history : [] };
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
      });
      if (res?.runId) {
        await client.subscribe([`run:${res.runId}`]);
      }
      return res;
    },

    async rerun(runId: string, options?: { fromStepId?: string; onlyStepId?: string }) {
      const res = await client.invoke<{ runId: string }>('flows.rerun', {
        runId,
        reuseInput: true,
        requestId: makeId(),
        ...(options?.fromStepId ? { fromStepId: options.fromStepId } : {}),
        ...(options?.onlyStepId ? { onlyStepId: options.onlyStepId } : {}),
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
    ): Promise<{ flow: MobileFlowSummary | null; pausedByDefault: boolean }> {
      const res = await client.invoke<{ flow?: unknown; pausedByDefault?: boolean }>('flows.importFile', {
        payload,
        ...(name ? { name } : {}),
      });
      return {
        flow: normalizeMobileFlow(res?.flow),
        pausedByDefault: res?.pausedByDefault !== false,
      };
    },

    async cancelRun(runId: string) {
      return client.invoke('runs.cancel', { runId });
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
        runId?: string;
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

    async runScheduleNow(id: string) {
      return client.invoke<{ runId?: string }>('schedules.runNow', { id, requestId: makeId() });
    },

    async listScheduleOccurrences(scheduleId: string, limit = 15): Promise<MobileScheduleOccurrence[]> {
      const res = await client.invoke<unknown>('schedules.occurrences', { scheduleId, limit });
      return Array.isArray(res) ? (res as MobileScheduleOccurrence[]) : [];
    },
  };
}
