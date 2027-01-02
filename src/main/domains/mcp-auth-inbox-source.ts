import { makeInboxItemId, type InboxEntityRef, type UnifiedInboxItem } from '@tidehand/remote-protocol';
import type { Item, Run } from '../../shared/host';
import { queryLatestRunsForMcpAuthServers } from '../storage/indexed-queries';
import { queryMcpServersAuthMeta, queryRunMetaByIds } from '../storage/run-meta';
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
  transport?: string;
  authKind?: string;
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

    interface AuthCandidate {
      serverId: string;
      serverName: string;
      authKind: string;
      code: 'MCP_AUTH_REQUIRED' | 'MCP_AUTH_EXPIRED';
      detectedAt: number;
      runId?: string;
    }

    // Current enabled HTTP MCP server records (both OAuth and header-authenticated) are
    // the sole authoritative source so historical runs can never resurrect alerts for
    // removed, signed-out, or reconfigured servers.
    const candidates = new Map<string, AuthCandidate>();
    const servers = queryMcpServersAuthMeta<McpServerAuthRow>(ctx.store);
    for (const srv of servers) {
      if (srv.status === 'removed' || srv.enabled === false) continue;
      if (srv.transport !== 'http') continue;
      const isOAuth = srv.authKind === 'oauth';
      if (isOAuth && srv.oauthStatus === 'signed_in') continue;
      const needsAuth = isOAuth
        ? Boolean(srv.mcpAuthRequired) ||
          srv.oauthStatus === 'expired' ||
          srv.status === 'MCP_AUTH_REQUIRED' ||
          srv.status === 'MCP_AUTH_EXPIRED'
        : Boolean(srv.mcpAuthRequired) || srv.status === 'MCP_AUTH_REQUIRED' || srv.status === 'MCP_AUTH_EXPIRED';
      if (!needsAuth) continue;
      const code: 'MCP_AUTH_REQUIRED' | 'MCP_AUTH_EXPIRED' =
        srv.mcpAuthRequired?.code === 'MCP_AUTH_EXPIRED' ||
        (isOAuth && srv.oauthStatus === 'expired') ||
        srv.status === 'MCP_AUTH_EXPIRED'
          ? 'MCP_AUTH_EXPIRED'
          : 'MCP_AUTH_REQUIRED';
      const serverName = srv.mcpAuthRequired?.serverName || srv.name || srv.id;
      const detectedAt = srv.mcpAuthRequired?.detectedAt ?? srv.updatedAt ?? ctx.nowMs;
      candidates.set(srv.id, {
        serverId: srv.id,
        serverName,
        authKind: srv.authKind ?? 'none',
        code,
        detectedAt,
        ...(srv.mcpAuthRequired?.runId ? { runId: srv.mcpAuthRequired.runId } : {}),
      });
    }

    // Correlate historical runs ONLY for active candidates lacking a resolvable direct runId.
    const directRuns = new Map<string, Run>();
    const unresolvedServerIds: string[] = [];
    const directRunMeta = queryRunMetaByIds(
      ctx.store,
      [...candidates.values()].map((c) => c.runId ?? ''),
    );
    for (const cand of candidates.values()) {
      const directRun = cand.runId ? directRunMeta.get(cand.runId) : undefined;
      if (directRun) {
        directRuns.set(cand.serverId, directRun);
      } else {
        unresolvedServerIds.push(cand.serverId);
      }
    }
    const latestRunByServer =
      unresolvedServerIds.length > 0
        ? queryLatestRunsForMcpAuthServers(ctx.store, unresolvedServerIds)
        : new Map<string, Run>();

    for (const cand of candidates.values()) {
      const linkedRun = directRuns.get(cand.serverId) ?? latestRunByServer.get(cand.serverId);
      const entity = resolveEntityFromRun(linkedRun, ctx, cand.serverName, cand.serverId);
      const summary =
        cand.authKind !== 'oauth'
          ? clip(`${cand.serverName} rejected authentication credentials. Update its headers in Settings to continue.`)
          : cand.code === 'MCP_AUTH_EXPIRED'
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
        title:
          cand.authKind !== 'oauth'
            ? clip(`${cand.serverName} authentication failed`, 160)
            : clip(`${cand.serverName} needs re-authorization`, 160),
        summary,
        payload: {
          serverId: cand.serverId,
          serverName: cand.serverName,
          authMode: cand.authKind,
          code: cand.code,
          detectedAt: cand.detectedAt,
          ...(linkedRun?.id ? { runId: linkedRun.id } : cand.runId ? { runId: cand.runId } : {}),
          settingsRoute: 'settings/mcp',
        },
      });
    }

    return items;
  },
};
