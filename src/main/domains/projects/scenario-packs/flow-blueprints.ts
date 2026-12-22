import {
  FLOW_FORMAT_VERSION,
  FLOW_MAP_MAX_CONCURRENCY,
  FLOW_MAP_MAX_ITEM_RETRIES,
  FLOW_MAP_MAX_ITEMS,
  FLOW_MAP_MIN_CONCURRENCY,
  isSafeFlowMapRelPath,
  parseFlowAnswerSpec,
  type FlowEdge,
  type FlowMapErrorPolicy,
  type FlowMapSource,
} from '../../../../shared/flow-graph';
import { HostError, type Item, type Store } from '../../../../shared/host';
import type { ProjectRecord } from '../../../../shared/projects';
import {
  resolveScenarioPackLabel,
  type ScenarioPackFlowBlueprint,
  type ScenarioPackFlowEdgeBlueprint,
  type ScenarioPackFlowInputFieldBlueprint,
  type ScenarioPackFlowStepBlueprint,
  type ScenarioPackManifestV1,
} from '../../../../shared/scenario-packs';
import { STORE_TABLES } from '../../../../shared/store-tables';
import { redactInlineSecrets } from '../../../policy/redact';
import type { Flow, FlowField, FlowStep, FlowVersion } from '../../flows/types';
import { sha256Utf8 } from '../manifest';

const MAX_PACK_FLOWS = 12;
const MAX_FLOW_STEPS = 24;
const MAX_FLOW_EDGES = 48;
const MAX_FLOW_INPUT_FIELDS = 16;
const SAFE_FLOW_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SAFE_STEP_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const VALID_STEP_KINDS = new Set<ScenarioPackFlowStepBlueprint['kind']>([
  'instruction',
  'condition',
  'approval',
  'map',
]);
const SAFE_MAP_OUTPUT_KEY_RE = /^(?!__)[A-Za-z_][A-Za-z0-9_]{0,39}$/;

function sanitizeBlueprintMapSource(raw: unknown, fieldPath: string): FlowMapSource {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { kind: 'upstream_array' };
  }
  const src = raw as Record<string, unknown>;
  if (src.kind === 'upstream_array') {
    const field =
      typeof src.field === 'string' && src.field.trim()
        ? redactInlineSecrets(src.field.trim()).slice(0, 80)
        : undefined;
    const fromStepId =
      typeof src.fromStepId === 'string' && SAFE_STEP_ID_RE.test(src.fromStepId.trim())
        ? src.fromStepId.trim()
        : undefined;
    return {
      kind: 'upstream_array',
      ...(field ? { field } : {}),
      ...(fromStepId ? { fromStepId } : {}),
    };
  }
  if (src.kind === 'project_glob') {
    const rawGlob = typeof src.glob === 'string' ? src.glob.trim() : '';
    if (!isSafeFlowMapRelPath(rawGlob)) {
      throw new HostError('INVALID_FIELD', {
        field: `${fieldPath}.mapSource.glob`,
        reason: 'mapSource.glob must be a safe relative glob pattern (1..256 chars) without ".." or absolute path.',
      });
    }
    let baseDir: string | undefined;
    if (src.baseDir !== undefined && src.baseDir !== null && src.baseDir !== '') {
      const rawBase = typeof src.baseDir === 'string' ? src.baseDir.trim() : '';
      if (!isSafeFlowMapRelPath(rawBase)) {
        throw new HostError('INVALID_FIELD', {
          field: `${fieldPath}.mapSource.baseDir`,
          reason: 'mapSource.baseDir must be a safe relative path (1..256 chars) without ".." or absolute path.',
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
  throw new HostError('INVALID_FIELD', {
    field: `${fieldPath}.mapSource.kind`,
    reason: 'Unsupported mapSource kind.',
  });
}
const VALID_EDGE_BRANCHES = new Set<NonNullable<ScenarioPackFlowEdgeBlueprint['branch']>>(['yes', 'no']);
const VALID_FIELD_TYPES = new Set<ScenarioPackFlowInputFieldBlueprint['type']>([
  'text',
  'textarea',
  'select',
  'number',
  'boolean',
]);
const VALID_OUTPUT_MODES = new Set<'markdown' | 'json' | 'table'>(['markdown', 'json', 'table']);

export type StoredPackFlowRecord = Flow & {
  projectId?: string;
  packFlowKey?: string;
  automationKey?: string;
};

/**
 * Resolves the effective deduplicated list of Flow blueprints for a Scenario Pack + optional focusMode.
 */
export function resolveEffectivePackFlows(
  pack: ScenarioPackManifestV1 | undefined,
  requestedFocusMode?: string,
): ScenarioPackFlowBlueprint[] {
  if (!pack) return [];
  const baseFlows = pack.flows ?? [];
  const modes = pack.focusModes;
  let overlayFlows: readonly ScenarioPackFlowBlueprint[] = [];
  if (modes && modes.length > 0) {
    const chosen =
      (requestedFocusMode ? modes.find((m) => m.id === requestedFocusMode.trim()) : undefined) ??
      modes.find((m) => m.isDefault) ??
      modes[0];
    overlayFlows = chosen?.overlayFlows ?? [];
  }
  const out: ScenarioPackFlowBlueprint[] = [];
  const seen = new Set<string>();
  for (const flow of [...baseFlows, ...overlayFlows]) {
    if (!flow?.key || seen.has(flow.key)) continue;
    seen.add(flow.key);
    out.push(flow);
  }
  return out;
}

/**
 * Strictly validates and sanitizes an imported array of Scenario Pack flow blueprints.
 * Strips/redacts any inline secrets, enforces structural bounds, and rejects unsafe or unknown step kinds.
 */
export function validateImportFlowBlueprints(
  raw: unknown,
  fieldPrefix: string,
): ScenarioPackFlowBlueprint[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  if (raw.length > MAX_PACK_FLOWS) {
    throw new HostError('INVALID_FIELD', { field: fieldPrefix, reason: 'Too many flow blueprints.' });
  }
  const out: ScenarioPackFlowBlueprint[] = [];
  const seenKeys = new Set<string>();

  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new HostError('INVALID_FIELD', { field: fieldPrefix, reason: 'Invalid flow blueprint entry.' });
    }
    const obj = item as Record<string, unknown>;
    const key = typeof obj.key === 'string' ? obj.key.trim() : '';
    const name = typeof obj.name === 'string' ? redactInlineSecrets(obj.name.trim()).slice(0, 100) : '';
    const goal = typeof obj.goal === 'string' ? redactInlineSecrets(obj.goal.trim()).slice(0, 1000) : '';
    if (!key || !SAFE_FLOW_KEY_RE.test(key) || seenKeys.has(key)) {
      throw new HostError('INVALID_FIELD', { field: `${fieldPrefix}.key`, reason: 'Invalid or duplicate flow key.' });
    }
    if (!name || !goal) {
      throw new HostError('INVALID_FIELD', { field: fieldPrefix, reason: 'Flow blueprint requires name and goal.' });
    }
    seenKeys.add(key);

    if (!Array.isArray(obj.steps) || obj.steps.length === 0 || obj.steps.length > MAX_FLOW_STEPS) {
      throw new HostError('INVALID_FIELD', {
        field: `${fieldPrefix}.${key}.steps`,
        reason: `Flow must declare 1..${MAX_FLOW_STEPS} steps.`,
      });
    }

    const steps: ScenarioPackFlowStepBlueprint[] = [];
    const seenStepIds = new Set<string>();
    const stepKindById = new Map<string, ScenarioPackFlowStepBlueprint['kind']>();
    const stepById = new Map<string, ScenarioPackFlowStepBlueprint>();
    for (const rawStep of obj.steps) {
      if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) {
        throw new HostError('INVALID_FIELD', { field: `${fieldPrefix}.${key}.steps`, reason: 'Invalid step object.' });
      }
      const s = rawStep as Record<string, unknown>;
      const sid = typeof s.id === 'string' ? s.id.trim() : '';
      const rawKind = typeof s.kind === 'string' ? s.kind.trim() : 'instruction';
      const instruction =
        typeof s.instruction === 'string' ? redactInlineSecrets(s.instruction.trim()).slice(0, 2000) : '';
      if (!sid || !SAFE_STEP_ID_RE.test(sid) || seenStepIds.has(sid)) {
        throw new HostError('INVALID_FIELD', {
          field: `${fieldPrefix}.${key}.steps.id`,
          reason: 'Invalid or duplicate step ID.',
        });
      }
      if (!VALID_STEP_KINDS.has(rawKind as ScenarioPackFlowStepBlueprint['kind'])) {
        throw new HostError('INVALID_FIELD', {
          field: `${fieldPrefix}.${key}.steps.kind`,
          reason: `Unsupported pack flow step kind "${rawKind}".`,
        });
      }
      if (!instruction) {
        throw new HostError('INVALID_FIELD', {
          field: `${fieldPrefix}.${key}.steps.instruction`,
          reason: 'Step instruction is required.',
        });
      }
      const kind = rawKind as ScenarioPackFlowStepBlueprint['kind'];
      const hasRawConditionTarget =
        (typeof s.onTrueStepId === 'string' && s.onTrueStepId.trim().length > 0) ||
        (typeof s.onFalseStepId === 'string' && s.onFalseStepId.trim().length > 0) ||
        (typeof s.conditionExpr === 'string' && s.conditionExpr.trim().length > 0);
      if (kind !== 'condition' && hasRawConditionTarget) {
        throw new HostError('INVALID_FIELD', {
          field: `${fieldPrefix}.${key}.steps.${sid}`,
          reason: 'Condition branch targets and conditionExpr are only permitted on kind="condition" steps.',
        });
      }
      let onTrueStepId: string | undefined;
      if (s.onTrueStepId !== undefined && s.onTrueStepId !== null && s.onTrueStepId !== '') {
        if (typeof s.onTrueStepId !== 'string' || !SAFE_STEP_ID_RE.test(s.onTrueStepId.trim())) {
          throw new HostError('INVALID_FIELD', {
            field: `${fieldPrefix}.${key}.steps.${sid}.onTrueStepId`,
            reason: 'Invalid onTrueStepId.',
          });
        }
        onTrueStepId = s.onTrueStepId.trim();
      }
      let onFalseStepId: string | undefined;
      if (s.onFalseStepId !== undefined && s.onFalseStepId !== null && s.onFalseStepId !== '') {
        if (typeof s.onFalseStepId !== 'string' || !SAFE_STEP_ID_RE.test(s.onFalseStepId.trim())) {
          throw new HostError('INVALID_FIELD', {
            field: `${fieldPrefix}.${key}.steps.${sid}.onFalseStepId`,
            reason: 'Invalid onFalseStepId.',
          });
        }
        onFalseStepId = s.onFalseStepId.trim();
      }
      let answerSpec: string | undefined;
      if (typeof s.answerSpec === 'string' && s.answerSpec.trim()) {
        const cleanedSpec = redactInlineSecrets(s.answerSpec.trim()).slice(0, 2000);
        const parsedSpec = parseFlowAnswerSpec(cleanedSpec);
        if (parsedSpec.problems.length > 0) {
          throw new HostError('INVALID_FIELD', {
            field: `${fieldPrefix}.${key}.steps.${sid}.answerSpec`,
            reason: parsedSpec.problems[0]!.message,
          });
        }
        answerSpec = cleanedSpec;
      }
      let mapFields: Partial<ScenarioPackFlowStepBlueprint> = {};
      if (kind === 'map') {
        const mapSource = sanitizeBlueprintMapSource(s.mapSource, `${fieldPrefix}.${key}.steps.${sid}`);
        const mapConcurrency =
          typeof s.mapConcurrency === 'number' && Number.isInteger(s.mapConcurrency)
            ? Math.max(FLOW_MAP_MIN_CONCURRENCY, Math.min(FLOW_MAP_MAX_CONCURRENCY, s.mapConcurrency))
            : undefined;
        const mapMaxItems =
          typeof s.mapMaxItems === 'number' && Number.isInteger(s.mapMaxItems)
            ? Math.max(1, Math.min(FLOW_MAP_MAX_ITEMS, s.mapMaxItems))
            : undefined;
        const mapErrorPolicy: FlowMapErrorPolicy | undefined =
          s.mapErrorPolicy === 'fail_fast'
            ? 'fail_fast'
            : s.mapErrorPolicy === 'continue_on_error'
              ? 'continue_on_error'
              : undefined;
        const mapItemRetries =
          typeof s.mapItemRetries === 'number' && Number.isInteger(s.mapItemRetries)
            ? Math.max(0, Math.min(FLOW_MAP_MAX_ITEM_RETRIES, s.mapItemRetries))
            : undefined;
        let mapOutputKey: string | undefined;
        if (typeof s.mapOutputKey === 'string' && s.mapOutputKey.trim()) {
          const cleanKey = s.mapOutputKey.trim();
          if (!SAFE_MAP_OUTPUT_KEY_RE.test(cleanKey)) {
            throw new HostError('INVALID_FIELD', {
              field: `${fieldPrefix}.${key}.steps.${sid}.mapOutputKey`,
              reason: 'Invalid mapOutputKey identifier.',
            });
          }
          mapOutputKey = cleanKey;
        }
        mapFields = {
          mapSource,
          ...(mapConcurrency !== undefined ? { mapConcurrency } : {}),
          ...(mapMaxItems !== undefined ? { mapMaxItems } : {}),
          ...(mapErrorPolicy ? { mapErrorPolicy } : {}),
          ...(mapItemRetries !== undefined ? { mapItemRetries } : {}),
          ...(mapOutputKey ? { mapOutputKey } : {}),
        };
      }
      const stepObj: ScenarioPackFlowStepBlueprint = {
        id: sid,
        ...(typeof s.title === 'string' && s.title.trim()
          ? { title: redactInlineSecrets(s.title.trim()).slice(0, 120) }
          : {}),
        kind,
        instruction,
        required: s.required !== false,
        ...(kind === 'condition' && typeof s.conditionExpr === 'string' && s.conditionExpr.trim()
          ? { conditionExpr: redactInlineSecrets(s.conditionExpr.trim()).slice(0, 300) }
          : {}),
        ...(onTrueStepId ? { onTrueStepId } : {}),
        ...(onFalseStepId ? { onFalseStepId } : {}),
        ...(kind === 'approval' && typeof s.approvalPrompt === 'string' && s.approvalPrompt.trim()
          ? { approvalPrompt: redactInlineSecrets(s.approvalPrompt.trim()).slice(0, 400) }
          : {}),
        ...(answerSpec ? { answerSpec } : {}),
        ...(typeof s.maxIterations === 'number' && Number.isInteger(s.maxIterations)
          ? { maxIterations: Math.max(1, Math.min(5, s.maxIterations)) }
          : {}),
        ...(s.repeatable === true ? { repeatable: true } : {}),
        ...mapFields,
      };
      seenStepIds.add(sid);
      stepKindById.set(sid, kind);
      stepById.set(sid, stepObj);
      steps.push(stepObj);
    }

    for (const step of steps) {
      if (step.kind === 'condition') {
        if (step.onTrueStepId && (!seenStepIds.has(step.onTrueStepId) || step.onTrueStepId === step.id)) {
          throw new HostError('INVALID_FIELD', {
            field: `${fieldPrefix}.${key}.steps.${step.id}.onTrueStepId`,
            reason: 'onTrueStepId must reference a distinct existing step ID.',
          });
        }
        if (step.onFalseStepId && (!seenStepIds.has(step.onFalseStepId) || step.onFalseStepId === step.id)) {
          throw new HostError('INVALID_FIELD', {
            field: `${fieldPrefix}.${key}.steps.${step.id}.onFalseStepId`,
            reason: 'onFalseStepId must reference a distinct existing step ID.',
          });
        }
      }
    }

    let edges: ScenarioPackFlowEdgeBlueprint[] | undefined;
    if (Array.isArray(obj.edges)) {
      if (obj.edges.length > MAX_FLOW_EDGES) {
        throw new HostError('INVALID_FIELD', { field: `${fieldPrefix}.${key}.edges`, reason: 'Too many edges.' });
      }
      edges = [];
      const seenEdgeKeys = new Set<string>();
      for (const rawEdge of obj.edges) {
        if (!rawEdge || typeof rawEdge !== 'object' || Array.isArray(rawEdge)) {
          throw new HostError('INVALID_FIELD', {
            field: `${fieldPrefix}.${key}.edges`,
            reason: 'Invalid edge object.',
          });
        }
        const e = rawEdge as Record<string, unknown>;
        const from = typeof e.from === 'string' ? e.from.trim() : typeof e.source === 'string' ? e.source.trim() : '';
        const to = typeof e.to === 'string' ? e.to.trim() : typeof e.target === 'string' ? e.target.trim() : '';
        if (!seenStepIds.has(from) || !seenStepIds.has(to)) {
          throw new HostError('INVALID_FIELD', {
            field: `${fieldPrefix}.${key}.edges`,
            reason: 'Edge references unknown step ID.',
          });
        }
        if (from === to) {
          throw new HostError('INVALID_FIELD', {
            field: `${fieldPrefix}.${key}.edges`,
            reason: `Self-loop edge on step "${from}" is not permitted.`,
          });
        }
        let branch: NonNullable<ScenarioPackFlowEdgeBlueprint['branch']> | undefined;
        if (e.branch !== undefined && e.branch !== null && e.branch !== '') {
          if (
            typeof e.branch !== 'string' ||
            !VALID_EDGE_BRANCHES.has(e.branch as NonNullable<ScenarioPackFlowEdgeBlueprint['branch']>)
          ) {
            throw new HostError('INVALID_FIELD', {
              field: `${fieldPrefix}.${key}.edges.branch`,
              reason: 'Edge branch must be "yes" or "no".',
            });
          }
          const fromKind = stepKindById.get(from);
          if (fromKind !== 'condition' && fromKind !== 'approval') {
            throw new HostError('INVALID_FIELD', {
              field: `${fieldPrefix}.${key}.edges.branch`,
              reason: `Branch edge "${e.branch}" can only originate from a condition or approval step.`,
            });
          }
          branch = e.branch as NonNullable<ScenarioPackFlowEdgeBlueprint['branch']>;
        }
        const edgeKey = `${from}|${branch ?? ''}|${to}`;
        if (seenEdgeKeys.has(edgeKey)) {
          throw new HostError('INVALID_FIELD', {
            field: `${fieldPrefix}.${key}.edges`,
            reason: `Duplicate edge "${from} -> ${to}" is not permitted.`,
          });
        }
        seenEdgeKeys.add(edgeKey);
        edges.push({
          ...(typeof e.id === 'string' && e.id.trim() ? { id: e.id.trim().slice(0, 80) } : {}),
          from,
          to,
          ...(branch ? { branch } : {}),
        });
      }
    }

    const executionMode =
      obj.executionMode === 'dag' ? 'dag' : obj.executionMode === 'single_turn' ? 'single_turn' : undefined;
    if (executionMode === 'single_turn' && steps.some((s) => s.kind === 'map')) {
      throw new HostError('INVALID_FIELD', {
        field: `${fieldPrefix}.${key}.executionMode`,
        reason: 'Flow blueprints containing kind="map" steps cannot use executionMode="single_turn".',
      });
    }

    // Validate directed graph cycles: reject all cycles in single_turn mode, and reject unguarded cycles in DAG mode.
    const adjacency = new Map<string, string[]>();
    for (const s of steps) adjacency.set(s.id, []);
    if (edges && edges.length > 0) {
      for (const edge of edges) adjacency.get(edge.from)!.push(edge.to);
    }
    for (const s of steps) {
      if (s.kind === 'condition') {
        if (s.onTrueStepId && !adjacency.get(s.id)!.includes(s.onTrueStepId)) adjacency.get(s.id)!.push(s.onTrueStepId);
        if (s.onFalseStepId && !adjacency.get(s.id)!.includes(s.onFalseStepId))
          adjacency.get(s.id)!.push(s.onFalseStepId);
      }
    }
    const effectiveDag =
      executionMode === 'dag' || (executionMode !== 'single_turn' && Boolean(edges && edges.length > 0));
    const color = new Map<string, 1 | 2>();
    const stack: string[] = [];
    const dfsCycles = (nodeId: string) => {
      color.set(nodeId, 1);
      stack.push(nodeId);
      for (const nextId of adjacency.get(nodeId) ?? []) {
        const nextState = color.get(nextId);
        if (nextState === 1) {
          const cycleStart = stack.indexOf(nextId);
          const cycleNodes = cycleStart >= 0 ? stack.slice(cycleStart) : [nextId];
          const hasLoopGuard =
            effectiveDag &&
            cycleNodes.some((cid) => {
              const step = stepById.get(cid);
              return Boolean(step?.repeatable === true && typeof step.maxIterations === 'number');
            });
          if (!hasLoopGuard) {
            throw new HostError('INVALID_FIELD', {
              field: `${fieldPrefix}.${key}.edges`,
              reason: `Unguarded cycle detected involving step "${nextId}".`,
            });
          }
        } else if (nextState !== 2) {
          dfsCycles(nextId);
        }
      }
      stack.pop();
      color.set(nodeId, 2);
    };
    for (const s of steps) {
      if (!color.has(s.id)) dfsCycles(s.id);
    }

    let inputFields: ScenarioPackFlowInputFieldBlueprint[] | undefined;
    if (Array.isArray(obj.inputFields)) {
      inputFields = [];
      const seenFields = new Set<string>();
      for (const rawField of obj.inputFields.slice(0, MAX_FLOW_INPUT_FIELDS)) {
        if (!rawField || typeof rawField !== 'object' || Array.isArray(rawField)) continue;
        const f = rawField as Record<string, unknown>;
        const fname = typeof f.name === 'string' ? f.name.trim() : '';
        const ftype = typeof f.type === 'string' ? f.type.trim() : 'text';
        if (!fname || !SAFE_STEP_ID_RE.test(fname) || seenFields.has(fname)) continue;
        if (!VALID_FIELD_TYPES.has(ftype as ScenarioPackFlowInputFieldBlueprint['type'])) continue;
        seenFields.add(fname);
        const options = Array.isArray(f.options)
          ? f.options
              .filter((o): o is string => typeof o === 'string' && o.trim().length > 0)
              .map((o) => redactInlineSecrets(o.trim()).slice(0, 80))
              .slice(0, 24)
          : undefined;
        if (ftype === 'select' && (!options || options.length === 0)) {
          throw new HostError('INVALID_FIELD', {
            field: `${fieldPrefix}.${key}.inputFields.${fname}.options`,
            reason: 'Select input fields require a non-empty options array.',
          });
        }
        inputFields.push({
          name: fname,
          type: ftype as ScenarioPackFlowInputFieldBlueprint['type'],
          ...(f.required === true ? { required: true } : {}),
          ...(typeof f.placeholder === 'string' && f.placeholder.trim()
            ? { placeholder: redactInlineSecrets(f.placeholder.trim()).slice(0, 120) }
            : {}),
          ...(options && options.length > 0 ? { options } : {}),
          ...(typeof f.defaultValue === 'string'
            ? { defaultValue: redactInlineSecrets(f.defaultValue).slice(0, 200) }
            : typeof f.defaultValue === 'number' && Number.isFinite(f.defaultValue)
              ? { defaultValue: f.defaultValue }
              : typeof f.defaultValue === 'boolean'
                ? { defaultValue: f.defaultValue }
                : {}),
        });
      }
      if (inputFields.length === 0) inputFields = undefined;
    }

    const description =
      typeof obj.description === 'string' && obj.description.trim()
        ? redactInlineSecrets(obj.description.trim()).slice(0, 320)
        : undefined;
    const output =
      typeof obj.output === 'string' && obj.output.trim()
        ? redactInlineSecrets(obj.output.trim()).slice(0, 400)
        : undefined;
    const completion =
      typeof obj.completion === 'string' && obj.completion.trim()
        ? redactInlineSecrets(obj.completion.trim()).slice(0, 400)
        : undefined;
    const outputMode =
      typeof obj.outputMode === 'string' && VALID_OUTPUT_MODES.has(obj.outputMode as 'markdown' | 'json' | 'table')
        ? (obj.outputMode as 'markdown' | 'json' | 'table')
        : undefined;

    out.push({
      key,
      name,
      ...(description ? { description } : {}),
      goal,
      ...(output ? { output } : {}),
      ...(completion ? { completion } : {}),
      ...(outputMode ? { outputMode } : {}),
      ...(executionMode ? { executionMode } : {}),
      ...(inputFields ? { inputFields } : {}),
      steps,
      ...(edges && edges.length > 0 ? { edges } : {}),
    });
  }

  return out.length > 0 ? out : undefined;
}

/**
 * Exports privacy-sanitized Flow blueprints for flows bound to a project (`project.flowIds`).
 * Never includes local `workspacePath`, raw bot/flow IDs, model credentials, or secrets.
 */
export function exportSanitizedPackFlows(
  store: Store | undefined,
  project: Pick<ProjectRecord, 'flowIds'>,
): ScenarioPackFlowBlueprint[] | undefined {
  if (!store || !Array.isArray(project.flowIds) || project.flowIds.length === 0) return undefined;
  const out: ScenarioPackFlowBlueprint[] = [];
  const seenKeys = new Set<string>();

  for (const flowId of project.flowIds.slice(0, MAX_PACK_FLOWS)) {
    const flow = store.get<StoredPackFlowRecord>(STORE_TABLES.flows, flowId);
    if (!flow || flow.archived) continue;
    const rawKey =
      flow.packFlowKey ||
      flow.automationKey ||
      flow.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48);
    if (!rawKey || !SAFE_FLOW_KEY_RE.test(rawKey) || seenKeys.has(rawKey)) continue;

    const steps: ScenarioPackFlowStepBlueprint[] = [];
    const keptStepIds = new Set<string>();
    for (const s of (flow.steps ?? []).slice(0, MAX_FLOW_STEPS)) {
      if (!SAFE_STEP_ID_RE.test(s.id)) continue;
      const kind: ScenarioPackFlowStepBlueprint['kind'] =
        s.kind === 'condition' || s.kind === 'approval' || s.kind === 'map' ? s.kind : 'instruction';
      keptStepIds.add(s.id);
      let sanitizedMap: Partial<ScenarioPackFlowStepBlueprint> = {};
      if (kind === 'map') {
        const safeSource: FlowMapSource =
          s.mapSource?.kind === 'project_glob' &&
          isSafeFlowMapRelPath(s.mapSource.glob) &&
          (!s.mapSource.baseDir || isSafeFlowMapRelPath(s.mapSource.baseDir))
            ? {
                kind: 'project_glob',
                glob: s.mapSource.glob.replace(/\\/g, '/'),
                ...(s.mapSource.baseDir ? { baseDir: s.mapSource.baseDir.replace(/\\/g, '/') } : {}),
              }
            : {
                kind: 'upstream_array',
                ...(s.mapSource?.kind === 'upstream_array' && s.mapSource.field
                  ? { field: redactInlineSecrets(s.mapSource.field).slice(0, 80) }
                  : {}),
                ...(s.mapSource?.kind === 'upstream_array' &&
                s.mapSource.fromStepId &&
                SAFE_STEP_ID_RE.test(s.mapSource.fromStepId)
                  ? { fromStepId: s.mapSource.fromStepId }
                  : {}),
              };
        sanitizedMap = {
          mapSource: safeSource,
          ...(typeof s.mapConcurrency === 'number'
            ? {
                mapConcurrency: Math.max(
                  FLOW_MAP_MIN_CONCURRENCY,
                  Math.min(FLOW_MAP_MAX_CONCURRENCY, s.mapConcurrency),
                ),
              }
            : {}),
          ...(typeof s.mapMaxItems === 'number'
            ? { mapMaxItems: Math.max(1, Math.min(FLOW_MAP_MAX_ITEMS, s.mapMaxItems)) }
            : {}),
          ...(s.mapErrorPolicy === 'fail_fast' || s.mapErrorPolicy === 'continue_on_error'
            ? { mapErrorPolicy: s.mapErrorPolicy }
            : {}),
          ...(typeof s.mapItemRetries === 'number'
            ? { mapItemRetries: Math.max(0, Math.min(FLOW_MAP_MAX_ITEM_RETRIES, s.mapItemRetries)) }
            : {}),
          ...(s.mapOutputKey && SAFE_MAP_OUTPUT_KEY_RE.test(s.mapOutputKey) ? { mapOutputKey: s.mapOutputKey } : {}),
        };
      }
      steps.push({
        id: s.id,
        ...(s.title ? { title: redactInlineSecrets(s.title).slice(0, 120) } : {}),
        kind,
        instruction: redactInlineSecrets(s.instruction || s.title || s.id).slice(0, 2000),
        required: s.required !== false,
        ...(s.conditionExpr ? { conditionExpr: redactInlineSecrets(s.conditionExpr).slice(0, 300) } : {}),
        ...(s.onTrueStepId && SAFE_STEP_ID_RE.test(s.onTrueStepId) ? { onTrueStepId: s.onTrueStepId } : {}),
        ...(s.onFalseStepId && SAFE_STEP_ID_RE.test(s.onFalseStepId) ? { onFalseStepId: s.onFalseStepId } : {}),
        ...(s.approvalPrompt ? { approvalPrompt: redactInlineSecrets(s.approvalPrompt).slice(0, 400) } : {}),
        ...(s.answerSpec ? { answerSpec: redactInlineSecrets(s.answerSpec).slice(0, 2000) } : {}),
        ...(typeof s.maxIterations === 'number' ? { maxIterations: Math.max(1, Math.min(5, s.maxIterations)) } : {}),
        ...(s.repeatable ? { repeatable: true } : {}),
        ...sanitizedMap,
      });
    }
    if (steps.length === 0) continue;

    const edges: ScenarioPackFlowEdgeBlueprint[] = (flow.edges ?? [])
      .filter((e) => keptStepIds.has(e.from) && keptStepIds.has(e.to))
      .slice(0, MAX_FLOW_EDGES)
      .map((e) => ({
        ...(e.id ? { id: e.id } : {}),
        from: e.from,
        to: e.to,
        ...(e.branch === 'yes' || e.branch === 'no' ? { branch: e.branch } : {}),
      }));

    const inputFields: ScenarioPackFlowInputFieldBlueprint[] = (flow.inputFields ?? [])
      .filter(
        (f): f is FlowField & { type: ScenarioPackFlowInputFieldBlueprint['type'] } =>
          SAFE_STEP_ID_RE.test(f.name) && VALID_FIELD_TYPES.has(f.type as ScenarioPackFlowInputFieldBlueprint['type']),
      )
      .slice(0, MAX_FLOW_INPUT_FIELDS)
      .map((f) => ({
        name: f.name,
        type: f.type,
        ...(f.required ? { required: true } : {}),
        ...(f.placeholder ? { placeholder: redactInlineSecrets(f.placeholder).slice(0, 120) } : {}),
        ...(f.options && f.options.length > 0 ? { options: f.options.map((o) => redactInlineSecrets(o)) } : {}),
        ...(typeof f.defaultValue === 'string'
          ? { defaultValue: redactInlineSecrets(f.defaultValue).slice(0, 200) }
          : typeof f.defaultValue === 'number' || typeof f.defaultValue === 'boolean'
            ? { defaultValue: f.defaultValue }
            : {}),
      }));

    seenKeys.add(rawKey);
    out.push({
      key: rawKey,
      name: redactInlineSecrets(flow.name).slice(0, 100),
      goal: redactInlineSecrets(flow.goal).slice(0, 1000),
      ...(flow.output ? { output: redactInlineSecrets(flow.output).slice(0, 400) } : {}),
      ...(flow.completion ? { completion: redactInlineSecrets(flow.completion).slice(0, 400) } : {}),
      ...(flow.outputMode ? { outputMode: flow.outputMode } : {}),
      ...(flow.executionMode ? { executionMode: flow.executionMode } : {}),
      ...(inputFields.length > 0 ? { inputFields } : {}),
      steps,
      ...(edges.length > 0 ? { edges } : {}),
    });
  }

  return out.length > 0 ? out : undefined;
}

/**
 * Idempotently materializes Scenario Pack `flows[]` / `focusModes[].overlayFlows[]` into
 * `STORE_TABLES.flows` keyed by `(project.id, packFlowKey)` and returns the resulting bound `flowIds`.
 */
export function materializeScenarioPackFlows(params: {
  store: Store;
  project: Pick<ProjectRecord, 'id' | 'rootPath' | 'flowIds'>;
  pack: ScenarioPackManifestV1 | undefined;
  focusMode?: string;
  locale?: string;
  nowMs?: number;
}): { createdFlowIds: string[]; boundFlowIds: string[] } {
  const blueprints = resolveEffectivePackFlows(params.pack, params.focusMode);
  const existingFlowIds = [...(params.project.flowIds ?? [])];
  if (blueprints.length === 0) {
    return { createdFlowIds: [], boundFlowIds: existingFlowIds };
  }

  const now = params.nowMs ?? Date.now();
  const allFlows = params.store.list<StoredPackFlowRecord>(STORE_TABLES.flows);
  const existingByKey = new Map<string, StoredPackFlowRecord>();
  for (const flow of allFlows) {
    if (flow.archived) continue;
    const key = flow.packFlowKey ?? flow.automationKey;
    if (flow.projectId === params.project.id && key) {
      existingByKey.set(key, flow);
    }
  }

  const createdFlowIds: string[] = [];
  const boundSet = new Set<string>(existingFlowIds);

  for (const bp of blueprints) {
    const existing = existingByKey.get(bp.key);
    if (existing) {
      boundSet.add(existing.id);
      continue;
    }

    const flowId = `prj_flow_${sha256Utf8(`${params.project.id}:${bp.key}`).slice(0, 16)}`;
    const existingById = params.store.get<StoredPackFlowRecord>(STORE_TABLES.flows, flowId);
    if (existingById && !existingById.archived) {
      boundSet.add(existingById.id);
      continue;
    }

    const steps: FlowStep[] = bp.steps.map((s) => ({
      id: s.id,
      ...(s.title ? { title: s.title } : {}),
      kind: s.kind,
      instruction: s.instruction,
      required: s.required !== false,
      ...(s.conditionExpr ? { conditionExpr: s.conditionExpr } : {}),
      ...(s.onTrueStepId ? { onTrueStepId: s.onTrueStepId } : {}),
      ...(s.onFalseStepId ? { onFalseStepId: s.onFalseStepId } : {}),
      ...(s.approvalPrompt ? { approvalPrompt: s.approvalPrompt } : {}),
      ...(s.answerSpec ? { answerSpec: s.answerSpec } : {}),
      ...(typeof s.maxIterations === 'number' ? { maxIterations: s.maxIterations } : {}),
      ...(s.repeatable ? { repeatable: true } : {}),
      ...(s.kind === 'map' && s.mapSource ? { mapSource: s.mapSource } : {}),
      ...(s.kind === 'map' && typeof s.mapConcurrency === 'number' ? { mapConcurrency: s.mapConcurrency } : {}),
      ...(s.kind === 'map' && typeof s.mapMaxItems === 'number' ? { mapMaxItems: s.mapMaxItems } : {}),
      ...(s.kind === 'map' && s.mapErrorPolicy ? { mapErrorPolicy: s.mapErrorPolicy } : {}),
      ...(s.kind === 'map' && typeof s.mapItemRetries === 'number' ? { mapItemRetries: s.mapItemRetries } : {}),
      ...(s.kind === 'map' && s.mapOutputKey ? { mapOutputKey: s.mapOutputKey } : {}),
    }));

    const edges: FlowEdge[] | undefined =
      bp.edges && bp.edges.length > 0
        ? bp.edges.map((e, idx) => ({
            id: e.id || `edge_${idx + 1}_${e.from}_${e.to}`,
            from: e.from,
            to: e.to,
            ...(e.branch ? { branch: e.branch } : {}),
          }))
        : undefined;

    const inputFields: FlowField[] = (bp.inputFields ?? []).map((f) => ({
      name: f.name,
      type: f.type,
      required: f.required === true,
      ...(f.placeholder ? { placeholder: f.placeholder } : {}),
      ...(f.options ? { options: [...f.options] } : {}),
      ...(f.defaultValue !== undefined ? { defaultValue: f.defaultValue } : {}),
    }));

    const isBuiltinPack = params.pack?.source === 'builtin';
    const localizedName = isBuiltinPack
      ? resolveScenarioPackLabel(params.locale ?? 'en', bp.nameKey, bp.name)
      : bp.name;
    const record: StoredPackFlowRecord = {
      id: flowId,
      version: 1,
      name: localizedName,
      goal: bp.goal,
      steps,
      inputFields,
      output: bp.output ?? 'Clean structured Markdown deliverable saved or summarized for the project.',
      completion: bp.completion ?? 'All required steps complete and verified against project files.',
      outputMode: bp.outputMode ?? 'markdown',
      executionMode:
        bp.executionMode ??
        (steps.some((s) => s.kind === 'map') || (edges && edges.length > 0) ? 'dag' : 'single_turn'),
      ...(edges ? { edges } : {}),
      workspacePath: params.project.rootPath,
      allowShell: false,
      permissionPolicy: isBuiltinPack ? 'workspace_auto' : 'ask',
      allowWorkspaceWrite: isBuiltinPack,
      ...(isBuiltinPack ? {} : { paused: true }),
      formatVersion: FLOW_FORMAT_VERSION,
      archived: false,
      projectId: params.project.id,
      packFlowKey: bp.key,
      automationKey: bp.key,
      createdAt: now,
      updatedAt: now,
    };

    params.store.put<Item>(STORE_TABLES.flows, record);
    params.store.put<FlowVersion>(STORE_TABLES.flow_definition_versions, {
      id: `${record.id}:${record.version}`,
      flowId: record.id,
      definition: record,
    });
    createdFlowIds.push(record.id);
    boundSet.add(record.id);
  }

  return {
    createdFlowIds,
    boundFlowIds: [...boundSet],
  };
}
