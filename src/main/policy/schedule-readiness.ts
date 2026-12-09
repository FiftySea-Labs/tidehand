import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Data, ExecutorPermissionPolicy, Item, ObjectRef, Store, ToolAnnotations } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { hasFlowExternalDirectoryBinding } from './flow-directory-scope';
import { isWithinWorkspace, resolveRealOrParent } from './sensitive-paths';
import { isShellAllowed } from './shell-policy';
import { isFlowTrustedReadOnlyMcpExempt, isIrreversibleMcpTool } from './tool-risk';
import {
  normalizeExecutorPermissionPolicy,
  permissionPolicyRank,
  resolveEffectiveExecutorPolicy,
} from './trusted-policy';

export type ScheduleReadinessBlockerCode =
  | 'EXECUTOR_ASK_POLICY'
  | 'BOT_NOT_TRUSTED_FOR_SCHEDULE'
  | 'FLOW_NOT_TRUSTED_FOR_SCHEDULE'
  | 'FLOW_UNPINNED_DELEGATION_STEP'
  | 'FLOW_CHILD_BOT_NOT_TRUSTED'
  | 'FLOW_CHILD_FLOW_NOT_TRUSTED'
  | 'FLOW_APPROVAL_STEP_BLOCKED'
  | 'FLOW_MCP_GRANT_MISSING'
  | 'FLOW_MCP_SERVER_UNHEALTHY'
  | 'FLOW_MCP_DRIFT_DETECTED'
  | 'FLOW_MCP_IRREVERSIBLE_TOOL'
  | 'WORKSPACE_SKILLS_UNTRUSTED'
  | 'FLOW_NESTING_DEPTH_EXCEEDED'
  | 'FLOW_CHILD_PRIVILEGE_DRIFT';

export interface ScheduleReadinessBlocker {
  code: ScheduleReadinessBlockerCode;
  severity: 'blocking' | 'warning';
  executor: ObjectRef;
  executorName: string;
  currentPolicy: ExecutorPermissionPolicy;
  canUpgradeToTrusted: boolean;
  stepId?: string;
  stepTitle?: string;
  toolName?: string;
  serverId?: string;
  serverName?: string;
}

export interface ScheduleReadinessReport {
  ready: boolean;
  target: ObjectRef;
  targetName: string;
  blockers: ScheduleReadinessBlocker[];
}

export interface CallerBotPrivilegeLike {
  readonly id?: string;
  readonly permissionPolicy?: ExecutorPermissionPolicy;
  readonly allowShell?: boolean;
  readonly workspacePath?: string;
}

export interface FlowStaticDelegationRisk {
  readonly hasCrossObjectBinding: boolean;
  readonly escalatesPrivilege: boolean;
}

interface StoredBotLike extends Item {
  name?: string;
  archived?: boolean;
  permissionPolicy?: ExecutorPermissionPolicy;
  allowShell?: boolean;
  workspacePath?: string;
}

interface StoredFlowStepLike {
  id?: string;
  title?: string;
  kind?: string;
  targetBotId?: string;
  targetFlowId?: string;
  approvedTargetPolicyRank?: number;
  capChildPolicyToFlow?: boolean;
  toolName?: string;
}

/**
 * Detects whether a statically pinned `object_call` / `flow_call` step's target
 * was elevated to a higher permission policy AFTER the step was approved/pinned,
 * widening the effective blast radius beyond both the parent Flow and the
 * step's recorded authorization snapshot.
 */
export function detectPinnedStepPrivilegeDrift(
  store: Store,
  flow: Pick<StoredFlowLike, 'permissionPolicy'>,
  step: Pick<
    StoredFlowStepLike,
    'kind' | 'targetBotId' | 'targetFlowId' | 'approvedTargetPolicyRank' | 'capChildPolicyToFlow'
  >,
): {
  drifted: boolean;
  targetKind?: 'bot' | 'flow';
  targetId?: string;
  targetName?: string;
  targetPolicy?: ExecutorPermissionPolicy;
} {
  if (step.capChildPolicyToFlow === true) return { drifted: false };
  const flowPolicy = normalizeExecutorPermissionPolicy('flow', flow.permissionPolicy);
  if (flowPolicy === 'trusted') return { drifted: false };
  if (typeof step.approvedTargetPolicyRank !== 'number') return { drifted: false };
  const targetKind = step.kind === 'object_call' ? 'bot' : step.kind === 'flow_call' ? 'flow' : undefined;
  const targetId =
    step.kind === 'object_call'
      ? typeof step.targetBotId === 'string'
        ? step.targetBotId.trim()
        : ''
      : step.kind === 'flow_call'
        ? typeof step.targetFlowId === 'string'
          ? step.targetFlowId.trim()
          : ''
        : '';
  if (!targetKind || !targetId) return { drifted: false };
  const target = store.get<Item & { name?: string; archived?: boolean; permissionPolicy?: ExecutorPermissionPolicy }>(
    targetKind === 'bot' ? STORE_TABLES.bots : STORE_TABLES.flows,
    targetId,
  );
  if (!target || target.archived) return { drifted: false };
  const targetPolicy = normalizeExecutorPermissionPolicy(targetKind, target.permissionPolicy);
  const targetRank = permissionPolicyRank(targetPolicy, targetKind);
  const flowRank = permissionPolicyRank(flowPolicy, 'flow');
  if (targetRank > step.approvedTargetPolicyRank && targetRank > flowRank) {
    return {
      drifted: true,
      targetKind,
      targetId,
      targetName: readEntityName(target, targetId),
      targetPolicy,
    };
  }
  return { drifted: false };
}

interface StoredFlowLike extends Item {
  name?: string;
  archived?: boolean;
  permissionPolicy?: ExecutorPermissionPolicy;
  allowShell?: boolean;
  allowWorkspaceWrite?: boolean;
  workspacePath?: string;
  inputFields?: unknown;
  inputPresets?: unknown;
  steps?: StoredFlowStepLike[];
}

interface StoredScheduleLike extends Item {
  deleted?: boolean;
  enabled?: boolean;
  mode?: 'bot' | 'flow';
  targetId?: string;
  owner?: ObjectRef;
}

interface StoredMcpToolLike {
  name?: string;
  qualifiedName?: string;
  schemaDigest?: string;
  riskEscalated?: boolean;
  annotations?: ToolAnnotations;
}

interface StoredMcpServerLike extends Item {
  name?: string;
  enabled?: boolean;
  status?: string;
  trustReadOnlyHint?: boolean;
  oauthStatus?: string;
  mcpAuthRequired?: unknown;
  disabledTools?: string[];
  tools?: StoredMcpToolLike[];
}

interface StoredGrantLike extends Item {
  executor?: ObjectRef;
  toolName?: string;
  schemaDigest?: string;
  revoked?: boolean;
  expiresAt?: number;
  ruleId?: string;
  purpose?: string;
}

const MAX_FLOW_TRAVERSAL_DEPTH = 4;
const SKILL_SETTINGS_TABLE = 'skill_settings';

const UNHEALTHY_MCP_STATUSES = new Set([
  'auth_expired',
  'disconnected',
  'paused',
  'error',
  'MCP_AUTH_EXPIRED',
  'MCP_AUTH_REQUIRED',
]);

function readEntityName(entity: { id: string; name?: string } | undefined, fallbackId: string): string {
  const trimmed = typeof entity?.name === 'string' ? entity.name.trim() : '';
  return trimmed || fallbackId;
}

function differsFromCallerWorkspace(targetWorkspace: string | undefined, callerWorkspace: string | undefined): boolean {
  const trimmedTarget = typeof targetWorkspace === 'string' ? targetWorkspace.trim() : '';
  if (!trimmedTarget) return false;
  const trimmedCaller = typeof callerWorkspace === 'string' ? callerWorkspace.trim() : '';
  if (!trimmedCaller) return true;
  return (
    !isWithinWorkspace(trimmedTarget, trimmedCaller) ||
    resolveRealOrParent(trimmedTarget) !== resolveRealOrParent(trimmedCaller)
  );
}

function hasWorkspaceSkillDirectory(workspacePath: string | undefined): boolean {
  const trimmed = typeof workspacePath === 'string' ? workspacePath.trim() : '';
  if (!trimmed) return false;
  try {
    return existsSync(join(trimmed, '.agents', 'skills')) || existsSync(join(trimmed, '.claude', 'skills'));
  } catch {
    return false;
  }
}

function isWorkspaceSkillsPathTrusted(store: Store, workspacePath: string | undefined): boolean {
  const trimmed = typeof workspacePath === 'string' ? workspacePath.trim() : '';
  if (!trimmed) return false;
  try {
    const normalized = resolveRealOrParent(trimmed);
    const row = store.get<Item & { trustedWorkspaceSkillRoots?: unknown }>(SKILL_SETTINGS_TABLE, 'default');
    const roots = Array.isArray(row?.trustedWorkspaceSkillRoots) ? row.trustedWorkspaceSkillRoots : [];
    return roots.some((entry) => typeof entry === 'string' && entry.trim() === normalized);
  } catch {
    return false;
  }
}

function isMcpServerUnhealthy(server: StoredMcpServerLike): boolean {
  if (server.enabled === false) return true;
  if (typeof server.status === 'string' && UNHEALTHY_MCP_STATUSES.has(server.status)) return true;
  if (server.oauthStatus === 'expired' || server.oauthStatus === 'error') return true;
  if (server.mcpAuthRequired) return true;
  return false;
}

/**
 * Evaluates control-plane delegation risk for statically pinned `object_call` / `flow_call`
 * steps in a Flow definition (recursively across nested `flow_call` references).
 *
 * Used by `create_flow`, `update_flow`, and `schedule_create(mode="flow")` so a lower-privilege
 * BOT cannot silently chain Flow creation + scheduling to invoke a higher-privilege or other BOT
 * without explicit user confirmation.
 */
export function inspectFlowStaticDelegationRisk(
  store: Store,
  flowDef: { steps?: unknown } | Data | undefined,
  callerBot?: CallerBotPrivilegeLike,
): FlowStaticDelegationRisk {
  if (!flowDef || typeof flowDef !== 'object') {
    return { hasCrossObjectBinding: false, escalatesPrivilege: false };
  }
  const callerId = typeof callerBot?.id === 'string' && callerBot.id.trim() ? callerBot.id.trim() : undefined;
  const callerPolicy = normalizeExecutorPermissionPolicy('bot', callerBot?.permissionPolicy);
  const callerRank = permissionPolicyRank(callerPolicy, 'bot');
  const callerAllowShell = callerBot ? isShellAllowed('bot', callerBot) : false;
  const callerWorkspace =
    typeof callerBot?.workspacePath === 'string' && callerBot.workspacePath.trim()
      ? callerBot.workspacePath.trim()
      : undefined;

  let hasCrossObjectBinding = false;
  let escalatesPrivilege = false;
  const visitedFlows = new Set<string>();

  function inspectBotTarget(targetBotId: string) {
    const isOtherBot = !callerId || targetBotId !== callerId;
    if (isOtherBot) {
      hasCrossObjectBinding = true;
    }
    const targetBot = store.get<StoredBotLike>(STORE_TABLES.bots, targetBotId);
    if (!targetBot) return;
    const targetPolicy = normalizeExecutorPermissionPolicy('bot', targetBot.permissionPolicy);
    const targetRank = permissionPolicyRank(targetPolicy, 'bot');
    if (
      targetRank > callerRank ||
      (targetPolicy === 'trusted' && callerPolicy !== 'trusted') ||
      (isShellAllowed('bot', targetBot) && !callerAllowShell) ||
      (isOtherBot && differsFromCallerWorkspace(targetBot.workspacePath, callerWorkspace))
    ) {
      escalatesPrivilege = true;
    }
  }

  function inspectSteps(rawSteps: unknown, depth: number) {
    if (depth > MAX_FLOW_TRAVERSAL_DEPTH) {
      hasCrossObjectBinding = true;
      escalatesPrivilege = true;
      return;
    }
    if (!Array.isArray(rawSteps)) return;
    for (const rawStep of rawSteps) {
      if (!rawStep || typeof rawStep !== 'object') continue;
      const step = rawStep as StoredFlowStepLike;
      if (step.kind === 'object_call') {
        const targetBotId = typeof step.targetBotId === 'string' ? step.targetBotId.trim() : '';
        if (targetBotId) {
          inspectBotTarget(targetBotId);
        }
      } else if (step.kind === 'flow_call') {
        const targetFlowId = typeof step.targetFlowId === 'string' ? step.targetFlowId.trim() : '';
        if (targetFlowId) {
          hasCrossObjectBinding = true;
          if (visitedFlows.has(targetFlowId)) continue;
          visitedFlows.add(targetFlowId);
          const subFlow = store.get<StoredFlowLike>(STORE_TABLES.flows, targetFlowId);
          if (!subFlow) continue;
          const subPolicy = normalizeExecutorPermissionPolicy('flow', subFlow.permissionPolicy);
          const subRank = permissionPolicyRank(subPolicy, 'flow');
          if (
            subRank > callerRank ||
            (subPolicy === 'trusted' && callerPolicy !== 'trusted') ||
            (isShellAllowed('flow', subFlow) && !callerAllowShell) ||
            subFlow.allowWorkspaceWrite === true ||
            hasFlowExternalDirectoryBinding(subFlow, callerWorkspace)
          ) {
            escalatesPrivilege = true;
          }
          inspectSteps(subFlow.steps, depth + 1);
        }
      }
    }
  }

  inspectSteps((flowDef as { steps?: unknown }).steps, 0);
  return { hasCrossObjectBinding, escalatesPrivilege };
}

/**
 * Returns true when `nextFlowDef` introduces any new statically pinned `targetBotId` or
 * `targetFlowId` (not already present in `existingFlow`) that crosses to a higher-privilege
 * or different-workspace BOT/sub-Flow.
 */
export function hasFlowStaticDelegationWidened(
  store: Store,
  existingFlow: { steps?: unknown } | undefined,
  nextFlowDef: { steps?: unknown } | Data | undefined,
  callerBot?: CallerBotPrivilegeLike,
): boolean {
  const existingBotIds = new Set<string>();
  const existingFlowIds = new Set<string>();
  if (Array.isArray(existingFlow?.steps)) {
    for (const rawStep of existingFlow.steps) {
      if (!rawStep || typeof rawStep !== 'object') continue;
      const step = rawStep as StoredFlowStepLike;
      if (step.kind === 'object_call' && typeof step.targetBotId === 'string' && step.targetBotId.trim()) {
        existingBotIds.add(step.targetBotId.trim());
      } else if (step.kind === 'flow_call' && typeof step.targetFlowId === 'string' && step.targetFlowId.trim()) {
        existingFlowIds.add(step.targetFlowId.trim());
      }
    }
  }

  const addedSteps: StoredFlowStepLike[] = [];
  if (Array.isArray((nextFlowDef as { steps?: unknown } | undefined)?.steps)) {
    for (const rawStep of (nextFlowDef as { steps: unknown[] }).steps) {
      if (!rawStep || typeof rawStep !== 'object') continue;
      const step = rawStep as StoredFlowStepLike;
      if (step.kind === 'object_call' && typeof step.targetBotId === 'string' && step.targetBotId.trim()) {
        const targetBotId = step.targetBotId.trim();
        if (!existingBotIds.has(targetBotId)) {
          addedSteps.push({ kind: 'object_call', targetBotId });
        }
      } else if (step.kind === 'flow_call' && typeof step.targetFlowId === 'string' && step.targetFlowId.trim()) {
        const targetFlowId = step.targetFlowId.trim();
        if (!existingFlowIds.has(targetFlowId)) {
          addedSteps.push({ kind: 'flow_call', targetFlowId });
        }
      }
    }
  }

  if (addedSteps.length === 0) return false;
  const addedRisk = inspectFlowStaticDelegationRisk(store, { steps: addedSteps }, callerBot);
  return addedRisk.escalatesPrivilege;
}

/**
 * Evaluates whether a BOT or Flow is ready for unattended scheduled execution
 * without hitting implicit `TOOL_APPROVAL_UNATTENDED_BLOCKED` gates.
 *
 * Pure, read-only, and cycle-guarded across nested `flow_call` steps.
 */
export function evaluateScheduleReadiness(store: Store, target: ObjectRef): ScheduleReadinessReport {
  const blockers: ScheduleReadinessBlocker[] = [];
  const blockerIndexByKey = new Map<string, number>();
  const visitedFlows = new Set<string>();
  const nowMs = Date.now();

  const activeMcpServers = store
    .list<StoredMcpServerLike>(STORE_TABLES.mcp_servers)
    .filter((srv) => srv && srv.status !== 'removed');
  const mcpToolLookup = new Map<string, { server: StoredMcpServerLike; tool: StoredMcpToolLike }>();
  for (const server of activeMcpServers) {
    if (!Array.isArray(server.tools)) continue;
    for (const tool of server.tools) {
      if (typeof tool?.qualifiedName === 'string' && tool.qualifiedName.trim()) {
        mcpToolLookup.set(tool.qualifiedName.trim(), { server, tool });
      }
    }
  }
  const activeGrants = store
    .list<StoredGrantLike>(STORE_TABLES.grants)
    .filter(
      (grant) =>
        grant &&
        grant.revoked !== true &&
        !grant.ruleId &&
        !grant.purpose &&
        (typeof grant.expiresAt !== 'number' || grant.expiresAt > nowMs),
    );

  function pushBlocker(blocker: ScheduleReadinessBlocker) {
    const key =
      blocker.code === 'FLOW_UNPINNED_DELEGATION_STEP' ||
      blocker.code === 'FLOW_APPROVAL_STEP_BLOCKED' ||
      blocker.code === 'FLOW_MCP_GRANT_MISSING' ||
      blocker.code === 'FLOW_MCP_SERVER_UNHEALTHY' ||
      blocker.code === 'FLOW_MCP_DRIFT_DETECTED' ||
      blocker.code === 'FLOW_MCP_IRREVERSIBLE_TOOL' ||
      blocker.code === 'FLOW_NESTING_DEPTH_EXCEEDED' ||
      blocker.code === 'FLOW_CHILD_PRIVILEGE_DRIFT'
        ? `${blocker.executor.kind}:${blocker.executor.id}:${blocker.code}:${blocker.stepId ?? ''}:${blocker.toolName ?? ''}:${blocker.serverId ?? ''}`
        : `${blocker.executor.kind}:${blocker.executor.id}:${blocker.code}`;
    const existingIdx = blockerIndexByKey.get(key);
    if (existingIdx !== undefined) {
      if (blockers[existingIdx]!.severity !== 'blocking' && blocker.severity === 'blocking') {
        blockers[existingIdx] = blocker;
      }
      return;
    }
    blockerIndexByKey.set(key, blockers.length);
    blockers.push(blocker);
  }

  function inspectUntrustedWorkspaceSkills(
    executor: ObjectRef,
    executorName: string,
    currentPolicy: ExecutorPermissionPolicy,
    workspacePath: string | undefined,
  ) {
    if (!hasWorkspaceSkillDirectory(workspacePath)) return;
    if (isWorkspaceSkillsPathTrusted(store, workspacePath)) return;
    pushBlocker({
      code: 'WORKSPACE_SKILLS_UNTRUSTED',
      severity: 'warning',
      executor,
      executorName,
      currentPolicy,
      canUpgradeToTrusted: false,
    });
  }

  function inspectBot(
    botId: string,
    context: { isChildOfFlow: boolean; stepId?: string; stepTitle?: string; maxPolicyRank?: number },
  ): string {
    const bot = store.get<StoredBotLike>(STORE_TABLES.bots, botId);
    const botName = readEntityName(bot, botId);
    if (!bot || bot.archived) return botName;
    const rawPolicy = normalizeExecutorPermissionPolicy('bot', bot.permissionPolicy);
    const policy =
      typeof context.maxPolicyRank === 'number'
        ? resolveEffectiveExecutorPolicy('bot', rawPolicy, { maxPermissionPolicyRank: context.maxPolicyRank })
        : rawPolicy;
    inspectUntrustedWorkspaceSkills({ kind: 'bot', id: bot.id }, botName, policy, bot.workspacePath);
    if (policy === 'trusted') return botName;

    if (context.isChildOfFlow) {
      pushBlocker({
        code: 'FLOW_CHILD_BOT_NOT_TRUSTED',
        severity: policy === 'ask' ? 'blocking' : 'warning',
        executor: { kind: 'bot', id: bot.id },
        executorName: botName,
        currentPolicy: policy,
        canUpgradeToTrusted: true,
        ...(context.stepId ? { stepId: context.stepId } : {}),
        ...(context.stepTitle ? { stepTitle: context.stepTitle } : {}),
      });
      return botName;
    }

    pushBlocker({
      code: policy === 'ask' ? 'EXECUTOR_ASK_POLICY' : 'BOT_NOT_TRUSTED_FOR_SCHEDULE',
      severity: policy === 'ask' ? 'blocking' : 'warning',
      executor: { kind: 'bot', id: bot.id },
      executorName: botName,
      currentPolicy: policy,
      canUpgradeToTrusted: true,
    });
    return botName;
  }

  function inspectFlow(
    flowId: string,
    depth: number,
    context: { isChildOfFlow: boolean; stepId?: string; stepTitle?: string; maxPolicyRank?: number },
  ): string {
    const rawFlow = store.get<StoredFlowLike>(STORE_TABLES.flows, flowId);
    const flowName = readEntityName(rawFlow, flowId);
    if (!rawFlow || rawFlow.archived) return flowName;
    const flow: StoredFlowLike = rawFlow;
    if (visitedFlows.has(flow.id)) return flowName;
    if (depth > MAX_FLOW_TRAVERSAL_DEPTH) {
      const exceededPolicy = normalizeExecutorPermissionPolicy('flow', flow.permissionPolicy);
      pushBlocker({
        code: 'FLOW_NESTING_DEPTH_EXCEEDED',
        severity: 'blocking',
        executor: { kind: 'flow', id: flow.id },
        executorName: flowName,
        currentPolicy: exceededPolicy,
        canUpgradeToTrusted: false,
        ...(context.stepId ? { stepId: context.stepId } : {}),
        ...(context.stepTitle ? { stepTitle: context.stepTitle } : {}),
      });
      return flowName;
    }
    visitedFlows.add(flow.id);

    const rawPolicy = normalizeExecutorPermissionPolicy('flow', flow.permissionPolicy);
    const policy =
      typeof context.maxPolicyRank === 'number'
        ? resolveEffectiveExecutorPolicy('flow', rawPolicy, { maxPermissionPolicyRank: context.maxPolicyRank })
        : rawPolicy;
    const steps = Array.isArray(flow.steps) ? flow.steps : [];

    inspectUntrustedWorkspaceSkills({ kind: 'flow', id: flow.id }, flowName, policy, flow.workspacePath);

    if (policy === 'ask') {
      pushBlocker({
        code: context.isChildOfFlow ? 'FLOW_CHILD_FLOW_NOT_TRUSTED' : 'EXECUTOR_ASK_POLICY',
        severity: 'blocking',
        executor: { kind: 'flow', id: flow.id },
        executorName: flowName,
        currentPolicy: policy,
        canUpgradeToTrusted: true,
        ...(context.stepId ? { stepId: context.stepId } : {}),
        ...(context.stepTitle ? { stepTitle: context.stepTitle } : {}),
      });
    } else if (policy === 'workspace_auto') {
      // Statically pinned object_call / flow_call steps are auto-allowed under workspace_auto;
      // warn on the Flow itself only when it declares explicit tool steps (default opt-out allowShell
      // alone does not imply unapproved shell invocations).
      const hasDirectToolStep = steps.some((step) => step && step.kind === 'tool');
      if (hasDirectToolStep) {
        pushBlocker({
          code: context.isChildOfFlow ? 'FLOW_CHILD_FLOW_NOT_TRUSTED' : 'FLOW_NOT_TRUSTED_FOR_SCHEDULE',
          severity: 'warning',
          executor: { kind: 'flow', id: flow.id },
          executorName: flowName,
          currentPolicy: policy,
          canUpgradeToTrusted: true,
          ...(context.stepId ? { stepId: context.stepId } : {}),
          ...(context.stepTitle ? { stepTitle: context.stepTitle } : {}),
        });
      }
    }

    const flowGrantsByTool = new Map<string, StoredGrantLike>();
    for (const grant of activeGrants) {
      if (
        grant.executor?.kind === 'flow' &&
        grant.executor.id === flow.id &&
        typeof grant.toolName === 'string' &&
        grant.toolName.trim()
      ) {
        flowGrantsByTool.set(grant.toolName.trim(), grant);
      }
    }
    const inspectedMcpTools = new Set<string>();

    function inspectMcpToolReference(
      qualifiedName: string,
      opts: { requireGrant: boolean; checkIrreversible: boolean; stepId?: string; stepTitle?: string },
    ) {
      const grant = flowGrantsByTool.get(qualifiedName);
      const resolved = mcpToolLookup.get(qualifiedName);
      const serverName = resolved ? readEntityName(resolved.server, resolved.server.id) : undefined;
      const serverOptedOut = Boolean(
        resolved && store.get(STORE_TABLES.mcp_server_optouts, `flow:${flow.id}:${resolved.server.id}`),
      );
      if ((opts.requireGrant && !grant) || (policy === 'trusted' && serverOptedOut)) {
        pushBlocker({
          code: 'FLOW_MCP_GRANT_MISSING',
          severity: 'blocking',
          executor: { kind: 'flow', id: flow.id },
          executorName: flowName,
          currentPolicy: policy,
          canUpgradeToTrusted: false,
          toolName: qualifiedName,
          ...(resolved ? { serverId: resolved.server.id, serverName } : {}),
          ...(opts.stepId ? { stepId: opts.stepId } : {}),
          ...(opts.stepTitle ? { stepTitle: opts.stepTitle } : {}),
        });
      }
      if (!resolved) {
        if (opts.requireGrant || grant) {
          pushBlocker({
            code: 'FLOW_MCP_SERVER_UNHEALTHY',
            severity: 'blocking',
            executor: { kind: 'flow', id: flow.id },
            executorName: flowName,
            currentPolicy: policy,
            canUpgradeToTrusted: false,
            toolName: qualifiedName,
            ...(opts.stepId ? { stepId: opts.stepId } : {}),
            ...(opts.stepTitle ? { stepTitle: opts.stepTitle } : {}),
          });
        }
        return;
      }
      const { server, tool } = resolved;
      const disabledTools = Array.isArray(server.disabledTools) ? server.disabledTools : [];
      const toolDisabled =
        (typeof tool.name === 'string' && disabledTools.includes(tool.name)) ||
        disabledTools.includes(qualifiedName) ||
        (typeof tool.qualifiedName === 'string' && disabledTools.includes(tool.qualifiedName));
      if (isMcpServerUnhealthy(server) || toolDisabled) {
        pushBlocker({
          code: 'FLOW_MCP_SERVER_UNHEALTHY',
          severity: 'blocking',
          executor: { kind: 'flow', id: flow.id },
          executorName: flowName,
          currentPolicy: policy,
          canUpgradeToTrusted: false,
          toolName: qualifiedName,
          serverId: server.id,
          serverName,
          ...(opts.stepId ? { stepId: opts.stepId } : {}),
          ...(opts.stepTitle ? { stepTitle: opts.stepTitle } : {}),
        });
      }
      const schemaDrifted = Boolean(
        grant?.schemaDigest && tool.schemaDigest && grant.schemaDigest !== tool.schemaDigest,
      );
      if (policy !== 'trusted' && (tool.riskEscalated === true || schemaDrifted)) {
        pushBlocker({
          code: 'FLOW_MCP_DRIFT_DETECTED',
          severity: 'blocking',
          executor: { kind: 'flow', id: flow.id },
          executorName: flowName,
          currentPolicy: policy,
          canUpgradeToTrusted: false,
          toolName: qualifiedName,
          serverId: server.id,
          serverName,
          ...(opts.stepId ? { stepId: opts.stepId } : {}),
          ...(opts.stepTitle ? { stepTitle: opts.stepTitle } : {}),
        });
      }
      if (
        policy !== 'trusted' &&
        opts.checkIrreversible &&
        (isIrreversibleMcpTool(tool.name ?? qualifiedName, tool.annotations) ||
          isIrreversibleMcpTool(qualifiedName, tool.annotations))
      ) {
        pushBlocker({
          code: 'FLOW_MCP_IRREVERSIBLE_TOOL',
          severity: 'blocking',
          executor: { kind: 'flow', id: flow.id },
          executorName: flowName,
          currentPolicy: policy,
          canUpgradeToTrusted: false,
          toolName: qualifiedName,
          serverId: server.id,
          serverName,
          ...(opts.stepId ? { stepId: opts.stepId } : {}),
          ...(opts.stepTitle ? { stepTitle: opts.stepTitle } : {}),
        });
      }
    }

    for (const step of steps) {
      if (!step || typeof step !== 'object') continue;
      const stepId = typeof step.id === 'string' ? step.id : undefined;
      const stepTitle = typeof step.title === 'string' && step.title.trim() ? step.title.trim() : stepId;

      if (step.kind === 'approval') {
        pushBlocker({
          code: 'FLOW_APPROVAL_STEP_BLOCKED',
          severity: 'blocking',
          executor: { kind: 'flow', id: flow.id },
          executorName: flowName,
          currentPolicy: policy,
          canUpgradeToTrusted: false,
          ...(stepId ? { stepId } : {}),
          ...(stepTitle ? { stepTitle } : {}),
        });
      } else if (step.kind === 'tool') {
        const toolName = typeof step.toolName === 'string' ? step.toolName.trim() : '';
        if (toolName.startsWith('mcp_')) {
          inspectedMcpTools.add(toolName);
          const resolved = mcpToolLookup.get(toolName);
          const exemptReadOnly = Boolean(
            resolved &&
              isFlowTrustedReadOnlyMcpExempt({
                policy,
                nonOwnerRun: false,
                isGroupChannel: false,
                isNativeGroupChat: false,
                serverTrustReadOnlyHint: resolved.server.trustReadOnlyHint === true,
                toolName: resolved.tool.name ?? toolName,
                annotations: resolved.tool.annotations,
                riskEscalated: resolved.tool.riskEscalated === true,
              }),
          );
          inspectMcpToolReference(toolName, {
            requireGrant: policy !== 'trusted' && !exemptReadOnly,
            checkIrreversible: policy !== 'trusted',
            stepId,
            stepTitle,
          });
        }
      } else if (step.kind === 'object_call') {
        const targetBotId = typeof step.targetBotId === 'string' ? step.targetBotId.trim() : '';
        if (!targetBotId) {
          if (policy !== 'trusted') {
            pushBlocker({
              code: 'FLOW_UNPINNED_DELEGATION_STEP',
              severity: 'blocking',
              executor: { kind: 'flow', id: flow.id },
              executorName: flowName,
              currentPolicy: policy,
              canUpgradeToTrusted: true,
              ...(stepId ? { stepId } : {}),
              ...(stepTitle ? { stepTitle } : {}),
            });
          }
        } else {
          const drift = detectPinnedStepPrivilegeDrift(store, flow, step);
          if (drift.drifted && drift.targetId && drift.targetPolicy) {
            pushBlocker({
              code: 'FLOW_CHILD_PRIVILEGE_DRIFT',
              severity: 'blocking',
              executor: { kind: 'bot', id: drift.targetId },
              executorName: drift.targetName ?? drift.targetId,
              currentPolicy: drift.targetPolicy,
              canUpgradeToTrusted: false,
              ...(stepId ? { stepId } : {}),
              ...(stepTitle ? { stepTitle } : {}),
            });
          }
          const childMaxRank =
            step.capChildPolicyToFlow === true
              ? Math.min(permissionPolicyRank(policy, 'flow'), context.maxPolicyRank ?? 2)
              : context.maxPolicyRank;
          inspectBot(targetBotId, { isChildOfFlow: true, stepId, stepTitle, maxPolicyRank: childMaxRank });
        }
      } else if (step.kind === 'flow_call') {
        const targetFlowId = typeof step.targetFlowId === 'string' ? step.targetFlowId.trim() : '';
        if (!targetFlowId) {
          if (policy !== 'trusted') {
            pushBlocker({
              code: 'FLOW_UNPINNED_DELEGATION_STEP',
              severity: 'blocking',
              executor: { kind: 'flow', id: flow.id },
              executorName: flowName,
              currentPolicy: policy,
              canUpgradeToTrusted: true,
              ...(stepId ? { stepId } : {}),
              ...(stepTitle ? { stepTitle } : {}),
            });
          }
        } else {
          const drift = detectPinnedStepPrivilegeDrift(store, flow, step);
          if (drift.drifted && drift.targetId && drift.targetPolicy) {
            pushBlocker({
              code: 'FLOW_CHILD_PRIVILEGE_DRIFT',
              severity: 'blocking',
              executor: { kind: 'flow', id: drift.targetId },
              executorName: drift.targetName ?? drift.targetId,
              currentPolicy: drift.targetPolicy,
              canUpgradeToTrusted: false,
              ...(stepId ? { stepId } : {}),
              ...(stepTitle ? { stepTitle } : {}),
            });
          }
          const childMaxRank =
            step.capChildPolicyToFlow === true
              ? Math.min(permissionPolicyRank(policy, 'flow'), context.maxPolicyRank ?? 2)
              : context.maxPolicyRank;
          inspectFlow(targetFlowId, depth + 1, { isChildOfFlow: true, stepId, stepTitle, maxPolicyRank: childMaxRank });
        }
      }
    }

    // Also inspect Flow-bound MCP grants (health, drift, and irreversible tools).
    for (const [toolName] of flowGrantsByTool) {
      if (!toolName.startsWith('mcp_') || inspectedMcpTools.has(toolName)) continue;
      inspectMcpToolReference(toolName, {
        requireGrant: false,
        checkIrreversible: true,
      });
    }

    return flowName;
  }

  const targetName =
    target.kind === 'bot'
      ? inspectBot(target.id, { isChildOfFlow: false })
      : inspectFlow(target.id, 0, { isChildOfFlow: false });

  return {
    ready: blockers.length === 0,
    target,
    targetName,
    blockers,
  };
}

/**
 * Returns true when an executor (or its enclosing root Flow) has at least one
 * active, enabled recurring/one-shot schedule configured.
 */
export function hasEnabledScheduleForExecutor(store: Store, executor: ObjectRef, rootFlowId?: string): boolean {
  const rules = store.list<StoredScheduleLike>(STORE_TABLES.schedules);
  for (const rule of rules) {
    if (!rule || rule.deleted || rule.enabled !== true) continue;
    if (
      (rule.owner?.kind === executor.kind && rule.owner?.id === executor.id) ||
      (rule.mode === executor.kind && rule.targetId === executor.id)
    ) {
      return true;
    }
    if (
      rootFlowId &&
      ((rule.owner?.kind === 'flow' && rule.owner?.id === rootFlowId) ||
        (rule.mode === 'flow' && rule.targetId === rootFlowId))
    ) {
      return true;
    }
  }
  return false;
}
