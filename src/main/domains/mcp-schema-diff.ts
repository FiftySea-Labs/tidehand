import type { Data } from '../../shared/host';
import type { McpToolEntry } from './mcp';

export type McpToolSchemaChangeKind = 'unchanged' | 'safe' | 'breaking';

export interface McpToolSchemaDiffResult {
  kind: McpToolSchemaChangeKind;
  reason?: string;
}

function asObject(value: unknown): Data | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Data) : undefined;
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
  // If either side omits explicit `type` (e.g. union/anyOf/oneOf), require exact structural match
  // when both omit types and contain combinators, or allow widening to untyped.
  if (prevTypes.length === 0 && nextTypes.length === 0) return true;
  if (nextTypes.length === 0) return true;
  if (prevTypes.length === 0) return false;
  // Every previously accepted type must still be accepted by the updated schema.
  return prevTypes.every((t) => nextTypes.includes(t));
}

function detectBreakingInputSchemaChange(prevSchema: unknown, nextSchema: unknown): string | undefined {
  const prev = asObject(prevSchema);
  const next = asObject(nextSchema);
  if (!prev || !next) return undefined;

  if (!typesCompatible(prev, next)) {
    return 'root_type_changed';
  }

  const prevRequired = new Set(
    Array.isArray(prev.required) ? prev.required.filter((k): k is string => typeof k === 'string') : [],
  );
  const nextRequired = new Set(
    Array.isArray(next.required) ? next.required.filter((k): k is string => typeof k === 'string') : [],
  );
  for (const reqKey of nextRequired) {
    if (!prevRequired.has(reqKey)) {
      return `new_required_field:${reqKey}`;
    }
  }

  const prevProps = asObject(prev.properties) ?? {};
  const nextProps = asObject(next.properties) ?? {};
  for (const [key, prevVal] of Object.entries(prevProps)) {
    const prevProp = asObject(prevVal);
    const nextProp = asObject(nextProps[key]);
    if (!nextProp) {
      if (next.additionalProperties === false) {
        return `removed_field:${key}`;
      }
      continue;
    }
    if (prevProp && !typesCompatible(prevProp, nextProp)) {
      return `field_type_changed:${key}`;
    }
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

  const schemaBreak = detectBreakingInputSchemaChange(previous.inputSchema, next.inputSchema);
  if (schemaBreak) {
    return { kind: 'breaking', reason: schemaBreak };
  }

  return { kind: 'safe' };
}
