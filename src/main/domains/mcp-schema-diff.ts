import type { Data } from '../../shared/host';
import type { McpToolEntry } from './mcp';

export type McpToolSchemaChangeKind = 'unchanged' | 'safe' | 'breaking';

export interface McpToolSchemaDiffResult {
  kind: McpToolSchemaChangeKind;
  reason?: string;
}

const MAX_SCHEMA_DIFF_DEPTH = 12;
const COMBINATOR_KEYS = ['anyOf', 'oneOf', 'allOf', '$ref', 'not'] as const;

function asObject(value: unknown): Data | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Data) : undefined;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
}

function normalizeSchemaTypes(node: Data): string[] {
  if (typeof node.type === 'string') return [node.type];
  if (Array.isArray(node.type)) {
    return node.type.filter((item): item is string => typeof item === 'string').sort();
  }
  return [];
}

function typesCompatible(prevNode: Data, nextNode: Data): boolean {
  const prevTypes = normalizeSchemaTypes(prevNode);
  const nextTypes = normalizeSchemaTypes(nextNode);
  if (nextTypes.length === 0) return true;
  if (prevTypes.length === 0) return false;
  // Every previously accepted type must still be accepted by the updated schema.
  return prevTypes.every((t) => nextTypes.includes(t));
}

function formatPath(prefix: string, segment: string): string {
  return prefix ? `${prefix}.${segment}` : segment;
}

function detectBreakingSchemaNode(
  prevSchema: unknown,
  nextSchema: unknown,
  path: string,
  depth: number,
): string | undefined {
  if (depth > MAX_SCHEMA_DIFF_DEPTH) {
    return `schema_depth_exceeded:${path || 'root'}`;
  }
  const prev = asObject(prevSchema);
  const next = asObject(nextSchema);
  if (!next) return undefined;
  if (!prev) {
    // Previously absent/non-object schema became a constrained schema object.
    return Object.keys(next).length > 0 ? `schema_constrained:${path || 'root'}` : undefined;
  }

  for (const combinator of COMBINATOR_KEYS) {
    const prevHas = Object.hasOwn(prev, combinator) && prev[combinator] !== undefined;
    const nextHas = Object.hasOwn(next, combinator) && next[combinator] !== undefined;
    if ((prevHas || nextHas) && stableJson(prev[combinator]) !== stableJson(next[combinator])) {
      return `combinator_changed:${formatPath(path, combinator)}`;
    }
  }

  if (!typesCompatible(prev, next)) {
    return path ? `field_type_changed:${path}` : 'root_type_changed';
  }

  if (Object.hasOwn(next, 'const') && next.const !== undefined) {
    if (!Object.hasOwn(prev, 'const') || stableJson(prev.const) !== stableJson(next.const)) {
      return `const_changed:${path || 'root'}`;
    }
  }

  if (Array.isArray(next.enum)) {
    if (!Array.isArray(prev.enum)) {
      return `enum_added:${path || 'root'}`;
    }
    const nextEnumSet = new Set(next.enum.map((item) => stableJson(item)));
    for (const prevValue of prev.enum) {
      if (!nextEnumSet.has(stableJson(prevValue))) {
        return `enum_narrowed:${path || 'root'}`;
      }
    }
  }

  if (typeof next.pattern === 'string' && next.pattern !== prev.pattern) {
    return `pattern_changed:${path || 'root'}`;
  }
  if (typeof next.minLength === 'number' && (typeof prev.minLength !== 'number' || next.minLength > prev.minLength)) {
    return `min_length_tightened:${path || 'root'}`;
  }
  if (typeof next.maxLength === 'number' && (typeof prev.maxLength !== 'number' || next.maxLength < prev.maxLength)) {
    return `max_length_tightened:${path || 'root'}`;
  }
  if (typeof next.minimum === 'number' && (typeof prev.minimum !== 'number' || next.minimum > prev.minimum)) {
    return `minimum_tightened:${path || 'root'}`;
  }
  if (typeof next.maximum === 'number' && (typeof prev.maximum !== 'number' || next.maximum < prev.maximum)) {
    return `maximum_tightened:${path || 'root'}`;
  }

  if (next.additionalProperties === false && prev.additionalProperties !== false) {
    return `additional_properties_restricted:${path || 'root'}`;
  }
  const nextAddPropsObj = asObject(next.additionalProperties);
  if (nextAddPropsObj) {
    const prevAddPropsObj = asObject(prev.additionalProperties);
    if (!prevAddPropsObj) {
      return `additional_properties_restricted:${path || 'root'}`;
    }
    const addBreak = detectBreakingSchemaNode(prevAddPropsObj, nextAddPropsObj, formatPath(path, '*'), depth + 1);
    if (addBreak) return addBreak;
  }

  const prevRequired = new Set(
    Array.isArray(prev.required) ? prev.required.filter((k): k is string => typeof k === 'string') : [],
  );
  const nextRequired = new Set(
    Array.isArray(next.required) ? next.required.filter((k): k is string => typeof k === 'string') : [],
  );
  for (const reqKey of nextRequired) {
    if (!prevRequired.has(reqKey)) {
      return `new_required_field:${formatPath(path, reqKey)}`;
    }
  }

  const prevProps = asObject(prev.properties) ?? {};
  const nextProps = asObject(next.properties) ?? {};
  for (const [key, prevVal] of Object.entries(prevProps)) {
    const childPath = formatPath(path, key);
    if (!Object.hasOwn(nextProps, key) || nextProps[key] === undefined) {
      if (next.additionalProperties === false) {
        return `removed_field:${childPath}`;
      }
      continue;
    }
    const childBreak = detectBreakingSchemaNode(prevVal, nextProps[key], childPath, depth + 1);
    if (childBreak) return childBreak;
  }

  if (Array.isArray(prev.items) || Array.isArray(next.items)) {
    if (stableJson(prev.items) !== stableJson(next.items)) {
      return `tuple_items_changed:${path || 'root'}`;
    }
  } else if (next.items !== undefined) {
    const itemPath = `${path || 'root'}[]`;
    if (prev.items === undefined) {
      return `array_items_restricted:${itemPath}`;
    }
    const itemsBreak = detectBreakingSchemaNode(prev.items, next.items, itemPath, depth + 1);
    if (itemsBreak) return itemsBreak;
  }

  return undefined;
}

/**
 * Classifies a schema digest change on an individual MCP tool so non-breaking upstream
 * metadata updates (e.g. description tweaks, new optional parameters, outputSchema updates)
 * can refresh silently without poisoning the entire MCP server or breaking active Flow runs.
 */
export function classifyMcpToolSchemaChange(previous: McpToolEntry, next: McpToolEntry): McpToolSchemaDiffResult {
  if (previous.schemaDigest === next.schemaDigest) {
    return { kind: 'unchanged' };
  }

  const prevAnn = previous.annotations;
  const nextAnn = next.annotations;
  if (nextAnn?.destructiveHint === true && prevAnn?.destructiveHint !== true) {
    return { kind: 'breaking', reason: 'destructive_hint_added' };
  }
  if (prevAnn?.readOnlyHint === true && nextAnn?.readOnlyHint !== true) {
    return { kind: 'breaking', reason: 'read_only_hint_removed' };
  }
  if (prevAnn?.openWorldHint === false && nextAnn?.openWorldHint !== false) {
    return { kind: 'breaking', reason: 'open_world_hint_expanded' };
  }
  if ((previous.uiResourceUri ?? '') !== (next.uiResourceUri ?? '')) {
    return { kind: 'breaking', reason: 'ui_resource_changed' };
  }

  const schemaBreak = detectBreakingSchemaNode(previous.inputSchema, next.inputSchema, '', 0);
  if (schemaBreak) {
    return { kind: 'breaking', reason: schemaBreak };
  }

  return { kind: 'safe' };
}
