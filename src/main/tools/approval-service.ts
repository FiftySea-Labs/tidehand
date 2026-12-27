import { createHash } from 'node:crypto';
import {
  HostError,
  type Data,
  type Execution,
  type ExecutorPermissionPolicy,
  type Item,
  type ObjectRef,
  type Run,
  type Store,
} from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import {
  getExecutorSecurityEpochs,
  getWorkspaceSkillTrustRevokeEpoch,
  hasFlowTightenedSinceVersion,
} from '../policy/approval-epochs';
import { isAnyBrowserToolName } from '../integrations/browser';
import { isComputerToolName } from '../integrations/computer-use';
import { extractDomainFromUrl, recordRunUnattendedBlock } from '../policy/run-guardrails';
import { shouldFailClosedOnApproval } from '../policy/run-origin';
import { hasEnabledScheduleForExecutor } from '../policy/schedule-readiness';
import { isShellAllowed } from '../policy/shell-policy';
import {
  canResolveUnattendedBlockViaTrustedUpgrade,
  HIGH_RISK_SENSITIVE_REASONS,
  isExternalGroupChannel,
  isNativeGroupChatRun,
  isNonOwnerRun,
  isPrivateOwnerNativeGroupChat,
  isTrustedOwnerBypass,
  isUnattendedFailClosedRun,
  normalizeExecutorPermissionPolicy,
  permissionPolicyRank,
  resolveEffectiveExecutorPolicy,
  resolveGroupLanePolicy,
} from '../policy/trusted-policy';
import { principalSecurityDigest, type PrincipalAclPolicy } from '../remote/acl';
import { buildAttentionPresentation } from '../runtime/attention-presenter';
import type { PermissionAutoReviewer } from '../policy/auto-review-contract';
import { createApprovalAutoReviewCoordinator } from './approval-auto-review';
import { createToolReceiptWriter } from './receipts';
import type { ToolApprovalOptions } from './types';

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export interface ApprovalRulesPort {
  matches(executor: ObjectRef, scopeKey: string, context?: { workspacePath?: string; now?: number }): boolean;
  save(entry: {
    executor: ObjectRef;
    scopeKey: string;
    scopeLabel: string;
    toolName: string;
    workspacePath?: string;
    policySnapshot?: ExecutorPermissionPolicy;
  }): unknown;
}

export interface McpLookupPort {
  find(name: string):
    | {
        server: { id?: string; name: string };
        tool: {
          name: string;
          description?: string;
          annotations?: { destructiveHint?: boolean; readOnlyHint?: boolean };
        };
      }
    | undefined;
}

const MAX_SESSION_APPROVAL_BUCKETS = 200;

type ExecutorRecordLike = Item & {
  version?: number;
  permissionPolicy?: string;
  allowShell?: boolean;
  allowWorkspaceWrite?: boolean;
  workspacePath?: string;
  archived?: boolean;
};

type SessionRecordLike = Item & {
  planMode?: boolean;
};

type SessionApprovalEntry = {
  label: string;
  executor: ObjectRef;
  workspacePath: string;
  policyRank: number;
  allowShell: boolean;
  allEpoch: number;
  shellEpoch: number;
  workspaceSkillEpoch?: number;
  executorVersion?: number;
};

export interface ApprovalSecuritySnapshot {
  executorKind: 'bot' | 'flow';
  executorId: string;
  entityExisted: boolean;
  archived: boolean;
  policyRank: number;
  shellAllowed: boolean;
  allowWorkspaceWrite: boolean;
  workspacePath: string;
  planMode: boolean;
  privateOwnerGroup: boolean;
  aclSecurityDigest: string | undefined;
}

function readExecutorRecord(store: Store, executor: ObjectRef): ExecutorRecordLike | undefined {
  const table = executor.kind === 'bot' ? 'bots' : executor.kind === 'flow' ? 'flows' : undefined;
  return table ? store.get<ExecutorRecordLike>(table, executor.id) : undefined;
}

function readRunPlanMode(store: Store, run: Run): boolean {
  const sessionId = typeof run.request.target.sessionId === 'string' ? run.request.target.sessionId : undefined;
  if (!sessionId || run.request.executor.kind !== 'bot') return false;
  return store.get<SessionRecordLike>(STORE_TABLES.bot_sessions, sessionId)?.planMode === true;
}

export function captureApprovalSecuritySnapshot(
  store: Store,
  run: Run,
  resolveRunPolicy: (run: Run) => PrincipalAclPolicy | undefined,
): ApprovalSecuritySnapshot | undefined {
  const kind = run.request.executor.kind;
  if (kind !== 'bot' && kind !== 'flow') return undefined;
  const entity = readExecutorRecord(store, run.request.executor);
  const runPolicy = resolveRunPolicy(run);
  const effectivePolicy = resolveEffectiveExecutorPolicy(kind, entity?.permissionPolicy, run.request.origin);
  const isNativeGroupChat = isNativeGroupChatRun(run);
  const privateOwnerGroup = isNativeGroupChat ? isPrivateOwnerNativeGroupChat(store, run, runPolicy) : false;
  const trustedOwnerFlow =
    kind === 'flow' &&
    isTrustedOwnerBypass(effectivePolicy, {
      isGroupChannel: isExternalGroupChannel(run),
      nonOwnerRun: isNonOwnerRun(run, runPolicy),
      isNativeGroupChat,
      privateOwnerGroup,
      allowNonOwnerTrusted: runPolicy?.capabilities.allowTrustedMode === true,
    });
  return {
    executorKind: kind,
    executorId: run.request.executor.id,
    entityExisted: Boolean(entity),
    archived: entity?.archived === true,
    policyRank: permissionPolicyRank(effectivePolicy, kind),
    shellAllowed: isShellAllowed(kind, entity),
    allowWorkspaceWrite: kind === 'flow' ? entity?.allowWorkspaceWrite === true || trustedOwnerFlow : true,
    workspacePath: entity?.workspacePath ?? '',
    planMode: readRunPlanMode(store, run),
    privateOwnerGroup,
    aclSecurityDigest: principalSecurityDigest(runPolicy),
  };
}

export function hasPolicyTightenedSince(
  store: Store,
  run: Run,
  snapshot: ApprovalSecuritySnapshot | undefined,
  resolveRunPolicy: (run: Run) => PrincipalAclPolicy | undefined,
): boolean {
  if (!snapshot) return false;
  const current = captureApprovalSecuritySnapshot(store, run, resolveRunPolicy);
  if (!current) return false;
  if (snapshot.entityExisted && (!current.entityExisted || (!snapshot.archived && current.archived))) {
    return true;
  }
  if (current.policyRank < snapshot.policyRank) return true;
  if (snapshot.shellAllowed && !current.shellAllowed) return true;
  if (snapshot.allowWorkspaceWrite && !current.allowWorkspaceWrite) return true;
  if (snapshot.workspacePath !== current.workspacePath) return true;
  if (!snapshot.planMode && current.planMode) return true;
  if (snapshot.privateOwnerGroup && !current.privateOwnerGroup) return true;
  if (snapshot.aclSecurityDigest !== current.aclSecurityDigest) return true;
  return false;
}

function isShellScopeKey(scopeKey: string): boolean {
  return scopeKey.startsWith('run_shell:') || scopeKey.startsWith('native:shell:');
}

function isWorkspaceSkillScopeKey(scopeKey: string | undefined): boolean {
  return Boolean(scopeKey?.startsWith('workspace_skill:'));
}

export function canDirectApplyControlAction(
  run: Run,
  policy: 'ask' | 'workspace_auto' | 'trusted',
  nonOwner: boolean,
): boolean {
  const isGroupChannel = run.request.origin?.kind === 'channel' && run.request.origin?.chatType === 'group';
  const isNativeGroupChat = run.request.trigger === 'group_message' || run.request.origin?.isGroupChat === true;
  return (
    run.request.executor.kind === 'bot' &&
    run.request.trigger === 'bot_message' &&
    !nonOwner &&
    !isGroupChannel &&
    !isNativeGroupChat &&
    (policy === 'workspace_auto' || policy === 'trusted')
  );
}

export interface ApprovalServiceDeps {
  store: Store;
  mcp: McpLookupPort;
  dataRoot?: string;
  approvalRules?: ApprovalRulesPort;
  getPermissionAutoReviewer?: () => PermissionAutoReviewer | undefined;
  resolveRunPolicy: (run: Run) => PrincipalAclPolicy | undefined;
  enforceLive: (execution: Execution) => void;
  onClearSessionHandoffApprovals?: (sessionId: string) => void;
}

/**
 * Encapsulates ephemeral session-level pre-authorization buckets, persistent
 * approval-rule matching, unattended fail-closed blocking, post-wait TOCTOU
 * re-verification, and attention card presentation for all tool approvals.
 */
export function createApprovalService(deps: ApprovalServiceDeps) {
  const {
    store,
    mcp,
    dataRoot,
    approvalRules,
    getPermissionAutoReviewer,
    resolveRunPolicy,
    enforceLive,
    onClearSessionHandoffApprovals,
  } = deps;

  const autoReview = createApprovalAutoReviewCoordinator({
    store,
    dataRoot,
    getReviewer: getPermissionAutoReviewer,
    resolveRunPolicy,
    captureSnapshot: (run) => captureApprovalSecuritySnapshot(store, run, resolveRunPolicy),
    hasPolicyTightened: (run, snapshot) => hasPolicyTightenedSince(store, run, snapshot, resolveRunPolicy),
    enforceLive,
  });

  // Ephemeral in-memory session-level and run-level pre-authorization buckets (cleared on host restart
  // and run settlement respectively). Destructive tools, high-risk shell commands, safety-floor actions,
  // non-owner runs, group chats, and unattended runs are NEVER remembered.
  const sessionApprovals = new Map<string, Map<string, SessionApprovalEntry>>();
  const runApprovals = new Map<string, Map<string, SessionApprovalEntry>>();

  function hasValidRunApproval(runId: string, scopeKey: string): boolean {
    const bucket = runApprovals.get(runId);
    if (!bucket) return false;
    const entry = bucket.get(scopeKey);
    if (!entry) return false;
    if (!isSessionEntryStillValid(entry, scopeKey)) {
      bucket.delete(scopeKey);
      if (bucket.size === 0) runApprovals.delete(runId);
      return false;
    }
    return true;
  }

  function rememberRunApproval(runId: string, executor: ObjectRef, scopeKey: string, scopeLabel: string) {
    let bucket = runApprovals.get(runId);
    if (!bucket) {
      if (runApprovals.size >= MAX_SESSION_APPROVAL_BUCKETS) {
        const oldest = runApprovals.keys().next().value;
        if (oldest) runApprovals.delete(oldest);
      }
      bucket = new Map<string, SessionApprovalEntry>();
      runApprovals.set(runId, bucket);
    }
    const kind = executor.kind === 'bot' || executor.kind === 'flow' ? executor.kind : 'bot';
    const entity = readExecutorRecord(store, executor);
    const epochs = getExecutorSecurityEpochs(store, executor);
    bucket.set(scopeKey, {
      label: scopeLabel,
      executor,
      workspacePath: entity?.workspacePath ?? '',
      policyRank: permissionPolicyRank(entity?.permissionPolicy, kind),
      allowShell: isShellAllowed(kind, entity),
      allEpoch: epochs.allEpoch,
      shellEpoch: epochs.shellEpoch,
      ...(isWorkspaceSkillScopeKey(scopeKey)
        ? { workspaceSkillEpoch: getWorkspaceSkillTrustRevokeEpoch(store, scopeKey) }
        : {}),
      executorVersion: typeof entity?.version === 'number' ? entity.version : undefined,
    });
  }

  function clearRunApprovals(runId: string): { cleared: number } {
    const removed = runApprovals.get(runId)?.size ?? 0;
    runApprovals.delete(runId);
    autoReview.clearRun(runId);
    return { cleared: removed };
  }

  function sessionBucketKey(run: Run): string {
    if (run.request.trigger === 'group_message') {
      const groupSessionId = run.request.target.groupSessionId ?? run.request.target.sessionId;
      return groupSessionId ? `group:${groupSessionId}:${run.request.executor.id}` : `run:${run.id}`;
    }
    return typeof run.request.target.sessionId === 'string' && run.request.target.sessionId
      ? `session:${run.request.target.sessionId}`
      : `run:${run.id}`;
  }

  function isSessionEntryStillValid(entry: SessionApprovalEntry, scopeKey: string): boolean {
    const kind = entry.executor.kind;
    if (kind !== 'bot' && kind !== 'flow') return true;
    const epochs = getExecutorSecurityEpochs(store, entry.executor);
    if (epochs.allEpoch !== entry.allEpoch) return false;
    const isShell = isShellScopeKey(scopeKey);
    if (isShell && epochs.shellEpoch !== entry.shellEpoch) return false;
    if (
      isWorkspaceSkillScopeKey(scopeKey) &&
      getWorkspaceSkillTrustRevokeEpoch(store, scopeKey) !== (entry.workspaceSkillEpoch ?? 0)
    ) {
      return false;
    }
    const entity = readExecutorRecord(store, entry.executor);
    if (!entity || entity.archived === true) return false;
    if ((entity.workspacePath ?? '') !== entry.workspacePath) return false;
    if (permissionPolicyRank(entity.permissionPolicy, kind) < entry.policyRank) return false;
    if (isShell && !isShellAllowed(kind, entity)) return false;
    if (
      kind === 'flow' &&
      hasFlowTightenedSinceVersion(store, entry.executor.id, entry.executorVersion, {
        workspacePath: entry.workspacePath,
        policyRank: entry.policyRank,
        isShellScope: isShell,
      })
    ) {
      return false;
    }
    return true;
  }

  function hasValidSessionApproval(bucketKey: string, scopeKey: string): boolean {
    const bucket = sessionApprovals.get(bucketKey);
    if (!bucket) return false;
    const entry = bucket.get(scopeKey);
    if (!entry) return false;
    if (!isSessionEntryStillValid(entry, scopeKey)) {
      bucket.delete(scopeKey);
      if (bucket.size === 0) sessionApprovals.delete(bucketKey);
      return false;
    }
    return true;
  }

  function rememberSessionApproval(bucketKey: string, executor: ObjectRef, scopeKey: string, scopeLabel: string) {
    let bucket = sessionApprovals.get(bucketKey);
    if (!bucket) {
      if (sessionApprovals.size >= MAX_SESSION_APPROVAL_BUCKETS) {
        const oldest = sessionApprovals.keys().next().value;
        if (oldest) sessionApprovals.delete(oldest);
      }
      bucket = new Map<string, SessionApprovalEntry>();
      sessionApprovals.set(bucketKey, bucket);
    }
    const kind = executor.kind === 'bot' || executor.kind === 'flow' ? executor.kind : 'bot';
    const entity = readExecutorRecord(store, executor);
    const epochs = getExecutorSecurityEpochs(store, executor);
    bucket.set(scopeKey, {
      label: scopeLabel,
      executor,
      workspacePath: entity?.workspacePath ?? '',
      policyRank: permissionPolicyRank(entity?.permissionPolicy, kind),
      allowShell: isShellAllowed(kind, entity),
      allEpoch: epochs.allEpoch,
      shellEpoch: epochs.shellEpoch,
      ...(isWorkspaceSkillScopeKey(scopeKey)
        ? { workspaceSkillEpoch: getWorkspaceSkillTrustRevokeEpoch(store, scopeKey) }
        : {}),
      executorVersion: typeof entity?.version === 'number' ? entity.version : undefined,
    });
  }

  function collectValidBucketScopes(bucketKey: string): Array<{ key: string; label: string }> {
    const bucket = sessionApprovals.get(bucketKey);
    if (!bucket) return [];
    const valid: Array<{ key: string; label: string }> = [];
    for (const [key, entry] of [...bucket.entries()]) {
      if (!isSessionEntryStillValid(entry, key)) {
        bucket.delete(key);
        continue;
      }
      valid.push({ key, label: entry.label });
    }
    if (bucket.size === 0) sessionApprovals.delete(bucketKey);
    return valid;
  }

  function listSessionApprovals(
    sessionId: string | undefined,
    options?: { groupSessionId?: string; botId?: string },
  ): { scopes: Array<{ key: string; label: string }> } {
    if (options?.groupSessionId) {
      const prefix = options.botId
        ? `group:${options.groupSessionId}:${options.botId}`
        : `group:${options.groupSessionId}:`;
      const scopes: Array<{ key: string; label: string }> = [];
      for (const key of [...sessionApprovals.keys()]) {
        if (options.botId ? key === prefix : key.startsWith(prefix)) {
          scopes.push(...collectValidBucketScopes(key));
        }
      }
      return { scopes };
    }
    if (!sessionId) return { scopes: [] };
    return { scopes: collectValidBucketScopes(`session:${sessionId}`) };
  }

  function clearSessionApprovals(sessionId: string): { cleared: number } {
    const removed = sessionApprovals.get(`session:${sessionId}`)?.size ?? 0;
    sessionApprovals.delete(`session:${sessionId}`);
    autoReview.clearSession(sessionId);
    onClearSessionHandoffApprovals?.(sessionId);
    return { cleared: removed };
  }

  function clearGroupSessionApprovals(groupSessionId: string, botId?: string): { cleared: number } {
    const prefix = botId ? `group:${groupSessionId}:${botId}` : `group:${groupSessionId}:`;
    let cleared = 0;
    for (const [bucketKey, bucket] of [...sessionApprovals.entries()]) {
      if (botId ? bucketKey === prefix : bucketKey.startsWith(prefix)) {
        cleared += bucket.size;
        sessionApprovals.delete(bucketKey);
      }
    }
    onClearSessionHandoffApprovals?.(groupSessionId);
    return { cleared };
  }

  function clearExecutorSessionApprovals(executor: ObjectRef): { cleared: number } {
    let cleared = 0;
    for (const [bucketKey, bucket] of [...sessionApprovals.entries()]) {
      for (const [scopeKey, entry] of [...bucket.entries()]) {
        if (entry.executor.kind === executor.kind && entry.executor.id === executor.id) {
          bucket.delete(scopeKey);
          cleared += 1;
        }
      }
      if (bucket.size === 0) sessionApprovals.delete(bucketKey);
    }
    autoReview.clearExecutor(executor);
    return { cleared };
  }

  function resolveHasEnabledSchedule(run: Run): boolean {
    let enclosingFlowId = run.request.executor.kind === 'flow' ? run.request.executor.id : undefined;
    if (!enclosingFlowId && run.request.parentRunId) {
      let cursor = store.get<Run>(STORE_TABLES.runs, run.request.parentRunId);
      const seenAncestors = new Set<string>([run.id]);
      while (cursor && !seenAncestors.has(cursor.id)) {
        seenAncestors.add(cursor.id);
        if (cursor.request.executor.kind === 'flow') {
          enclosingFlowId = cursor.request.executor.id;
          break;
        }
        cursor = cursor.request.parentRunId ? store.get<Run>(STORE_TABLES.runs, cursor.request.parentRunId) : undefined;
      }
    }
    return hasEnabledScheduleForExecutor(store, run.request.executor, enclosingFlowId);
  }

  function buildUnattendedBlockProvenance(
    run: Run,
    params: {
      isSafetyFloor: boolean;
      nonBypassableOnTrustedUpgrade: boolean;
      destructive: boolean;
      isGroupChannel: boolean;
      nonOwnerRun: boolean;
      sensitiveReason?: string;
      allowTrustedUpgrade?: boolean;
    },
  ): {
    executor: ObjectRef;
    executorName: string;
    executorPolicy: ExecutorPermissionPolicy;
    canUpgradeToTrusted: boolean;
  } {
    const blockedExecutor = run.request.executor;
    const blockedEntity = store.get<
      Item & { name?: string; definition?: { name?: string }; permissionPolicy?: ExecutorPermissionPolicy }
    >(blockedExecutor.kind === 'bot' ? STORE_TABLES.bots : STORE_TABLES.flows, blockedExecutor.id);
    const blockedExecutorName =
      typeof blockedEntity?.definition?.name === 'string' && blockedEntity.definition.name.trim()
        ? blockedEntity.definition.name.trim()
        : typeof blockedEntity?.name === 'string' && blockedEntity.name.trim()
          ? blockedEntity.name.trim()
          : blockedExecutor.id;
    const blockedPolicy = normalizeExecutorPermissionPolicy(blockedExecutor.kind, blockedEntity?.permissionPolicy);
    const canUpgradeToTrusted =
      params.allowTrustedUpgrade !== false &&
      canResolveUnattendedBlockViaTrustedUpgrade({
        currentPolicy: blockedPolicy,
        isSafetyFloor: params.isSafetyFloor,
        nonBypassableOnTrustedUpgrade: params.nonBypassableOnTrustedUpgrade,
        destructive: params.destructive,
        isGroupChannel: params.isGroupChannel,
        nonOwnerRun: params.nonOwnerRun,
        sensitiveReason: params.sensitiveReason,
      });
    return {
      executor: blockedExecutor,
      executorName: blockedExecutorName,
      executorPolicy: blockedPolicy,
      canUpgradeToTrusted,
    };
  }

  type PreApprovalAskContext = {
    kind: 'ask';
    bucketKey: string;
    isGroupChannel: boolean;
    riskLevel: 'low' | 'medium' | 'high';
    nonBypassableOnTrustedUpgrade: boolean;
    sessionApprovalEligible: boolean;
    runApprovalEligible: boolean;
    runScopeKey?: string;
    disableRulePersistence: boolean;
    ruleEligible: boolean;
    effectiveReason: string;
  };

  type PreApprovalResult =
    | { kind: 'fail_closed'; reason: string; domain?: string; profileName?: string }
    | { kind: 'cached'; source: 'session' | 'rule' }
    | PreApprovalAskContext;

  function evaluatePreApproval(
    execution: Execution,
    params: {
      toolName: string;
      signal?: AbortSignal;
      isSafetyFloor: boolean;
      rawReason?: string;
      destructive: boolean;
      requestedRiskLevel?: 'low' | 'medium' | 'high';
      nonBypassableOnTrustedUpgrade?: boolean;
      explicitFailClosed?: boolean;
      scopeKey?: string;
      hostRunScopeKey?: string;
      disableRulePersistence?: boolean;
      extraUrl?: string;
      profileKey?: string;
      profileName?: string;
    },
  ): PreApprovalResult {
    if (params.signal?.aborted || execution.signal.aborted) throw new HostError('EXECUTION_CANCELLED');
    const isGroupChannel = isExternalGroupChannel(execution.run);
    const isRemoteOrigin =
      execution.run.request.origin?.kind === 'remote' || execution.run.request.origin?.kind === 'remote_mobile';
    const nonOwner = isNonOwnerRun(execution.run, resolveRunPolicy(execution.run));
    const hasHighRiskReason = typeof params.rawReason === 'string' && HIGH_RISK_SENSITIVE_REASONS.has(params.rawReason);
    // Invariant: safety-floor, destructive, group-channel, and high-risk-reason calls
    // must NEVER be downgraded below 'high' by caller options, and safety-floor calls are
    // always non-bypassable on trusted upgrade and ineligible for session/rule auto-remembering.
    const forceHighRisk = params.isSafetyFloor || params.destructive || isGroupChannel || hasHighRiskReason;
    const riskLevel: 'low' | 'medium' | 'high' = forceHighRisk ? 'high' : (params.requestedRiskLevel ?? 'medium');
    const isHighRisk = riskLevel === 'high' || forceHighRisk;
    const nonBypassableOnTrustedUpgrade = Boolean(params.nonBypassableOnTrustedUpgrade || params.isSafetyFloor);
    const effectiveReason =
      params.rawReason ?? (isGroupChannel ? 'GROUP_CHAT_MUTATION_APPROVAL' : 'TOOL_APPROVAL_REQUIRED');

    // Unattended and detached async fail-closed ALWAYS precedes session memory and persistent approval rules.
    const isUnattendedRun = isUnattendedFailClosedRun(execution.run);
    if (shouldFailClosedOnApproval(execution.run) || params.explicitFailClosed === true) {
      const domain = extractDomainFromUrl(params.extraUrl);
      recordRunUnattendedBlock(store, execution.run.id, {
        toolName: params.toolName,
        reason: effectiveReason,
        ...(domain ? { domain } : {}),
        ...(params.profileKey ? { profileKey: params.profileKey } : {}),
        ...(params.profileName ? { profileName: params.profileName } : {}),
        riskLevel,
        ...buildUnattendedBlockProvenance(execution.run, {
          isSafetyFloor: params.isSafetyFloor,
          nonBypassableOnTrustedUpgrade,
          destructive: params.destructive,
          isGroupChannel,
          nonOwnerRun: nonOwner,
          sensitiveReason: params.rawReason,
          allowTrustedUpgrade: isUnattendedRun,
        }),
        blockedAt: Date.now(),
      });
      return { kind: 'fail_closed', reason: effectiveReason, domain, profileName: params.profileName };
    }

    const bucketKey = sessionBucketKey(execution.run);
    const isNativeGroupChat = isNativeGroupChatRun(execution.run);
    const sessionApprovalEligible = Boolean(
      params.scopeKey && !params.isSafetyFloor && !isHighRisk && !nonOwner && !isGroupChannel,
    );
    const runScopeKey = params.scopeKey ?? params.hostRunScopeKey;
    const runApprovalEligible = Boolean(
      runScopeKey &&
        !params.isSafetyFloor &&
        !isHighRisk &&
        !nonOwner &&
        !isGroupChannel &&
        !isNativeGroupChat &&
        !isUnattendedRun &&
        !isWorkspaceSkillScopeKey(runScopeKey),
    );
    const disableRulePersistence = params.disableRulePersistence === true || isWorkspaceSkillScopeKey(params.scopeKey);
    const currentWorkspacePath = readExecutorRecord(store, execution.run.request.executor)?.workspacePath ?? '';

    if (runApprovalEligible && runScopeKey && hasValidRunApproval(execution.run.id, runScopeKey)) {
      enforceLive(execution);
      return { kind: 'cached', source: 'session' };
    }

    if (sessionApprovalEligible && params.scopeKey) {
      if (hasValidSessionApproval(bucketKey, params.scopeKey)) {
        enforceLive(execution);
        return { kind: 'cached', source: 'session' };
      }
      if (
        !disableRulePersistence &&
        approvalRules?.matches(execution.run.request.executor, params.scopeKey, { workspacePath: currentWorkspacePath })
      ) {
        enforceLive(execution);
        return { kind: 'cached', source: 'rule' };
      }
    }

    return {
      kind: 'ask',
      bucketKey,
      isGroupChannel,
      riskLevel,
      nonBypassableOnTrustedUpgrade,
      sessionApprovalEligible,
      runApprovalEligible,
      ...(runApprovalEligible && runScopeKey ? { runScopeKey } : {}),
      disableRulePersistence,
      ruleEligible: Boolean(sessionApprovalEligible && riskLevel !== 'high' && !isRemoteOrigin),
      effectiveReason,
    };
  }

  function buildApprovalPayload(
    execution: Execution,
    pre: PreApprovalAskContext,
    params: {
      prefixDetails: Data;
      suffixDetails?: Data;
      rawInput: Data;
      redactText?: boolean;
      scopeKey?: string;
      scopeLabel?: string;
      advertiseRuleApprovalOption: boolean;
      destructive: boolean;
    },
  ): Data {
    const { run } = execution;
    const isNativeGroupChat = isNativeGroupChatRun(run);
    const groupLanePolicy = isNativeGroupChat ? resolveGroupLanePolicy(store, run, resolveRunPolicy(run)) : undefined;
    const privateOwnerGroup = groupLanePolicy?.ownerLaneInherited === true;
    const executorBot =
      run.request.executor.kind === 'bot'
        ? store.get<Item & { name?: string }>(STORE_TABLES.bots, run.request.executor.id)
        : undefined;
    const executorFlow =
      run.request.executor.kind === 'flow'
        ? store.get<Item & { name?: string; definition?: { name?: string } }>(
            STORE_TABLES.flows,
            run.request.executor.id,
          )
        : undefined;
    const flowName =
      typeof executorFlow?.definition?.name === 'string'
        ? executorFlow.definition.name
        : typeof executorFlow?.name === 'string'
          ? executorFlow.name
          : undefined;
    const targetSessionId = typeof run.request.target.sessionId === 'string' ? run.request.target.sessionId : undefined;
    const groupChatId = run.request.target.groupChatId;
    const groupChatName =
      typeof run.request.origin?.groupChatName === 'string'
        ? run.request.origin.groupChatName
        : groupChatId
          ? store.get<Item & { name?: string }>(STORE_TABLES.group_chats, groupChatId)?.name
          : undefined;
    const baseDetails: Data = {
      ...params.prefixDetails,
      executor: run.request.executor,
      ...(executorBot?.name ? { botId: executorBot.id, botName: executorBot.name } : {}),
      ...(executorFlow ? { flowId: executorFlow.id, ...(flowName ? { flowName } : {}) } : {}),
      ...(targetSessionId ? { sessionId: targetSessionId } : {}),
      ...(isNativeGroupChat && groupChatId
        ? {
            groupChatId,
            ...(groupChatName ? { groupChatName } : {}),
            ...(privateOwnerGroup ? { privateOwnerGroup: true } : {}),
            ...(groupLanePolicy?.lane ? { groupLane: groupLanePolicy.lane } : {}),
            ...(groupLanePolicy?.downgradeReason ? { groupLaneDowngradeReason: groupLanePolicy.downgradeReason } : {}),
          }
        : {}),
      ...(run.request.origin?.scheduleId ? { scheduleId: run.request.origin.scheduleId } : {}),
      ...(resolveHasEnabledSchedule(run) ? { hasEnabledSchedule: true } : {}),
      riskLevel: pre.riskLevel,
      ...(pre.nonBypassableOnTrustedUpgrade ? { nonBypassableOnTrustedUpgrade: true } : {}),
      ...(pre.isGroupChannel ? { approvalRoute: 'owner_dm_only' } : {}),
      ...(pre.sessionApprovalEligible && params.scopeKey
        ? {
            sessionApprovalEligible: true,
            sessionScopeKey: params.scopeKey,
            sessionScopeLabel: params.scopeLabel,
          }
        : {}),
      ...(pre.runApprovalEligible && pre.runScopeKey
        ? {
            runApprovalEligible: true,
            runScopeKey: pre.runScopeKey,
          }
        : {}),
      ...(params.advertiseRuleApprovalOption ? { ruleApprovalEligible: true } : {}),
      ...(params.destructive ? { destructive: true } : {}),
      ...(params.suffixDetails ?? {}),
      reason: pre.effectiveReason,
    };
    const presented = buildAttentionPresentation(baseDetails, 'approval', {
      executor: run.request.executor,
      executorName: executorBot?.name ?? flowName,
      rawInput: params.rawInput,
      redactText: params.redactText,
      sessionScopeKey: pre.sessionApprovalEligible ? params.scopeKey : undefined,
    });
    return {
      ...baseDetails,
      presentation: presented.presentation,
      ...(presented.fullRawArguments && presented.presentation.technical.truncated
        ? { __fullRawArguments: presented.fullRawArguments }
        : {}),
    };
  }

  async function askWithToctouCheck(
    execution: Execution,
    payload: Data,
    signal?: AbortSignal,
  ): Promise<{ response: Data; policyTightened: boolean }> {
    const preWaitSnapshot = captureApprovalSecuritySnapshot(store, execution.run, resolveRunPolicy);
    const askSignal =
      signal && signal !== execution.signal
        ? AbortSignal.any([execution.signal, signal])
        : (signal ?? execution.signal);
    const response = await execution.ask('approval', payload, askSignal ? { signal: askSignal } : undefined);
    if (signal?.aborted || execution.signal.aborted) throw new HostError('EXECUTION_CANCELLED');
    enforceLive(execution);
    const policyTightened =
      response.decision === 'allow' && hasPolicyTightenedSince(store, execution.run, preWaitSnapshot, resolveRunPolicy);
    return { response, policyTightened };
  }

  function commitApprovedMemories(
    execution: Execution,
    pre: PreApprovalAskContext,
    toolName: string,
    response: Data,
    scopeKey?: string,
    scopeLabel?: string,
  ) {
    const label = scopeLabel ?? toolName;
    if (pre.runApprovalEligible && pre.runScopeKey && response.rememberForRun === true) {
      rememberRunApproval(execution.run.id, execution.run.request.executor, pre.runScopeKey, label);
    }
    if (!pre.sessionApprovalEligible || !scopeKey) return;
    const handledByDedicatedTrust =
      pre.disableRulePersistence && (response.rememberRule === true || response.trustWorkspace === true);
    if (response.rememberForSession === true && !handledByDedicatedTrust) {
      rememberSessionApproval(pre.bucketKey, execution.run.request.executor, scopeKey, label);
    }
    if (!pre.disableRulePersistence && pre.ruleEligible && response.rememberRule === true && approvalRules) {
      const postEntity = readExecutorRecord(store, execution.run.request.executor);
      const execKind = execution.run.request.executor.kind;
      approvalRules.save({
        executor: execution.run.request.executor,
        scopeKey,
        scopeLabel: label,
        toolName,
        workspacePath: postEntity?.workspacePath ?? '',
        ...(execKind === 'bot' || execKind === 'flow'
          ? { policySnapshot: normalizeExecutorPermissionPolicy(execKind, postEntity?.permissionPolicy) }
          : {}),
      });
    }
  }

  async function approve(
    execution: Execution,
    name: string,
    input: Data,
    target?: ObjectRef,
    options?: ToolApprovalOptions & { signal?: AbortSignal },
  ) {
    const local = mcp.find(name);
    // Security invariant: NEVER synthesize a coarse `builtin:<toolName>` run scope key
    // for argument-sensitive built-in tools (such as `run_shell`, `terminal_start`, `http_request`,
    // or file-write tools) when no explicit host-minted scoped key was provided.
    // For MCP tools, key by stable `server.id` rather than mutable `server.name`.
    const hostRunScopeKey =
      options?.sessionScopeKey ??
      (local ? `mcp:${local.server.id ?? local.server.name}:${local.tool.name}` : undefined);
    const pre = evaluatePreApproval(execution, {
      toolName: name,
      signal: options?.signal,
      isSafetyFloor: Boolean(options?.safetyFloorCategory),
      rawReason: options?.sensitiveReason,
      destructive: options?.destructive === true,
      requestedRiskLevel: options?.riskLevel,
      nonBypassableOnTrustedUpgrade: options?.nonBypassableOnTrustedUpgrade,
      scopeKey: options?.sessionScopeKey,
      hostRunScopeKey,
      disableRulePersistence: options?.disableRulePersistence,
      extraUrl:
        typeof options?.extraDetails?.url === 'string'
          ? options.extraDetails.url
          : typeof input.url === 'string'
            ? input.url
            : undefined,
      profileKey: typeof options?.extraDetails?.profileKey === 'string' ? options.extraDetails.profileKey : undefined,
      profileName:
        typeof options?.extraDetails?.profileName === 'string' ? options.extraDetails.profileName : undefined,
    });
    if (pre.kind === 'fail_closed') {
      throw new HostError('TOOL_APPROVAL_UNATTENDED_BLOCKED', {
        toolName: name,
        reason: pre.reason,
        ...(pre.domain ? { domain: pre.domain } : {}),
        ...(pre.profileName ? { profileName: pre.profileName } : {}),
        hint: 'This run is executing unattended (scheduled/webhook/detached async task) and cannot pause for interactive approval. Do not retry this blocked tool call. Use a safe read-only alternative if available, or stop and report clearly what requires owner action.',
      });
    }
    if (pre.kind === 'cached') return;

    const isBrowser = isAnyBrowserToolName(name);
    const isComputer = isComputerToolName(name);
    const subject = target ? store.get(target.kind === 'bot' ? 'bots' : 'flows', target.id) : undefined;
    const summary = JSON.stringify(input, (key, value) => {
      if (options?.redactText && (key === 'text' || key === 'value')) return '[REDACTED]';
      return /token|password|secret|api.?key|authorization|credential|cookie/i.test(key) ? '…' : value;
    });
    const approvalType =
      options?.approvalType ??
      (local ? 'local_mcp_tool' : isBrowser ? 'controlled_browser' : isComputer ? 'computer_use' : 'object_action');
    const destination =
      options?.destinationOverride ??
      local?.server.name ??
      (isBrowser
        ? 'Controlled Browser'
        : isComputer
          ? 'cua-driver (macOS Desktop)'
          : typeof subject?.name === 'string'
            ? subject.name
            : undefined);

    const reviewOutcome = await autoReview.maybeReview({
      execution,
      bucketKey: pre.bucketKey,
      toolName: name,
      approvalType,
      destination,
      argumentSummary: summary === '{}' ? undefined : summary.slice(0, 1200),
      rawInput: options?.presenterRawInput ?? input,
      rawReason: options?.sensitiveReason,
      rawType: approvalType,
      scopeKey: options?.sessionScopeKey,
      isSafetyFloor: Boolean(options?.safetyFloorCategory),
      nonBypassableOnTrustedUpgrade: pre.nonBypassableOnTrustedUpgrade,
      destructive: options?.destructive === true,
      riskLevel: pre.riskLevel,
      signal: options?.signal,
    });
    if (reviewOutcome.kind === 'allow') {
      options?.onApproved?.({ decision: 'allow', fromAutoReview: true });
      return;
    }
    if (reviewOutcome.kind === 'block') {
      throw new HostError('TOOL_APPROVAL_DENIED', {
        source: 'policy',
        autoReviewed: true,
        ...(reviewOutcome.reason ? { reason: reviewOutcome.reason } : {}),
      });
    }

    const autoReviewDetails: Data =
      reviewOutcome.kind === 'ask'
        ? {
            ...(reviewOutcome.autoReviewReason ? { autoReviewReason: reviewOutcome.autoReviewReason } : {}),
            ...(reviewOutcome.autoReviewUnavailableReason
              ? { autoReviewUnavailableReason: reviewOutcome.autoReviewUnavailableReason }
              : {}),
          }
        : {};

    const payload = buildApprovalPayload(execution, pre, {
      prefixDetails: {
        type: approvalType,
        toolName: name,
        toolLabel: local?.tool.name ?? name,
        destination,
        argumentDigest: digest(input),
        argumentSummary: summary === '{}' ? undefined : summary.slice(0, 1200),
        target,
        ...(options?.safetyFloorCategory ? { safetyFloorCategory: options.safetyFloorCategory } : {}),
      },
      suffixDetails: { ...(options?.extraDetails ?? {}), ...autoReviewDetails },
      rawInput: options?.presenterRawInput ?? input,
      redactText: options?.redactText,
      scopeKey: options?.sessionScopeKey,
      scopeLabel: options?.sessionScopeLabel,
      advertiseRuleApprovalOption:
        pre.ruleEligible &&
        (!pre.disableRulePersistence || options?.extraDetails?.workspaceSkillTrustEligible === true),
      destructive: options?.destructive === true,
    });
    const { response, policyTightened } = await askWithToctouCheck(execution, payload, options?.signal);
    if (response.decision !== 'allow') throw new HostError('TOOL_APPROVAL_DENIED');
    if (policyTightened) throw new HostError('TOOL_POLICY_TIGHTENED');
    options?.onApproved?.(response);
    commitApprovedMemories(execution, pre, name, response, options?.sessionScopeKey, options?.sessionScopeLabel);
  }

  /**
   * Unified approval entry point for native CLI harness tools (Claude Code / Codex)
   * so native approvals share session pre-authorization, persistent approval rules,
   * unattended fail-closed telemetry, post-wait TOCTOU checks, and rich attention card
   * presentation with TideHand-controlled tools.
   */
  async function approveNativeTool(
    execution: Execution,
    details: Data,
    options?: { signal?: AbortSignal },
  ): Promise<Data> {
    const rawToolName =
      typeof details.toolName === 'string' && details.toolName.trim()
        ? details.toolName.trim()
        : typeof details.tool === 'string' && details.tool.trim()
          ? details.tool.trim()
          : 'native_tool';
    const rawReason = typeof details.reason === 'string' ? details.reason : undefined;
    const isSafetyFloor =
      typeof details.safetyFloorCategory === 'string' && details.safetyFloorCategory.trim().length > 0;
    const isDestructive =
      details.destructive === true ||
      details.riskLevel === 'high' ||
      isSafetyFloor ||
      (rawReason !== undefined && HIGH_RISK_SENSITIVE_REASONS.has(rawReason));
    // Only allow session memory and persistent rules when the caller supplies an explicit
    // fine-grained `sessionScopeKey` (e.g. `native:shell:<prefixKey>` or `workspace:edit`).
    // Never fall back to coarse `native:<toolName>` keys such as `native:Bash` or `native:Read`.
    const scopeKey =
      typeof details.sessionScopeKey === 'string' && details.sessionScopeKey.trim()
        ? details.sessionScopeKey.trim()
        : undefined;
    const scopeLabel =
      typeof details.sessionScopeLabel === 'string' && details.sessionScopeLabel.trim()
        ? details.sessionScopeLabel.trim()
        : `Native tool: ${rawToolName}`;

    const pre = evaluatePreApproval(execution, {
      toolName: rawToolName,
      signal: options?.signal,
      isSafetyFloor,
      rawReason,
      destructive: isDestructive,
      requestedRiskLevel:
        details.riskLevel === 'low' || details.riskLevel === 'medium' || details.riskLevel === 'high'
          ? details.riskLevel
          : undefined,
      nonBypassableOnTrustedUpgrade: details.nonBypassableOnTrustedUpgrade === true,
      explicitFailClosed: details.failClosedOnApproval === true,
      scopeKey,
    });
    if (pre.kind === 'fail_closed') return { decision: 'deny', unattended: true, reason: pre.reason };
    if (pre.kind === 'cached') {
      return pre.source === 'session'
        ? { decision: 'allow', fromSessionApproval: true }
        : { decision: 'allow', fromApprovalRule: true };
    }

    const rawInput =
      details.input && typeof details.input === 'object' && !Array.isArray(details.input)
        ? (details.input as Data)
        : details;
    const nativeType = typeof details.type === 'string' ? details.type : 'native_tool';
    const reviewOutcome = await autoReview.maybeReview({
      execution,
      bucketKey: pre.bucketKey,
      toolName: rawToolName,
      approvalType: nativeType,
      destination: typeof details.destination === 'string' ? details.destination : undefined,
      argumentSummary: typeof details.argumentSummary === 'string' ? details.argumentSummary : undefined,
      rawInput,
      rawReason,
      rawType: nativeType,
      scopeKey,
      isSafetyFloor,
      nonBypassableOnTrustedUpgrade: pre.nonBypassableOnTrustedUpgrade,
      destructive: isDestructive,
      riskLevel: pre.riskLevel,
      explicitFailClosed: details.failClosedOnApproval === true,
      signal: options?.signal,
    });
    if (reviewOutcome.kind === 'allow') {
      return { decision: 'allow', fromAutoReview: true };
    }
    if (reviewOutcome.kind === 'block') {
      return {
        decision: 'deny',
        source: 'policy',
        autoReviewed: true,
        ...(reviewOutcome.reason ? { reason: reviewOutcome.reason } : {}),
      };
    }

    const autoReviewDetails: Data =
      reviewOutcome.kind === 'ask'
        ? {
            ...(reviewOutcome.autoReviewReason ? { autoReviewReason: reviewOutcome.autoReviewReason } : {}),
            ...(reviewOutcome.autoReviewUnavailableReason
              ? { autoReviewUnavailableReason: reviewOutcome.autoReviewUnavailableReason }
              : {}),
          }
        : {};

    const payload = buildApprovalPayload(execution, pre, {
      prefixDetails: {
        ...details,
        ...autoReviewDetails,
        type: nativeType,
        toolName: rawToolName,
        toolLabel: typeof details.toolLabel === 'string' ? details.toolLabel : rawToolName,
        argumentDigest: digest(rawInput),
      },
      rawInput,
      scopeKey,
      scopeLabel,
      advertiseRuleApprovalOption: pre.ruleEligible,
      destructive: isDestructive,
    });
    const receiptId = digest(['native_tool', execution.run.id, rawToolName, rawInput, Date.now()]);
    const nativeReceipt = createToolReceiptWriter(store, {
      id: receiptId,
      runId: execution.run.id,
      attemptId: execution.run.id,
      toolCallId: receiptId.slice(0, 16),
      toolName: `native:${rawToolName}`,
      fingerprint: digest([rawToolName, rawInput]),
    });
    nativeReceipt.markWaiting();
    let result: { response: Data; policyTightened: boolean };
    try {
      result = await askWithToctouCheck(execution, payload, options?.signal);
    } catch (error) {
      const code =
        error instanceof HostError
          ? error.code
          : options?.signal?.aborted || execution.signal.aborted
            ? 'EXECUTION_CANCELLED'
            : 'TOOL_APPROVAL_FAILED';
      nativeReceipt.markFailed(code);
      throw error;
    }
    if (result.policyTightened) {
      nativeReceipt.markFailed('TOOL_POLICY_TIGHTENED');
      return { decision: 'deny', reason: 'TOOL_POLICY_TIGHTENED' };
    }
    if (result.response.decision === 'allow') {
      commitApprovedMemories(execution, pre, rawToolName, result.response, scopeKey, scopeLabel);
      nativeReceipt.markConfirmed();
    } else {
      nativeReceipt.markFailed('TOOL_APPROVAL_DENIED');
    }
    return result.response;
  }

  return {
    approve,
    approveNativeTool,
    listSessionApprovals,
    clearSessionApprovals,
    clearRunApprovals,
    clearGroupSessionApprovals,
    clearExecutorSessionApprovals,
    clearAutoReviewCache: autoReview.clearAll,
  };
}
