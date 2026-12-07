import { createHash } from 'node:crypto';
import {
  HostError,
  type Data,
  type Execution,
  type Item,
  type ObjectRef,
  type Run,
  type Store,
} from '../../shared/host';
import { isAnyBrowserToolName } from '../integrations/browser';
import { isComputerToolName } from '../integrations/computer-use';
import { extractDomainFromUrl, recordRunUnattendedBlock } from '../policy/run-guardrails';
import { isShellAllowed } from '../policy/shell-policy';
import { isExternalGroupChannel, isNonOwnerRun, isUnattendedFailClosedRun } from '../policy/trusted-policy';
import type { PrincipalAclPolicy } from '../remote/acl';
import { buildAttentionPresentation } from '../runtime/attention-presenter';
import { createToolReceiptWriter } from './receipts';
import type { ToolApprovalOptions } from './types';

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export interface ApprovalRulesPort {
  matches(executor: ObjectRef, scopeKey: string): boolean;
  save(entry: { executor: ObjectRef; scopeKey: string; scopeLabel: string; toolName: string }): unknown;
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

const HIGH_RISK_SENSITIVE_REASONS = new Set([
  'SHELL_DANGEROUS_COMMAND_REVIEW',
  'SHELL_NETWORK_ACCESS_REVIEW',
  'SHELL_UNSANDBOXED_REVIEW',
  'SENSITIVE_DESKTOP_APP',
  'PASSWORD_FIELD',
  'PAYMENT_FIELD',
  'PAYMENT_ACTION',
  'BROWSER_EVAL_PASSWORD_ACCESS',
  'BROWSER_EVAL_PAYMENT_ACCESS',
  'BROWSER_EVAL_PAYMENT_PAGE',
  'DELETE_ACTION',
  'OAUTH_AUTHORIZE_PAGE',
  'LOCALHOST_ACCESS_REVIEW',
  'PRIVATE_NETWORK_REVIEW',
  'SCHEDULE_DELETE_CONFIRMATION',
  'FLOW_DELETE_CONFIRMATION',
]);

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
 * approval-rule matching, unattended fail-closed blocking, and attention card
 * presentation for all tool approvals.
 */
export function createApprovalService(deps: ApprovalServiceDeps) {
  const { store, mcp, approvalRules, resolveRunPolicy, enforceLive, onClearSessionHandoffApprovals } = deps;

  // Ephemeral in-memory session-level pre-authorization buckets (cleared on host restart).
  // Maps `bucketKey -> Map<scopeKey, scopeLabel>`. Destructive tools, high-risk shell commands,
  // non-owner runs, and group chats are NEVER remembered.
  const sessionApprovals = new Map<string, Map<string, string>>();

  function sessionBucketKey(run: Run): string {
    if (run.request.trigger === 'group_message') {
      const groupSessionId = run.request.target.groupSessionId ?? run.request.target.sessionId;
      return groupSessionId ? `group:${groupSessionId}:${run.request.executor.id}` : `run:${run.id}`;
    }
    return typeof run.request.target.sessionId === 'string' && run.request.target.sessionId
      ? `session:${run.request.target.sessionId}`
      : `run:${run.id}`;
  }

  function rememberSessionApproval(bucketKey: string, scopeKey: string, scopeLabel: string) {
    let bucket = sessionApprovals.get(bucketKey);
    if (!bucket) {
      if (sessionApprovals.size >= MAX_SESSION_APPROVAL_BUCKETS) {
        const oldest = sessionApprovals.keys().next().value;
        if (oldest) sessionApprovals.delete(oldest);
      }
      bucket = new Map<string, string>();
      sessionApprovals.set(bucketKey, bucket);
    }
    bucket.set(scopeKey, scopeLabel);
  }

  function listSessionApprovals(sessionId: string | undefined): { scopes: Array<{ key: string; label: string }> } {
    if (!sessionId) return { scopes: [] };
    const bucket = sessionApprovals.get(`session:${sessionId}`);
    if (!bucket) return { scopes: [] };
    return {
      scopes: [...bucket.entries()].map(([key, label]) => ({ key, label })),
    };
  }

  function clearSessionApprovals(sessionId: string): { cleared: number } {
    const removed = sessionApprovals.get(`session:${sessionId}`)?.size ?? 0;
    sessionApprovals.delete(`session:${sessionId}`);
    onClearSessionHandoffApprovals?.(sessionId);
    return { cleared: removed };
  }

  async function approve(
    execution: Execution,
    name: string,
    input: Data,
    target?: ObjectRef,
    options?: ToolApprovalOptions,
  ) {
    const local = mcp.find(name);
    const isBrowser = isAnyBrowserToolName(name);
    const isComputer = isComputerToolName(name);
    const isGroupChannel = isExternalGroupChannel(execution.run);
    const isRemoteOrigin =
      execution.run.request.origin?.kind === 'remote' || execution.run.request.origin?.kind === 'remote_mobile';
    const runPolicy = resolveRunPolicy(execution.run);
    const nonOwner = isNonOwnerRun(execution.run, runPolicy);
    const bucketKey = sessionBucketKey(execution.run);
    const sessionApprovalEligible = Boolean(
      options?.sessionScopeKey && !options?.destructive && !nonOwner && !isGroupChannel,
    );
    if (sessionApprovalEligible && options?.sessionScopeKey) {
      if (sessionApprovals.get(bucketKey)?.has(options.sessionScopeKey)) {
        enforceLive(execution);
        return;
      }
      if (approvalRules?.matches(execution.run.request.executor, options.sessionScopeKey)) {
        enforceLive(execution);
        return;
      }
    }

    const riskLevel: 'low' | 'medium' | 'high' =
      options?.riskLevel ??
      (options?.destructive ||
      isGroupChannel ||
      (typeof options?.sensitiveReason === 'string' && HIGH_RISK_SENSITIVE_REASONS.has(options.sensitiveReason))
        ? 'high'
        : 'medium');
    const ruleEligible = Boolean(sessionApprovalEligible && riskLevel !== 'high' && !isRemoteOrigin);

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
      recordRunUnattendedBlock(store, execution.run.id, {
        toolName: name,
        reason: effectiveReason,
        ...(domain ? { domain } : {}),
        ...(profileKey ? { profileKey } : {}),
        ...(profileName ? { profileName } : {}),
        riskLevel,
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
      target,
      riskLevel,
      ...(isGroupChannel ? { approvalRoute: 'owner_dm_only' } : {}),
      ...(sessionApprovalEligible
        ? {
            sessionApprovalEligible: true,
            sessionScopeKey: options?.sessionScopeKey,
            sessionScopeLabel: options?.sessionScopeLabel,
          }
        : {}),
      ...(ruleEligible ? { ruleApprovalEligible: true } : {}),
      ...(options?.destructive ? { destructive: true } : {}),
      ...(options?.extraDetails ?? {}),
      reason: options?.sensitiveReason ?? (isGroupChannel ? 'GROUP_CHAT_MUTATION_APPROVAL' : 'TOOL_APPROVAL_REQUIRED'),
    };
    const presented = buildAttentionPresentation(baseDetails, 'approval', {
      executor: execution.run.request.executor,
      executorName: executorBot?.name ?? flowName,
      rawInput: options?.presenterRawInput ?? input,
      redactText: options?.redactText,
      sessionScopeKey: options?.sessionScopeKey,
    });
    const response = await execution.ask('approval', {
      ...baseDetails,
      presentation: presented.presentation,
      ...(presented.fullRawArguments && presented.presentation.technical.truncated
        ? { __fullRawArguments: presented.fullRawArguments }
        : {}),
    });
    if (response.decision !== 'allow') throw new HostError('TOOL_APPROVAL_DENIED');
    if (sessionApprovalEligible && options?.sessionScopeKey) {
      const label = options.sessionScopeLabel ?? name;
      if (response.rememberForSession === true) {
        rememberSessionApproval(bucketKey, options.sessionScopeKey, label);
      }
      if (ruleEligible && response.rememberRule === true && approvalRules) {
        approvalRules.save({
          executor: execution.run.request.executor,
          scopeKey: options.sessionScopeKey,
          scopeLabel: label,
          toolName: name,
        });
      }
    }
    enforceLive(execution);
  }

  /**
   * Unified approval entry point for native CLI harness tools (Claude Code / Codex)
   * so native approvals share session pre-authorization, persistent approval rules,
   * unattended fail-closed telemetry, and rich attention card presentation with
   * TideHand-controlled tools.
   */
  async function approveNativeTool(execution: Execution, details: Data): Promise<Data> {
    const rawToolName =
      typeof details.toolName === 'string' && details.toolName.trim()
        ? details.toolName.trim()
        : typeof details.tool === 'string' && details.tool.trim()
          ? details.tool.trim()
          : 'native_tool';
    const rawReason = typeof details.reason === 'string' ? details.reason : undefined;
    const isDestructive =
      details.destructive === true ||
      details.riskLevel === 'high' ||
      (rawReason !== undefined && HIGH_RISK_SENSITIVE_REASONS.has(rawReason));
    const isGroupChannel = isExternalGroupChannel(execution.run);
    const isRemoteOrigin =
      execution.run.request.origin?.kind === 'remote' || execution.run.request.origin?.kind === 'remote_mobile';
    const runPolicy = resolveRunPolicy(execution.run);
    const nonOwner = isNonOwnerRun(execution.run, runPolicy);
    const riskLevel: 'low' | 'medium' | 'high' =
      details.riskLevel === 'low' || details.riskLevel === 'medium' || details.riskLevel === 'high'
        ? details.riskLevel
        : isDestructive || isGroupChannel
          ? 'high'
          : 'medium';
    const failClosed = details.failClosedOnApproval === true || isUnattendedFailClosedRun(execution.run);
    if (failClosed) {
      const effectiveReason = rawReason ?? (isGroupChannel ? 'GROUP_CHAT_MUTATION_APPROVAL' : 'TOOL_APPROVAL_REQUIRED');
      recordRunUnattendedBlock(store, execution.run.id, {
        toolName: rawToolName,
        reason: effectiveReason,
        riskLevel,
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

    if (sessionApprovalEligible && scopeKey) {
      if (sessionApprovals.get(bucketKey)?.has(scopeKey)) {
        enforceLive(execution);
        return { decision: 'allow', fromSessionApproval: true };
      }
      if (approvalRules?.matches(execution.run.request.executor, scopeKey)) {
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
      riskLevel,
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
    const executorKind = execution.run.request.executor.kind;
    const executorTable = executorKind === 'bot' ? 'bots' : executorKind === 'flow' ? 'flows' : undefined;
    const preWaitEntity = executorTable
      ? store.get<Item & { permissionPolicy?: string; allowShell?: boolean; workspacePath?: string }>(
          executorTable,
          execution.run.request.executor.id,
        )
      : undefined;
    const effectivePolicyRank = (kind: 'bot' | 'flow', policy: string | undefined): number => {
      const normalized = policy ?? (kind === 'bot' ? 'workspace_auto' : 'ask');
      return normalized === 'trusted' ? 2 : normalized === 'workspace_auto' ? 1 : 0;
    };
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
    const response = await execution.ask('approval', {
      ...baseDetails,
      presentation: presented.presentation,
      ...(presented.fullRawArguments && presented.presentation.technical.truncated
        ? { __fullRawArguments: presented.fullRawArguments }
        : {}),
    });
    enforceLive(execution);
    if (
      response.decision === 'allow' &&
      preWaitEntity &&
      executorTable &&
      (executorKind === 'bot' || executorKind === 'flow')
    ) {
      const postWaitEntity = store.get<
        Item & { permissionPolicy?: string; allowShell?: boolean; workspacePath?: string }
      >(executorTable, preWaitEntity.id);
      const policyTightened =
        !postWaitEntity ||
        effectivePolicyRank(executorKind, postWaitEntity.permissionPolicy) <
          effectivePolicyRank(executorKind, preWaitEntity.permissionPolicy) ||
        (isShellAllowed(executorKind, preWaitEntity) && !isShellAllowed(executorKind, postWaitEntity)) ||
        (preWaitEntity.workspacePath ?? '') !== (postWaitEntity.workspacePath ?? '');
      if (policyTightened) {
        nativeReceipt.markFailed('TOOL_POLICY_TIGHTENED');
        return { decision: 'deny', reason: 'TOOL_POLICY_TIGHTENED' };
      }
    }
    if (response.decision === 'allow' && sessionApprovalEligible && scopeKey) {
      if (response.rememberForSession === true) {
        rememberSessionApproval(bucketKey, scopeKey, scopeLabel);
      }
      if (ruleEligible && response.rememberRule === true && approvalRules) {
        approvalRules.save({
          executor: execution.run.request.executor,
          scopeKey,
          scopeLabel,
          toolName: rawToolName,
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
  };
}
