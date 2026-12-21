import { extname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { HostError, type Data, type Item, type Run, type Runs, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { searchEffectiveBotMemories } from '../domains/memory-retrieval';
import { countActiveOutboundMcpRuns } from '../storage/indexed-queries';
import { queryPrincipalUsage } from '../usage/ledger';
import type { OutboundMcpGrantRecord, OutboundMcpScope } from './types';

export interface OutboundMcpToolSpec {
  name: string;
  requiredScopes: readonly OutboundMcpScope[];
  description: string;
  annotations: { readOnlyHint?: boolean; openWorldHint?: boolean; destructiveHint?: boolean };
  inputSchema: Record<string, unknown>;
}

const listBotsSchema = z.strictObject({});
const askBotSchema = z.strictObject({
  botId: z.string().trim().min(1).max(180),
  prompt: z.string().trim().min(1).max(32_000),
  requestId: z.string().trim().min(1).max(160).optional(),
  sessionKey: z.string().trim().min(1).max(120).optional(),
  wait: z.boolean().optional(),
  timeoutMs: z.number().int().min(1_000).max(120_000).optional(),
});
const getRunStatusSchema = z.strictObject({
  runId: z.string().trim().min(1).max(180),
});
const searchBotMemorySchema = z.strictObject({
  botId: z.string().trim().min(1).max(180),
  query: z.string().trim().min(1).max(200),
  limit: z.number().int().min(1).max(10).optional(),
});
const listProjectsSchema = z.strictObject({});
const searchProjectSchema = z.strictObject({
  projectId: z.string().trim().min(1).max(180),
  query: z.string().trim().min(1).max(200),
  kinds: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
  limit: z.number().int().min(1).max(30).optional(),
});
const listFlowsSchema = z.strictObject({});
const runFlowSchema = z.strictObject({
  flowId: z.string().trim().min(1).max(180),
  input: z.record(z.string(), z.unknown()).optional(),
  requestId: z.string().trim().min(1).max(160).optional(),
  wait: z.boolean().optional(),
  timeoutMs: z.number().int().min(1_000).max(120_000).optional(),
});

export const OUTBOUND_MCP_TOOL_SPECS: readonly OutboundMcpToolSpec[] = [
  {
    name: 'list_bots',
    requiredScopes: ['bots:read'],
    description: 'List authorized, non-archived TideHand BOTs.',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'ask_bot',
    requiredScopes: ['bots:ask'],
    description: 'Send a prompt to an authorized TideHand BOT in an isolated MCP session.',
    annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        botId: { type: 'string' },
        prompt: { type: 'string' },
        requestId: { type: 'string' },
        sessionKey: { type: 'string' },
        wait: { type: 'boolean' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 120000 },
      },
      required: ['botId', 'prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_run_status',
    requiredScopes: ['bots:read', 'bots:ask', 'flows:run'],
    description: 'Inspect status and redacted output of a run launched by this MCP grant.',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: { runId: { type: 'string' } },
      required: ['runId'],
      additionalProperties: false,
    },
  },
  {
    name: 'search_bot_memory',
    requiredScopes: ['memory:read'],
    description: 'Search active memories belonging to an authorized TideHand BOT.',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        botId: { type: 'string' },
        query: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 10 },
      },
      required: ['botId', 'query'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_projects',
    requiredScopes: ['projects:read'],
    description: 'List authorized TideHand Projects (without exposing local host filesystem paths).',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'search_project',
    requiredScopes: ['projects:read'],
    description: 'Search indexed files inside an authorized TideHand Project, honoring excludedSubdirs.',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        query: { type: 'string' },
        kinds: { type: 'array', items: { type: 'string' } },
        limit: { type: 'integer', minimum: 1, maximum: 30 },
      },
      required: ['projectId', 'query'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_flows',
    requiredScopes: ['flows:read'],
    description: 'List authorized, non-archived TideHand Flows and their input schemas.',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'run_flow',
    requiredScopes: ['flows:run'],
    description: 'Execute an authorized TideHand Flow with optional wait and requestId idempotency.',
    annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        flowId: { type: 'string' },
        input: { type: 'object' },
        requestId: { type: 'string' },
        wait: { type: 'boolean' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 120000 },
      },
      required: ['flowId'],
      additionalProperties: false,
    },
  },
];

export function grantHasToolAccess(grant: OutboundMcpGrantRecord, spec: OutboundMcpToolSpec): boolean {
  return spec.requiredScopes.some((scope) => grant.scopes.includes(scope));
}

export function listToolsForGrant(grant: OutboundMcpGrantRecord): OutboundMcpToolSpec[] {
  return OUTBOUND_MCP_TOOL_SPECS.filter((spec) => grantHasToolAccess(grant, spec));
}

export interface OutboundMcpServerHooks {
  submitBotMessage(params: {
    botId: string;
    sessionKey: string;
    sessionTitle: string;
    requestId: string;
    text: string;
    origin: Data;
  }): { runId: string; sessionId: string; messageId: string };
  startFlow(input: Data, origin: Data): { runId: string };
  searchProject?(params: {
    projectId: string;
    query: string;
    kinds?: string[];
    limit: number;
    excludedSubdirs?: string[];
  }): Array<{ relPath: string; title?: string; snippet?: string; kind?: string }>;
  maskText?(input: string): string;
  onChange?(): void;
}

const ACTIVE_RUN_STATUSES = new Set([
  'queued',
  'preparing',
  'dispatching',
  'running',
  'waiting_input',
  'waiting_approval',
  'cancelling',
]);

function isTerminalStatus(status: string): boolean {
  return !ACTIVE_RUN_STATUSES.has(status);
}

function isBotAuthorized(grant: OutboundMcpGrantRecord, botId: string): boolean {
  return grant.allBots || grant.botIds.includes(botId);
}

function isProjectAuthorized(grant: OutboundMcpGrantRecord, projectId: string): boolean {
  return grant.allProjects || grant.projectIds.includes(projectId);
}

function isFlowAuthorized(grant: OutboundMcpGrantRecord, flowId: string): boolean {
  return grant.allFlows || grant.flowIds.includes(flowId);
}

function countActiveGrantRuns(store: Store, grantId: string): number {
  return countActiveOutboundMcpRuns(store, grantId);
}

function assertGrantQuotaWithinBounds(store: Store, grant: OutboundMcpGrantRecord): void {
  if (grant.dailyTokenLimit === undefined && grant.monthlyUsdCap === undefined) return;
  const db = (store as Store & { readonly db?: DatabaseSync }).db;
  if (!db) return;
  const principalId = `outbound_mcp:${grant.id}`;
  const usage = queryPrincipalUsage(db, principalId);
  if (grant.dailyTokenLimit !== undefined && usage.dailyTokens >= grant.dailyTokenLimit) {
    throw new HostError('QUOTA_EXCEEDED', {
      quota: 'dailyTokenLimit',
      used: usage.dailyTokens,
      limit: grant.dailyTokenLimit,
    });
  }
  if (grant.monthlyUsdCap !== undefined && usage.monthlyUsd >= grant.monthlyUsdCap) {
    throw new HostError('QUOTA_EXCEEDED', {
      quota: 'monthlyUsdCap',
      used: usage.monthlyUsd,
      limit: grant.monthlyUsdCap,
    });
  }
}

function isExcludedRelPath(relPath: string, excludedSubdirs: readonly string[] | undefined): boolean {
  if (!excludedSubdirs || excludedSubdirs.length === 0) return false;
  const clean = relPath.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  for (const raw of excludedSubdirs) {
    const sub = raw.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '').toLowerCase();
    if (!sub) continue;
    if (clean === sub || clean.startsWith(`${sub}/`)) return true;
  }
  return false;
}

function inferProjectFileKindFromPath(relPath: string): string {
  const ext = extname(relPath).toLowerCase();
  if (ext === '.md' || ext === '.markdown' || ext === '.txt') return 'md';
  if (ext === '.pdf') return 'pdf';
  if (ext === '.csv' || ext === '.tsv' || ext === '.xlsx' || ext === '.xls') return 'sheet';
  if (
    ext === '.png' ||
    ext === '.jpg' ||
    ext === '.jpeg' ||
    ext === '.webp' ||
    ext === '.gif' ||
    ext === '.mp4' ||
    ext === '.mp3' ||
    ext === '.wav' ||
    ext === '.m4a'
  ) {
    return 'media';
  }
  return 'code';
}

function normalizeSearchKindAlias(raw: string): string {
  const k = raw.trim().toLowerCase();
  if (k === 'markdown') return 'md';
  if (k === 'spreadsheet') return 'sheet';
  if (k === 'image' || k === 'audio' || k === 'video') return 'media';
  return k;
}

function matchesRequestedKinds(hit: { relPath: string; kind?: string }, kinds: readonly string[] | undefined): boolean {
  if (!kinds || kinds.length === 0) return true;
  const normalized = new Set(kinds.map(normalizeSearchKindAlias).filter(Boolean));
  if (normalized.size === 0 || normalized.has('all')) return true;
  const effectiveKind = normalizeSearchKindAlias(hit.kind ?? inferProjectFileKindFromPath(hit.relPath));
  return normalized.has(effectiveKind);
}

async function waitForRunCompletion(params: {
  runs: Runs;
  runId: string;
  timeoutMs: number;
  signal: AbortSignal;
  onProgress?: (progress: { message: string }) => void;
}): Promise<{ run: Run | undefined; timedOut: boolean }> {
  const deadline = Date.now() + params.timeoutMs;
  let lastProgressAt = Date.now();
  while (!params.signal.aborted) {
    const current = params.runs.get(params.runId);
    if (!current || isTerminalStatus(current.status)) {
      return { run: current, timedOut: false };
    }
    const nowMs = Date.now();
    if (nowMs >= deadline) {
      return { run: current, timedOut: true };
    }
    if (params.onProgress && nowMs - lastProgressAt >= 15_000) {
      lastProgressAt = nowMs;
      params.onProgress({ message: `Run ${params.runId} status: ${current.status}` });
    }
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, Math.min(250, Math.max(10, deadline - Date.now())));
      t.unref?.();
      params.signal.addEventListener(
        'abort',
        () => {
          clearTimeout(t);
          resolve();
        },
        { once: true },
      );
    });
  }
  return { run: params.runs.get(params.runId), timedOut: true };
}

function sanitizeRunOutput(run: Run, mask: (s: string) => string): Data {
  return {
    runId: run.id,
    status: run.status,
    text: mask(run.text ?? ''),
    ...(run.error ? { error: mask(run.error) } : {}),
    createdAt: run.createdAt,
    ...(run.endedAt ? { endedAt: run.endedAt } : {}),
  };
}

export async function executeOutboundMcpTool(params: {
  store: Store;
  runs: Runs;
  hooks: OutboundMcpServerHooks;
  grant: OutboundMcpGrantRecord;
  toolName: string;
  rawArgs: unknown;
  signal: AbortSignal;
  onProgress?: (progress: { message: string }) => void;
}): Promise<Data> {
  const { store, runs, hooks, grant, toolName, rawArgs, signal, onProgress } = params;
  const spec = OUTBOUND_MCP_TOOL_SPECS.find((item) => item.name === toolName);
  if (!spec) {
    throw new HostError('TOOL_NOT_FOUND', { toolName });
  }
  if (!grantHasToolAccess(grant, spec)) {
    throw new HostError('FORBIDDEN_SCOPE', { toolName, requiredScopes: spec.requiredScopes });
  }

  const mask = (s: string) => (hooks.maskText ? hooks.maskText(s) : s);
  const argsObj = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};

  if (toolName === 'list_bots') {
    listBotsSchema.parse(argsObj);
    const bots = store
      .list<Item & { name?: string; role?: string; archived?: boolean; updatedAt?: number; permissionPolicy?: string }>(
        STORE_TABLES.bots,
      )
      .filter((b) => b.archived !== true && isBotAuthorized(grant, b.id))
      .map((b) => ({
        id: b.id,
        name: b.name ?? b.id,
        role: mask(typeof b.role === 'string' ? b.role : ''),
        updatedAt: b.updatedAt ?? 0,
        permissionTier: b.permissionPolicy ?? 'workspace_auto',
      }));
    return { bots };
  }

  if (toolName === 'ask_bot') {
    const parsed = askBotSchema.parse(argsObj);
    if (!isBotAuthorized(grant, parsed.botId)) {
      throw new HostError('FORBIDDEN', { botId: parsed.botId });
    }
    const bot = store.get<Item & { name?: string; archived?: boolean }>(STORE_TABLES.bots, parsed.botId);
    if (!bot || bot.archived === true) throw new HostError('NOT_FOUND', { botId: parsed.botId });

    const reqId = `mcp:${grant.id}:${parsed.requestId ?? `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`}`;
    const existingReq = store.get<Item & { runId?: string }>(STORE_TABLES.run_requests, reqId);
    if (!existingReq) {
      assertGrantQuotaWithinBounds(store, grant);
      if (countActiveGrantRuns(store, grant.id) >= grant.maxConcurrentRuns) {
        throw new HostError('CONCURRENCY_LIMIT', { maxConcurrentRuns: grant.maxConcurrentRuns });
      }
    }

    const sessionKey = `mcp:${grant.id}:${parsed.sessionKey ?? 'default'}`;
    const submitted = hooks.submitBotMessage({
      botId: parsed.botId,
      sessionKey,
      sessionTitle: `MCP · ${grant.name}`,
      requestId: reqId,
      text: parsed.prompt,
      origin: {
        kind: 'outbound_mcp',
        principalId: `outbound_mcp:${grant.id}`,
        grantId: grant.id,
        grantName: grant.name,
        allowMemoryRead: grant.scopes.includes('memory:read'),
        unattended: true,
        disableScheduleCreate: true,
        disableExternalChannels: true,
        disableComputerUse: true,
      },
    });

    if (parsed.wait !== true) {
      return { runId: submitted.runId, sessionId: submitted.sessionId, status: 'queued' };
    }
    const awaited = await waitForRunCompletion({
      runs,
      runId: submitted.runId,
      timeoutMs: parsed.timeoutMs ?? 60_000,
      signal,
      onProgress,
    });
    if (!awaited.run) return { runId: submitted.runId, status: 'unknown', timedOut: awaited.timedOut };
    return {
      ...sanitizeRunOutput(awaited.run, mask),
      sessionId: submitted.sessionId,
      ...(awaited.timedOut ? { timedOut: true } : {}),
    };
  }

  if (toolName === 'get_run_status') {
    const parsed = getRunStatusSchema.parse(argsObj);
    const run = runs.get(parsed.runId);
    if (!run || run.request.origin?.kind !== 'outbound_mcp' || run.request.origin?.grantId !== grant.id) {
      throw new HostError('NOT_FOUND', { runId: parsed.runId });
    }
    return sanitizeRunOutput(run, mask);
  }

  if (toolName === 'search_bot_memory') {
    const parsed = searchBotMemorySchema.parse(argsObj);
    if (!isBotAuthorized(grant, parsed.botId)) {
      throw new HostError('FORBIDDEN', { botId: parsed.botId });
    }
    const limit = parsed.limit ?? 8;
    const { memories: effective } = searchEffectiveBotMemories(store, Date.now(), parsed.botId, parsed.query, limit);

    const results: Array<{ id: string; text: string; updatedAt: number }> = [];
    let bytes = 0;
    for (const mem of effective) {
      if (results.length >= limit) break;
      const safeText = mask(String(mem.text ?? '')).slice(0, 1200);
      const nextBytes = Buffer.byteLength(safeText, 'utf8');
      if (bytes + nextBytes > 8_192 && results.length > 0) break;
      bytes += nextBytes;
      results.push({ id: mem.id, text: safeText, updatedAt: mem.updatedAt ?? 0 });
    }
    return { botId: parsed.botId, memories: results };
  }

  if (toolName === 'list_projects') {
    listProjectsSchema.parse(argsObj);
    const projects = store
      .list<Item & { name?: string; description?: string; archived?: boolean; updatedAt?: number }>(
        STORE_TABLES.projects,
      )
      .filter((p) => p.archived !== true && isProjectAuthorized(grant, p.id))
      .map((p) => ({
        id: p.id,
        name: p.name ?? p.id,
        ...(typeof p.description === 'string' && p.description ? { description: mask(p.description) } : {}),
        updatedAt: p.updatedAt ?? 0,
      }));
    return { projects };
  }

  if (toolName === 'search_project') {
    const parsed = searchProjectSchema.parse(argsObj);
    if (!isProjectAuthorized(grant, parsed.projectId)) {
      throw new HostError('FORBIDDEN', { projectId: parsed.projectId });
    }
    const project = store.get<Item & { archived?: boolean; excludedSubdirs?: string[] }>(
      STORE_TABLES.projects,
      parsed.projectId,
    );
    if (!project || project.archived === true) throw new HostError('NOT_FOUND', { projectId: parsed.projectId });

    const excluded = [
      ...(Array.isArray(project.excludedSubdirs) ? project.excludedSubdirs : []),
      ...(grant.projectExcludedSubdirs[parsed.projectId] ?? []),
    ];
    const limit = parsed.limit ?? 15;
    const fetchLimit = Math.min(200, Math.max(limit * 4, 60));
    let rawHits: Array<{ relPath: string; title?: string; snippet?: string; kind?: string }> = [];
    if (hooks.searchProject) {
      rawHits = hooks.searchProject({
        projectId: parsed.projectId,
        query: parsed.query,
        kinds: parsed.kinds,
        limit: fetchLimit,
        excludedSubdirs: excluded,
      });
    } else if (typeof store.searchProjectFilesFts === 'function') {
      rawHits = store
        .searchProjectFilesFts({ projectId: parsed.projectId, query: parsed.query, limit: fetchLimit })
        .map((h) => ({ relPath: h.relPath, title: h.title, snippet: h.snippet }));
    }

    const hits = rawHits
      .filter((h) => !isExcludedRelPath(h.relPath, excluded) && matchesRequestedKinds(h, parsed.kinds))
      .slice(0, limit)
      .map((h) => ({
        relPath: h.relPath,
        ...(h.title ? { title: mask(h.title) } : {}),
        ...(h.snippet ? { snippet: mask(h.snippet) } : {}),
        ...(h.kind ? { kind: h.kind } : {}),
      }));
    return { projectId: parsed.projectId, hits };
  }

  if (toolName === 'list_flows') {
    listFlowsSchema.parse(argsObj);
    const flows = store
      .list<
        Item & {
          name?: string;
          goal?: string;
          archived?: boolean;
          updatedAt?: number;
          definition?: { name?: string; goal?: string; inputFields?: unknown[] };
        }
      >(STORE_TABLES.flows)
      .filter((f) => f.archived !== true && isFlowAuthorized(grant, f.id))
      .map((f) => ({
        id: f.id,
        name: f.definition?.name ?? f.name ?? f.id,
        goal: mask(String(f.definition?.goal ?? f.goal ?? '')),
        inputFields: Array.isArray(f.definition?.inputFields) ? f.definition.inputFields : [],
        updatedAt: f.updatedAt ?? 0,
      }));
    return { flows };
  }

  if (toolName === 'run_flow') {
    const parsed = runFlowSchema.parse(argsObj);
    if (!isFlowAuthorized(grant, parsed.flowId)) {
      throw new HostError('FORBIDDEN', { flowId: parsed.flowId });
    }
    const flow = store.get<Item & { archived?: boolean }>(STORE_TABLES.flows, parsed.flowId);
    if (!flow || flow.archived === true) throw new HostError('NOT_FOUND', { flowId: parsed.flowId });

    const reqId = `mcp:${grant.id}:${parsed.requestId ?? `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`}`;
    const existingReq = store.get<Item & { runId?: string }>(STORE_TABLES.run_requests, reqId);
    if (!existingReq) {
      assertGrantQuotaWithinBounds(store, grant);
      if (countActiveGrantRuns(store, grant.id) >= grant.maxConcurrentRuns) {
        throw new HostError('CONCURRENCY_LIMIT', { maxConcurrentRuns: grant.maxConcurrentRuns });
      }
    }

    const started = hooks.startFlow(
      {
        flowId: parsed.flowId,
        input: parsed.input ?? {},
        requestId: reqId,
      },
      {
        kind: 'outbound_mcp',
        principalId: `outbound_mcp:${grant.id}`,
        grantId: grant.id,
        grantName: grant.name,
        allowMemoryRead: grant.scopes.includes('memory:read'),
        unattended: true,
        disableScheduleCreate: true,
        disableExternalChannels: true,
        disableComputerUse: true,
      },
    );

    if (parsed.wait !== true) {
      return { runId: started.runId, status: 'queued' };
    }
    const awaited = await waitForRunCompletion({
      runs,
      runId: started.runId,
      timeoutMs: parsed.timeoutMs ?? 60_000,
      signal,
      onProgress,
    });
    if (!awaited.run) return { runId: started.runId, status: 'unknown', timedOut: awaited.timedOut };
    return {
      ...sanitizeRunOutput(awaited.run, mask),
      ...(awaited.timedOut ? { timedOut: true } : {}),
    };
  }

  throw new HostError('TOOL_NOT_FOUND', { toolName });
}
