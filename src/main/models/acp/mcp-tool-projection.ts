import { createHash } from 'node:crypto';
import type { Data, ToolDefinition } from '../../../shared/host';
import { encodeToolWireName } from '../tool-wire-names';

export const DESCRIBE_TOOL_NAME = 'tidehand_describe_tool';
export const RUN_TOOL_NAME = 'tidehand_run_tool';

export type ParsedArgumentsRecordResult = { ok: true; value: Data } | { ok: false; error: string };

/**
 * Strictly parses `tool_call.arguments` into a plain JSON object record, rejecting malformed JSON
 * strings or non-plain-object payloads (arrays, primitives, null) instead of silently substituting `{}`.
 */
export function parseArgumentsRecordStrict(value: unknown): ParsedArgumentsRecordResult {
  if (value === undefined) return { ok: true, value: {} };
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return { ok: true, value: {} };
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, error: 'INVALID_TOOL_ARGUMENTS: tool_call.arguments must be a JSON object.' };
      }
      return { ok: true, value: parsed as Data };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        error: `INVALID_TOOL_ARGUMENTS: tool_call.arguments is not valid JSON (${detail}).`,
      };
    }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'INVALID_TOOL_ARGUMENTS: tool_call.arguments must be a plain JSON object.' };
  }
  return { ok: true, value: value as Data };
}

export function parseArgumentsRecord(value: unknown): Data {
  const parsed = parseArgumentsRecordStrict(value);
  return parsed.ok ? parsed.value : {};
}

export function formatBridgeErrorText(payload: Data): string {
  const hasDetails = Boolean(payload.message || payload.hint || payload.field || payload.reason || payload.stepId);
  return hasDetails ? JSON.stringify(payload) : String(payload.error ?? 'Tool call denied by TideHand');
}

export function matchesBackfillToolName(entryName: string, query: string): boolean {
  return (
    entryName === query ||
    query.endsWith(`__${entryName}`) ||
    query === `mcp_tidehand_${entryName}` ||
    query === `mcp_tidehand.${entryName}` ||
    query === `tidehand:${entryName}` ||
    query === `tidehand/${entryName}` ||
    query === `tidehand.${entryName}`
  );
}

const CANONICAL_DISCOVERY_NAMES = new Set(['tool_search', 'tool_describe', 'tool_call']);
const ALWAYS_EAGER_TOOL_NAMES = new Set(['ask_user']);
const MAX_DEFERRED_SUMMARY_NAMES = 80;

export type ToolProjectionBudgetOptions = {
  maxEagerBytes?: number;
  maxEagerTools?: number;
  namingMode?: 'stable' | 'indexed';
};

export type ExposedToolSpec = { name: string; description: string; inputSchema: Data };
export type DeferredToolSpec = { name: string; originalName: string; description: string; inputSchema: Data };

/**
 * Maps an arbitrary TideHand tool name to a deterministic, provider-safe MCP
 * identifier (`<= 50` chars, `[a-z0-9_]+`). Unlike positional indices, this name
 * never shifts when tools are added, removed, or reordered between turns.
 */
export function stableExposedToolName(originalName: string): string {
  return encodeToolWireName(originalName, 'acp_hashed');
}

export function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
}

/**
 * Computes a deterministic fingerprint over the authorized tool roster, schemas,
 * and MCP projection budgets so warm ACP pools never reuse a cached `tools/list`
 * across turns whose tool set or schema changed.
 */
export function toolCatalogFingerprint(tools: ToolDefinition[], options: ToolProjectionBudgetOptions = {}): string {
  if (tools.length === 0) return 'notools';
  const normalized = [...tools]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((tool) => ({
      name: tool.name,
      description: tool.description ?? '',
      inputSchema: tool.inputSchema ?? {},
    }));
  const payload = stableJson({
    maxEagerBytes: options.maxEagerBytes ?? null,
    maxEagerTools: options.maxEagerTools ?? null,
    namingMode: options.namingMode ?? 'stable',
    tools: normalized,
  });
  return createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

function toolDeclarationBytes(tool: ExposedToolSpec): number {
  return Buffer.byteLength(
    JSON.stringify({
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    }),
    'utf8',
  );
}

export function serializedEagerBytes(specs: readonly ExposedToolSpec[]): number {
  const declarationSum = specs.reduce((sum, spec) => sum + toolDeclarationBytes(spec), 0);
  const wireBytes = Buffer.byteLength(JSON.stringify({ tools: specs }), 'utf8');
  return Math.max(declarationSum, wireBytes);
}

function fitSummaryNamesToBudget(
  maxCandidates: number,
  applyCount: (count: number) => void,
  measureBytes: () => number,
  maxBytes: number,
): void {
  const upper = Math.max(0, maxCandidates);
  applyCount(upper);
  if (measureBytes() <= maxBytes) return;
  let lo = 0;
  let hi = upper;
  let best = 0;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    applyCount(mid);
    if (measureBytes() <= maxBytes) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  applyCount(best);
}

/**
 * Projects bridged MCP tools within eager byte and count caps, always reserving
 * discovery tools and `ask_user` and accounting for post-summary payload bytes.
 */
export function projectToolsWithinBudget(
  tools: Array<{ exposedName: string; original: ToolDefinition }>,
  options: ToolProjectionBudgetOptions = {},
): { eager: ExposedToolSpec[]; deferred: DeferredToolSpec[]; usesCanonicalDiscovery: boolean } {
  const { maxEagerBytes, maxEagerTools } = options;
  const specs = tools.map(({ exposedName, original }) => {
    const rawDescription = original.description || original.name;
    const description = rawDescription.startsWith(`[${original.name}]`)
      ? rawDescription
      : `[${original.name}] ${rawDescription}`;
    return {
      exposedName,
      original,
      spec: {
        name: exposedName,
        description,
        inputSchema: original.inputSchema,
      } satisfies ExposedToolSpec,
    };
  });
  const allSpecs = specs.map((item) => item.spec);
  const withinBytes = !maxEagerBytes || serializedEagerBytes(allSpecs) <= maxEagerBytes;
  const withinCount = !maxEagerTools || specs.length <= maxEagerTools;
  if (withinBytes && withinCount) {
    return { eager: allSpecs, deferred: [], usesCanonicalDiscovery: false };
  }

  const canonicalDescribe = specs.find((item) => item.original.name === 'tool_describe');
  const canonicalCall = specs.find((item) => item.original.name === 'tool_call');
  const usesCanonicalDiscovery = Boolean(canonicalDescribe && canonicalCall);

  const toDeferredSpec = (item: (typeof specs)[number]): DeferredToolSpec => ({
    name: item.exposedName,
    originalName: item.original.name,
    description: item.spec.description,
    inputSchema: item.spec.inputSchema,
  });

  if (usesCanonicalDiscovery) {
    const isReserved = (name: string) => CANONICAL_DISCOVERY_NAMES.has(name) || ALWAYS_EAGER_TOOL_NAMES.has(name);
    const reserved = specs.filter((item) => isReserved(item.original.name));
    const others = specs.filter((item) => !isReserved(item.original.name));
    const reservedSpecs = reserved.map((item) => ({ ...item.spec }));
    const describeEntry = reservedSpecs.find((s) => s.name === canonicalDescribe!.exposedName);
    const baseDescribeDescription = describeEntry?.description ?? '';
    const reservedBaseBytes = serializedEagerBytes(reservedSpecs);
    let remainingBytes = maxEagerBytes ? maxEagerBytes - reservedBaseBytes : Number.POSITIVE_INFINITY;
    const eagerSlotLimit = maxEagerTools ? Math.max(0, maxEagerTools - reservedSpecs.length) : Number.POSITIVE_INFINITY;
    const eagerItems: Array<{ spec: ExposedToolSpec; deferredEntry: DeferredToolSpec }> = [];
    const deferred: DeferredToolSpec[] = [];
    for (const item of others) {
      const size = toolDeclarationBytes(item.spec);
      if (eagerItems.length < eagerSlotLimit && size <= remainingBytes) {
        eagerItems.push({ spec: item.spec, deferredEntry: toDeferredSpec(item) });
        if (Number.isFinite(remainingBytes)) remainingBytes -= size;
      } else {
        deferred.push(toDeferredSpec(item));
      }
    }
    const applyCanonicalSummary = (maxNames: number) => {
      if (!describeEntry) return;
      if (deferred.length === 0) {
        describeEntry.description = baseDescribeDescription;
        return;
      }
      if (maxNames <= 0) {
        describeEntry.description = `${baseDescribeDescription} Bridge-overflow tools: ${deferred.length}.`;
        return;
      }
      const shown = deferred.slice(0, maxNames);
      const indexSummary = shown.map((item) => item.originalName).join(', ');
      const more = deferred.length > shown.length ? ` (+${deferred.length - shown.length} more)` : '';
      describeEntry.description = `${baseDescribeDescription} Bridge-overflow tools (${deferred.length}): ${indexSummary}${more}.`;
    };
    const currentEagerBytes = () => serializedEagerBytes([...eagerItems.map((i) => i.spec), ...reservedSpecs]);

    if (deferred.length > 0) {
      applyCanonicalSummary(MAX_DEFERRED_SUMMARY_NAMES);
    }
    if (maxEagerBytes) {
      while (eagerItems.length > 0 && currentEagerBytes() > maxEagerBytes) {
        const evicted = eagerItems.pop()!;
        deferred.unshift(evicted.deferredEntry);
        applyCanonicalSummary(MAX_DEFERRED_SUMMARY_NAMES);
      }
      if (deferred.length > 0 && currentEagerBytes() > maxEagerBytes) {
        fitSummaryNamesToBudget(
          Math.min(MAX_DEFERRED_SUMMARY_NAMES, deferred.length),
          applyCanonicalSummary,
          currentEagerBytes,
          maxEagerBytes,
        );
      }
    }
    return { eager: [...eagerItems.map((i) => i.spec), ...reservedSpecs], deferred, usesCanonicalDiscovery: true };
  }

  const searchTool: ExposedToolSpec = {
    name: 'tool_search',
    description: 'Search deferred TideHand tools by keyword or name before describing or calling them.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keyword or partial tool name to match.' },
        limit: { type: 'number', description: 'Maximum number of matching tools to return (1-20, default 5).' },
      },
    },
  };
  const describeTool: ExposedToolSpec = {
    name: 'tool_describe',
    description: 'Inspect the full parameter schema of one or more deferred TideHand tools before calling them.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Single deferred tool name.' },
        names: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 8,
          description: 'Up to 8 deferred tool names to inspect in one call.',
        },
      },
    },
  };
  const runTool: ExposedToolSpec = {
    name: 'tool_call',
    description: 'Invoke a deferred TideHand tool by name with JSON arguments.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Tool name from the deferred catalog.' },
        arguments: {
          type: 'object',
          description: 'JSON object matching the tool schema (pass {} if the tool takes no arguments).',
          properties: {},
          additionalProperties: true,
        },
      },
      required: ['name'],
      additionalProperties: true,
    },
  };

  const reservedCore = specs.filter((item) => ALWAYS_EAGER_TOOL_NAMES.has(item.original.name));
  const others = specs.filter((item) => !ALWAYS_EAGER_TOOL_NAMES.has(item.original.name));
  const reservedCoreSpecs = reservedCore.map((item) => ({ ...item.spec }));
  const reservedAllSpecs = [...reservedCoreSpecs, searchTool, describeTool, runTool];
  const reservedBaseBytes = serializedEagerBytes(reservedAllSpecs);
  let remainingBytes = maxEagerBytes ? maxEagerBytes - reservedBaseBytes : Number.POSITIVE_INFINITY;
  const eagerSlotLimit = maxEagerTools
    ? Math.max(0, maxEagerTools - reservedAllSpecs.length)
    : Number.POSITIVE_INFINITY;
  const eagerItems: Array<{ spec: ExposedToolSpec; deferredEntry: DeferredToolSpec }> = [];
  const deferred: DeferredToolSpec[] = [];
  for (const item of others) {
    const size = toolDeclarationBytes(item.spec);
    if (eagerItems.length < eagerSlotLimit && size <= remainingBytes) {
      eagerItems.push({ spec: item.spec, deferredEntry: toDeferredSpec(item) });
      if (Number.isFinite(remainingBytes)) remainingBytes -= size;
    } else {
      deferred.push(toDeferredSpec(item));
    }
  }

  const applyNonCanonicalSummary = (maxNames: number) => {
    searchTool.description = `Search ${deferred.length} deferred TideHand tools by keyword or name.`;
    if (maxNames <= 0) {
      describeTool.description = `Inspect schema of ${deferred.length} deferred TideHand tools. Use tool_search to query the full catalog.`;
      return;
    }
    const shown = deferred.slice(0, maxNames);
    const indexSummary = shown.map((item) => `${item.name} (${item.originalName})`).join(', ');
    const more = deferred.length > shown.length ? ` (+${deferred.length - shown.length} more)` : '';
    describeTool.description = `Inspect schema of deferred TideHand tools (${deferred.length} available: ${indexSummary}${more}). Use tool_search to query the full catalog.`;
  };
  const currentEagerBytes = () =>
    serializedEagerBytes([
      ...eagerItems.map((i) => i.spec),
      ...(deferred.length > 0 ? reservedAllSpecs : reservedCoreSpecs),
    ]);

  if (deferred.length > 0) {
    applyNonCanonicalSummary(MAX_DEFERRED_SUMMARY_NAMES);
  }
  if (maxEagerBytes) {
    while (eagerItems.length > 0 && currentEagerBytes() > maxEagerBytes) {
      const evicted = eagerItems.pop()!;
      deferred.unshift(evicted.deferredEntry);
      applyNonCanonicalSummary(MAX_DEFERRED_SUMMARY_NAMES);
    }
    if (deferred.length > 0 && currentEagerBytes() > maxEagerBytes) {
      fitSummaryNamesToBudget(
        Math.min(MAX_DEFERRED_SUMMARY_NAMES, deferred.length),
        applyNonCanonicalSummary,
        currentEagerBytes,
        maxEagerBytes,
      );
    }
  }
  if (deferred.length > 0) {
    return { eager: [...eagerItems.map((i) => i.spec), ...reservedAllSpecs], deferred, usesCanonicalDiscovery: false };
  }
  return { eager: [...eagerItems.map((i) => i.spec), ...reservedCoreSpecs], deferred, usesCanonicalDiscovery: false };
}

/**
 * Merges bridge-overflow `tool_describe` hits with host-deferred `tool_describe` results,
 * preserving host overflow pagination metadata so spilled host schemas are never reported as `notFound`.
 */
export function buildMergedHybridDescribePayload(params: {
  requestedList: readonly string[];
  remainingNames: readonly string[];
  bridgeHitByRequest: ReadonlyMap<string, DeferredToolSpec>;
  hostResult: unknown;
  hostOk: boolean;
}): Data {
  const { requestedList, remainingNames, bridgeHitByRequest, hostResult, hostOk } = params;
  const hostToolsByName = new Map<string, Data>();
  const hostNotFound = new Set<string>();
  let hostOverflowMeta: Data | undefined;

  if (remainingNames.length > 0) {
    if (hostOk && hostResult && typeof hostResult === 'object') {
      const resObj = hostResult as Data;
      if (resObj.overflowTruncated === true) {
        hostOverflowMeta = {
          overflowTruncated: true,
          ...(typeof resObj.resultId === 'string' ? { resultId: resObj.resultId } : {}),
          ...(typeof resObj.totalChars === 'number' ? { totalChars: resObj.totalChars } : {}),
          ...(typeof resObj.preview === 'string' ? { preview: resObj.preview } : {}),
          ...(typeof resObj.nextOffset === 'number' ? { nextOffset: resObj.nextOffset } : {}),
          ...(typeof resObj.hint === 'string' ? { hint: resObj.hint } : {}),
        };
      }
      if (Array.isArray(resObj.tools)) {
        for (const item of resObj.tools) {
          if (item && typeof item === 'object' && typeof (item as Data).name === 'string') {
            hostToolsByName.set((item as Data).name as string, item as Data);
          }
        }
      }
      if (Array.isArray(resObj.notFound)) {
        for (const nf of resObj.notFound) {
          if (typeof nf === 'string') hostNotFound.add(nf);
        }
      }
    } else {
      for (const nf of remainingNames) hostNotFound.add(nf);
    }
  }

  const mergedTools: Data[] = [];
  const notFound: string[] = [];
  const seen = new Set<string>();
  for (const reqName of requestedList) {
    const bridgeEntry = bridgeHitByRequest.get(reqName);
    if (bridgeEntry) {
      if (!seen.has(bridgeEntry.originalName)) {
        seen.add(bridgeEntry.originalName);
        mergedTools.push({
          name: bridgeEntry.originalName,
          exposedName: bridgeEntry.name,
          description: bridgeEntry.description,
          inputSchema: bridgeEntry.inputSchema,
        });
      }
      continue;
    }
    const hostEntry = hostToolsByName.get(reqName);
    if (hostEntry) {
      const hostKey = String(hostEntry.name ?? reqName);
      if (!seen.has(hostKey)) {
        seen.add(hostKey);
        mergedTools.push(hostEntry);
      }
    } else if (hostNotFound.has(reqName) || (!hostToolsByName.size && !hostOverflowMeta)) {
      notFound.push(reqName);
    }
  }
  for (const [hostName, hostEntry] of hostToolsByName.entries()) {
    if (!seen.has(hostName)) {
      seen.add(hostName);
      mergedTools.push(hostEntry);
    }
  }
  return {
    tools: mergedTools,
    ...(hostOverflowMeta ? { hostDescribeOverflow: hostOverflowMeta } : {}),
    ...(notFound.length > 0 ? { notFound } : {}),
  };
}
