import { isAbsolute } from 'node:path';
import {
  HostError,
  type Handlers,
  type Item,
  type ObjectRef,
  type Run,
  type Runs,
  type Store,
} from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { BUILTIN_BROWSER_SPECS, isAnyBrowserToolName } from '../../integrations/browser';
import { COMPUTER_USE_GRANT_NAME, isComputerToolName } from '../../integrations/computer-use';
import { id, integer, optionalText, text, version } from '../common';
import type { createMcp, McpServerRecord } from '../mcp';
import { checkExecutor, executorRef } from '../skills';
import { assertSafeDirectoryRootSync } from '../workspace/path-policy';
import { directoryIdentity, READ_FILE_SPEC } from '../workspace-tools';

export const LEDGER_TABLE = 'tool_receipts';
export const GRANTS_TABLE = 'grants';
export const MCP_OPTOUTS_TABLE = 'mcp_server_optouts';
export const COMPUTER_OPTOUTS_TABLE = 'computer_use_optouts';

export type Grant = Item & {
  version: number;
  executor: ObjectRef;
  toolName: string;
  resourcePath?: string;
  resourceIdentity?: string;
  ruleId?: string;
  purpose?: string;
  access: 'read' | 'write';
  expiresAt?: number;
  revoked: boolean;
  schemaDigest?: string;
  serverIdentity?: string;
  updatedAt: number;
};

export type Receipt = Item & {
  runId: string;
  attemptId: string;
  toolCallId: string;
  toolName: string;
  fingerprint: string;
  status: 'waiting' | 'intent' | 'confirmed' | 'failed' | 'unknown';
  error?: string;
  updatedAt: number;
};

export type McpServerOptOut = Item & {
  executor: ObjectRef;
  serverId: string;
  disabledAt: number;
};

export type ComputerUseOptOut = Item & {
  executor: ObjectRef;
  disabledAt: number;
};

export function mcpOptOutKey(executor: ObjectRef, serverId: string): string {
  return `${executor.kind}:${executor.id}:${serverId}`;
}

export function computerOptOutKey(executor: ObjectRef): string {
  return `${executor.kind}:${executor.id}`;
}

export function relevantGrant(grant: Grant, run: Run): boolean {
  const { executor, origin, trigger } = run.request;
  const ruleId = typeof origin?.scheduleId === 'string' ? origin.scheduleId : undefined;
  return (
    !grant.revoked &&
    (grant.expiresAt === undefined || grant.expiresAt > Date.now()) &&
    grant.executor.kind === executor.kind &&
    grant.executor.id === executor.id &&
    (!grant.purpose || grant.purpose === trigger) &&
    (!grant.ruleId || grant.ruleId === ruleId)
  );
}

/**
 * Checks whether a stored grant is active for an executor outside a specific
 * schedule-rule or narrow trigger-purpose context (e.g. interactive MCP Apps).
 */
export function isGrantActiveForExecutor(
  grant: {
    revoked?: boolean;
    expiresAt?: number;
    executor?: { kind?: string; id?: string };
    ruleId?: string;
    purpose?: string;
  },
  executor: ObjectRef,
  nowMs = Date.now(),
): boolean {
  return (
    !grant.revoked &&
    (grant.expiresAt === undefined || grant.expiresAt > nowMs) &&
    grant.executor?.kind === executor.kind &&
    grant.executor?.id === executor.id &&
    !grant.ruleId &&
    !grant.purpose
  );
}

export function listRunGrants(store: Store, run: Run): Grant[] {
  return store.list<Grant>(GRANTS_TABLE).filter((row) => relevantGrant(row, run));
}

export function isMcpServerOptedOut(store: Store, executor: ObjectRef, serverId: string): boolean {
  return Boolean(store.get<McpServerOptOut>(MCP_OPTOUTS_TABLE, mcpOptOutKey(executor, serverId)));
}

export function isComputerUseOptedOut(store: Store, executor: ObjectRef): boolean {
  return Boolean(store.get<ComputerUseOptOut>(COMPUTER_OPTOUTS_TABLE, computerOptOutKey(executor)));
}

export interface ExplicitMcpGrantTarget {
  server: { id: string; environmentIdentity: string };
  tool: {
    qualifiedName: string;
    schemaDigest: string;
    riskEscalated?: boolean;
    reviewedSchemaDigest?: string;
  };
}

/**
 * Single source of truth for whether a run holds an active, unrevoked explicit
 * grant matching the given MCP tool and server environment identity. When a tool
 * is pending mid-session drift re-review (`riskEscalated === true`), a grant
 * pinned to its `reviewedSchemaDigest` remains valid so execution reaches the
 * mandatory drift approval gate rather than failing with a missing-grant error.
 */
export function hasExplicitMcpGrant(store: Store, run: Run, item: ExplicitMcpGrantTarget): boolean {
  return listRunGrants(store, run).some(
    (grant) =>
      grant.toolName === item.tool.qualifiedName &&
      grant.serverIdentity === item.server.environmentIdentity &&
      (!grant.schemaDigest ||
        grant.schemaDigest === item.tool.schemaDigest ||
        (item.tool.riskEscalated === true &&
          Boolean(item.tool.reviewedSchemaDigest) &&
          grant.schemaDigest === item.tool.reviewedSchemaDigest)),
  );
}

const FLOW_EXPLICIT_MCP_GRANT_MIGRATION_ID = 'flow_explicit_mcp_grants_v1';

/**
 * Idempotently backfills explicit MCP server grants for existing non-archived
 * Flows whose `steps` already reference an `mcp_*` tool, provided the target
 * server is not removed and not opted out for that Flow (including servers that
 * are temporarily disconnected or `auth_expired` during an upgrade restart).
 */
export function migrateFlowExplicitMcpGrants(store: Store, _mcp?: ReturnType<typeof createMcp>): number {
  const activeServers = store
    .list<McpServerRecord>(STORE_TABLES.mcp_servers)
    .filter((srv) => srv.status !== 'removed' && Array.isArray(srv.tools) && srv.tools.length > 0);
  if (activeServers.length === 0) return 0;

  const serverIdByQualifiedName = new Map<string, string>();
  const toolsByServerId = new Map<string, Array<{ server: McpServerRecord; tool: McpServerRecord['tools'][number] }>>();
  for (const server of activeServers) {
    const disabled = new Set(server.disabledTools ?? []);
    const enabledTools = server.tools.filter((tool) => !disabled.has(tool.name));
    if (enabledTools.length === 0) continue;
    const entries = enabledTools.map((tool) => {
      serverIdByQualifiedName.set(tool.qualifiedName, server.id);
      return { server, tool };
    });
    toolsByServerId.set(server.id, entries);
  }
  if (toolsByServerId.size === 0) return 0;

  let created = 0;
  store.transaction(() => {
    const flows = store.list<Item & { archived?: boolean; steps?: Array<{ kind?: string; toolName?: string }> }>(
      STORE_TABLES.flows,
    );
    const allGrants = store.list<Grant>(STORE_TABLES.grants);
    const now = Date.now();
    for (const flow of flows) {
      if (flow.archived || !Array.isArray(flow.steps)) continue;
      const neededServerIds = new Set<string>();
      for (const step of flow.steps) {
        if (step?.kind === 'tool' && typeof step.toolName === 'string' && step.toolName.startsWith('mcp_')) {
          const sid = serverIdByQualifiedName.get(step.toolName);
          if (sid) neededServerIds.add(sid);
        }
      }
      if (neededServerIds.size === 0) continue;
      const executor: ObjectRef = { kind: 'flow', id: flow.id };
      for (const serverId of neededServerIds) {
        if (isMcpServerOptedOut(store, executor, serverId)) continue;
        const serverTools = toolsByServerId.get(serverId) ?? [];
        for (const item of serverTools) {
          const existing = allGrants.find(
            (g) =>
              !g.revoked &&
              g.executor.kind === 'flow' &&
              g.executor.id === flow.id &&
              !g.ruleId &&
              !g.purpose &&
              g.toolName === item.tool.qualifiedName &&
              g.serverIdentity === item.server.environmentIdentity &&
              g.schemaDigest === item.tool.schemaDigest,
          );
          if (existing) continue;
          const saved = store.put<Grant>(STORE_TABLES.grants, {
            id: id(),
            version: 1,
            executor,
            toolName: item.tool.qualifiedName,
            access: 'write',
            schemaDigest: item.tool.schemaDigest,
            serverIdentity: item.server.environmentIdentity,
            revoked: false,
            updatedAt: now,
          });
          allGrants.push(saved);
          created++;
        }
      }
    }
  });
  return created;
}

/**
 * Runs `migrateFlowExplicitMcpGrants` once per SQLite database, recording a
 * completion marker in `host_migrations` so later user revocations are never
 * overwritten on restart.
 */
export function ensureFlowExplicitMcpGrantsMigrated(store: Store, mcp: ReturnType<typeof createMcp>): number {
  const existing = store.get<Item & { appliedAt?: number }>(
    STORE_TABLES.host_migrations,
    FLOW_EXPLICIT_MCP_GRANT_MIGRATION_ID,
  );
  if (existing) return 0;
  const created = migrateFlowExplicitMcpGrants(store, mcp);
  store.put(STORE_TABLES.host_migrations, {
    id: FLOW_EXPLICIT_MCP_GRANT_MIGRATION_ID,
    appliedAt: Date.now(),
  });
  return created;
}

export function createGrantAndOptOutHandlers(deps: {
  store: Store;
  runs: Runs;
  mcp: ReturnType<typeof createMcp>;
  dataRoot?: string;
  listSessionApprovals: (
    sessionId: string | undefined,
    options?: { groupSessionId?: string; botId?: string },
  ) => { scopes: Array<{ key: string; label: string }> };
  clearSessionApprovals: (sessionId: string) => { cleared: number };
  clearGroupSessionApprovals?: (groupSessionId: string, botId?: string) => { cleared: number };
}): Handlers {
  const { store, runs, mcp, dataRoot, listSessionApprovals, clearSessionApprovals, clearGroupSessionApprovals } = deps;

  return {
    'grants.list': () => store.list<Grant>(GRANTS_TABLE).filter((row) => !row.revoked),
    'tools.listOptOuts': (input) => {
      const all = store.list<McpServerOptOut>(MCP_OPTOUTS_TABLE);
      if (input.executor && typeof input.executor === 'object') {
        const exec = executorRef(input.executor);
        return all.filter((row) => row.executor.kind === exec.kind && row.executor.id === exec.id);
      }
      return all;
    },
    'tools.clearOptOuts': (input) =>
      store.transaction(() => {
        const executor = executorRef(input.executor);
        checkExecutor(store, executor);
        let cleared = 0;
        for (const row of store.list<McpServerOptOut>(MCP_OPTOUTS_TABLE)) {
          if (row.executor.kind === executor.kind && row.executor.id === executor.id) {
            store.remove(MCP_OPTOUTS_TABLE, row.id);
            cleared++;
          }
        }
        return { cleared };
      }),
    'computer.listOptOuts': (input) => {
      const all = store.list<ComputerUseOptOut>(COMPUTER_OPTOUTS_TABLE);
      if (input.executor && typeof input.executor === 'object') {
        const exec = executorRef(input.executor);
        return all.filter((row) => row.executor.kind === exec.kind && row.executor.id === exec.id);
      }
      return all;
    },
    'grants.save': (input) =>
      store.transaction(() => {
        const executor = executorRef(input.executor);
        checkExecutor(store, executor);
        const previousId = optionalText(input.id, 'grantId', 200);
        const previous = previousId ? store.get<Grant>(GRANTS_TABLE, previousId) : undefined;
        if (previousId && !previous) throw new HostError('GRANT_NOT_FOUND');
        if (previous) version(previous, input.expectedVersion);
        const toolName = text(input.toolName, 'toolName', 200);
        const resource = optionalText(input.resourcePath ?? input.path, 'resourcePath', 4096);
        const access = input.access ?? 'read';
        if (access !== 'read' && access !== 'write') throw new HostError('INVALID_FIELD', { field: 'access' });
        let resourcePath: string | undefined;
        let resourceIdentity: string | undefined;
        if (resource) {
          if (!isAbsolute(resource)) throw new HostError('INVALID_FIELD', { field: 'resourcePath' });
          const executorEntity = store.get<Item & { workspacePath?: string }>(
            executor.kind === 'bot' ? 'bots' : 'flows',
            executor.id,
          );
          resourcePath = assertSafeDirectoryRootSync(resource, {
            dataRoot,
            ownWorkspacePath: executorEntity?.workspacePath,
            allowOwnWorkspace: true,
            rejectRootAndHomeDirs: false,
            field: 'resourcePath',
          });
          try {
            resourceIdentity = directoryIdentity(resourcePath);
          } catch {
            throw new HostError('INVALID_DIRECTORY');
          }
        }
        const found = mcp.find(toolName);
        const isBrowser = isAnyBrowserToolName(toolName);
        const isComputer = toolName === COMPUTER_USE_GRANT_NAME || isComputerToolName(toolName);
        if (toolName === READ_FILE_SPEC.name && (!resourcePath || access !== 'read')) {
          throw new HostError('GRANT_SCOPE_REQUIRED');
        }
        if (toolName !== READ_FILE_SPEC.name && !found && !isBrowser && !isComputer) {
          throw new HostError('TOOL_NOT_AVAILABLE');
        }
        if ((found || isBrowser || isComputer) && resourcePath) throw new HostError('MCP_PATH_CONSTRAINT_UNSUPPORTED');
        const ruleId = optionalText(input.ruleId, 'ruleId', 200);
        if (ruleId && !store.get(STORE_TABLES.schedules, ruleId)) throw new HostError('SCHEDULE_NOT_FOUND');
        return store.put<Grant>(GRANTS_TABLE, {
          id: previous?.id ?? id(),
          version: (previous?.version ?? 0) + 1,
          executor,
          toolName,
          resourcePath,
          resourceIdentity,
          ruleId,
          purpose: optionalText(input.purpose, 'purpose', 100),
          access,
          schemaDigest: found?.tool.schemaDigest,
          serverIdentity: found?.server.environmentIdentity,
          revoked: false,
          updatedAt: Date.now(),
          expiresAt:
            input.expiresAt === undefined
              ? undefined
              : integer(input.expiresAt, 'expiresAt', Date.now(), Number.MAX_SAFE_INTEGER),
        });
      }),
    'grants.revoke': (input) => {
      const key = text(input.id ?? input.grantId, 'grantId', 200);
      const grant = store.get<Grant>(GRANTS_TABLE, key);
      if (!grant) throw new HostError('GRANT_NOT_FOUND');
      version(grant, input.expectedVersion);
      return store.put<Grant>(GRANTS_TABLE, {
        ...grant,
        revoked: true,
        version: grant.version + 1,
        updatedAt: Date.now(),
      });
    },
    'tools.bindServer': (input) =>
      store.transaction(() => {
        const executor = executorRef(input.executor);
        checkExecutor(store, executor);
        const serverId = text(input.serverId ?? input.id, 'serverId', 200);
        const access = input.access ?? 'write';
        if (access !== 'read' && access !== 'write') throw new HostError('INVALID_FIELD', { field: 'access' });
        const serverTools = mcp.listTools().filter((item) => item.server.id === serverId);
        if (!serverTools.length) throw new HostError('TOOL_NOT_AVAILABLE');
        store.remove(MCP_OPTOUTS_TABLE, mcpOptOutKey(executor, serverId));
        const existing = store
          .list<Grant>(GRANTS_TABLE)
          .filter(
            (row) =>
              !row.revoked &&
              row.executor.kind === executor.kind &&
              row.executor.id === executor.id &&
              !row.ruleId &&
              !row.purpose,
          );
        const saved: Grant[] = [];
        for (const item of serverTools) {
          const current = existing.find((grant) => grant.toolName === item.tool.qualifiedName);
          if (
            current &&
            current.schemaDigest === item.tool.schemaDigest &&
            current.serverIdentity === item.server.environmentIdentity
          ) {
            saved.push(current);
            continue;
          }
          saved.push(
            store.put<Grant>(GRANTS_TABLE, {
              id: current?.id ?? id(),
              version: (current?.version ?? 0) + 1,
              executor,
              toolName: item.tool.qualifiedName,
              access,
              schemaDigest: item.tool.schemaDigest,
              serverIdentity: item.server.environmentIdentity,
              revoked: false,
              updatedAt: Date.now(),
            }),
          );
        }
        return { serverId, count: saved.length, grants: saved };
      }),
    'tools.unbindServer': (input) =>
      store.transaction(() => {
        const executor = executorRef(input.executor);
        checkExecutor(store, executor);
        const serverId = text(input.serverId ?? input.id, 'serverId', 200);
        const server = mcp.getServer(serverId);
        const optKey = mcpOptOutKey(executor, serverId);
        const newlyOptedOut = !store.get<McpServerOptOut>(MCP_OPTOUTS_TABLE, optKey);
        store.put<McpServerOptOut>(MCP_OPTOUTS_TABLE, {
          id: optKey,
          executor,
          serverId,
          disabledAt: Date.now(),
        });
        const names = new Set(server.tools.map((tool) => tool.qualifiedName));
        let revoked = 0;
        for (const grant of store.list<Grant>(GRANTS_TABLE)) {
          if (
            !grant.revoked &&
            grant.executor.kind === executor.kind &&
            grant.executor.id === executor.id &&
            names.has(grant.toolName)
          ) {
            store.put<Grant>(GRANTS_TABLE, {
              ...grant,
              revoked: true,
              version: grant.version + 1,
              updatedAt: Date.now(),
            });
            revoked++;
          }
        }
        return { serverId, revoked: Math.max(revoked, newlyOptedOut ? 1 : 0) };
      }),
    'browser.bindExecutor': (input) =>
      store.transaction(() => {
        const executor = executorRef(input.executor);
        checkExecutor(store, executor);
        const table = executor.kind === 'bot' ? 'bots' : 'flows';
        const entity = store.get<Item & { version: number; browserProfile?: { mode?: string; profileId?: string } }>(
          table,
          executor.id,
        );
        if (entity && entity.browserProfile?.mode === 'disabled') {
          store.put(table, {
            ...entity,
            version: (entity.version ?? 0) + 1,
            browserProfile: { mode: 'default' },
            updatedAt: Date.now(),
          });
        }
        return { count: BUILTIN_BROWSER_SPECS.length };
      }),
    'browser.unbindExecutor': (input) =>
      store.transaction(() => {
        const executor = executorRef(input.executor);
        checkExecutor(store, executor);
        const table = executor.kind === 'bot' ? 'bots' : 'flows';
        const entity = store.get<Item & { version: number; browserProfile?: { mode?: string; profileId?: string } }>(
          table,
          executor.id,
        );
        if (entity) {
          store.put(table, {
            ...entity,
            version: (entity.version ?? 0) + 1,
            browserProfile: { mode: 'disabled' },
            updatedAt: Date.now(),
          });
        }
        let revoked = 0;
        for (const grant of store.list<Grant>(GRANTS_TABLE)) {
          if (
            !grant.revoked &&
            grant.executor.kind === executor.kind &&
            grant.executor.id === executor.id &&
            isAnyBrowserToolName(grant.toolName)
          ) {
            store.put<Grant>(GRANTS_TABLE, {
              ...grant,
              revoked: true,
              version: grant.version + 1,
              updatedAt: Date.now(),
            });
            revoked++;
          }
        }
        return { revoked };
      }),
    'computer.bindExecutor': (input) =>
      store.transaction(() => {
        const executor = executorRef(input.executor);
        checkExecutor(store, executor);
        store.remove(COMPUTER_OPTOUTS_TABLE, computerOptOutKey(executor));
        const existing = store
          .list<Grant>(GRANTS_TABLE)
          .find(
            (row) =>
              !row.revoked &&
              row.executor.kind === executor.kind &&
              row.executor.id === executor.id &&
              !row.ruleId &&
              !row.purpose &&
              row.toolName === COMPUTER_USE_GRANT_NAME,
          );
        if (existing) return { count: 1, grant: existing };
        const saved = store.put<Grant>(GRANTS_TABLE, {
          id: id(),
          version: 1,
          executor,
          toolName: COMPUTER_USE_GRANT_NAME,
          access: 'write',
          revoked: false,
          updatedAt: Date.now(),
        });
        return { count: 1, grant: saved };
      }),
    'computer.unbindExecutor': (input) =>
      store.transaction(() => {
        const executor = executorRef(input.executor);
        checkExecutor(store, executor);
        store.put<ComputerUseOptOut>(COMPUTER_OPTOUTS_TABLE, {
          id: computerOptOutKey(executor),
          executor,
          disabledAt: Date.now(),
        });
        let revoked = 0;
        for (const grant of store.list<Grant>(GRANTS_TABLE)) {
          if (
            !grant.revoked &&
            grant.executor.kind === executor.kind &&
            grant.executor.id === executor.id &&
            (grant.toolName === COMPUTER_USE_GRANT_NAME || isComputerToolName(grant.toolName))
          ) {
            store.put<Grant>(GRANTS_TABLE, {
              ...grant,
              revoked: true,
              version: grant.version + 1,
              updatedAt: Date.now(),
            });
            revoked++;
          }
        }
        return { revoked };
      }),
    'tools.receipts': (input) => {
      const runId = text(input.runId, 'runId', 200);
      if (!runs.get(runId)) throw new HostError('RUN_NOT_FOUND');
      return store.list<Receipt>(LEDGER_TABLE).filter((row) => row.runId === runId);
    },
    'attention.sessionApprovals': (input) => {
      const groupSessionId = optionalText(input.groupSessionId, 'groupSessionId', 200);
      const botId = optionalText(input.botId, 'botId', 200);
      if (groupSessionId) {
        return listSessionApprovals(undefined, { groupSessionId, botId });
      }
      return listSessionApprovals(optionalText(input.sessionId, 'sessionId', 200));
    },
    'attention.clearSessionApprovals': (input) => {
      const groupSessionId = optionalText(input.groupSessionId, 'groupSessionId', 200);
      const botId = optionalText(input.botId, 'botId', 200);
      if (groupSessionId && clearGroupSessionApprovals) {
        return clearGroupSessionApprovals(groupSessionId, botId);
      }
      return clearSessionApprovals(text(input.sessionId, 'sessionId', 200));
    },
  };
}
