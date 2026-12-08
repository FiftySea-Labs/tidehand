import {
  HostError,
  type Data,
  type Execution,
  type ExecutorPermissionPolicy,
  type Item,
  type Store,
} from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { digest } from '../common';
import type { ControlActions } from '../control-actions';
import { DELEGATE_TO_BOT_SPEC, type createCalls } from '../object-calls';
import type { createSkills } from '../skills';
import { hasFlowExternalDirectoryBinding } from '../../policy/flow-directory-scope';
import { inspectFlowStaticDelegationRisk } from '../../policy/schedule-readiness';
import { evaluateToolApprovalPolicy } from '../../tools/approval-middleware';
import type { ApproveToolFn, ToolExecutionContext } from '../../tools/types';
import { isNonOwnerChannelOrigin } from '../trusted-policy';

export async function executeCrossObjectTool(params: {
  store: Store;
  calls: ReturnType<typeof createCalls>;
  execution: Execution;
  ctx: ToolExecutionContext;
  key: string;
  name: string;
  input: Data;
  intent: () => void;
  approve: ApproveToolFn;
  skills?: ReturnType<typeof createSkills>;
  controlActions?: ControlActions;
}): Promise<unknown> {
  const { store, calls, execution, ctx, key, name, input, intent, approve, skills, controlActions } = params;
  if ((ctx.nonOwnerRun || ctx.isGroupChannel) && name === 'create_flow') {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
  }
  if (
    (ctx.isGroupChannel || isNonOwnerChannelOrigin(execution.run.request.origin)) &&
    (name === DELEGATE_TO_BOT_SPEC.name || name === 'invoke_bot' || name === 'invoke_flow')
  ) {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
  }
  const child = calls.target(execution, name, input);
  if (child) calls.lineage(execution, child);
  const createFlowDef =
    name === 'create_flow' && input.definition && typeof input.definition === 'object'
      ? (input.definition as Data)
      : undefined;
  const callerBotRecord =
    name === 'create_flow' && execution.run.request.executor.kind === 'bot'
      ? store.get<
          Item & {
            workspacePath?: string;
            permissionPolicy?: ExecutorPermissionPolicy;
            allowShell?: boolean;
          }
        >(STORE_TABLES.bots, execution.run.request.executor.id)
      : undefined;
  const callerWorkspace =
    typeof callerBotRecord?.workspacePath === 'string' && callerBotRecord.workspacePath.trim()
      ? callerBotRecord.workspacePath.trim()
      : undefined;
  const createFlowWorkspaceWidened = hasFlowExternalDirectoryBinding(createFlowDef, callerWorkspace);
  const staticDelegationRisk =
    name === 'create_flow'
      ? inspectFlowStaticDelegationRisk(store, createFlowDef, callerBotRecord)
      : { hasCrossObjectBinding: false, escalatesPrivilege: false };
  const createFlowHighRisk =
    name === 'create_flow' &&
    (createFlowDef?.permissionPolicy === 'trusted' ||
      createFlowDef?.allowShell === true ||
      createFlowDef?.allowWorkspaceWrite === true ||
      createFlowWorkspaceWidened ||
      staticDelegationRisk.escalatesPrivilege);
  const declaredPinnedFlowStep =
    typeof calls.isPinnedFlowStepTarget === 'function'
      ? calls.isPinnedFlowStepTarget(execution, name, input, child)
      : false;
  const crossDecision = evaluateToolApprovalPolicy({
    approvalTier: createFlowHighRisk ? 'L3_destructive' : declaredPinnedFlowStep ? 'L1_policy' : 'L2_confirm',
    ctx,
    destructive: createFlowHighRisk,
    policyAllowsAuto: declaredPinnedFlowStep && ctx.permissionPolicy === 'workspace_auto',
    allowDirectApplyWithUndo:
      name === 'create_flow' && !createFlowHighRisk && !staticDelegationRisk.hasCrossObjectBinding,
    ...(createFlowHighRisk ? { safetyFloorCategory: 'privilege_escalation' as const } : {}),
  });
  const directApplyCreateFlow = name === 'create_flow' && !crossDecision.requiresApproval;
  if (crossDecision.requiresApproval) {
    const subject = child ? store.get(child.kind === 'bot' ? 'bots' : 'flows', child.id) : undefined;
    const subjectName = typeof subject?.name === 'string' ? subject.name : child?.id;
    await approve(execution, name, input, child, {
      riskLevel: createFlowHighRisk ? 'high' : 'medium',
      ...(createFlowHighRisk
        ? {
            sensitiveReason: 'FLOW_CREATE_HIGH_PRIVILEGE',
            destructive: true,
            safetyFloorCategory: 'privilege_escalation' as const,
            nonBypassableOnTrustedUpgrade: true,
          }
        : {}),
      ...(child
        ? {
            sessionScopeKey: `object_call:${child.kind}:${child.id}`,
            sessionScopeLabel: `${name === 'invoke_bot' || name === DELEGATE_TO_BOT_SPEC.name ? 'Call BOT' : 'Run Flow'} · ${subjectName}`,
          }
        : {}),
    });
  }
  const current = calls.target(execution, name, input);
  if (digest(current) !== digest(child)) throw new HostError('TOOL_TARGET_CHANGED');
  intent();
  if (child) {
    const invoked = await calls.invoke(execution, key, child, input);
    if (name === DELEGATE_TO_BOT_SPEC.name) {
      const botRow = store.get<Item & { name?: string }>('bots', child.id);
      return {
        ...invoked,
        botId: child.id,
        botName: typeof botRow?.name === 'string' ? botRow.name : child.id,
      };
    }
    return invoked;
  }
  const created = calls.create(execution, key, input);
  const boundSkillIds: string[] = [];
  if (skills && Array.isArray(input.skillIds)) {
    for (const rawSkillId of new Set(
      input.skillIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim()),
    )) {
      await skills.handlers['skills.bind']({
        skillId: rawSkillId,
        executor: { kind: 'flow', id: created.flowId },
        required: false,
      });
      boundSkillIds.push(rawSkillId);
    }
  }
  const createdFlow = store.get<Item & { name?: string; version?: number }>('flows', created.flowId);
  const flowName = typeof createdFlow?.name === 'string' ? createdFlow.name : created.flowId;
  const finalVersion = typeof createdFlow?.version === 'number' ? createdFlow.version : created.version;
  const controlAction = controlActions?.record({
    runId: execution.run.id,
    botId: execution.run.request.executor.id,
    sessionId:
      typeof execution.run.request.target.sessionId === 'string' ? execution.run.request.target.sessionId : undefined,
    kind: 'create_flow',
    targetId: created.flowId,
    targetName: flowName,
    summary: `Created Flow "${flowName}"`,
    targetRoute: `flows/${created.flowId}`,
    afterVersion: finalVersion,
  });
  return {
    ...created,
    version: finalVersion,
    ...(boundSkillIds.length > 0 ? { skillIds: boundSkillIds } : {}),
    ...(controlAction ? { controlActionId: controlAction.id } : {}),
    ...(directApplyCreateFlow ? { directApplied: true } : {}),
  };
}
