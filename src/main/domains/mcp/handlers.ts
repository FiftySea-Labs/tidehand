import { APP_CATALOG } from '../../../shared/app-catalog';
import { HostError, type Data, type Handlers, type Item, type Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { bool, optionalText, text, version } from '../common';
import type { McpTransport } from '../mcp-http';
import type { McpOAuthManager } from '../mcp-oauth';
import { probeLocalRuntimes, resolveExecutableBinary } from '../mcp-runtime';
import { fingerprintMcpTools } from '../mcp-schema';
import type { SecretRedactionRegistry } from '../vault-redaction-registry';
import { createMcpImportExportHandlers } from './import-export';
import { discover, extractSanitizedErrorDetail, logMcpDiagnostic, normalizeServerRow } from './protocol';
import { retrustMcpCommand, saveMcpServer } from './save-server';
import type { DomainSecrets, McpServerRecord } from './types';

function countOptedOutExecutors(store: Store, serverId: string): number {
  const optOuts = store.list<Item & { serverId?: string; executor?: { kind?: string; id?: string } }>(
    STORE_TABLES.mcp_server_optouts,
  );
  let count = 0;
  for (const row of optOuts) {
    if (row.serverId !== serverId || !row.executor?.id) continue;
    const scope = row.executor.kind === 'flow' ? STORE_TABLES.flows : STORE_TABLES.bots;
    const target = store.get<Item & { archived?: boolean; deleted?: boolean }>(scope, row.executor.id);
    if (target && !target.archived && !target.deleted) count++;
  }
  return count;
}

export interface CreateMcpHandlersDeps {
  store: Store;
  secrets?: DomainSecrets;
  oauth: McpOAuthManager;
  redactionRegistry?: SecretRedactionRegistry;
  testingServerIds: Set<string>;
  get: (serverId: string) => McpServerRecord;
  stop: (serverId: string) => void;
  evictPools: (serverId: string) => void;
  orphanPendingBoots: (serverId: string) => void;
  connect: <T>(
    server: McpServerRecord,
    signal: AbortSignal | undefined,
    executorKey: string,
    work: (connection: McpTransport) => Promise<T>,
    allowDisabled?: boolean,
  ) => Promise<T>;
}

export function createMcpHandlers(deps: CreateMcpHandlersDeps): Handlers {
  const {
    store,
    secrets,
    oauth,
    redactionRegistry,
    testingServerIds,
    get,
    stop,
    evictPools,
    orphanPendingBoots,
    connect,
  } = deps;

  const requested = (input: Data) => {
    const server = get(text(input.serverId ?? input.id, 'serverId', 200));
    version(server, input.expectedVersion);
    return server;
  };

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
      optedOutCount: countOptedOutExecutors(store, server.id),
    };
  }

  const saveServerPublic = async (input: Data) => {
    const saved = await saveMcpServer({ store, secrets, oauth, redactionRegistry, get, requested, stop }, input);
    return publicView(saved);
  };

  return {
    'apps.catalog': () => {
      const installed = store
        .list<McpServerRecord>(STORE_TABLES.mcp_servers)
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
        .list<McpServerRecord>(STORE_TABLES.mcp_servers)
        .filter((row) => row.status !== 'removed')
        .map(publicView),

    'tools.save': saveServerPublic,

    'tools.setEnabled': (input) => {
      const server = requested(input);
      const enabled = bool(input.enabled, 'enabled');
      if (!enabled) stop(server.id);
      return publicView(
        store.put<McpServerRecord>(STORE_TABLES.mcp_servers, {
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
      const saved = store.put<McpServerRecord>(STORE_TABLES.mcp_servers, updated);
      orphanPendingBoots(server.id);
      return publicView(saved);
    },

    'tools.setProgressiveDiscovery': (input) => {
      const server = requested(input);
      const mode = input.mode;
      if (mode !== 'auto' && mode !== 'always' && mode !== 'never') {
        throw new HostError('INVALID_FIELD', { field: 'mode' });
      }
      const saved = store.put<McpServerRecord>(STORE_TABLES.mcp_servers, {
        ...server,
        progressiveDiscovery: mode,
        version: server.version + 1,
        updatedAt: Date.now(),
      });
      orphanPendingBoots(server.id);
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
      const saved = store.put<McpServerRecord>(STORE_TABLES.mcp_servers, updated);
      orphanPendingBoots(server.id);
      return publicView(saved);
    },

    'tools.delete': async (input) => {
      const server = requested(input);
      stop(server.id);
      oauth.cancelFlow(server.id);
      store.put<McpServerRecord>(STORE_TABLES.mcp_servers, {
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
      if (server.secretRef) {
        redactionRegistry?.unregisterPrefix(server.secretRef);
        await secrets?.remove(server.secretRef).catch(() => {});
      }
      if (server.oauthRef) await secrets?.remove(server.oauthRef).catch(() => {});
      await oauth.clearDcrClient(server.id);
      return { id: server.id };
    },

    'tools.testConnection': async (input) => {
      const server = requested(input);
      evictPools(server.id);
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
          store.put<McpServerRecord>(STORE_TABLES.mcp_servers, {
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
        const latest = store.get<McpServerRecord>(STORE_TABLES.mcp_servers, server.id);
        if (
          latest &&
          latest.status !== 'removed' &&
          latest.environmentIdentity === server.environmentIdentity &&
          (latest.status !== failure.code || latest.lastErrorDetail !== detail)
        ) {
          store.put<McpServerRecord>(STORE_TABLES.mcp_servers, {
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

    'tools.retrustCommand': (input) => publicView(retrustMcpCommand({ store, requested, stop }, input)),

    ...createMcpImportExportHandlers({ store, saveServerPublic }),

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
        store.put<McpServerRecord>(STORE_TABLES.mcp_servers, {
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
        store.put<McpServerRecord>(STORE_TABLES.mcp_servers, {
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
}
