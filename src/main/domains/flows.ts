import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { type EntityAvatarConfig, normalizeEntityAvatarConfig } from '@tidehand/avatar-kit';
import { normalizeBrowserProfileBinding, type BrowserProfileBinding } from '../../shared/browser';
import {
  FLOW_FORMAT_VERSION,
  FLOW_MAX_LOOP_ITERATIONS,
  applyFlowGraphOps,
  makeEdgeId,
  parseFlowAnswerSpec,
  shouldUseDagExecution,
  syncConditionTargetsFromEdges,
  type FlowBranch,
  type FlowEdge,
  type FlowExecutionMode,
  type FlowGraphLayout,
  type FlowGraphOp,
  type FlowPoint,
} from '../../shared/flow-graph';
import {
  HostError,
  type Data,
  type ExecutorPermissionPolicy,
  type Handlers,
  type Item,
  type ModelSelection,
  type PreparedRun,
  type PromptPart,
  type Run,
  type Runs,
  type Store,
} from '../../shared/host';
import type { Attachments } from './attachments';
import {
  canWriteGroupSession,
  canWriteSession,
  getBotGrantMode,
  getGroupGrantMode,
  isOwnerPolicy,
  OWNER_PRINCIPAL_ID,
  resolveRunPrincipalId,
  type RemoteAclStore,
} from '../remote/acl';
import { queryFlowHistory } from '../storage/indexed-queries';
import { evaluateRunCapabilities, type RunCapabilityProbes } from '../capabilities/evaluate-run';
import { assembleFlowSystemContext } from '../context/assemblers';
import { renderSystemSegments } from '../context/segments';
import { consumeRunDeliverableAttachments } from './attach-file-tool';
import { consumeRunGuardrailNotices } from './run-guardrails';
import { allocateFlowRunOutputDir, cleanupFlowRunOutputDir, collectFallbackFlowRunOutputs } from './flow-run-sandbox';
import { digest, id, object, optionalText, read, requestId, selection, terminal, text, version } from './common';
import { evaluatePreRunGuard, normalizePreRunGuard, recordGuardBaseline, type FlowPreRunGuard } from './flow-guard';
import { BUILTIN_FLOW_TEMPLATES, extractStructuredJson } from './flow-templates';
import { assertNoSecretFields } from './settings-tools';
import type { TurnChanges } from './turn-changes';

const PERMISSION_POLICIES = new Set<ExecutorPermissionPolicy>(['ask', 'workspace_auto', 'trusted']);
const OUTPUT_MODES = new Set<FlowOutputMode>(['markdown', 'json', 'table']);
const NOTIFY_POLICIES = new Set<FlowNotifyPolicy>(['always', 'on_error_only', 'never']);
const FIELD_TYPES = new Set<FieldType>([
  'text',
  'textarea',
  'select',
  'number',
  'boolean',
  'json',
  'file',
  'image',
  'directory',
]);
const NO_UPDATE_MARKER = '[[no-update]]';
const ALLOWED_DEFINITION_KEYS = new Set([
  'name',
  'goal',
  'steps',
  'output',
  'completion',
  'inputFields',
  'outputMode',
  'inputPresets',
  'notifyPolicy',
  'silentWhenNoUpdate',
  'allowWorkspaceWrite',
  'allowWebSearch',
  'allowShell',
  'browserProfile',
  'preRunGuard',
  'workspacePath',
  'permissionPolicy',
  'selection',
  'edges',
  'layout',
  'executionMode',
  'paused',
  'avatar',
  'formatVersion',
]);
const SCHEDULE_LIKE_KEYS = new Set([
  'schedule',
  'schedules',
  'cron',
  'interval',
  'frequency',
  'trigger',
  'triggers',
  'timezone',
  'runAt',
  'cadence',
]);

export type FieldType = 'text' | 'textarea' | 'select' | 'number' | 'boolean' | 'json' | 'file' | 'image' | 'directory';
export type FlowField = {
  name: string;
  type: FieldType;
  required: boolean;
  defaultValue?: unknown;
  placeholder?: string;
  options?: string[];
  multiple?: boolean;
};
export type FlowInputPreset = { id: string; name: string; values: Data };
export type FlowOutputMode = 'markdown' | 'json' | 'table';
export type FlowNotifyPolicy = 'always' | 'on_error_only' | 'never';
export type FlowStepKind = 'instruction' | 'object_call' | 'tool' | 'condition' | 'approval' | 'flow_call';
export type FlowStep = {
  id: string;
  title?: string;
  instruction: string;
  required: boolean;
  kind: FlowStepKind;
  targetBotId?: string;
  targetFlowId?: string;
  toolName?: string;
  conditionExpr?: string;
  onTrueStepId?: string;
  onFalseStepId?: string;
  approvalPrompt?: string;
  answerSpec?: string;
  maxIterations?: number;
  repeatable?: boolean;
  position?: FlowPoint;
};
export type FlowSkill = { skillId: string; required: boolean };
export type Flow = Item & {
  version: number;
  name: string;
  goal: string;
  steps: FlowStep[];
  inputFields: FlowField[];
  output: string;
  completion: string;
  outputMode?: FlowOutputMode;
  inputPresets?: FlowInputPreset[];
  notifyPolicy?: FlowNotifyPolicy;
  silentWhenNoUpdate?: boolean;
  selection?: ModelSelection;
  workspacePath?: string;
  permissionPolicy?: ExecutorPermissionPolicy;
  allowWorkspaceWrite?: boolean;
  allowWebSearch?: boolean;
  allowShell?: boolean;
  browserProfile?: BrowserProfileBinding;
  preRunGuard?: FlowPreRunGuard;
  edges?: FlowEdge[];
  layout?: FlowGraphLayout;
  executionMode?: FlowExecutionMode;
  paused?: boolean;
  avatar?: EntityAvatarConfig;
  groupId?: string;
  formatVersion?: number;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
  origin?: Data;
  skillRefs?: FlowSkill[];
};
type FlowVersion = Item & { flowId: string; definition: Flow };

function normalizeWorkspacePath(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const raw = text(value, 'workspacePath', 4096);
  if (!isAbsolute(raw)) {
    throw new HostError('INVALID_FIELD', { field: 'workspacePath', reason: 'Must be an absolute directory path' });
  }
  try {
    const resolved = realpathSync(raw);
    if (!statSync(resolved).isDirectory()) throw new HostError('INVALID_DIRECTORY', { field: 'workspacePath' });
    return resolved;
  } catch (error) {
    if (error instanceof HostError) throw error;
    throw new HostError('INVALID_DIRECTORY', { field: 'workspacePath' });
  }
}

function normalizePermissionPolicy(value: unknown): ExecutorPermissionPolicy {
  if (value === undefined || value === null || value === '') return 'workspace_auto';
  if (typeof value === 'string' && PERMISSION_POLICIES.has(value as ExecutorPermissionPolicy)) {
    return value as ExecutorPermissionPolicy;
  }
  throw new HostError('INVALID_FIELD', {
    field: 'permissionPolicy',
    reason: 'Must be one of: ask, workspace_auto, trusted',
    allowedValues: ['ask', 'workspace_auto', 'trusted'],
  });
}

function redactFlowInput(input: Data | undefined): string {
  if (!input || !Object.keys(input).length) return '{}';
  return JSON.stringify(
    input,
    (key, value) =>
      /token|password|secret|api.?key|authorization|credential|cookie/i.test(key) ? '[REDACTED]' : value,
    2,
  );
}

function formatDurationMs(startedAt?: number, endedAt?: number): string {
  if (!startedAt || !endedAt) return '—';
  const seconds = Math.max(1, Math.round((endedAt - startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function normalizeOutputMode(value: unknown): FlowOutputMode {
  if (value === undefined || value === null || value === '') return 'markdown';
  if (typeof value === 'string' && OUTPUT_MODES.has(value as FlowOutputMode)) return value as FlowOutputMode;
  throw new HostError('INVALID_FIELD', {
    field: 'outputMode',
    reason: 'Must be one of: markdown, json, table',
    allowedValues: ['markdown', 'json', 'table'],
  });
}

function normalizeNotifyPolicy(value: unknown): FlowNotifyPolicy {
  if (value === undefined || value === null || value === '') return 'always';
  if (typeof value === 'string' && NOTIFY_POLICIES.has(value as FlowNotifyPolicy)) return value as FlowNotifyPolicy;
  throw new HostError('INVALID_FIELD', {
    field: 'notifyPolicy',
    reason: 'Must be one of: always, on_error_only, never',
    allowedValues: ['always', 'on_error_only', 'never'],
  });
}

function parseDirectoryValue(field: string, value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 || !isAbsolute(value.trim())) {
    throw new HostError('INVALID_FLOW_INPUT', { field });
  }
  try {
    const resolved = realpathSync(value.trim());
    if (!statSync(resolved).isDirectory()) throw new HostError('INVALID_DIRECTORY', { field });
    return resolved;
  } catch (error) {
    if (error instanceof HostError) throw error;
    throw new HostError('INVALID_DIRECTORY', { field });
  }
}

function parseAttachmentIds(field: string, value: unknown): string[] {
  const list = typeof value === 'string' ? [value] : Array.isArray(value) ? value : undefined;
  if (!list || list.length > 10) throw new HostError('INVALID_FLOW_INPUT', { field });
  const cleaned: string[] = [];
  for (const item of list) {
    if (typeof item !== 'string' || !item.trim() || item.length > 200) {
      throw new HostError('INVALID_FLOW_INPUT', { field });
    }
    cleaned.push(item.trim());
  }
  return cleaned;
}

function parseValue(field: FlowField, value: unknown) {
  if (value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0)) {
    if (field.required) throw new HostError('FLOW_INPUT_REQUIRED', { field: field.name });
    return undefined;
  }
  if (field.type === 'text' && typeof value === 'string' && value.length <= 16_000) return value;
  if (field.type === 'textarea' && typeof value === 'string' && value.length <= 64_000) return value;
  if (field.type === 'number' && typeof value === 'number' && Number.isFinite(value)) return value;
  if (field.type === 'boolean' && typeof value === 'boolean') return value;
  if (field.type === 'json' && typeof value === 'object' && (JSON.stringify(value)?.length ?? Infinity) <= 32_000)
    return value;
  if (field.type === 'select') {
    const allowed = new Set(field.options ?? []);
    if (field.multiple) {
      if (Array.isArray(value) && value.every((v) => typeof v === 'string' && (!allowed.size || allowed.has(v))))
        return value;
    } else if (typeof value === 'string' && (!allowed.size || allowed.has(value))) {
      return value;
    }
    throw new HostError('INVALID_FLOW_INPUT', {
      field: field.name,
      reason: field.multiple ? 'Expected an array of allowed options' : 'Value must match one of the declared options',
      ...(field.options?.length ? { allowedValues: field.options.slice(0, 16) } : {}),
    });
  }
  if (field.type === 'file' || field.type === 'image') {
    const ids = parseAttachmentIds(field.name, value);
    return field.multiple ? ids : ids[0];
  }
  if (field.type === 'directory') {
    return parseDirectoryValue(field.name, value);
  }
  throw new HostError('INVALID_FLOW_INPUT', { field: field.name, reason: `Expected a valid ${field.type} value` });
}

function readFields(source: unknown): FlowField[] {
  if (source === undefined) return [];
  if (!Array.isArray(source) || source.length > 40) {
    throw new HostError('INVALID_FIELD', {
      field: 'inputFields',
      reason: 'Expected an array of up to 40 input field definitions',
    });
  }
  const used = new Set<string>();
  return source.map((item) => {
    const value = object(item, 'inputFields');
    const name = text(value.name, 'inputFields.name', 100);
    if (used.has(name)) throw new HostError('DUPLICATE_FLOW_INPUT', { field: name });
    used.add(name);
    const kind = value.type;
    if (typeof kind !== 'string' || !FIELD_TYPES.has(kind as FieldType)) {
      throw new HostError('INVALID_FIELD', {
        field: `inputFields.${name}.type`,
        reason: 'Unsupported input field type',
        allowedValues: [...FIELD_TYPES],
      });
    }
    const options =
      kind === 'select' && Array.isArray(value.options)
        ? value.options
            .filter((opt): opt is string => typeof opt === 'string' && opt.trim().length > 0)
            .map((opt) => opt.trim().slice(0, 120))
            .slice(0, 40)
        : undefined;
    if (kind === 'select' && (!options || options.length === 0)) {
      throw new HostError('INVALID_FIELD', {
        field: `inputFields.${name}.options`,
        reason: 'Select fields require a non-empty array of string options',
      });
    }
    const field: FlowField = {
      name,
      type: kind as FieldType,
      required: value.required === true,
      ...(optionalText(value.placeholder, 'placeholder', 200)
        ? { placeholder: optionalText(value.placeholder, 'placeholder', 200) }
        : {}),
      ...(options ? { options } : {}),
      ...(value.multiple === true && (kind === 'select' || kind === 'file' || kind === 'image')
        ? { multiple: true }
        : {}),
    };
    if (value.defaultValue !== undefined && value.defaultValue !== '' && kind !== 'file' && kind !== 'image') {
      field.defaultValue = parseValue({ ...field, required: false }, value.defaultValue);
    }
    return field;
  });
}

function readPresets(source: unknown, fields: FlowField[]): FlowInputPreset[] | undefined {
  if (source === undefined) return undefined;
  if (!Array.isArray(source) || source.length > 20) {
    throw new HostError('INVALID_FIELD', { field: 'inputPresets', reason: 'Expected an array of up to 20 presets' });
  }
  const byName = new Map(fields.map((f) => [f.name, f]));
  return source.map((item) => {
    const row = object(item, 'inputPresets');
    const presetId = optionalText(row.id, 'presetId', 120) ?? id();
    const name = text(row.name, 'presetName', 80);
    const rawValues = object(row.values ?? {}, 'values');
    const validated: Data = {};
    for (const [k, v] of Object.entries(rawValues)) {
      const def = byName.get(k);
      if (!def || def.type === 'file' || def.type === 'image') continue;
      if (v === undefined || v === null || v === '') continue;
      validated[k] = parseValue({ ...def, required: false }, v);
    }
    return { id: presetId, name, values: validated };
  });
}

function hasNonEmptyField(raw: unknown): boolean {
  return typeof raw === 'string' ? raw.trim().length > 0 : raw !== undefined && raw !== null;
}

function readSteps(source: unknown, options?: { allowConditionCycles?: boolean; strictKinds?: boolean }) {
  if (!Array.isArray(source) || !source.length || source.length > 40) {
    throw new HostError('INVALID_FIELD', {
      field: 'steps',
      reason: 'Required non-empty array of 1-40 step objects, each with an instruction',
    });
  }
  const used = new Set<string>();
  const validKinds = new Set<FlowStepKind>([
    'instruction',
    'object_call',
    'tool',
    'condition',
    'approval',
    'flow_call',
  ]);
  const parsed = source.map((item, index): FlowStep => {
    const value = typeof item === 'string' ? { instruction: item } : object(item, `steps[${index}]`);
    const stepId = optionalText(value.id, `steps[${index}].id`, 120) ?? String(index + 1);
    if (used.has(stepId)) throw new HostError('DUPLICATE_FLOW_STEP', { stepId });
    used.add(stepId);
    const kind = (value.kind ?? 'instruction') as FlowStepKind;
    if (!validKinds.has(kind)) {
      throw new HostError('INVALID_FLOW_STEP', {
        stepId,
        field: `steps[${index}].kind`,
        reason: 'Step kind must be one of: instruction, object_call, tool, condition, approval, flow_call',
        allowedValues: ['instruction', 'object_call', 'tool', 'condition', 'approval', 'flow_call'],
      });
    }
    const title = optionalText(value.title, `steps[${index}].title`, 120);
    if (options?.strictKinds) {
      if (kind !== 'condition') {
        for (const fieldName of ['conditionExpr', 'onTrueStepId', 'onFalseStepId'] as const) {
          if (hasNonEmptyField(value[fieldName])) {
            throw new HostError('INVALID_FLOW_STEP', {
              stepId,
              field: `steps[${index}].${fieldName}`,
              reason: `${fieldName} is only valid on kind="condition" steps (step "${stepId}" has kind="${kind}"). Add a dedicated kind="condition" gate step and connect its yes/no edges to downstream steps.`,
            });
          }
        }
      }
      if (kind !== 'object_call' && hasNonEmptyField(value.targetBotId)) {
        throw new HostError('INVALID_FLOW_STEP', {
          stepId,
          field: `steps[${index}].targetBotId`,
          reason: `targetBotId is only valid on kind="object_call" steps (step "${stepId}" has kind="${kind}").`,
        });
      }
      if (kind !== 'flow_call' && hasNonEmptyField(value.targetFlowId)) {
        throw new HostError('INVALID_FLOW_STEP', {
          stepId,
          field: `steps[${index}].targetFlowId`,
          reason: `targetFlowId is only valid on kind="flow_call" steps (step "${stepId}" has kind="${kind}").`,
        });
      }
      if (kind !== 'tool' && hasNonEmptyField(value.toolName)) {
        throw new HostError('INVALID_FLOW_STEP', {
          stepId,
          field: `steps[${index}].toolName`,
          reason: `toolName is only valid on kind="tool" steps (step "${stepId}" has kind="${kind}").`,
        });
      }
      if (kind !== 'approval' && hasNonEmptyField(value.approvalPrompt)) {
        throw new HostError('INVALID_FLOW_STEP', {
          stepId,
          field: `steps[${index}].approvalPrompt`,
          reason: `approvalPrompt is only valid on kind="approval" steps (step "${stepId}" has kind="${kind}").`,
        });
      }
    }
    const targetBotId =
      kind === 'object_call' ? optionalText(value.targetBotId, `steps[${index}].targetBotId`, 200) : undefined;
    const targetFlowId =
      kind === 'flow_call' ? optionalText(value.targetFlowId, `steps[${index}].targetFlowId`, 200) : undefined;
    const toolName = kind === 'tool' ? optionalText(value.toolName, `steps[${index}].toolName`, 200) : undefined;
    const conditionExpr =
      kind === 'condition' ? optionalText(value.conditionExpr, `steps[${index}].conditionExpr`, 1000) : undefined;
    const onTrueStepId =
      kind === 'condition' ? optionalText(value.onTrueStepId, `steps[${index}].onTrueStepId`, 120) : undefined;
    const onFalseStepId =
      kind === 'condition' ? optionalText(value.onFalseStepId, `steps[${index}].onFalseStepId`, 120) : undefined;
    const approvalPrompt =
      kind === 'approval' ? optionalText(value.approvalPrompt, `steps[${index}].approvalPrompt`, 1000) : undefined;
    const answerSpec = optionalText(value.answerSpec, `steps[${index}].answerSpec`, 2000);
    if (answerSpec) {
      const checkedSpec = parseFlowAnswerSpec(answerSpec);
      if (checkedSpec.problems.length > 0) {
        throw new HostError('INVALID_FLOW_STEP', {
          stepId,
          field: `steps[${index}].answerSpec`,
          reason: checkedSpec.problems[0]!.message,
        });
      }
    }
    let maxIterations: number | undefined;
    if (value.maxIterations !== undefined && value.maxIterations !== null) {
      if (
        typeof value.maxIterations !== 'number' ||
        !Number.isInteger(value.maxIterations) ||
        value.maxIterations < 1 ||
        value.maxIterations > FLOW_MAX_LOOP_ITERATIONS
      ) {
        throw new HostError('INVALID_FLOW_STEP', {
          stepId,
          field: `steps[${index}].maxIterations`,
          reason: `maxIterations must be an integer between 1 and ${FLOW_MAX_LOOP_ITERATIONS}.`,
        });
      }
      maxIterations = value.maxIterations;
    }
    let position: FlowPoint | undefined;
    if (value.position !== undefined && value.position !== null) {
      const posObj = object(value.position, `steps[${index}].position`);
      if (
        typeof posObj.x !== 'number' ||
        !Number.isFinite(posObj.x) ||
        typeof posObj.y !== 'number' ||
        !Number.isFinite(posObj.y)
      ) {
        throw new HostError('INVALID_FLOW_STEP', {
          stepId,
          field: `steps[${index}].position`,
          reason: 'Position x and y must be finite numbers.',
        });
      }
      position = { x: Math.round(posObj.x), y: Math.round(posObj.y) };
    }
    return {
      id: stepId,
      ...(title ? { title } : {}),
      instruction: text(value.instruction, `steps[${index}].instruction`, 4000),
      required: value.required !== false,
      kind,
      ...(targetBotId ? { targetBotId } : {}),
      ...(targetFlowId ? { targetFlowId } : {}),
      ...(toolName ? { toolName } : {}),
      ...(conditionExpr ? { conditionExpr } : {}),
      ...(onTrueStepId ? { onTrueStepId } : {}),
      ...(onFalseStepId ? { onFalseStepId } : {}),
      ...(approvalPrompt ? { approvalPrompt } : {}),
      ...(answerSpec ? { answerSpec } : {}),
      ...(maxIterations !== undefined ? { maxIterations } : {}),
      ...(value.repeatable === true ? { repeatable: true } : {}),
      ...(position ? { position } : {}),
    };
  });
  const stepMap = new Map(parsed.map((step) => [step.id, step]));
  for (const step of parsed) {
    if (step.kind === 'condition') {
      if (step.onTrueStepId && (!used.has(step.onTrueStepId) || step.onTrueStepId === step.id)) {
        throw new HostError('INVALID_FLOW_STEP', {
          stepId: step.id,
          field: 'onTrueStepId',
          reason: 'Branch target step ID must exist and differ from current step.',
        });
      }
      if (step.onFalseStepId && (!used.has(step.onFalseStepId) || step.onFalseStepId === step.id)) {
        throw new HostError('INVALID_FLOW_STEP', {
          stepId: step.id,
          field: 'onFalseStepId',
          reason: 'Branch target step ID must exist and differ from current step.',
        });
      }
    }
  }
  // Detect cycles across condition branch targets (DFS 3-color traversal) only in linear/single_turn
  // Flows. DAG Flows explicitly support controlled loops across any node types via `edges` + `maxIterations`.
  if (!options?.allowConditionCycles) {
    const visitState = new Map<string, 1 | 2>();
    const dfsCondition = (nodeId: string) => {
      const state = visitState.get(nodeId);
      if (state === 1) {
        throw new HostError('INVALID_FLOW_STEP', {
          stepId: nodeId,
          field: 'steps',
          reason: 'Condition branch targets must not form a cycle.',
        });
      }
      if (state === 2) return;
      visitState.set(nodeId, 1);
      const node = stepMap.get(nodeId);
      if (node?.kind === 'condition') {
        if (node.onTrueStepId) dfsCondition(node.onTrueStepId);
        if (node.onFalseStepId) dfsCondition(node.onFalseStepId);
      }
      visitState.set(nodeId, 2);
    };
    for (const step of parsed) {
      if (step.kind === 'condition') dfsCondition(step.id);
    }
  }
  return parsed;
}

function readEdges(
  source: unknown,
  stepIds: ReadonlySet<string>,
  options?: { stepKindById?: ReadonlyMap<string, FlowStepKind>; strictBranchSource?: boolean },
): FlowEdge[] | undefined {
  if (source === undefined || source === null) return undefined;
  if (!Array.isArray(source) || source.length > 160) {
    throw new HostError('INVALID_FIELD', { field: 'edges', reason: 'edges must be an array of at most 160 items.' });
  }
  const seen = new Set<string>();
  const edges: FlowEdge[] = [];
  for (let i = 0; i < source.length; i++) {
    const raw = object(source[i], `edges[${i}]`);
    const from = text(raw.from, `edges[${i}].from`, 120);
    const to = text(raw.to, `edges[${i}].to`, 120);
    if (!stepIds.has(from) || !stepIds.has(to) || from === to) {
      throw new HostError('INVALID_FLOW_STEP', {
        field: `edges[${i}]`,
        reason: 'Edge endpoints must reference distinct existing step IDs.',
      });
    }
    let branch: FlowBranch | undefined;
    if (raw.branch !== undefined && raw.branch !== null && raw.branch !== '') {
      if (raw.branch !== 'yes' && raw.branch !== 'no') {
        throw new HostError('INVALID_FIELD', { field: `edges[${i}].branch`, allowedValues: ['yes', 'no'] });
      }
      const sourceKind = options?.stepKindById?.get(from);
      if (sourceKind && sourceKind !== 'condition' && sourceKind !== 'approval') {
        if (options?.strictBranchSource) {
          throw new HostError('INVALID_FLOW_STEP', {
            stepId: from,
            field: `edges[${i}].branch`,
            reason: `Branch edges ("yes"/"no") can only originate from kind="condition" or kind="approval" steps (step "${from}" has kind="${sourceKind}").`,
          });
        }
        // In non-strict visual saves (e.g. changing a node's kind away from condition), strip stale branch tags.
        branch = undefined;
      } else {
        branch = raw.branch;
      }
    }
    const key = `${from}|${branch ?? ''}|${to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const edgeId = optionalText(raw.id, `edges[${i}].id`, 180) ?? makeEdgeId(from, to, branch);
    edges.push({ id: edgeId, from, to, ...(branch ? { branch } : {}) });
  }
  return edges;
}

function readLayout(source: unknown): FlowGraphLayout | undefined {
  if (source === undefined || source === null) return undefined;
  const raw = object(source, 'layout');
  if (raw.viewport === undefined || raw.viewport === null) return {};
  const vp = object(raw.viewport, 'layout.viewport');
  if (
    typeof vp.x !== 'number' ||
    !Number.isFinite(vp.x) ||
    typeof vp.y !== 'number' ||
    !Number.isFinite(vp.y) ||
    typeof vp.scale !== 'number' ||
    !Number.isFinite(vp.scale) ||
    vp.scale <= 0.1 ||
    vp.scale > 4
  ) {
    throw new HostError('INVALID_FIELD', { field: 'layout.viewport' });
  }
  return { viewport: { x: vp.x, y: vp.y, scale: vp.scale } };
}

function normalizeExecutionMode(value: unknown): FlowExecutionMode | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (value === 'single_turn' || value === 'dag') return value;
  throw new HostError('INVALID_FIELD', { field: 'executionMode', allowedValues: ['single_turn', 'dag'] });
}

export type ValidatedFlowDefinition = Pick<
  Flow,
  | 'name'
  | 'goal'
  | 'steps'
  | 'inputFields'
  | 'output'
  | 'completion'
  | 'outputMode'
  | 'inputPresets'
  | 'notifyPolicy'
  | 'silentWhenNoUpdate'
  | 'allowWorkspaceWrite'
  | 'allowWebSearch'
  | 'allowShell'
  | 'browserProfile'
  | 'preRunGuard'
  | 'selection'
  | 'workspacePath'
  | 'permissionPolicy'
  | 'edges'
  | 'layout'
  | 'executionMode'
  | 'paused'
  | 'formatVersion'
>;

export function validateFlowDefinition(
  rawDefinition: unknown,
  options?: { strictKeys?: boolean; previous?: Flow; fallbackSource?: Data },
): ValidatedFlowDefinition {
  const source = object(rawDefinition, 'definition');
  if (options?.strictKeys) {
    const unknownKey = Object.keys(source).find((key) => !ALLOWED_DEFINITION_KEYS.has(key));
    if (unknownKey) {
      throw new HostError('INVALID_FIELD', {
        field: `definition.${unknownKey}`,
        reason: `Unsupported field "${unknownKey}" in Flow definition`,
        hint: SCHEDULE_LIKE_KEYS.has(unknownKey)
          ? 'create_flow creates a Flow definition only; it does not accept schedule or trigger fields.'
          : 'Allowed definition fields: name, goal, steps, output, completion, inputFields, outputMode, inputPresets, notifyPolicy, silentWhenNoUpdate, workspacePath, permissionPolicy, selection.',
      });
    }
  }
  const fallback = options?.fallbackSource;
  const previous = options?.previous;
  const name = text(source.name, 'name', 120);
  const goal = text(source.goal, 'goal');
  const explicitMode = Object.hasOwn(source, 'executionMode')
    ? source.executionMode
    : fallback && Object.hasOwn(fallback, 'executionMode')
      ? fallback.executionMode
      : previous?.executionMode;
  const allowConditionCycles = Boolean(Array.isArray(source.edges) || explicitMode === 'dag');
  const steps = readSteps(source.steps, { allowConditionCycles, strictKinds: options?.strictKeys === true });
  const output = text(source.output, 'output', 4000);
  const completion = optionalText(source.completion, 'completion', 4000) ?? 'Produce the specified output';
  const inputFields = readFields(source.inputFields);
  const workspacePath = Object.hasOwn(source, 'workspacePath')
    ? normalizeWorkspacePath(source.workspacePath)
    : fallback && Object.hasOwn(fallback, 'workspacePath')
      ? normalizeWorkspacePath(fallback.workspacePath)
      : previous?.workspacePath;
  const permissionPolicy = Object.hasOwn(source, 'permissionPolicy')
    ? normalizePermissionPolicy(source.permissionPolicy)
    : fallback && Object.hasOwn(fallback, 'permissionPolicy')
      ? normalizePermissionPolicy(fallback.permissionPolicy)
      : (previous?.permissionPolicy ?? 'workspace_auto');
  const outputMode = Object.hasOwn(source, 'outputMode')
    ? normalizeOutputMode(source.outputMode)
    : fallback && Object.hasOwn(fallback, 'outputMode')
      ? normalizeOutputMode(fallback.outputMode)
      : (previous?.outputMode ?? 'markdown');
  const notifyPolicy = Object.hasOwn(source, 'notifyPolicy')
    ? normalizeNotifyPolicy(source.notifyPolicy)
    : fallback && Object.hasOwn(fallback, 'notifyPolicy')
      ? normalizeNotifyPolicy(fallback.notifyPolicy)
      : (previous?.notifyPolicy ?? 'always');
  const silentWhenNoUpdate = Object.hasOwn(source, 'silentWhenNoUpdate')
    ? source.silentWhenNoUpdate === true
    : fallback && Object.hasOwn(fallback, 'silentWhenNoUpdate')
      ? fallback.silentWhenNoUpdate === true
      : (previous?.silentWhenNoUpdate ?? false);
  const allowWorkspaceWrite = Object.hasOwn(source, 'allowWorkspaceWrite')
    ? source.allowWorkspaceWrite === true
    : fallback && Object.hasOwn(fallback, 'allowWorkspaceWrite')
      ? fallback.allowWorkspaceWrite === true
      : (previous?.allowWorkspaceWrite ?? false);
  const allowWebSearch = Object.hasOwn(source, 'allowWebSearch')
    ? source.allowWebSearch === true
    : fallback && Object.hasOwn(fallback, 'allowWebSearch')
      ? fallback.allowWebSearch === true
      : (previous?.allowWebSearch ?? false);
  const allowShell = Object.hasOwn(source, 'allowShell')
    ? source.allowShell === true
    : fallback && Object.hasOwn(fallback, 'allowShell')
      ? fallback.allowShell === true
      : (previous?.allowShell ?? false);
  const browserProfile = Object.hasOwn(source, 'browserProfile')
    ? source.browserProfile === null || source.browserProfile === undefined
      ? undefined
      : normalizeBrowserProfileBinding(source.browserProfile)
    : fallback && Object.hasOwn(fallback, 'browserProfile')
      ? fallback.browserProfile === null || fallback.browserProfile === undefined
        ? undefined
        : normalizeBrowserProfileBinding(fallback.browserProfile)
      : previous?.browserProfile;
  const preRunGuard = Object.hasOwn(source, 'preRunGuard')
    ? normalizePreRunGuard(source.preRunGuard)
    : fallback && Object.hasOwn(fallback, 'preRunGuard')
      ? normalizePreRunGuard(fallback.preRunGuard)
      : previous?.preRunGuard;
  const inputPresets = Object.hasOwn(source, 'inputPresets')
    ? readPresets(source.inputPresets, inputFields)
    : fallback && Object.hasOwn(fallback, 'inputPresets')
      ? readPresets(fallback.inputPresets, inputFields)
      : previous?.inputPresets;
  const resolvedSelection = Object.hasOwn(source, 'selection')
    ? selection(source.selection)
    : fallback && Object.hasOwn(fallback, 'selection')
      ? selection(fallback.selection)
      : previous?.selection;
  const stepIds = new Set(steps.map((s) => s.id));
  const stepKindById = new Map(steps.map((s) => [s.id, s.kind]));
  const edgeOpts = { stepKindById, strictBranchSource: options?.strictKeys === true };
  const edges = Object.hasOwn(source, 'edges')
    ? readEdges(source.edges, stepIds, edgeOpts)
    : fallback && Object.hasOwn(fallback, 'edges')
      ? readEdges(fallback.edges, stepIds, edgeOpts)
      : previous?.edges
          ?.filter((e) => stepIds.has(e.from) && stepIds.has(e.to))
          .map((e) => {
            const k = stepKindById.get(e.from);
            if (e.branch && k && k !== 'condition' && k !== 'approval') {
              return { id: makeEdgeId(e.from, e.to), from: e.from, to: e.to };
            }
            return e;
          });
  const syncedSteps = edges ? syncConditionTargetsFromEdges(steps, edges) : steps;
  const layout = Object.hasOwn(source, 'layout')
    ? readLayout(source.layout)
    : fallback && Object.hasOwn(fallback, 'layout')
      ? readLayout(fallback.layout)
      : previous?.layout;
  const executionMode = Object.hasOwn(source, 'executionMode')
    ? normalizeExecutionMode(source.executionMode)
    : fallback && Object.hasOwn(fallback, 'executionMode')
      ? normalizeExecutionMode(fallback.executionMode)
      : previous?.executionMode;
  const paused = Object.hasOwn(source, 'paused')
    ? source.paused === true
    : fallback && Object.hasOwn(fallback, 'paused')
      ? fallback.paused === true
      : (previous?.paused ?? false);
  let avatar = previous?.avatar;
  if (Object.hasOwn(source, 'avatar') || (fallback && Object.hasOwn(fallback, 'avatar'))) {
    const rawAvatar = Object.hasOwn(source, 'avatar') ? source.avatar : fallback?.avatar;
    try {
      avatar = normalizeEntityAvatarConfig(rawAvatar, 'flow');
    } catch {
      throw new HostError('INVALID_FIELD', { field: 'avatar' });
    }
  }
  return {
    name,
    goal,
    steps: syncedSteps,
    inputFields,
    output,
    completion,
    outputMode,
    ...(inputPresets?.length ? { inputPresets } : {}),
    notifyPolicy,
    silentWhenNoUpdate,
    allowWorkspaceWrite,
    ...(allowWebSearch ? { allowWebSearch: true } : {}),
    ...(allowShell ? { allowShell: true } : {}),
    ...(edges !== undefined ? { edges } : {}),
    ...(layout !== undefined ? { layout } : {}),
    ...(executionMode !== undefined ? { executionMode } : {}),
    ...(paused ? { paused: true } : {}),
    ...(avatar !== undefined ? { avatar } : {}),
    formatVersion: FLOW_FORMAT_VERSION,
    ...(browserProfile !== undefined ? { browserProfile } : {}),
    ...(preRunGuard && preRunGuard.mode !== 'none' ? { preRunGuard } : {}),
    selection: resolvedSelection,
    workspacePath,
    permissionPolicy,
  };
}

export function recordFlowStep(
  prepared: PreparedRun,
  stepId: string,
  required: boolean,
  status: string,
  error?: string,
) {
  const metadata = prepared.metadata ?? {};
  const results = {
    ...(metadata.stepResults as Record<string, { status: string; required: boolean; error?: string }> | undefined),
    [stepId]: { status, required, error },
  };
  const always = Array.isArray(metadata.requiredEffectSteps) ? (metadata.requiredEffectSteps as string[]) : [];
  const conditionalGroups = Array.isArray(metadata.conditionalEffectGroups)
    ? (metadata.conditionalEffectGroups as string[][])
    : [];
  const earlyExitRecorded = metadata.earlyExitRecorded === true;
  const failure = Object.values(results).find(
    (result) => result.required && result.status !== 'succeeded' && result.status !== 'skipped',
  );
  const partial = Object.values(results).find(
    (result) => !result.required && result.status !== 'succeeded' && result.status !== 'skipped',
  );
  const missingUnconditional = !earlyExitRecorded && always.some((id) => !Object.hasOwn(results, id));
  const missingConditionalGroup =
    !earlyExitRecorded &&
    conditionalGroups.some(
      (group) =>
        group.length > 0 &&
        !group.some((id) => results[id]?.status === 'succeeded' || results[id]?.status === 'skipped'),
    );
  const stepOutcome = failure
    ? { status: 'failed', error: failure.error ?? 'FLOW_STEP_FAILED' }
    : missingUnconditional || missingConditionalGroup
      ? { status: 'failed', error: 'FLOW_REQUIRED_STEP_NOT_RUN' }
      : partial
        ? { status: 'partial', error: partial.error ?? 'FLOW_STEP_FAILED' }
        : undefined;
  prepared.metadata = { ...metadata, stepResults: results, stepOutcome };
}

/**
 * Records a legitimate business early-exit (e.g. zero new items to process or upstream auth
 * wall reported via `flow_report_no_update`), clearing `FLOW_REQUIRED_STEP_NOT_RUN` for
 * unexecuted downstream steps while preserving any real required-step execution failure.
 */
export function markFlowEarlyExit(prepared: PreparedRun, reason?: string) {
  const metadata = prepared.metadata ?? {};
  const existing =
    (metadata.stepResults as Record<string, { status: string; required: boolean; error?: string }> | undefined) ?? {};
  const hasRealRequiredFailure = Object.values(existing).some(
    (result) => result.required && result.status !== 'succeeded' && result.status !== 'skipped',
  );
  if (hasRealRequiredFailure) {
    return;
  }
  const results = { ...existing };
  const always = Array.isArray(metadata.requiredEffectSteps) ? (metadata.requiredEffectSteps as string[]) : [];
  for (const stepId of always) {
    if (!Object.hasOwn(results, stepId)) {
      results[stepId] = { status: 'skipped', required: true, ...(reason ? { error: reason } : {}) };
    }
  }
  const conditionalGroups = Array.isArray(metadata.conditionalEffectGroups)
    ? (metadata.conditionalEffectGroups as string[][])
    : [];
  for (const group of conditionalGroups) {
    if (group.length > 0 && !group.some((stepId) => results[stepId]?.status === 'succeeded')) {
      for (const stepId of group) {
        if (!Object.hasOwn(results, stepId)) {
          results[stepId] = { status: 'skipped', required: true, ...(reason ? { error: reason } : {}) };
        }
      }
    }
  }
  const currentOutcome = metadata.stepOutcome as { status?: string; error?: string } | undefined;
  const nextOutcome = currentOutcome?.error === 'FLOW_REQUIRED_STEP_NOT_RUN' ? undefined : currentOutcome;
  prepared.metadata = {
    ...metadata,
    stepResults: results,
    stepOutcome: nextOutcome,
    earlyExitRecorded: true,
  };
}

function formatHostClockPromptLine(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const offsetMin = -now.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMin);
  const offsetStr = `${sign}${pad(Math.floor(absMin / 60))}:${pad(absMin % 60)}`;
  const localIso = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}${offsetStr}`;
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  return `Host clock at run start: ${localIso} (UTC: ${now.toISOString()}, timezone: ${tz}). Use this host clock directly instead of fetching external time APIs.`;
}

type BotSubmitter = (input: Data) => { sessionId: string; messageId: string; runId: string };
type GroupSubmitter = (input: Data) => Data;
type GroupSessionCreator = (input: Data) => { id: string };

export interface FlowRunHandoffLink {
  targetKind: 'bot' | 'group';
  targetId: string;
  targetName: string;
  sessionId: string;
  createdAt: number;
}

export function createFlows(
  store: Store,
  runs: Runs,
  submitToBot?: BotSubmitter,
  attachments?: Attachments,
  turnChanges?: TurnChanges,
  dataRoot?: string,
  submitToGroup?: GroupSubmitter,
  extras?: {
    aclStore?: RemoteAclStore;
    createGroupSession?: GroupSessionCreator;
    onVersionChanged?: (flowId: string, newVersion: number, options?: { archived?: boolean }) => void;
    getCapabilityProbes?: () => RunCapabilityProbes | undefined;
    hasChannelBridge?: () => boolean;
  },
) {
  const get = (flowId: string) => read<Flow>(store, 'flows', flowId, 'FLOW_NOT_FOUND');
  function active(flowId: string) {
    const flow = get(flowId);
    if (flow.archived) throw new HostError('FLOW_ARCHIVED', { id: flowId });
    return flow;
  }
  function save(input: Data, origin?: Data) {
    return store.transaction(() => {
      const source = input.definition === undefined ? input : object(input.definition, 'definition');
      const existingId = optionalText(input.id ?? input.flowId, 'flowId', 200);
      const previous = existingId ? get(existingId) : undefined;
      if (previous) version(previous, input.expectedVersion);
      const now = Date.now();
      const validated = validateFlowDefinition(source, { previous, fallbackSource: input });
      const explicitGroupId = Object.hasOwn(input, 'groupId')
        ? optionalText(input.groupId, 'groupId', 200)
        : previous?.groupId;
      const flow: Flow = {
        id: previous?.id ?? id(),
        version: (previous?.version ?? 0) + 1,
        ...validated,
        ...(explicitGroupId ? { groupId: explicitGroupId } : {}),
        archived: previous?.archived ?? false,
        createdAt: previous?.createdAt ?? now,
        updatedAt: now,
        origin:
          origin?.kind === 'flow_retrospective_apply' || origin?.kind === 'flow_rollback'
            ? origin
            : (previous?.origin ?? origin),
        skillRefs: previous?.skillRefs,
      };
      store.put<FlowVersion>('flow_definition_versions', {
        id: flow.id + ':' + flow.version,
        flowId: flow.id,
        definition: flow,
      });
      const saved = store.put<Flow>('flows', flow);
      if (previous) {
        extras?.onVersionChanged?.(saved.id, saved.version, { archived: saved.archived });
      }
      return saved;
    });
  }
  function rollbackVersion(input: {
    flowId: string;
    targetVersion: number;
    expectedVersion?: unknown;
    origin?: Data;
  }): Flow {
    return store.transaction(() => {
      const flow = active(input.flowId);
      if (input.expectedVersion !== undefined) version(flow, input.expectedVersion);
      if (!Number.isInteger(input.targetVersion) || input.targetVersion < 1 || input.targetVersion >= flow.version) {
        throw new HostError('INVALID_FIELD', {
          field: 'targetVersion',
          reason: 'Target version must be an earlier integer version.',
        });
      }
      const snapshot = read<FlowVersion>(
        store,
        'flow_definition_versions',
        `${flow.id}:${input.targetVersion}`,
        'FLOW_VERSION_NOT_FOUND',
      ).definition;
      const now = Date.now();
      const restored: Flow = {
        ...snapshot,
        id: flow.id,
        version: flow.version + 1,
        archived: false,
        createdAt: flow.createdAt,
        updatedAt: now,
        ...(input.origin ? { origin: input.origin } : { origin: flow.origin }),
      };
      if (flow.groupId !== undefined) restored.groupId = flow.groupId;
      else delete restored.groupId;
      store.put<FlowVersion>('flow_definition_versions', {
        id: `${restored.id}:${restored.version}`,
        flowId: restored.id,
        definition: restored,
      });
      const saved = store.put<Flow>('flows', restored);
      extras?.onVersionChanged?.(saved.id, saved.version, { archived: false });
      return saved;
    });
  }
  function saveSkillRefs(flowId: string, skillRefs: FlowSkill[]) {
    const flow = active(flowId);
    const next = { ...flow, skillRefs, version: flow.version + 1, updatedAt: Date.now() };
    store.put<FlowVersion>('flow_definition_versions', {
      id: next.id + ':' + next.version,
      flowId: next.id,
      definition: next,
    });
    const saved = store.put<Flow>('flows', next);
    extras?.onVersionChanged?.(saved.id, saved.version, { archived: saved.archived });
    return saved.version;
  }
  function prepareInput(flow: Flow, input: Data) {
    const names = new Set(flow.inputFields.map((field) => field.name));
    if (flow.inputFields.length === 0) {
      if ((JSON.stringify(input)?.length ?? Infinity) > 24_000) {
        throw new HostError('INVALID_FLOW_INPUT', { reason: 'Flow input payload exceeds 24,000 characters' });
      }
      return input;
    }
    for (const key of Object.keys(input)) {
      if (!names.has(key)) {
        throw new HostError('INVALID_FLOW_INPUT', {
          field: key,
          reason: `Unknown input field "${key}"`,
          allowedValues: [...names].slice(0, 16),
        });
      }
    }
    const entries = flow.inputFields
      .map((field) => {
        const value = Object.hasOwn(input, field.name) ? input[field.name] : field.defaultValue;
        return [field.name, parseValue(field, value)] as const;
      })
      .filter(([, value]) => value !== undefined);
    return Object.fromEntries(entries);
  }
  function start(input: Data, origin?: Data) {
    const flowId = text(input.id ?? input.flowId, 'flowId', 200);
    const raw = input.input === undefined ? {} : object(input.input, 'input');
    const modelOverride = Object.hasOwn(input, 'modelOverride') ? selection(input.modelOverride) : undefined;
    const fromStepId = optionalText(input.fromStepId, 'fromStepId', 120);
    const onlyStepId = optionalText(input.onlyStepId, 'onlyStepId', 120);
    const flow = active(flowId);
    if (flow.paused === true && (origin?.kind === 'schedule' || origin?.kind === 'webhook')) {
      throw new HostError('FLOW_PAUSED', { flowId });
    }
    if (onlyStepId && !flow.steps.some((step) => step.id === onlyStepId)) {
      throw new HostError('INVALID_FLOW_STEP', {
        stepId: onlyStepId,
        field: 'onlyStepId',
        reason: 'Unknown step ID in Flow.',
      });
    }
    if (fromStepId) {
      const startIdx = flow.steps.findIndex((step) => step.id === fromStepId);
      if (startIdx < 0) {
        throw new HostError('INVALID_FLOW_STEP', {
          stepId: fromStepId,
          field: 'fromStepId',
          reason: 'Unknown step ID in Flow.',
        });
      }
      if (!shouldUseDagExecution(flow)) {
        const sliced = flow.steps.slice(startIdx);
        const slicedIds = new Set(sliced.map((step) => step.id));
        for (const step of sliced) {
          if (step.kind === 'condition') {
            if (step.onTrueStepId && !slicedIds.has(step.onTrueStepId)) {
              throw new HostError('INVALID_FLOW_STEP', {
                stepId: step.id,
                field: 'fromStepId',
                reason: `Condition target "${step.onTrueStepId}" precedes fromStepId "${fromStepId}".`,
              });
            }
            if (step.onFalseStepId && !slicedIds.has(step.onFalseStepId)) {
              throw new HostError('INVALID_FLOW_STEP', {
                stepId: step.id,
                field: 'fromStepId',
                reason: `Condition target "${step.onFalseStepId}" precedes fromStepId "${fromStepId}".`,
              });
            }
          }
        }
      }
    }
    prepareInput(flow, raw);
    const extraOrigin: Data = {
      ...(fromStepId ? { fromStepId } : {}),
      ...(onlyStepId ? { onlyStepId } : {}),
    };
    const mergedOrigin: Data | undefined =
      Object.keys(extraOrigin).length > 0 ? { ...(origin ?? {}), ...extraOrigin } : origin;
    const run = runs.start({
      requestId: 'flow:' + requestId(input),
      trigger: 'flow_manual',
      executor: { kind: 'flow', id: flowId },
      target: { flowId },
      input: raw,
      ...(modelOverride ? { modelOverride } : {}),
      ...(mergedOrigin ? { origin: mergedOrigin } : {}),
    });
    return { runId: run.id };
  }
  function changeStatus(input: Data, archived: boolean) {
    return store.transaction(() => {
      const flow = get(text(input.id ?? input.flowId, 'flowId', 200));
      version(flow, input.expectedVersion);
      const next = { ...flow, archived, version: flow.version + 1, updatedAt: Date.now() };
      store.put<FlowVersion>('flow_definition_versions', {
        id: next.id + ':' + next.version,
        flowId: next.id,
        definition: next,
      });
      const saved = store.put<Flow>('flows', next);
      extras?.onVersionChanged?.(saved.id, saved.version, { archived });
      return saved;
    });
  }

  const handlers: Handlers = {
    'flows.templates': () => BUILTIN_FLOW_TEMPLATES,
    'flows.list': (input) =>
      store
        .list<Flow>('flows')
        .filter((item) => input.includeArchived === true || !item.archived)
        .sort((a, b) => b.updatedAt - a.updatedAt),
    'flows.get': (input) => get(text(input.id ?? input.flowId, 'flowId', 200)),
    'flows.save': (input) => save(input),
    'flows.rollbackVersion': (input) => {
      const flowId = text(input.id ?? input.flowId, 'flowId', 200);
      if (typeof input.targetVersion !== 'number' || !Number.isInteger(input.targetVersion)) {
        throw new HostError('INVALID_FIELD', { field: 'targetVersion' });
      }
      return rollbackVersion({
        flowId,
        targetVersion: input.targetVersion,
        expectedVersion: input.expectedVersion,
      });
    },
    'flows.setAllowWebSearch': (input) =>
      store.transaction(() => {
        const flow = active(text(input.id ?? input.flowId, 'flowId', 200));
        if (input.expectedVersion !== undefined) version(flow, input.expectedVersion);
        const allowWebSearch = input.allowWebSearch === true;
        const next: Flow = { ...flow, version: flow.version + 1, updatedAt: Date.now() };
        if (allowWebSearch) next.allowWebSearch = true;
        else delete next.allowWebSearch;
        store.put<FlowVersion>('flow_definition_versions', {
          id: next.id + ':' + next.version,
          flowId: next.id,
          definition: next,
        });
        const saved = store.put<Flow>('flows', next);
        extras?.onVersionChanged?.(saved.id, saved.version, { archived: saved.archived });
        return saved;
      }),
    'flows.setAllowShell': (input) =>
      store.transaction(() => {
        const flow = active(text(input.id ?? input.flowId, 'flowId', 200));
        if (input.expectedVersion !== undefined) version(flow, input.expectedVersion);
        const allowShell = input.allowShell === true;
        const next: Flow = { ...flow, version: flow.version + 1, updatedAt: Date.now() };
        if (allowShell) next.allowShell = true;
        else delete next.allowShell;
        store.put<FlowVersion>('flow_definition_versions', {
          id: next.id + ':' + next.version,
          flowId: next.id,
          definition: next,
        });
        const saved = store.put<Flow>('flows', next);
        extras?.onVersionChanged?.(saved.id, saved.version, { archived: saved.archived });
        return saved;
      }),
    'flows.archive': (input) => changeStatus(input, true),
    'flows.restore': (input) => changeStatus(input, false),
    'flows.delete': (input) =>
      store.transaction(() => {
        const flowId = text(input.id ?? input.flowId, 'flowId', 200);
        const flow = get(flowId);
        if (input.expectedVersion !== undefined) version(flow, input.expectedVersion);
        const busy = store
          .list<Run>('runs')
          .some(
            (r) => r.request.executor.kind === 'flow' && r.request.executor.id === flowId && !terminal.has(r.status),
          );
        if (busy) throw new HostError('FLOW_BUSY', { id: flowId });

        for (const ver of store.list<FlowVersion>('flow_definition_versions')) {
          if (ver.flowId === flowId) store.remove('flow_definition_versions', ver.id);
        }
        for (const sched of store.list<
          Item & { owner?: { kind?: string; id?: string }; mode?: string; targetId?: string }
        >('schedules')) {
          if (
            (sched.owner?.kind === 'flow' && sched.owner?.id === flowId) ||
            (sched.mode === 'flow' && sched.targetId === flowId)
          ) {
            store.remove('schedules', sched.id);
          }
        }
        for (const tableName of ['grants', 'skill_bindings', 'mcp_bindings', 'watchers', 'webhooks'] as const) {
          for (const row of store.list<
            Item & { executor?: { kind?: string; id?: string }; owner?: { kind?: string; id?: string } }
          >(tableName)) {
            if (
              (row.executor?.kind === 'flow' && row.executor?.id === flowId) ||
              (row.owner?.kind === 'flow' && row.owner?.id === flowId)
            ) {
              store.remove(tableName, row.id);
            }
          }
        }
        for (const pref of store.list<
          Item & {
            pins?: Array<{ kind?: string; id?: string }>;
            itemOrder?: Array<{ kind?: string; id?: string }>;
            version?: number;
          }
        >('sidebar_prefs')) {
          const nextPins = Array.isArray(pref.pins)
            ? pref.pins.filter((p) => !(p.kind === 'flow' && p.id === flowId))
            : pref.pins;
          const nextOrder = Array.isArray(pref.itemOrder)
            ? pref.itemOrder.filter((p) => !(p.kind === 'flow' && p.id === flowId))
            : pref.itemOrder;
          if (nextPins?.length !== pref.pins?.length || nextOrder?.length !== pref.itemOrder?.length) {
            store.put('sidebar_prefs', {
              ...pref,
              ...(nextPins ? { pins: nextPins } : {}),
              ...(nextOrder ? { itemOrder: nextOrder } : {}),
              version: (pref.version ?? 0) + 1,
              updatedAt: Date.now(),
            });
          }
        }
        store.remove('flow_retrospective_state', flowId);
        for (const sug of store.list<Item & { flowId?: string }>('flow_optimization_suggestions')) {
          if (sug.flowId === flowId) store.remove('flow_optimization_suggestions', sug.id);
        }
        store.remove('flows', flowId);
        return { deleted: true, id: flowId };
      }),
    'flows.setPaused': (input) =>
      store.transaction(() => {
        const flow = active(text(input.id ?? input.flowId, 'flowId', 200));
        if (input.expectedVersion !== undefined) version(flow, input.expectedVersion);
        const paused = input.paused === true;
        const next: Flow = { ...flow, version: flow.version + 1, updatedAt: Date.now() };
        if (paused) next.paused = true;
        else delete next.paused;
        store.put<FlowVersion>('flow_definition_versions', {
          id: next.id + ':' + next.version,
          flowId: next.id,
          definition: next,
        });
        const saved = store.put<Flow>('flows', next);
        extras?.onVersionChanged?.(saved.id, saved.version, { archived: saved.archived });
        return saved;
      }),
    'flows.saveLayout': (input) =>
      store.transaction(() => {
        const flow = active(text(input.id ?? input.flowId, 'flowId', 200));
        if (input.expectedVersion !== undefined) version(flow, input.expectedVersion);

        let nextSteps = flow.steps;
        if (input.positions !== undefined) {
          const rawPositions = object(input.positions, 'positions');
          const entries = Object.entries(rawPositions);
          if (entries.length > 200) {
            throw new HostError('INVALID_FIELD', {
              field: 'positions',
              reason: 'Too many step positions (maximum 200).',
            });
          }
          const validatedPositions = new Map<string, { x: number; y: number }>();
          for (const [stepId, rawPoint] of entries) {
            const point = object(rawPoint, `positions.${stepId}`);
            if (
              typeof point.x !== 'number' ||
              !Number.isFinite(point.x) ||
              typeof point.y !== 'number' ||
              !Number.isFinite(point.y)
            ) {
              throw new HostError('INVALID_FIELD', {
                field: `positions.${stepId}`,
                reason: 'Step position must have finite x and y coordinates.',
              });
            }
            validatedPositions.set(stepId, { x: Math.round(point.x), y: Math.round(point.y) });
          }
          if (validatedPositions.size > 0) {
            nextSteps = flow.steps.map((step) => {
              const nextPos = validatedPositions.get(step.id);
              return nextPos ? { ...step, position: nextPos } : step;
            });
          }
        }

        let nextLayout = flow.layout;
        if (input.layout !== undefined) {
          const parsedLayout = readLayout(input.layout);
          if (parsedLayout?.viewport) {
            nextLayout = {
              ...flow.layout,
              viewport: {
                x: Math.round(parsedLayout.viewport.x),
                y: Math.round(parsedLayout.viewport.y),
                scale: parsedLayout.viewport.scale,
              },
            };
          }
        }

        // Persist pure layout geometry in place without bumping semantic Flow versions.
        const next: Flow = {
          ...flow,
          steps: nextSteps,
          ...(nextLayout ? { layout: nextLayout } : {}),
          updatedAt: Date.now(),
        };
        return store.put<Flow>('flows', next);
      }),
    'flows.applyOps': (input) =>
      store.transaction(() => {
        const flow = active(text(input.id ?? input.flowId, 'flowId', 200));
        if (input.expectedVersion !== undefined) version(flow, input.expectedVersion);
        if (!Array.isArray(input.ops) || input.ops.length === 0 || input.ops.length > 60) {
          throw new HostError('INVALID_FIELD', { field: 'ops', reason: 'Expected 1..60 graph operations.' });
        }
        const VALID_OPS = new Set(['add', 'update', 'move', 'remove', 'connect', 'disconnect', 'tidy']);
        for (let i = 0; i < input.ops.length; i++) {
          const rawOp = input.ops[i];
          if (!rawOp || typeof rawOp !== 'object' || Array.isArray(rawOp)) {
            throw new HostError('INVALID_FIELD', { field: `ops[${i}]`, reason: 'Expected an operation object.' });
          }
          const rec = rawOp as Record<string, unknown>;
          if (typeof rec.op !== 'string' || !VALID_OPS.has(rec.op)) {
            throw new HostError('INVALID_FIELD', { field: `ops[${i}].op`, reason: 'Unsupported graph operation.' });
          }
          if (rec.op === 'add' && (typeof rec.instruction !== 'string' || !rec.instruction.trim())) {
            throw new HostError('INVALID_FLOW_STEP', {
              field: `ops[${i}].instruction`,
              reason: 'Add op requires a non-empty instruction.',
            });
          }
          if (rec.op === 'update') {
            if (
              typeof rec.stepId !== 'string' ||
              !rec.stepId.trim() ||
              !rec.patch ||
              typeof rec.patch !== 'object' ||
              Array.isArray(rec.patch)
            ) {
              throw new HostError('INVALID_FLOW_STEP', {
                field: `ops[${i}]`,
                reason: 'Update op requires stepId and patch object.',
              });
            }
            if (Object.hasOwn(rec.patch, 'id')) {
              throw new HostError('INVALID_FLOW_STEP', {
                field: `ops[${i}].patch.id`,
                reason: 'Step ID is immutable.',
              });
            }
          }
          if (rec.op === 'move') {
            const pos = rec.position as Record<string, unknown> | undefined;
            if (
              typeof rec.stepId !== 'string' ||
              !rec.stepId.trim() ||
              !pos ||
              typeof pos !== 'object' ||
              typeof pos.x !== 'number' ||
              !Number.isFinite(pos.x) ||
              typeof pos.y !== 'number' ||
              !Number.isFinite(pos.y)
            ) {
              throw new HostError('INVALID_FLOW_STEP', {
                field: `ops[${i}]`,
                reason: 'Move op requires stepId and finite position {x, y}.',
              });
            }
          }
          if (rec.op === 'remove' && (typeof rec.stepId !== 'string' || !rec.stepId.trim())) {
            throw new HostError('INVALID_FLOW_STEP', {
              field: `ops[${i}].stepId`,
              reason: 'Remove op requires stepId.',
            });
          }
          if (
            rec.op === 'connect' &&
            (typeof rec.from !== 'string' || !rec.from.trim() || typeof rec.to !== 'string' || !rec.to.trim())
          ) {
            throw new HostError('INVALID_FLOW_STEP', {
              field: `ops[${i}]`,
              reason: 'Connect op requires from and to step IDs.',
            });
          }
        }
        let applied: { steps: FlowStep[]; edges: FlowEdge[] };
        try {
          applied = applyFlowGraphOps(flow.steps, flow.edges, input.ops as FlowGraphOp[]);
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'INVALID_FLOW_OP';
          throw new HostError('INVALID_FLOW_STEP', { field: 'ops', reason: msg });
        }
        const nextLayout = input.layout !== undefined ? readLayout(input.layout) : flow.layout;
        const nextMode =
          input.executionMode !== undefined
            ? normalizeExecutionMode(input.executionMode)
            : (flow.executionMode ?? 'dag');
        const validated = validateFlowDefinition(
          {
            name: flow.name,
            goal: flow.goal,
            steps: applied.steps,
            edges: applied.edges,
            inputFields: flow.inputFields,
            output: flow.output,
            completion: flow.completion,
            outputMode: flow.outputMode,
            inputPresets: flow.inputPresets,
            notifyPolicy: flow.notifyPolicy,
            silentWhenNoUpdate: flow.silentWhenNoUpdate,
            allowWorkspaceWrite: flow.allowWorkspaceWrite,
            allowWebSearch: flow.allowWebSearch,
            allowShell: flow.allowShell,
            browserProfile: flow.browserProfile,
            preRunGuard: flow.preRunGuard,
            selection: flow.selection,
            workspacePath: flow.workspacePath,
            permissionPolicy: flow.permissionPolicy,
            ...(nextLayout !== undefined ? { layout: nextLayout } : {}),
            executionMode: nextMode,
            paused: flow.paused === true,
          },
          { previous: flow },
        );
        const next: Flow = {
          ...flow,
          ...validated,
          version: flow.version + 1,
          updatedAt: Date.now(),
        };
        store.put<FlowVersion>('flow_definition_versions', {
          id: next.id + ':' + next.version,
          flowId: next.id,
          definition: next,
        });
        const saved = store.put<Flow>('flows', next);
        extras?.onVersionChanged?.(saved.id, saved.version);
        return saved;
      }),
    'flows.exportFile': (input) => {
      const flow = get(text(input.id ?? input.flowId, 'flowId', 200));
      const secretPattern =
        /\b(?:sk-[a-zA-Z0-9_-]{16,}|gh[pousr]_[a-zA-Z0-9]{20,}|xox[baprs]-[a-zA-Z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[a-zA-Z0-9._-]{16,})\b/;
      // Strip machine-local directory field defaults and presets alongside workspacePath/selection/browserProfile.
      const dirFieldNames = new Set(flow.inputFields.filter((f) => f.type === 'directory').map((f) => f.name));
      const sanitizedFields = flow.inputFields.map((field) => {
        if (field.type !== 'directory' || field.defaultValue === undefined) return field;
        const { defaultValue: _strippedDir, ...rest } = field;
        return rest;
      });
      const sanitizedPresets = flow.inputPresets?.map((preset) => {
        if (!dirFieldNames.size) return preset;
        const nextValues: Data = {};
        for (const [k, v] of Object.entries(preset.values)) {
          if (!dirFieldNames.has(k)) nextValues[k] = v;
        }
        return { ...preset, values: nextValues };
      });
      const exportedFlow: Data = {
        name: flow.name,
        goal: flow.goal,
        steps: flow.steps,
        ...(flow.edges ? { edges: flow.edges } : {}),
        ...(flow.layout ? { layout: flow.layout } : {}),
        ...(flow.executionMode ? { executionMode: flow.executionMode } : {}),
        inputFields: sanitizedFields,
        output: flow.output,
        completion: flow.completion,
        ...(flow.outputMode ? { outputMode: flow.outputMode } : {}),
        ...(sanitizedPresets?.length ? { inputPresets: sanitizedPresets } : {}),
        ...(flow.notifyPolicy ? { notifyPolicy: flow.notifyPolicy } : {}),
        ...(flow.silentWhenNoUpdate ? { silentWhenNoUpdate: true } : {}),
        ...(flow.allowWorkspaceWrite ? { allowWorkspaceWrite: true } : {}),
        ...(flow.allowWebSearch ? { allowWebSearch: true } : {}),
        // Strip machine-local workspacePath, selection, and browserProfile on portable export.
      };
      try {
        assertNoSecretFields(exportedFlow);
      } catch {
        throw new HostError('FLOW_EXPORT_SECRET_DETECTED', {
          reason: 'Secret-like field detected in Flow definition. Remove credentials before exporting.',
        });
      }
      const serialized = JSON.stringify(exportedFlow);
      if (secretPattern.test(serialized)) {
        throw new HostError('FLOW_EXPORT_SECRET_DETECTED', {
          reason: 'Plaintext secret/token pattern detected in Flow definition. Remove secrets before exporting.',
        });
      }
      return {
        formatVersion: FLOW_FORMAT_VERSION,
        exportedAt: new Date().toISOString(),
        flow: exportedFlow,
      };
    },
    'flows.importFile': (input) => {
      const bundle = object(input.payload ?? input, 'payload');
      const fmtVer = bundle.formatVersion;
      if (
        fmtVer !== undefined &&
        (typeof fmtVer !== 'number' || !Number.isInteger(fmtVer) || fmtVer < 1 || fmtVer > FLOW_FORMAT_VERSION)
      ) {
        throw new HostError('FLOW_FORMAT_UNSUPPORTED', {
          formatVersion: fmtVer,
          supportedVersion: FLOW_FORMAT_VERSION,
        });
      }
      const rawFlow = object(bundle.flow, 'flow');
      const overrideName = optionalText(input.name, 'name', 120);
      const warnings: string[] = [];

      // Validate strict imported schema before stripping/normalizing local bindings.
      const preliminary: Data = {
        ...rawFlow,
        ...(overrideName ? { name: overrideName } : {}),
        workspacePath: undefined,
        selection: undefined,
        browserProfile: undefined,
        paused: true,
      };
      validateFlowDefinition(preliminary, { strictKeys: true });

      const rawSteps = Array.isArray(preliminary.steps) ? preliminary.steps : [];
      const cleanedSteps = rawSteps.map((rawStep) => {
        if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) return rawStep;
        const s = { ...(rawStep as Record<string, unknown>) };
        const stepLabel = typeof s.id === 'string' && s.id.trim() ? s.id.trim() : 'step';
        if (s.kind === 'object_call' && typeof s.targetBotId === 'string' && s.targetBotId.trim()) {
          const bot = store.get<Item & { archived?: boolean }>('bots', s.targetBotId.trim());
          if (!bot || bot.archived) {
            warnings.push(`Cleared unlinked targetBotId "${s.targetBotId}" on step "${stepLabel}".`);
            delete s.targetBotId;
          }
        }
        if (s.kind === 'flow_call' && typeof s.targetFlowId === 'string' && s.targetFlowId.trim()) {
          const targetFlow = store.get<Item & { archived?: boolean }>('flows', s.targetFlowId.trim());
          if (!targetFlow || targetFlow.archived) {
            warnings.push(`Cleared unlinked targetFlowId "${s.targetFlowId}" on step "${stepLabel}".`);
            delete s.targetFlowId;
          }
        }
        return s;
      });

      if (preliminary.allowShell === true) {
        warnings.push('Disabled allowShell from imported Flow for host safety.');
      }
      if (preliminary.allowWorkspaceWrite === true) {
        warnings.push('Disabled allowWorkspaceWrite from imported Flow for host safety.');
      }
      if (preliminary.permissionPolicy === 'trusted') {
        warnings.push('Downgraded permissionPolicy from "trusted" to "workspace_auto" on import.');
      }

      const sanitized: Data = {
        ...preliminary,
        steps: cleanedSteps,
        allowShell: false,
        allowWorkspaceWrite: false,
        permissionPolicy: preliminary.permissionPolicy === 'trusted' ? 'workspace_auto' : preliminary.permissionPolicy,
        paused: true,
      };
      const created = save({ definition: sanitized }, { kind: 'import', formatVersion: fmtVer ?? FLOW_FORMAT_VERSION });
      return {
        flow: created,
        pausedByDefault: true,
        ...(warnings.length ? { warnings } : {}),
      };
    },
    'flows.start': (input) => {
      const origin =
        input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
          ? (input.origin as Data)
          : undefined;
      return start(input, origin);
    },
    'flows.version': (input) => {
      const flowId = text(input.id ?? input.flowId, 'flowId', 200);
      if (typeof input.version !== 'number') throw new HostError('INVALID_FIELD', { field: 'version' });
      return read<FlowVersion>(
        store,
        'flow_definition_versions',
        flowId + ':' + input.version,
        'FLOW_VERSION_NOT_FOUND',
      ).definition;
    },
    'flows.history': (input) => {
      const flowId = text(input.id ?? input.flowId, 'flowId', 200);
      get(flowId);
      const limit = typeof input.limit === 'number' ? Math.max(1, Math.min(200, input.limit)) : 50;
      const beforeRun = typeof input.beforeRunId === 'string' ? runs.get(input.beforeRunId) : undefined;
      if (beforeRun && beforeRun.request.executor.id !== flowId) throw new HostError('RUN_NOT_FOUND');
      return queryFlowHistory(store, flowId, beforeRun, limit);
    },
    'flows.rerun': (input) => {
      const previous = runs.get(text(input.runId, 'runId', 200));
      if (!previous || previous.request.executor.kind !== 'flow') throw new HostError('RUN_NOT_FOUND');
      const callerOrigin =
        input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
          ? (input.origin as Data)
          : undefined;
      return start(
        {
          flowId: previous.request.executor.id,
          requestId: input.requestId,
          input: input.reuseInput === true ? previous.request.input : input.input,
          ...(Object.hasOwn(input, 'fromStepId') ? { fromStepId: input.fromStepId } : {}),
          ...(Object.hasOwn(input, 'onlyStepId') ? { onlyStepId: input.onlyStepId } : {}),
          ...(Object.hasOwn(input, 'modelOverride') ? { modelOverride: input.modelOverride } : {}),
        },
        { ...(callerOrigin ?? {}), rerunOf: previous.id },
      );
    },
    'flows.exportMarkdown': (input) => {
      const runId = text(input.runId, 'runId', 200);
      const run = runs.get(runId);
      if (!run || run.request.executor.kind !== 'flow') throw new HostError('RUN_NOT_FOUND');
      const flow = get(run.request.executor.id);
      const defVer = typeof run.result?.definitionVersion === 'number' ? run.result.definitionVersion : flow.version;
      const versioned = store.get<FlowVersion>('flow_definition_versions', `${flow.id}:${defVer}`)?.definition ?? flow;
      const includeSteps = input.includeSteps !== false;
      const modelInfo = ['modelId', 'connectionName', 'harness']
        .map((key) => run.actualModel?.[key])
        .filter((v): v is string => typeof v === 'string')
        .join(' · ');
      const lines: string[] = [
        `# ${versioned.name}`,
        '',
        `- **Status**: ${run.status}`,
        `- **Trigger**: ${run.request.trigger}`,
        `- **Definition Version**: v${defVer}`,
        `- **Started**: ${new Date(run.startedAt ?? run.createdAt).toISOString()}`,
        ...(run.endedAt
          ? [
              `- **Finished**: ${new Date(run.endedAt).toISOString()} (${formatDurationMs(run.startedAt ?? run.createdAt, run.endedAt)})`,
            ]
          : []),
        ...(modelInfo ? [`- **Model**: ${modelInfo}`] : []),
        '',
        '## Goal',
        '',
        versioned.goal,
        '',
        '## Inputs',
        '',
        '```json',
        redactFlowInput(run.request.input),
        '```',
        '',
      ];
      if (includeSteps && (run.reasoning?.trim() || run.steps?.length)) {
        lines.push('## Execution Steps', '');
        if (run.reasoning?.trim()) {
          lines.push('### Reasoning', '', run.reasoning.trim(), '');
        }
        if (run.steps?.length) {
          for (const step of run.steps) {
            const stepDur = formatDurationMs(step.startedAt, step.endedAt);
            const errorText = step.error
              ? step.errorDetail
                ? `${step.error} (${step.errorDetail})`
                : step.error
              : undefined;
            const suffix = errorText ? ` — Error: ${errorText}` : step.summary ? ` — ${step.summary}` : '';
            lines.push(`- [${step.status}] **${step.label}**${stepDur !== '—' ? ` (${stepDur})` : ''}${suffix}`);
          }
          lines.push('');
        }
      }
      lines.push('## Result', '');
      if (run.text?.trim()) {
        lines.push(run.text.trim());
      } else if (run.result) {
        lines.push('```json', JSON.stringify(run.result, null, 2), '```');
      } else if (run.error) {
        lines.push(`Error: ${run.error}`);
      } else {
        lines.push('_No output recorded._');
      }
      lines.push('');
      const slug =
        versioned.name
          .replace(/[^a-zA-Z0-9\u4e00-\u9fff-_]+/g, '-')
          .replace(/^-|-$/g, '')
          .slice(0, 48) || 'flow-run';
      return {
        fileName: `${slug}-v${defVer}-${run.id.slice(0, 8)}.md`,
        markdown: lines.join('\n'),
      };
    },
    'flows.handoffToBot': (input) => {
      const targetKind: 'bot' | 'group' = input.targetKind === 'group' ? 'group' : 'bot';
      const sessionMode: 'new' | 'latest' = input.sessionMode === 'latest' ? 'latest' : 'new';
      if (targetKind === 'bot' && !submitToBot) throw new HostError('ACTION_UNSUPPORTED');
      if (targetKind === 'group' && !submitToGroup) throw new HostError('ACTION_UNSUPPORTED');
      const runId = text(input.runId, 'runId', 200);
      const key = requestId(input);
      const note = optionalText(input.note, 'note', 4000);
      const explicitSessionId = optionalText(input.sessionId, 'sessionId', 200);
      const run = runs.get(runId);
      if (!run || run.request.executor.kind !== 'flow') throw new HostError('RUN_NOT_FOUND');
      const flow = get(run.request.executor.id);
      const defVer = typeof run.result?.definitionVersion === 'number' ? run.result.definitionVersion : flow.version;
      const versioned = store.get<FlowVersion>('flow_definition_versions', `${flow.id}:${defVer}`)?.definition ?? flow;
      const redactedInput = redactFlowInput(run.request.input);
      const rawOutput =
        run.text?.trim() ||
        (run.result ? JSON.stringify(run.result, null, 2) : '') ||
        (run.error ? `Error: ${run.error}` : '(No output)');
      const clippedOutput =
        rawOutput.length > 12_000 ? `${rawOutput.slice(0, 12_000)}\n\n…(truncated for handoff)` : rawOutput;
      const sections: string[] = [
        `[Flow Handoff] ${versioned.name} (v${defVer} · ${run.status})`,
        `Goal: ${versioned.goal}`,
      ];
      if (redactedInput !== '{}') {
        sections.push(`Inputs:\n\`\`\`json\n${redactedInput.slice(0, 2_000)}\n\`\`\``);
      }
      sections.push(`Flow Result:\n${clippedOutput}`);
      if (note) {
        sections.push(`Follow-up request:\n${note}`);
      } else {
        sections.push('Please review this Flow run result and help me explore next steps.');
      }
      const callerOrigin =
        input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
          ? (input.origin as Data)
          : undefined;
      const handoffOrigin: Data = {
        ...(callerOrigin ?? {}),
        kind: 'flow_handoff',
        handoffFromFlowId: flow.id,
        handoffFromRunId: run.id,
        definitionVersion: defVer,
      };

      const recordHandoffBacklink = (entry: FlowRunHandoffLink) => {
        const latestRun = store.get<Run>('runs', run.id) ?? run;
        const prevResult = (latestRun.result ?? {}) as Data;
        const existing = Array.isArray(prevResult.handoffs) ? (prevResult.handoffs as FlowRunHandoffLink[]) : [];
        if (
          existing.some(
            (item) =>
              item.targetKind === entry.targetKind &&
              item.targetId === entry.targetId &&
              item.sessionId === entry.sessionId,
          )
        ) {
          return;
        }
        store.put<Run>('runs', {
          ...latestRun,
          result: {
            ...prevResult,
            handoffs: [...existing.slice(-19), entry],
          },
        });
      };

      if (targetKind === 'group') {
        const groupChatId = text(input.groupChatId, 'groupChatId', 200);
        const gc = store.get<Item & { name?: string; archived?: boolean }>('group_chats', groupChatId);
        if (!gc || gc.archived === true) throw new HostError('GROUP_CHAT_NOT_FOUND');
        const callerPrincipalId =
          typeof callerOrigin?.principalId === 'string' && callerOrigin.principalId.trim()
            ? callerOrigin.principalId.trim()
            : undefined;
        const callerPolicy =
          callerPrincipalId && callerPrincipalId !== OWNER_PRINCIPAL_ID && extras?.aclStore
            ? extras.aclStore.resolvePolicy(callerPrincipalId)
            : undefined;
        let resolvedGroupSessionId = explicitSessionId;
        if (!resolvedGroupSessionId && sessionMode === 'latest') {
          const groupMode = callerPolicy ? getGroupGrantMode(callerPolicy, groupChatId) : undefined;
          const latestGroupSession = store
            .list<
              Item & {
                groupChatId?: string;
                archived?: boolean;
                updatedAt?: number;
                ownerPrincipalId?: string;
                visibility?: 'private' | 'shared';
              }
            >('group_sessions')
            .filter((sess) => {
              if (sess.groupChatId !== groupChatId || sess.archived === true) return false;
              if (!callerPrincipalId || callerPrincipalId === OWNER_PRINCIPAL_ID) return true;
              if (callerPolicy && !isOwnerPolicy(callerPolicy)) {
                return canWriteGroupSession(callerPolicy, groupMode!, sess);
              }
              return sess.ownerPrincipalId === callerPrincipalId;
            })
            .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];
          resolvedGroupSessionId = latestGroupSession?.id;
        }
        if (!resolvedGroupSessionId && sessionMode === 'new' && extras?.createGroupSession) {
          const createdSession = extras.createGroupSession({
            groupChatId,
            title: `${versioned.name} · Handoff`,
            origin: handoffOrigin,
          });
          if (typeof createdSession?.id === 'string' && createdSession.id) {
            resolvedGroupSessionId = createdSession.id;
          }
        }
        const groupResult = submitToGroup!({
          groupChatId,
          ...(resolvedGroupSessionId ? { groupSessionId: resolvedGroupSessionId } : {}),
          requestId: `handoff:${run.id}:${key}`,
          text: sections.join('\n\n'),
          origin: handoffOrigin,
        });
        const outSessionId =
          typeof groupResult.groupSessionId === 'string' ? groupResult.groupSessionId : (resolvedGroupSessionId ?? '');
        if (outSessionId) {
          recordHandoffBacklink({
            targetKind: 'group',
            targetId: groupChatId,
            targetName: typeof gc.name === 'string' && gc.name.trim() ? gc.name : groupChatId,
            sessionId: outSessionId,
            createdAt: Date.now(),
          });
        }
        return { targetKind: 'group', groupChatId, sessionId: outSessionId, ...groupResult };
      }

      const botId = text(input.botId, 'botId', 200);
      const botRecord = store.get<Item & { name?: string }>('bots', botId);
      const callerPrincipalId =
        typeof callerOrigin?.principalId === 'string' && callerOrigin.principalId.trim()
          ? callerOrigin.principalId.trim()
          : undefined;
      const callerPolicy =
        callerPrincipalId && callerPrincipalId !== OWNER_PRINCIPAL_ID && extras?.aclStore
          ? extras.aclStore.resolvePolicy(callerPrincipalId)
          : undefined;
      let resolvedSessionId = explicitSessionId;
      if (!resolvedSessionId && sessionMode === 'latest') {
        const botMode = callerPolicy ? getBotGrantMode(callerPolicy, botId) : undefined;
        const latestChatSession = store
          .list<
            Item & {
              botId?: string;
              purpose?: string;
              archived?: boolean;
              updatedAt?: number;
              ownerPrincipalId?: string;
              visibility?: 'private' | 'shared';
            }
          >('bot_sessions')
          .filter((sess) => {
            if (sess.botId !== botId || sess.archived === true) return false;
            if (sess.purpose && sess.purpose !== 'chat') return false;
            if (!callerPrincipalId || callerPrincipalId === OWNER_PRINCIPAL_ID) return true;
            if (callerPolicy && !isOwnerPolicy(callerPolicy)) {
              return canWriteSession(callerPolicy, botMode!, sess);
            }
            return sess.ownerPrincipalId === callerPrincipalId;
          })
          .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];
        resolvedSessionId = latestChatSession?.id;
      }
      const handoffResult = submitToBot!({
        botId,
        ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
        sessionTitle: `${versioned.name} · Handoff`,
        requestId: `handoff:${run.id}:${key}`,
        text: sections.join('\n\n'),
        origin: handoffOrigin,
      });
      recordHandoffBacklink({
        targetKind: 'bot',
        targetId: botId,
        targetName: typeof botRecord?.name === 'string' && botRecord.name.trim() ? botRecord.name : botId,
        sessionId: handoffResult.sessionId,
        createdAt: Date.now(),
      });
      return { targetKind: 'bot', botId, ...handoffResult };
    },
  };

  function prepare(run: Run): PreparedRun {
    const flow = active(run.request.executor.id);
    if (run.request.target.flowId !== flow.id) throw new HostError('FLOW_NOT_FOUND');
    if (flow.paused === true && (run.request.trigger === 'schedule' || run.request.origin?.kind === 'webhook')) {
      return {
        messages: [],
        selection: run.request.modelOverride ?? flow.selection,
        sessionMode: 'new_ephemeral',
        contextFingerprint: digest({ flowId: flow.id, definitionVersion: flow.version, pausedSkip: true }),
        metadata: {
          flowId: flow.id,
          definitionVersion: flow.version,
          preRunSkip: {
            mode: 'paused',
            reason: 'Flow is paused (0 tokens)',
          },
        },
      };
    }
    const input = prepareInput(flow, run.request.input ?? {});

    // P2-4: Evaluate zero-token declarative pre-run guard before allocating turn-change snapshots or calling any model.
    const guardEval = evaluatePreRunGuard(store, flow.id, flow.workspacePath, flow.preRunGuard, run.request.trigger);
    if (guardEval.skip) {
      return {
        messages: [],
        selection: run.request.modelOverride ?? flow.selection,
        sessionMode: 'new_ephemeral',
        contextFingerprint: digest({ flowId: flow.id, definitionVersion: flow.version, preRunSkip: true }),
        metadata: {
          flowId: flow.id,
          definitionVersion: flow.version,
          preRunSkip: {
            mode: flow.preRunGuard?.mode,
            reason: guardEval.reason ?? 'Pre-run guard condition not met (0 tokens)',
          },
        },
      };
    }

    if (flow.workspacePath && flow.allowWorkspaceWrite === true) {
      turnChanges?.beginFlowRun({ flowId: flow.id, runId: run.id, workspacePath: flow.workspacePath });
    }
    const runOutputDir = !flow.workspacePath ? allocateFlowRunOutputDir(dataRoot, run.id) : undefined;

    const fromStepId = typeof run.request.origin?.fromStepId === 'string' ? run.request.origin.fromStepId : undefined;
    const onlyStepId = typeof run.request.origin?.onlyStepId === 'string' ? run.request.origin.onlyStepId : undefined;
    const executionMode: FlowExecutionMode = shouldUseDagExecution(flow) ? 'dag' : 'single_turn';
    const startIdx =
      fromStepId && executionMode === 'single_turn' ? flow.steps.findIndex((step) => step.id === fromStepId) : 0;
    const activeSteps = startIdx > 0 ? flow.steps.slice(startIdx) : flow.steps;
    const activeStepMap = new Map(activeSteps.map((step) => [step.id, step]));
    const conditionalBranchStepIds = new Set<string>();
    const conditionalEffectGroups: string[][] = [];
    for (const step of activeSteps) {
      if (step.kind !== 'condition') continue;
      if (step.onTrueStepId && activeStepMap.has(step.onTrueStepId)) conditionalBranchStepIds.add(step.onTrueStepId);
      if (step.onFalseStepId && activeStepMap.has(step.onFalseStepId)) conditionalBranchStepIds.add(step.onFalseStepId);
      if (step.onTrueStepId && step.onFalseStepId) {
        const trueStep = activeStepMap.get(step.onTrueStepId);
        const falseStep = activeStepMap.get(step.onFalseStepId);
        const trueIsReqEffect = Boolean(
          trueStep && trueStep.kind !== 'instruction' && trueStep.kind !== 'condition' && trueStep.required,
        );
        const falseIsReqEffect = Boolean(
          falseStep && falseStep.kind !== 'instruction' && falseStep.kind !== 'condition' && falseStep.required,
        );
        if (trueIsReqEffect && falseIsReqEffect) {
          conditionalEffectGroups.push([trueStep!.id, falseStep!.id]);
        }
      }
    }
    const requiredEffectSteps = activeSteps
      .filter(
        (step) =>
          step.kind !== 'instruction' &&
          step.kind !== 'condition' &&
          step.required &&
          !conditionalBranchStepIds.has(step.id),
      )
      .map((step) => step.id);

    const attachmentIds: string[] = [];
    const runDirectoryPaths: string[] = [];
    for (const field of flow.inputFields) {
      const val = input[field.name];
      if (val === undefined) continue;
      if (field.type === 'file' || field.type === 'image') {
        if (typeof val === 'string') attachmentIds.push(val);
        else if (Array.isArray(val))
          attachmentIds.push(...val.filter((item): item is string => typeof item === 'string'));
      } else if (field.type === 'directory' && typeof val === 'string') {
        runDirectoryPaths.push(val);
      }
    }
    const resolvedAttachments =
      attachmentIds.length && attachments
        ? attachments.resolveForPrompt({ kind: 'flow', id: flow.id }, attachmentIds)
        : { parts: [] as PromptPart[], hasImages: false, textSummary: '' };
    const runReadFilePaths =
      attachmentIds.length && attachments
        ? attachments.resolveFilePaths({ kind: 'flow', id: flow.id }, attachmentIds)
        : [];

    const userContentParts: string[] = ['Current input:\n' + JSON.stringify(input)];
    if (resolvedAttachments.textSummary) userContentParts.push(resolvedAttachments.textSummary);
    const userContent = userContentParts.join('\n\n');
    const userParts: PromptPart[] | undefined = resolvedAttachments.parts.length
      ? [{ type: 'text', text: userContent }, ...resolvedAttachments.parts]
      : undefined;

    const outputGuidance =
      flow.outputMode === 'table'
        ? 'Output format requirement: return a valid JSON array of flat objects (or an object containing a primary array) so it can be inspected as a table and exported to CSV/JSON.'
        : flow.outputMode === 'json'
          ? 'Output format requirement: return a valid JSON object or array matching the specified output contract.'
          : undefined;
    const quietGuidance = flow.silentWhenNoUpdate
      ? `Quiet mode: if there are no substantive updates or actionable findings in this run, call flow_report_no_update (or respond solely with ${NO_UPDATE_MARKER}) so the user is not disturbed.`
      : undefined;

    const stepLines = activeSteps.map((step, index) => {
      const tag = step.required ? '[Required] ' : '[Optional] ';
      const suffix =
        step.kind === 'object_call'
          ? ` (invoke_bot stepId=${step.id}${step.targetBotId ? `, botId=${step.targetBotId}` : ''})`
          : step.kind === 'flow_call'
            ? ` (invoke_flow stepId=${step.id}${step.targetFlowId ? `, flowId=${step.targetFlowId}` : ''})`
            : step.kind === 'tool'
              ? ` (invoke_flow_tool stepId=${step.id}${step.toolName ? `, toolName=${step.toolName}` : ''})`
              : step.kind === 'approval'
                ? ` (flow_request_approval stepId=${step.id}${step.approvalPrompt ? `, prompt=${step.approvalPrompt}` : ''})`
                : step.kind === 'condition'
                  ? ` (condition${step.conditionExpr ? `: ${step.conditionExpr}` : ''}${step.onTrueStepId ? ` -> true:${step.onTrueStepId}` : ''}${step.onFalseStepId ? ` -> false:${step.onFalseStepId}` : ''})`
                  : '';
      return `${index + 1}. [id=${step.id}] ${tag}${step.instruction}${suffix}`;
    });
    const callerPolicy = extras?.aclStore?.resolvePolicy(resolveRunPrincipalId(run));
    const flowCapabilitySnapshot = evaluateRunCapabilities({
      store,
      run,
      principalPolicy: callerPolicy,
      runOutputDir,
      runDirectoryPaths,
      probes: {
        dataRoot,
        ...(extras?.getCapabilityProbes?.() ?? {}),
      },
    });
    const assembledFlowSystem = assembleFlowSystemContext({
      flowName: flow.name,
      flowGoal: flow.goal,
      stepLines,
      flowOutput: flow.output,
      flowCompletion: flow.completion,
      snapshot: flowCapabilitySnapshot,
      hostClockLine: formatHostClockPromptLine(),
      workspacePath: flow.workspacePath,
      runOutputDir,
      runDirectoryPaths,
      fromStepId,
      outputGuidance,
      quietGuidance,
      allowWorkspaceWrite: flow.allowWorkspaceWrite === true,
      hasChannelBridge: extras?.hasChannelBridge?.(),
    });

    return {
      messages: [
        {
          role: 'system',
          content: renderSystemSegments(assembledFlowSystem.segments),
        },
        { role: 'user', content: userContent, ...(userParts ? { parts: userParts } : {}) },
      ],
      systemSegments: assembledFlowSystem.segments,
      selection: run.request.modelOverride ?? flow.selection,
      sessionMode: 'new_ephemeral',
      contextFingerprint: digest({
        flowId: flow.id,
        definitionVersion: flow.version,
        workspacePath: flow.workspacePath,
        permissionPolicy: flow.permissionPolicy ?? 'ask',
        browserProfile: flow.browserProfile ?? null,
        outputMode: flow.outputMode ?? 'markdown',
        silentWhenNoUpdate: flow.silentWhenNoUpdate === true,
        runDirectoryPaths,
        fromStepId: fromStepId ?? null,
        onlyStepId: onlyStepId ?? null,
        executionMode,
        capabilityFingerprint: flowCapabilitySnapshot.fingerprint,
      }),
      metadata: {
        flowId: flow.id,
        definitionVersion: flow.version,
        executionMode,
        inputFields: Object.keys(input),
        steps: activeSteps,
        allSteps: flow.steps,
        ...(flow.edges ? { edges: flow.edges } : {}),
        ...(fromStepId ? { fromStepId } : {}),
        ...(onlyStepId ? { onlyStepId } : {}),
        skillRefs: flow.skillRefs,
        requiredEffectSteps,
        ...(conditionalEffectGroups.length ? { conditionalEffectGroups } : {}),
        outputMode: flow.outputMode ?? 'markdown',
        silentWhenNoUpdate: flow.silentWhenNoUpdate === true,
        allowWorkspaceWrite: flow.allowWorkspaceWrite === true,
        ...(flow.workspacePath ? { workspacePath: flow.workspacePath } : {}),
        permissionPolicy: flow.permissionPolicy ?? 'ask',
        allowShell: flow.allowShell === true,
        computerUseEnabled: flowCapabilitySnapshot.byId.computer_use?.ready === true,
        capabilityFingerprint: flowCapabilitySnapshot.fingerprint,
        ...(dataRoot ? { dataRoot } : {}),
        // Web search is a foundational default-on capability for all Flow runs.
        allowWebSearch: true,
        ...(guardEval.fingerprint ? { guardFingerprint: guardEval.fingerprint } : {}),
        hasImages: resolvedAttachments.hasImages,
        ...(runDirectoryPaths.length ? { runDirectoryPaths } : {}),
        ...(runReadFilePaths.length ? { runReadFilePaths } : {}),
        ...(runOutputDir ? { runOutputDir } : {}),
        stepOutcome:
          executionMode === 'single_turn' && (requiredEffectSteps.length || conditionalEffectGroups.length)
            ? { status: 'failed', error: 'FLOW_REQUIRED_STEP_NOT_RUN' }
            : undefined,
      },
    };
  }
  function settle(run: Run, prepared: PreparedRun | undefined) {
    const changeSet = turnChanges?.finalizeTurn(run);
    const definitionVersion = prepared?.metadata?.definitionVersion;
    if (typeof definitionVersion !== 'number') return;

    const preRunSkip = prepared?.metadata?.preRunSkip as { mode?: string; reason?: string } | undefined;
    if (preRunSkip) {
      store.put<Run>('runs', {
        ...run,
        result: {
          ...run.result,
          definitionVersion,
          noUpdate: true,
          preRunSkipped: true,
          ...(preRunSkip.mode ? { preRunGuardMode: preRunSkip.mode } : {}),
          ...(preRunSkip.reason ? { noUpdateReason: preRunSkip.reason } : {}),
        },
      });
      return;
    }

    const guardrailNotices = consumeRunGuardrailNotices(store, run.id);
    const hasGuardrailNotice = Boolean(guardrailNotices.unattendedBlocked || guardrailNotices.browserAuthRequired);
    const stepResults = prepared?.metadata?.stepResults;
    const noUpdateStage = store.get<Item & { reason?: string }>('flow_no_update_stage', run.id);
    const quietMarker = prepared?.metadata?.silentWhenNoUpdate === true && run.text.trim() === NO_UPDATE_MARKER;
    const noUpdate = !hasGuardrailNotice && run.status === 'succeeded' && (!!noUpdateStage || quietMarker);
    const outputMode = prepared?.metadata?.outputMode as FlowOutputMode | undefined;
    const wantsStructured = outputMode === 'json' || outputMode === 'table' || /^\s*(?:```json|[[{])/i.test(run.text);
    const structured = !noUpdate && wantsStructured ? extractStructuredJson(run.text) : undefined;

    if (
      run.status === 'succeeded' &&
      typeof prepared?.metadata?.guardFingerprint === 'string' &&
      typeof prepared?.metadata?.flowId === 'string'
    ) {
      // Recompute fingerprint after run completion when workspace writes occurred so our own edits do not falsely re-trigger the next cycle.
      const flowId = prepared.metadata.flowId;
      const flowRecord = store.get<Flow>('flows', flowId);
      let nextFingerprint = prepared.metadata.guardFingerprint;
      if (changeSet && flowRecord?.workspacePath) {
        const refreshed = evaluatePreRunGuard(
          store,
          flowId,
          flowRecord.workspacePath,
          { mode: 'workspace_changed', applyOnManual: true },
          'schedule',
        );
        if (refreshed.fingerprint) nextFingerprint = refreshed.fingerprint;
      }
      recordGuardBaseline(store, flowId, nextFingerprint);
    }

    const stagedAttachments = consumeRunDeliverableAttachments(store, run.id);
    if (typeof prepared?.metadata?.runOutputDir === 'string') {
      if (attachments && (run.status === 'succeeded' || run.status === 'partial')) {
        const existingHashes = new Set(stagedAttachments.map((item) => item.sha256));
        const fallbackFiles = collectFallbackFlowRunOutputs(prepared.metadata.runOutputDir, existingHashes);
        for (const file of fallbackFiles) {
          try {
            const meta = attachments.stageBytes(run.request.executor, file.name, file.bytes, undefined, {
              runId: run.id,
              origin: 'deliverable',
            });
            stagedAttachments.push(meta);
          } catch {
            // Skip oversized or invalid fallback output files without failing run settlement.
          }
        }
      }
      cleanupFlowRunOutputDir(dataRoot, run.id);
    }

    store.put<Run>('runs', {
      ...run,
      result: {
        ...run.result,
        definitionVersion,
        ...(stepResults && typeof stepResults === 'object' ? { stepResults } : {}),
        ...(structured !== undefined ? { structured } : {}),
        ...(changeSet ? { changeSetId: changeSet.id } : {}),
        ...(stagedAttachments.length ? { attachments: stagedAttachments } : {}),
        ...(noUpdate
          ? { noUpdate: true, ...(noUpdateStage?.reason ? { noUpdateReason: noUpdateStage.reason } : {}) }
          : {}),
        ...(guardrailNotices.unattendedBlocked ? { unattendedBlocked: guardrailNotices.unattendedBlocked } : {}),
        ...(guardrailNotices.browserAuthRequired ? { browserAuthRequired: guardrailNotices.browserAuthRequired } : {}),
      },
    });
  }

  return {
    handlers,
    get,
    active,
    validateDefinition: validateFlowDefinition,
    prepareInput,
    save,
    rollbackVersion,
    saveSkillRefs,
    start,
    prepare,
    settle,
  };
}

export type Flows = ReturnType<typeof createFlows>;
