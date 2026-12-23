/**
 * Host-side deterministic patch dry-run validation, security red-line enforcement,
 * evidence redaction/clipping helpers, and structured Flow Diff computation for
 * optimization suggestions.
 */

import type { FlowOptimizationDiffItem } from '@tidehand/remote-protocol';
import { applyFlowGraphOps, type FlowEdge, type FlowGraphOp } from '../../shared/flow-graph';
import type { Data, Item, ModelSelection, Store } from '../../shared/host';
import { TABLE as MODEL_TABLE } from '../models/routes';
import { validateFlowDefinition, type Flow, type FlowStep } from './flows';
import type { FlowRetrospectiveProposedPatch } from './flow-retrospective-model';
import { assertNoSecretFields } from './settings-tools';

/**
 * Strict allowlist of top-level Flow definition fields that an automated retrospective
 * suggestion may propose changing. Security-sensitive fields (`permissionPolicy`,
 * `allowShell`, `allowWorkspaceWrite`, `allowWebSearch`, `workspacePath`, `browserProfile`)
 * are intentionally excluded so automated proposals can never escalate privileges.
 */
const ALLOWED_PATCH_DEFINITION_KEYS = new Set([
  'goal',
  'output',
  'completion',
  'outputMode',
  'silentWhenNoUpdate',
  'notifyPolicy',
  'preRunGuard',
  'selection',
]);

const ALLOWED_GRAPH_OPS = new Set(['add', 'update', 'remove', 'connect', 'disconnect', 'tidy']);

const SECRET_LITERAL_RE =
  /\b(?:sk-[a-zA-Z0-9_-]{16,}|gh[pousr]_[a-zA-Z0-9]{20,}|xox[baprs]-[a-zA-Z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[a-zA-Z0-9._-]{16,})\b/;
const SECRET_LITERAL_GLOBAL_RE = new RegExp(SECRET_LITERAL_RE.source, 'g');

export function redactText(value: string, maxLen: number): string {
  const cleaned = value.replace(SECRET_LITERAL_GLOBAL_RE, '[REDACTED]').replace(/\s+/g, ' ').trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

export function redactObjectToJson(value: unknown, maxLen: number): string {
  if (!value || typeof value !== 'object') return '{}';
  let serialized: string;
  try {
    serialized = JSON.stringify(value, (key, val) =>
      /token|password|secret|api.?key|authorization|credential|cookie/i.test(key)
        ? '[REDACTED]'
        : typeof val === 'string'
          ? val.replace(SECRET_LITERAL_GLOBAL_RE, '[REDACTED]')
          : val,
    );
  } catch {
    return '{}';
  }
  return serialized.length > maxLen ? `${serialized.slice(0, maxLen - 1)}…` : serialized;
}

export function summarizeSchemaProperties(
  schema: Data | undefined,
): Record<string, { type?: string; required?: boolean }> | undefined {
  if (!schema || typeof schema !== 'object') return undefined;
  const props = schema.properties;
  if (!props || typeof props !== 'object' || Array.isArray(props)) return undefined;
  const requiredSet = new Set(
    Array.isArray(schema.required) ? schema.required.filter((v): v is string => typeof v === 'string') : [],
  );
  const out: Record<string, { type?: string; required?: boolean }> = {};
  let count = 0;
  for (const [key, rawDef] of Object.entries(props as Record<string, unknown>)) {
    if (count >= 24) break;
    const def = rawDef && typeof rawDef === 'object' ? (rawDef as Record<string, unknown>) : undefined;
    out[key] = {
      ...(typeof def?.type === 'string' ? { type: def.type } : {}),
      ...(requiredSet.has(key) ? { required: true } : {}),
    };
    count += 1;
  }
  return out;
}

export function clipSection(payload: unknown, budgetChars: number): { value: unknown; truncated: boolean } {
  const raw = JSON.stringify(payload);
  if (raw.length <= budgetChars) return { value: payload, truncated: false };
  return {
    value: { truncated: true, excerpt: `${raw.slice(0, Math.max(200, budgetChars - 40))}…` },
    truncated: true,
  };
}

const MAX_REMOVED_STEP_RATIO = 0.5;

export interface ValidatedFlowPatchResult {
  proposedPatch?: FlowRetrospectiveProposedPatch;
  candidateDefinition?: Data;
  rejectedReasons: string[];
}

function stableEquals(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function summarizeScalar(value: unknown, max = 140): string {
  if (value === undefined || value === null) return 'none';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (typeof value === 'string') {
    const compact = value.replace(/\s+/g, ' ').trim();
    return compact.length > max ? `${compact.slice(0, max - 1)}…` : compact;
  }
  const serialized = JSON.stringify(value);
  return serialized.length > max ? `${serialized.slice(0, max - 1)}…` : serialized;
}

function formatSelectionLabel(sel: ModelSelection | undefined): string {
  if (!sel) return 'default';
  if (sel.kind === 'modelRoute') return `route:${sel.routeId}`;
  if (sel.kind === 'providerRoute') return `providerRoute:${sel.routeId}/${sel.modelKey}`;
  return `${sel.connectionId}/${sel.modelId}`;
}

function isSelectionValidInStore(store: Store, raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const sel = raw as Record<string, unknown>;
  if (sel.kind === 'modelRoute' && typeof sel.routeId === 'string') {
    const route = store.get<Item & { enabled?: boolean }>(MODEL_TABLE.route, sel.routeId);
    return Boolean(route && route.enabled !== false);
  }
  if (sel.kind === 'providerRoute' && typeof sel.routeId === 'string' && typeof sel.modelKey === 'string') {
    const route = store.get<Item & { enabled?: boolean }>(MODEL_TABLE.route, sel.routeId);
    return Boolean(route && route.enabled !== false && sel.modelKey.trim().length > 0);
  }
  if (sel.kind === 'direct' && typeof sel.connectionId === 'string' && typeof sel.modelId === 'string') {
    const conn = store.get<Item & { enabled?: boolean; removed?: boolean }>(MODEL_TABLE.connection, sel.connectionId);
    return Boolean(conn && !conn.removed && conn.enabled !== false && sel.modelId.trim().length > 0);
  }
  return false;
}

function flowToCandidateBase(flow: Flow): Data {
  return {
    name: flow.name,
    goal: flow.goal,
    steps: flow.steps.map((s) => ({ ...s })),
    inputFields: flow.inputFields,
    output: flow.output,
    completion: flow.completion,
    ...(flow.outputMode !== undefined ? { outputMode: flow.outputMode } : {}),
    ...(flow.inputPresets !== undefined ? { inputPresets: flow.inputPresets } : {}),
    ...(flow.notifyPolicy !== undefined ? { notifyPolicy: flow.notifyPolicy } : {}),
    ...(flow.silentWhenNoUpdate !== undefined ? { silentWhenNoUpdate: flow.silentWhenNoUpdate } : {}),
    ...(flow.allowWorkspaceWrite !== undefined ? { allowWorkspaceWrite: flow.allowWorkspaceWrite } : {}),
    ...(flow.allowWebSearch !== undefined ? { allowWebSearch: flow.allowWebSearch } : {}),
    ...(flow.allowShell !== undefined ? { allowShell: flow.allowShell } : {}),
    ...(flow.browserProfile !== undefined ? { browserProfile: flow.browserProfile } : {}),
    ...(flow.preRunGuard !== undefined ? { preRunGuard: flow.preRunGuard } : {}),
    ...(flow.workspacePath !== undefined ? { workspacePath: flow.workspacePath } : {}),
    ...(flow.permissionPolicy !== undefined ? { permissionPolicy: flow.permissionPolicy } : {}),
    ...(flow.selection !== undefined ? { selection: flow.selection } : {}),
    ...(flow.edges !== undefined ? { edges: flow.edges.map((e) => ({ ...e })) } : {}),
    ...(flow.layout !== undefined ? { layout: flow.layout } : {}),
    ...(flow.executionMode !== undefined ? { executionMode: flow.executionMode } : {}),
    ...(flow.paused !== undefined ? { paused: flow.paused } : {}),
  };
}

/**
 * Deterministically computes human-readable Diff items by comparing the live Flow
 * against the validated candidate Flow. Never trusts model-authored diff prose.
 */
export function computeFlowOptimizationDiff(before: Flow, after: Partial<Flow>): FlowOptimizationDiffItem[] {
  const diffs: FlowOptimizationDiffItem[] = [];

  const flowFields: Array<{ key: keyof Flow; label: string }> = [
    { key: 'goal', label: 'goal' },
    { key: 'output', label: 'output' },
    { key: 'completion', label: 'completion' },
    { key: 'outputMode', label: 'outputMode' },
    { key: 'silentWhenNoUpdate', label: 'silentWhenNoUpdate' },
    { key: 'notifyPolicy', label: 'notifyPolicy' },
    { key: 'preRunGuard', label: 'preRunGuard' },
    { key: 'selection', label: 'selection' },
    { key: 'executionMode', label: 'executionMode' },
  ];

  for (const { key, label } of flowFields) {
    const prevVal = before[key];
    const nextVal = after[key];
    if (stableEquals(prevVal, nextVal)) continue;
    const beforeSummary =
      key === 'selection' ? formatSelectionLabel(prevVal as ModelSelection | undefined) : summarizeScalar(prevVal);
    const afterSummary =
      key === 'selection' ? formatSelectionLabel(nextVal as ModelSelection | undefined) : summarizeScalar(nextVal);
    diffs.push({
      scope: 'flow',
      targetLabel: before.name,
      field: label,
      kind: prevVal === undefined ? 'added' : nextVal === undefined ? 'removed' : 'changed',
      beforeSummary,
      afterSummary,
    });
  }

  const beforeSteps = before.steps ?? [];
  const afterSteps = (after.steps ?? beforeSteps) as FlowStep[];
  const beforeById = new Map(beforeSteps.map((s) => [s.id, s]));
  const afterById = new Map(afterSteps.map((s) => [s.id, s]));

  const stepFields: Array<keyof FlowStep> = [
    'title',
    'kind',
    'instruction',
    'required',
    'repeatable',
    'toolName',
    'targetBotId',
    'targetFlowId',
    'conditionExpr',
    'approvalPrompt',
    'answerSpec',
    'maxIterations',
    'mapSource',
    'mapConcurrency',
    'mapMaxItems',
    'mapErrorPolicy',
    'mapItemRetries',
    'mapOutputKey',
  ];

  for (const step of afterSteps) {
    const prev = beforeById.get(step.id);
    const label = step.title ? `${step.id} (${step.title})` : step.id;
    if (!prev) {
      diffs.push({
        scope: 'step',
        targetId: step.id,
        targetLabel: label,
        field: 'step',
        kind: 'added',
        afterSummary: `${step.kind}: ${summarizeScalar(step.instruction, 120)}`,
      });
      continue;
    }
    for (const field of stepFields) {
      if (stableEquals(prev[field], step[field])) continue;
      diffs.push({
        scope: 'step',
        targetId: step.id,
        targetLabel: label,
        field: String(field),
        kind: prev[field] === undefined ? 'added' : step[field] === undefined ? 'removed' : 'changed',
        beforeSummary: summarizeScalar(prev[field]),
        afterSummary: summarizeScalar(step[field]),
      });
    }
  }

  for (const prev of beforeSteps) {
    if (!afterById.has(prev.id)) {
      const label = prev.title ? `${prev.id} (${prev.title})` : prev.id;
      diffs.push({
        scope: 'step',
        targetId: prev.id,
        targetLabel: label,
        field: 'step',
        kind: 'removed',
        beforeSummary: `${prev.kind}: ${summarizeScalar(prev.instruction, 120)}`,
      });
    }
  }

  const beforeEdges = before.edges ?? [];
  const afterEdges = (after.edges ?? []) as FlowEdge[];
  const edgeKey = (e: FlowEdge) => `${e.from}->${e.to}${e.branch ? `:${e.branch}` : ''}`;
  const beforeEdgeKeys = new Set(beforeEdges.map(edgeKey));
  const afterEdgeKeys = new Set(afterEdges.map(edgeKey));

  for (const edge of afterEdges) {
    const key = edgeKey(edge);
    if (!beforeEdgeKeys.has(key)) {
      diffs.push({
        scope: 'edge',
        targetId: edge.id,
        targetLabel: key,
        field: 'edge',
        kind: 'added',
        afterSummary: key,
      });
    }
  }
  for (const edge of beforeEdges) {
    const key = edgeKey(edge);
    if (!afterEdgeKeys.has(key)) {
      diffs.push({
        scope: 'edge',
        targetId: edge.id,
        targetLabel: key,
        field: 'edge',
        kind: 'removed',
        beforeSummary: key,
      });
    }
  }

  return diffs;
}

/**
 * Enforces all security red lines, dry-runs the candidate patch through `applyFlowGraphOps`
 * and `validateFlowDefinition`, and computes deterministic Diff items.
 * Never mutates the live store; invalid or disallowed patches degrade cleanly to advisory-only.
 */
export function validateAndBuildProposedPatch(params: {
  store: Store;
  flow: Flow;
  rawPatch: {
    summary: string;
    definitionPatch?: Data;
    ops?: FlowGraphOp[];
  };
  dataRoot?: string;
}): ValidatedFlowPatchResult {
  const { store, flow, rawPatch, dataRoot } = params;
  const rejectedReasons: string[] = [];

  // 1. Secret & credential scan on the entire raw proposal.
  try {
    assertNoSecretFields(rawPatch as unknown as Data);
  } catch {
    return { rejectedReasons: ['SECRET_FIELD_DETECTED'] };
  }
  if (SECRET_LITERAL_RE.test(JSON.stringify(rawPatch))) {
    return { rejectedReasons: ['SECRET_LITERAL_DETECTED'] };
  }

  // 2. Filter top-level definitionPatch strictly through the safe allowlist.
  const safeDefinitionPatch: Data = {};
  if (rawPatch.definitionPatch && typeof rawPatch.definitionPatch === 'object') {
    for (const [key, value] of Object.entries(rawPatch.definitionPatch)) {
      if (!ALLOWED_PATCH_DEFINITION_KEYS.has(key)) {
        rejectedReasons.push(`DISALLOWED_FIELD:${key}`);
        continue;
      }
      if (key === 'selection') {
        if (!isSelectionValidInStore(store, value)) {
          rejectedReasons.push('INVALID_OR_DISABLED_SELECTION');
          continue;
        }
      }
      safeDefinitionPatch[key] = value;
    }
  }

  // 3. Validate graph ops subset & anti-destructive cap.
  const safeOps: FlowGraphOp[] = [];
  if (Array.isArray(rawPatch.ops)) {
    for (const op of rawPatch.ops) {
      if (!op || typeof op !== 'object' || !ALLOWED_GRAPH_OPS.has(op.op)) {
        rejectedReasons.push(`DISALLOWED_OP:${String((op as { op?: unknown })?.op ?? 'unknown')}`);
        continue;
      }
      if (op.op === 'update' && op.patch && Object.hasOwn(op.patch, 'id')) {
        rejectedReasons.push('IMMUTABLE_STEP_ID');
        continue;
      }
      safeOps.push(op);
    }
  }

  // If the entire proposal tried to mutate forbidden privileged fields and left nothing safe, fail closed.
  if (Object.keys(safeDefinitionPatch).length === 0 && safeOps.length === 0) {
    return {
      rejectedReasons: rejectedReasons.length > 0 ? rejectedReasons : ['EMPTY_PATCH'],
    };
  }

  // 4. Dry-run candidate assembly & strict schema validation.
  const candidate: Data = {
    ...flowToCandidateBase(flow),
    ...safeDefinitionPatch,
  };

  if (safeOps.length > 0) {
    const baseSteps = Array.isArray(candidate.steps) ? (candidate.steps as FlowStep[]) : flow.steps;
    const baseEdges = Array.isArray(candidate.edges) ? (candidate.edges as FlowEdge[]) : flow.edges;
    let applied: { steps: FlowStep[]; edges: FlowEdge[] };
    try {
      applied = applyFlowGraphOps(baseSteps, baseEdges, safeOps);
    } catch (err) {
      rejectedReasons.push(`INVALID_GRAPH_OP:${err instanceof Error ? err.message : 'unknown'}`);
      return { rejectedReasons };
    }

    // Anti-destructive guardrail: never drop all steps or remove >50% of existing steps in one proposal.
    const existingIds = new Set(flow.steps.map((s) => s.id));
    const remainingExisting = applied.steps.filter((s) => existingIds.has(s.id)).length;
    const removedCount = existingIds.size - remainingExisting;
    if (applied.steps.length === 0) {
      rejectedReasons.push('DESTRUCTIVE_EMPTY_STEPS');
      return { rejectedReasons };
    }
    if (existingIds.size > 0 && removedCount / existingIds.size > MAX_REMOVED_STEP_RATIO) {
      rejectedReasons.push('DESTRUCTIVE_STEP_REMOVAL_CAP');
      return { rejectedReasons };
    }

    candidate.steps = applied.steps;
    const hasMapStep = applied.steps.some((s) => s.kind === 'map');
    const explicitPatchMode = Object.hasOwn(safeDefinitionPatch, 'executionMode')
      ? safeDefinitionPatch.executionMode
      : undefined;
    // Preserve single_turn executionMode unless the Flow already uses DAG, edges were touched,
    // or a map step was added without explicitly requesting single_turn.
    const touchedEdges = safeOps.some((o) => o.op === 'connect' || o.op === 'disconnect' || o.op === 'tidy');
    if (
      flow.executionMode === 'dag' ||
      touchedEdges ||
      hasMapStep ||
      (applied.edges.length > 0 && flow.edges?.length)
    ) {
      candidate.edges = applied.edges;
      if ((hasMapStep && explicitPatchMode !== 'single_turn') || !candidate.executionMode) {
        candidate.executionMode = 'dag';
      }
    } else if (!flow.edges) {
      delete candidate.edges;
    }
  }

  const candidateSteps = Array.isArray(candidate.steps) ? (candidate.steps as FlowStep[]) : flow.steps;
  const explicitModeInPatch = Object.hasOwn(safeDefinitionPatch, 'executionMode')
    ? safeDefinitionPatch.executionMode
    : undefined;
  if (explicitModeInPatch !== 'single_turn' && candidateSteps.some((s) => s.kind === 'map')) {
    candidate.executionMode = 'dag';
  }

  let validated: ReturnType<typeof validateFlowDefinition>;
  try {
    validated = validateFlowDefinition(candidate, { strictKeys: true, previous: flow, dataRoot });
  } catch (err) {
    rejectedReasons.push(`VALIDATION_FAILED:${err instanceof Error ? err.message : 'unknown'}`);
    return { rejectedReasons };
  }

  // 5. Compute deterministic structured diff from live Flow vs validated candidate.
  const diffItems = computeFlowOptimizationDiff(flow, validated);
  if (diffItems.length === 0) {
    return {
      rejectedReasons: rejectedReasons.length > 0 ? rejectedReasons : ['NO_EFFECTIVE_DIFF'],
    };
  }

  return {
    proposedPatch: {
      summary: rawPatch.summary.slice(0, 240),
      ...(Object.keys(safeDefinitionPatch).length > 0 ? { definitionPatch: safeDefinitionPatch } : {}),
      ...(safeOps.length > 0 ? { ops: safeOps } : {}),
      diffItems,
      changedCount: diffItems.length,
    },
    candidateDefinition: candidate,
    rejectedReasons,
  };
}
