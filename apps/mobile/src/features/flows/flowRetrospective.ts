import type {
  FlowOptimizationDiffItem,
  FlowOptimizationRootCauseCategory,
  UnifiedInboxItem,
} from '@tidehand/remote-protocol';

export type MobileFlowOptimizationConfidence = 'high' | 'medium' | 'low';

export interface MobileFlowOptimizationEvidence {
  runId: string;
  stepId?: string;
  stepLabel?: string;
  detail: string;
}

export interface MobileFlowOptimizationRepairContext {
  browserProfileKey?: string;
  browserProfileName?: string;
  browserDomain?: string;
  settingsRoute?: 'settings/models' | 'settings/capabilities' | 'settings/mcp';
}

export interface MobileFlowOptimizationView {
  suggestionId: string;
  flowId: string;
  flowName: string;
  hostId?: string;
  baseFlowVersion: number;
  rootCauseCategory: FlowOptimizationRootCauseCategory;
  confidence: MobileFlowOptimizationConfidence;
  failureCount: number;
  title: string;
  summary: string;
  analyzedRunIds: string[];
  evidence?: MobileFlowOptimizationEvidence[];
  proposedPatch?: {
    summary: string;
    diffItems: FlowOptimizationDiffItem[];
    changedCount: number;
  };
  repairContext?: MobileFlowOptimizationRepairContext;
}

export interface MobileFlowRetrospectiveListItem {
  id: string;
  flowId: string;
  flowName?: string;
  baseFlowVersion: number;
  status: string;
  rootCauseCategory: FlowOptimizationRootCauseCategory;
  confidence?: MobileFlowOptimizationConfidence;
  failureCount: number;
  title: string;
  summary: string;
  analyzedRunIds: string[];
  evidence?: MobileFlowOptimizationEvidence[];
  proposedPatch?: {
    summary?: string;
    diffItems?: FlowOptimizationDiffItem[];
    changedCount?: number;
  };
  repairContext?: MobileFlowOptimizationRepairContext;
  appliedFlowVersion?: number;
  createdAt?: number;
  updatedAt?: number;
}

export interface MobileFlowRetrospectiveFailure {
  at: number;
  reason: string;
  detail?: string;
  runId?: string;
  flowVersion: number;
}

export interface MobileFlowRetrospectiveListResponse {
  flowId?: string;
  items: MobileFlowRetrospectiveListItem[];
  inFlight: boolean;
  cooldownUntil?: number;
  backoffUntil?: number;
  lastFailure?: MobileFlowRetrospectiveFailure;
  fetchFailed?: boolean;
}

function normalizeCategory(raw: unknown): FlowOptimizationRootCauseCategory {
  if (raw === 'external_dependency' || raw === 'model_routing') return raw;
  return 'definition_design';
}

function normalizeConfidence(raw: unknown): MobileFlowOptimizationConfidence {
  if (raw === 'high' || raw === 'low') return raw;
  return 'medium';
}

function normalizeDiffPatch(raw: unknown): MobileFlowOptimizationView['proposedPatch'] | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const candidate = raw as {
    summary?: unknown;
    diffItems?: unknown;
    changedCount?: unknown;
  };
  const diffItems = Array.isArray(candidate.diffItems)
    ? (candidate.diffItems as FlowOptimizationDiffItem[]).filter(
        (item) => item && typeof item.targetLabel === 'string' && typeof item.field === 'string',
      )
    : [];
  if (diffItems.length === 0) return undefined;
  return {
    summary: typeof candidate.summary === 'string' ? candidate.summary : '',
    diffItems,
    changedCount: typeof candidate.changedCount === 'number' ? candidate.changedCount : diffItems.length,
  };
}

function normalizeEvidence(raw: unknown): MobileFlowOptimizationEvidence[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const rows = (raw as MobileFlowOptimizationEvidence[]).filter(
    (entry) => entry && typeof entry.runId === 'string' && typeof entry.detail === 'string',
  );
  return rows.length > 0 ? rows : undefined;
}

function normalizeRepairContext(raw: unknown): MobileFlowOptimizationRepairContext | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const candidate = raw as MobileFlowOptimizationRepairContext;
  if (!candidate.browserProfileKey && !candidate.browserDomain && !candidate.settingsRoute) {
    return undefined;
  }
  return candidate;
}

/**
 * Extracts a strongly typed mobile optimization view model from a Unified Inbox item.
 */
export function parseMobileFlowOptimizationFromInboxItem(item: UnifiedInboxItem): MobileFlowOptimizationView {
  const payload = item.payload ?? {};
  const analyzedRunIds = Array.isArray(payload.analyzedRunIds)
    ? payload.analyzedRunIds.filter((v): v is string => typeof v === 'string' && v.length > 0)
    : [];
  const proposedPatch = normalizeDiffPatch(payload.proposedPatch);
  const evidence = normalizeEvidence(payload.evidence);
  const repairContext = normalizeRepairContext(payload.repairContext);

  return {
    suggestionId: typeof payload.suggestionId === 'string' ? payload.suggestionId : item.ref,
    flowId: typeof payload.flowId === 'string' ? payload.flowId : item.entity.id,
    flowName: item.entity.name,
    hostId: item.entity.hostId,
    baseFlowVersion: typeof payload.baseFlowVersion === 'number' ? payload.baseFlowVersion : 1,
    rootCauseCategory: normalizeCategory(payload.rootCauseCategory),
    confidence: normalizeConfidence(payload.confidence),
    failureCount: typeof payload.failureCount === 'number' ? payload.failureCount : Math.max(1, analyzedRunIds.length),
    title: item.title,
    summary: item.summary ?? '',
    analyzedRunIds,
    ...(evidence ? { evidence } : {}),
    ...(proposedPatch ? { proposedPatch } : {}),
    ...(repairContext ? { repairContext } : {}),
  };
}

/**
 * Extracts a strongly typed mobile optimization view model from a `flows.retrospective.list` item.
 */
export function parseMobileFlowOptimizationFromRecord(
  record: MobileFlowRetrospectiveListItem,
  fallback: { flowName: string; hostId?: string },
): MobileFlowOptimizationView {
  const analyzedRunIds = Array.isArray(record.analyzedRunIds)
    ? record.analyzedRunIds.filter((v): v is string => typeof v === 'string' && v.length > 0)
    : [];
  const proposedPatch = normalizeDiffPatch(record.proposedPatch);
  const evidence = normalizeEvidence(record.evidence);
  const repairContext = normalizeRepairContext(record.repairContext);

  return {
    suggestionId: record.id,
    flowId: record.flowId,
    flowName: record.flowName || fallback.flowName,
    hostId: fallback.hostId,
    baseFlowVersion: typeof record.baseFlowVersion === 'number' ? record.baseFlowVersion : 1,
    rootCauseCategory: normalizeCategory(record.rootCauseCategory),
    confidence: normalizeConfidence(record.confidence),
    failureCount: typeof record.failureCount === 'number' ? record.failureCount : Math.max(1, analyzedRunIds.length),
    title: record.title,
    summary: record.summary ?? '',
    analyzedRunIds,
    ...(evidence ? { evidence } : {}),
    ...(proposedPatch ? { proposedPatch } : {}),
    ...(repairContext ? { repairContext } : {}),
  };
}

/**
 * Returns true when the suggestion has no automatic definition patch and requires
 * local host sign-in or Desktop-only settings changes (e.g. browser profile auth).
 */
export function requiresDesktopRepair(view: MobileFlowOptimizationView): boolean {
  if (view.proposedPatch && view.proposedPatch.diffItems.length > 0) return false;
  return Boolean(view.repairContext?.browserProfileKey || view.repairContext?.settingsRoute);
}
