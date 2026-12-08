import type { ExecutorPermissionPolicy, Item, ObjectRef, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';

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

interface StoredBotLike extends Item {
  name?: string;
  archived?: boolean;
  permissionPolicy?: ExecutorPermissionPolicy;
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

function normalizePolicy(policy: unknown): ExecutorPermissionPolicy {
  if (policy === 'ask' || policy === 'workspace_auto' || policy === 'trusted') return policy;
  return 'workspace_auto';
}

function readEntityName(entity: { id: string; name?: string } | undefined, fallbackId: string): string {
  const trimmed = typeof entity?.name === 'string' ? entity.name.trim() : '';
  return trimmed || fallbackId;
}

/**
 * Evaluates whether a BOT or Flow is ready for unattended scheduled execution
 * without hitting implicit `TOOL_APPROVAL_UNATTENDED_BLOCKED` gates.
 *
 * Pure, read-only, and cycle-guarded across nested `flow_call` steps.
 */
export function evaluateScheduleReadiness(store: Store, target: ObjectRef): ScheduleReadinessReport {
  const blockers: ScheduleReadinessBlocker[] = [];
  const seenBlockers = new Set<string>();
  const visitedFlows = new Set<string>();

  function pushBlocker(blocker: ScheduleReadinessBlocker) {
    const key = `${blocker.executor.kind}:${blocker.executor.id}:${blocker.code}:${blocker.stepId ?? ''}`;
    if (seenBlockers.has(key)) return;
    seenBlockers.add(key);
    blockers.push(blocker);
  }

  function inspectBot(botId: string, context: { isChildOfFlow: boolean; stepId?: string; stepTitle?: string }): string {
    const bot = store.get<StoredBotLike>(STORE_TABLES.bots, botId);
    const botName = readEntityName(bot, botId);
    if (!bot || bot.archived) return botName;
    const policy = normalizePolicy(bot.permissionPolicy);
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

    const policy = normalizePolicy(flow.permissionPolicy);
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
