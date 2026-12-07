import type { Run, ToolApprovalTier } from '../../../shared/host';
import { isExternalGroupChannel, type TrustedSafetyFloorCategory } from '../../policy/trusted-policy';
import { evaluateToolApprovalPolicy, shouldRequireToolApproval } from '../../tools/approval-middleware';

export const SHALLOW_SELF_PROFILE_FIELDS = new Set<string>([
  'name',
  'summary',
  'avatar',
  'avatarImagePath',
  'avatarColor',
  'starterPrompts',
]);

// Non-widening self-tuning fields that can direct-apply with one-click Undo under
// `workspace_auto` and `trusted` (matching the former `app_settings_update(section="bot")` tier).
export const SELF_DIRECT_TUNING_FIELDS = new Set<string>([
  ...SHALLOW_SELF_PROFILE_FIELDS,
  'permissionPolicy',
  'allowShell',
  'autoCompactThreshold',
  'memoryReviewEnabled',
  'memoryReviewCadence',
]);

export interface BotUpdateApprovalPlan {
  canAutoApply: boolean;
  isShallowSelfProfileUpdate: boolean;
  isSelfDirectTuningUpdate: boolean;
  safetyFloorCategory?: TrustedSafetyFloorCategory;
  sensitiveReason: string;
  riskLevel: 'low' | 'medium' | 'high';
}

export function resolveBotUpdateApprovalPlan(params: {
  run: Run;
  targetBotId: string;
  callerBotId: string;
  changedFields: readonly string[];
  hasRoleChange: boolean;
  hasAgentsMdChange: boolean;
  permissionWidened: boolean;
  approvalTier: ToolApprovalTier;
  trustedAutoApprove?: boolean;
  directApplyAllowed: boolean;
  nonOwnerRun: boolean;
}): BotUpdateApprovalPlan {
  const {
    run,
    targetBotId,
    callerBotId,
    changedFields,
    hasRoleChange,
    hasAgentsMdChange,
    permissionWidened,
    approvalTier,
    trustedAutoApprove,
    directApplyAllowed,
    nonOwnerRun,
  } = params;

  const isCrossBotEdit = targetBotId !== callerBotId;
  const isSelfRoleOrAgentsEdit = targetBotId === callerBotId && (hasRoleChange || hasAgentsMdChange);
  const hitsRoleOrCrossBotFloor = isCrossBotEdit || isSelfRoleOrAgentsEdit;
  const safetyFloorCategory: TrustedSafetyFloorCategory | undefined = permissionWidened
    ? 'privilege_escalation'
    : hitsRoleOrCrossBotFloor
      ? 'cross_bot_or_self_role_edit'
      : undefined;

  const isShallowSelfProfileUpdate =
    targetBotId === callerBotId && changedFields.every((field) => SHALLOW_SELF_PROFILE_FIELDS.has(field));
  const isSelfDirectTuningUpdate =
    targetBotId === callerBotId && changedFields.every((field) => SELF_DIRECT_TUNING_FIELDS.has(field));
  const isTrustedSelfModelSwitch =
    targetBotId === callerBotId &&
    changedFields.every((field) => field === 'selection' || SELF_DIRECT_TUNING_FIELDS.has(field)) &&
    !shouldRequireToolApproval({
      approvalTier,
      trustedAutoApprove,
    });

  const decision = evaluateToolApprovalPolicy({
    approvalTier,
    ctx: {
      trustedAutoApprove: trustedAutoApprove === true,
      directApplyAllowed,
      nonOwnerRun,
      isGroupChannel: isExternalGroupChannel(run),
    },
    safetyFloorCategory,
    destructive: permissionWidened,
    allowDirectApplyWithUndo: !permissionWidened && !hitsRoleOrCrossBotFloor && isSelfDirectTuningUpdate,
  });

  const canAutoApply =
    !safetyFloorCategory &&
    !permissionWidened &&
    ((isSelfDirectTuningUpdate && directApplyAllowed) || isTrustedSelfModelSwitch) &&
    !decision.requiresApproval;

  const sensitiveReason = permissionWidened
    ? 'BOT_PERMISSION_WIDEN_CONFIRMATION'
    : hitsRoleOrCrossBotFloor
      ? 'BOT_CROSS_OR_ROLE_EDIT_CONFIRMATION'
      : 'BOT_UPDATE_CONFIRMATION';

  return {
    canAutoApply,
    isShallowSelfProfileUpdate,
    isSelfDirectTuningUpdate,
    safetyFloorCategory,
    sensitiveReason,
    riskLevel: safetyFloorCategory ? 'high' : isSelfDirectTuningUpdate ? 'low' : 'medium',
  };
}
