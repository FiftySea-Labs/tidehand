import { resolveConversationRuntimeState, type ConversationRuntimeSummary } from '@tidehand/composer-kit';
import { isTerminalRunStatus } from '@tidehand/remote-protocol';
import type { Data, Item, Run, Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { queryPendingAttentionRecords } from '../../storage/indexed-queries';
import { canApproveAttention, isOwnerPolicy, resolveRunAccess, resolveRunPrincipalId } from './grants';
import { canPolicyAccessRunMemory, isMemoryAttentionRecord } from './memory-step-redaction';
import { OWNER_PRINCIPAL_ID, type PrincipalAclPolicy } from './types';

export interface AttentionRecordLike {
  id?: unknown;
  runId?: unknown;
  kind?: unknown;
  status?: unknown;
  details?: unknown;
  [key: string]: unknown;
}

export interface AttentionAccessResolution {
  /** Whether the principal can observe this attention record at all. */
  visible: boolean;
  /** Whether the principal can submit an approval/input decision via `attention.respond`. */
  canRespond: boolean;
  /** True when `kind === 'approval'` and the principal lacks approval authority (read-only waiting view). */
  delegatedToOwner: boolean;
  /** True when the principal initiated the run (or owning root run for bubbled child approvals). */
  isRequester: boolean;
  /** True when the requester may trigger stop-loss cancellation on a delegated waiting approval. */
  canCancelRequest: boolean;
  /** Target run ID cancelled on requester stop-loss (root run for non-detached bubbled child runs). */
  cancelTargetRunId?: string;
  /** Whether this pending item counts toward Unified Inbox, badge counts, push, and Live Activity alerts. */
  countsAsActionable: boolean;
  /** Resolved requester principal ID for Owner attribution and audit metadata. */
  requesterPrincipalId?: string;
}

const INVISIBLE_ACCESS: AttentionAccessResolution = {
  visible: false,
  canRespond: false,
  delegatedToOwner: false,
  isRequester: false,
  canCancelRequest: false,
  countsAsActionable: false,
};

function readDetailsObject(raw: unknown): Data | undefined {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Data) : undefined;
}

function resolveCancelTargetRun(
  store: Store,
  run: Run,
  details: Data | undefined,
  policyId: string,
): { isRequester: boolean; cancelTargetRunId?: string } {
  const directRequester = resolveRunPrincipalId(run);
  const directIsRequester = directRequester === policyId;
  const isDetached = run.request.detachFromParent === true || run.request.origin?.asyncTask === true;
  const rawRootRunId =
    typeof details?.rootRunId === 'string' && details.rootRunId.trim().length > 0 ? details.rootRunId.trim() : '';

  if (rawRootRunId && rawRootRunId !== run.id && !isDetached) {
    const rootRun = store.get<Run>(STORE_TABLES.runs, rawRootRunId);
    if (rootRun && resolveRunPrincipalId(rootRun) === policyId) {
      return {
        isRequester: true,
        cancelTargetRunId: rootRun.id,
      };
    }
  }

  return {
    isRequester: directIsRequester,
    ...(directIsRequester ? { cancelTargetRunId: run.id } : {}),
  };
}

/**
 * Single authoritative evaluator for attention visibility, approval authority,
 * requester stop-loss cancellation, and inbox/notification eligibility.
 */
export function evaluateAttentionAccess(
  store: Store,
  policy: PrincipalAclPolicy,
  record: AttentionRecordLike,
  preloadedRun?: Run,
): AttentionAccessResolution {
  const owner = isOwnerPolicy(policy);
  const runId = typeof record.runId === 'string' ? record.runId.trim() : '';
  const run = preloadedRun ?? (runId ? store.get<Run>(STORE_TABLES.runs, runId) : undefined);
  const details = readDetailsObject(record.details);

  if (!run) {
    if (!owner) return INVISIBLE_ACCESS;
    return {
      visible: true,
      canRespond: true,
      delegatedToOwner: false,
      isRequester: true,
      canCancelRequest: false,
      countsAsActionable: true,
      requesterPrincipalId: OWNER_PRINCIPAL_ID,
    };
  }

  const runAccess = resolveRunAccess(store, policy, run);
  if (!runAccess.readable) {
    return INVISIBLE_ACCESS;
  }

  // Defense-in-depth: memory tool attention cards carry BOT memory plaintext and must
  // fail closed for any principal lacking memory access on the target BOT/run.
  if (isMemoryAttentionRecord({ details }) && !canPolicyAccessRunMemory(policy, run)) {
    return INVISIBLE_ACCESS;
  }

  const requesterPrincipalId = resolveRunPrincipalId(run);

  // Privacy-bound device capability requests (e.g. location) are strictly visible only to the initiating principal.
  if (details?.requesterOnly === true) {
    if (policy.id !== requesterPrincipalId) {
      return INVISIBLE_ACCESS;
    }
    return {
      visible: true,
      canRespond: runAccess.writable,
      delegatedToOwner: false,
      isRequester: true,
      canCancelRequest: false,
      countsAsActionable: runAccess.writable,
      requesterPrincipalId,
    };
  }

  if (owner) {
    return {
      visible: true,
      canRespond: true,
      delegatedToOwner: false,
      isRequester: requesterPrincipalId === OWNER_PRINCIPAL_ID,
      canCancelRequest: false,
      cancelTargetRunId: run.id,
      countsAsActionable: true,
      requesterPrincipalId,
    };
  }

  const { isRequester, cancelTargetRunId } = resolveCancelTargetRun(store, run, details, policy.id);

  if (record.kind === 'input') {
    const canRespond = runAccess.writable && isRequester;
    return {
      visible: true,
      canRespond,
      delegatedToOwner: false,
      isRequester,
      canCancelRequest: false,
      countsAsActionable: canRespond,
      requesterPrincipalId,
    };
  }

  if (record.kind === 'approval') {
    const authority = policy.capabilities.approvalAuthority;
    const selfScopedAuthority = authority === 'low_risk_self_only' || authority === 'self_including_high_risk';
    const canRespond =
      runAccess.writable &&
      canApproveAttention(policy, { kind: 'approval', details }) &&
      (!selfScopedAuthority || isRequester);
    const delegatedToOwner = !canRespond;
    const canCancelRequest = delegatedToOwner && isRequester && runAccess.writable && Boolean(cancelTargetRunId);
    return {
      visible: true,
      canRespond,
      delegatedToOwner,
      isRequester,
      canCancelRequest,
      ...(canCancelRequest && cancelTargetRunId ? { cancelTargetRunId } : {}),
      countsAsActionable: canRespond,
      requesterPrincipalId,
    };
  }

  return {
    visible: true,
    canRespond: false,
    delegatedToOwner: false,
    isRequester,
    canCancelRequest: false,
    countsAsActionable: false,
    requesterPrincipalId,
  };
}

/**
 * Convenience helper for checking whether an attention record belongs to a
 * writable requester eligible for stop-loss cancellation (or Host Owner).
 */
export function canPrincipalCancelAttentionRequest(
  store: Store,
  policy: PrincipalAclPolicy,
  record: AttentionRecordLike,
  preloadedRun?: Run,
): { allowed: boolean; targetRunId?: string; reason?: string } {
  const access = evaluateAttentionAccess(store, policy, record, preloadedRun);
  if (!access.visible) {
    return { allowed: false, reason: 'ATTENTION_NOT_FOUND' };
  }
  if (record.kind !== 'approval') {
    return { allowed: false, reason: 'NOT_AN_APPROVAL' };
  }
  if (isOwnerPolicy(policy)) {
    const runId = typeof record.runId === 'string' ? record.runId.trim() : '';
    return { allowed: Boolean(runId), targetRunId: access.cancelTargetRunId ?? runId };
  }
  if (!access.canCancelRequest || !access.cancelTargetRunId) {
    return { allowed: false, reason: access.isRequester ? 'ACL_FORBIDDEN' : 'REQUESTER_ONLY' };
  }
  return { allowed: true, targetRunId: access.cancelTargetRunId };
}

/**
 * Returns true when a run currently in `waiting_approval` has pending approval(s)
 * on the store and none of them are actionable for `policy`. Used so roster status
 * indicators stay calm (`running`) instead of amber `waiting` for non-approvers.
 */
export function isRunWaitingOnlyOnDelegatedApproval(store: Store, policy: PrincipalAclPolicy, run: Run): boolean {
  if (isOwnerPolicy(policy) || run.status !== 'waiting_approval') return false;
  const pendingRecords = queryPendingAttentionRecords<
    Item & { runId?: string; kind?: string; status: string; createdAt: number; details?: Data }
  >(store);
  let foundPendingOnRun = false;
  for (const att of pendingRecords) {
    if (att.status !== 'pending' || att.runId !== run.id) continue;
    foundPendingOnRun = true;
    const access = evaluateAttentionAccess(store, policy, att, run);
    if (access.visible && access.countsAsActionable) return false;
  }
  return foundPendingOnRun;
}

/**
 * Normalizes a Flow list row's `activeRunStatus` / `latestRunStatus` for a scoped
 * principal so a Flow paused solely on delegated approval does not render an amber
 * approval-needed indicator in the roster.
 */
export function scopeFlowListStatusForPolicy<T extends Record<string, unknown>>(
  store: Store,
  policy: PrincipalAclPolicy,
  flowId: string,
  row: T,
): T {
  if (isOwnerPolicy(policy)) return row;
  if (row.activeRunStatus !== 'waiting_approval' && row.latestRunStatus !== 'waiting_approval') return row;
  const latestRunId = typeof row.latestRunId === 'string' ? row.latestRunId : '';
  const latestRun = latestRunId ? store.get<Run>(STORE_TABLES.runs, latestRunId) : undefined;
  const waitingFlowRun =
    latestRun && latestRun.status === 'waiting_approval'
      ? latestRun
      : store
          .list<Run>(STORE_TABLES.runs)
          .find(
            (r) =>
              r.request.executor.kind === 'flow' && r.request.executor.id === flowId && r.status === 'waiting_approval',
          );
  if (!waitingFlowRun || !isRunWaitingOnlyOnDelegatedApproval(store, policy, waitingFlowRun)) return row;
  return {
    ...row,
    ...(row.activeRunStatus === 'waiting_approval' ? { activeRunStatus: 'running' } : {}),
    ...(row.latestRunStatus === 'waiting_approval' ? { latestRunStatus: 'running' } : {}),
  };
}

/**
 * Adjusts a session row's `runtimeSummary` for a non-owner principal so pending
 * approvals that the principal cannot approve NEVER inflate `pendingAttentionCount`
 * or force the session into an amber `awaiting` state.
 */
export function scopeSessionRuntimeSummaryForPolicy<T extends Record<string, unknown>>(
  store: Store,
  policy: PrincipalAclPolicy,
  entityKind: 'bot' | 'group',
  entityId: string,
  sessionId: string,
  row: T,
): T {
  if (isOwnerPolicy(policy)) return row;
  const rawSummary = row.runtimeSummary as ConversationRuntimeSummary | undefined;
  if (!rawSummary || typeof rawSummary !== 'object') return row;
  if ((rawSummary.pendingAttentionCount ?? 0) <= 0 && rawSummary.state !== 'awaiting') {
    return row;
  }

  let actionableCount = 0;
  const pendingRecords = queryPendingAttentionRecords<
    Item & { runId?: string; kind?: string; status: string; createdAt: number; details?: Data }
  >(store);
  const runsById = new Map<string, Run>();
  for (const att of pendingRecords) {
    if (att.status !== 'pending' || typeof att.runId !== 'string' || !att.runId) continue;
    let run = runsById.get(att.runId);
    if (!run) {
      run = store.get<Run>(STORE_TABLES.runs, att.runId);
      if (run) runsById.set(att.runId, run);
    }
    if (!run || isTerminalRunStatus(run.status)) continue;

    const details = readDetailsObject(att.details);
    const matchesSession =
      entityKind === 'bot'
        ? (run.request.executor.kind === 'bot' &&
            run.request.executor.id === entityId &&
            run.request.target.sessionId === sessionId) ||
          (details?.rootBotId === entityId && details?.rootSessionId === sessionId)
        : (run.request.trigger === 'group_message' &&
            run.request.target.groupChatId === entityId &&
            (run.request.target.groupSessionId ?? run.request.target.sessionId) === sessionId) ||
          (details?.rootGroupChatId === entityId &&
            (details?.rootGroupSessionId ?? details?.rootSessionId) === sessionId);
    if (!matchesSession) continue;

    const access = evaluateAttentionAccess(store, policy, att, run);
    if (access.visible && access.countsAsActionable) {
      actionableCount += 1;
    }
  }

  if (
    actionableCount === rawSummary.pendingAttentionCount &&
    !(actionableCount === 0 && rawSummary.state === 'awaiting')
  ) {
    return row;
  }

  const isRunning =
    rawSummary.state === 'running' || rawSummary.state === 'awaiting' || (rawSummary.queuedCount ?? 0) > 0;
  const hasRecentError =
    (typeof rawSummary.lastError === 'string' && rawSummary.lastError.length > 0) ||
    (typeof rawSummary.lastErrorAt === 'number' && rawSummary.lastErrorAt > 0);
  const nextState = resolveConversationRuntimeState({
    pendingAttentionCount: actionableCount,
    hasRecentError,
    isRunning,
    unreadDone: rawSummary.unreadDone === true,
  });

  return {
    ...row,
    runtimeSummary: {
      ...rawSummary,
      pendingAttentionCount: actionableCount,
      state: nextState,
    },
  };
}
