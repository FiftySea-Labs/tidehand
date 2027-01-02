import { z } from 'zod';
import {
  HostError,
  type Data,
  type ToolAnnotations,
  type ToolApprovalTier,
  type ToolDefinition,
  type ToolExposureTier,
} from '../../shared/host';
import { normalizeToolCallInput } from '../../shared/tool-call-args';
import { sanitizeToolOutputNul, stripNulChars } from '../models/nul-sanitize';

export { normalizeToolCallInput, sanitizeToolOutputNul, stripNulChars };

/**
 * Strips embedded `\u0000` code units from tool execution outputs before storing
 * or forwarding them to model runtimes.
 */
export function sanitizeToolExecutionOutput<T>(output: T): T {
  return sanitizeToolOutputNul(output);
}

export const MAX_LIFECYCLE_INPUT_CHARS = 256_000;

export type BuiltinToolDomain =
  | 'meta'
  | 'workspace'
  | 'web'
  | 'browser'
  | 'schedule'
  | 'proactive'
  | 'flow_bot'
  | 'memory_history'
  | 'presentation'
  | 'settings'
  | 'channel'
  | 'docs'
  | 'engineering'
  | 'mcp';

export interface BuiltinToolSpec {
  name: string;
  domain: BuiltinToolDomain;
  description: string;
  guidance?: string;
  /** Optional extra keywords/original names indexed by `tool_search` (e.g. MCP server & tool name). */
  searchAlias?: string;
  schema: z.ZodType;
  inputSchema: Data;
  annotations: ToolAnnotations;
  approvalTier: ToolApprovalTier;
  exposure: ToolExposureTier;
  /** Optional per-tool input payload cap (defaults to 32_000 chars when omitted). */
  maxInputChars?: number;
  /** Whether oversized tool outputs (>24 KB) should spill into the per-run paginated result cache. */
  spillEligible?: boolean;
  /** Marks a tool as a clean turn-terminating hook for CLI runtimes that support terminal MCP tools. */
  terminalHint?: boolean;
}

export const TOOL_SEARCH_NAME = 'tool_search';
export const TOOL_DESCRIBE_NAME = 'tool_describe';
export const TOOL_CALL_NAME = 'tool_call';
export const DISCOVERY_TOOL_NAMES = new Set([TOOL_SEARCH_NAME, TOOL_DESCRIBE_NAME, TOOL_CALL_NAME]);

const STRIPPED_SCHEMA_KEYS = new Set([
  '$schema',
  'pattern',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'uniqueItems',
  'multipleOf',
  'minProperties',
  'maxProperties',
  'propertyNames',
]);

const SCHEMA_MAP_KEYS = new Set(['properties', 'patternProperties', 'definitions', '$defs']);
const LITERAL_VALUE_KEYS = new Set(['const', 'enum', 'default', 'examples']);
const MERGEABLE_OBJECT_KEYS = new Set(['type', 'properties', 'required', 'additionalProperties']);

function isPlainRecord(value: unknown): value is Data {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function tagLiteralOf(property: unknown): string | undefined {
  if (!isPlainRecord(property)) return undefined;
  if (typeof property.const === 'string') return property.const;
  if (Array.isArray(property.enum) && property.enum.length === 1 && typeof property.enum[0] === 'string') {
    return property.enum[0];
  }
  return undefined;
}

function mergeDiscriminatedObjects(branches: unknown[]): Data | undefined {
  if (branches.length < 2) return undefined;
  const objects: Array<Data & { properties: Data }> = [];
  for (const branch of branches) {
    if (!isPlainRecord(branch) || branch.type !== 'object' || !isPlainRecord(branch.properties)) return undefined;
    if (!Object.keys(branch).every((key) => MERGEABLE_OBJECT_KEYS.has(key))) return undefined;
    objects.push(branch as Data & { properties: Data });
  }
  const first = objects[0]!;
  const tag = Object.keys(first.properties).find((key) => {
    const vals = objects.map((obj) => tagLiteralOf(obj.properties[key]));
    return vals.every((v) => v !== undefined) && new Set(vals).size === vals.length;
  });
  if (!tag) return undefined;

  const requiredOf = (obj: Data) =>
    Array.isArray(obj.required) ? obj.required.filter((k): k is string => typeof k === 'string') : [];
  const firstRequired = new Set(requiredOf(first));
  // Never flatten a discriminated union when branches declare distinct `required` keys:
  // taking only the intersection silently downgrades branch-specific required properties
  // (e.g. `emoji`, `id`, `query`, `startAt`) to optional in the advertised JSON Schema.
  if (
    objects.some((obj) => {
      const req = requiredOf(obj);
      return req.length !== firstRequired.size || req.some((key) => !firstRequired.has(key));
    })
  ) {
    return undefined;
  }

  const properties: Data = {
    [tag]: { type: 'string', enum: objects.flatMap((obj) => tagLiteralOf(obj.properties[tag]) ?? []) },
  };
  for (const obj of objects) {
    for (const [key, prop] of Object.entries(obj.properties)) {
      if (key === tag) continue;
      const existing = properties[key];
      if (existing === undefined) {
        properties[key] = prop;
        continue;
      }
      if (JSON.stringify(existing) !== JSON.stringify(prop)) {
        // Conflicting per-branch property schemas cannot be merged losslessly into one object.
        return undefined;
      }
    }
  }
  const sharedRequired = [...firstRequired].filter((key) => key !== tag);
  return {
    type: 'object',
    properties,
    required: [tag, ...sharedRequired],
    ...(objects.every((obj) => obj.additionalProperties === false) ? { additionalProperties: false } : {}),
  };
}

function compactSchemaNode(node: unknown): unknown {
  if (node === null || typeof node === 'boolean' || typeof node === 'number' || typeof node === 'string') {
    return node;
  }
  if (Array.isArray(node)) {
    return node.map(compactSchemaNode).filter((item) => item !== undefined);
  }
  if (!isPlainRecord(node)) return undefined;

  let out: Data = {};
  for (const [key, value] of Object.entries(node)) {
    if (STRIPPED_SCHEMA_KEYS.has(key)) continue;
    if (LITERAL_VALUE_KEYS.has(key)) {
      out[key] = structuredClone(value);
    } else if (SCHEMA_MAP_KEYS.has(key) && isPlainRecord(value)) {
      const mapped: Data = {};
      for (const [propKey, propVal] of Object.entries(value)) {
        const compacted = compactSchemaNode(propVal);
        if (compacted !== undefined) mapped[propKey] = compacted;
      }
      out[key] = mapped;
    } else {
      const compacted = compactSchemaNode(value);
      if (compacted !== undefined) out[key] = compacted;
    }
  }

  for (const unionKey of ['oneOf', 'anyOf'] as const) {
    const branches = out[unionKey];
    if (!Array.isArray(branches)) continue;
    const merged = mergeDiscriminatedObjects(branches);
    if (merged && JSON.stringify(merged).length < JSON.stringify(branches).length) {
      const { [unionKey]: _removed, ...rest } = out;
      out = { ...merged, ...rest };
    }
    break;
  }

  // Normalize Zod v4's `additionalProperties: {}` (from z.record(z.string(), z.unknown())) to `true`.
  if (isPlainRecord(out.additionalProperties) && Object.keys(out.additionalProperties).length === 0) {
    out.additionalProperties = true;
  }

  // Ensure every object schema explicitly declares `properties` (never bare `{ type: 'object' }`)
  // so strict JSON Schema runtimes (Codex/Antigravity) serialize object arguments cleanly.
  if (out.type === 'object' && !isPlainRecord(out.properties)) {
    out.properties = {};
  }

  return out;
}

/**
 * Exports a compact Draft-7 JSON Schema from a Zod schema, stripping verbose
 * validation bloat while preserving exact object properties, required keys,
 * enums, descriptions, and strict additionalProperties constraints.
 */
export function advertisedJsonSchema(schema: z.ZodType): Data {
  const raw = z.toJSONSchema(schema, { target: 'draft-7', unrepresentable: 'any' });
  const compacted = compactSchemaNode(raw);
  if (!isPlainRecord(compacted)) {
    throw new Error('Built-in tool input schema must compile to a JSON object schema.');
  }
  if (compacted.type !== 'object') {
    compacted.type = 'object';
  }
  if (!isPlainRecord(compacted.properties)) {
    compacted.properties = {};
  }
  return compacted;
}

export function defineBuiltinTool(config: {
  name: string;
  domain: BuiltinToolDomain;
  description: string;
  guidance?: string;
  searchAlias?: string;
  schema: z.ZodType;
  annotations: ToolAnnotations;
  approvalTier: ToolApprovalTier;
  exposure: ToolExposureTier;
  maxInputChars?: number;
  spillEligible?: boolean;
  terminalHint?: boolean;
}): BuiltinToolSpec {
  return {
    ...config,
    inputSchema: advertisedJsonSchema(config.schema),
  };
}

function compactAnnotations(annotations: ToolAnnotations): ToolAnnotations | undefined {
  const out: ToolAnnotations = {};
  if (annotations.readOnlyHint) out.readOnlyHint = true;
  if (annotations.destructiveHint) out.destructiveHint = true;
  if (annotations.openWorldHint) out.openWorldHint = true;
  return Object.keys(out).length > 0 ? out : undefined;
}

const EAGER_COMPACT_NUMERIC_BOUND_KEYS = new Set(['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum']);

// Preserve tight numeric caps (e.g. `maxDepth <= 4`, `limit <= 100`) on eager schemas so
// models do not blind-guess out-of-range counts, while trimming wide limits (> 100) to keep
// the total eager tool schema payload strictly under 12 KB.
const EAGER_TIGHT_MAX_THRESHOLD = 100;

function hasTightNumericRange(record: Data): boolean {
  const max = typeof record.maximum === 'number' ? record.maximum : undefined;
  return max !== undefined && max <= EAGER_TIGHT_MAX_THRESHOLD;
}

function compactEagerSchema(node: unknown, stripDescriptions: boolean): unknown {
  if (node === null || typeof node !== 'object') return node;
  if (Array.isArray(node)) {
    return node.map((item) => compactEagerSchema(item, stripDescriptions));
  }
  const record = node as Data;
  const keepTightBounds = hasTightNumericRange(record);
  const out: Data = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === 'additionalProperties' && value === false) continue;
    if (EAGER_COMPACT_NUMERIC_BOUND_KEYS.has(key) && !keepTightBounds) continue;
    if (key === 'description') {
      if (stripDescriptions) continue;
      if (typeof value === 'string' && value.length > 36) {
        out[key] = `${value.slice(0, 33).trimEnd()}...`;
        continue;
      }
    }
    if (key === 'properties' && isPlainRecord(value)) {
      const props: Data = {};
      for (const [propKey, propVal] of Object.entries(value)) {
        props[propKey] = compactEagerSchema(propVal, stripDescriptions);
      }
      out[key] = props;
    } else if (key === 'items') {
      out[key] = compactEagerSchema(value, stripDescriptions);
    } else {
      out[key] = compactEagerSchema(value, stripDescriptions);
    }
  }
  return out;
}

export function toToolDefinition(spec: BuiltinToolSpec): ToolDefinition {
  const annotations = compactAnnotations(spec.annotations);
  // Tiered compaction: keep short field hints on compact tools and strip nested
  // descriptions only on oversized schemas so total eager payload stays <= 12 KB.
  const rawBytes = Buffer.byteLength(JSON.stringify(spec.inputSchema), 'utf8');
  const stripDescriptions = rawBytes > 240;
  return {
    name: spec.name,
    description: spec.description,
    inputSchema: compactEagerSchema(spec.inputSchema, stripDescriptions) as Data,
    ...(annotations ? { annotations } : {}),
    ...(spec.terminalHint === true ? { terminalHint: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// Automatic schema-guided argument coercion to defend against stringified nested JSON on Codex/MCP
// ---------------------------------------------------------------------------

const NUMBER_LITERAL = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/u;

function schemaBranches(schema: Data): Data[] {
  const list: Data[] = [schema];
  for (const key of ['anyOf', 'oneOf'] as const) {
    const raw = schema[key];
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (isPlainRecord(item)) list.push(...schemaBranches(item));
      }
    }
  }
  return list;
}

function acceptedTypes(schema: Data): Set<string> | null {
  const branches = schemaBranches(schema);
  const types = new Set<string>();
  let sawAnyType = false;
  for (const branch of branches) {
    if (typeof branch.type === 'string') {
      types.add(branch.type);
      sawAnyType = true;
    } else if (Array.isArray(branch.type)) {
      for (const item of branch.type) {
        if (typeof item === 'string') {
          types.add(item);
          sawAnyType = true;
        }
      }
    }
  }
  return sawAnyType ? types : null;
}

function propertySchemaOf(schema: Data, key: string): Data | undefined {
  const matches: Data[] = [];
  for (const branch of schemaBranches(schema)) {
    if (isPlainRecord(branch.properties) && Object.hasOwn(branch.properties, key)) {
      const prop = branch.properties[key];
      if (isPlainRecord(prop)) matches.push(prop);
    } else if (isPlainRecord(branch.additionalProperties)) {
      matches.push(branch.additionalProperties);
    }
  }
  if (matches.length === 0) return undefined;
  return matches.length === 1 ? matches[0] : { anyOf: matches };
}

function itemsSchemaOf(schema: Data): Data | undefined {
  const matches: Data[] = [];
  for (const branch of schemaBranches(schema)) {
    if (isPlainRecord(branch.items)) matches.push(branch.items);
  }
  if (matches.length === 0) return undefined;
  return matches.length === 1 ? matches[0] : { anyOf: matches };
}

function coerceStringForTypes(raw: string, types: Set<string> | null): unknown {
  if (!types || types.has('string')) return raw;
  const trimmed = raw.trim();
  if ((types.has('number') || types.has('integer')) && NUMBER_LITERAL.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num) && (types.has('number') || Number.isSafeInteger(num))) {
      return num;
    }
  }
  if (types.has('boolean') && (trimmed === 'true' || trimmed === 'false')) {
    return trimmed === 'true';
  }
  if (types.has('null') && trimmed === 'null') {
    return null;
  }
  if ((types.has('object') && trimmed.startsWith('{')) || (types.has('array') && trimmed.startsWith('['))) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed) ? types.has('array') : isPlainRecord(parsed) && types.has('object')) {
        return parsed;
      }
    } catch {
      // Preserve invalid JSON string so strict schema validation reports it accurately.
    }
  }
  return raw;
}

function coerceNode(value: unknown, schema: Data | undefined): unknown {
  if (!schema) return value;
  const coerced = typeof value === 'string' ? coerceStringForTypes(value, acceptedTypes(schema)) : value;
  if (Array.isArray(coerced)) {
    const itemSchema = itemsSchemaOf(schema);
    return itemSchema ? coerced.map((item) => coerceNode(item, itemSchema)) : coerced;
  }
  if (isPlainRecord(coerced)) {
    const next: Data = {};
    for (const [key, item] of Object.entries(coerced)) {
      next[key] = coerceNode(item, propertySchemaOf(schema, key));
    }
    return next;
  }
  return coerced;
}

/**
 * Normalizes top-level tool arguments (coercing `null`/`undefined` to `{}` and
 * parsing stringified JSON objects/arrays/primitives when the schema strictly
 * expects a non-string type).
 */
export function coerceToolArguments(rawArgs: unknown, jsonSchema?: Data): Data {
  if (rawArgs === undefined || rawArgs === null) return {};
  let candidate: unknown = rawArgs;
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (isPlainRecord(parsed)) candidate = parsed;
      } catch {
        // Leave string untouched for validation failure reporting.
      }
    }
  }
  if (!isPlainRecord(candidate)) {
    throw new HostError('INVALID_TOOL_ARGUMENTS', {
      field: 'arguments',
      reason: 'Tool arguments must be a JSON object',
      expected: 'object',
      received: Array.isArray(candidate) ? 'array' : typeof candidate,
    });
  }
  const coerced = coerceNode(candidate, jsonSchema);
  return isPlainRecord(coerced) ? coerced : candidate;
}

/**
 * Coerces and strictly validates tool input against its Zod schema, throwing a
 * structured `HostError('INVALID_TOOL_ARGUMENTS', ...)` containing `receivedKeys`,
 * field-level `issues`, and an actionable self-correction `hint`.
 */
export function parseToolArguments<T>(
  toolName: string,
  schema: z.ZodType<T>,
  rawArgs: unknown,
  jsonSchema?: Data,
  hint?: string,
): T {
  const coerced = coerceToolArguments(rawArgs, jsonSchema);
  const parsed = schema.safeParse(coerced);
  if (parsed.success) return parsed.data;

  const receivedKeys = Object.keys(coerced).slice(0, 16);
  const issues = parsed.error.issues.slice(0, 6).map((issue) => {
    const path = issue.path.length > 0 ? issue.path.map(String).join('.') : 'arguments';
    return { path, message: issue.message };
  });
  const first = issues[0];
  let effectiveHint = hint;
  if (!effectiveHint && toolName === TOOL_CALL_NAME && isPlainRecord(coerced.arguments)) {
    const spilledKeys = receivedKeys.filter((k) => k !== 'name' && k !== 'arguments');
    if (spilledKeys.length > 0) {
      const targetName =
        typeof coerced.name === 'string' && coerced.name.trim() ? coerced.name.trim() : 'the target tool';
      effectiveHint =
        `Extra top-level keys (${spilledKeys.join(', ')}) spilled outside "arguments" in ${TOOL_CALL_NAME}. ` +
        `Keep ALL payload fields strictly inside "arguments" for ${targetName} and reduce batch size (e.g. 1–2 items per call) instead of retrying the same oversized payload.`;
    }
  }
  throw new HostError('INVALID_TOOL_ARGUMENTS', {
    toolName,
    field: first?.path ?? 'arguments',
    reason: first?.message ?? 'Arguments did not match schema',
    receivedKeys,
    issues,
    hint: effectiveHint ?? `Call ${TOOL_DESCRIBE_NAME}({ name: "${toolName}" }) or fix the listed fields and retry.`,
  });
}

// ---------------------------------------------------------------------------
// Progressive Tool Discovery (`tool_search`, `tool_describe`, `tool_call`)
// ---------------------------------------------------------------------------

export const toolSearchSchema = z
  .strictObject({
    query: z.string().trim().min(1).max(200).optional(),
    queries: z.array(z.string().trim().min(1).max(200)).min(1).max(8).optional(),
    limit: z.number().int().min(1).max(10).optional(),
  })
  .refine((data) => Boolean(data.query || data.queries?.length), {
    message: 'Provide either "query" or "queries".',
  });

export const toolDescribeSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(160).optional(),
    names: z.array(z.string().trim().min(1).max(160)).min(1).max(8).optional(),
  })
  .refine((data) => Boolean(data.name || data.names?.length), {
    message: 'Provide either "name" or "names".',
  });

export const toolCallSchema = z.strictObject({
  name: z.string().trim().min(1).max(160),
  arguments: z.record(z.string(), z.unknown()).optional(),
});

function splitWords(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((token) => token.length > 0);
}

function compareLexicographicCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function formatDeferredCatalogIndex(deferred: readonly BuiltinToolSpec[], maxLength = 220): string {
  const groups = new Map<string, Set<string>>();
  for (const item of deferred) {
    let set = groups.get(item.domain);
    if (!set) {
      set = new Set<string>();
      groups.set(item.domain, set);
    }
    set.add(item.name);
  }
  const sortedDomains = [...groups.keys()].sort(compareLexicographicCodeUnit);
  const summary = sortedDomains
    .map((domain) => {
      const names = [...(groups.get(domain) ?? [])].sort(compareLexicographicCodeUnit);
      return `${domain}.{${names.join(',')}}`;
    })
    .join('; ');
  return summary.length > maxLength ? `${summary.slice(0, maxLength - 3)}...` : summary;
}

export function buildDiscoveryTools(deferred: readonly BuiltinToolSpec[]): ToolDefinition[] {
  if (deferred.length === 0) return [];
  const catalogLine = formatDeferredCatalogIndex(deferred, 96);
  const searchSchema = advertisedJsonSchema(toolSearchSchema);
  const describeSchema = advertisedJsonSchema(toolDescribeSchema);
  const callSchema = advertisedJsonSchema(toolCallSchema);
  // Ensure `arguments` is explicitly an open object schema (never bare `{ type: 'object' }`),
  // and allow extra top-level keys on the advertised `tool_call` schema so flattened arguments
  // reach host-side `normalizeToolCallInput` instead of being rejected locally by strict runtimes.
  if (isPlainRecord(callSchema.properties) && isPlainRecord(callSchema.properties.arguments)) {
    callSchema.properties.arguments = {
      type: 'object',
      properties: {},
      additionalProperties: true,
    };
  }
  callSchema.additionalProperties = true;

  return [
    {
      name: TOOL_SEARCH_NAME,
      description: `Search deferred tools; run via ${TOOL_CALL_NAME}. ${catalogLine}`,
      inputSchema: searchSchema,
      annotations: { readOnlyHint: true },
    },
    {
      name: TOOL_DESCRIBE_NAME,
      description: 'Get full schema for tools.',
      inputSchema: describeSchema,
      annotations: { readOnlyHint: true },
    },
    {
      name: TOOL_CALL_NAME,
      description: 'Run a deferred tool by name.',
      inputSchema: callSchema,
    },
  ];
}

export function executeToolSearch(deferred: readonly BuiltinToolSpec[], rawArgs: unknown): Data {
  const input = parseToolArguments(TOOL_SEARCH_NAME, toolSearchSchema, rawArgs, advertisedJsonSchema(toolSearchSchema));
  const queries = [...(input.queries ?? []), ...(input.query ? [input.query] : [])].map((q) => q.toLowerCase());
  const terms = new Set(queries.flatMap(splitWords));
  const limit = input.limit ?? 5;

  const ranked = deferred
    .map((spec, index) => {
      const nameWords = new Set(splitWords(`${spec.domain} ${spec.name} ${spec.searchAlias ?? ''}`));
      const descWords = new Set(splitWords(`${spec.description} ${spec.guidance ?? ''}`));
      const aliasLower = (spec.searchAlias ?? '').toLowerCase();
      const exact = queries.some(
        (q) =>
          q === spec.name.toLowerCase() ||
          q === `${spec.domain}.${spec.name}`.toLowerCase() ||
          (aliasLower.length > 0 && aliasLower.split(/\s+/).includes(q)),
      );
      const nameTokens = splitWords(`${spec.name} ${spec.searchAlias ?? ''}`);
      const strong = exact || (nameTokens.length > 0 && splitWords(spec.name).every((token) => terms.has(token)));
      let score = 0;
      for (const term of terms) {
        if (nameWords.has(term)) score += 3;
        else if (descWords.has(term)) score += 1;
      }
      return { spec, index, exact, strong, score };
    })
    .filter((item) => item.exact || item.score > 0)
    .sort((a, b) => Number(b.exact) - Number(a.exact) || b.score - a.score || a.index - b.index);

  const selected = ranked.slice(0, limit);
  const fullDetailCount = 2;
  let detailed = 0;
  const tools = selected.map(({ spec, strong }) => {
    const includeFull = (strong || selected.length <= fullDetailCount) && detailed < fullDetailCount;
    if (includeFull) detailed++;
    return includeFull
      ? {
          name: spec.name,
          domain: spec.domain,
          description: spec.description,
          approvalTier: spec.approvalTier,
          annotations: spec.annotations,
          inputSchema: spec.inputSchema,
          ...(spec.guidance ? { guidance: spec.guidance } : {}),
        }
      : {
          name: spec.name,
          domain: spec.domain,
          description: spec.description.slice(0, 180),
          approvalTier: spec.approvalTier,
        };
  });

  return sanitizeToolOutputNul({
    tools,
    totalDeferred: deferred.length,
    hint:
      tools.length > 0
        ? `Run a tool with ${TOOL_CALL_NAME}({ name, arguments }). Call ${TOOL_DESCRIBE_NAME} for tools without inputSchema.`
        : `No matching deferred tool. Available: ${formatDeferredCatalogIndex(deferred)}`,
  });
}

const KNOWN_TOOL_DOMAIN_PREFIXES = new Set([
  'meta',
  'web',
  'browser',
  'workspace',
  'docs',
  'code',
  'memory',
  'session',
  'schedule',
  'flow_bot',
  'channel',
  'settings',
  'computer',
  'mcp',
]);

/**
 * Normalizes model-hallucinated domain-prefixed tool names (such as `meta.read_tool_result`
 * or `web.web_fetch`) back to their canonical registered tool name when the unprefixed tool
 * exists in the current authorized set.
 */
export function normalizeDomainPrefixedToolName(name: string, availableNames: ReadonlySet<string>): string {
  if (availableNames.has(name)) return name;
  const dot = name.indexOf('.');
  if (dot <= 0 || dot !== name.lastIndexOf('.')) return name;
  const prefix = name.slice(0, dot).trim().toLowerCase();
  const base = name.slice(dot + 1).trim();
  if (KNOWN_TOOL_DOMAIN_PREFIXES.has(prefix) && base && availableNames.has(base)) {
    return base;
  }
  return name;
}

export function executeToolDescribe(available: readonly BuiltinToolSpec[], rawArgs: unknown): Data {
  const input = parseToolArguments(
    TOOL_DESCRIBE_NAME,
    toolDescribeSchema,
    rawArgs,
    advertisedJsonSchema(toolDescribeSchema),
  );
  const requested = [...new Set([...(input.names ?? []), ...(input.name ? [input.name] : [])])];
  const byName = new Map(available.map((spec) => [spec.name, spec]));
  const availableNames = new Set(byName.keys());
  const tools: Data[] = [];
  const notFound: string[] = [];

  for (const name of requested) {
    const resolved = normalizeDomainPrefixedToolName(name, availableNames);
    const spec = byName.get(resolved);
    if (!spec) {
      notFound.push(name);
      continue;
    }
    tools.push({
      name: spec.name,
      domain: spec.domain,
      description: spec.description,
      approvalTier: spec.approvalTier,
      exposure: spec.exposure,
      annotations: spec.annotations,
      inputSchema: spec.inputSchema,
      ...(spec.guidance ? { guidance: spec.guidance } : {}),
    });
  }

  if (tools.length === 0) {
    throw new HostError('TOOL_NOT_AVAILABLE', {
      toolName: notFound[0],
      reason: `Unknown or unavailable tool(s): ${notFound.join(', ')}`,
      hint: `Available built-in tools: ${available.map((s) => s.name).join(', ')}`,
    });
  }

  return sanitizeToolOutputNul({
    tools,
    ...(notFound.length > 0 ? { notFound } : {}),
    hint: `Invoke deferred tools via ${TOOL_CALL_NAME}({ name, arguments }) or direct tools by name.`,
  });
}
