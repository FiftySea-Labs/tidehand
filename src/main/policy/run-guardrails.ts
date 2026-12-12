import type { ExecutorPermissionPolicy, Item, ObjectRef, Run, Store } from '../../shared/host';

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
  browserAuthAlternateNavAfter?: boolean;
  browserAuthExplicitHandoff?: boolean;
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
export function recordRunBrowserAuthRequired(
  store: Store,
  runId: string,
  record: RunBrowserAuthRequiredRecord,
  options?: { explicitHandoff?: boolean },
): void {
  const existing = store.get<RunGuardrailStageRow>(RUN_GUARDRAIL_STAGE_TABLE, runId);
  const prev = existing?.browserAuthRequired;
  const sameProfile = prev && prev.profileKey === record.profileKey;
  const resolvedUrl = record.url ?? (sameProfile ? prev.url : undefined);
  const resolvedDomain = record.domain ?? (sameProfile ? prev.domain : undefined);
  const explicitHandoff = Boolean(options?.explicitHandoff || existing?.browserAuthExplicitHandoff);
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
    browserAuthAlternateNavAfter: false,
    ...(explicitHandoff ? { browserAuthExplicitHandoff: true } : {}),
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
 * Records a subsequent non-login browser page navigation or read after a login wall.
 * Same-origin observations clear `browserAuthRequired` immediately; cross-origin
 * observations mark `browserAuthAlternateNavAfter` so settlement can suppress
 * false alarms when the model bypassed a candidate site and completed cleanly.
 */
export function recordRunBrowserNonLoginProgress(store: Store, runId: string, currentUrl: string | undefined): void {
  const existing = store.get<RunGuardrailStageRow>(RUN_GUARDRAIL_STAGE_TABLE, runId);
  if (!existing?.browserAuthRequired) return;
  const currentOrigin = extractOriginFromUrl(currentUrl);
  if (!currentOrigin) return;
  const recordedOrigin = extractOriginFromUrl(existing.browserAuthRequired.url);
  if (recordedOrigin && currentOrigin === recordedOrigin) {
    clearRunBrowserAuthForOrigin(store, runId, currentUrl);
    return;
  }
  if (!existing.browserAuthAlternateNavAfter) {
    store.put<RunGuardrailStageRow>(RUN_GUARDRAIL_STAGE_TABLE, {
      ...existing,
      id: runId,
      browserAuthAlternateNavAfter: true,
    });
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
    ...(existing.browserAuthAlternateNavAfter ? { browserAuthAlternateNavAfter: true } : {}),
    ...(existing.browserAuthExplicitHandoff ? { browserAuthExplicitHandoff: true } : {}),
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
  browserAuthAlternateNavAfter?: boolean;
  browserAuthExplicitHandoff?: boolean;
  mcpAuthRequired?: RunMcpAuthRequiredRecord;
} {
  const existing = store.get<RunGuardrailStageRow>(RUN_GUARDRAIL_STAGE_TABLE, runId);
  if (!existing) return {};
  store.remove(RUN_GUARDRAIL_STAGE_TABLE, runId);
  return {
    ...(existing.unattendedBlocked ? { unattendedBlocked: existing.unattendedBlocked } : {}),
    ...(existing.browserAuthRequired ? { browserAuthRequired: existing.browserAuthRequired } : {}),
    ...(existing.browserAuthAlternateNavAfter ? { browserAuthAlternateNavAfter: true } : {}),
    ...(existing.browserAuthExplicitHandoff ? { browserAuthExplicitHandoff: true } : {}),
    ...(existing.mcpAuthRequired ? { mcpAuthRequired: existing.mcpAuthRequired } : {}),
  };
}

const AUTH_BLOCKER_EN_RE =
  /\b(?:sign[- ]?in|log[- ]?in|logged\s+out|login\s+(?:wall|required|expired|page)|auth(?:entication)?\s+(?:required|expired|wall|needed)|session\s+expired|captcha|re-?auth(?:orize|enticate)?)\b/i;

const AUTH_BLOCKER_ZH_RE =
  /(?:需要登录|请先登录|请登录|重新登录|登录已过期|登录过期|登录失效|登录墙|未登录|需要认证|认证已过期|认证失效|授权已过期|授权失效|需要验证|人机验证|验证码拦截)/;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function textReferencesDomain(text: string, rawDomain: string | undefined): boolean {
  if (!rawDomain) return false;
  const host = rawDomain.trim().replace(/:\d+$/, '').toLowerCase();
  if (!host) return false;
  const candidates = new Set<string>([host]);
  if (host.startsWith('www.') && host.length > 4) {
    candidates.add(host.slice(4));
  }
  for (const candidate of candidates) {
    const pattern = new RegExp(`(?<![a-z0-9.-])${escapeRegExp(candidate)}(?![a-z0-9.-])`, 'i');
    if (pattern.test(text)) return true;
  }
  return false;
}

/**
 * Determines whether a staged `browserAuthRequired` notice represents a bypassed
 * candidate-site login wall that did not impede the final response.
 *
 * Strictly fail-closed: suppresses ONLY when the run succeeded without a no-update
 * signal, never explicitly attempted `browser_handoff`, subsequently read a non-login
 * page on another origin, and produced substantive final text that mentions neither
 * the blocked domain nor any sign-in / auth blocker.
 */
export function shouldSuppressRecoveredBrowserAuth(params: {
  status: Run['status'];
  text?: string;
  hasNoUpdateSignal: boolean;
  browserAuth?: RunBrowserAuthRequiredRecord;
  alternateNavAfter?: boolean;
  explicitHandoff?: boolean;
}): boolean {
  if (!params.browserAuth) return false;
  if (params.status !== 'succeeded') return false;
  if (params.hasNoUpdateSignal) return false;
  if (params.explicitHandoff) return false;
  if (!params.alternateNavAfter) return false;
  const trimmed = typeof params.text === 'string' ? params.text.trim() : '';
  if (!trimmed) return false;
  if (textReferencesDomain(trimmed, params.browserAuth.domain)) return false;
  if (AUTH_BLOCKER_EN_RE.test(trimmed) || AUTH_BLOCKER_ZH_RE.test(trimmed)) return false;
  return true;
}

/**
 * Consumes staged guardrail notices during run settlement and suppresses
 * `browserAuthRequired` when the run bypassed a candidate-site login wall
 * and completed cleanly via an alternate source.
 */
export function resolveSettledGuardrailNotices(
  store: Store,
  run: Pick<Run, 'id' | 'status' | 'text'>,
  hasNoUpdateSignal: boolean,
): {
  unattendedBlocked?: RunUnattendedBlockRecord;
  browserAuthRequired?: RunBrowserAuthRequiredRecord;
  mcpAuthRequired?: RunMcpAuthRequiredRecord;
  hasGuardrailNotice: boolean;
} {
  const notices = consumeRunGuardrailNotices(store, run.id);
  const browserAuthRequired = shouldSuppressRecoveredBrowserAuth({
    status: run.status,
    text: run.text,
    hasNoUpdateSignal,
    browserAuth: notices.browserAuthRequired,
    alternateNavAfter: notices.browserAuthAlternateNavAfter,
    explicitHandoff: notices.browserAuthExplicitHandoff,
  })
    ? undefined
    : notices.browserAuthRequired;
  return {
    ...(notices.unattendedBlocked ? { unattendedBlocked: notices.unattendedBlocked } : {}),
    ...(browserAuthRequired ? { browserAuthRequired } : {}),
    ...(notices.mcpAuthRequired ? { mcpAuthRequired: notices.mcpAuthRequired } : {}),
    hasGuardrailNotice: Boolean(notices.unattendedBlocked || browserAuthRequired),
  };
}
