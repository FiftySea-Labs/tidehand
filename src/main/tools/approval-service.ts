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
import { hasEnabledScheduleForExecutor } from '../policy/schedule-readiness';
import { isShellAllowed } from '../policy/shell-policy';
import {
  canResolveUnattendedBlockViaTrustedUpgrade,
  HIGH_RISK_SENSITIVE_REASONS,
  isExternalGroupChannel,
  isNativeGroupChatRun,
  isNonOwnerRun,
  isTrustedOwnerBypass,
  isUnattendedFailClosedRun,
  permissionPolicyRank,
} from '../policy/trusted-policy';
import type { PrincipalAclPolicy } from '../remote/acl';
import { buildAttentionPresentation } from '../runtime/attention-presenter';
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
        server: { name: string };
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
  aclVersion: number | undefined;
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

function normalizedExecutorPolicy(kind: 'bot' | 'flow', policy: string | undefined): ExecutorPermissionPolicy {
  if (policy === 'ask' || policy === 'workspace_auto' || policy === 'trusted') return policy;
  return kind === 'bot' ? 'workspace_auto' : 'ask';
}

export function captureApprovalSecuritySnapshot(
  store: Store,
  run: Run,
  resolveRunPolicy: (run: Run) => PrincipalAclPolicy | undefined,
): ApprovalSecuritySnapshot | undefined {
  const kind = run.request.executor.kind;
  if (kind !== 'bot' && kind !== 'flow') return undefined;
  const entity = readExecutorRecord(store, run.request.executor);
  const effectivePolicy = normalizedExecutorPolicy(kind, entity?.permissionPolicy);
  const trustedOwnerFlow =
    kind === 'flow' &&
    isTrustedOwnerBypass(effectivePolicy, {
      isGroupChannel: isExternalGroupChannel(run),
      nonOwnerRun: isNonOwnerRun(run, resolveRunPolicy(run)),
      isNativeGroupChat: isNativeGroupChatRun(run),
    });
  return {
    executorKind: kind,
    executorId: run.request.executor.id,
    entityExisted: Boolean(entity),
    archived: entity?.archived === true,
    policyRank: permissionPolicyRank(entity?.permissionPolicy, kind),
    shellAllowed: isShellAllowed(kind, entity),
    allowWorkspaceWrite: kind === 'flow' ? entity?.allowWorkspaceWrite === true || trustedOwnerFlow : true,
    workspacePath: entity?.workspacePath ?? '',
    planMode: readRunPlanMode(store, run),
    aclVersion: resolveRunPolicy(run)?.version,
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
  if (snapshot.aclVersion !== current.aclVersion) return true;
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
  approvalRules?: ApprovalRulesPort;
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
  const { store, mcp, approvalRules, resolveRunPolicy, enforceLive, onClearSessionHandoffApprovals } = deps;

  // Ephemeral in-memory session-level pre-authorization buckets (cleared on host restart).
  // Maps `bucketKey -> Map<scopeKey, SessionApprovalEntry>`. Destructive tools, high-risk
  // shell commands, safety-floor actions, non-owner runs, and external group chats are NEVER remembered.
  const sessionApprovals = new Map<string, Map<string, SessionApprovalEntry>>();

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
    const blockedPolicy = normalizedExecutorPolicy(blockedExecutor.kind, blockedEntity?.permissionPolicy);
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

  async function approve(
    execution: Execution,
    name: string,
    input: Data,
    target?: ObjectRef,
    options?: ToolApprovalOptions & { signal?: AbortSignal },
  ) {
    if (options?.signal?.aborted || execution.signal.aborted) throw new HostError('EXECUTION_CANCELLED');
    const local = mcp.find(name);
    const isBrowser = isAnyBrowserToolName(name);
    const isComputer = isComputerToolName(name);
    const isGroupChannel = isExternalGroupChannel(execution.run);
    const isRemoteOrigin =
      execution.run.request.origin?.kind === 'remote' || execution.run.request.origin?.kind === 'remote_mobile';
    const runPolicy = resolveRunPolicy(execution.run);
    const nonOwner = isNonOwnerRun(execution.run, runPolicy);
    const isSafetyFloor = Boolean(options?.safetyFloorCategory);
    const hasHighRiskReason =
      typeof options?.sensitiveReason === 'string' && HIGH_RISK_SENSITIVE_REASONS.has(options.sensitiveReason);
    // Invariant: safety-floor, destructive, group-channel, and high-risk-reason calls
    // must NEVER be downgraded below 'high' by caller options, and safety-floor calls are
    // always non-bypassable on trusted upgrade and ineligible for session/rule auto-remembering.
    const forceHighRisk = isSafetyFloor || options?.destructive === true || isGroupChannel || hasHighRiskReason;
    const riskLevel: 'low' | 'medium' | 'high' = forceHighRisk ? 'high' : (options?.riskLevel ?? 'medium');
    const isHighRisk = riskLevel === 'high' || forceHighRisk;
    const nonBypassableOnTrustedUpgrade = Boolean(options?.nonBypassableOnTrustedUpgrade || isSafetyFloor);

    // Unattended fail-closed ALWAYS precedes session memory and persistent approval rules.
    if (isUnattendedFailClosedRun(execution.run)) {
      const effectiveReason =
        options?.sensitiveReason ?? (isGroupChannel ? 'GROUP_CHAT_MUTATION_APPROVAL' : 'TOOL_APPROVAL_REQUIRED');
      const extraUrl =
        typeof options?.extraDetails?.url === 'string'
          ? options.extraDetails.url
          : typeof input.url === 'string'
            ? input.url
            : undefined;
      const domain = extractDomainFromUrl(extraUrl);
      const profileKey =
        typeof options?.extraDetails?.profileKey === 'string' ? options.extraDetails.profileKey : undefined;
      const profileName =
        typeof options?.extraDetails?.profileName === 'string' ? options.extraDetails.profileName : undefined;
      const provenance = buildUnattendedBlockProvenance(execution.run, {
        isSafetyFloor,
        nonBypassableOnTrustedUpgrade,
        destructive: options?.destructive === true,
        isGroupChannel,
        nonOwnerRun: nonOwner,
        sensitiveReason: options?.sensitiveReason,
      });
      recordRunUnattendedBlock(store, execution.run.id, {
        toolName: name,
        reason: effectiveReason,
        ...(domain ? { domain } : {}),
        ...(profileKey ? { profileKey } : {}),
        ...(profileName ? { profileName } : {}),
        riskLevel,
        ...provenance,
        blockedAt: Date.now(),
      });
      throw new HostError('TOOL_APPROVAL_UNATTENDED_BLOCKED', {
        toolName: name,
        reason: effectiveReason,
        ...(domain ? { domain } : {}),
        ...(profileName ? { profileName } : {}),
        hint: 'This run is executing unattended (scheduled/webhook) and cannot pause for interactive approval. Do not retry this blocked tool call. Use a safe read-only alternative if available, or stop and report clearly what requires owner action.',
      });
    }

    const bucketKey = sessionBucketKey(execution.run);
    const sessionApprovalEligible = Boolean(
      options?.sessionScopeKey && !isSafetyFloor && !isHighRisk && !nonOwner && !isGroupChannel,
    );
    const disableRulePersistence =
      options?.disableRulePersistence === true || isWorkspaceSkillScopeKey(options?.sessionScopeKey);
    const executorEntity = readExecutorRecord(store, execution.run.request.executor);
    const currentWorkspacePath = executorEntity?.workspacePath ?? '';
    if (sessionApprovalEligible && options?.sessionScopeKey) {
      if (hasValidSessionApproval(bucketKey, options.sessionScopeKey)) {
        enforceLive(execution);
        return;
      }
      if (
        !disableRulePersistence &&
        approvalRules?.matches(execution.run.request.executor, options.sessionScopeKey, {
          workspacePath: currentWorkspacePath,
        })
      ) {
        enforceLive(execution);
        return;
      }
    }

    const ruleEligible = Boolean(sessionApprovalEligible && riskLevel !== 'high' && !isRemoteOrigin);
    const advertiseRuleApprovalOption =
      ruleEligible && (!disableRulePersistence || options?.extraDetails?.workspaceSkillTrustEligible === true);

    const subject = target ? store.get(target.kind === 'bot' ? 'bots' : 'flows', target.id) : undefined;
    const summary = JSON.stringify(input, (key, value) => {
      if (options?.redactText && (key === 'text' || key === 'value')) return '[REDACTED]';
      return /token|password|secret|api.?key|authorization|credential|cookie/i.test(key) ? '…' : value;
    });
    const isNativeGroupChat =
      execution.run.request.trigger === 'group_message' || execution.run.request.origin?.isGroupChat === true;
    const executorBot =
      execution.run.request.executor.kind === 'bot'
        ? store.get<Item & { name?: string }>('bots', execution.run.request.executor.id)
        : undefined;
    const executorFlow =
      execution.run.request.executor.kind === 'flow'
        ? store.get<Item & { name?: string; definition?: { name?: string } }>(
            'flows',
            execution.run.request.executor.id,
          )
        : undefined;
    const flowName =
      typeof executorFlow?.definition?.name === 'string'
        ? executorFlow.definition.name
        : typeof executorFlow?.name === 'string'
          ? executorFlow.name
          : undefined;
    const targetSessionId =
      typeof execution.run.request.target.sessionId === 'string' ? execution.run.request.target.sessionId : undefined;
    const groupChatId = execution.run.request.target.groupChatId;
    const groupChatName =
      typeof execution.run.request.origin?.groupChatName === 'string'
        ? execution.run.request.origin.groupChatName
        : groupChatId
          ? store.get<Item & { name?: string }>('group_chats', groupChatId)?.name
          : undefined;
    const hasEnabledSchedule = resolveHasEnabledSchedule(execution.run);
    const baseDetails: Data = {
      type:
        options?.approvalType ??
        (local ? 'local_mcp_tool' : isBrowser ? 'controlled_browser' : isComputer ? 'computer_use' : 'object_action'),
      toolName: name,
      toolLabel: local?.tool.name ?? name,
      destination:
        options?.destinationOverride ??
        local?.server.name ??
        (isBrowser
          ? 'Controlled Browser'
          : isComputer
            ? 'cua-driver (macOS Desktop)'
            : typeof subject?.name === 'string'
              ? subject.name
              : undefined),
      argumentDigest: digest(input),
      argumentSummary: summary === '{}' ? undefined : summary.slice(0, 1200),
      executor: execution.run.request.executor,
      ...(executorBot?.name ? { botId: executorBot.id, botName: executorBot.name } : {}),
      ...(executorFlow ? { flowId: executorFlow.id, ...(flowName ? { flowName } : {}) } : {}),
      ...(targetSessionId ? { sessionId: targetSessionId } : {}),
      ...(isNativeGroupChat && groupChatId ? { groupChatId, ...(groupChatName ? { groupChatName } : {}) } : {}),
      scheduleId: execution.run.request.origin?.scheduleId,
      ...(hasEnabledSchedule ? { hasEnabledSchedule: true } : {}),
      target,
      riskLevel,
      ...(options?.safetyFloorCategory ? { safetyFloorCategory: options.safetyFloorCategory } : {}),
      ...(nonBypassableOnTrustedUpgrade ? { nonBypassableOnTrustedUpgrade: true } : {}),
      ...(isGroupChannel ? { approvalRoute: 'owner_dm_only' } : {}),
      ...(sessionApprovalEligible
        ? {
            sessionApprovalEligible: true,
            sessionScopeKey: options?.sessionScopeKey,
            sessionScopeLabel: options?.sessionScopeLabel,
          }
        : {}),
      ...(advertiseRuleApprovalOption ? { ruleApprovalEligible: true } : {}),
      ...(options?.destructive ? { destructive: true } : {}),
      ...(options?.extraDetails ?? {}),
      reason: options?.sensitiveReason ?? (isGroupChannel ? 'GROUP_CHAT_MUTATION_APPROVAL' : 'TOOL_APPROVAL_REQUIRED'),
    };
    const presented = buildAttentionPresentation(baseDetails, 'approval', {
      executor: execution.run.request.executor,
      executorName: executorBot?.name ?? flowName,
      rawInput: options?.presenterRawInput ?? input,
      redactText: options?.redactText,
      sessionScopeKey: sessionApprovalEligible ? options?.sessionScopeKey : undefined,
    });
    const preWaitSnapshot = captureApprovalSecuritySnapshot(store, execution.run, resolveRunPolicy);
    const askSignal =
      options?.signal && options.signal !== execution.signal
        ? AbortSignal.any([execution.signal, options.signal])
        : (options?.signal ?? execution.signal);
    const response = await execution.ask(
      'approval',
      {
        ...baseDetails,
        presentation: presented.presentation,
        ...(presented.fullRawArguments && presented.presentation.technical.truncated
          ? { __fullRawArguments: presented.fullRawArguments }
          : {}),
      },
      askSignal ? { signal: askSignal } : undefined,
    );
    if (response.decision !== 'allow') throw new HostError('TOOL_APPROVAL_DENIED');
    if (options?.signal?.aborted || execution.signal.aborted) throw new HostError('EXECUTION_CANCELLED');
    enforceLive(execution);
    if (hasPolicyTightenedSince(store, execution.run, preWaitSnapshot, resolveRunPolicy)) {
      throw new HostError('TOOL_POLICY_TIGHTENED');
    }
    options?.onApproved?.(response);
    if (sessionApprovalEligible && options?.sessionScopeKey) {
      const label = options.sessionScopeLabel ?? name;
      const handledByDedicatedTrust =
        disableRulePersistence && (response.rememberRule === true || response.trustWorkspace === true);
      if (response.rememberForSession === true && !handledByDedicatedTrust) {
        rememberSessionApproval(bucketKey, execution.run.request.executor, options.sessionScopeKey, label);
      }
      if (!disableRulePersistence && ruleEligible && response.rememberRule === true && approvalRules) {
        const postEntity = readExecutorRecord(store, execution.run.request.executor);
        const execKind = execution.run.request.executor.kind;
        approvalRules.save({
          executor: execution.run.request.executor,
          scopeKey: options.sessionScopeKey,
          scopeLabel: label,
          toolName: name,
          workspacePath: postEntity?.workspacePath ?? '',
          ...(execKind === 'bot' || execKind === 'flow'
            ? { policySnapshot: normalizedExecutorPolicy(execKind, postEntity?.permissionPolicy) }
            : {}),
        });
      }
    }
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
    if (options?.signal?.aborted || execution.signal.aborted) throw new HostError('EXECUTION_CANCELLED');
    const rawToolName =
      typeof details.toolName === 'string' && details.toolName.trim()
        ? details.toolName.trim()
        : typeof details.tool === 'string' && details.tool.trim()
          ? details.tool.trim()
          : 'native_tool';
    const rawReason = typeof details.reason === 'string' ? details.reason : undefined;
    const isSafetyFloor =
      typeof details.safetyFloorCategory === 'string' && details.safetyFloorCategory.trim().length > 0;
    const hasHighRiskReason = rawReason !== undefined && HIGH_RISK_SENSITIVE_REASONS.has(rawReason);
    const isDestructive =
      details.destructive === true || details.riskLevel === 'high' || isSafetyFloor || hasHighRiskReason;
    const isGroupChannel = isExternalGroupChannel(execution.run);
    const isRemoteOrigin =
      execution.run.request.origin?.kind === 'remote' || execution.run.request.origin?.kind === 'remote_mobile';
    const runPolicy = resolveRunPolicy(execution.run);
    const nonOwner = isNonOwnerRun(execution.run, runPolicy);
    const forceHighRisk = isSafetyFloor || isDestructive || isGroupChannel || hasHighRiskReason;
    const riskLevel: 'low' | 'medium' | 'high' = forceHighRisk
      ? 'high'
      : details.riskLevel === 'low' || details.riskLevel === 'medium' || details.riskLevel === 'high'
        ? details.riskLevel
        : 'medium';
    const isUnattendedRun = isUnattendedFailClosedRun(execution.run);
    const failClosed = details.failClosedOnApproval === true || isUnattendedRun;
    if (failClosed) {
      const effectiveReason = rawReason ?? (isGroupChannel ? 'GROUP_CHAT_MUTATION_APPROVAL' : 'TOOL_APPROVAL_REQUIRED');
      const provenance = buildUnattendedBlockProvenance(execution.run, {
        isSafetyFloor,
        nonBypassableOnTrustedUpgrade: Boolean(details.nonBypassableOnTrustedUpgrade === true || isSafetyFloor),
        destructive: isDestructive,
        isGroupChannel,
        nonOwnerRun: nonOwner,
        sensitiveReason: rawReason,
        allowTrustedUpgrade: isUnattendedRun,
      });
      recordRunUnattendedBlock(store, execution.run.id, {
        toolName: rawToolName,
        reason: effectiveReason,
        riskLevel,
        ...provenance,
        blockedAt: Date.now(),
      });
      return { decision: 'deny', unattended: true, reason: effectiveReason };
    }

    const bucketKey = sessionBucketKey(execution.run);
    const scopeKey =
      typeof details.sessionScopeKey === 'string' && details.sessionScopeKey.trim()
        ? details.sessionScopeKey.trim()
        : undefined;
    const scopeLabel =
      typeof details.sessionScopeLabel === 'string' && details.sessionScopeLabel.trim()
        ? details.sessionScopeLabel.trim()
        : `Native tool: ${rawToolName}`;
    // Only allow session memory and persistent rules when the caller supplies an explicit
    // fine-grained `sessionScopeKey` (e.g. `native:shell:<prefixKey>` or `workspace:edit`).
    // Never fall back to coarse `native:<toolName>` keys such as `native:Bash` or `native:Read`.
    const sessionApprovalEligible = Boolean(scopeKey && !isDestructive && !nonOwner && !isGroupChannel);
    const executorEntity = readExecutorRecord(store, execution.run.request.executor);
    const currentWorkspacePath = executorEntity?.workspacePath ?? '';

    if (sessionApprovalEligible && scopeKey) {
      if (hasValidSessionApproval(bucketKey, scopeKey)) {
        enforceLive(execution);
        return { decision: 'allow', fromSessionApproval: true };
      }
      if (
        approvalRules?.matches(execution.run.request.executor, scopeKey, {
          workspacePath: currentWorkspacePath,
        })
      ) {
        enforceLive(execution);
        return { decision: 'allow', fromApprovalRule: true };
      }
    }

    const ruleEligible = Boolean(sessionApprovalEligible && riskLevel !== 'high' && !isRemoteOrigin);

    const isNativeGroupChat =
      execution.run.request.trigger === 'group_message' || execution.run.request.origin?.isGroupChat === true;
    const executorBot =
      execution.run.request.executor.kind === 'bot'
        ? store.get<Item & { name?: string }>('bots', execution.run.request.executor.id)
        : undefined;
    const executorFlow =
      execution.run.request.executor.kind === 'flow'
        ? store.get<Item & { name?: string; definition?: { name?: string } }>(
            'flows',
            execution.run.request.executor.id,
          )
        : undefined;
    const flowName =
      typeof executorFlow?.definition?.name === 'string'
        ? executorFlow.definition.name
        : typeof executorFlow?.name === 'string'
          ? executorFlow.name
          : undefined;
    const targetSessionId =
      typeof execution.run.request.target.sessionId === 'string' ? execution.run.request.target.sessionId : undefined;
    const groupChatId = execution.run.request.target.groupChatId;
    const groupChatName =
      typeof execution.run.request.origin?.groupChatName === 'string'
        ? execution.run.request.origin.groupChatName
        : groupChatId
          ? store.get<Item & { name?: string }>('group_chats', groupChatId)?.name
          : undefined;
    const rawInput =
      details.input && typeof details.input === 'object' && !Array.isArray(details.input)
        ? (details.input as Data)
        : details;
    const hasEnabledSchedule = resolveHasEnabledSchedule(execution.run);
    const baseDetails: Data = {
      ...details,
      type: typeof details.type === 'string' ? details.type : 'native_tool',
      toolName: rawToolName,
      toolLabel: typeof details.toolLabel === 'string' ? details.toolLabel : rawToolName,
      argumentDigest: digest(rawInput),
      executor: execution.run.request.executor,
      ...(executorBot?.name ? { botId: executorBot.id, botName: executorBot.name } : {}),
      ...(executorFlow ? { flowId: executorFlow.id, ...(flowName ? { flowName } : {}) } : {}),
      ...(targetSessionId ? { sessionId: targetSessionId } : {}),
      ...(isNativeGroupChat && groupChatId ? { groupChatId, ...(groupChatName ? { groupChatName } : {}) } : {}),
      ...(execution.run.request.origin?.scheduleId ? { scheduleId: execution.run.request.origin.scheduleId } : {}),
      ...(hasEnabledSchedule ? { hasEnabledSchedule: true } : {}),
      riskLevel,
      ...(isSafetyFloor ? { nonBypassableOnTrustedUpgrade: true } : {}),
      ...(isGroupChannel ? { approvalRoute: 'owner_dm_only' } : {}),
      ...(sessionApprovalEligible && scopeKey
        ? {
            sessionApprovalEligible: true,
            sessionScopeKey: scopeKey,
            sessionScopeLabel: scopeLabel,
          }
        : {}),
      ...(ruleEligible ? { ruleApprovalEligible: true } : {}),
      ...(isDestructive ? { destructive: true } : {}),
      reason: rawReason ?? (isGroupChannel ? 'GROUP_CHAT_MUTATION_APPROVAL' : 'TOOL_APPROVAL_REQUIRED'),
    };
    const presented = buildAttentionPresentation(baseDetails, 'approval', {
      executor: execution.run.request.executor,
      executorName: executorBot?.name ?? flowName,
      rawInput,
      sessionScopeKey: sessionApprovalEligible ? scopeKey : undefined,
    });
    const preWaitSnapshot = captureApprovalSecuritySnapshot(store, execution.run, resolveRunPolicy);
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
    const askSignal =
      options?.signal && options.signal !== execution.signal
        ? AbortSignal.any([execution.signal, options.signal])
        : (options?.signal ?? execution.signal);
    let response: Data;
    try {
      response = await execution.ask(
        'approval',
        {
          ...baseDetails,
          presentation: presented.presentation,
          ...(presented.fullRawArguments && presented.presentation.technical.truncated
            ? { __fullRawArguments: presented.fullRawArguments }
            : {}),
        },
        askSignal ? { signal: askSignal } : undefined,
      );
      if (options?.signal?.aborted || execution.signal.aborted) {
        throw new HostError('EXECUTION_CANCELLED');
      }
      enforceLive(execution);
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
    if (
      response.decision === 'allow' &&
      hasPolicyTightenedSince(store, execution.run, preWaitSnapshot, resolveRunPolicy)
    ) {
      nativeReceipt.markFailed('TOOL_POLICY_TIGHTENED');
      return { decision: 'deny', reason: 'TOOL_POLICY_TIGHTENED' };
    }
    if (response.decision === 'allow' && sessionApprovalEligible && scopeKey) {
      if (response.rememberForSession === true) {
        rememberSessionApproval(bucketKey, execution.run.request.executor, scopeKey, scopeLabel);
      }
      if (ruleEligible && response.rememberRule === true && approvalRules) {
        const postEntity = readExecutorRecord(store, execution.run.request.executor);
        const execKind = execution.run.request.executor.kind;
        approvalRules.save({
          executor: execution.run.request.executor,
          scopeKey,
          scopeLabel,
          toolName: rawToolName,
          workspacePath: postEntity?.workspacePath ?? '',
          ...(execKind === 'bot' || execKind === 'flow'
            ? { policySnapshot: normalizedExecutorPolicy(execKind, postEntity?.permissionPolicy) }
            : {}),
        });
      }
    }
    if (response.decision === 'allow') {
      nativeReceipt.markConfirmed();
    } else {
      nativeReceipt.markFailed('TOOL_APPROVAL_DENIED');
    }
    return response;
  }

  return {
    approve,
    approveNativeTool,
    listSessionApprovals,
    clearSessionApprovals,
    clearGroupSessionApprovals,
    clearExecutorSessionApprovals,
  };
}
