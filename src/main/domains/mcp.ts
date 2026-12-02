import type { TrackProcess } from '../runtime/process-registry';
import { realpathSync, statSync } from 'node:fs';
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
import { bool, digest, id, object, optionalText, text, version } from './common';
import { HttpMcpConnection, normalizeRemoteMcpUrl, sanitizeUrlForLog, type McpTransport } from './mcp-http';
import { McpOAuthManager, McpOAuthProxy } from './mcp-oauth';
import { probeLocalRuntimes, resolveExecutableBinary } from './mcp-runtime';
import { normalizeToolDescription, normalizeToolInputSchema, validateToolArguments } from './mcp-schema';
import { StdioConnection } from './stdio';

export type McpToolEntry = ToolDefinition & {
  qualifiedName: string;
  schemaDigest: string;
  uiResourceUri?: string;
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
  // Shared metadata
  enabled: boolean;
  status: string;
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

async function discover(connection: McpTransport, serverId: string) {
  const { protocol, capabilities } = await initializeConnection(connection);
  if (!capabilities.tools) return { tools: [], protocol };
  const revision = connection.directoryVersion;
  const tools = new Map<string, McpToolEntry>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_TOOL_PAGES; page++) {
    const result = await connection.request('tools/list', cursor ? { cursor } : {});
    if (!Array.isArray(result.tools)) {
      throw new HostError('MCP_INVALID_FRAME', { method: 'tools/list', reason: 'tools_not_array' });
    }
    if (tools.size + result.tools.length > MAX_TOOL_COUNT) {
      throw new HostError('MCP_DIRECTORY_LIMIT', { count: tools.size + result.tools.length, maxTools: MAX_TOOL_COUNT });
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
      const uiResourceUri = rawUri && rawUri.startsWith('ui://') && rawUri.length <= 2000 ? rawUri : undefined;
      tools.set(name, {
        name,
        description,
        inputSchema,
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
      if (revision !== connection.directoryVersion) throw new HostError('MCP_DIRECTORY_CHANGED');
      return { tools: [...tools.values()], protocol };
    }
    if (seen.has(cursor)) throw new HostError('MCP_INVALID_CURSOR');
    seen.add(cursor);
  }
  throw new HostError('MCP_DIRECTORY_LIMIT', { maxPages: MAX_TOOL_PAGES });
}

function normalizeServerRow(row: McpServerRecord): McpServerRecord {
  const transport: McpTransportKind = row.transport === 'http' ? 'http' : 'stdio';
  return { ...row, transport };
}

function toolsFingerprint(tools: McpToolEntry[]): string {
  return digest(
    [...tools]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((tool) => [
        tool.name,
        tool.qualifiedName,
        tool.schemaDigest,
        tool.description ?? null,
        tool.inputSchema ?? null,
        tool.annotations ?? null,
        tool.uiResourceUri ?? null,
      ]),
  );
}

export interface CreateMcpOptions {
  fetchImpl?: typeof fetch;
  oauthCallbackPort?: number;
}

export function createMcp(store: Store, secrets?: DomainSecrets, track?: TrackProcess, options?: CreateMcpOptions) {
  const table = 'mcp_servers';
  const connections = new Map<string, Set<McpTransport>>();
  const fetchImpl = options?.fetchImpl ?? fetch;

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
      store.put<McpServerRecord>(table, {
        ...current,
        oauthStatus: patch.oauthStatus as McpServerRecord['oauthStatus'],
        oauthExpiresAt: patch.oauthExpiresAt,
        oauthLastError: patch.oauthLastError,
        ...(patch.oauthRef ? { oauthRef: patch.oauthRef } : {}),
        status:
          patch.oauthStatus === 'expired'
            ? 'MCP_AUTH_EXPIRED'
            : patch.oauthStatus === 'signed_in' && current.status === 'MCP_AUTH_REQUIRED'
              ? 'configured'
              : current.status,
        version: isSilentRefresh ? current.version : current.version + 1,
        updatedAt: Date.now(),
      });
    },
    fetchImpl,
    options?.oauthCallbackPort,
  );

  const proxy: McpOAuthProxy = new McpOAuthProxy(
    async (routeKey) => {
      const candidate = store
        .list<McpServerRecord>(table)
        .map(normalizeServerRow)
        .find(
          (row) =>
            row.status !== 'removed' &&
            row.enabled &&
            row.transport === 'http' &&
            row.accountKey &&
            proxy.routeKeyFor(row.id, row.accountKey) === routeKey,
        );
      if (!candidate || !candidate.url) return undefined;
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
    },
    oauth,
    fetchImpl,
  );

  function requireCurrent(server: McpServerRecord) {
    const latest = get(server.id);
    if (latest.version !== server.version || !latest.enabled) throw new HostError('MCP_SERVER_CHANGED');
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

  function stop(serverId: string) {
    for (const connection of connections.get(serverId) ?? []) connection.stop('MCP_SERVER_CHANGED');
    connections.delete(serverId);
  }

  async function connect<T>(
    server: McpServerRecord,
    signal: AbortSignal | undefined,
    executorKey: string,
    work: (connection: McpTransport) => Promise<T>,
  ) {
    let connection: McpTransport;
    if (server.transport === 'http') {
      requireCurrent(server);
      if (!server.url || !server.accountKey) throw new HostError('MCP_URL_INVALID');
      if (server.authKind === 'oauth' || server.authKind === 'headers' || server.secretRef) {
        // Route authenticated HTTP MCP servers through the local OAuth/header proxy so
        // upstream credentials never leave the host process and 401 refresh is unified.
        const endpoint = await proxy.endpointFor(server.id, server.accountKey, executorKey);
        connection = new HttpMcpConnection(endpoint.url, { Authorization: `Bearer ${endpoint.bearer}` }, signal, fetch);
      } else {
        connection = new HttpMcpConnection(server.url, server.headers ?? {}, signal, fetchImpl);
      }
    } else {
      const credentialJson = server.secretRef && (await secrets?.get(server.secretRef));
      if (server.secretRef && !credentialJson) throw new HostError('MCP_SECRET_UNAVAILABLE');
      const sensitive = credentialJson ? environment(JSON.parse(credentialJson), true) : {};
      requireCurrent(server);
      const env: NodeJS.ProcessEnv = {
        PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
        LANG: 'en_US.UTF-8',
        ...server.env,
        ...sensitive,
      };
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

  const view = ({
    secretRef: _secretRef,
    oauthRef: _oauthRef,
    commandFingerprint: _commandFingerprint,
    environmentIdentity: _environmentIdentity,
    ...server
  }: McpServerRecord) =>
    normalizeServerRow({
      ...server,
      secretRef: undefined,
      oauthRef: undefined,
      commandFingerprint: '',
      environmentIdentity: '',
    });

  function publicView(server: McpServerRecord) {
    const {
      secretRef: _s,
      oauthRef: _o,
      commandFingerprint: _f,
      environmentIdentity: _e,
      ...rest
    } = normalizeServerRow(server);
    return rest;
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
        const replacingSecrets = Object.hasOwn(input, 'secretHeaders');
        const supplied = replacingSecrets ? parseHeaders(input.secretHeaders, true) : {};
        const secretHeaderNames = replacingSecrets ? Object.keys(supplied) : (previous?.secretHeaderNames ?? []);
        if (secretHeaderNames.some((key) => Object.keys(headers).some((h) => h.toLowerCase() === key.toLowerCase()))) {
          throw new HostError('MCP_HEADER_INVALID');
        }
        const secretRef = replacingSecrets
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
        if (previous?.secretRef && !unchanged && !replacingSecrets) {
          throw new HostError('MCP_SECRET_CONFIRM_REQUIRED');
        }
        if (replacingSecrets && secretRef) {
          if (!secrets) throw new HostError('MCP_SECRET_UNAVAILABLE');
          await secrets.set(secretRef, JSON.stringify(supplied));
        }

        const urlChanged = previous && previous.url !== normalized.upstreamUrl;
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
          if (replacingSecrets && secretRef) await secrets?.remove(secretRef).catch(() => {});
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
        }
        return publicView(saved);
      }

      // Stdio transport (backwards-compatible with F11 v1 plus bare command resolution)
      const binary = resolveExecutableBinary(input.command);
      const cwd = inspectDirectory(optionalText(input.cwd, 'cwd', 4096) ?? dirname(binary.command));
      const args = parseArguments(input.args);
      const env = input.env === undefined ? (previous?.env ?? {}) : environment(input.env, false);
      const replacingSecrets = Object.hasOwn(input, 'secretEnv');
      const supplied = replacingSecrets ? environment(input.secretEnv, true) : {};
      const secretNames = replacingSecrets ? Object.keys(supplied) : (previous?.secretNames ?? []);
      if (secretNames.some((key) => Object.hasOwn(env, key))) throw new HostError('MCP_ENV_INVALID');
      const secretRef = replacingSecrets ? (secretNames.length ? 'mcp-env:' + id() : undefined) : previous?.secretRef;
      const identity = digest([binary.commandFingerprint, cwd, args, env, secretRef]);
      const unchanged = previous && previous.transport === 'stdio' && previous.environmentIdentity === identity;
      if (previous?.secretRef && !unchanged && !replacingSecrets) throw new HostError('MCP_SECRET_CONFIRM_REQUIRED');
      if (replacingSecrets && secretRef) {
        if (!secrets) throw new HostError('MCP_SECRET_UNAVAILABLE');
        await secrets.set(secretRef, JSON.stringify(supplied));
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
            updatedAt: Date.now(),
          });
        });
      } catch (error) {
        if (replacingSecrets && secretRef) await secrets?.remove(secretRef).catch(() => {});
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
      return publicView(store.put<McpServerRecord>(table, updated));
    },

    'tools.setProgressiveDiscovery': (input) => {
      const server = requested(input);
      const mode = input.mode;
      if (mode !== 'auto' && mode !== 'always' && mode !== 'never') {
        throw new HostError('INVALID_FIELD', { field: 'mode' });
      }
      return publicView(
        store.put<McpServerRecord>(table, {
          ...server,
          progressiveDiscovery: mode,
          version: server.version + 1,
          updatedAt: Date.now(),
        }),
      );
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
      return publicView(store.put<McpServerRecord>(table, updated));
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
        version: server.version + 1,
        updatedAt: Date.now(),
      });
      if (server.secretRef) await secrets?.remove(server.secretRef).catch(() => {});
      if (server.oauthRef) await secrets?.remove(server.oauthRef).catch(() => {});
      return { id: server.id };
    },

    'tools.testConnection': async (input) => {
      const server = requested(input);
      try {
        const found = await connect(server, undefined, 'test', (connection) => discover(connection, server.id));
        const latest = get(server.id);
        if (latest.environmentIdentity !== server.environmentIdentity || !latest.enabled) {
          throw new HostError('MCP_SERVER_CHANGED');
        }
        // Keep storage version stable when a connection probe confirms no material
        // change in readiness, negotiated protocol, or discovered tool schemas.
        if (
          latest.status === 'ready' &&
          latest.protocol === found.protocol &&
          toolsFingerprint(latest.tools) === toolsFingerprint(found.tools)
        ) {
          return publicView(latest);
        }
        return publicView(
          store.put<McpServerRecord>(table, {
            ...latest,
            ...found,
            status: 'ready',
            version: latest.version + 1,
            updatedAt: Date.now(),
          }),
        );
      } catch (error) {
        logMcpDiagnostic('testConnection', server, error);
        const failure = error instanceof HostError ? error : new HostError('MCP_CONNECTION_FAILED');
        const latest = store.get<McpServerRecord>(table, server.id);
        if (
          latest &&
          latest.status !== 'removed' &&
          latest.environmentIdentity === server.environmentIdentity &&
          latest.status !== failure.code
        ) {
          store.put<McpServerRecord>(table, {
            ...latest,
            status: failure.code,
            version: latest.version + 1,
            updatedAt: Date.now(),
          });
        }
        throw failure;
      }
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
          version: latest.version + 1,
          updatedAt: Date.now(),
        }),
      );
    },
  };

  function listTools() {
    return store
      .list<McpServerRecord>(table)
      .map(normalizeServerRow)
      .filter((row) => row.enabled && row.status === 'ready')
      .flatMap((server) => {
        const disabled = new Set(server.disabledTools ?? []);
        return server.tools.filter((tool) => !disabled.has(tool.name)).map((tool) => ({ server, tool }));
      });
  }

  function find(name: string) {
    return listTools().find((item) => item.tool.qualifiedName === name);
  }

  function getServer(serverId: string) {
    return get(serverId);
  }

  async function proxyEndpoint(serverId: string, executorKey: string) {
    const server = get(serverId);
    if (server.transport !== 'http' || !server.accountKey) throw new HostError('MCP_PROXY_UNAVAILABLE');
    return proxy.endpointFor(server.id, server.accountKey, executorKey);
  }

  async function invoke(
    found: NonNullable<ReturnType<typeof find>>,
    data: Data,
    signal: AbortSignal,
    revalidate: () => void,
    executorKey = 'host',
  ) {
    validateToolArguments(data, found.tool.inputSchema);
    const { server, tool } = found;
    try {
      return await connect(server, signal, executorKey, async (connection) => {
        const current = await discover(connection, server.id);
        const match = current.tools.find((item) => item.name === tool.name);
        if (!match || tool.schemaDigest !== match.schemaDigest) {
          const latest = get(server.id);
          store.put<McpServerRecord>(table, {
            ...latest,
            ...current,
            status: 'MCP_DIRECTORY_CHANGED',
            tools: current.tools,
            version: latest.version + 1,
            updatedAt: Date.now(),
          });
          throw new HostError('MCP_DIRECTORY_CHANGED', { toolName: tool.name });
        }
        requireCurrent(server);
        revalidate();
        return connection.request('tools/call', { name: tool.name, arguments: data }, 60_000);
      });
    } catch (error) {
      logMcpDiagnostic(`invoke:${tool.name}`, server, error);
      throw error;
    }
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
    return connect(server, signal, executorKey, async (connection) => {
      await initializeConnection(connection);
      const res = await connection.request('resources/read', { uri }, 15_000);
      const contents = Array.isArray(res.contents) ? res.contents : [];
      const first = contents.find(
        (item) => item && typeof item === 'object' && typeof (item as Data).text === 'string',
      ) as Data | undefined;
      if (!first || typeof first.text !== 'string') throw new HostError('MCP_RESOURCE_UNAVAILABLE');
      const mimeType =
        typeof first.mimeType === 'string' && first.mimeType.trim()
          ? first.mimeType.trim()
          : 'text/html;profile=mcp-app';
      const baseMime = mimeType.toLowerCase().split(';')[0]?.trim();
      if (baseMime !== 'text/html') throw new HostError('MCP_RESOURCE_UNSUPPORTED_MIME');
      if (Buffer.byteLength(first.text, 'utf8') > 512_000) throw new HostError('MCP_RESOURCE_TOO_LARGE');
      return { uri, mimeType, html: first.text };
    });
  }

  function close() {
    for (const key of connections.keys()) stop(key);
    oauth.close();
    proxy.close();
  }

  // Keep view helper unused-free for type clarity.
  void view;

  return { handlers, listTools, find, getServer, proxyEndpoint, invoke, readResource, close };
}
