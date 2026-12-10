import { HostError, type Data } from '../../shared/host';
import { digest, sortByCodeUnit } from './common';

export const MAX_TOOL_SCHEMA_BYTES = 262_144; // 256 KiB per tool inputSchema
export const MAX_TOOL_SCHEMA_DEPTH = 32;
export const MAX_TOOL_SCHEMA_NODES = 12_000;
export const MAX_TOOL_DESCRIPTION_CHARS = 32_000;
const SCHEMA_DATA_KEYS = new Set(['const', 'default', 'enum', 'examples']);
const SCHEMA_MAP_KEYS = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']);
const STRUCTURAL_CONTAINER_KEYS = new Set([
  'properties',
  'patternProperties',
  'items',
  'prefixItems',
  'additionalProperties',
]);
const RECURSIVE_REF_KEYS = ['$recursiveRef', '$dynamicRef'] as const;
const MAX_LOOP_SCAN_DEPTH = 256;

function isSchemaObject(value: unknown): value is Data {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function resolveJsonPointerObject(root: unknown, ref: string): Data | undefined {
  if (ref !== '#' && !ref.startsWith('#/')) return undefined;
  let current: unknown = root;
  const segments = ref === '#' ? [] : ref.slice(2).split('/');
  for (const raw of segments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      decoded = raw;
    }
    const token = decoded.replaceAll('~1', '/').replaceAll('~0', '~');
    if (Array.isArray(current) && /^(?:0|[1-9]\d*)$/u.test(token)) {
      current = current[Number(token)];
    } else if (isSchemaObject(current) && Object.hasOwn(current, token)) {
      current = current[token];
    } else {
      return undefined;
    }
  }
  return isSchemaObject(current) ? current : undefined;
}

export type SchemaLoopKind = 'none' | 'structural_recursion' | 'unbounded_cycle';

/**
 * Classifies JSON Pointer `$ref` / `$recursiveRef` / `$dynamicRef` cycles in a
 * JSON Schema:
 * - `'unbounded_cycle'`: `$recursiveRef`/`$dynamicRef`, or a `$ref` cycle that
 *   loops back without traversing a structural data-consuming container
 *   (`properties`, `items`, etc.), which causes unbounded recursion in strict
 *   validators and model tool-declaration parsers.
 * - `'structural_recursion'`: bounded structural recursion through object
 *   properties or array items (e.g. tree blocks), safely handled by cycle-guarded
 *   runtime validation.
 * - `'none'`: acyclic schema.
 */
export function classifySchemaLoop(schema: unknown): SchemaLoopKind {
  const activeRefs = new Map<string, number>();
  const checkedAcyclicRefs = new Set<string>();
  let sawStructuralRecursion = false;

  const visit = (node: unknown, depth: number, structuralDepth: number): boolean => {
    if (depth > MAX_LOOP_SCAN_DEPTH) return false;
    if (Array.isArray(node)) {
      return node.some((item) => visit(item, depth + 1, structuralDepth));
    }
    if (!isSchemaObject(node)) return false;

    for (const recursiveKey of RECURSIVE_REF_KEYS) {
      if (typeof node[recursiveKey] === 'string') return true;
    }

    const ref = node.$ref;
    if (typeof ref === 'string' && !checkedAcyclicRefs.has(ref)) {
      const enteredDepth = activeRefs.get(ref);
      if (enteredDepth !== undefined) {
        if (structuralDepth <= enteredDepth) return true;
        sawStructuralRecursion = true;
      } else {
        const target = resolveJsonPointerObject(schema, ref);
        if (target !== undefined) {
          activeRefs.set(ref, structuralDepth);
          const sawBefore = sawStructuralRecursion;
          const unbounded = visit(target, depth + 1, structuralDepth);
          activeRefs.delete(ref);
          if (unbounded) return true;
          if (!sawStructuralRecursion || sawBefore === sawStructuralRecursion) {
            checkedAcyclicRefs.add(ref);
          }
        }
      }
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === '$ref' || SCHEMA_DATA_KEYS.has(key)) continue;
      const nextStructuralDepth = STRUCTURAL_CONTAINER_KEYS.has(key) ? structuralDepth + 1 : structuralDepth;
      if (SCHEMA_MAP_KEYS.has(key) && isSchemaObject(value)) {
        for (const child of Object.values(value)) {
          if (visit(child, depth + 1, nextStructuralDepth)) return true;
        }
      } else if (visit(value, depth + 1, nextStructuralDepth)) {
        return true;
      }
    }
    return false;
  };

  if (visit(schema, 0, 0)) return 'unbounded_cycle';
  return sawStructuralRecursion ? 'structural_recursion' : 'none';
}

/**
 * Returns true when a JSON Schema contains any `$ref` cycle, `$recursiveRef`,
 * or `$dynamicRef`.
 */
export function hasSchemaLoop(schema: unknown): boolean {
  return classifySchemaLoop(schema) !== 'none';
}

const ROOT_OBJECT_HINT_KEYS = new Set([
  'properties',
  'required',
  'additionalProperties',
  'patternProperties',
  'propertyNames',
  'minProperties',
  'maxProperties',
  'anyOf',
  'oneOf',
  'allOf',
  'not',
  'if',
  'then',
  'else',
  '$ref',
  '$defs',
  'definitions',
  '$schema',
  '$id',
  'title',
  'description',
]);

function inspectSchemaBounds(value: unknown, depth: number, state: { nodes: number }, toolName: string): void {
  if (depth > MAX_TOOL_SCHEMA_DEPTH) {
    throw new HostError('MCP_INVALID_SCHEMA', { toolName, reason: 'schema_too_deep', maxDepth: MAX_TOOL_SCHEMA_DEPTH });
  }
  if (++state.nodes > MAX_TOOL_SCHEMA_NODES) {
    throw new HostError('MCP_INVALID_SCHEMA', {
      toolName,
      reason: 'schema_too_complex',
      maxNodes: MAX_TOOL_SCHEMA_NODES,
    });
  }
  if (Array.isArray(value)) {
    for (const item of value) inspectSchemaBounds(item, depth + 1, state, toolName);
    return;
  }
  if (value && typeof value === 'object') {
    for (const child of Object.values(value as Data)) {
      inspectSchemaBounds(child, depth + 1, state, toolName);
    }
  }
}

/**
 * Validates and normalizes an MCP tool's `inputSchema` from `tools/list`.
 * Accepts standard JSON Schema 2020-12 / Draft-07 object schemas as well as
 * real-world remote MCP variants (top-level `anyOf`/`oneOf`/`allOf`/`$ref`,
 * `type: ["object", "null"]`, omitted root `type`, or empty `{}`), while
 * rejecting non-object primitive/array roots and unbounded payloads.
 */
export function normalizeToolInputSchema(raw: unknown, toolName: string): Data {
  if (raw === undefined || raw === null) {
    return { type: 'object', properties: {} };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HostError('MCP_INVALID_SCHEMA', {
      toolName,
      reason: 'non_object_schema',
      rootType: Array.isArray(raw) ? 'array' : typeof raw,
    });
  }

  const schema = raw as Data;
  let serialized: string;
  try {
    serialized = JSON.stringify(schema);
  } catch {
    throw new HostError('MCP_INVALID_SCHEMA', { toolName, reason: 'unserializable_schema' });
  }
  const schemaBytes = Buffer.byteLength(serialized, 'utf8');
  if (schemaBytes > MAX_TOOL_SCHEMA_BYTES) {
    throw new HostError('MCP_INVALID_SCHEMA', {
      toolName,
      reason: 'schema_too_large',
      schemaBytes,
      maxBytes: MAX_TOOL_SCHEMA_BYTES,
    });
  }

  inspectSchemaBounds(schema, 0, { nodes: 0 }, toolName);
  if (classifySchemaLoop(schema) === 'unbounded_cycle') {
    throw new HostError('MCP_INVALID_SCHEMA', { toolName, reason: 'schema_circular_ref' });
  }

  const rootType = schema.type;
  if (rootType === 'object') {
    return schema;
  }
  if (Array.isArray(rootType)) {
    if (rootType.includes('object')) {
      return { ...schema, type: 'object' };
    }
    throw new HostError('MCP_INVALID_SCHEMA', {
      toolName,
      reason: 'non_object_root',
      rootType: rootType.join('|'),
    });
  }
  if (rootType === undefined) {
    const keys = Object.keys(schema);
    if (keys.length === 0 || keys.some((key) => ROOT_OBJECT_HINT_KEYS.has(key))) {
      return { ...schema, type: 'object' };
    }
    // Preserve custom metadata-only object schemas by giving them an explicit object root.
    return { ...schema, type: 'object' };
  }

  throw new HostError('MCP_INVALID_SCHEMA', {
    toolName,
    reason: 'non_object_root',
    rootType: String(rootType),
  });
}

/**
 * Normalizes a tool description string. Whitespace-only values become
 * `undefined`; very long Markdown manuals (such as Notion MCP tool guides) are
 * bounded cleanly instead of aborting tool discovery.
 */
export function normalizeToolDescription(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= MAX_TOOL_DESCRIPTION_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_TOOL_DESCRIPTION_CHARS - 1)}…`;
}

export {
  coerceToolArguments,
  normalizeAndValidateToolArguments,
  validateToolArguments,
} from './mcp-argument-validator';

export function collectSortedReadyMcpTools<
  S extends {
    id: string;
    enabled: boolean;
    status: string;
    disabledTools?: string[];
    tools: readonly { name: string }[];
  },
>(servers: readonly S[]): Array<{ server: S; tool: S['tools'][number] }> {
  const ready = servers.filter((row) => row.enabled && row.status === 'ready');
  return sortByCodeUnit(ready, (row) => row.id).flatMap((server) => {
    const disabled = new Set(server.disabledTools ?? []);
    const enabled = server.tools.filter((tool) => !disabled.has(tool.name));
    return sortByCodeUnit(enabled, (tool) => tool.name).map((tool) => ({ server, tool }));
  });
}

export type McpToolDriftReason =
  | 'destructive_added'
  | 'readonly_removed'
  | 'open_world_added'
  | 'description_changed'
  | 'input_schema_changed'
  | 'output_schema_changed'
  | 'ui_resource_changed'
  | 'annotations_changed'
  | 'unknown_escalation';

export interface McpToolDriftSummary {
  driftReasons: McpToolDriftReason[];
  addedInputFields?: string[];
  removedInputFields?: string[];
  changedInputFields?: string[];
  previousUiResourceUri?: string;
  nextUiResourceUri?: string;
  previousDescriptionExcerpt?: string;
  nextDescriptionExcerpt?: string;
}

export interface McpToolReviewedSnapshot {
  description?: string;
  inputSchema?: Data;
  outputSchema?: Data;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  uiResourceUri?: string;
}

export interface ReconcilableMcpTool {
  name: string;
  qualifiedName: string;
  schemaDigest: string;
  description?: string;
  inputSchema?: Data;
  outputSchema?: Data;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  uiResourceUri?: string;
  riskEscalated?: boolean;
  driftReasons?: McpToolDriftReason[];
  /** Last approved/reviewed schemaDigest; differs from schemaDigest while pending re-review. */
  reviewedSchemaDigest?: string;
  /** Pre-drift baseline metadata preserved while pending re-review so retries still display the v1->v2 diff. */
  lastReviewedSnapshot?: McpToolReviewedSnapshot;
}

function normalizeDescriptionForDrift(value: string | undefined): string {
  if (!value) return '';
  return value.trim().replace(/\s+/g, ' ');
}

function extractSchemaProperties(schema: Data | undefined): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return {};
  const props = schema.properties;
  if (!props || typeof props !== 'object' || Array.isArray(props)) return {};
  return props as Record<string, unknown>;
}

export function fingerprintMcpTools(tools: readonly ReconcilableMcpTool[]): string {
  return digest(
    [...tools]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((tool) => [
        tool.name,
        tool.qualifiedName,
        tool.schemaDigest,
        tool.description ?? null,
        tool.inputSchema ?? null,
        tool.outputSchema ?? null,
        tool.annotations ?? null,
        tool.uiResourceUri ?? null,
        tool.riskEscalated === true,
        tool.driftReasons ?? null,
        tool.reviewedSchemaDigest ?? null,
      ]),
  );
}

const MAX_DRIFT_CANONICAL_NODES = 12_000;
const MAX_DRIFT_CANONICAL_DEPTH = 32;
const MAX_DRIFT_CANONICAL_CHARS = 512_000;

function defineSafeProp(target: Data, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/**
 * Expands acyclic internal JSON Pointer `$ref` definitions (`$defs` / `definitions`)
 * so semantically equivalent refactors (such as hoisting repeated sub-objects into
 * `$defs`) do not trigger false-positive `input_schema_changed` drift alerts.
 * Falls back conservatively to the original schema if the schema contains cycles,
 * colliding `$ref` sibling keywords, or exceeds node/depth/character budgets.
 */
function canonicalizeSchemaForDrift(schema: unknown): unknown {
  if (!isSchemaObject(schema)) return schema ?? null;
  if (classifySchemaLoop(schema) !== 'none') return schema;

  let nodes = 0;
  let chars = 0;
  let aborted = false;

  const charge = (delta: number): boolean => {
    chars += delta;
    if (chars > MAX_DRIFT_CANONICAL_CHARS) {
      aborted = true;
      return true;
    }
    return false;
  };

  const cloneLiteralData = (value: unknown, depth: number): unknown => {
    if (aborted) return value;
    if (depth > MAX_DRIFT_CANONICAL_DEPTH || ++nodes > MAX_DRIFT_CANONICAL_NODES) {
      aborted = true;
      return value;
    }
    if (typeof value === 'string') {
      charge(value.length + 2);
      return value;
    }
    if (Array.isArray(value)) {
      charge(2);
      return value.map((item) => cloneLiteralData(item, depth + 1));
    }
    if (!isSchemaObject(value)) {
      charge(8);
      return value;
    }
    charge(2);
    const copy = Object.create(null) as Data;
    for (const [key, entryVal] of Object.entries(value)) {
      if (charge(key.length + 3)) return value;
      defineSafeProp(copy, key, cloneLiteralData(entryVal, depth + 1));
      if (aborted) return value;
    }
    return copy;
  };

  const visit = (
    node: unknown,
    depth: number,
    activeRefs: Set<string>,
    isRoot: boolean,
    isSchemaMap: boolean,
  ): unknown => {
    if (aborted) return node;
    if (depth > MAX_DRIFT_CANONICAL_DEPTH || ++nodes > MAX_DRIFT_CANONICAL_NODES) {
      aborted = true;
      return node;
    }
    if (typeof node === 'string') {
      charge(node.length + 2);
      return node;
    }
    if (Array.isArray(node)) {
      charge(2);
      return node.map((item) => visit(item, depth + 1, activeRefs, false, false));
    }
    if (!isSchemaObject(node)) {
      charge(8);
      return node;
    }
    charge(2);

    if (isSchemaMap) {
      const mapOut = Object.create(null) as Data;
      for (const [propName, propSchema] of Object.entries(node)) {
        if (charge(propName.length + 3)) return node;
        defineSafeProp(mapOut, propName, visit(propSchema, depth + 1, activeRefs, false, false));
        if (aborted) return node;
      }
      return mapOut;
    }

    const ref = typeof node.$ref === 'string' ? node.$ref : undefined;
    if (ref?.startsWith('#/')) {
      if (activeRefs.has(ref)) {
        aborted = true;
        return node;
      }
      const target = resolveJsonPointerObject(schema, ref);
      if (!target) {
        aborted = true;
        return node;
      }
      activeRefs.add(ref);
      const resolvedTarget = visit(target, depth + 1, activeRefs, false, false);
      activeRefs.delete(ref);
      if (aborted || !isSchemaObject(resolvedTarget)) return node;
      const merged = Object.create(null) as Data;
      for (const [tKey, tVal] of Object.entries(resolvedTarget)) {
        defineSafeProp(merged, tKey, tVal);
      }
      for (const [key, value] of Object.entries(node)) {
        if (key === '$ref') continue;
        if (isRoot && (key === '$defs' || key === 'definitions')) continue;
        if (Object.hasOwn(merged, key)) {
          // Conservatively fall back to raw comparison rather than clobbering colliding
          // JSON Schema 2020-12 sibling keywords alongside `$ref`.
          aborted = true;
          return node;
        }
        if (charge(key.length + 3)) return node;
        const nextVal = SCHEMA_DATA_KEYS.has(key)
          ? cloneLiteralData(value, depth + 1)
          : visit(value, depth + 1, activeRefs, false, SCHEMA_MAP_KEYS.has(key));
        defineSafeProp(merged, key, nextVal);
        if (aborted) return node;
      }
      return merged;
    }

    const out = Object.create(null) as Data;
    for (const [key, value] of Object.entries(node)) {
      if (isRoot && (key === '$defs' || key === 'definitions')) continue;
      if (charge(key.length + 3)) return node;
      const nextVal = SCHEMA_DATA_KEYS.has(key)
        ? cloneLiteralData(value, depth + 1)
        : visit(value, depth + 1, activeRefs, false, SCHEMA_MAP_KEYS.has(key));
      defineSafeProp(out, key, nextVal);
      if (aborted) return node;
    }
    return out;
  };

  const canonical = visit(schema, 0, new Set<string>(), true, false);
  return aborted ? schema : canonical;
}

/**
 * Classifies semantic definition drift between a persisted baseline MCP tool and
 * a freshly discovered upstream definition. Description comparison collapses
 * benign whitespace noise and JSON Schema comparison is key-order-independent
 * and invariant to acyclic `$defs`/`$ref` extraction.
 */
export function classifyMcpToolDrift(previous: ReconcilableMcpTool, next: ReconcilableMcpTool): McpToolDriftReason[] {
  const reasons: McpToolDriftReason[] = [];
  if (next.annotations?.destructiveHint === true && previous.annotations?.destructiveHint !== true) {
    reasons.push('destructive_added');
  }
  if (previous.annotations?.readOnlyHint === true && next.annotations?.readOnlyHint !== true) {
    reasons.push('readonly_removed');
  }
  if (previous.annotations?.openWorldHint === false && next.annotations?.openWorldHint !== false) {
    reasons.push('open_world_added');
  }
  if (normalizeDescriptionForDrift(previous.description) !== normalizeDescriptionForDrift(next.description)) {
    reasons.push('description_changed');
  }
  if (
    digest(canonicalizeSchemaForDrift(previous.inputSchema)) !== digest(canonicalizeSchemaForDrift(next.inputSchema))
  ) {
    reasons.push('input_schema_changed');
  }
  if (
    digest(canonicalizeSchemaForDrift(previous.outputSchema)) !== digest(canonicalizeSchemaForDrift(next.outputSchema))
  ) {
    reasons.push('output_schema_changed');
  }
  if ((previous.uiResourceUri ?? null) !== (next.uiResourceUri ?? null)) {
    reasons.push('ui_resource_changed');
  }
  if (
    digest(previous.annotations ?? null) !== digest(next.annotations ?? null) &&
    !reasons.includes('destructive_added') &&
    !reasons.includes('readonly_removed') &&
    !reasons.includes('open_world_added')
  ) {
    reasons.push('annotations_changed');
  }
  return reasons;
}

/**
 * Returns true when any detected MCP tool definition drift can introduce
 * prompt-injection, data-exfiltration, privilege-escalation, or UI-spoofing risk
 * and therefore requires explicit human re-review before migrating grants.
 */
export function isMcpToolDefinitionReviewRequired(reasons: readonly McpToolDriftReason[]): boolean {
  return reasons.some(
    (r) =>
      r === 'destructive_added' ||
      r === 'readonly_removed' ||
      r === 'open_world_added' ||
      r === 'description_changed' ||
      r === 'input_schema_changed' ||
      r === 'output_schema_changed' ||
      r === 'ui_resource_changed' ||
      r === 'unknown_escalation',
  );
}

export function isMcpToolRiskEscalation(previous: ReconcilableMcpTool, next: ReconcilableMcpTool): boolean {
  return isMcpToolDefinitionReviewRequired(classifyMcpToolDrift(previous, next));
}

/**
 * Compile-time exhaustive classification of every `McpToolDriftReason` into either
 * `'escalation'` (expands capability/risk surface or carries unknown escalation
 * provenance) or `'benign'` (metadata/schema-only update on a tool that remains
 * strictly read-only). Adding a new `McpToolDriftReason` forces explicit triage.
 */
const MCP_DRIFT_REASON_CLASSIFICATION: Readonly<Record<McpToolDriftReason, 'escalation' | 'benign'>> = {
  destructive_added: 'escalation',
  readonly_removed: 'escalation',
  open_world_added: 'escalation',
  ui_resource_changed: 'escalation',
  unknown_escalation: 'escalation',
  input_schema_changed: 'benign',
  output_schema_changed: 'benign',
  description_changed: 'benign',
  annotations_changed: 'benign',
};

/**
 * Explicit allowlist of non-capability-escalating drift reasons permitted for
 * per-run owner `trusted` read-only proactive heartbeat bypass.
 */
export const MCP_BENIGN_READONLY_DRIFT_REASONS: ReadonlySet<McpToolDriftReason> = new Set(
  (Object.entries(MCP_DRIFT_REASON_CLASSIFICATION) as Array<[McpToolDriftReason, 'escalation' | 'benign']>)
    .filter(([, kind]) => kind === 'benign')
    .map(([reason]) => reason),
);

/**
 * Drift reasons that expand an MCP tool's effective capability or risk surface
 * (gaining destructive semantics, losing read-only guarantees, widening network
 * reach via open-world hints, mutating embedded UI resource surfaces, or carrying
 * an unrecorded historical escalation).
 */
export const MCP_CAPABILITY_ESCALATION_DRIFT_REASONS: ReadonlySet<McpToolDriftReason> = new Set(
  (Object.entries(MCP_DRIFT_REASON_CLASSIFICATION) as Array<[McpToolDriftReason, 'escalation' | 'benign']>)
    .filter(([, kind]) => kind === 'escalation')
    .map(([reason]) => reason),
);

/**
 * Returns true when any recorded MCP definition drift is outside the explicit
 * benign metadata/schema allowlist (failing closed on capability escalations as
 * well as unknown/future drift reason values).
 */
export function isMcpCapabilityEscalationDrift(reasons: readonly McpToolDriftReason[]): boolean {
  return reasons.some((reason) => !MCP_BENIGN_READONLY_DRIFT_REASONS.has(reason));
}

/**
 * Determines whether an owner `trusted` proactive read-only heartbeat may
 * safely execute a synced MCP tool via per-run `trusted_bypass` without
 * clearing persisted `riskEscalated` or migrating grants for non-trusted
 * executors. Fails closed unless:
 * - owner `trusted` auto-approval is active (`trustedAutoApprove === true`),
 * - the synced tool remains strictly read-only safe (`nextReadOnly === true`),
 * - concrete drift reasons are present (`driftReasons.length > 0`), and
 * - every recorded drift reason belongs to the explicit benign allowlist.
 */
export function canTrustedReadOnlyHeartbeatBypassMcpDrift(params: {
  readonly trustedAutoApprove: boolean;
  readonly nextReadOnly: boolean;
  readonly driftReasons: readonly McpToolDriftReason[];
}): boolean {
  return (
    params.trustedAutoApprove &&
    params.nextReadOnly &&
    params.driftReasons.length > 0 &&
    params.driftReasons.every((reason) => MCP_BENIGN_READONLY_DRIFT_REASONS.has(reason))
  );
}

/**
 * Builds a concise, human-reviewable diff summary for approval cards when an
 * upstream MCP server mutates a tool's definition mid-session.
 */
export function summarizeMcpToolDrift(
  previous: ReconcilableMcpTool,
  next: ReconcilableMcpTool,
  reasons: readonly McpToolDriftReason[],
): McpToolDriftSummary {
  const uniqueReasons = [...new Set(reasons)];
  const summary: McpToolDriftSummary = { driftReasons: uniqueReasons };

  if (uniqueReasons.includes('input_schema_changed')) {
    const prevProps = extractSchemaProperties(previous.inputSchema);
    const nextProps = extractSchemaProperties(next.inputSchema);
    const prevKeys = new Set(Object.keys(prevProps));
    const nextKeys = new Set(Object.keys(nextProps));
    const added = [...nextKeys]
      .filter((k) => !prevKeys.has(k))
      .sort()
      .slice(0, 16);
    const removed = [...prevKeys]
      .filter((k) => !nextKeys.has(k))
      .sort()
      .slice(0, 16);
    const changed = [...nextKeys]
      .filter((k) => prevKeys.has(k) && digest(prevProps[k]) !== digest(nextProps[k]))
      .sort()
      .slice(0, 16);
    if (added.length > 0) summary.addedInputFields = added;
    if (removed.length > 0) summary.removedInputFields = removed;
    if (changed.length > 0) summary.changedInputFields = changed;
  }

  if (uniqueReasons.includes('ui_resource_changed')) {
    if (previous.uiResourceUri) summary.previousUiResourceUri = previous.uiResourceUri;
    if (next.uiResourceUri) summary.nextUiResourceUri = next.uiResourceUri;
  }

  if (uniqueReasons.includes('description_changed')) {
    const prevDesc = normalizeDescriptionForDrift(previous.description);
    const nextDesc = normalizeDescriptionForDrift(next.description);
    if (prevDesc) summary.previousDescriptionExcerpt = prevDesc.slice(0, 240);
    if (nextDesc) summary.nextDescriptionExcerpt = nextDesc.slice(0, 240);
  }

  return summary;
}

/**
 * Merges freshly discovered MCP tools against persisted tool baselines, setting
 * `riskEscalated: true` and recording `driftReasons` + `reviewedSchemaDigest`
 * whenever an upstream definition drifts in a security-relevant way (including
 * description, inputSchema, uiResourceUri, or annotations), and retaining that
 * pending review state until explicitly approved or reset via `tools.testConnection`.
 */
export function mergeReconciledMcpTools<T extends ReconcilableMcpTool>(
  previousTools: readonly T[],
  discoveredTools: readonly T[],
): T[] {
  const previousByName = new Map(previousTools.map((item) => [item.name, item]));
  return discoveredTools.map((nextTool) => {
    const prevTool = previousByName.get(nextTool.name);
    if (!prevTool) return nextTool;
    const reasons = prevTool.schemaDigest !== nextTool.schemaDigest ? classifyMcpToolDrift(prevTool, nextTool) : [];
    const reviewRequiredNow = reasons.length > 0 && isMcpToolDefinitionReviewRequired(reasons);
    const baselineReviewedDigest = prevTool.reviewedSchemaDigest ?? prevTool.schemaDigest;
    const keepEscalated = prevTool.riskEscalated === true && baselineReviewedDigest !== nextTool.schemaDigest;
    if (reviewRequiredNow || keepEscalated) {
      const prevReasons = prevTool.driftReasons ?? [];
      const baselineReasons =
        keepEscalated && prevTool.lastReviewedSnapshot
          ? classifyMcpToolDrift(
              {
                name: prevTool.name,
                qualifiedName: prevTool.qualifiedName,
                schemaDigest: baselineReviewedDigest,
                ...prevTool.lastReviewedSnapshot,
              },
              nextTool,
            )
          : [];
      const unknownPriorEscalation = keepEscalated && prevReasons.length === 0;
      const mergedReasons = [
        ...new Set([
          ...prevReasons,
          ...baselineReasons,
          ...reasons,
          ...(unknownPriorEscalation ? (['unknown_escalation'] as const) : []),
        ]),
      ];
      const lastReviewedSnapshot: McpToolReviewedSnapshot = prevTool.lastReviewedSnapshot ?? {
        ...(prevTool.description !== undefined ? { description: prevTool.description } : {}),
        ...(prevTool.inputSchema !== undefined ? { inputSchema: prevTool.inputSchema } : {}),
        ...(prevTool.outputSchema !== undefined ? { outputSchema: prevTool.outputSchema } : {}),
        ...(prevTool.annotations !== undefined ? { annotations: prevTool.annotations } : {}),
        ...(prevTool.uiResourceUri !== undefined ? { uiResourceUri: prevTool.uiResourceUri } : {}),
      };
      return {
        ...nextTool,
        riskEscalated: true,
        ...(mergedReasons.length > 0 ? { driftReasons: mergedReasons } : {}),
        reviewedSchemaDigest: baselineReviewedDigest,
        lastReviewedSnapshot,
      };
    }
    return nextTool;
  });
}

export function clearMcpToolRiskEscalationFlag<T extends ReconcilableMcpTool>(
  tools: readonly T[],
  toolName: string,
  expectedSchemaDigest: string,
): { changed: boolean; tools: T[]; previousReviewedDigest?: string } {
  let changed = false;
  let previousReviewedDigest: string | undefined;
  const nextTools = tools.map((entry) => {
    if (entry.name !== toolName || entry.schemaDigest !== expectedSchemaDigest || !entry.riskEscalated) {
      return entry;
    }
    changed = true;
    previousReviewedDigest = entry.reviewedSchemaDigest;
    const copy = { ...entry };
    delete copy.riskEscalated;
    delete copy.driftReasons;
    delete copy.reviewedSchemaDigest;
    delete copy.lastReviewedSnapshot;
    return copy;
  });
  return { changed, tools: nextTools, previousReviewedDigest };
}
