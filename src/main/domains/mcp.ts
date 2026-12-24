import { homedir, tmpdir } from 'node:os';
import { HostError, type Data, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { buildModelProxyEnv } from '../models/proxy-env';
import type { TrackProcess } from '../runtime/process-registry';
import { createHttpSessionPool, HttpMcpConnection, type McpTransport } from './mcp-http';
import { createAuthorizedMcpFetch, McpOAuthManager, type AuthorizedMcpTarget } from './mcp-oauth';
import { buildTrustedRuntimePath, resolveExecutableBinary } from './mcp-runtime';
import { collectSortedReadyMcpTools, type McpToolDriftSummary } from './mcp-schema';
import { createStdioPool } from './mcp-stdio-pool';
import { createMcpHandlers } from './mcp/handlers';
import {
  discover,
  environment,
  inspectDirectory,
  listServerTools,
  logMcpDiagnostic,
  normalizeServerRow,
  parseHeaders,
  parseUiResourceResponse,
} from './mcp/protocol';
import { createMcpToolReconciler, isArgumentsInvalidForCachedMatch } from './mcp/reconcile';
import type {
  CreateMcpOptions,
  DomainSecrets,
  McpProgressiveDiscoveryMode,
  McpServerRecord,
  McpToolDriftReason,
  McpToolEntry,
} from './mcp/types';
import { StdioConnection } from './stdio';

export type {
  CreateMcpOptions,
  DomainSecrets,
  McpProgressiveDiscoveryMode,
  McpServerRecord,
  McpToolDriftReason,
  McpToolDriftSummary,
  McpToolEntry,
};

const DEFAULT_STDIO_IDLE_MS = 120_000;
const DEFAULT_HTTP_IDLE_MS = 120_000;
const DEFAULT_HTTP_DISCOVER_CACHE_MS = 5 * 60 * 1000;

function recoverLegacyMcpServers(store: Store) {
  // Automatically recover any legacy MCP servers persisted in `MCP_DIRECTORY_CHANGED`
  // or carrying stale per-tool `schemaReviewRequired` flags from earlier builds so users
  // never need to manually re-test connections after upgrading.
  for (const raw of store.list<McpServerRecord>(STORE_TABLES.mcp_servers)) {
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
      store.put<McpServerRecord>(STORE_TABLES.mcp_servers, {
        ...raw,
        status:
          raw.status === 'MCP_DIRECTORY_CHANGED' ? (cleanedTools.length > 0 ? 'ready' : 'configured') : raw.status,
        lastErrorDetail: raw.status === 'MCP_DIRECTORY_CHANGED' ? undefined : raw.lastErrorDetail,
        tools: cleanedTools,
        updatedAt: Date.now(),
      });
    }
  }
}

export function createMcp(store: Store, secrets?: DomainSecrets, track?: TrackProcess, options?: CreateMcpOptions) {
  const connections = new Map<string, Set<McpTransport>>();
  const testingServerIds = new Set<string>();
  const stdioIdleMs = options?.stdioIdleMs ?? DEFAULT_STDIO_IDLE_MS;
  const httpIdleMs = options?.httpIdleMs ?? DEFAULT_HTTP_IDLE_MS;
  const httpDiscoverCacheMs = options?.httpDiscoverCacheMs ?? DEFAULT_HTTP_DISCOVER_CACHE_MS;
  const fetchImpl = options?.fetchImpl;

  recoverLegacyMcpServers(store);

  function get(serverId: string): McpServerRecord {
    const raw = store.get<McpServerRecord>(STORE_TABLES.mcp_servers, serverId);
    if (!raw || raw.status === 'removed') throw new HostError('MCP_SERVER_NOT_FOUND');
    return normalizeServerRow(raw);
  }

  const oauth = new McpOAuthManager(
    secrets,
    (serverId, patch) => {
      const current = store.get<McpServerRecord>(STORE_TABLES.mcp_servers, serverId);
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
      store.put<McpServerRecord>(STORE_TABLES.mcp_servers, {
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
    const rawRow = store.get<McpServerRecord>(STORE_TABLES.mcp_servers, serverId);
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

  function createHttpConnection(
    server: McpServerRecord,
    signal?: AbortSignal,
    allowDisabled = false,
  ): HttpMcpConnection {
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
      return new HttpMcpConnection(server.url, {}, signal, authorizedFetch, options?.lookupImpl);
    }
    return new HttpMcpConnection(server.url, server.headers ?? {}, signal, fetchImpl, options?.lookupImpl);
  }

  const httpPoolTarget = (server: McpServerRecord) => ({
    serverId: server.id,
    fingerprint: `${server.version}:${server.environmentIdentity}`,
    server,
  });
  const httpPool = createHttpSessionPool<ReturnType<typeof httpPoolTarget>, McpToolEntry>({
    httpIdleMs,
    createConnection: ({ server }) => createHttpConnection(server, undefined, false),
    discover: (connection, { server }, signal) => discover(connection, server.id, signal),
    requireCurrent: ({ server }) => requireCurrent(server),
  });
  const stdioPool = createStdioPool({ stdioIdleMs, track, buildStdioEnv, discover, requireCurrent });
  const orphanPendingBoots = (serverId: string) => {
    stdioPool.orphanPendingBoot(serverId, 'MCP_SERVER_CHANGED');
    httpPool.orphanPendingBoot(serverId, 'MCP_SERVER_CHANGED');
  };
  const evictPools = (serverId: string) => {
    httpPool.evict(serverId, 'MCP_SERVER_CHANGED');
    stdioPool.evict(serverId, 'MCP_SERVER_CHANGED');
  };

  function stop(serverId: string) {
    evictPools(serverId);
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
      connection = createHttpConnection(server, signal, allowDisabled);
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

  const handlers = createMcpHandlers({
    store,
    secrets,
    oauth,
    redactionRegistry: options?.redactionRegistry,
    testingServerIds,
    get,
    stop,
    evictPools,
    orphanPendingBoots,
    connect,
  });

  const { reconcileDiscoveredTool } = createMcpToolReconciler({
    store,
    get,
    requireCurrent,
    invalidateHttpToolsCache: (serverId) => httpPool.invalidateToolsCache(serverId),
  });

  function listTools() {
    return collectSortedReadyMcpTools(store.list<McpServerRecord>(STORE_TABLES.mcp_servers).map(normalizeServerRow));
  }

  function find(name: string) {
    return listTools().find((item) => item.tool.qualifiedName === name);
  }

  function getServer(serverId: string) {
    return get(serverId);
  }

  function withServerPool<T>(
    server: McpServerRecord,
    signal: AbortSignal | undefined,
    work: (
      session: {
        connection: McpTransport;
        protocol: string;
        hasToolsCapability: boolean;
        tools: McpToolEntry[];
        directoryVersion: number;
        toolsFetchedAt?: number;
      },
      freshlyDiscovered: boolean,
    ) => Promise<T>,
  ): Promise<T> {
    return server.transport === 'stdio'
      ? stdioPool.withPooled(server, signal, (session) => work(session, false))
      : httpPool.withPooledRetry(httpPoolTarget(server), signal, (session, meta) =>
          work(session, meta.freshlyDiscovered),
        );
  }

  async function invoke(
    found: NonNullable<ReturnType<typeof find>>,
    data: Data,
    signal: AbortSignal,
    revalidate: (context?: { driftApproved?: boolean; trustedBypass?: boolean }) => void,
    _executorKey = 'host',
    onRiskEscalated?: (
      updatedTool: McpToolEntry,
      driftSummary: McpToolDriftSummary,
    ) => Promise<'human_approved' | 'trusted_bypass' | undefined> | Promise<void>,
  ) {
    const { server, tool } = found;
    if (signal.aborted) throw new HostError('RUN_CANCELLED');
    try {
      const discovered = await withServerPool(server, signal, async (session, freshlyDiscovered) => {
        const needsRefresh =
          server.transport === 'stdio'
            ? session.directoryVersion !== session.connection.directoryVersion ||
              isArgumentsInvalidForCachedMatch(session.tools, tool.name, data)
            : !freshlyDiscovered &&
              (httpDiscoverCacheMs <= 0 ||
                session.directoryVersion !== session.connection.directoryVersion ||
                Date.now() - (session.toolsFetchedAt ?? 0) >= httpDiscoverCacheMs ||
                !session.tools.some((item) => item.name === tool.name) ||
                isArgumentsInvalidForCachedMatch(session.tools, tool.name, data));
        if (needsRefresh) {
          session.tools = await listServerTools(session.connection, server.id, session.hasToolsCapability, signal);
          session.directoryVersion = session.connection.directoryVersion;
          if (server.transport === 'http') session.toolsFetchedAt = Date.now();
        }
        return { tools: session.tools, protocol: session.protocol };
      });
      if (signal.aborted) throw new HostError('RUN_CANCELLED');
      // Release the discovery pool lease BEFORE reconcileDiscoveredTool / onRiskEscalated so
      // potentially long human approval waits never pin a pooled stdio or HTTP session slot.
      const args = await reconcileDiscoveredTool(
        server,
        tool,
        discovered.tools,
        discovered.protocol,
        data,
        revalidate,
        onRiskEscalated,
      );
      if (signal.aborted) throw new HostError('RUN_CANCELLED');
      return await withServerPool(server, signal, async (session) => {
        if (signal.aborted) throw new HostError('RUN_CANCELLED');
        return await session.connection.request('tools/call', { name: tool.name, arguments: args }, 60_000, signal);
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

  async function readResource(
    serverId: string,
    uri: string,
    signal: AbortSignal | undefined,
    _executorKey = 'host',
  ): Promise<{ uri: string; mimeType: string; html: string }> {
    if (!uri.startsWith('ui://') || uri.length > 2000) throw new HostError('MCP_RESOURCE_URI_INVALID');
    const server = get(serverId);
    requireCurrent(server);
    return withServerPool(server, signal, async (session) => {
      const res = await session.connection.request('resources/read', { uri }, 15_000, signal);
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
    const current = store.get<McpServerRecord>(STORE_TABLES.mcp_servers, serverId);
    if (!current || current.status === 'removed') return undefined;
    const detectedAt = Date.now();
    const record = {
      serverId: current.id,
      serverName: current.name,
      code,
      detectedAt,
    };
    store.put<McpServerRecord>(STORE_TABLES.mcp_servers, {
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
    httpPool.closeAll();
    stdioPool.closeAll();
    for (const key of [...connections.keys()]) stop(key);
    oauth.close();
  }

  return { handlers, listTools, find, getServer, invoke, readResource, recordAuthRequired, close };
}
