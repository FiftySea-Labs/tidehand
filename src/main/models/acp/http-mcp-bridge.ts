import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { HostError, type Data, type ToolDefinition } from '../../../shared/host';
import {
  extractDescribeToolNames,
  normalizeToolCallInput,
  rankBridgeDeferredTools,
} from '../../../shared/tool-call-args';
import { formatToolErrorPayload } from '../../../shared/tool-errors';
import { createLogger, withoutLogContext } from '../../diagnostics/logger';
import { executablePath, mergePathEnv } from '../process';
import { loadModelShim } from '../shims/loader';
import { encodeToolWireName } from '../tool-wire-names';
import { record, str, type RuntimeInput } from '../types';

const bridgeLog = createLogger('models:acp-bridge');
const DEFAULT_PROGRESS_KEEPALIVE_MS = 20_000;

export type AcpMcpBridgeOptions = {
  /**
   * Optional eager MCP tool declaration byte budget (measured by serialized
   * `{ name, description, parameters }` JSON). Overflow tools are projected
   * behind `tidehand_describe_tool` and `tidehand_run_tool`.
   */
  maxEagerBytes?: number;
  /**
   * Optional eager MCP tool count cap (e.g., 96 for providers enforcing a 128-tool cap).
   */
  maxEagerTools?: number;
  /**
   * Tool naming strategy:
   * - `'stable'` (default): deterministic name derived from `tool.name` + SHA-256 suffix
   *   so tool re-ordering or removal across turns can never alias to a different tool.
   * - `'indexed'`: legacy positional `tidehand_${index}` naming for non-pooled bridges.
   */
  namingMode?: 'stable' | 'indexed';
  /**
   * Optional SSE `notifications/progress` keepalive interval (ms) when a client
   * sends `Accept: text/event-stream` and `_meta.progressToken` on `tools/call`.
   * Defaults to 20,000 ms; set `0` to disable.
   */
  progressKeepaliveMs?: number;
};

export type ActiveToolTurn = {
  signal: AbortSignal;
  tools: ToolDefinition[];
  callTool(callId: string, name: string, input: Data): Promise<unknown>;
};

export type McpBackfillEntry = {
  toolName: string;
  text: string;
  isError: boolean;
  recordedAt: number;
};

export type AcpMcpServerSpec =
  | {
      type: 'http';
      name: 'tidehand';
      url: string;
      headers: Array<{ name: string; value: string }>;
    }
  | {
      name: 'tidehand';
      command: string;
      args: string[];
      env: Array<{ name: string; value: string }>;
    };

export type AcpToolBridge = {
  mcpUrl: string;
  toolUrl: string;
  token: string;
  exposedNames: ReadonlySet<string>;
  exposedNameFor(originalName: string): string | undefined;
  eagerCount: number;
  deferredCount: number;
  hasBeenListed(): boolean;
  listedAt(): number | undefined;
  /** Rebinds the active turn callbacks and tool allowlist (used by warm ACP pools). */
  bindTurn(turn: ActiveToolTurn): void;
  /** Detaches turn callbacks while idle so stray calls fail closed with MODEL_TOOL_DENIED. */
  unbindTurn(): void;
  /** Consumes the oldest matching cached result for an MCP tool call whose ACP update omitted output. */
  consumeBackfillResult(toolName: string): McpBackfillEntry | undefined;
  /**
   * Returns the ACP `mcpServers` entry: prefers in-process Streamable HTTP MCP
   * when supported by the agent (zero system `node` dependency), falling back
   * lazily to the stdio bridge script only when HTTP MCP is unavailable.
   */
  toAcpMcpServers(supportsHttp: boolean, dir: string): Promise<AcpMcpServerSpec[]>;
  /** Lazily writes the stdio MCP proxy script (for runtimes requiring stdio MCP). */
  ensureStdioScript(dir: string): Promise<string>;
  /** Exposes configured HTTP server timeout values for diagnostics and tests. */
  getServerTimeouts(): { requestTimeout: number; headersTimeout: number; keepAliveTimeout: number };
  close(): void;
};

const MAX_TOOL_BODY_BYTES = 1024 * 1024;
const MAX_BACKFILL_ENTRIES = 64;
const BACKFILL_TTL_MS = 5 * 60_000;
const DESCRIBE_TOOL_NAME = 'tidehand_describe_tool';
const RUN_TOOL_NAME = 'tidehand_run_tool';
const CANONICAL_DISCOVERY_NAMES = new Set(['tool_search', 'tool_describe', 'tool_call']);

type ExposedToolSpec = { name: string; description: string; inputSchema: Data };
type DeferredToolSpec = { name: string; originalName: string; description: string; inputSchema: Data };

/**
 * Maps an arbitrary TideHand tool name to a deterministic, provider-safe MCP
 * identifier (`<= 50` chars, `[a-z0-9_]+`). Unlike positional indices, this name
 * never shifts when tools are added, removed, or reordered between turns.
 */
export function stableExposedToolName(originalName: string): string {
  return encodeToolWireName(originalName, 'acp_hashed');
}

function stableJson(value: unknown): string {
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
export function toolCatalogFingerprint(tools: ToolDefinition[], options: AcpMcpBridgeOptions = {}): string {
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

function projectToolsWithinBudget(
  tools: Array<{ exposedName: string; original: ToolDefinition }>,
  options: AcpMcpBridgeOptions = {},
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
  const totalBytes = specs.reduce((sum, item) => sum + toolDeclarationBytes(item.spec), 0);
  const withinBytes = !maxEagerBytes || totalBytes <= maxEagerBytes;
  const withinCount = !maxEagerTools || specs.length <= maxEagerTools;
  if (withinBytes && withinCount) {
    return { eager: specs.map((item) => item.spec), deferred: [], usesCanonicalDiscovery: false };
  }

  const canonicalDescribe = specs.find((item) => item.original.name === 'tool_describe');
  const canonicalCall = specs.find((item) => item.original.name === 'tool_call');
  const usesCanonicalDiscovery = Boolean(canonicalDescribe && canonicalCall);

  if (usesCanonicalDiscovery) {
    const reserved = specs.filter((item) => CANONICAL_DISCOVERY_NAMES.has(item.original.name));
    const others = specs.filter((item) => !CANONICAL_DISCOVERY_NAMES.has(item.original.name));
    const reservedSpecs = reserved.map((item) => ({ ...item.spec }));
    const reservedBytes = reservedSpecs.reduce((sum, s) => sum + toolDeclarationBytes(s), 0);
    let remainingBytes = maxEagerBytes ? maxEagerBytes - reservedBytes : Number.POSITIVE_INFINITY;
    const eagerSlotLimit = maxEagerTools ? Math.max(0, maxEagerTools - reservedSpecs.length) : Number.POSITIVE_INFINITY;
    const eager: ExposedToolSpec[] = [];
    const deferred: DeferredToolSpec[] = [];
    for (const item of others) {
      const size = toolDeclarationBytes(item.spec);
      if (eager.length < eagerSlotLimit && size <= remainingBytes) {
        eager.push(item.spec);
        if (Number.isFinite(remainingBytes)) remainingBytes -= size;
      } else {
        deferred.push({
          name: item.exposedName,
          originalName: item.original.name,
          description: item.spec.description,
          inputSchema: item.spec.inputSchema,
        });
      }
    }
    if (deferred.length > 0) {
      const describeEntry = reservedSpecs.find((s) => s.name === canonicalDescribe!.exposedName);
      if (describeEntry) {
        const indexSummary = deferred
          .slice(0, 80)
          .map((item) => `${item.originalName}`)
          .join(', ');
        const more = deferred.length > 80 ? ` (+${deferred.length - 80} more)` : '';
        describeEntry.description = `${describeEntry.description} Bridge-overflow tools (${deferred.length}): ${indexSummary}${more}.`;
      }
    }
    return { eager: [...eager, ...reservedSpecs], deferred, usesCanonicalDiscovery: true };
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

  let remainingBytes = maxEagerBytes
    ? maxEagerBytes -
      toolDeclarationBytes(searchTool) -
      toolDeclarationBytes(describeTool) -
      toolDeclarationBytes(runTool)
    : Number.POSITIVE_INFINITY;
  const eagerSlotLimit = maxEagerTools ? Math.max(0, maxEagerTools - 3) : Number.POSITIVE_INFINITY;
  const eager: ExposedToolSpec[] = [];
  const deferred: DeferredToolSpec[] = [];
  for (const item of specs) {
    const size = toolDeclarationBytes(item.spec);
    if (eager.length < eagerSlotLimit && size <= remainingBytes) {
      eager.push(item.spec);
      if (Number.isFinite(remainingBytes)) remainingBytes -= size;
    } else {
      deferred.push({
        name: item.exposedName,
        originalName: item.original.name,
        description: item.spec.description,
        inputSchema: item.spec.inputSchema,
      });
    }
  }
  if (deferred.length > 0) {
    const indexSummary = deferred
      .slice(0, 80)
      .map((item) => `${item.name} (${item.originalName})`)
      .join(', ');
    const more = deferred.length > 80 ? ` (+${deferred.length - 80} more)` : '';
    searchTool.description = `Search ${deferred.length} deferred TideHand tools by keyword or name.`;
    describeTool.description = `Inspect schema of deferred TideHand tools (${deferred.length} available: ${indexSummary}${more}). Use tool_search to query the full catalog.`;
    eager.push(searchTool, describeTool, runTool);
  }
  return { eager, deferred, usesCanonicalDiscovery: false };
}

function bearerAuthorized(header: string | undefined, expectedToken: string): boolean {
  if (!header?.startsWith('Bearer ')) return false;
  const provided = Buffer.from(header.slice(7), 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

async function readJsonBody(request: IncomingMessage): Promise<Data> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > MAX_TOOL_BODY_BYTES) {
      throw new HostError('INVALID_TOOL_INPUT');
    }
    chunks.push(Buffer.from(chunk));
  }
  if (chunks.length === 0) return {};
  return record(JSON.parse(Buffer.concat(chunks).toString('utf8')));
}

function writeJson(response: ServerResponse, status: number, payload: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
}

function parseArgumentsRecord(value: unknown): Data {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return {};
    try {
      return record(JSON.parse(trimmed));
    } catch {
      return {};
    }
  }
  return record(value);
}

/**
 * Starts an authenticated in-process Streamable HTTP MCP server (`POST /mcp`)
 * with legacy loopback `/tool` endpoint and lazy stdio proxy fallback.
 *
 * When the ACP agent advertises `mcpCapabilities.http`, TideHand attaches this
 * server directly via URL + Bearer header with zero system `node` subprocesses.
 */
export async function createAcpToolBridge(
  initialTurn: ActiveToolTurn | RuntimeInput,
  options: AcpMcpBridgeOptions = {},
): Promise<AcpToolBridge> {
  const token = randomBytes(32).toString('hex');
  let activeTurn: ActiveToolTurn | undefined;
  let exposedToOriginal = new Map<string, ToolDefinition>();
  let originalToExposed = new Map<string, string>();
  let exposedNames = new Set<string>();
  let eager: ExposedToolSpec[] = [];
  let deferred: DeferredToolSpec[] = [];
  let deferredByExposed = new Map<string, DeferredToolSpec>();
  let deferredByOriginal = new Map<string, DeferredToolSpec>();
  let usesCanonicalDiscovery = false;
  let lastListedAt: number | undefined;
  let cachedScriptPath: string | undefined;
  const backfillBucket: McpBackfillEntry[] = [];

  function rebuildCatalog(tools: ToolDefinition[]): void {
    exposedToOriginal = new Map();
    originalToExposed = new Map();
    const useIndexed = options.namingMode === 'indexed';
    const mappings = tools.map((tool, index) => {
      let exposedName = useIndexed ? `tidehand_${index}` : stableExposedToolName(tool.name);
      if (exposedToOriginal.has(exposedName)) {
        let suffix = 2;
        while (exposedToOriginal.has(`${exposedName}_${suffix}`)) suffix += 1;
        exposedName = `${exposedName}_${suffix}`;
      }
      exposedToOriginal.set(exposedName, tool);
      originalToExposed.set(tool.name, exposedName);
      return { exposedName, original: tool };
    });
    const projected = projectToolsWithinBudget(mappings, options);
    eager = projected.eager;
    deferred = projected.deferred;
    usesCanonicalDiscovery = projected.usesCanonicalDiscovery;
    deferredByExposed = new Map(deferred.map((item) => [item.name, item]));
    deferredByOriginal = new Map(deferred.map((item) => [item.originalName, item]));
    exposedNames = new Set(exposedToOriginal.keys());
    if (deferred.length > 0 && !usesCanonicalDiscovery) {
      exposedNames.add('tool_search');
      exposedNames.add('tool_describe');
      exposedNames.add('tool_call');
    }
  }

  function recordBackfill(toolName: string, text: string, isError: boolean): void {
    const now = Date.now();
    while (backfillBucket.length >= MAX_BACKFILL_ENTRIES) {
      backfillBucket.shift();
    }
    backfillBucket.push({ toolName, text, isError, recordedAt: now });
  }

  function resolveDeferred(name: string): DeferredToolSpec | undefined {
    return deferredByExposed.get(name) ?? deferredByOriginal.get(name);
  }

  async function invokeBoundTool(
    callId: string,
    exposedName: string | undefined,
    toolInput: Data,
    invokeOptions?: { skipSuccessBackfill?: boolean },
  ): Promise<{ ok: true; result: unknown } | { ok: false; status: number; payload: Data }> {
    const turn = activeTurn;
    if (!turn) {
      return { ok: false, status: 403, payload: { error: 'MODEL_TOOL_DENIED' } };
    }
    if (turn.signal.aborted) {
      return { ok: false, status: 409, payload: { error: 'EXECUTION_CANCELLED' } };
    }
    const original = exposedName ? exposedToOriginal.get(exposedName) : undefined;
    if (!original) {
      return { ok: false, status: 403, payload: { error: 'MODEL_TOOL_DENIED' } };
    }
    try {
      const result = await turn.callTool(callId, original.name, toolInput);
      if (!invokeOptions?.skipSuccessBackfill) {
        recordBackfill(exposedName!, JSON.stringify(result ?? null), false);
      }
      return { ok: true, result };
    } catch (error) {
      const code = error instanceof HostError ? error.code : 'MODEL_TOOL_DENIED';
      const payload = formatToolErrorPayload(error, code);
      recordBackfill(exposedName!, JSON.stringify(payload), true);
      return { ok: false, status: 403, payload };
    }
  }

  function formatBridgeErrorText(payload: Data): string {
    const hasDetails = Boolean(payload.message || payload.hint || payload.field || payload.reason || payload.stepId);
    return hasDetails ? JSON.stringify(payload) : String(payload.error ?? 'Tool call denied by TideHand');
  }

  async function handleMcpRpc(frame: Data): Promise<Data | null> {
    const id = frame.id;
    const method = str(frame.method);
    const params = record(frame.params);

    if (!method) {
      return id !== undefined ? { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } } : null;
    }
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return null;
    }
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: str(params.protocolVersion) ?? '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'tidehand-bridge', version: '0.1.0' },
        },
      };
    }
    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }
    if (method === 'tools/list') {
      lastListedAt = Date.now();
      return { jsonrpc: '2.0', id, result: { tools: eager } };
    }
    if (method === 'tools/call') {
      if (!activeTurn) {
        return {
          jsonrpc: '2.0',
          id,
          result: { isError: true, content: [{ type: 'text', text: 'MODEL_TOOL_DENIED' }] },
        };
      }
      if (activeTurn.signal.aborted) {
        return {
          jsonrpc: '2.0',
          id,
          result: { isError: true, content: [{ type: 'text', text: 'EXECUTION_CANCELLED' }] },
        };
      }
      let targetName = str(params.name);
      let targetArgs = record(params.arguments);

      const canonicalSearchExposed = usesCanonicalDiscovery ? originalToExposed.get('tool_search') : undefined;
      const canonicalDescribeExposed = usesCanonicalDiscovery ? originalToExposed.get('tool_describe') : undefined;
      const canonicalCallExposed = usesCanonicalDiscovery ? originalToExposed.get('tool_call') : undefined;

      if (canonicalSearchExposed && targetName === canonicalSearchExposed && deferred.length > 0) {
        const limitRaw =
          typeof targetArgs.limit === 'number' && Number.isFinite(targetArgs.limit) ? targetArgs.limit : 5;
        const limit = Math.max(1, Math.min(20, Math.floor(limitRaw)));
        const bridgeRanked = rankBridgeDeferredTools(deferred, targetArgs);
        const callId = id !== undefined ? String(id) : randomUUID();
        const hostOutcome = await invokeBoundTool(callId, canonicalSearchExposed, targetArgs, {
          skipSuccessBackfill: true,
        });
        if (!hostOutcome.ok) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: formatBridgeErrorText(hostOutcome.payload) }],
            },
          };
        }
        const hostData =
          hostOutcome.result && typeof hostOutcome.result === 'object' ? (hostOutcome.result as Data) : undefined;
        const hostTools = Array.isArray(hostData?.tools) ? (hostData.tools as Data[]) : [];
        const mergedTools: Data[] = [];
        const seenNames = new Set<string>();
        let bridgeIdx = 0;
        let hostIdx = 0;
        // Interleave exact bridge hits first, then merge bridge and host hits without duplicates.
        while (mergedTools.length < limit && (bridgeIdx < bridgeRanked.length || hostIdx < hostTools.length)) {
          const nextBridge = bridgeRanked[bridgeIdx];
          if (nextBridge && (nextBridge.exact || hostIdx >= hostTools.length || bridgeIdx <= hostIdx)) {
            bridgeIdx++;
            if (!seenNames.has(nextBridge.candidate.originalName)) {
              seenNames.add(nextBridge.candidate.originalName);
              mergedTools.push({
                name: nextBridge.candidate.originalName,
                exposedName: nextBridge.candidate.name,
                description: nextBridge.candidate.description,
                inputSchema: nextBridge.candidate.inputSchema,
              });
            }
          } else if (hostIdx < hostTools.length) {
            const hostItem = hostTools[hostIdx++];
            const hostName = typeof hostItem?.name === 'string' ? hostItem.name : '';
            if (hostName && !seenNames.has(hostName)) {
              seenNames.add(hostName);
              mergedTools.push(hostItem);
            }
          }
        }
        const hostTotal = typeof hostData?.totalDeferred === 'number' ? hostData.totalDeferred : 0;
        const mergedText = JSON.stringify({
          tools: mergedTools,
          totalDeferred: hostTotal + deferred.length,
          hint:
            mergedTools.length > 0
              ? 'Run a tool with tool_call({ name, arguments }). Call tool_describe for tools without inputSchema.'
              : 'No matching deferred tool.',
        });
        recordBackfill(canonicalSearchExposed, mergedText, false);
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: mergedText }] },
        };
      }

      if (!canonicalSearchExposed && targetName === 'tool_search' && deferred.length > 0) {
        const limitRaw =
          typeof targetArgs.limit === 'number' && Number.isFinite(targetArgs.limit) ? targetArgs.limit : 5;
        const limit = Math.max(1, Math.min(20, Math.floor(limitRaw)));
        const matched = rankBridgeDeferredTools(deferred, targetArgs)
          .slice(0, limit)
          .map((entry) => ({
            name: entry.candidate.originalName,
            exposedName: entry.candidate.name,
            description: entry.candidate.description,
            inputSchema: entry.candidate.inputSchema,
          }));
        const searchText = JSON.stringify({
          tools: matched,
          totalDeferred: deferred.length,
          hint:
            matched.length > 0
              ? 'Run a tool with tool_call({ name, arguments }). Call tool_describe for tools without inputSchema.'
              : 'No matching deferred tool.',
        });
        recordBackfill('tool_search', searchText, false);
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: searchText }] },
        };
      }

      if (canonicalDescribeExposed && targetName === canonicalDescribeExposed) {
        const requestedList = extractDescribeToolNames(targetArgs);
        if (requestedList.length > 0) {
          const bridgeHitByRequest = new Map<string, DeferredToolSpec>();
          const remainingNames: string[] = [];
          for (const reqName of requestedList) {
            const entry = resolveDeferred(reqName);
            if (entry) bridgeHitByRequest.set(reqName, entry);
            else remainingNames.push(reqName);
          }
          if (bridgeHitByRequest.size > 0) {
            const hostToolsByName = new Map<string, Data>();
            const hostNotFound = new Set<string>();
            if (remainingNames.length > 0) {
              const callId = id !== undefined ? String(id) : randomUUID();
              const hostOutcome = await invokeBoundTool(callId, canonicalDescribeExposed, { names: remainingNames });
              if (hostOutcome.ok && hostOutcome.result && typeof hostOutcome.result === 'object') {
                const resObj = hostOutcome.result as Data;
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

            if (requestedList.length === 1 && remainingNames.length === 0) {
              const single = bridgeHitByRequest.get(requestedList[0]!)!;
              const wantsPlural = Array.isArray(targetArgs.names);
              const payload = wantsPlural
                ? {
                    tools: [
                      {
                        name: single.originalName,
                        exposedName: single.name,
                        description: single.description,
                        inputSchema: single.inputSchema,
                      },
                    ],
                  }
                : {
                    name: single.originalName,
                    exposedName: single.name,
                    description: single.description,
                    inputSchema: single.inputSchema,
                  };
              const singleText = JSON.stringify(payload);
              recordBackfill('tool_describe', singleText, false);
              return {
                jsonrpc: '2.0',
                id,
                result: { content: [{ type: 'text', text: singleText }] },
              };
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
              } else if (hostNotFound.has(reqName) || !hostToolsByName.size) {
                notFound.push(reqName);
              }
            }
            for (const [hostName, hostEntry] of hostToolsByName.entries()) {
              if (!seen.has(hostName)) {
                seen.add(hostName);
                mergedTools.push(hostEntry);
              }
            }
            const mergedText = JSON.stringify({
              tools: mergedTools,
              ...(notFound.length > 0 ? { notFound } : {}),
            });
            recordBackfill('tool_describe', mergedText, false);
            return {
              jsonrpc: '2.0',
              id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: mergedText,
                  },
                ],
              },
            };
          }
        }
      }

      if (canonicalCallExposed && targetName === canonicalCallExposed) {
        const normalized = record(normalizeToolCallInput(targetArgs));
        const requested = str(normalized.name)?.trim() ?? '';
        const entry = resolveDeferred(requested);
        if (entry) {
          targetName = entry.name;
          targetArgs = parseArgumentsRecord(normalized.arguments);
        } else {
          targetArgs = normalized;
        }
      }

      if (targetName === 'tool_describe' || targetName === DESCRIBE_TOOL_NAME) {
        const requestedList = extractDescribeToolNames(targetArgs);
        const wantsPlural = Array.isArray(targetArgs.names) || requestedList.length > 1;
        if (!wantsPlural) {
          const requested = requestedList[0] ?? '';
          const entry = resolveDeferred(requested);
          if (!entry) {
            return {
              jsonrpc: '2.0',
              id,
              result: {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      error: 'DEFERRED_TOOL_NOT_FOUND',
                      available: [...deferredByExposed.keys()],
                    }),
                  },
                ],
              },
            };
          }
          const singleDescText = JSON.stringify({
            name: entry.name,
            originalName: entry.originalName,
            description: entry.description,
            inputSchema: entry.inputSchema,
          });
          recordBackfill('tool_describe', singleDescText, false);
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: singleDescText,
                },
              ],
            },
          };
        }
        const toolsOut: Data[] = [];
        const notFound: string[] = [];
        const seen = new Set<string>();
        for (const reqName of requestedList) {
          const entry = resolveDeferred(reqName);
          if (!entry) {
            notFound.push(reqName);
            continue;
          }
          if (!seen.has(entry.name)) {
            seen.add(entry.name);
            toolsOut.push({
              name: entry.name,
              originalName: entry.originalName,
              description: entry.description,
              inputSchema: entry.inputSchema,
            });
          }
        }
        if (toolsOut.length === 0) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    error: 'DEFERRED_TOOL_NOT_FOUND',
                    notFound,
                    available: [...deferredByExposed.keys()],
                  }),
                },
              ],
            },
          };
        }
        const pluralDescText = JSON.stringify({ tools: toolsOut, ...(notFound.length > 0 ? { notFound } : {}) });
        recordBackfill('tool_describe', pluralDescText, false);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: pluralDescText,
              },
            ],
          },
        };
      }

      if (targetName === 'tool_call' || targetName === RUN_TOOL_NAME) {
        const normalized = record(normalizeToolCallInput(targetArgs));
        const requested = str(normalized.name)?.trim() ?? '';
        const entry = resolveDeferred(requested);
        if (!entry) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: `Deferred tool not found: ${requested}` }],
            },
          };
        }
        targetName = entry.name;
        targetArgs = parseArgumentsRecord(normalized.arguments);
      }

      const callId = id !== undefined ? String(id) : randomUUID();
      const outcome = await invokeBoundTool(callId, targetName, targetArgs);
      if (!outcome.ok) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: formatBridgeErrorText(outcome.payload) }],
          },
        };
      }
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(outcome.result ?? null) }],
        },
      };
    }

    if (id !== undefined) {
      return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
    }
    return null;
  }

  activeTurn = {
    signal: initialTurn.signal,
    tools: initialTurn.tools,
    callTool: initialTurn.callTool.bind(initialTurn),
  };
  rebuildCatalog(initialTurn.tools);

  const progressKeepaliveMs =
    typeof options.progressKeepaliveMs === 'number' && Number.isFinite(options.progressKeepaliveMs)
      ? Math.max(0, options.progressKeepaliveMs)
      : DEFAULT_PROGRESS_KEEPALIVE_MS;

  // Create and bind the HTTP server outside any ambient turn AsyncLocalStorage so
  // pooled warm sessions never attribute subsequent turns' MCP traffic to Turn 1.
  const server: Server = withoutLogContext(() =>
    createServer(async (request, response) => {
      response.setTimeout?.(0);
      let clientDisconnected = false;
      response.on('close', () => {
        if (!response.writableEnded) {
          clientDisconnected = true;
          bridgeLog.debug('ACP tool bridge client disconnected before response completed', {
            path: request.url?.split('?', 1)[0],
          });
        }
      });

      const pathname = request.url?.split('?', 1)[0];
      if (pathname !== '/mcp' && pathname !== '/tool') {
        response.writeHead(404).end();
        return;
      }
      if (!bearerAuthorized(request.headers.authorization, token)) {
        writeJson(response, 403, { error: 'MODEL_TOOL_DENIED' });
        return;
      }

      if (pathname === '/mcp') {
        if (request.method === 'DELETE') {
          response.writeHead(200).end();
          return;
        }
        if (request.method === 'GET') {
          // Streamable HTTP optional SSE channel is not required for stateless tool calls.
          response.writeHead(405, { allow: 'POST, DELETE' }).end();
          return;
        }
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST, DELETE' }).end();
          return;
        }
        let keepaliveTimer: NodeJS.Timeout | undefined;
        let upgradedToSse = false;
        const stopKeepalive = () => {
          if (keepaliveTimer) {
            clearInterval(keepaliveTimer);
            keepaliveTimer = undefined;
          }
        };
        response.on('close', stopKeepalive);
        try {
          const body = await readJsonBody(request);
          const acceptHeader = String(request.headers.accept ?? '').toLowerCase();
          const paramsObj = record(body.params);
          const metaObj = record(paramsObj._meta);
          const progressToken =
            typeof metaObj.progressToken === 'string' || typeof metaObj.progressToken === 'number'
              ? metaObj.progressToken
              : undefined;
          const canStreamProgress =
            progressKeepaliveMs > 0 &&
            str(body.method) === 'tools/call' &&
            acceptHeader.includes('text/event-stream') &&
            progressToken !== undefined;
          if (canStreamProgress) {
            let progressTick = 0;
            keepaliveTimer = setInterval(() => {
              if (clientDisconnected || response.writableEnded) {
                stopKeepalive();
                return;
              }
              if (!upgradedToSse) {
                upgradedToSse = true;
                response.writeHead(200, {
                  'content-type': 'text/event-stream',
                  'cache-control': 'no-cache',
                  connection: 'keep-alive',
                });
              }
              progressTick += 1;
              const notification = {
                jsonrpc: '2.0',
                method: 'notifications/progress',
                params: {
                  progressToken,
                  progress: progressTick,
                  message: 'Waiting for tool execution...',
                },
              };
              response.write(`data: ${JSON.stringify(notification)}\n\n`);
            }, progressKeepaliveMs);
            keepaliveTimer.unref?.();
          }

          const reply = await handleMcpRpc(body);
          stopKeepalive();
          if (clientDisconnected || response.writableEnded) return;
          if (reply === null) {
            if (upgradedToSse) response.end();
            else response.writeHead(202).end();
            return;
          }
          if (upgradedToSse) {
            response.write(`data: ${JSON.stringify(reply)}\n\n`);
            response.end();
            return;
          }
          writeJson(response, 200, reply);
        } catch (error) {
          stopKeepalive();
          if (clientDisconnected || response.writableEnded) return;
          const status = error instanceof HostError && error.code === 'INVALID_TOOL_INPUT' ? 413 : 400;
          const errPayload = {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: error instanceof Error ? error.message : 'Parse error' },
          };
          if (upgradedToSse) {
            response.write(`data: ${JSON.stringify(errPayload)}\n\n`);
            response.end();
            return;
          }
          writeJson(response, status, errPayload);
        } finally {
          stopKeepalive();
        }
        return;
      }

      // Legacy `/tool` endpoint used by stdio proxy scripts.
      if (request.method !== 'POST') {
        response.writeHead(405, { allow: 'POST' }).end();
        return;
      }
      try {
        const payload = await readJsonBody(request);
        const callId = str(payload.callId) ?? randomUUID();
        const outcome = await invokeBoundTool(callId, str(payload.name), record(payload.input));
        if (clientDisconnected || response.writableEnded) return;
        if (!outcome.ok) {
          writeJson(response, outcome.status, outcome.payload);
          return;
        }
        writeJson(response, 200, { result: outcome.result });
      } catch (error) {
        if (clientDisconnected || response.writableEnded) return;
        const status = error instanceof HostError && error.code === 'INVALID_TOOL_INPUT' ? 413 : 403;
        const code = error instanceof HostError ? error.code : 'MODEL_TOOL_DENIED';
        writeJson(response, status, formatToolErrorPayload(error, code));
      }
    }),
  );

  // Disable Node's default 300s request/headers timeout so human-in-the-loop approvals
  // (24h TTL) and long-running sub-delegations never disconnect mid-wait.
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.keepAliveTimeout = 95_000;

  await withoutLogContext(
    () =>
      new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      }),
  );

  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new HostError('MODEL_RUNTIME_FAILED');
  }

  const mcpUrl = `http://127.0.0.1:${address.port}/mcp`;
  const toolUrl = `http://127.0.0.1:${address.port}/tool`;

  async function ensureStdioScript(dir: string): Promise<string> {
    if (cachedScriptPath) return cachedScriptPath;
    const configPath = join(dir, 'tidehand-mcp-bridge-config.json');
    const scriptPath = join(dir, 'tidehand-mcp-bridge.mjs');
    const bridgeConfig = {
      endpoint: toolUrl,
      token,
      describeToolName: 'tool_describe',
      runToolName: 'tool_call',
      legacyDescribeToolName: DESCRIBE_TOOL_NAME,
      legacyRunToolName: RUN_TOOL_NAME,
      ...(usesCanonicalDiscovery
        ? {
            canonicalSearchToolName: originalToExposed.get('tool_search'),
            canonicalDescribeToolName: originalToExposed.get('tool_describe'),
            canonicalCallToolName: originalToExposed.get('tool_call'),
          }
        : {}),
      eager,
      deferred,
    };
    await Promise.all([
      writeFile(configPath, JSON.stringify(bridgeConfig), { mode: 0o600 }),
      writeFile(scriptPath, loadModelShim('stdio-mcp-bridge.mjs'), { mode: 0o600 }),
    ]);
    cachedScriptPath = scriptPath;
    return scriptPath;
  }

  return {
    mcpUrl,
    toolUrl,
    token,
    get exposedNames() {
      return exposedNames;
    },
    exposedNameFor: (originalName: string) => originalToExposed.get(originalName),
    get eagerCount() {
      return eager.length;
    },
    get deferredCount() {
      return deferred.length;
    },
    hasBeenListed: () => lastListedAt !== undefined,
    listedAt: () => lastListedAt,
    bindTurn(turn: ActiveToolTurn) {
      activeTurn = turn;
      rebuildCatalog(turn.tools);
    },
    unbindTurn() {
      activeTurn = undefined;
    },
    consumeBackfillResult(toolName: string) {
      const now = Date.now();
      for (let i = backfillBucket.length - 1; i >= 0; i--) {
        if (now - backfillBucket[i].recordedAt > BACKFILL_TTL_MS) {
          backfillBucket.splice(i, 1);
        }
      }
      const matchIndex = backfillBucket.findIndex(
        (entry) =>
          entry.toolName === toolName ||
          toolName.endsWith(`__${entry.toolName}`) ||
          toolName === `mcp_tidehand_${entry.toolName}` ||
          toolName === `tidehand:${entry.toolName}`,
      );
      if (matchIndex === -1) return undefined;
      return backfillBucket.splice(matchIndex, 1)[0];
    },
    async toAcpMcpServers(supportsHttp: boolean, dir: string): Promise<AcpMcpServerSpec[]> {
      if (exposedNames.size === 0) return [];
      if (supportsHttp) {
        return [
          {
            type: 'http',
            name: 'tidehand',
            url: mcpUrl,
            headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
          },
        ];
      }
      const [node, scriptPath] = await Promise.all([executablePath(undefined, 'node'), ensureStdioScript(dir)]);
      const bridgePath = mergePathEnv([dirname(node), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']);
      return [
        {
          name: 'tidehand',
          command: node,
          args: [scriptPath],
          env: [{ name: 'PATH', value: bridgePath }],
        },
      ];
    },
    ensureStdioScript,
    getServerTimeouts: () => ({
      requestTimeout: server.requestTimeout,
      headersTimeout: server.headersTimeout,
      keepAliveTimeout: server.keepAliveTimeout,
    }),
    close() {
      activeTurn = undefined;
      server.close();
      server.closeAllConnections?.();
    },
  };
}
