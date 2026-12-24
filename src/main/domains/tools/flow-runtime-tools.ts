import { z } from 'zod';
import {
  HostError,
  type Data,
  type Execution,
  type Item,
  type Run,
  type Store,
  type ToolDefinition,
} from '../../../shared/host';
import { BROWSER_OPEN_SPEC, LEGACY_BROWSER_TOOL_NAMES } from '../../integrations/browser';
import { evaluateToolApprovalPolicy } from '../../tools/approval-middleware';
import { digest, object, text } from '../common';
import type { ControlActions } from '../control-actions';
import { markFlowEarlyExit, recordFlowStep, type Flows, type FlowStep } from '../flows';
import type { createMcp } from '../mcp';
import {
  DELETE_FLOW_SPEC,
  deleteFlowSchema,
  FLOW_REQUEST_APPROVAL_SPEC,
  flowRequestApprovalSchema,
} from '../object-calls';
import type { ScheduleToolHooks } from '../schedule-tools';
import { defineBuiltinTool, normalizeDomainPrefixedToolName, parseToolArguments } from '../tool-registry';
import { isDestructiveMcpTool } from '../../policy/tool-risk';
import type { ApproveToolFn, ToolExecutionContext } from '../../tools/types';
import { isAllowedFlowToolStepName, isReadOnlyFlowToolStepTarget } from './tool-allowlists';
import { STORE_TABLES } from '../../../shared/store-tables';

const RETRYABLE_PRE_INTENT_VALIDATION_ERRORS = new Set([
  'INVALID_TOOL_ARGUMENTS',
  'MCP_INVALID_TOOL_INPUT',
  'INVALID_TOOL_INPUT',
  'INVALID_FIELD',
]);

const REMOTE_VALIDATION_ERROR_RE =
  /\b(validation_error|validation failed|invalid[_\s]+(params|parameters|arguments|input|property|properties|field|schema|request)|body failed validation|is not a property that exists|unexpected property|unknown property|missing required (property|field|parameter)|schema validation)\b/iu;

const NON_RECONCILABLE_STEP_ERRORS = new Set([
  'TOOL_APPROVAL_DENIED',
  'TOOL_PERMISSION_REQUIRED',
  'RESOURCE_OUT_OF_SCOPE',
  'UNATTENDED_ACTION_BLOCKED',
  'PROACTIVE_READ_ONLY_BLOCKED',
  'PLAN_MODE_WRITE_BLOCKED',
]);

function isRetryableRemoteValidationError(cause: unknown): boolean {
  if (!(cause instanceof HostError)) return false;
  if (cause.details?.needsVerification === true) return false;
  if (cause.code !== 'MCP_TOOL_ERROR') return false;
  if (cause.details?.rpcCode === -32602) return true;
  const message = typeof cause.details?.message === 'string' ? cause.details.message : '';
  return Boolean(message) && REMOTE_VALIDATION_ERROR_RE.test(message);
}

export const SCHEDULE_FAILURE_STAGE_TABLE = 'schedule_failure_stage';

export const scheduleOpenItemSchema = z.strictObject({
  text: z.string().max(4000).describe('Unresolved item text, or empty string when resolved.'),
});

export const flowNoUpdateSchema = z.strictObject({
  reason: z.string().max(400).optional(),
});

export const scheduleReportFailureSchema = z.strictObject({
  reason: z.string().trim().min(1).max(500).describe('Concise explanation of why the scheduled check failed.'),
});

export const SCHEDULE_OPEN_ITEM_SPEC = defineBuiltinTool({
  name: 'schedule_set_open_item',
  domain: 'schedule',
  description:
    'Persist one explicit unresolved item for the next run of this same schedule. Pass an empty string when resolved.',
  schema: scheduleOpenItemSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

export const SCHEDULE_NO_UPDATE_SPEC = defineBuiltinTool({
  name: 'schedule_report_no_update',
  domain: 'schedule',
  description:
    'Mark this scheduled BOT run as having no substantive update so it stays quiet without posting a redundant chat message or desktop notification.',
  schema: flowNoUpdateSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
  terminalHint: true,
});

export const SCHEDULE_REPORT_FAILURE_SPEC = defineBuiltinTool({
  name: 'schedule_report_failure',
  domain: 'schedule',
  description:
    'Mark this scheduled BOT run as failed when a required upstream dependency, credential, or data source is broken, while still posting your brief explanation.',
  schema: scheduleReportFailureSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
  terminalHint: false,
});

export const FLOW_NO_UPDATE_SPEC = defineBuiltinTool({
  name: 'flow_report_no_update',
  domain: 'flow_bot',
  description:
    'Mark this Flow run as cleanly concluded without downstream writes (e.g. zero new updates or an upstream blocker such as login required), clearing unexecuted required write steps instead of failing the run.',
  schema: flowNoUpdateSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
  terminalHint: true,
});

export const INVOKE_FLOW_TOOL_DEF: ToolDefinition = {
  name: 'invoke_flow_tool',
  description: 'Execute an authorized tool for a declared Flow step with kind="tool".',
  inputSchema: {
    type: 'object',
    properties: {
      stepId: { type: 'string', description: 'Declared Flow step id with kind="tool".' },
      toolName: { type: 'string', description: 'Exact authorized tool name to execute for this step.' },
      arguments: {
        type: 'object',
        description:
          'JSON object of arguments matching the target tool inputSchema (pass {} if the tool takes no arguments).',
        properties: {},
        additionalProperties: true,
      },
    },
    required: ['stepId'],
    additionalProperties: true,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
};

export function buildFlowToolDefinition(explicitToolSteps: readonly FlowStep[]): ToolDefinition {
  const stepIds = explicitToolSteps.map((step) => step.id);
  const mapping = explicitToolSteps
    .map((step) => `${step.id}${step.toolName ? ` -> ${step.toolName}` : ''}`)
    .join('; ');
  return {
    ...INVOKE_FLOW_TOOL_DEF,
    description:
      `Execute an authorized tool for a declared Flow tool step. Valid stepId values: ${mapping}. ` +
      'Never pass instruction step IDs to invoke_flow_tool.',
    inputSchema: {
      ...INVOKE_FLOW_TOOL_DEF.inputSchema,
      properties: {
        ...(INVOKE_FLOW_TOOL_DEF.inputSchema.properties as Data),
        stepId: {
          type: 'string',
          ...(stepIds.length > 0 ? { enum: stepIds } : {}),
          description: `Declared Flow step id with kind="tool" (${stepIds.join(', ')}).`,
        },
      },
    },
  };
}

export function reconcileDirectFlowToolSuccess(
  execution: Execution,
  effectiveName: string,
  availableNames: Set<string>,
) {
  if (execution.run.request.executor.kind !== 'flow') return;
  const metadata = execution.prepared.metadata;
  if (!metadata || metadata.executionMode === 'dag') return;
  const declaredSteps = Array.isArray(metadata.steps)
    ? (metadata.steps as Array<{ id?: unknown; kind?: unknown; toolName?: unknown; required?: unknown }>)
    : [];
  const matchingSteps = declaredSteps.filter(
    (step) =>
      step?.kind === 'tool' &&
      typeof step.id === 'string' &&
      typeof step.toolName === 'string' &&
      step.toolName.trim().length > 0 &&
      normalizeDomainPrefixedToolName(step.toolName.trim(), availableNames) === effectiveName,
  );
  // Only auto-reconcile when a single declared tool step uniquely binds this toolName.
  if (matchingSteps.length !== 1) return;
  const step = matchingSteps[0]!;
  const stepId = step.id as string;
  const stepResults = metadata.stepResults as
    | Record<string, { status?: string; required?: boolean; error?: string }>
    | undefined;
  const existing = stepResults?.[stepId];
  if (existing?.status === 'succeeded') return;
  if (existing?.status === 'failed' && NON_RECONCILABLE_STEP_ERRORS.has(existing.error ?? '')) return;
  recordFlowStep(execution.prepared, stepId, step.required === true, 'succeeded');
}

export interface ExecuteInvokeFlowToolParams {
  store: Store;
  mcp: ReturnType<typeof createMcp>;
  execution: Execution;
  key: string;
  input: Data;
  intent: () => void;
  validateCapabilityTargetPrepared: (run: Run, prepared: Execution['prepared'], targetName: string) => void;
  validateMcpTargetPrepared: (run: Run, prepared: Execution['prepared'], targetName: string) => void;
  performTarget: (execution: Execution, key: string, name: string, input: Data, intent: () => void) => Promise<unknown>;
}

export async function executeInvokeFlowTool(params: ExecuteInvokeFlowToolParams): Promise<unknown> {
  const {
    store,
    mcp,
    execution,
    key,
    input,
    intent,
    validateCapabilityTargetPrepared,
    validateMcpTargetPrepared,
    performTarget,
  } = params;

  const stepId = text(input.stepId, 'stepId', 120);
  const steps = execution.prepared.metadata?.steps;
  const step = Array.isArray(steps)
    ? (steps as FlowStep[]).find((item) => item.id === stepId && item.kind === 'tool')
    : undefined;
  const rawTargetCandidate =
    typeof input.toolName === 'string' && input.toolName.trim()
      ? input.toolName
      : step?.toolName?.trim()
        ? step.toolName
        : input.toolName;
  const rawTarget = text(rawTargetCandidate, 'toolName', 200);
  const deferredList = Array.isArray(execution.prepared.metadata?.deferredToolNames)
    ? (execution.prepared.metadata.deferredToolNames as string[])
    : [];
  const availableToolNames = new Set([...(execution.prepared.tools ?? []).map((tool) => tool.name), ...deferredList]);
  const target = normalizeDomainPrefixedToolName(rawTarget, availableToolNames);
  validateCapabilityTargetPrepared(execution.run, execution.prepared, target);
  validateMcpTargetPrepared(execution.run, execution.prepared, target);
  const targetAvailable =
    execution.prepared.tools?.some((tool) => tool.name === target) ||
    deferredList.includes(target) ||
    (LEGACY_BROWSER_TOOL_NAMES.has(target) &&
      execution.prepared.tools?.some((tool) => tool.name === BROWSER_OPEN_SPEC.name));
  if (
    !step ||
    (step.toolName && step.toolName !== target) ||
    !isAllowedFlowToolStepName(target, { hasMcpTool: (name) => Boolean(mcp.find(name)) }) ||
    !targetAvailable
  ) {
    throw new HostError('FLOW_STEP_NOT_ALLOWED', { stepId });
  }
  const isDagExecution = execution.prepared.metadata?.executionMode === 'dag';
  const targetMcp = mcp.find(target);
  const targetMcpDestructive =
    targetMcp !== undefined && isDestructiveMcpTool(targetMcp.tool.name, targetMcp.tool.annotations);
  const isReadOnlyTarget =
    isReadOnlyFlowToolStepTarget(target) ||
    (targetMcp?.tool.annotations?.readOnlyHint === true && !targetMcpDestructive);
  const allowRepeat = isDagExecution || step.repeatable === true || isReadOnlyTarget;
  const stepKey = allowRepeat ? digest([execution.run.id, stepId, key]) : digest([execution.run.id, stepId]);
  if (store.get(STORE_TABLES.flow_tool_steps, stepKey)) throw new HostError('FLOW_STEP_ALREADY_STARTED', { stepId });
  store.put(STORE_TABLES.flow_tool_steps, { id: stepKey, runId: execution.run.id, stepId, toolReceiptId: key });
  let intentRecorded = false;
  const trackedIntent = () => {
    intentRecorded = true;
    intent();
  };
  try {
    const { stepId: _s, toolName: _t, arguments: explicitArgs, input: aliasInput, ...flattened } = input;
    const hasPlainAliasInput =
      Boolean(aliasInput) &&
      typeof aliasInput === 'object' &&
      !Array.isArray(aliasInput) &&
      Object.keys(flattened).length === 0;
    const normalizedExplicitArgs =
      typeof explicitArgs === 'string' && explicitArgs.trim().startsWith('{') && explicitArgs.trim().endsWith('}')
        ? (() => {
            try {
              const parsed: unknown = JSON.parse(explicitArgs.trim());
              return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : explicitArgs;
            } catch {
              return explicitArgs;
            }
          })()
        : explicitArgs;
    const rawFlowArgs =
      normalizedExplicitArgs !== undefined && normalizedExplicitArgs !== null
        ? normalizedExplicitArgs
        : hasPlainAliasInput
          ? aliasInput
          : aliasInput !== undefined
            ? { input: aliasInput, ...flattened }
            : Object.keys(flattened).length > 0
              ? flattened
              : {};
    const result = await performTarget(execution, key, target, object(rawFlowArgs, 'arguments'), trackedIntent);
    if (!isDagExecution) recordFlowStep(execution.prepared, stepId, step.required, 'succeeded');
    return result;
  } catch (cause) {
    const error = cause instanceof HostError ? cause.code : 'TOOL_EXECUTION_FAILED';
    if (!intentRecorded && RETRYABLE_PRE_INTENT_VALIDATION_ERRORS.has(error)) {
      store.remove(STORE_TABLES.flow_tool_steps, stepKey);
    } else if (isRetryableRemoteValidationError(cause)) {
      store.remove(STORE_TABLES.flow_tool_steps, stepKey);
      if (!isDagExecution) {
        recordFlowStep(execution.prepared, stepId, step.required, 'failed', error);
      }
    } else if (!isDagExecution) {
      recordFlowStep(execution.prepared, stepId, step.required, 'failed', error);
    }
    throw cause;
  }
}

export async function executeFlowRequestApproval(execution: Execution, input: Data, intent: () => void): Promise<Data> {
  const name = FLOW_REQUEST_APPROVAL_SPEC.name;
  if (execution.run.request.executor.kind !== 'flow') {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
  }
  const parsed = parseToolArguments(name, flowRequestApprovalSchema, input, FLOW_REQUEST_APPROVAL_SPEC.inputSchema);
  const declaredSteps = Array.isArray(execution.prepared.metadata?.steps)
    ? (execution.prepared.metadata.steps as FlowStep[])
    : [];
  const step = declaredSteps.find((item) => item.id === parsed.stepId && item.kind === 'approval');
  if (!step) {
    throw new HostError('FLOW_STEP_NOT_FOUND', { stepId: parsed.stepId });
  }
  intent();
  const response = await execution.ask('approval', {
    type: 'flow_approval',
    toolName: name,
    toolLabel: 'Flow approval checkpoint',
    stepId: step.id,
    prompt: parsed.prompt,
    question: parsed.prompt,
    nonBypassableOnTrustedUpgrade: true,
    ...(parsed.details ? { message: parsed.details, details: parsed.details } : {}),
  });
  const approved = response.decision === 'allow';
  recordFlowStep(
    execution.prepared,
    step.id,
    step.required,
    approved ? 'succeeded' : 'failed',
    approved ? undefined : 'TOOL_APPROVAL_DENIED',
  );
  return {
    approved,
    decision: response.decision,
    stepId: step.id,
    ...(typeof response.answer === 'string' && response.answer.trim() ? { note: response.answer.trim() } : {}),
  };
}

export async function executeDeleteFlow(params: {
  store: Store;
  execution: Execution;
  ctx: ToolExecutionContext;
  input: Data;
  intent: () => void;
  approve: ApproveToolFn;
  flows?: () => Flows;
  scheduleHooks?: ScheduleToolHooks;
  controlActions?: ControlActions;
}): Promise<Data> {
  const { store, execution, ctx, input, intent, approve, flows, scheduleHooks, controlActions } = params;
  const name = DELETE_FLOW_SPEC.name;
  if (
    ctx.nonOwnerRun ||
    execution.run.request.executor.kind !== 'bot' ||
    execution.run.request.trigger !== 'bot_message' ||
    !flows
  ) {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
  }
  const parsed = parseToolArguments(name, deleteFlowSchema, input, DELETE_FLOW_SPEC.inputSchema);
  const flowsApi = flows();
  const existing = flowsApi.active(parsed.flowId);
  const deleteDecision = evaluateToolApprovalPolicy({
    approvalTier: DELETE_FLOW_SPEC.approvalTier,
    ctx,
    destructive: true,
  });
  if (deleteDecision.requiresApproval) {
    await approve(
      execution,
      name,
      {
        flowId: existing.id,
        name: existing.name,
        goal: existing.goal.slice(0, 200),
        ...(parsed.reason ? { reason: parsed.reason } : {}),
        destructive: true,
      },
      { kind: 'flow', id: existing.id },
      {
        destinationOverride: `Flow (${existing.name})`,
        sensitiveReason: 'FLOW_DELETE_CONFIRMATION',
        destructive: true,
        riskLevel: 'high',
      },
    );
  }
  const latest = flowsApi.active(parsed.flowId);
  if (latest.version !== existing.version) throw new HostError('TOOL_TARGET_CHANGED');
  intent();
  const disabledScheduleIds: string[] = [];
  const archived = store.transaction(() => {
    const nextFlow = {
      ...latest,
      archived: true,
      version: latest.version + 1,
      updatedAt: Date.now(),
    };
    store.put(STORE_TABLES.flow_definition_versions, {
      id: `${nextFlow.id}:${nextFlow.version}`,
      flowId: nextFlow.id,
      definition: nextFlow,
    });
    store.put(STORE_TABLES.flows, nextFlow);
    for (const rule of store.list<
      Item & {
        version: number;
        mode?: string;
        targetId?: string;
        enabled?: boolean;
        deleted?: boolean;
      }
    >(STORE_TABLES.schedules)) {
      if (rule.mode === 'flow' && rule.targetId === nextFlow.id && rule.enabled === true && !rule.deleted) {
        store.put(STORE_TABLES.schedules, {
          ...rule,
          enabled: false,
          version: rule.version + 1,
          point: undefined,
          nextAt: undefined,
        });
        disabledScheduleIds.push(rule.id);
      }
    }
    return nextFlow;
  });
  for (const sid of disabledScheduleIds) {
    scheduleHooks?.onScheduleChanged?.(sid);
  }
  const controlAction = controlActions?.record({
    runId: execution.run.id,
    botId: execution.run.request.executor.id,
    sessionId:
      typeof execution.run.request.target.sessionId === 'string' ? execution.run.request.target.sessionId : undefined,
    kind: 'delete_flow',
    targetId: archived.id,
    targetName: archived.name,
    summary: `Deleted Flow "${archived.name}"`,
    beforeSnapshot: { flowVersion: latest.version, disabledScheduleIds },
    afterVersion: archived.version,
  });
  return {
    deleted: true,
    archived: true,
    flowId: archived.id,
    name: archived.name,
    version: archived.version,
    disabledScheduleCount: disabledScheduleIds.length,
    ...(controlAction ? { controlActionId: controlAction.id } : {}),
  };
}

export function executeFlowOrScheduleNoUpdate(
  store: Store,
  execution: Execution,
  name: string,
  input: Data,
  intent: () => void,
): Data {
  const parsed = parseToolArguments(name, flowNoUpdateSchema, input, FLOW_NO_UPDATE_SPEC.inputSchema);
  const reason = parsed.reason?.trim().slice(0, 400);
  if (name === FLOW_NO_UPDATE_SPEC.name) {
    const accepted = markFlowEarlyExit(execution.prepared, reason);
    if (!accepted) {
      return { recorded: false, reason: 'REQUIRED_STEP_ALREADY_FAILED' };
    }
  }
  intent();
  store.put(STORE_TABLES.flow_no_update_stage, { id: execution.run.id, ...(reason ? { reason } : {}) });
  return { recorded: true, quiet: true };
}

export function executeScheduleOpenItem(store: Store, execution: Execution, input: Data, intent: () => void): Data {
  const parsed = parseToolArguments(
    SCHEDULE_OPEN_ITEM_SPEC.name,
    scheduleOpenItemSchema,
    input,
    SCHEDULE_OPEN_ITEM_SPEC.inputSchema,
  );
  const scheduleId = text(execution.run.request.origin?.scheduleId, 'scheduleId', 200);
  const sessionId = text(execution.run.request.target.sessionId, 'sessionId', 200);
  intent();
  store.put(STORE_TABLES.schedule_open_item_stage, {
    id: execution.run.id,
    scheduleId,
    sessionId,
    text: parsed.text.trim(),
  });
  return { recorded: true };
}

export function executeScheduleReportFailure(
  store: Store,
  execution: Execution,
  input: Data,
  intent?: () => void,
): Data {
  const trigger = execution.run.request.trigger;
  if (trigger !== 'schedule' && trigger !== 'schedule_trial') {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: SCHEDULE_REPORT_FAILURE_SPEC.name });
  }
  const parsed = parseToolArguments(
    SCHEDULE_REPORT_FAILURE_SPEC.name,
    scheduleReportFailureSchema,
    input,
    SCHEDULE_REPORT_FAILURE_SPEC.inputSchema,
  );
  intent?.();
  store.put(SCHEDULE_FAILURE_STAGE_TABLE, { id: execution.run.id, reason: parsed.reason });
  return { recorded: true, status: 'failed', reason: parsed.reason };
}

export function consumeScheduleFailureStage(store: Store, runId: string): { reason: string } | undefined {
  const stage = store.get<Item & { reason?: string }>(SCHEDULE_FAILURE_STAGE_TABLE, runId);
  if (!stage) return undefined;
  store.remove(SCHEDULE_FAILURE_STAGE_TABLE, runId);
  const reason = typeof stage.reason === 'string' && stage.reason.trim() ? stage.reason.trim() : undefined;
  return reason ? { reason } : undefined;
}

export function buildScheduleReportedFailurePatch(run: Run, reason: string): Partial<Run> {
  return {
    status: 'failed',
    error: 'SCHEDULE_REPORTED_FAILURE',
    errorDetail: { reason: 'SCHEDULE_REPORTED_FAILURE', protocolMessage: reason },
    result: { ...(run.result ?? {}), reportedFailureReason: reason },
  };
}
