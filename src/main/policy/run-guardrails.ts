import type { ExecutorPermissionPolicy, Item, ObjectRef, Store } from '../../shared/host';

export const RUN_GUARDRAIL_STAGE_TABLE = 'run_guardrail_stage';

export interface RunUnattendedBlockRecord {
  toolName: string;
  reason: string;
  domain?: string;
  profileKey?: string;
  profileName?: string;
  riskLevel?: 'low' | 'medium' | 'high';
  executor?: ObjectRef;
  executorName?: string;
  executorPolicy?: ExecutorPermissionPolicy;
  canUpgradeToTrusted?: boolean;
  blockedAt: number;
}

export interface RunBrowserAuthRequiredRecord {
  profileKey: string;
  profileName: string;
  url?: string;
  domain?: string;
  detectedAt: number;
}

export interface RunMcpAuthRequiredRecord {
  serverId: string;
  serverName: string;
  code: 'MCP_AUTH_REQUIRED' | 'MCP_AUTH_EXPIRED';
  detectedAt: number;
}

type RunGuardrailStageRow = Item & {
  unattendedBlocked?: RunUnattendedBlockRecord;
  browserAuthRequired?: RunBrowserAuthRequiredRecord;
  mcpAuthRequired?: RunMcpAuthRequiredRecord;
};

export function extractDomainFromUrl(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  } catch {
    return undefined;
  }
}

export function extractOriginFromUrl(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

/**
 * Records an unattended fail-closed approval block for a run so settlement can
 * persist structured diagnosis metadata and bypass quiet notification suppression.
 */
export function recordRunUnattendedBlock(store: Store, runId: string, record: RunUnattendedBlockRecord): void {
  const existing = store.get<RunGuardrailStageRow>(RUN_GUARDRAIL_STAGE_TABLE, runId);
  store.put<RunGuardrailStageRow>(RUN_GUARDRAIL_STAGE_TABLE, {
    ...(existing ?? { id: runId }),
    id: runId,
    unattendedBlocked: record,
  });
}

/**
 * Records that an unattended run encountered an unresolved browser login wall
 * so Run Detail and notifications can offer one-click profile sign-in recovery.
 */
export function recordRunBrowserAuthRequired(store: Store, runId: string, record: RunBrowserAuthRequiredRecord): void {
  const existing = store.get<RunGuardrailStageRow>(RUN_GUARDRAIL_STAGE_TABLE, runId);
  const prev = existing?.browserAuthRequired;
  const sameProfile = prev && prev.profileKey === record.profileKey;
  const resolvedUrl = record.url ?? (sameProfile ? prev.url : undefined);
  const resolvedDomain = record.domain ?? (sameProfile ? prev.domain : undefined);
  store.put<RunGuardrailStageRow>(RUN_GUARDRAIL_STAGE_TABLE, {
    ...(existing ?? { id: runId }),
    id: runId,
    browserAuthRequired: {
      profileKey: record.profileKey,
      profileName: record.profileName,
      ...(resolvedUrl ? { url: resolvedUrl } : {}),
      ...(resolvedDomain ? { domain: resolvedDomain } : {}),
      detectedAt: record.detectedAt,
    },
  });
}

/**
 * Clears a staged browser login-wall notice when a subsequent browser observation
 * on the same origin lands on a non-login page (for example after an SSO redirect).
 */
export function clearRunBrowserAuthForOrigin(store: Store, runId: string, currentUrl: string | undefined): void {
  const existing = store.get<RunGuardrailStageRow>(RUN_GUARDRAIL_STAGE_TABLE, runId);
  if (!existing?.browserAuthRequired) return;
  const currentOrigin = extractOriginFromUrl(currentUrl);
  const recordedOrigin = extractOriginFromUrl(existing.browserAuthRequired.url);
  if (currentOrigin && recordedOrigin && currentOrigin === recordedOrigin) {
    const next: RunGuardrailStageRow = {
      id: runId,
      ...(existing.unattendedBlocked ? { unattendedBlocked: existing.unattendedBlocked } : {}),
      ...(existing.mcpAuthRequired ? { mcpAuthRequired: existing.mcpAuthRequired } : {}),
    };
    if (next.unattendedBlocked || next.mcpAuthRequired) {
      store.put<RunGuardrailStageRow>(RUN_GUARDRAIL_STAGE_TABLE, next);
    } else {
      store.remove(RUN_GUARDRAIL_STAGE_TABLE, runId);
    }
  }
}

/**
 * Records that a run encountered an MCP OAuth authentication/expiration failure
 * so settlement persists structured metadata and triggers Inbox + Mobile Push alerts.
 */
export function recordRunMcpAuthRequired(store: Store, runId: string, record: RunMcpAuthRequiredRecord): void {
  const existing = store.get<RunGuardrailStageRow>(RUN_GUARDRAIL_STAGE_TABLE, runId);
  store.put<RunGuardrailStageRow>(RUN_GUARDRAIL_STAGE_TABLE, {
    ...(existing ?? { id: runId }),
    id: runId,
    mcpAuthRequired: {
      serverId: record.serverId,
      serverName: record.serverName,
      code: record.code,
      detectedAt: record.detectedAt,
    },
  });
}

/**
 * Reads and clears only the staged MCP auth-required notice for a run during settlement,
 * preserving any concurrent unattended/browser guardrail notices for domain settle hooks.
 */
export function consumeRunMcpAuthRequired(store: Store, runId: string): RunMcpAuthRequiredRecord | undefined {
  const existing = store.get<RunGuardrailStageRow>(RUN_GUARDRAIL_STAGE_TABLE, runId);
  if (!existing?.mcpAuthRequired) return undefined;
  const record = existing.mcpAuthRequired;
  const remaining: RunGuardrailStageRow = {
    id: runId,
    ...(existing.unattendedBlocked ? { unattendedBlocked: existing.unattendedBlocked } : {}),
    ...(existing.browserAuthRequired ? { browserAuthRequired: existing.browserAuthRequired } : {}),
  };
  if (remaining.unattendedBlocked || remaining.browserAuthRequired) {
    store.put<RunGuardrailStageRow>(RUN_GUARDRAIL_STAGE_TABLE, remaining);
  } else {
    store.remove(RUN_GUARDRAIL_STAGE_TABLE, runId);
  }
  return record;
}

/**
 * Reads and deletes staged guardrail notices for a run during settlement.
 */
export function consumeRunGuardrailNotices(
  store: Store,
  runId: string,
): {
  unattendedBlocked?: RunUnattendedBlockRecord;
  browserAuthRequired?: RunBrowserAuthRequiredRecord;
  mcpAuthRequired?: RunMcpAuthRequiredRecord;
} {
  const existing = store.get<RunGuardrailStageRow>(RUN_GUARDRAIL_STAGE_TABLE, runId);
  if (!existing) return {};
  store.remove(RUN_GUARDRAIL_STAGE_TABLE, runId);
  return {
    ...(existing.unattendedBlocked ? { unattendedBlocked: existing.unattendedBlocked } : {}),
    ...(existing.browserAuthRequired ? { browserAuthRequired: existing.browserAuthRequired } : {}),
    ...(existing.mcpAuthRequired ? { mcpAuthRequired: existing.mcpAuthRequired } : {}),
  };
}
