/**
 * Built-in Flow iteration and run-history inspection tools (`domain: 'flow_bot'`, deferred exposure).
 *
 * Implements Flow lifecycle tools (`update_flow`, `list_flow_runs`, `get_flow_run`).
 */

import { z } from 'zod';
import { shouldRequireToolApproval } from '../tools/approval-middleware';
import { hasFlowDirectoryBindingWidened } from '../policy/flow-directory-scope';
import { hasFlowStaticDelegationWidened } from '../policy/schedule-readiness';
import { isShellAllowed } from '../policy/shell-policy';
import { resolveRealOrParent } from '../policy/sensitive-paths';
import { STORE_TABLES } from '../../shared/store-tables';
import type { TrustedSafetyFloorCategory } from '../policy/trusted-policy';
import {
  HostError,
  type ControlActionKind,
  type ControlActionRecord,
  type ControlActionSummaryMeta,
  type Data,
  type Execution,
  type ExecutorPermissionPolicy,
  type Item,
  type Run,
  type Store,
} from '../../shared/host';
import { getFlowGrantMode, isOwnerPolicy, type PrincipalAclPolicy } from '../remote/acl';
import { applyFlowGraphOps, type FlowEdge, type FlowGraphOp } from '../../shared/flow-graph';
import type { Flow, FlowStep, Flows } from './flows';
import { FLOW_DEFINITION_SCHEMA } from './object-calls';
import { assertNoSecretFields, assertOwnerSettingsWrite } from './settings-tools';
import type { createSkills } from './skills';
import {
  defineBuiltinTool,
  MAX_LIFECYCLE_INPUT_CHARS,
  parseToolArguments,
  type BuiltinToolSpec,
} from './tool-registry';
import { isExternalGroupChannel, isNonOwnerChannelOrigin, resolveNonOwnerAclPolicy } from './trusted-policy';

const FLOW_POLICY_RANK: Record<ExecutorPermissionPolicy, number> = {
  ask: 0,
  workspace_auto: 1,
  trusted: 2,
};

const FLOW_BUILDER_ALWAYS_FORBIDDEN_KEYS = new Set([
  'permissionPolicy',
  'allowShell',
  'workspaceRoots',
  'preRunGuard',
  'browserProfile',
  'mcpServerIds',
  'mcpAllowlist',
]);

function assertFlowBuilderTargetFlowId(run: Run, toolName: string, targetFlowId: string): void {
  if (targetFlowId !== run.request.executor.id) {
    throw new HostError('PERMISSION_DENIED', {
      toolName,
      flowId: targetFlowId,
      expectedFlowId: run.request.executor.id,
      reason: 'Flow Builder can only inspect or edit its own Flow.',
    });
  }
}

function assertNoFlowBuilderPermissionMutation(
  toolName: string,
  existing: Flow,
  definitionPatch: Data,
  skillIds: readonly string[] | undefined,
): void {
  if (skillIds !== undefined) {
    throw new HostError('PERMISSION_DENIED', {
      toolName,
      field: 'skillIds',
      reason: 'Flow Builder cannot modify skill bindings.',
    });
  }
  for (const key of FLOW_BUILDER_ALWAYS_FORBIDDEN_KEYS) {
    if (Object.hasOwn(definitionPatch, key)) {
      throw new HostError('PERMISSION_DENIED', {
        toolName,
        field: key,
        reason: `Flow Builder cannot modify "${key}".`,
      });
    }
  }
  if (
    Object.hasOwn(definitionPatch, 'allowWorkspaceWrite') &&
    definitionPatch.allowWorkspaceWrite !== (existing.allowWorkspaceWrite === true)
  ) {
    throw new HostError('PERMISSION_DENIED', {
      toolName,
      field: 'allowWorkspaceWrite',
      reason: 'Flow Builder cannot modify workspace write permissions.',
    });
  }
  if (Object.hasOwn(definitionPatch, 'workspacePath')) {
    const existingWs = typeof existing.workspacePath === 'string' ? existing.workspacePath.trim() : '';
    const nextWs = typeof definitionPatch.workspacePath === 'string' ? definitionPatch.workspacePath.trim() : '';
    if (nextWs !== existingWs) {
      throw new HostError('PERMISSION_DENIED', {
        toolName,
        field: 'workspacePath',
        reason: 'Flow Builder cannot modify workspacePath.',
      });
    }
  }
}

// ---------------------------------------------------------------------------
// P0: Flow iteration & run-history inspection tools
// ---------------------------------------------------------------------------

const flowMapSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('upstream_array'),
    field: z.string().trim().min(1).max(80).optional(),
    fromStepId: z.string().trim().min(1).max(120).optional(),
  }),
  z.strictObject({
    kind: z.literal('project_glob'),
    glob: z.string().trim().min(1).max(256),
    baseDir: z.string().trim().min(1).max(256).optional(),
  }),
]);

const flowGraphOpSchema = z.strictObject({
  op: z.enum(['add', 'update', 'move', 'remove', 'connect', 'disconnect', 'tidy']),
  ref: z.string().trim().min(1).max(120).optional(),
  id: z.string().trim().min(1).max(120).optional(),
  stepId: z.string().trim().min(1).max(120).optional(),
  kind: z.enum(['instruction', 'object_call', 'tool', 'condition', 'approval', 'flow_call', 'map']).optional(),
  title: z.string().trim().min(1).max(120).optional(),
  instruction: z.string().trim().min(1).max(4000).optional(),
  required: z.boolean().optional(),
  targetBotId: z.string().trim().min(1).max(200).optional(),
  targetFlowId: z.string().trim().min(1).max(200).optional(),
  toolName: z.string().trim().min(1).max(200).optional(),
  repeatable: z.boolean().optional(),
  conditionExpr: z.string().trim().min(1).max(1000).optional(),
  approvalPrompt: z.string().trim().min(1).max(1000).optional(),
  answerSpec: z.string().trim().min(1).max(2000).optional(),
  maxIterations: z.number().int().min(1).max(10).optional(),
  mapSource: flowMapSourceSchema.optional(),
  mapConcurrency: z.number().int().min(1).max(4).optional(),
  mapMaxItems: z.number().int().min(1).max(50).optional(),
  mapErrorPolicy: z.enum(['continue_on_error', 'fail_fast']).optional(),
  mapItemRetries: z.number().int().min(0).max(2).optional(),
  mapOutputKey: z.string().trim().min(1).max(40).optional(),
  position: z.strictObject({ x: z.number(), y: z.number() }).optional(),
  patch: z.record(z.string(), z.unknown()).optional(),
  edgeId: z.string().trim().min(1).max(180).optional(),
  from: z.string().trim().min(1).max(120).optional(),
  to: z.string().trim().min(1).max(120).optional(),
  branch: z.enum(['yes', 'no']).optional(),
});

export const updateFlowSchema = z.strictObject({
  flowId: z.string().trim().min(1).max(200).describe('Active Flow ID from list_flows.'),
  definition: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('Partial or full Flow definition fields to merge into the existing Flow.'),
  ops: z
    .array(flowGraphOpSchema)
    .min(1)
    .max(60)
    .optional()
    .describe(
      'Incremental visual graph operations (add, update, move, remove, connect, disconnect, tidy) applied in order.',
    ),
  skillIds: z
    .array(z.string().trim().min(1).max(200))
    .max(20)
    .optional()
    .describe('Optional replacement list of enabled Skill IDs bound to this Flow.'),
});

export const listFlowRunsSchema = z.strictObject({
  flowId: z.string().trim().min(1).max(200).describe('Active Flow ID from list_flows.'),
  limit: z.number().int().min(1).max(20).optional().describe('Max recent runs to return (default 10, max 20).'),
});

export const getFlowRunSchema = z.strictObject({
  flowId: z.string().trim().min(1).max(200).describe('Active Flow ID from list_flows.'),
  runId: z.string().trim().min(1).max(200).describe('Specific Flow run ID from list_flow_runs.'),
});

const UPDATE_FLOW_INPUT_SCHEMA: Data = {
  type: 'object',
  properties: {
    flowId: { type: 'string', description: 'Active Flow ID from list_flows.' },
    definition: {
      type: 'object',
      properties: (FLOW_DEFINITION_SCHEMA.properties ?? {}) as Data,
      additionalProperties: false,
      description: 'Partial or full Flow definition fields to update in place.',
    },
    ops: {
      type: 'array',
      description:
        'Incremental visual graph operations (add, update, move, remove, connect, disconnect, tidy) applied in order.',
      items: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['add', 'update', 'move', 'remove', 'connect', 'disconnect', 'tidy'] },
          ref: { type: 'string' },
          id: { type: 'string' },
          stepId: { type: 'string' },
          kind: {
            type: 'string',
            enum: ['instruction', 'object_call', 'tool', 'condition', 'approval', 'flow_call', 'map'],
          },
          title: { type: 'string' },
          instruction: { type: 'string' },
          required: { type: 'boolean' },
          targetBotId: { type: 'string' },
          targetFlowId: { type: 'string' },
          toolName: { type: 'string' },
          repeatable: { type: 'boolean' },
          conditionExpr: { type: 'string' },
          approvalPrompt: { type: 'string' },
          answerSpec: { type: 'string' },
          maxIterations: { type: 'integer' },
          mapSource: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['upstream_array', 'project_glob'] },
              field: { type: 'string' },
              fromStepId: { type: 'string' },
              glob: { type: 'string' },
              baseDir: { type: 'string' },
            },
            required: ['kind'],
            additionalProperties: false,
          },
          mapConcurrency: { type: 'integer', minimum: 1, maximum: 4 },
          mapMaxItems: { type: 'integer', minimum: 1, maximum: 50 },
          mapErrorPolicy: { type: 'string', enum: ['continue_on_error', 'fail_fast'] },
          mapItemRetries: { type: 'integer', minimum: 0, maximum: 2 },
          mapOutputKey: { type: 'string' },
          position: {
            type: 'object',
            properties: { x: { type: 'number' }, y: { type: 'number' } },
            required: ['x', 'y'],
            additionalProperties: false,
          },
          patch: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              instruction: { type: 'string' },
              required: { type: 'boolean' },
              kind: {
                type: 'string',
                enum: ['instruction', 'object_call', 'tool', 'condition', 'approval', 'flow_call', 'map'],
              },
              targetBotId: { type: 'string' },
              targetFlowId: { type: 'string' },
              toolName: { type: 'string' },
              repeatable: { type: 'boolean' },
              conditionExpr: { type: 'string' },
              approvalPrompt: { type: 'string' },
              answerSpec: { type: 'string' },
              maxIterations: { type: 'integer' },
              mapSource: {
                type: 'object',
                properties: {
                  kind: { type: 'string', enum: ['upstream_array', 'project_glob'] },
                  field: { type: 'string' },
                  fromStepId: { type: 'string' },
                  glob: { type: 'string' },
                  baseDir: { type: 'string' },
                },
                required: ['kind'],
                additionalProperties: false,
              },
              mapConcurrency: { type: 'integer', minimum: 1, maximum: 4 },
              mapMaxItems: { type: 'integer', minimum: 1, maximum: 50 },
              mapErrorPolicy: { type: 'string', enum: ['continue_on_error', 'fail_fast'] },
              mapItemRetries: { type: 'integer', minimum: 0, maximum: 2 },
              mapOutputKey: { type: 'string' },
            },
            additionalProperties: false,
          },
          edgeId: { type: 'string' },
          from: { type: 'string' },
          to: { type: 'string' },
          branch: { type: 'string', enum: ['yes', 'no'] },
        },
        required: ['op'],
        additionalProperties: false,
      },
    },
    skillIds: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional replacement list of enabled Skill IDs bound to this Flow.',
    },
  },
  required: ['flowId'],
  additionalProperties: false,
};

export const UPDATE_FLOW_SPEC: BuiltinToolSpec = {
  ...defineBuiltinTool({
    name: 'update_flow',
    domain: 'flow_bot',
    description:
      'Update an existing Flow definition in place (preserving flowId, attached schedules, and version history) with user confirmation and one-click Undo (owner 1:1 only).',
    guidance:
      'Call get_flow first to inspect the current definition before patching. Only pass the fields you want to change inside definition; existing unspecified fields are preserved.',
    searchAlias: 'update_flow edit_flow modify_flow patch flow 修改流程 更新流程 编辑flow',
    schema: updateFlowSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    approvalTier: 'L2_confirm',
    exposure: 'deferred',
    maxInputChars: MAX_LIFECYCLE_INPUT_CHARS,
  }),
  inputSchema: UPDATE_FLOW_INPUT_SCHEMA,
};

export const LIST_FLOW_RUNS_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'list_flow_runs',
  domain: 'flow_bot',
  description:
    'List recent execution runs of a Flow (status, trigger, timestamps, duration, error code, and output excerpt) to verify results or diagnose failures (read-only).',
  guidance:
    'Use list_flow_runs followed by get_flow_run when troubleshooting a Flow before updating it with update_flow.',
  searchAlias: 'list_flow_runs flow_history flow_runs 流程历史 运行记录 排查flow',
  schema: listFlowRunsSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const GET_FLOW_RUN_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'get_flow_run',
  domain: 'flow_bot',
  description:
    'Read full details of a specific Flow run including input payload, step outcomes, error code, deliverables, and output text (read-only).',
  searchAlias: 'get_flow_run read_flow_run inspect_flow_run 查看流程运行详情 报错',
  schema: getFlowRunSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const FLOW_LIFECYCLE_TOOL_SPECS: readonly BuiltinToolSpec[] = [
  UPDATE_FLOW_SPEC,
  LIST_FLOW_RUNS_SPEC,
  GET_FLOW_RUN_SPEC,
];

export const FLOW_LIFECYCLE_TOOL_NAMES = new Set(FLOW_LIFECYCLE_TOOL_SPECS.map((spec) => spec.name));

type SkillRecord = Item & {
  name: string;
  enabled: boolean;
  status: string;
};

type SkillBindingRecord = Item & {
  skillId: string;
  executor: { kind: 'bot' | 'flow'; id: string };
  required: boolean;
};

function flowToEditableDefinition(flow: Flow): Data {
  return {
    name: flow.name,
    goal: flow.goal,
    steps: flow.steps,
    output: flow.output,
    completion: flow.completion,
    inputFields: flow.inputFields,
    ...(flow.outputMode !== undefined ? { outputMode: flow.outputMode } : {}),
    ...(flow.inputPresets !== undefined ? { inputPresets: flow.inputPresets } : {}),
    ...(flow.notifyPolicy !== undefined ? { notifyPolicy: flow.notifyPolicy } : {}),
    ...(flow.silentWhenNoUpdate !== undefined ? { silentWhenNoUpdate: flow.silentWhenNoUpdate } : {}),
    ...(flow.allowWorkspaceWrite !== undefined ? { allowWorkspaceWrite: flow.allowWorkspaceWrite } : {}),
    ...(flow.allowWebSearch !== undefined ? { allowWebSearch: flow.allowWebSearch } : {}),
    ...(flow.allowShell !== undefined ? { allowShell: flow.allowShell } : {}),
    ...(flow.preRunGuard !== undefined ? { preRunGuard: flow.preRunGuard } : {}),
    ...(flow.workspacePath !== undefined ? { workspacePath: flow.workspacePath } : {}),
    ...(flow.permissionPolicy !== undefined ? { permissionPolicy: flow.permissionPolicy } : {}),
    ...(flow.browserProfile !== undefined ? { browserProfile: flow.browserProfile } : {}),
    ...(flow.selection !== undefined ? { selection: flow.selection } : {}),
    // Always record explicit null/false for graph & pause flags so Undo cleanly reverts a
    // legacy Flow's first upgrade to DAG back to its original single_turn definition.
    edges: flow.edges ?? null,
    layout: flow.layout ?? null,
    executionMode: flow.executionMode ?? null,
    paused: flow.paused ?? false,
  };
}

export interface ExecuteFlowLifecycleDeps {
  store: Store;
  execution: Execution;
  name: string;
  input: Data;
  intent: () => void;
  principalPolicy?: PrincipalAclPolicy;
  nonOwnerRun: boolean;
  trustedAutoApprove?: boolean;
  flows: () => Flows;
  skills?: ReturnType<typeof createSkills>;
  approve: (
    toolName: string,
    previewPayload: Data,
    options?: {
      destinationOverride?: string;
      sensitiveReason?: string;
      destructive?: boolean;
      riskLevel?: 'low' | 'medium' | 'high';
      approvalType?: string;
      safetyFloorCategory?: TrustedSafetyFloorCategory;
      nonBypassableOnTrustedUpgrade?: boolean;
    },
  ) => Promise<void>;
  recordControlAction?: (entry: {
    runId: string;
    botId: string;
    sessionId?: string;
    kind: ControlActionKind;
    targetId: string;
    targetName: string;
    summary: string;
    summaryMeta?: ControlActionSummaryMeta;
    settingsPath?: string;
    targetRoute?: string;
    beforeSnapshot?: Data;
    afterSnapshot?: Data;
    afterVersion: number;
  }) => ControlActionRecord;
}

export async function executeFlowLifecycleTool(deps: ExecuteFlowLifecycleDeps): Promise<Data> {
  const {
    store,
    execution,
    name,
    input,
    intent,
    principalPolicy,
    nonOwnerRun,
    trustedAutoApprove,
    flows,
    skills,
    approve,
    recordControlAction,
  } = deps;
  const run = execution.run;
  const isFlowBuilder = run.request.trigger === 'flow_builder' && run.request.executor.kind === 'flow';
  if (run.request.executor.kind !== 'bot' && !isFlowBuilder) {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
  }
  if (isExternalGroupChannel(run) || isNonOwnerChannelOrigin(run.request.origin)) {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
  }
  if (isFlowBuilder && (nonOwnerRun || (principalPolicy && !isOwnerPolicy(principalPolicy)))) {
    throw new HostError('PERMISSION_DENIED', {
      toolName: name,
      reason: 'Flow Builder tools are restricted to the host owner.',
    });
  }

  // -------------------------------------------------------------------------
  // list_flow_runs (L0 read-only)
  // -------------------------------------------------------------------------
  if (name === LIST_FLOW_RUNS_SPEC.name) {
    const parsed = parseToolArguments(name, listFlowRunsSchema, input, LIST_FLOW_RUNS_SPEC.inputSchema);
    if (isFlowBuilder) {
      assertFlowBuilderTargetFlowId(run, name, parsed.flowId);
    }
    const memberAcl = resolveNonOwnerAclPolicy(principalPolicy);
    if (nonOwnerRun && (!memberAcl || getFlowGrantMode(memberAcl, parsed.flowId) === 'none')) {
      throw new HostError('FLOW_NOT_FOUND');
    }
    const flow = flows().active(parsed.flowId);
    const limit = parsed.limit ?? 10;
    const rows = store
      .list<Run>(STORE_TABLES.runs)
      .filter(
        (r) =>
          r.request.executor.kind === 'flow' &&
          r.request.executor.id === flow.id &&
          r.request.trigger !== 'flow_builder' &&
          r.request.trigger !== 'flow_retrospective',
      )
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
    intent();
    return {
      flowId: flow.id,
      flowName: flow.name,
      runs: rows.map((r) => ({
        runId: r.id,
        status: r.status,
        trigger: r.request.trigger,
        createdAt: r.createdAt,
        ...(r.endedAt !== undefined ? { endedAt: r.endedAt, durationMs: Math.max(0, r.endedAt - r.createdAt) } : {}),
        ...(r.error ? { error: r.error } : {}),
        ...(typeof r.result?.definitionVersion === 'number' ? { definitionVersion: r.result.definitionVersion } : {}),
        ...(r.result?.noUpdate === true ? { noUpdate: true } : {}),
        ...(r.text ? { outputExcerpt: r.text.slice(0, 320) } : {}),
      })),
      count: rows.length,
    };
  }

  // -------------------------------------------------------------------------
  // get_flow_run (L0 read-only)
  // -------------------------------------------------------------------------
  if (name === GET_FLOW_RUN_SPEC.name) {
    const parsed = parseToolArguments(name, getFlowRunSchema, input, GET_FLOW_RUN_SPEC.inputSchema);
    if (isFlowBuilder) {
      assertFlowBuilderTargetFlowId(run, name, parsed.flowId);
    }
    const memberAcl = resolveNonOwnerAclPolicy(principalPolicy);
    if (nonOwnerRun && (!memberAcl || getFlowGrantMode(memberAcl, parsed.flowId) === 'none')) {
      throw new HostError('FLOW_NOT_FOUND');
    }
    const flow = flows().active(parsed.flowId);
    const targetRun = store.get<Run>(STORE_TABLES.runs, parsed.runId);
    if (targetRun?.request.executor.kind !== 'flow' || targetRun.request.executor.id !== flow.id) {
      throw new HostError('RUN_NOT_FOUND', { runId: parsed.runId });
    }
    intent();
    return {
      flowId: flow.id,
      flowName: flow.name,
      run: {
        runId: targetRun.id,
        status: targetRun.status,
        trigger: targetRun.request.trigger,
        input: targetRun.request.input ?? {},
        createdAt: targetRun.createdAt,
        ...(targetRun.endedAt !== undefined ? { endedAt: targetRun.endedAt } : {}),
        ...(targetRun.error ? { error: targetRun.error } : {}),
        ...(targetRun.result ? { result: targetRun.result } : {}),
        output: targetRun.text ?? '',
      },
    };
  }

  // -------------------------------------------------------------------------
  // update_flow (Tier 2 F10 confirmation + Undo)
  // -------------------------------------------------------------------------
  assertNoSecretFields(input);
  if (isFlowBuilder) {
    const originKind = typeof run.request.origin?.kind === 'string' ? run.request.origin.kind : '';
    if (
      originKind === 'webhook' ||
      originKind === 'schedule' ||
      run.request.origin?.isGroupChat === true ||
      run.request.target.groupChatId
    ) {
      throw new HostError('PERMISSION_DENIED', {
        toolName: name,
        reason: 'Flow Builder edits require an interactive host-owner session.',
      });
    }
  } else {
    assertOwnerSettingsWrite(store, run, nonOwnerRun, 'flow_lifecycle');
  }

  const parsed = parseToolArguments(name, updateFlowSchema, input, UPDATE_FLOW_SPEC.inputSchema);
  if (isFlowBuilder) {
    assertFlowBuilderTargetFlowId(run, name, parsed.flowId);
  }
  const definitionPatch = parsed.definition ?? {};
  const patchKeys = Object.keys(definitionPatch);
  const opsList = parsed.ops as FlowGraphOp[] | undefined;
  if (patchKeys.length === 0 && (!opsList || opsList.length === 0) && parsed.skillIds === undefined) {
    throw new HostError('INVALID_FIELD', {
      field: 'definition',
      reason: 'Provide definition fields, graph ops, or skillIds to update.',
    });
  }

  const flowsApi = flows();
  const existing = flowsApi.active(parsed.flowId);
  if (isFlowBuilder) {
    assertNoFlowBuilderPermissionMutation(name, existing, definitionPatch, parsed.skillIds);
  }
  const explicitPatchMode = Object.hasOwn(definitionPatch, 'executionMode') ? definitionPatch.executionMode : undefined;
  const mergedDefinition: Data = {
    ...flowToEditableDefinition(existing),
    ...definitionPatch,
  };
  if (opsList && opsList.length > 0) {
    try {
      const baseSteps = Array.isArray(mergedDefinition.steps) ? (mergedDefinition.steps as FlowStep[]) : existing.steps;
      const baseEdges = Array.isArray(mergedDefinition.edges) ? (mergedDefinition.edges as FlowEdge[]) : existing.edges;
      const applied = applyFlowGraphOps(baseSteps, baseEdges, opsList);
      mergedDefinition.steps = applied.steps;
      mergedDefinition.edges = applied.edges;
      if (!mergedDefinition.executionMode) mergedDefinition.executionMode = 'dag';
    } catch (err) {
      throw new HostError('INVALID_FLOW_STEP', {
        field: 'ops',
        reason: err instanceof Error ? err.message : 'Invalid graph operation.',
      });
    }
  }
  const mergedSteps = Array.isArray(mergedDefinition.steps) ? (mergedDefinition.steps as FlowStep[]) : existing.steps;
  if (explicitPatchMode !== 'single_turn' && mergedSteps.some((s) => s.kind === 'map')) {
    mergedDefinition.executionMode = 'dag';
  }
  // Preserve explicit nulls as `undefined` own-keys so validateFlowDefinition clears optional fields
  // (e.g. workspacePath, selection, browserProfile, preRunGuard) rather than inheriting from `previous`.
  for (const [k, v] of Object.entries(mergedDefinition)) {
    if (v === null) mergedDefinition[k] = undefined;
  }
  flowsApi.validateDefinition(mergedDefinition, { strictKeys: true, previous: existing });

  const uniqueSkillIds = parsed.skillIds !== undefined ? [...new Set(parsed.skillIds)] : undefined;
  if (uniqueSkillIds) {
    for (const skillId of uniqueSkillIds) {
      const row = store.get<SkillRecord>(STORE_TABLES.skills, skillId);
      if (!row || row.status === 'removed') throw new HostError('SKILL_NOT_FOUND', { skillId });
      if (!row.enabled) throw new HostError('SKILL_DISABLED', { skillId });
    }
  }

  const currentFlowPolicy: ExecutorPermissionPolicy = existing.permissionPolicy ?? 'workspace_auto';
  const nextFlowPolicy: ExecutorPermissionPolicy =
    mergedDefinition.permissionPolicy === 'ask' ||
    mergedDefinition.permissionPolicy === 'workspace_auto' ||
    mergedDefinition.permissionPolicy === 'trusted'
      ? mergedDefinition.permissionPolicy
      : currentFlowPolicy;
  const nextFlowAllowShell = isShellAllowed('flow', mergedDefinition as { allowShell?: boolean });
  const existingFlowAllowShell = isShellAllowed('flow', existing);
  const nextFlowAllowWorkspaceWrite = mergedDefinition.allowWorkspaceWrite === true;
  const existingWorkspace = typeof existing.workspacePath === 'string' ? existing.workspacePath.trim() : '';
  const nextWorkspace = typeof mergedDefinition.workspacePath === 'string' ? mergedDefinition.workspacePath.trim() : '';
  const workspacePathWidened =
    Boolean(nextWorkspace) &&
    (!existingWorkspace || resolveRealOrParent(nextWorkspace) !== resolveRealOrParent(existingWorkspace));
  const inputDirectoryWidened = hasFlowDirectoryBindingWidened(existing, mergedDefinition);
  const existingGuard = existing.preRunGuard;
  const nextGuard =
    mergedDefinition.preRunGuard && typeof mergedDefinition.preRunGuard === 'object'
      ? (mergedDefinition.preRunGuard as { mode?: unknown; path?: unknown; applyOnManual?: unknown })
      : undefined;
  const preRunGuardWeakened =
    Boolean(existingGuard && existingGuard.mode !== 'none') &&
    (!nextGuard ||
      nextGuard.mode === 'none' ||
      nextGuard.mode !== existingGuard!.mode ||
      (existingGuard!.path ?? '') !== (typeof nextGuard.path === 'string' ? nextGuard.path : '') ||
      (existingGuard!.applyOnManual === true && nextGuard.applyOnManual !== true));
  const callerBotRecord =
    execution.run.request.executor.kind === 'bot'
      ? store.get<
          Item & {
            workspacePath?: string;
            permissionPolicy?: ExecutorPermissionPolicy;
            allowShell?: boolean;
          }
        >(STORE_TABLES.bots, execution.run.request.executor.id)
      : undefined;
  const staticDelegationWidened = hasFlowStaticDelegationWidened(
    store,
    existing,
    mergedDefinition,
    isFlowBuilder ? existing : callerBotRecord,
  );
  const existingStepsById = new Map((existing.steps ?? []).map((s) => [s.id, s]));
  const stepChildPolicyWidened =
    Array.isArray(mergedDefinition.steps) &&
    mergedDefinition.steps.some((rawStep) => {
      if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) return false;
      const step = rawStep as Record<string, unknown>;
      const prev = typeof step.id === 'string' ? existingStepsById.get(step.id) : undefined;
      if (typeof step.approvedTargetPolicyRank === 'number') {
        if (
          prev?.approvedTargetPolicyRank === undefined ||
          step.approvedTargetPolicyRank > prev.approvedTargetPolicyRank
        ) {
          return true;
        }
      }
      if (prev?.capChildPolicyToFlow === true && step.capChildPolicyToFlow !== true) {
        return true;
      }
      return false;
    });
  const flowPermissionWidened =
    FLOW_POLICY_RANK[nextFlowPolicy] > FLOW_POLICY_RANK[currentFlowPolicy] ||
    (nextFlowAllowShell && !existingFlowAllowShell) ||
    (nextFlowAllowWorkspaceWrite && existing.allowWorkspaceWrite !== true) ||
    workspacePathWidened ||
    inputDirectoryWidened ||
    preRunGuardWeakened ||
    staticDelegationWidened ||
    stepChildPolicyWidened;

  if (isFlowBuilder) {
    if (flowPermissionWidened) {
      throw new HostError('PERMISSION_DENIED', {
        toolName: name,
        reason: 'Flow Builder cannot widen Flow permissions or bindings.',
      });
    }
  } else if (
    shouldRequireToolApproval({
      approvalTier: flowPermissionWidened ? 'L3_destructive' : UPDATE_FLOW_SPEC.approvalTier,
      trustedAutoApprove,
      destructive: flowPermissionWidened,
      ...(flowPermissionWidened ? { safetyFloorCategory: 'privilege_escalation' as const } : {}),
    })
  ) {
    await approve(
      name,
      {
        flowId: existing.id,
        flowName: typeof mergedDefinition.name === 'string' ? mergedDefinition.name : existing.name,
        changedFields: [...patchKeys, ...(opsList?.length ? [`ops(${opsList.length})`] : [])],
        stepCount: Array.isArray(mergedDefinition.steps) ? mergedDefinition.steps.length : existing.steps.length,
        ...(uniqueSkillIds !== undefined ? { skillCount: uniqueSkillIds.length } : {}),
        ...(flowPermissionWidened ? { warning: 'Flow permission widening requested.' } : {}),
      },
      {
        destinationOverride: `Update Flow · ${existing.name}`,
        sensitiveReason: flowPermissionWidened ? 'FLOW_PERMISSION_WIDEN_CONFIRMATION' : 'FLOW_UPDATE_CONFIRMATION',
        destructive: flowPermissionWidened,
        riskLevel: flowPermissionWidened ? 'high' : 'medium',
        approvalType: 'flow_lifecycle',
        ...(flowPermissionWidened
          ? { safetyFloorCategory: 'privilege_escalation' as const, nonBypassableOnTrustedUpgrade: true }
          : {}),
      },
    );
  }

  const latest = flowsApi.active(parsed.flowId);
  if (latest.version !== existing.version) {
    throw new HostError('TOOL_TARGET_CHANGED', { flowId: latest.id });
  }

  const priorSkillIds = store
    .list<SkillBindingRecord>(STORE_TABLES.capability_refs)
    .filter((ref) => ref.executor.kind === 'flow' && ref.executor.id === latest.id)
    .map((ref) => ref.skillId);
  const beforeSnapshot: Data = {
    definition: flowToEditableDefinition(latest),
    ...(uniqueSkillIds !== undefined ? { skillIdsChanged: true, previousSkillIds: priorSkillIds } : {}),
  };

  intent();
  let saved = flowsApi.save({
    id: latest.id,
    expectedVersion: latest.version,
    definition: mergedDefinition,
  });

  if (skills && uniqueSkillIds !== undefined) {
    const desired = new Set(uniqueSkillIds);
    const current = new Set(priorSkillIds);
    for (const oldId of current) {
      if (!desired.has(oldId)) {
        await skills.handlers['skills.unbind']({ skillId: oldId, executor: { kind: 'flow', id: saved.id } });
      }
    }
    for (const newId of desired) {
      if (!current.has(newId)) {
        await skills.handlers['skills.bind']({
          skillId: newId,
          executor: { kind: 'flow', id: saved.id },
          required: false,
        });
      }
    }
    saved = flowsApi.active(saved.id);
  }

  const callerBotId = run.request.executor.id;
  const sessionId = typeof run.request.target.sessionId === 'string' ? run.request.target.sessionId : undefined;
  const controlAction = isFlowBuilder
    ? undefined
    : recordControlAction?.({
        runId: run.id,
        botId: callerBotId,
        sessionId,
        kind: 'flow_update',
        targetId: saved.id,
        targetName: saved.name,
        summary: `Updated Flow "${saved.name}" (${patchKeys.length > 0 ? patchKeys.join(', ') : 'skills'})`,
        summaryMeta: {
          op: 'updated',
          fields: patchKeys.length > 0 ? patchKeys : ['skills'],
        },
        targetRoute: `flows/${saved.id}`,
        beforeSnapshot,
        afterVersion: saved.version,
      });

  return {
    updated: true,
    flowId: saved.id,
    name: saved.name,
    version: saved.version,
    updatedFields: patchKeys,
    ...(uniqueSkillIds !== undefined ? { skillIds: uniqueSkillIds } : {}),
    route: `flows/${saved.id}`,
    ...(controlAction ? { controlActionId: controlAction.id } : {}),
  };
}

/**
 * Restores a `flow_update` control action during `controlActions.undo`.
 */
export function restoreFlowUpdateControlAction(deps: {
  store: Store;
  flows: Flows;
  skills?: ReturnType<typeof createSkills>;
  targetId: string;
  beforeSnapshot?: Data;
  afterVersion: number;
}): void {
  const { store, flows, skills, targetId, beforeSnapshot, afterVersion } = deps;
  const current = store.get<Flow>(STORE_TABLES.flows, targetId);
  if (!current || current.archived || current.version !== afterVersion || !beforeSnapshot?.definition) {
    throw new HostError('CONTROL_ACTION_STALE', {
      reason: 'This Flow was modified again and cannot be undone here.',
    });
  }
  flows.save({
    id: current.id,
    expectedVersion: current.version,
    definition: beforeSnapshot.definition as Data,
  });
  if (skills && beforeSnapshot.skillIdsChanged === true && Array.isArray(beforeSnapshot.previousSkillIds)) {
    const desired = new Set(
      (beforeSnapshot.previousSkillIds as unknown[]).filter((v): v is string => typeof v === 'string'),
    );
    const existingRefs = store
      .list<SkillBindingRecord>(STORE_TABLES.capability_refs)
      .filter((ref) => ref.executor.kind === 'flow' && ref.executor.id === current.id)
      .map((ref) => ref.skillId);
    for (const id of existingRefs) {
      if (!desired.has(id)) {
        try {
          void skills.handlers['skills.unbind']({ skillId: id, executor: { kind: 'flow', id: current.id } });
        } catch {
          // Ignore removed skills.
        }
      }
    }
    for (const id of desired) {
      if (!existingRefs.includes(id)) {
        try {
          void skills.handlers['skills.bind']({
            skillId: id,
            executor: { kind: 'flow', id: current.id },
            required: false,
          });
        } catch {
          // Ignore disabled/removed skills.
        }
      }
    }
  }
}
