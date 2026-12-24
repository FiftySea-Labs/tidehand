import { HostError, type Data, type Item, type Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import {
  classifyMcpToolDrift,
  clearMcpToolRiskEscalationFlag,
  fingerprintMcpTools,
  isMcpToolDefinitionReviewRequired,
  mergeReconciledMcpTools,
  normalizeAndValidateToolArguments,
  summarizeMcpToolDrift,
  type McpToolDriftSummary,
  type ReconcilableMcpTool,
} from '../mcp-schema';
import type { McpServerRecord, McpToolEntry } from './types';

export function isArgumentsInvalidForCachedMatch(
  tools: readonly McpToolEntry[],
  toolName: string,
  data: Data,
): boolean {
  const match = tools.find((item) => item.name === toolName);
  if (!match) return false;
  try {
    normalizeAndValidateToolArguments(data, match.inputSchema);
    return false;
  } catch (error) {
    return error instanceof HostError && error.code === 'MCP_INVALID_TOOL_INPUT';
  }
}

export interface McpToolReconcilerDeps {
  store: Store;
  get: (serverId: string) => McpServerRecord;
  requireCurrent: (server: McpServerRecord, allowDisabled?: boolean) => void;
  invalidateHttpToolsCache: (serverId: string) => void;
}

export function createMcpToolReconciler(deps: McpToolReconcilerDeps) {
  const { store, get, requireCurrent, invalidateHttpToolsCache } = deps;
  const serverRefreshLocks = new Map<string, Promise<void>>();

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
        const latest = store.get<McpServerRecord>(STORE_TABLES.mcp_servers, serverId);
        if (!latest || latest.status === 'removed') return;
        const cleared = clearMcpToolRiskEscalationFlag(latest.tools, toolName, expectedSchemaDigest);
        if (cleared.changed) {
          store.put<McpServerRecord>(STORE_TABLES.mcp_servers, {
            ...latest,
            tools: cleared.tools,
            updatedAt: Date.now(),
          });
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
    revalidate: (context?: { driftApproved?: boolean; trustedBypass?: boolean }) => void,
    onRiskEscalated?: (
      updatedTool: McpToolEntry,
      driftSummary: McpToolDriftSummary,
    ) => Promise<'human_approved' | 'trusted_bypass' | undefined> | Promise<void>,
  ): Promise<Data> {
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
        store.put<McpServerRecord>(STORE_TABLES.mcp_servers, {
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
        invalidateHttpToolsCache(server.id);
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

    // Normalize scalar strings and validate against freshly synced schema BEFORE drift review/revalidate.
    const normalizedData = normalizeAndValidateToolArguments(data, match.inputSchema);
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
    let trustedBypass = false;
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
      const escalationOutcome = await onRiskEscalated(match, driftSummary);
      requireCurrent(server);
      if (escalationOutcome === 'trusted_bypass') {
        // Owner `trusted` execution bypasses drift review for THIS run only without
        // globally clearing `riskEscalated` or migrating grants for `ask`/`workspace_auto` executors.
        trustedBypass = true;
      } else {
        await approveToolDefinitionDrift(
          server.id,
          match.name,
          match.qualifiedName,
          match.schemaDigest,
          tool.schemaDigest,
        );
      }
      driftApproved = true;
    }
    revalidate(driftApproved ? { driftApproved: true, ...(trustedBypass ? { trustedBypass: true } : {}) } : undefined);
    return normalizedData;
  }

  return { reconcileDiscoveredTool };
}
