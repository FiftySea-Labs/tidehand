import type { TrackProcess } from '../runtime/process-registry';
import { realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute } from 'node:path';
import { APP_CATALOG, type McpAuthKind, type McpTransportKind } from '../../shared/app-catalog';
import {
  HostError,
  type Data,
  type Handlers,
  type Item,
  type Store,
  type ToolAnnotations,
  type ToolDefinition,
} from '../../shared/host';
import { buildModelProxyEnv } from '../models/proxy-env';
import { redactText } from '../diagnostics/redact';
import { bool, digest, id, object, optionalText, sortByCodeUnit, text, version } from './common';
import { HttpMcpConnection, normalizeRemoteMcpUrl, sanitizeUrlForLog, type McpTransport } from './mcp-http';
import type { DnsLookupFn } from './net-guard';
import {
  discoverLocalCliMcpConfigs,
  exportMcpServersRedactedJson,
  parseMcpImportJson,
  type ExistingMcpSummary,
  type McpImportSource,
  type ParsedMcpImportEntry,
} from './mcp-import';
import { createAuthorizedMcpFetch, McpOAuthManager, type AuthorizedMcpTarget } from './mcp-oauth';
import { buildTrustedRuntimePath, probeLocalRuntimes, resolveExecutableBinary } from './mcp-runtime';
import {
  classifyMcpToolDrift,
  clearMcpToolRiskEscalationFlag,
  collectSortedReadyMcpTools,
  fingerprintMcpTools,
  isMcpToolDefinitionReviewRequired,
  mergeReconciledMcpTools,
  normalizeToolDescription,
  normalizeToolInputSchema,
  summarizeMcpToolDrift,
  validateToolArguments,
  type McpToolDriftReason,
  type McpToolDriftSummary,
  type McpToolReviewedSnapshot,
  type ReconcilableMcpTool,
} from './mcp-schema';
import { createStdioPool } from './mcp-stdio-pool';
import { StdioConnection } from './stdio';
import { STORE_TABLES } from '../../shared/store-tables';

export type { McpToolDriftReason, McpToolDriftSummary };

export type McpToolEntry = ToolDefinition & {
  qualifiedName: string;
  schemaDigest: string;
  outputSchema?: Data;
  uiResourceUri?: string;
  riskEscalated?: boolean;
  driftReasons?: McpToolDriftReason[];
  reviewedSchemaDigest?: string;
  lastReviewedSnapshot?: McpToolReviewedSnapshot;
};

export type McpProgressiveDiscoveryMode = 'auto' | 'always' | 'never';

export type McpServerRecord = Item & {
  version: number;
  name: string;
  transport: McpTransportKind;
  catalogId?: string;
  accountLabel?: string;
  // Stdio transport fields
  command: string;
  commandFingerprint: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  secretNames: string[];
  // HTTP transport fields
  url?: string;
  accountKey?: string;
  authKind?: McpAuthKind;
  headers?: Record<string, string>;
  secretHeaderNames?: string[];
  oauthClientId?: string;
  oauthStatus?: 'none' | 'pending' | 'signed_in' | 'expired' | 'error';
  oauthExpiresAt?: number;
  oauthLastError?: string;
  oauthRef?: string;
  mcpAuthRequired?: {
    serverId: string;
    serverName: string;
    code: 'MCP_AUTH_REQUIRED' | 'MCP_AUTH_EXPIRED';
    detectedAt: number;
    runId?: string;
  };
  // Shared metadata
  enabled: boolean;
  status: string;
  lastErrorDetail?: string;
  tools: McpToolEntry[];
  disabledTools?: string[];
  progressiveDiscovery?: McpProgressiveDiscoveryMode;
  trustReadOnlyHint?: boolean;
  protocol?: string;
  updatedAt: number;
  environmentIdentity: string;
  secretRef?: string;
};

export type DomainSecrets = {
  get(id: string): Promise<string | undefined>;
  set(id: string, value: string): Promise<void>;
  remove(id: string): Promise<void>;
};

const REQUESTED_PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
const ACCEPTED_PROTOCOLS = new Set<string>(['2026-07-28', ...REQUESTED_PROTOCOLS]);
const MAX_TOOL_PAGES = 50;
const MAX_TOOL_COUNT = 500;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function inspectDirectory(value: string) {
  if (!isAbsolute(value)) throw new HostError('INVALID_FIELD', { field: 'cwd' });
  try {
    const resolved = realpathSync(value);
    if (statSync(resolved).isDirectory()) return resolved;
  } catch {
    /* Return the same error for inaccessible paths. */
  }
  throw new HostError('MCP_CWD_INVALID');
}

function environment(value: unknown, secret: boolean) {
  if (value === undefined) return {};
  const entries = Object.entries(object(value, secret ? 'secretEnv' : 'env'));
  if (entries.length > 24) throw new HostError('MCP_ENV_LIMIT');
  for (const [name, item] of entries) {
    if (
      !/^[A-Z_][A-Z_0-9]{0,63}$/.test(name) ||
      /^(?:PATH|HOME|PWD|ENV|BASH_ENV|NODE_OPTIONS|ELECTRON_.*|DYLD_.*|LD_.*|XDG_.*)$/.test(name) ||
      typeof item !== 'string' ||
      item.length > 16_000 ||
      item.includes('\0')
    )
      throw new HostError('MCP_ENV_INVALID');
    if (!secret && /TOKEN|KEY|PASS|AUTH|SECRET/i.test(name)) throw new HostError('MCP_SECRET_FIELD_REQUIRED');
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

function parseHeaders(value: unknown, secret: boolean) {
  if (value === undefined) return {};
  const entries = Object.entries(object(value, secret ? 'secretHeaders' : 'headers'));
  if (entries.length > 24) throw new HostError('MCP_HEADER_LIMIT');
  for (const [name, item] of entries) {
    if (
      !HEADER_NAME_RE.test(name) ||
      name.length > 80 ||
      typeof item !== 'string' ||
      item.length > 16_000 ||
      /[\r\n\0]/.test(item)
    ) {
      throw new HostError('MCP_HEADER_INVALID');
    }
    const lower = name.toLowerCase();
    if (lower === 'host' || lower === 'content-length' || lower === 'transfer-encoding') {
      throw new HostError('MCP_HEADER_INVALID');
    }
    if (!secret && /authorization|token|key|secret|cookie|password/i.test(name)) {
      throw new HostError('MCP_SECRET_FIELD_REQUIRED');
    }
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

function parseArguments(value: unknown) {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.length > 60 ||
    value.some((part) => typeof part !== 'string' || part.length > 8192 || part.includes('\0'))
  )
    throw new HostError('INVALID_FIELD', { field: 'args' });
  return value as string[];
}

function parseRemovedSecretKeys(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.length > 24 ||
    value.some((item) => typeof item !== 'string' || !item.trim() || item.length > 120 || /[\r\n\0]/.test(item))
  ) {
    throw new HostError('INVALID_FIELD', { field });
  }
  return value.map((item) => item.trim());
}

function mergeSecretEntries(
  existing: Record<string, string>,
  supplied: Record<string, string>,
  removedKeys: readonly string[],
  caseInsensitive: boolean,
): Record<string, string> {
  const next: Record<string, string> = { ...existing };
  const deleteKey = (target: string) => {
    if (!caseInsensitive) {
      delete next[target];
      return;
    }
    const lower = target.toLowerCase();
    for (const key of Object.keys(next)) {
      if (key.toLowerCase() === lower) delete next[key];
    }
  };
  for (const key of removedKeys) deleteKey(key);
  for (const [key, value] of Object.entries(supplied)) {
    deleteKey(key);
    next[key] = value;
  }
  return next;
}

function sanitizeDiagnosticDetails(details: Data | undefined): Data | undefined {
  if (!details) return undefined;
  const safe: Data = {};
  for (const [key, value] of Object.entries(details)) {
    if (/auth|token|secret|password|cookie|key|wwwauthenticate/i.test(key)) continue;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      safe[key] = typeof value === 'string' ? value.slice(0, 240) : value;
    }
  }
  return Object.keys(safe).length ? safe : undefined;
}

function extractSanitizedErrorDetail(error: HostError): string | undefined {
  const details = error.details;
  if (!details) return undefined;
  const parts: string[] = [];
  if (typeof details.status === 'number') parts.push(`HTTP ${details.status}`);
  if (typeof details.rpcCode === 'number') parts.push(`RPC ${details.rpcCode}`);
  if (typeof details.rpcMessage === 'string' && details.rpcMessage.trim()) {
    parts.push(redactText(details.rpcMessage.trim(), { maxLength: 240 }));
  } else if (typeof details.protocolMessage === 'string' && details.protocolMessage.trim()) {
    parts.push(redactText(details.protocolMessage.trim(), { maxLength: 240 }));
  } else if (typeof details.message === 'string' && details.message.trim()) {
    parts.push(redactText(details.message.trim(), { maxLength: 400 }));
  }
  if (Array.isArray(details.stderrTail) && details.stderrTail.length > 0 && !details.message) {
    const tail = details.stderrTail
      .filter((line): line is string => typeof line === 'string' && Boolean(line.trim()))
      .slice(-5)
      .join('\n');
    if (tail) parts.push(redactText(tail, { maxLength: 400 }));
  }
  if (typeof details.reason === 'string' && details.reason.trim() && parts.length === 0) {
    parts.push(details.reason.trim());
  }
  const combined = parts.join(' · ').trim();
  return combined ? combined.slice(0, 600) : undefined;
}

function logMcpDiagnostic(stage: string, server: McpServerRecord, error: unknown): void {
  const code = error instanceof HostError ? error.code : 'MCP_CONNECTION_FAILED';
  const details = error instanceof HostError ? sanitizeDiagnosticDetails(error.details) : undefined;
  const cause = !(error instanceof HostError) && error instanceof Error ? error.message.slice(0, 200) : undefined;
  console.warn('[mcp]', stage, {
    serverId: server.id,
    serverName: server.name,
    transport: server.transport,
    endpoint: server.transport === 'http' ? sanitizeUrlForLog(server.url) : server.command,
    code,
    ...(details ? { details } : {}),
    ...(cause ? { cause } : {}),
  });
}

async function initializeConnection(connection: McpTransport): Promise<{ protocol: string; capabilities: Data }> {
  let lastError: unknown;
  for (const candidate of REQUESTED_PROTOCOLS) {
    try {
      const hello = await connection.request('initialize', {
        protocolVersion: candidate,
        clientInfo: { name: 'tidehand', version: '0.1' },
        capabilities: {},
      });
      const protocol = hello.protocolVersion;
      if (typeof protocol !== 'string' || !ACCEPTED_PROTOCOLS.has(protocol)) {
        throw new HostError('MCP_PROTOCOL_UNSUPPORTED', {
          serverProtocol: typeof protocol === 'string' ? protocol.slice(0, 40) : typeof protocol,
        });
      }
      connection.setProtocolVersion?.(protocol);
      const capabilities =
        hello.capabilities && typeof hello.capabilities === 'object' && !Array.isArray(hello.capabilities)
          ? (hello.capabilities as Data)
          : {};
      await connection.notify('notifications/initialized');
      return { protocol, capabilities };
    } catch (error) {
      lastError = error;
      const shouldFallback =
        error instanceof HostError &&
        ((error.code === 'MCP_CONNECTION_FAILED' && error.details?.status === 400) ||
          (error.code === 'MCP_PROTOCOL_ERROR' && error.details?.rpcCode === -32602));
      if (!shouldFallback) throw error;
    }
  }
  throw lastError instanceof HostError ? lastError : new HostError('MCP_CONNECTION_FAILED');
}

function normalizeToolAnnotations(raw: unknown): ToolAnnotations | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Data;
  const out: ToolAnnotations = {};
  if (typeof obj.readOnlyHint === 'boolean') out.readOnlyHint = obj.readOnlyHint;
  if (typeof obj.destructiveHint === 'boolean') out.destructiveHint = obj.destructiveHint;
  if (typeof obj.idempotentHint === 'boolean') out.idempotentHint = obj.idempotentHint;
  if (typeof obj.openWorldHint === 'boolean') out.openWorldHint = obj.openWorldHint;
  return Object.keys(out).length > 0 ? out : undefined;
}

async function listServerTools(
  connection: McpTransport,
  serverId: string,
  hasToolsCapability: boolean,
  signal?: AbortSignal,
): Promise<McpToolEntry[]> {
  if (!hasToolsCapability) return [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const revision = connection.directoryVersion;
    const tools = new Map<string, McpToolEntry>();
    const seen = new Set<string>();
    let cursor: string | undefined;
    let restarted = false;
    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      const result = await connection.request('tools/list', cursor ? { cursor } : {}, undefined, signal);
      if (!Array.isArray(result.tools)) {
        throw new HostError('MCP_INVALID_FRAME', { method: 'tools/list', reason: 'tools_not_array' });
      }
      if (tools.size + result.tools.length > MAX_TOOL_COUNT) {
        throw new HostError('MCP_DIRECTORY_LIMIT', {
          count: tools.size + result.tools.length,
          maxTools: MAX_TOOL_COUNT,
        });
      }
      for (const data of result.tools) {
        const row = object(data, 'tool');
        const name = text(row.name, 'toolName', 256);
        if (tools.has(name)) throw new HostError('MCP_DUPLICATE_TOOL', { toolName: name });
        const inputSchema = normalizeToolInputSchema(row.inputSchema, name);
        const description = normalizeToolDescription(row.description);
        const annotations = normalizeToolAnnotations(row.annotations);
        const rawDescription =
          typeof row.description === 'string' && row.description.trim() ? row.description.trim() : undefined;
        const rawMeta = row._meta && typeof row._meta === 'object' ? (row._meta as Data) : undefined;
        const rawUi = rawMeta?.ui && typeof rawMeta.ui === 'object' ? (rawMeta.ui as Data) : undefined;
        const rawUri = typeof rawUi?.resourceUri === 'string' ? rawUi.resourceUri.trim() : undefined;
        const uiResourceUri = rawUri?.startsWith('ui://') && rawUri.length <= 2000 ? rawUri : undefined;
        const outputSchema =
          row.outputSchema && typeof row.outputSchema === 'object' && !Array.isArray(row.outputSchema)
            ? (row.outputSchema as Data)
            : undefined;
        tools.set(name, {
          name,
          description,
          inputSchema,
          ...(outputSchema ? { outputSchema } : {}),
          ...(annotations ? { annotations } : {}),
          ...(uiResourceUri ? { uiResourceUri } : {}),
          qualifiedName: 'mcp_' + digest([serverId, name]).slice(0, 32),
          schemaDigest: digest({
            inputSchema: row.inputSchema ?? inputSchema,
            description: rawDescription,
            annotations: row.annotations,
            outputSchema: row.outputSchema,
            uiResourceUri,
          }),
        });
      }
      cursor = optionalText(result.nextCursor, 'nextCursor', 2000);
      if (!cursor) {
        if (revision !== connection.directoryVersion && attempt === 0) {
          restarted = true;
          break;
        }
        return sortByCodeUnit([...tools.values()], (tool) => tool.name);
      }
      if (seen.has(cursor)) throw new HostError('MCP_INVALID_CURSOR');
      seen.add(cursor);
    }
    if (!restarted) {
      throw new HostError('MCP_DIRECTORY_LIMIT', { maxPages: MAX_TOOL_PAGES });
    }
  }
  throw new HostError('MCP_DIRECTORY_LIMIT', { maxPages: MAX_TOOL_PAGES });
}

async function discover(connection: McpTransport, serverId: string) {
  const { protocol, capabilities } = await initializeConnection(connection);
  const tools = await listServerTools(connection, serverId, Boolean(capabilities.tools));
  return { tools, protocol, hasToolsCapability: Boolean(capabilities.tools) };
}

function normalizeServerRow(row: McpServerRecord): McpServerRecord {
  const transport: McpTransportKind = row.transport === 'http' ? 'http' : 'stdio';
  return { ...row, transport };
}

const DEFAULT_STDIO_IDLE_MS = 120_000;
const DEFAULT_HTTP_DISCOVER_CACHE_MS = 5 * 60 * 1000;

interface CachedHttpDirectory {
  serverVersion: number;
  environmentIdentity: string;
  protocol: string;
  tools: McpToolEntry[];
  fetchedAt: number;
}

export interface CreateMcpOptions {
  fetchImpl?: typeof fetch;
  lookupImpl?: DnsLookupFn;
  oauthCallbackPort?: number;
  stdioIdleMs?: number;
  httpDiscoverCacheMs?: number;
}

export function createMcp(store: Store, secrets?: DomainSecrets, track?: TrackProcess, options?: CreateMcpOptions) {
  const table = 'mcp_servers';
  const connections = new Map<string, Set<McpTransport>>();
  const httpDiscoverCache = new Map<string, CachedHttpDirectory>();
  const serverRefreshLocks = new Map<string, Promise<void>>();
  const testingServerIds = new Set<string>();
  const stdioIdleMs = options?.stdioIdleMs ?? DEFAULT_STDIO_IDLE_MS;
  const httpDiscoverCacheMs = options?.httpDiscoverCacheMs ?? DEFAULT_HTTP_DISCOVER_CACHE_MS;
  const fetchImpl = options?.fetchImpl;

  // Automatically recover any legacy MCP servers persisted in `MCP_DIRECTORY_CHANGED`
  // or carrying stale per-tool `schemaReviewRequired` flags from earlier builds so users
  // never need to manually re-test connections after upgrading.
  for (const raw of store.list<McpServerRecord>(table)) {
    if (raw.status === 'removed') continue;
    const hasLegacyReviewFlags = raw.tools.some((entry) =>
      Boolean((entry as McpToolEntry & { schemaReviewRequired?: boolean }).schemaReviewRequired),
    );
    if (raw.status === 'MCP_DIRECTORY_CHANGED' || hasLegacyReviewFlags) {
      const cleanedTools = raw.tools.map((entry) => {
        const copy = { ...entry } as McpToolEntry & { schemaReviewRequired?: boolean };
        delete copy.schemaReviewRequired;
        return copy;
      });
      store.put<McpServerRecord>(table, {
        ...raw,
        status:
          raw.status === 'MCP_DIRECTORY_CHANGED' ? (cleanedTools.length > 0 ? 'ready' : 'configured') : raw.status,
        lastErrorDetail: raw.status === 'MCP_DIRECTORY_CHANGED' ? undefined : raw.lastErrorDetail,
        tools: cleanedTools,
        updatedAt: Date.now(),
      });
    }
  }

  function get(serverId: string): McpServerRecord {
    const raw = store.get<McpServerRecord>(table, serverId);
    if (!raw || raw.status === 'removed') throw new HostError('MCP_SERVER_NOT_FOUND');
    return normalizeServerRow(raw);
  }

  const oauth = new McpOAuthManager(
    secrets,
    (serverId, patch) => {
      const current = store.get<McpServerRecord>(table, serverId);
      if (!current || current.status === 'removed') return;
      const isSilentRefresh = current.oauthStatus === 'signed_in' && patch.oauthStatus === 'signed_in';
      const nowMs = Date.now();
      const nextStatus =
        patch.oauthStatus === 'expired'
          ? 'MCP_AUTH_EXPIRED'
          : patch.oauthStatus === 'signed_in' &&
              (current.status === 'MCP_AUTH_REQUIRED' || current.status === 'MCP_AUTH_EXPIRED')
            ? current.tools.length > 0
              ? 'ready'
              : 'configured'
            : current.status;
      const nextAuthRequired =
        patch.oauthStatus === 'signed_in' || patch.oauthStatus === 'none'
          ? undefined
          : patch.oauthStatus === 'expired'
            ? {
                serverId: current.id,
                serverName: current.name,
                code: 'MCP_AUTH_EXPIRED' as const,
                detectedAt: nowMs,
                ...(current.mcpAuthRequired?.runId ? { runId: current.mcpAuthRequired.runId } : {}),
              }
            : current.mcpAuthRequired;
      store.put<McpServerRecord>(table, {
        ...current,
        oauthStatus: patch.oauthStatus as McpServerRecord['oauthStatus'],
        oauthExpiresAt: patch.oauthExpiresAt,
        oauthLastError: patch.oauthLastError,
        ...(patch.oauthRef ? { oauthRef: patch.oauthRef } : {}),
        mcpAuthRequired: nextAuthRequired,
        status: nextStatus,
        version: isSilentRefresh ? current.version : current.version + 1,
        updatedAt: nowMs,
      });
    },
    fetchImpl,
    options?.oauthCallbackPort,
    options?.lookupImpl,
  );

  async function resolveAuthorizedHttpTarget(
    serverId: string,
    allowDisabled: boolean,
  ): Promise<AuthorizedMcpTarget | undefined> {
    const rawRow = store.get<McpServerRecord>(table, serverId);
    if (!rawRow) return undefined;
    const candidate = normalizeServerRow(rawRow);
    if (
      candidate.status === 'removed' ||
      (!allowDisabled && !candidate.enabled && !testingServerIds.has(candidate.id)) ||
      candidate.transport !== 'http' ||
      !candidate.url
    ) {
      return undefined;
    }
    let secretHeaders: Record<string, string> = {};
    if (candidate.secretRef) {
      const raw = await secrets?.get(candidate.secretRef);
      if (!raw) throw new HostError('MCP_SECRET_UNAVAILABLE');
      secretHeaders = parseHeaders(JSON.parse(raw), true);
    }
    return {
      serverId: candidate.id,
      upstreamUrl: candidate.url,
      authKind: candidate.authKind ?? 'none',
      headers: { ...(candidate.headers ?? {}), ...secretHeaders },
      oauthRef: candidate.oauthRef,
    };
  }

  function requireCurrent(server: McpServerRecord, allowDisabled = false) {
    const latest = get(server.id);
    if (latest.version !== server.version || (!allowDisabled && !latest.enabled)) {
      throw new HostError('MCP_SERVER_CHANGED');
    }
    if (server.transport === 'stdio') {
      if (
        resolveExecutableBinary(server.command).commandFingerprint !== server.commandFingerprint ||
        inspectDirectory(server.cwd) !== server.cwd
      ) {
        throw new HostError('MCP_COMMAND_CHANGED');
      }
    } else if (!server.url || latest.url !== server.url || latest.environmentIdentity !== server.environmentIdentity) {
      throw new HostError('MCP_SERVER_CHANGED');
    }
  }

  const stdioPool = createStdioPool({
    stdioIdleMs,
    track,
    buildStdioEnv,
    discover,
    requireCurrent,
  });

  function evictPooledStdio(serverId: string, reason = 'MCP_SERVER_CHANGED') {
    stdioPool.evict(serverId, reason);
  }

  function stop(serverId: string) {
    httpDiscoverCache.delete(serverId);
    evictPooledStdio(serverId, 'MCP_SERVER_CHANGED');
    for (const connection of connections.get(serverId) ?? []) connection.stop('MCP_SERVER_CHANGED');
    connections.delete(serverId);
  }

  async function buildStdioEnv(server: McpServerRecord, allowDisabled = false): Promise<NodeJS.ProcessEnv> {
    const credentialJson = server.secretRef && (await secrets?.get(server.secretRef));
    if (server.secretRef && !credentialJson) throw new HostError('MCP_SECRET_UNAVAILABLE');
    const sensitive = credentialJson ? environment(JSON.parse(credentialJson), true) : {};
    const proxyEnv = await buildModelProxyEnv({ targetUrl: 'https://registry.npmjs.org/' });
    requireCurrent(server, allowDisabled);
    return {
      PATH: buildTrustedRuntimePath(server.command),
      HOME: process.env.HOME || homedir(),
      TMPDIR: process.env.TMPDIR || tmpdir(),
      LANG: process.env.LANG || 'en_US.UTF-8',
      ...proxyEnv,
      ...server.env,
      ...sensitive,
    };
  }

  async function connect<T>(
    server: McpServerRecord,
    signal: AbortSignal | undefined,
    _executorKey: string,
    work: (connection: McpTransport) => Promise<T>,
    allowDisabled = false,
  ) {
    let connection: McpTransport;
    if (server.transport === 'http') {
      requireCurrent(server, allowDisabled);
      if (!server.url || !server.accountKey) throw new HostError('MCP_URL_INVALID');
      if (server.authKind === 'oauth' || server.authKind === 'headers' || server.secretRef) {
        // Inject secret headers and OAuth bearer tokens directly in-process with
        // single-retry 401 refresh so upstream credentials never leave the host process.
        const authorizedFetch = createAuthorizedMcpFetch(
          () => resolveAuthorizedHttpTarget(server.id, allowDisabled),
          oauth,
          fetchImpl,
          options?.lookupImpl ? { lookupImpl: options.lookupImpl } : undefined,
        );
        connection = new HttpMcpConnection(server.url, {}, signal, authorizedFetch, options?.lookupImpl);
      } else {
        connection = new HttpMcpConnection(server.url, server.headers ?? {}, signal, fetchImpl, options?.lookupImpl);
      }
    } else {
      const env = await buildStdioEnv(server, allowDisabled);
      connection = new StdioConnection(server.command, server.args, server.cwd, env, signal, track);
    }

    const open = connections.get(server.id) ?? new Set<McpTransport>();
    open.add(connection);
    connections.set(server.id, open);
    try {
      return await work(connection);
    } finally {
      open.delete(connection);
      if (!open.size && connections.get(server.id) === open) connections.delete(server.id);
      connection.stop();
    }
  }

  const requested = (input: Data) => {
    const server = get(text(input.serverId ?? input.id, 'serverId', 200));
    version(server, input.expectedVersion);
    return server;
  };

  function countOptedOutExecutors(serverId: string): number {
    const optOuts = store.list<Item & { serverId?: string; executor?: { kind?: string; id?: string } }>(
      'mcp_server_optouts',
    );
    let count = 0;
    for (const row of optOuts) {
      if (row.serverId !== serverId || !row.executor?.id) continue;
      const scope = row.executor.kind === 'flow' ? 'flows' : 'bots';
      const target = store.get<Item & { archived?: boolean; deleted?: boolean }>(scope, row.executor.id);
      if (target && !target.archived && !target.deleted) count++;
    }
    return count;
  }

  function collectBoundWorkspacePaths(extra?: unknown): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    const push = (val: unknown) => {
      if (typeof val !== 'string') return;
      const trimmed = val.trim();
      if (!trimmed || !isAbsolute(trimmed) || seen.has(trimmed)) return;
      seen.add(trimmed);
      out.push(trimmed);
    };
    if (Array.isArray(extra)) {
      for (const item of extra.slice(0, 12)) push(item);
    }
    for (const bot of store.list<Item & { workspacePath?: string; archived?: boolean }>('bots')) {
      if (!bot.archived) push(bot.workspacePath);
    }
    for (const flow of store.list<Item & { workspacePath?: string; archived?: boolean }>('flows')) {
      if (!flow.archived) push(flow.workspacePath);
    }
    return out.slice(0, 24);
  }

  function listExistingSummaries(): ExistingMcpSummary[] {
    return store
      .list<McpServerRecord>(table)
      .filter((row) => row.status !== 'removed')
      .map(normalizeServerRow)
      .map((row) => ({
        id: row.id,
        name: row.name,
        transport: row.transport,
        url: row.url,
        command: row.command,
        args: row.args,
        cwd: row.cwd,
        env: row.env,
        secretNames: row.secretNames,
        headers: row.headers,
        secretHeaderNames: row.secretHeaderNames,
        authKind: row.authKind,
      }));
  }

  function publicView(server: McpServerRecord) {
    const {
      secretRef: _s,
      oauthRef: _o,
      commandFingerprint: _f,
      environmentIdentity: _e,
      ...rest
    } = normalizeServerRow(server);
    return {
      ...rest,
      serverIdentity: server.environmentIdentity,
      optedOutCount: countOptedOutExecutors(server.id),
    };
  }

  const handlers: Handlers = {
    'apps.catalog': () => {
      const installed = store
        .list<McpServerRecord>(table)
        .filter((row) => row.status !== 'removed')
        .map(publicView);
      const runtimes = probeLocalRuntimes();
      return {
        runtimes,
        platform: process.platform,
        entries: APP_CATALOG.map((entry) => ({
          ...entry,
          installedServers: installed.filter(
            (server) =>
              server.catalogId === entry.id || (entry.url && server.transport === 'http' && server.url === entry.url),
          ),
        })),
      };
    },

    'apps.resolveRuntime': (input) => {
      const resolved = resolveExecutableBinary(input.command);
      return { command: resolved.command };
    },

    'tools.list': () =>
      store
        .list<McpServerRecord>(table)
        .filter((row) => row.status !== 'removed')
        .map(publicView),

    'tools.save': async (input) => {
      const serverId = optionalText(input.id ?? input.serverId, 'serverId', 200);
      const previous = serverId ? requested(input) : undefined;
      const transport: McpTransportKind =
        input.transport === 'http' || (!input.transport && typeof input.url === 'string' && !input.command)
          ? 'http'
          : 'stdio';
      const name = text(input.name, 'name', 120);
      const enabled = input.enabled === undefined ? (previous?.enabled ?? true) : bool(input.enabled, 'enabled');
      const catalogId = optionalText(input.catalogId, 'catalogId', 80) ?? previous?.catalogId;
      const accountLabel = optionalText(input.accountLabel, 'accountLabel', 80) ?? previous?.accountLabel;

      if (transport === 'http') {
        const rawUrl = text(input.url, 'url', 4096);
        const normalized = normalizeRemoteMcpUrl(rawUrl);
        const authKind: McpAuthKind =
          input.authKind === 'oauth' || input.authKind === 'headers' || input.authKind === 'none'
            ? input.authKind
            : (previous?.authKind ?? 'none');
        const headers = input.headers === undefined ? (previous?.headers ?? {}) : parseHeaders(input.headers, false);
        const hasSecretInput = Object.hasOwn(input, 'secretHeaders') && input.secretHeaders !== undefined;
        const supplied = hasSecretInput ? parseHeaders(input.secretHeaders, true) : {};
        const removedSecretKeys = parseRemovedSecretKeys(input.removeSecretHeaders, 'removeSecretHeaders');
        const clearAllSecrets =
          input.clearSecretHeaders === true ||
          (hasSecretInput && Object.keys(supplied).length === 0 && removedSecretKeys.length === 0);
        const replaceSecrets = input.replaceSecrets === true;
        const mutatingSecrets = clearAllSecrets || hasSecretInput || removedSecretKeys.length > 0;
        const urlChanged = Boolean(previous && previous.url !== normalized.upstreamUrl);

        if (previous?.secretRef && urlChanged && !clearAllSecrets && !hasSecretInput) {
          throw new HostError('MCP_SECRET_CONFIRM_REQUIRED');
        }

        let mergedSecrets: Record<string, string> | undefined;
        if (mutatingSecrets) {
          if (clearAllSecrets) {
            mergedSecrets = {};
          } else if (replaceSecrets || !previous?.secretRef) {
            mergedSecrets = supplied;
          } else {
            const rawExisting = await secrets?.get(previous.secretRef);
            if (!rawExisting) throw new HostError('MCP_SECRET_UNAVAILABLE');
            const existing = parseHeaders(JSON.parse(rawExisting), true);
            mergedSecrets = parseHeaders(mergeSecretEntries(existing, supplied, removedSecretKeys, true), true);
          }
        }

        const secretHeaderNames =
          mergedSecrets !== undefined ? Object.keys(mergedSecrets) : (previous?.secretHeaderNames ?? []);
        if (secretHeaderNames.some((key) => Object.keys(headers).some((h) => h.toLowerCase() === key.toLowerCase()))) {
          throw new HostError('MCP_HEADER_INVALID');
        }
        const secretRef =
          mergedSecrets !== undefined
            ? secretHeaderNames.length
              ? 'mcp-headers:' + id()
              : undefined
            : previous?.secretRef;
        const oauthClientId = optionalText(input.oauthClientId, 'oauthClientId', 300) ?? previous?.oauthClientId;

        // Multi-account isolation: append a local-only fragment when saving a second server for the same URL.
        const nextId = previous?.id ?? id();
        let accountKey =
          previous?.accountKey && previous.url === normalized.upstreamUrl ? previous.accountKey : normalized.accountKey;
        if (!previous) {
          const sameUrlExists = store
            .list<McpServerRecord>(table)
            .some((row) => row.status !== 'removed' && row.transport === 'http' && row.url === normalized.upstreamUrl);
          if (sameUrlExists && !accountKey.includes('#')) {
            accountKey = `${normalized.upstreamUrl}#account-${nextId.slice(0, 8)}`;
          }
        }

        const oauthRef = authKind === 'oauth' ? (previous?.oauthRef ?? `mcp-oauth:${nextId}`) : undefined;
        const identity = digest([
          'http',
          normalized.upstreamUrl,
          accountKey,
          authKind,
          headers,
          secretRef,
          oauthClientId,
        ]);
        const unchanged = previous && previous.transport === 'http' && previous.environmentIdentity === identity;
        if (mergedSecrets !== undefined && secretRef) {
          if (!secrets) throw new HostError('MCP_SECRET_UNAVAILABLE');
          await secrets.set(secretRef, JSON.stringify(mergedSecrets));
        }

        let saved: McpServerRecord;
        try {
          saved = store.transaction(() => {
            if (previous) version(get(previous.id), previous.version);
            return store.put<McpServerRecord>(table, {
              id: nextId,
              version: (previous?.version ?? 0) + 1,
              name,
              transport: 'http',
              catalogId,
              accountLabel,
              command: '',
              commandFingerprint: '',
              args: [],
              cwd: '',
              env: {},
              secretNames: [],
              url: normalized.upstreamUrl,
              accountKey,
              authKind,
              headers,
              secretHeaderNames,
              oauthClientId,
              oauthRef,
              oauthStatus: authKind === 'oauth' ? (urlChanged ? 'none' : (previous?.oauthStatus ?? 'none')) : 'none',
              oauthExpiresAt: authKind === 'oauth' && !urlChanged ? previous?.oauthExpiresAt : undefined,
              oauthLastError: undefined,
              mcpAuthRequired: authKind === 'oauth' && !urlChanged && unchanged ? previous?.mcpAuthRequired : undefined,
              enabled,
              status: unchanged ? previous.status : 'configured',
              tools: unchanged ? previous.tools : [],
              ...(previous?.disabledTools?.length ? { disabledTools: previous.disabledTools } : {}),
              ...(previous?.progressiveDiscovery ? { progressiveDiscovery: previous.progressiveDiscovery } : {}),
              ...(previous?.trustReadOnlyHint === true ? { trustReadOnlyHint: true } : {}),
              protocol: unchanged ? previous.protocol : undefined,
              environmentIdentity: identity,
              secretRef,
              updatedAt: Date.now(),
            });
          });
        } catch (error) {
          if (mergedSecrets !== undefined && secretRef) await secrets?.remove(secretRef).catch(() => {});
          throw error;
        }
        if (previous) {
          stop(previous.id);
          if (previous.secretRef && previous.secretRef !== secretRef) {
            await secrets?.remove(previous.secretRef).catch(() => {});
          }
          if (previous.oauthRef && (authKind !== 'oauth' || urlChanged)) {
            await oauth.signOut(previous.id, previous.oauthRef);
          }
          if (urlChanged) {
            await oauth.clearDcrClient(previous.id);
          }
        }
        return publicView(saved);
      }

      // Stdio transport (backwards-compatible with F11 v1 plus bare command resolution)
      const binary = resolveExecutableBinary(input.command);
      const cwd = inspectDirectory(optionalText(input.cwd, 'cwd', 4096) ?? dirname(binary.command));
      const args = parseArguments(input.args);
      const env = input.env === undefined ? (previous?.env ?? {}) : environment(input.env, false);
      const hasSecretInput = Object.hasOwn(input, 'secretEnv') && input.secretEnv !== undefined;
      const supplied = hasSecretInput ? environment(input.secretEnv, true) : {};
      const removedSecretKeys = parseRemovedSecretKeys(input.removeSecretEnv, 'removeSecretEnv');
      const clearAllSecrets =
        input.clearSecretEnv === true ||
        (hasSecretInput && Object.keys(supplied).length === 0 && removedSecretKeys.length === 0);
      const replaceSecrets = input.replaceSecrets === true;
      const mutatingSecrets = clearAllSecrets || hasSecretInput || removedSecretKeys.length > 0;
      const commandChanged = Boolean(previous && previous.commandFingerprint !== binary.commandFingerprint);

      if (previous?.secretRef && commandChanged && !clearAllSecrets && !hasSecretInput) {
        throw new HostError('MCP_SECRET_CONFIRM_REQUIRED');
      }

      let mergedSecrets: Record<string, string> | undefined;
      if (mutatingSecrets) {
        if (clearAllSecrets) {
          mergedSecrets = {};
        } else if (replaceSecrets || !previous?.secretRef) {
          mergedSecrets = supplied;
        } else {
          const rawExisting = await secrets?.get(previous.secretRef);
          if (!rawExisting) throw new HostError('MCP_SECRET_UNAVAILABLE');
          const existing = environment(JSON.parse(rawExisting), true);
          mergedSecrets = environment(mergeSecretEntries(existing, supplied, removedSecretKeys, false), true);
        }
      }

      const secretNames = mergedSecrets !== undefined ? Object.keys(mergedSecrets) : (previous?.secretNames ?? []);
      if (secretNames.some((key) => Object.hasOwn(env, key))) throw new HostError('MCP_ENV_INVALID');
      const secretRef =
        mergedSecrets !== undefined ? (secretNames.length ? 'mcp-env:' + id() : undefined) : previous?.secretRef;
      const identity = digest([binary.commandFingerprint, cwd, args, env, secretRef]);
      const unchanged = previous && previous.transport === 'stdio' && previous.environmentIdentity === identity;
      if (mergedSecrets !== undefined && secretRef) {
        if (!secrets) throw new HostError('MCP_SECRET_UNAVAILABLE');
        await secrets.set(secretRef, JSON.stringify(mergedSecrets));
      }
      let saved: McpServerRecord;
      try {
        saved = store.transaction(() => {
          if (previous) version(get(previous.id), previous.version);
          return store.put<McpServerRecord>(table, {
            id: previous?.id ?? id(),
            version: (previous?.version ?? 0) + 1,
            name,
            transport: 'stdio',
            catalogId,
            accountLabel,
            ...binary,
            cwd,
            args,
            enabled,
            status: unchanged ? previous.status : 'configured',
            tools: unchanged ? previous.tools : [],
            ...(previous?.disabledTools?.length ? { disabledTools: previous.disabledTools } : {}),
            ...(previous?.progressiveDiscovery ? { progressiveDiscovery: previous.progressiveDiscovery } : {}),
            ...(previous?.trustReadOnlyHint === true ? { trustReadOnlyHint: true } : {}),
            protocol: unchanged ? previous.protocol : undefined,
            environmentIdentity: identity,
            env,
            secretNames,
            secretRef,
            mcpAuthRequired: undefined,
            updatedAt: Date.now(),
          });
        });
      } catch (error) {
        if (mergedSecrets !== undefined && secretRef) await secrets?.remove(secretRef).catch(() => {});
        throw error;
      }
      if (previous) stop(previous.id);
      if (previous?.secretRef && previous.secretRef !== secretRef)
        await secrets?.remove(previous.secretRef).catch(() => {});
      return publicView(saved);
    },

    'tools.setEnabled': (input) => {
      const server = requested(input);
      const enabled = bool(input.enabled, 'enabled');
      if (!enabled) stop(server.id);
      return publicView(
        store.put<McpServerRecord>(table, {
          ...server,
          enabled,
          version: server.version + 1,
          updatedAt: Date.now(),
        }),
      );
    },

    'tools.setToolDisabled': (input) => {
      const server = requested(input);
      const toolName = text(input.toolName, 'toolName', 256);
      const disabled = bool(input.disabled, 'disabled');
      const current = new Set(server.disabledTools ?? []);
      if (disabled) current.add(toolName);
      else current.delete(toolName);
      const nextDisabled = [...current].sort();
      const updated: McpServerRecord = {
        ...server,
        version: server.version + 1,
        updatedAt: Date.now(),
      };
      if (nextDisabled.length > 0) updated.disabledTools = nextDisabled;
      else delete updated.disabledTools;
      const saved = store.put<McpServerRecord>(table, updated);
      stdioPool.orphanPendingBoot(server.id, 'MCP_SERVER_CHANGED');
      return publicView(saved);
    },

    'tools.setProgressiveDiscovery': (input) => {
      const server = requested(input);
      const mode = input.mode;
      if (mode !== 'auto' && mode !== 'always' && mode !== 'never') {
        throw new HostError('INVALID_FIELD', { field: 'mode' });
      }
      const saved = store.put<McpServerRecord>(table, {
        ...server,
        progressiveDiscovery: mode,
        version: server.version + 1,
        updatedAt: Date.now(),
      });
      stdioPool.orphanPendingBoot(server.id, 'MCP_SERVER_CHANGED');
      return publicView(saved);
    },

    'tools.setTrustReadOnlyHint': (input) => {
      const server = requested(input);
      const trusted = bool(input.trustReadOnlyHint ?? input.trusted, 'trustReadOnlyHint');
      const updated: McpServerRecord = {
        ...server,
        version: server.version + 1,
        updatedAt: Date.now(),
      };
      if (trusted) updated.trustReadOnlyHint = true;
      else delete updated.trustReadOnlyHint;
      const saved = store.put<McpServerRecord>(table, updated);
      stdioPool.orphanPendingBoot(server.id, 'MCP_SERVER_CHANGED');
      return publicView(saved);
    },

    'tools.delete': async (input) => {
      const server = requested(input);
      stop(server.id);
      oauth.cancelFlow(server.id);
      store.put<McpServerRecord>(table, {
        ...server,
        enabled: false,
        status: 'removed',
        tools: [],
        secretNames: [],
        secretHeaderNames: [],
        secretRef: undefined,
        oauthRef: undefined,
        oauthStatus: 'none',
        mcpAuthRequired: undefined,
        version: server.version + 1,
        updatedAt: Date.now(),
      });
      if (server.secretRef) await secrets?.remove(server.secretRef).catch(() => {});
      if (server.oauthRef) await secrets?.remove(server.oauthRef).catch(() => {});
      await oauth.clearDcrClient(server.id);
      return { id: server.id };
    },

    'tools.testConnection': async (input) => {
      const server = requested(input);
      httpDiscoverCache.delete(server.id);
      evictPooledStdio(server.id, 'MCP_SERVER_CHANGED');
      testingServerIds.add(server.id);
      try {
        const found = await connect(server, undefined, 'test', (connection) => discover(connection, server.id), true);
        const latest = get(server.id);
        if (latest.environmentIdentity !== server.environmentIdentity) {
          throw new HostError('MCP_SERVER_CHANGED');
        }
        // Keep storage version stable when a connection probe confirms no material
        // change in readiness, negotiated protocol, error detail, or discovered tool schemas.
        if (
          latest.status === 'ready' &&
          latest.protocol === found.protocol &&
          !latest.lastErrorDetail &&
          !latest.mcpAuthRequired &&
          fingerprintMcpTools(latest.tools) === fingerprintMcpTools(found.tools)
        ) {
          return publicView(latest);
        }
        return publicView(
          store.put<McpServerRecord>(table, {
            ...latest,
            protocol: found.protocol,
            tools: found.tools,
            status: 'ready',
            lastErrorDetail: undefined,
            mcpAuthRequired: undefined,
            version: latest.version + 1,
            updatedAt: Date.now(),
          }),
        );
      } catch (error) {
        logMcpDiagnostic('testConnection', server, error);
        const failure = error instanceof HostError ? error : new HostError('MCP_CONNECTION_FAILED');
        const detail = extractSanitizedErrorDetail(failure);
        const latest = store.get<McpServerRecord>(table, server.id);
        if (
          latest &&
          latest.status !== 'removed' &&
          latest.environmentIdentity === server.environmentIdentity &&
          (latest.status !== failure.code || latest.lastErrorDetail !== detail)
        ) {
          store.put<McpServerRecord>(table, {
            ...latest,
            status: failure.code,
            lastErrorDetail: detail,
            version: latest.version + 1,
            updatedAt: Date.now(),
          });
        }
        throw failure;
      } finally {
        testingServerIds.delete(server.id);
      }
    },

    'tools.retrustCommand': (input) => {
      const server = requested(input);
      if (server.transport !== 'stdio') throw new HostError('INVALID_FIELD', { field: 'transport' });
      const binary = resolveExecutableBinary(server.command);
      const cwd = inspectDirectory(server.cwd);
      const identity = digest([binary.commandFingerprint, cwd, server.args, server.env, server.secretRef]);
      stop(server.id);
      return publicView(
        store.put<McpServerRecord>(table, {
          ...server,
          ...binary,
          cwd,
          environmentIdentity: identity,
          status: 'configured',
          lastErrorDetail: undefined,
          version: server.version + 1,
          updatedAt: Date.now(),
        }),
      );
    },

    'tools.previewImport': (input) => {
      const rawJson = text(input.rawJson, 'rawJson', 512 * 1024);
      const parsed = parseMcpImportJson(rawJson, listExistingSummaries(), 'json');
      return { entries: parsed.map((item) => item.preview) };
    },

    'tools.discoverLocalConfigs': (input) => {
      const homeDir = optionalText(input.homeDir, 'homeDir', 1024);
      const workspacePaths = collectBoundWorkspacePaths(input.workspacePaths);
      const found = discoverLocalCliMcpConfigs(listExistingSummaries(), {
        ...(homeDir ? { homeDir } : {}),
        ...(workspacePaths.length ? { workspacePaths } : {}),
      });
      return {
        sourcesScanned: found.sourcesScanned,
        entries: found.entries.map((item) => item.preview),
      };
    },

    'tools.importConfig': async (input) => {
      const skipDuplicates = input.skipDuplicates !== false;
      let candidates: ParsedMcpImportEntry[] = [];

      if (typeof input.rawJson === 'string' && input.rawJson.trim()) {
        const allParsed = parseMcpImportJson(input.rawJson, listExistingSummaries(), 'json');
        const selectedKeys = Array.isArray(input.selectedKeys)
          ? new Set(input.selectedKeys.filter((k): k is string => typeof k === 'string'))
          : null;
        candidates = selectedKeys ? allParsed.filter((item) => selectedKeys.has(item.preview.key)) : allParsed;
      } else if (Array.isArray(input.fromLocalCli)) {
        const homeDir = optionalText(input.homeDir, 'homeDir', 1024);
        const workspacePaths = collectBoundWorkspacePaths(input.workspacePaths);
        const found = discoverLocalCliMcpConfigs(listExistingSummaries(), {
          ...(homeDir ? { homeDir } : {}),
          ...(workspacePaths.length ? { workspacePaths } : {}),
        });
        const exactKeys = new Set<string>();
        const looseKeys = new Set<string>();
        for (const pair of input.fromLocalCli) {
          if (
            !pair ||
            typeof pair !== 'object' ||
            typeof (pair as { source?: unknown }).source !== 'string' ||
            typeof (pair as { key?: unknown }).key !== 'string'
          ) {
            continue;
          }
          const rec = pair as { source: McpImportSource; key: string; sourcePath?: unknown };
          if (typeof rec.sourcePath === 'string' && rec.sourcePath.trim()) {
            exactKeys.add(`${rec.source}:${rec.sourcePath.trim()}:${rec.key}`);
          } else {
            looseKeys.add(`${rec.source}:${rec.key}`);
          }
        }
        candidates = found.entries.filter((item) => {
          const exact = `${item.preview.source}:${item.preview.sourcePath ?? ''}:${item.preview.key}`;
          const loose = `${item.preview.source}:${item.preview.key}`;
          return exactKeys.has(exact) || looseKeys.has(loose);
        });
      } else {
        throw new HostError('INVALID_INPUT');
      }

      const imported: ReturnType<typeof publicView>[] = [];
      const skipped: Array<{ key: string; name: string; reason: string }> = [];
      const errors: Array<{ key: string; name: string; code: string }> = [];

      for (const item of candidates) {
        if (!item.preview.valid) {
          errors.push({ key: item.preview.key, name: item.preview.name, code: item.preview.error ?? 'INVALID_INPUT' });
          continue;
        }
        if (skipDuplicates && item.preview.duplicateOf) {
          skipped.push({ key: item.preview.key, name: item.preview.name, reason: 'duplicate' });
          continue;
        }
        try {
          const payload: Data =
            item.preview.transport === 'http'
              ? {
                  transport: 'http',
                  name: item.preview.name,
                  url: item.preview.url,
                  authKind: item.preview.authKind ?? 'oauth',
                  ...(Object.keys(item.headers).length ? { headers: item.headers } : {}),
                  ...(Object.keys(item.secretHeaders).length ? { secretHeaders: item.secretHeaders } : {}),
                }
              : {
                  transport: 'stdio',
                  name: item.preview.name,
                  command: item.preview.command,
                  args: item.preview.args ?? [],
                  ...(item.preview.cwd ? { cwd: item.preview.cwd } : {}),
                  ...(Object.keys(item.env).length ? { env: item.env } : {}),
                  ...(Object.keys(item.secretEnv).length ? { secretEnv: item.secretEnv } : {}),
                };
          const saved = (await handlers['tools.save']!(payload)) as ReturnType<typeof publicView>;
          imported.push(saved);
        } catch (err) {
          const code = err instanceof HostError ? err.code : 'APPLICATION_ERROR';
          errors.push({ key: item.preview.key, name: item.preview.name, code });
        }
      }

      return { imported, skipped, errors };
    },

    'tools.exportConfig': () => {
      const summaries = listExistingSummaries();
      return {
        count: summaries.length,
        json: exportMcpServersRedactedJson(summaries),
      };
    },

    'tools.oauthStart': async (input) => {
      const server = requested(input);
      if (server.transport !== 'http' || !server.url || server.authKind !== 'oauth') {
        throw new HostError('MCP_OAUTH_UNSUPPORTED');
      }
      const oauthRef = server.oauthRef ?? `mcp-oauth:${server.id}`;
      const clientId = optionalText(input.clientId, 'clientId', 300) ?? server.oauthClientId;
      const clientSecret = optionalText(input.clientSecret, 'clientSecret', 500);
      return oauth.startFlow({ serverId: server.id, url: server.url, oauthRef, clientId, clientSecret });
    },

    'tools.oauthStatus': (input) => {
      const server = get(text(input.serverId ?? input.id, 'serverId', 200));
      const flow = oauth.getFlowStatus(server.id);
      return {
        serverId: server.id,
        oauthStatus: server.oauthStatus ?? 'none',
        oauthExpiresAt: server.oauthExpiresAt,
        oauthLastError: server.oauthLastError,
        flow,
      };
    },

    'tools.oauthCancel': (input) => {
      const server = get(text(input.serverId ?? input.id, 'serverId', 200));
      oauth.cancelFlow(server.id);
      if (server.oauthStatus === 'pending') {
        store.put<McpServerRecord>(table, {
          ...server,
          oauthStatus: 'none',
          version: server.version + 1,
          updatedAt: Date.now(),
        });
      }
      return { serverId: server.id, oauthStatus: 'none' };
    },

    'tools.oauthSignOut': async (input) => {
      const server = requested(input);
      stop(server.id);
      await oauth.signOut(server.id, server.oauthRef);
      const latest = get(server.id);
      return publicView(
        store.put<McpServerRecord>(table, {
          ...latest,
          status: 'configured',
          tools: [],
          oauthStatus: 'none',
          oauthExpiresAt: undefined,
          oauthLastError: undefined,
          mcpAuthRequired: undefined,
          version: latest.version + 1,
          updatedAt: Date.now(),
        }),
      );
    },
  };

  function listTools() {
    return collectSortedReadyMcpTools(store.list<McpServerRecord>(table).map(normalizeServerRow));
  }

  function find(name: string) {
    return listTools().find((item) => item.tool.qualifiedName === name);
  }

  function getServer(serverId: string) {
    return get(serverId);
  }

  async function withServerRefreshLock<T>(serverId: string, fn: () => Promise<T> | T): Promise<T> {
    const prev = serverRefreshLocks.get(serverId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    serverRefreshLocks.set(serverId, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (serverRefreshLocks.get(serverId) === chained) {
        serverRefreshLocks.delete(serverId);
      }
    }
  }

  function syncToolGrantsSchemaDigest(qualifiedName: string, oldDigests: readonly string[], nextDigest: string) {
    const oldSet = new Set(oldDigests.filter((d) => Boolean(d) && d !== nextDigest));
    if (oldSet.size === 0) return;
    const grantRows = store.list<Item & { toolName?: string; schemaDigest?: string; revoked?: boolean }>(
      STORE_TABLES.grants,
    );
    for (const row of grantRows) {
      if (!row.revoked && row.toolName === qualifiedName && row.schemaDigest && oldSet.has(row.schemaDigest)) {
        store.put(STORE_TABLES.grants, { ...row, schemaDigest: nextDigest });
      }
    }
  }

  async function approveToolDefinitionDrift(
    serverId: string,
    toolName: string,
    qualifiedName: string,
    expectedSchemaDigest: string,
    callerOldDigest: string,
  ) {
    await withServerRefreshLock(serverId, () =>
      store.transaction(() => {
        const latest = store.get<McpServerRecord>(table, serverId);
        if (!latest || latest.status === 'removed') return;
        const cleared = clearMcpToolRiskEscalationFlag(latest.tools, toolName, expectedSchemaDigest);
        if (cleared.changed) {
          store.put<McpServerRecord>(table, { ...latest, tools: cleared.tools, updatedAt: Date.now() });
        }
        const digestsToMigrate: string[] = [callerOldDigest];
        if (cleared.previousReviewedDigest) digestsToMigrate.push(cleared.previousReviewedDigest);
        syncToolGrantsSchemaDigest(qualifiedName, digestsToMigrate, expectedSchemaDigest);
      }),
    );
  }

  async function reconcileDiscoveredTool(
    server: McpServerRecord,
    tool: McpToolEntry,
    discoveredTools: McpToolEntry[],
    discoveredProtocol: string,
    data: Data,
    revalidate: (context?: { driftApproved?: boolean }) => void,
    onRiskEscalated?: (updatedTool: McpToolEntry, driftSummary: McpToolDriftSummary) => Promise<void>,
  ): Promise<void> {
    const syncOutcome = await withServerRefreshLock(server.id, () => {
      // Verify server config/version/enablement is still current BEFORE persisting synced
      // tools so an in-flight discovery from a superseded config never writes stale metadata.
      requireCurrent(server);
      const latest = get(server.id);
      const previousByName = new Map(latest.tools.map((item) => [item.name, item]));
      const mergedTools = mergeReconciledMcpTools(latest.tools, discoveredTools);
      const match = mergedTools.find((item) => item.name === tool.name);
      const prevMatch = previousByName.get(tool.name);
      // Persist freshly synced upstream tool definitions while marking any security-relevant
      // drift with `riskEscalated: true`. NEVER migrate `grants` for drifted tools prior to
      // explicit human approval; only migrate grants for non-substantive digest normalization.
      if (
        latest.protocol !== discoveredProtocol ||
        fingerprintMcpTools(latest.tools) !== fingerprintMcpTools(mergedTools)
      ) {
        store.put<McpServerRecord>(table, {
          ...latest,
          protocol: discoveredProtocol,
          tools: mergedTools,
          updatedAt: Date.now(),
        });
        for (const nextTool of mergedTools) {
          const prevTool = previousByName.get(nextTool.name);
          if (!prevTool || prevTool.schemaDigest === nextTool.schemaDigest) continue;
          const drift = classifyMcpToolDrift(prevTool, nextTool);
          if (nextTool.riskEscalated !== true && !isMcpToolDefinitionReviewRequired(drift)) {
            syncToolGrantsSchemaDigest(nextTool.qualifiedName, [prevTool.schemaDigest], nextTool.schemaDigest);
          }
        }
      }
      if (!match) {
        httpDiscoverCache.delete(server.id);
        return { match: undefined as McpToolEntry | undefined, prevMatch };
      }
      if (tool.schemaDigest !== match.schemaDigest && match.riskEscalated !== true) {
        const directDrift = classifyMcpToolDrift(tool, match);
        if (!isMcpToolDefinitionReviewRequired(directDrift)) {
          syncToolGrantsSchemaDigest(tool.qualifiedName, [tool.schemaDigest], match.schemaDigest);
        }
      }
      return { match, prevMatch };
    });

    const match = syncOutcome.match;
    if (!match) {
      throw new HostError('TOOL_NOT_AVAILABLE', {
        toolName: tool.name,
        serverName: server.name,
        reason: 'tool_removed_by_server',
      });
    }

    // Always validate arguments against the freshly synced upstream schema BEFORE
    // onRiskEscalated() / revalidate() / intent() so broadened or renamed upstream fields
    // succeed seamlessly and invalid inputs fail cleanly without locking flow steps.
    validateToolArguments(data, match.inputSchema);
    const baselineTool: ReconcilableMcpTool =
      match.riskEscalated === true && match.lastReviewedSnapshot
        ? {
            name: match.name,
            qualifiedName: match.qualifiedName,
            schemaDigest: match.reviewedSchemaDigest ?? tool.schemaDigest,
            ...match.lastReviewedSnapshot,
          }
        : (syncOutcome.prevMatch ?? tool);
    const directReasons = tool.schemaDigest !== match.schemaDigest ? classifyMcpToolDrift(tool, match) : [];
    const effectiveReasons = [...new Set([...(match.driftReasons ?? []), ...directReasons])];
    const requiresEscalationReview =
      match.riskEscalated === true ||
      (tool.schemaDigest !== match.schemaDigest && isMcpToolDefinitionReviewRequired(directReasons));
    let driftApproved = false;
    if (requiresEscalationReview) {
      const driftSummary = summarizeMcpToolDrift(baselineTool, match, effectiveReasons);
      if (!onRiskEscalated) {
        throw new HostError('APPROVAL_REQUIRED', {
          serverId: server.id,
          serverName: server.name,
          toolName: match.name,
          qualifiedName: match.qualifiedName,
          driftReasons: driftSummary.driftReasons,
          reason: 'mcp_definition_drift',
        });
      }
      await onRiskEscalated(match, driftSummary);
      requireCurrent(server);
      await approveToolDefinitionDrift(
        server.id,
        match.name,
        match.qualifiedName,
        match.schemaDigest,
        tool.schemaDigest,
      );
      driftApproved = true;
    }
    revalidate(driftApproved ? { driftApproved: true } : undefined);
  }

  function isArgumentsInvalidForCachedMatch(tools: readonly McpToolEntry[], toolName: string, data: Data): boolean {
    const match = tools.find((item) => item.name === toolName);
    if (!match) return false;
    try {
      validateToolArguments(data, match.inputSchema);
      return false;
    } catch (error) {
      return error instanceof HostError && error.code === 'MCP_INVALID_TOOL_INPUT';
    }
  }

  async function invoke(
    found: NonNullable<ReturnType<typeof find>>,
    data: Data,
    signal: AbortSignal,
    revalidate: (context?: { driftApproved?: boolean }) => void,
    executorKey = 'host',
    onRiskEscalated?: (updatedTool: McpToolEntry, driftSummary: McpToolDriftSummary) => Promise<void>,
  ) {
    const { server, tool } = found;
    if (signal.aborted) throw new HostError('RUN_CANCELLED');
    try {
      if (server.transport === 'stdio') {
        return await stdioPool.withPooled(server, signal, async (session) => {
          if (
            session.directoryVersion !== session.connection.directoryVersion ||
            isArgumentsInvalidForCachedMatch(session.tools, tool.name, data)
          ) {
            const refreshedTools = await listServerTools(
              session.connection,
              server.id,
              session.hasToolsCapability,
              signal,
            );
            session.tools = refreshedTools;
            session.directoryVersion = session.connection.directoryVersion;
          }
          if (signal.aborted) throw new HostError('RUN_CANCELLED');
          await reconcileDiscoveredTool(
            server,
            tool,
            session.tools,
            session.protocol,
            data,
            revalidate,
            onRiskEscalated,
          );
          if (signal.aborted) throw new HostError('RUN_CANCELLED');
          return await session.connection.request('tools/call', { name: tool.name, arguments: data }, 60_000, signal);
        });
      }

      return await connect(server, signal, executorKey, async (connection) => {
        const cached = httpDiscoverCache.get(server.id);
        let currentTools: McpToolEntry[];
        let currentProtocol: string;
        const cacheHit =
          httpDiscoverCacheMs > 0 &&
          Boolean(cached) &&
          cached!.serverVersion === server.version &&
          cached!.environmentIdentity === server.environmentIdentity &&
          Date.now() - cached!.fetchedAt < httpDiscoverCacheMs;
        if (cacheHit && cached && !isArgumentsInvalidForCachedMatch(cached.tools, tool.name, data)) {
          const init = await initializeConnection(connection);
          currentProtocol = init.protocol;
          currentTools = cached.tools;
        } else {
          if (cacheHit) {
            httpDiscoverCache.delete(server.id);
          }
          const current = await discover(connection, server.id);
          currentProtocol = current.protocol;
          currentTools = current.tools;
          if (httpDiscoverCacheMs > 0) {
            httpDiscoverCache.set(server.id, {
              serverVersion: server.version,
              environmentIdentity: server.environmentIdentity,
              protocol: current.protocol,
              tools: current.tools,
              fetchedAt: Date.now(),
            });
          }
        }
        await reconcileDiscoveredTool(server, tool, currentTools, currentProtocol, data, revalidate, onRiskEscalated);
        return connection.request('tools/call', { name: tool.name, arguments: data }, 60_000, signal);
      });
    } catch (error) {
      let enriched: unknown = error;
      if (
        error instanceof HostError &&
        (error.code === 'MCP_TOOL_ERROR' || error.code === 'MCP_RATE_LIMITED') &&
        (!error.details?.toolName || !error.details?.serverName)
      ) {
        enriched = new HostError(error.code, {
          toolName: tool.name,
          serverName: server.name,
          ...error.details,
        });
      }
      logMcpDiagnostic(`invoke:${tool.name}`, server, enriched);
      throw enriched;
    }
  }

  function parseUiResourceResponse(uri: string, res: Data): { uri: string; mimeType: string; html: string } {
    const contents = Array.isArray(res.contents) ? res.contents : [];
    const first = contents.find(
      (item) => item && typeof item === 'object' && typeof (item as Data).text === 'string',
    ) as Data | undefined;
    if (!first || typeof first.text !== 'string') throw new HostError('MCP_RESOURCE_UNAVAILABLE');
    const mimeType =
      typeof first.mimeType === 'string' && first.mimeType.trim() ? first.mimeType.trim() : 'text/html;profile=mcp-app';
    const baseMime = mimeType.toLowerCase().split(';')[0]?.trim();
    if (baseMime !== 'text/html') throw new HostError('MCP_RESOURCE_UNSUPPORTED_MIME');
    if (Buffer.byteLength(first.text, 'utf8') > 512_000) throw new HostError('MCP_RESOURCE_TOO_LARGE');
    return { uri, mimeType, html: first.text };
  }

  async function readResource(
    serverId: string,
    uri: string,
    signal: AbortSignal | undefined,
    executorKey = 'host',
  ): Promise<{ uri: string; mimeType: string; html: string }> {
    if (!uri.startsWith('ui://') || uri.length > 2000) throw new HostError('MCP_RESOURCE_URI_INVALID');
    const server = get(serverId);
    requireCurrent(server);
    if (server.transport === 'stdio') {
      return stdioPool.withPooled(server, signal, async (session) => {
        const res = await session.connection.request('resources/read', { uri }, 15_000, signal);
        return parseUiResourceResponse(uri, res);
      });
    }
    return connect(server, signal, executorKey, async (connection) => {
      await initializeConnection(connection);
      const res = await connection.request('resources/read', { uri }, 15_000, signal);
      return parseUiResourceResponse(uri, res);
    });
  }

  function recordAuthRequired(
    serverId: string,
    code: 'MCP_AUTH_REQUIRED' | 'MCP_AUTH_EXPIRED',
    runId?: string,
  ):
    | {
        serverId: string;
        serverName: string;
        code: 'MCP_AUTH_REQUIRED' | 'MCP_AUTH_EXPIRED';
        detectedAt: number;
      }
    | undefined {
    const current = store.get<McpServerRecord>(table, serverId);
    if (!current || current.status === 'removed') return undefined;
    const detectedAt = Date.now();
    const record = {
      serverId: current.id,
      serverName: current.name,
      code,
      detectedAt,
    };
    store.put<McpServerRecord>(table, {
      ...current,
      status: code,
      oauthLastError: code,
      ...(current.authKind === 'oauth'
        ? { oauthStatus: code === 'MCP_AUTH_EXPIRED' ? ('expired' as const) : ('error' as const) }
        : {}),
      mcpAuthRequired: { ...record, ...(runId ? { runId } : {}) },
      updatedAt: detectedAt,
    });
    return record;
  }

  function close() {
    stdioPool.closeAll();
    for (const key of [...connections.keys()]) stop(key);
    oauth.close();
  }

  return { handlers, listTools, find, getServer, invoke, readResource, recordAuthRequired, close };
}
