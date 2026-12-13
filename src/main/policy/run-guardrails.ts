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
  source?: 'browser_handoff' | 'login_wall';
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
  succeededMcpDomains?: string[];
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
  const resolvedSource = record.source ?? (options?.explicitHandoff ? 'browser_handoff' : prev?.source);
  store.put<RunGuardrailStageRow>(RUN_GUARDRAIL_STAGE_TABLE, {
    ...(existing ?? { id: runId }),
    id: runId,
    browserAuthRequired: {
      profileKey: record.profileKey,
      profileName: record.profileName,
      ...(resolvedUrl ? { url: resolvedUrl } : {}),
      ...(resolvedDomain ? { domain: resolvedDomain } : {}),
      ...(resolvedSource ? { source: resolvedSource } : {}),
      detectedAt: record.detectedAt,
    },
    browserAuthAlternateNavAfter: false,
    ...(explicitHandoff ? { browserAuthExplicitHandoff: true } : {}),
  });
}

/**
 * Records that an authenticated HTTP MCP server completed a tool call during the
 * run so settlement can recognize speculative same-ecosystem web login walls
 * (e.g. a bypass visit to `app.notion.com` while Notion MCP succeeded).
 */
export function recordRunSucceededMcpDomain(store: Store, runId: string, rawUrlOrDomain: string | undefined): void {
  if (!rawUrlOrDomain) return;
  const extracted =
    extractDomainFromUrl(rawUrlOrDomain) ??
    rawUrlOrDomain
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//u, '')
      .split('/')[0];
  const host = extracted?.replace(/:\d+$/u, '').toLowerCase();
  if (!host || !host.includes('.')) return;
  const existing = store.get<RunGuardrailStageRow>(RUN_GUARDRAIL_STAGE_TABLE, runId);
  const current = existing?.succeededMcpDomains ?? [];
  if (current.includes(host)) return;
  store.put<RunGuardrailStageRow>(RUN_GUARDRAIL_STAGE_TABLE, {
    ...(existing ?? { id: runId }),
    id: runId,
    succeededMcpDomains: [...current, host],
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
      ...(existing.succeededMcpDomains?.length ? { succeededMcpDomains: existing.succeededMcpDomains } : {}),
    };
    if (next.unattendedBlocked || next.mcpAuthRequired || next.succeededMcpDomains?.length) {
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
    ...(existing.succeededMcpDomains?.length ? { succeededMcpDomains: existing.succeededMcpDomains } : {}),
  };
  if (remaining.unattendedBlocked || remaining.browserAuthRequired || remaining.succeededMcpDomains?.length) {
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
  succeededMcpDomains?: string[];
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
    ...(existing.succeededMcpDomains?.length ? { succeededMcpDomains: existing.succeededMcpDomains } : {}),
    ...(existing.mcpAuthRequired ? { mcpAuthRequired: existing.mcpAuthRequired } : {}),
  };
}

const AUTH_BLOCKER_EN_RE =
  /\b(?:sign[- ]?in|signed\s+out|not\s+(?:signed|logged)\s+in|log[- ]?in|logged\s+out|unauthenticated|unauthorized|access\s+denied|(?:auth(?:entication)?|credentials?|token|session)\s+(?:required|expired|wall|needed|invalid)|captcha|re-?auth(?:orize|enticate)?)\b/i;

const AUTH_BLOCKER_ZH_RE =
  /(?:需要登[录陆]|请先登[录陆]|请登[录陆]|重新登[录陆]|要求登[录陆]|需登[录陆]|扫码登[录陆]|登[录陆]后|登[录陆]页(?:面)?|登[录陆](?:状态)?(?:已)?(?:过期|失效)|登[录陆]墙|未登[录陆]|会话(?:已)?过期|需要认证|身份验证|认证(?:已)?(?:过期|失效)|授权(?:已)?(?:过期|失效)|需要验证|人机验证|遇到验证码|验证码(?:拦截)?)/;

const BARE_NO_UPDATE_RE = /^(?:\s*\[\[no-update\]\]\s*)+$/i;

const TWO_PART_PUBLIC_SUFFIXES = new Set([
  'com.cn',
  'net.cn',
  'org.cn',
  'gov.cn',
  'edu.cn',
  'ac.cn',
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'co.jp',
  'ne.jp',
  'or.jp',
  'ac.jp',
  'go.jp',
  'com.hk',
  'org.hk',
  'edu.hk',
  'com.tw',
  'org.tw',
  'edu.tw',
  'com.sg',
  'com.au',
  'net.au',
  'org.au',
  'co.kr',
  'or.kr',
  'co.nz',
  'com.br',
  'co.in',
]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractRegistrableDomain(host: string): string | undefined {
  if (!host?.includes('.')) return undefined;
  // Exclude IPv4 / bracketed IPv6 literals from subdomain-stripping heuristics.
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(':')) return undefined;
  const labels = host.split('.').filter(Boolean);
  if (labels.length < 2) return undefined;
  const lastTwo = labels.slice(-2).join('.');
  if (TWO_PART_PUBLIC_SUFFIXES.has(lastTwo) && labels.length >= 3) {
    return labels.slice(-3).join('.');
  }
  return lastTwo;
}

function textReferencesDomain(text: string, rawDomain: string | undefined): boolean {
  if (!rawDomain) return false;
  const host = rawDomain.trim().replace(/:\d+$/, '').toLowerCase();
  if (!host) return false;
  const exactCandidates = new Set<string>([host]);
  if (host.startsWith('www.') && host.length > 4) {
    exactCandidates.add(host.slice(4));
  }
  for (const candidate of exactCandidates) {
    // Allow trailing punctuation like a sentence-ending `.` while blocking domain continuations (e.g. `.evil.com`).
    const pattern = new RegExp(`(?<![a-z0-9.-])${escapeRegExp(candidate)}(?![a-z0-9-]|\\.[a-z0-9])`, 'i');
    if (pattern.test(text)) return true;
  }
  const registrable = extractRegistrableDomain(host);
  if (registrable) {
    // Allow a leading dot so SSO login subdomains (e.g. `sso.company.com`) still match sibling hosts (`app.company.com`).
    const siblingPattern = new RegExp(`(?<![a-z0-9-])${escapeRegExp(registrable)}(?![a-z0-9-]|\\.[a-z0-9])`, 'i');
    if (siblingPattern.test(text)) return true;
  }
  return false;
}

const ECOSYSTEM_DOMAIN_ALIASES: Readonly<Record<string, string>> = {
  'notion.so': 'notion.com',
  'larkoffice.com': 'feishu.cn',
  'x.com': 'twitter.com',
};

function canonicalEcosystemDomain(rawDomain: string | undefined): string | undefined {
  if (!rawDomain) return undefined;
  const host = rawDomain.trim().replace(/:\d+$/u, '').toLowerCase();
  if (!host) return undefined;
  const registrable = extractRegistrableDomain(host) ?? host;
  return ECOSYSTEM_DOMAIN_ALIASES[registrable] ?? registrable;
}

export function isSameEcosystemDomain(domainA: string | undefined, domainB: string | undefined): boolean {
  const a = canonicalEcosystemDomain(domainA);
  const b = canonicalEcosystemDomain(domainB);
  return Boolean(a && b && a === b);
}

/**
 * Determines whether a staged `browserAuthRequired` notice represents a bypassed
 * candidate-site login wall that did not impede the final response.
 *
 * Strictly fail-closed: suppresses ONLY when the run succeeded without a no-update
 * signal, never explicitly attempted `browser_handoff`, and either:
 * 1) subsequently read a non-login page on another origin and produced substantive
 *    final text that mentions neither the blocked domain nor any sign-in / auth blocker; or
 * 2) completed cleanly via an authenticated HTTP MCP server in the same service
 *    ecosystem (e.g. `mcp.notion.com` succeeded while a speculative/delegated visit
 *    touched `app.notion.com`).
 */
export function shouldSuppressRecoveredBrowserAuth(params: {
  status: Run['status'];
  text?: string;
  hasNoUpdateSignal: boolean;
  browserAuth?: RunBrowserAuthRequiredRecord;
  alternateNavAfter?: boolean;
  explicitHandoff?: boolean;
  succeededMcpDomains?: readonly string[];
}): boolean {
  if (!params.browserAuth) return false;
  if (params.status !== 'succeeded') return false;
  if (params.hasNoUpdateSignal) return false;
  if (params.explicitHandoff || params.browserAuth.source === 'browser_handoff') return false;
  const trimmed = typeof params.text === 'string' ? params.text.trim() : '';
  if (!trimmed || BARE_NO_UPDATE_RE.test(trimmed)) return false;
  if (
    params.succeededMcpDomains?.length &&
    params.browserAuth.domain &&
    params.succeededMcpDomains.some((mcpDomain) => isSameEcosystemDomain(params.browserAuth!.domain, mcpDomain))
  ) {
    return true;
  }
  if (!params.alternateNavAfter) return false;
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
    succeededMcpDomains: notices.succeededMcpDomains,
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
