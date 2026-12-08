import type { Data, ExecutorPermissionPolicy, Item, ObjectRef, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { hasFlowExternalDirectoryBinding } from './flow-directory-scope';
import { isWithinWorkspace, resolveRealOrParent } from './sensitive-paths';
import { permissionPolicyRank } from './trusted-policy';

export type ScheduleReadinessBlockerCode =
  | 'EXECUTOR_ASK_POLICY'
  | 'BOT_NOT_TRUSTED_FOR_SCHEDULE'
  | 'FLOW_NOT_TRUSTED_FOR_SCHEDULE'
  | 'FLOW_UNPINNED_DELEGATION_STEP'
  | 'FLOW_CHILD_BOT_NOT_TRUSTED'
  | 'FLOW_CHILD_FLOW_NOT_TRUSTED';

export interface ScheduleReadinessBlocker {
  code: ScheduleReadinessBlockerCode;
  severity: 'blocking' | 'warning';
  executor: ObjectRef;
  executorName: string;
  currentPolicy: ExecutorPermissionPolicy;
  canUpgradeToTrusted: boolean;
  stepId?: string;
  stepTitle?: string;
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

const MAX_FLOW_TRAVERSAL_DEPTH = 4;

/**
 * Matches runtime default policy resolution (`workspace-scope.ts` / `approval-service.ts`):
 * legacy Flows missing `permissionPolicy` default to `'ask'`, while BOTs default to `'workspace_auto'`.
 */
function normalizePolicy(kind: 'bot' | 'flow', policy: unknown): ExecutorPermissionPolicy {
  if (policy === 'ask' || policy === 'workspace_auto' || policy === 'trusted') return policy;
  return kind === 'flow' ? 'ask' : 'workspace_auto';
}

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
  const callerPolicy = normalizePolicy('bot', callerBot?.permissionPolicy);
  const callerRank = permissionPolicyRank(callerPolicy, 'bot');
  const callerAllowShell = callerBot?.allowShell === true;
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
    const targetPolicy = normalizePolicy('bot', targetBot.permissionPolicy);
    const targetRank = permissionPolicyRank(targetPolicy, 'bot');
    if (
      targetRank > callerRank ||
      (targetPolicy === 'trusted' && callerPolicy !== 'trusted') ||
      (targetBot.allowShell === true && !callerAllowShell) ||
      (isOtherBot && differsFromCallerWorkspace(targetBot.workspacePath, callerWorkspace))
    ) {
      escalatesPrivilege = true;
    }
  }

  function inspectSteps(rawSteps: unknown, depth: number) {
    if (!Array.isArray(rawSteps) || depth > MAX_FLOW_TRAVERSAL_DEPTH) return;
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
          const subPolicy = normalizePolicy('flow', subFlow.permissionPolicy);
          const subRank = permissionPolicyRank(subPolicy, 'flow');
          if (
            subRank > callerRank ||
            (subPolicy === 'trusted' && callerPolicy !== 'trusted') ||
            (subFlow.allowShell === true && !callerAllowShell) ||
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

  function pushBlocker(blocker: ScheduleReadinessBlocker) {
    const key =
      blocker.code === 'FLOW_UNPINNED_DELEGATION_STEP'
        ? `${blocker.executor.kind}:${blocker.executor.id}:${blocker.code}:${blocker.stepId ?? ''}`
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

  function inspectBot(botId: string, context: { isChildOfFlow: boolean; stepId?: string; stepTitle?: string }): string {
    const bot = store.get<StoredBotLike>(STORE_TABLES.bots, botId);
    const botName = readEntityName(bot, botId);
    if (!bot || bot.archived) return botName;
    const policy = normalizePolicy('bot', bot.permissionPolicy);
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
    context: { isChildOfFlow: boolean; stepId?: string; stepTitle?: string },
  ): string {
    const flow = store.get<StoredFlowLike>(STORE_TABLES.flows, flowId);
    const flowName = readEntityName(flow, flowId);
    if (!flow || flow.archived) return flowName;
    if (visitedFlows.has(flow.id) || depth > MAX_FLOW_TRAVERSAL_DEPTH) return flowName;
    visitedFlows.add(flow.id);

    const policy = normalizePolicy('flow', flow.permissionPolicy);
    const steps = Array.isArray(flow.steps) ? flow.steps : [];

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
      // warn on the Flow itself only when it declares tool steps, shell access, or unpinned delegations.
      const hasDirectToolOrShell = flow.allowShell === true || steps.some((step) => step && step.kind === 'tool');
      if (hasDirectToolOrShell) {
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

    for (const step of steps) {
      if (!step || typeof step !== 'object') continue;
      const stepId = typeof step.id === 'string' ? step.id : undefined;
      const stepTitle = typeof step.title === 'string' && step.title.trim() ? step.title.trim() : stepId;

      if (step.kind === 'object_call') {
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
          inspectBot(targetBotId, { isChildOfFlow: true, stepId, stepTitle });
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
          inspectFlow(targetFlowId, depth + 1, { isChildOfFlow: true, stepId, stepTitle });
        }
      }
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
