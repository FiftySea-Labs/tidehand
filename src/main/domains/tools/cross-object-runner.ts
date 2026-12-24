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
import type { Attachments } from '../attachments';
import type { ControlActions } from '../control-actions';
import { validateOutboundHandoffFiles, type ValidatedHandoffFile } from '../delegation-artifacts';
import { DELEGATE_TO_BOT_SPEC, type createCalls } from '../object-calls';
import type { createSkills } from '../skills';
import type { ReadGrantRow } from '../workspace/path-policy';
import { hasFlowExternalDirectoryBinding } from '../../policy/flow-directory-scope';
import { detectPinnedStepPrivilegeDrift, inspectFlowStaticDelegationRisk } from '../../policy/schedule-readiness';
import { isShellAllowed } from '../../policy/shell-policy';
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
  attachments?: Attachments;
  activeGrants?: readonly ReadGrantRow[];
  dataRoot?: string;
}): Promise<unknown> {
  const {
    store,
    calls,
    execution,
    ctx,
    key,
    name,
    input,
    intent,
    approve,
    skills,
    controlActions,
    attachments,
    activeGrants,
    dataRoot,
  } = params;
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
  const rawAttachmentPaths =
    name === DELEGATE_TO_BOT_SPEC.name && Array.isArray(input.attachmentPaths)
      ? (input.attachmentPaths as string[])
      : [];
  if (rawAttachmentPaths.length > 0 && !attachments) {
    throw new HostError('TOOL_NOT_AVAILABLE', {
      toolName: name,
      reason: 'Attachment storage is unavailable for cross-BOT file handoff.',
    });
  }
  const validatedHandoffFiles: ValidatedHandoffFile[] =
    rawAttachmentPaths.length > 0
      ? await validateOutboundHandoffFiles({
          store,
          execution,
          activeGrants: activeGrants ?? [],
          attachmentPaths: rawAttachmentPaths,
          principalPolicy: ctx.principalPolicy,
          dataRoot,
        })
      : [];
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
  const callerHasShell = isShellAllowed('bot', callerBotRecord);
  const createFlowHasShell = isShellAllowed('flow', createFlowDef);
  const createFlowHighRisk =
    name === 'create_flow' &&
    (createFlowDef?.permissionPolicy === 'trusted' ||
      (createFlowHasShell && !callerHasShell) ||
      createFlowDef?.allowWorkspaceWrite === true ||
      createFlowWorkspaceWidened ||
      staticDelegationRisk.escalatesPrivilege);
  const declaredPinnedFlowStep =
    typeof calls.isPinnedFlowStepTarget === 'function'
      ? calls.isPinnedFlowStepTarget(execution, name, input, child)
      : false;
  let childPrivilegeDrift = false;
  if (declaredPinnedFlowStep && execution.run.request.executor.kind === 'flow') {
    const parentFlow = store.get<Item & { permissionPolicy?: ExecutorPermissionPolicy; steps?: Data[] }>(
      STORE_TABLES.flows,
      execution.run.request.executor.id,
    );
    const stepId = typeof input.stepId === 'string' ? input.stepId.trim() : '';
    const matchedStep = Array.isArray(parentFlow?.steps)
      ? parentFlow.steps.find((s) => s && typeof s === 'object' && (s as Data).id === stepId)
      : undefined;
    if (parentFlow && matchedStep && typeof matchedStep === 'object') {
      childPrivilegeDrift = detectPinnedStepPrivilegeDrift(store, parentFlow, matchedStep as Data).drifted;
    }
  }
  const crossDecision = evaluateToolApprovalPolicy({
    approvalTier:
      createFlowHighRisk || childPrivilegeDrift
        ? 'L3_destructive'
        : declaredPinnedFlowStep
          ? 'L1_policy'
          : 'L2_confirm',
    ctx,
    destructive: createFlowHighRisk || childPrivilegeDrift,
    policyAllowsAuto: declaredPinnedFlowStep && !childPrivilegeDrift && ctx.permissionPolicy === 'workspace_auto',
    allowDirectApplyWithUndo:
      name === 'create_flow' && !createFlowHighRisk && !staticDelegationRisk.hasCrossObjectBinding,
    ...(createFlowHighRisk || childPrivilegeDrift ? { safetyFloorCategory: 'privilege_escalation' as const } : {}),
  });
  const directApplyCreateFlow = name === 'create_flow' && !crossDecision.requiresApproval;
  if (crossDecision.requiresApproval) {
    const subject = child ? store.get(child.kind === 'bot' ? 'bots' : 'flows', child.id) : undefined;
    const subjectName = typeof subject?.name === 'string' ? subject.name : child?.id;
    const approvalPayload: Data =
      validatedHandoffFiles.length > 0
        ? {
            ...input,
            attachments: validatedHandoffFiles.map((f) => ({ name: f.name, bytes: f.bytes })),
            attachmentCount: validatedHandoffFiles.length,
          }
        : input;
    await approve(execution, name, approvalPayload, child, {
      riskLevel: createFlowHighRisk || childPrivilegeDrift ? 'high' : 'medium',
      ...(createFlowHighRisk
        ? {
            sensitiveReason: 'FLOW_CREATE_HIGH_PRIVILEGE',
            destructive: true,
            safetyFloorCategory: 'privilege_escalation' as const,
            nonBypassableOnTrustedUpgrade: true,
          }
        : childPrivilegeDrift
          ? {
              sensitiveReason: 'FLOW_CHILD_PRIVILEGE_DRIFT',
              destructive: true,
              safetyFloorCategory: 'privilege_escalation' as const,
              nonBypassableOnTrustedUpgrade: true,
            }
          : {}),
      ...(child && !childPrivilegeDrift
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
    const invoked = await calls.invoke(execution, key, child, input, {
      ...(validatedHandoffFiles.length > 0 ? { validatedHandoffFiles } : {}),
      ...(attachments ? { attachments } : {}),
    });
    if (name === DELEGATE_TO_BOT_SPEC.name) {
      const botRow = store.get<Item & { name?: string }>(STORE_TABLES.bots, child.id);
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
  const createdFlow = store.get<Item & { name?: string; version?: number }>(STORE_TABLES.flows, created.flowId);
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
