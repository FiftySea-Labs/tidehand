import { isAbsolute } from 'node:path';
import { normalizeEntityAvatarConfig, resolveDefaultFlowAvatar } from '@tidehand/avatar-kit';
import { normalizeBrowserProfileBinding } from '../../../shared/browser';
import {
  FLOW_FORMAT_VERSION,
  FLOW_MAP_MAX_CONCURRENCY,
  FLOW_MAP_MAX_ITEM_RETRIES,
  FLOW_MAP_MAX_ITEMS,
  FLOW_MAP_MIN_CONCURRENCY,
  FLOW_MAX_LOOP_ITERATIONS,
  isSafeFlowMapRelPath,
  makeEdgeId,
  parseFlowAnswerSpec,
  syncConditionTargetsFromEdges,
  type FlowBranch,
  type FlowEdge,
  type FlowExecutionMode,
  type FlowGraphLayout,
  type FlowMapErrorPolicy,
  type FlowMapSource,
  type FlowPoint,
} from '../../../shared/flow-graph';
import { HostError, type Data, type ExecutorPermissionPolicy, type Run } from '../../../shared/host';
import { id, object, optionalText, selection, text } from '../common';
import { normalizePreRunGuard } from '../flow-guard';
import { assertSafeDirectoryRootSync } from '../workspace/path-policy';
import {
  ALLOWED_DEFINITION_KEYS,
  FIELD_TYPES,
  NOTIFY_POLICIES,
  OUTPUT_MODES,
  PERMISSION_POLICIES,
  SCHEDULE_LIKE_KEYS,
  type FieldType,
  type Flow,
  type FlowField,
  type FlowInputPreset,
  type FlowNotifyPolicy,
  type FlowOutputMode,
  type FlowStep,
  type FlowStepKind,
  type ValidatedFlowDefinition,
} from './types';

export function isScheduledOrWebhookFlowRun(run: Pick<Run, 'request'>): boolean {
  return (
    run.request.trigger === 'schedule' ||
    run.request.origin?.kind === 'schedule' ||
    run.request.origin?.kind === 'webhook' ||
    run.request.origin?.kind === 'watcher'
  );
}

export function isUnattendedFlowStart(trigger: unknown, origin?: Data): boolean {
  return (
    trigger === 'schedule' || origin?.kind === 'schedule' || origin?.kind === 'webhook' || origin?.kind === 'watcher'
  );
}

export function formatWatcherEventBlock(origin?: Data): string | undefined {
  if (
    origin?.kind !== 'watcher' ||
    !origin.watcherEvent ||
    typeof origin.watcherEvent !== 'object' ||
    Array.isArray(origin.watcherEvent)
  ) {
    return undefined;
  }
  const serialized = JSON.stringify(origin.watcherEvent, null, 2).replace(
    /<\/untrusted_external_event>/gi,
    '</untrusted_external_event_escaped>',
  );
  return `Triggered by workspace watcher:\n<untrusted_external_event>\n${serialized}\n</untrusted_external_event>`;
}

export function normalizeWorkspacePath(value: unknown, options?: { dataRoot?: string }): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const raw = text(value, 'workspacePath', 4096);
  if (!isAbsolute(raw)) {
    throw new HostError('INVALID_FIELD', { field: 'workspacePath', reason: 'Must be an absolute directory path' });
  }
  return assertSafeDirectoryRootSync(raw, {
    dataRoot: options?.dataRoot,
    rejectRootAndHomeDirs: true,
    field: 'workspacePath',
  });
}

export function normalizePermissionPolicy(value: unknown): ExecutorPermissionPolicy {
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

export function redactFlowInput(input: Data | undefined): string {
  if (!input || !Object.keys(input).length) return '{}';
  return JSON.stringify(
    input,
    (key, value) =>
      /token|password|secret|api.?key|authorization|credential|cookie/i.test(key) ? '[REDACTED]' : value,
    2,
  );
}

export function formatDurationMs(startedAt?: number, endedAt?: number): string {
  if (!startedAt || !endedAt) return '—';
  const seconds = Math.max(1, Math.round((endedAt - startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function formatHostClockPromptLine(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const offsetMin = -now.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMin);
  const offsetStr = `${sign}${pad(Math.floor(absMin / 60))}:${pad(absMin % 60)}`;
  const localIso = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}${offsetStr}`;
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  return `Host clock at run start: ${localIso} (UTC: ${now.toISOString()}, timezone: ${tz}). Use this host clock directly instead of fetching external time APIs.`;
}

export function normalizeOutputMode(value: unknown): FlowOutputMode {
  if (value === undefined || value === null || value === '') return 'markdown';
  if (typeof value === 'string' && OUTPUT_MODES.has(value as FlowOutputMode)) return value as FlowOutputMode;
  throw new HostError('INVALID_FIELD', {
    field: 'outputMode',
    reason: 'Must be one of: markdown, json, table',
    allowedValues: ['markdown', 'json', 'table'],
  });
}

export function normalizeNotifyPolicy(value: unknown): FlowNotifyPolicy {
  if (value === undefined || value === null || value === '') return 'always';
  if (typeof value === 'string' && NOTIFY_POLICIES.has(value as FlowNotifyPolicy)) return value as FlowNotifyPolicy;
  throw new HostError('INVALID_FIELD', {
    field: 'notifyPolicy',
    reason: 'Must be one of: always, on_error_only, never',
    allowedValues: ['always', 'on_error_only', 'never'],
  });
}

export interface ParseValueContext {
  dataRoot?: string;
  ownWorkspacePath?: string;
  allowExternalDirectory?: boolean;
  isDefaultValue?: boolean;
}

function parseDirectoryValue(field: string, value: unknown, context?: ParseValueContext): string {
  if (context?.allowExternalDirectory === false && !context.isDefaultValue) {
    throw new HostError('FLOW_DIRECTORY_INPUT_FORBIDDEN', {
      field,
      reason: 'External or non-owner callers cannot supply or override host directory inputs.',
    });
  }
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 || !isAbsolute(value.trim())) {
    throw new HostError('INVALID_FLOW_INPUT', { field });
  }
  return assertSafeDirectoryRootSync(value.trim(), {
    dataRoot: context?.dataRoot,
    ownWorkspacePath: context?.ownWorkspacePath,
    allowOwnWorkspace: true,
    rejectRootAndHomeDirs: true,
    field,
  });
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

export function prepareFlowInputFields(
  flow: Pick<Flow, 'inputFields' | 'workspacePath'>,
  input: Data,
  options?: {
    dataRoot?: string;
    origin?: Data;
    isNonOwner?: boolean;
  },
): Data {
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
  const origin = options?.origin;
  const allowExternalDirectory =
    options?.isNonOwner !== true &&
    origin?.kind !== 'webhook' &&
    origin?.kind !== 'watcher' &&
    !(origin?.kind === 'channel' && origin?.isOwner !== true);
  const entries = flow.inputFields
    .map((field) => {
      const hasOverride =
        Object.hasOwn(input, field.name) &&
        input[field.name] !== undefined &&
        input[field.name] !== null &&
        input[field.name] !== '';
      const value = hasOverride ? input[field.name] : field.defaultValue;
      return [
        field.name,
        parseValue(field, value, {
          dataRoot: options?.dataRoot,
          ownWorkspacePath: flow.workspacePath,
          allowExternalDirectory,
          isDefaultValue: !hasOverride,
        }),
      ] as const;
    })
    .filter(([, value]) => value !== undefined);
  return Object.fromEntries(entries);
}

export function parseValue(field: FlowField, value: unknown, context?: ParseValueContext) {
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
    return parseDirectoryValue(field.name, value, context);
  }
  throw new HostError('INVALID_FLOW_INPUT', { field: field.name, reason: `Expected a valid ${field.type} value` });
}

export function readFields(
  source: unknown,
  context?: Pick<ParseValueContext, 'dataRoot' | 'ownWorkspacePath'>,
): FlowField[] {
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
      field.defaultValue = parseValue({ ...field, required: false }, value.defaultValue, {
        ...context,
        isDefaultValue: true,
      });
    }
    return field;
  });
}

export function readPresets(
  source: unknown,
  fields: FlowField[],
  context?: Pick<ParseValueContext, 'dataRoot' | 'ownWorkspacePath'>,
): FlowInputPreset[] | undefined {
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
      validated[k] = parseValue({ ...def, required: false }, v, { ...context, isDefaultValue: true });
    }
    return { id: presetId, name, values: validated };
  });
}

function hasNonEmptyField(raw: unknown): boolean {
  return typeof raw === 'string' ? raw.trim().length > 0 : raw !== undefined && raw !== null;
}

const MAP_OUTPUT_KEY_RE = /^(?!__)[A-Za-z_][A-Za-z0-9_]{0,39}$/;

function readMapSource(raw: unknown, stepId: string, index: number): FlowMapSource | undefined {
  if (raw === undefined || raw === null) return undefined;
  const src = object(raw, `steps[${index}].mapSource`);
  if (src.kind === 'upstream_array') {
    const field = optionalText(src.field, `steps[${index}].mapSource.field`, 80);
    const fromStepId = optionalText(src.fromStepId, `steps[${index}].mapSource.fromStepId`, 120);
    return {
      kind: 'upstream_array',
      ...(field ? { field } : {}),
      ...(fromStepId ? { fromStepId } : {}),
    };
  }
  if (src.kind === 'project_glob') {
    const rawGlob = typeof src.glob === 'string' ? src.glob.trim() : '';
    if (!isSafeFlowMapRelPath(rawGlob)) {
      throw new HostError('INVALID_FLOW_STEP', {
        stepId,
        field: `steps[${index}].mapSource.glob`,
        reason:
          'mapSource.glob must be a relative glob pattern (1..256 chars) with no absolute path, "..", or control characters.',
      });
    }
    let baseDir: string | undefined;
    if (src.baseDir !== undefined && src.baseDir !== null && src.baseDir !== '') {
      const rawBase = typeof src.baseDir === 'string' ? src.baseDir.trim() : '';
      if (!isSafeFlowMapRelPath(rawBase)) {
        throw new HostError('INVALID_FLOW_STEP', {
          stepId,
          field: `steps[${index}].mapSource.baseDir`,
          reason:
            'mapSource.baseDir must be a relative path (1..256 chars) with no absolute path, "..", or control characters.',
        });
      }
      baseDir = rawBase.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    }
    return {
      kind: 'project_glob',
      glob: rawGlob.replace(/\\/g, '/'),
      ...(baseDir ? { baseDir } : {}),
    };
  }
  throw new HostError('INVALID_FLOW_STEP', {
    stepId,
    field: `steps[${index}].mapSource.kind`,
    reason: 'mapSource.kind must be one of: upstream_array, project_glob',
    allowedValues: ['upstream_array', 'project_glob'],
  });
}

export function readSteps(source: unknown, options?: { allowConditionCycles?: boolean; strictKinds?: boolean }) {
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
    'map',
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
        reason: 'Step kind must be one of: instruction, object_call, tool, condition, approval, flow_call, map',
        allowedValues: ['instruction', 'object_call', 'tool', 'condition', 'approval', 'flow_call', 'map'],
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
      if (kind !== 'map') {
        for (const fieldName of [
          'mapSource',
          'mapConcurrency',
          'mapMaxItems',
          'mapErrorPolicy',
          'mapItemRetries',
          'mapOutputKey',
        ] as const) {
          if (hasNonEmptyField(value[fieldName])) {
            throw new HostError('INVALID_FLOW_STEP', {
              stepId,
              field: `steps[${index}].${fieldName}`,
              reason: `${fieldName} is only valid on kind="map" steps (step "${stepId}" has kind="${kind}").`,
            });
          }
        }
      }
    }
    const targetBotId =
      kind === 'object_call' ? optionalText(value.targetBotId, `steps[${index}].targetBotId`, 200) : undefined;
    const targetFlowId =
      kind === 'flow_call' ? optionalText(value.targetFlowId, `steps[${index}].targetFlowId`, 200) : undefined;
    const approvedTargetPolicyRank: 0 | 1 | 2 | undefined =
      (kind === 'object_call' || kind === 'flow_call') &&
      (value.approvedTargetPolicyRank === 0 ||
        value.approvedTargetPolicyRank === 1 ||
        value.approvedTargetPolicyRank === 2)
        ? value.approvedTargetPolicyRank
        : undefined;
    const capChildPolicyToFlow =
      (kind === 'object_call' || kind === 'flow_call') && value.capChildPolicyToFlow === true ? true : undefined;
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
    let mapSource: FlowMapSource | undefined;
    let mapConcurrency: number | undefined;
    let mapMaxItems: number | undefined;
    let mapErrorPolicy: FlowMapErrorPolicy | undefined;
    let mapItemRetries: number | undefined;
    let mapOutputKey: string | undefined;
    if (kind === 'map') {
      mapSource = readMapSource(value.mapSource, stepId, index) ?? { kind: 'upstream_array' };
      if (value.mapConcurrency !== undefined && value.mapConcurrency !== null) {
        if (
          typeof value.mapConcurrency !== 'number' ||
          !Number.isInteger(value.mapConcurrency) ||
          value.mapConcurrency < FLOW_MAP_MIN_CONCURRENCY ||
          value.mapConcurrency > FLOW_MAP_MAX_CONCURRENCY
        ) {
          throw new HostError('INVALID_FLOW_STEP', {
            stepId,
            field: `steps[${index}].mapConcurrency`,
            reason: `mapConcurrency must be an integer between ${FLOW_MAP_MIN_CONCURRENCY} and ${FLOW_MAP_MAX_CONCURRENCY}.`,
          });
        }
        mapConcurrency = value.mapConcurrency;
      }
      if (value.mapMaxItems !== undefined && value.mapMaxItems !== null) {
        if (
          typeof value.mapMaxItems !== 'number' ||
          !Number.isInteger(value.mapMaxItems) ||
          value.mapMaxItems < 1 ||
          value.mapMaxItems > FLOW_MAP_MAX_ITEMS
        ) {
          throw new HostError('INVALID_FLOW_STEP', {
            stepId,
            field: `steps[${index}].mapMaxItems`,
            reason: `mapMaxItems must be an integer between 1 and ${FLOW_MAP_MAX_ITEMS}.`,
          });
        }
        mapMaxItems = value.mapMaxItems;
      }
      if (value.mapErrorPolicy !== undefined && value.mapErrorPolicy !== null && value.mapErrorPolicy !== '') {
        if (value.mapErrorPolicy !== 'continue_on_error' && value.mapErrorPolicy !== 'fail_fast') {
          throw new HostError('INVALID_FLOW_STEP', {
            stepId,
            field: `steps[${index}].mapErrorPolicy`,
            reason: 'mapErrorPolicy must be one of: continue_on_error, fail_fast',
            allowedValues: ['continue_on_error', 'fail_fast'],
          });
        }
        mapErrorPolicy = value.mapErrorPolicy;
      }
      if (value.mapItemRetries !== undefined && value.mapItemRetries !== null) {
        if (
          typeof value.mapItemRetries !== 'number' ||
          !Number.isInteger(value.mapItemRetries) ||
          value.mapItemRetries < 0 ||
          value.mapItemRetries > FLOW_MAP_MAX_ITEM_RETRIES
        ) {
          throw new HostError('INVALID_FLOW_STEP', {
            stepId,
            field: `steps[${index}].mapItemRetries`,
            reason: `mapItemRetries must be an integer between 0 and ${FLOW_MAP_MAX_ITEM_RETRIES}.`,
          });
        }
        mapItemRetries = value.mapItemRetries;
      }
      const rawOutputKey = optionalText(value.mapOutputKey, `steps[${index}].mapOutputKey`, 40);
      if (rawOutputKey) {
        if (!MAP_OUTPUT_KEY_RE.test(rawOutputKey)) {
          throw new HostError('INVALID_FLOW_STEP', {
            stepId,
            field: `steps[${index}].mapOutputKey`,
            reason: 'mapOutputKey must be a valid identifier (letters, digits, underscores, not starting with "__").',
          });
        }
        mapOutputKey = rawOutputKey;
      }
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
      ...(approvedTargetPolicyRank !== undefined ? { approvedTargetPolicyRank } : {}),
      ...(capChildPolicyToFlow ? { capChildPolicyToFlow: true } : {}),
      ...(toolName ? { toolName } : {}),
      ...(conditionExpr ? { conditionExpr } : {}),
      ...(onTrueStepId ? { onTrueStepId } : {}),
      ...(onFalseStepId ? { onFalseStepId } : {}),
      ...(approvalPrompt ? { approvalPrompt } : {}),
      ...(answerSpec ? { answerSpec } : {}),
      ...(maxIterations !== undefined ? { maxIterations } : {}),
      ...(mapSource ? { mapSource } : {}),
      ...(mapConcurrency !== undefined ? { mapConcurrency } : {}),
      ...(mapMaxItems !== undefined ? { mapMaxItems } : {}),
      ...(mapErrorPolicy ? { mapErrorPolicy } : {}),
      ...(mapItemRetries !== undefined ? { mapItemRetries } : {}),
      ...(mapOutputKey ? { mapOutputKey } : {}),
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

export function readEdges(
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

export function readLayout(source: unknown): FlowGraphLayout | undefined {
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

export function normalizeExecutionMode(value: unknown): FlowExecutionMode | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (value === 'single_turn' || value === 'dag') return value;
  throw new HostError('INVALID_FIELD', { field: 'executionMode', allowedValues: ['single_turn', 'dag'] });
}

export function normalizeFlowModelSelection(value: unknown) {
  const parsed = selection(value);
  return parsed?.effort?.trim().toLowerCase() === 'persistent' ? { ...parsed, effort: 'xhigh' } : parsed;
}

export function normalizeFlowAvatar(value: unknown) {
  try {
    return normalizeEntityAvatarConfig(value, 'flow') ?? resolveDefaultFlowAvatar('');
  } catch {
    throw new HostError('INVALID_FIELD', { field: 'avatar' });
  }
}

export function validateFlowDefinition(
  rawDefinition: unknown,
  options?: { strictKeys?: boolean; previous?: Flow; fallbackSource?: Data; dataRoot?: string },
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
          : 'Allowed definition fields: name, goal, steps, output, completion, avatar, inputFields, outputMode, inputPresets, notifyPolicy, silentWhenNoUpdate, workspacePath, permissionPolicy, selection.',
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
  const workspacePath = Object.hasOwn(source, 'workspacePath')
    ? normalizeWorkspacePath(source.workspacePath, { dataRoot: options?.dataRoot })
    : fallback && Object.hasOwn(fallback, 'workspacePath')
      ? normalizeWorkspacePath(fallback.workspacePath, { dataRoot: options?.dataRoot })
      : previous?.workspacePath;
  const fieldCtx = { dataRoot: options?.dataRoot, ownWorkspacePath: workspacePath };
  const inputFields = readFields(source.inputFields, fieldCtx);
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
      : (previous?.allowShell ?? true);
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
    ? readPresets(source.inputPresets, inputFields, fieldCtx)
    : fallback && Object.hasOwn(fallback, 'inputPresets')
      ? readPresets(fallback.inputPresets, inputFields, fieldCtx)
      : previous?.inputPresets;
  const rawSelection = Object.hasOwn(source, 'selection')
    ? selection(source.selection)
    : fallback && Object.hasOwn(fallback, 'selection')
      ? selection(fallback.selection)
      : previous?.selection;
  const resolvedSelection =
    rawSelection?.effort?.trim().toLowerCase() === 'persistent' ? { ...rawSelection, effort: 'xhigh' } : rawSelection;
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
  if (executionMode === 'single_turn' && syncedSteps.some((s) => s.kind === 'map')) {
    throw new HostError('INVALID_FLOW_STEP', {
      field: 'executionMode',
      reason: 'Steps with kind="map" require DAG execution mode and are not allowed under executionMode="single_turn".',
    });
  }
  const paused = Object.hasOwn(source, 'paused')
    ? source.paused === true
    : fallback && Object.hasOwn(fallback, 'paused')
      ? fallback.paused === true
      : (previous?.paused ?? false);
  let avatar = previous?.avatar;
  if (Object.hasOwn(source, 'avatar') || (fallback && Object.hasOwn(fallback, 'avatar'))) {
    const rawAvatar = Object.hasOwn(source, 'avatar') ? source.avatar : fallback?.avatar;
    if (rawAvatar !== undefined) avatar = normalizeFlowAvatar(rawAvatar);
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
    allowShell,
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

/**
 * Formats ordered Flow steps into prompt lines for system context assembly.
 */
export function formatFlowStepLines(steps: readonly FlowStep[]): string[] {
  return steps.map((step, index) => {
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
                : step.kind === 'map'
                  ? ` (map stepId=${step.id}, source=${step.mapSource?.kind === 'project_glob' ? `project_glob:${step.mapSource.glob}` : 'upstream_array'})`
                  : '';
    return `${index + 1}. [id=${step.id}] ${tag}${step.instruction}${suffix}`;
  });
}
