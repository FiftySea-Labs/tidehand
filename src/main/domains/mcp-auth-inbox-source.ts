import { makeInboxItemId, type InboxEntityRef, type UnifiedInboxItem } from '@tidehand/remote-protocol';
import type { Item, Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { clipInboxText as clip, type InboxSourceContext, type InboxSourceProvider } from './inbox-types';

type McpAuthRequiredInfo = {
  serverId?: string;
  serverName?: string;
  code?: string;
  detectedAt?: number;
  runId?: string;
};

type McpServerAuthRow = Item & {
  name?: string;
  enabled?: boolean;
  status?: string;
  oauthStatus?: string;
  oauthLastError?: string;
  mcpAuthRequired?: McpAuthRequiredInfo;
  updatedAt?: number;
};

function resolveEntityFromRun(
  run: Run | undefined,
  ctx: InboxSourceContext,
  fallbackName: string,
  serverId: string,
): InboxEntityRef {
  if (run?.request.trigger === 'group_message' && typeof run.request.target.groupChatId === 'string') {
    const gid = run.request.target.groupChatId;
    return {
      kind: 'group',
      id: gid,
      name: ctx.groupNames.get(gid) ?? gid,
      sessionId:
        typeof run.request.target.groupSessionId === 'string'
          ? run.request.target.groupSessionId
          : typeof run.request.target.sessionId === 'string'
            ? run.request.target.sessionId
            : undefined,
      runId: run.id,
    };
  }
  if (run?.request.executor.kind === 'flow') {
    const fid = run.request.executor.id;
    return {
      kind: 'flow',
      id: fid,
      name: ctx.flowNames.get(fid) ?? fid,
      runId: run.id,
    };
  }
  if (run?.request.executor.kind === 'bot') {
    const bid = run.request.executor.id;
    return {
      kind: 'bot',
      id: bid,
      name: ctx.botNames.get(bid) ?? bid,
      sessionId: typeof run.request.target.sessionId === 'string' ? run.request.target.sessionId : undefined,
      runId: run.id,
    };
  }
  return { kind: 'system', id: `mcp:${serverId}`, name: fallbackName };
}

/**
 * Surfaces MCP servers whose OAuth authorization is required or expired into the
 * Unified Inbox under `Your call` (`decide`) priority, auto-clearing as soon as
 * `oauthStatus === 'signed_in'`.
 */
export const mcpAuthRequiredSourceProvider: InboxSourceProvider = {
  name: 'mcp_auth',
  kinds: ['mcp_auth_required'],
  collect(ctx) {
    const items: UnifiedInboxItem[] = [];
    const signedInServers = new Set<string>();
    const inactiveServers = new Set<string>();

    interface AuthCandidate {
      serverId: string;
      serverName: string;
      code: 'MCP_AUTH_REQUIRED' | 'MCP_AUTH_EXPIRED';
      detectedAt: number;
      runId?: string;
    }

    const candidates = new Map<string, AuthCandidate>();
    const servers = ctx.store.list<McpServerAuthRow>(STORE_TABLES.mcp_servers);
    for (const srv of servers) {
      if (srv.status === 'removed' || srv.enabled === false) {
        inactiveServers.add(srv.id);
        continue;
      }
      if (srv.oauthStatus === 'signed_in') {
        signedInServers.add(srv.id);
        continue;
      }
      const needsAuth =
        Boolean(srv.mcpAuthRequired) ||
        srv.oauthStatus === 'expired' ||
        srv.status === 'MCP_AUTH_REQUIRED' ||
        srv.status === 'MCP_AUTH_EXPIRED';
      if (!needsAuth) continue;
      const code: 'MCP_AUTH_REQUIRED' | 'MCP_AUTH_EXPIRED' =
        srv.mcpAuthRequired?.code === 'MCP_AUTH_EXPIRED' ||
        srv.oauthStatus === 'expired' ||
        srv.status === 'MCP_AUTH_EXPIRED'
          ? 'MCP_AUTH_EXPIRED'
          : 'MCP_AUTH_REQUIRED';
      const serverName = srv.mcpAuthRequired?.serverName || srv.name || srv.id;
      const detectedAt = srv.mcpAuthRequired?.detectedAt ?? srv.updatedAt ?? ctx.nowMs;
      candidates.set(srv.id, {
        serverId: srv.id,
        serverName,
        code,
        detectedAt,
        ...(srv.mcpAuthRequired?.runId ? { runId: srv.mcpAuthRequired.runId } : {}),
      });
    }

    // Correlate with runs carrying structured `run.result.mcpAuthRequired` metadata.
    const latestRunByServer = new Map<string, Run>();
    for (const run of ctx.store.list<Run>(STORE_TABLES.runs)) {
      const raw = run.result?.mcpAuthRequired as McpAuthRequiredInfo | undefined;
      if (!raw || typeof raw !== 'object' || typeof raw.serverId !== 'string' || !raw.serverId) continue;
      if (signedInServers.has(raw.serverId) || inactiveServers.has(raw.serverId)) continue;
      const prevRun = latestRunByServer.get(raw.serverId);
      if (
        !prevRun ||
        run.createdAt > prevRun.createdAt ||
        (run.createdAt === prevRun.createdAt && run.id > prevRun.id)
      ) {
        latestRunByServer.set(raw.serverId, run);
      }
      const detectedAt = typeof raw.detectedAt === 'number' ? raw.detectedAt : (run.endedAt ?? run.createdAt);
      const code: 'MCP_AUTH_REQUIRED' | 'MCP_AUTH_EXPIRED' =
        raw.code === 'MCP_AUTH_EXPIRED' ? 'MCP_AUTH_EXPIRED' : 'MCP_AUTH_REQUIRED';
      const existing = candidates.get(raw.serverId);
      if (!existing || detectedAt >= existing.detectedAt) {
        candidates.set(raw.serverId, {
          serverId: raw.serverId,
          serverName: raw.serverName || existing?.serverName || raw.serverId,
          code,
          detectedAt,
          runId: run.id,
        });
      }
    }

    for (const cand of candidates.values()) {
      const linkedRun =
        (cand.runId ? ctx.store.get<Run>(STORE_TABLES.runs, cand.runId) : undefined) ??
        latestRunByServer.get(cand.serverId);
      const entity = resolveEntityFromRun(linkedRun, ctx, cand.serverName, cand.serverId);
      const summary =
        cand.code === 'MCP_AUTH_EXPIRED'
          ? clip(`${cand.serverName} authorization expired. Sign in again to continue.`)
          : clip(`${cand.serverName} requires re-authorization to continue running.`);
      items.push({
        id: makeInboxItemId('mcp_auth_required', cand.serverId),
        kind: 'mcp_auth_required',
        group: 'decide',
        ref: cand.serverId,
        createdAt: cand.detectedAt,
        updatedAt: cand.detectedAt,
        fingerprint: `mcp_auth:${cand.serverId}:${cand.code}:${cand.detectedAt}`,
        availability: 'read_only_remote',
        blocking: true,
        // Decision items require individual review and never expose batch checkboxes.
        batchActions: [],
        entity,
        title: clip(`${cand.serverName} needs re-authorization`, 160),
        summary,
        payload: {
          serverId: cand.serverId,
          serverName: cand.serverName,
          code: cand.code,
          detectedAt: cand.detectedAt,
          ...(linkedRun?.id ? { runId: linkedRun.id } : cand.runId ? { runId: cand.runId } : {}),
          settingsRoute: 'settings/capabilities',
        },
      });
    }

    return items;
  },
};
