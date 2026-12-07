import type { ToolApprovalTier } from '../../shared/host';
import { requiresConfirmationUnderTrusted, type TrustedSafetyFloorCategory } from '../policy/trusted-policy';
import type { ToolApprovalOptions, ToolExecutionContext } from './types';

export interface ToolApprovalPolicyInput {
  readonly approvalTier: ToolApprovalTier;
  readonly ctx: Pick<
    ToolExecutionContext,
    'trustedAutoApprove' | 'directApplyAllowed' | 'nonOwnerRun' | 'isGroupChannel'
  >;
  /**
   * When set, identifies a narrow safety-floor category that ALWAYS requires explicit
   * owner confirmation even when `trustedAutoApprove` is true.
   */
  readonly safetyFloorCategory?: TrustedSafetyFloorCategory;
  /**
   * True when an `L1_policy` tool satisfies policy-level auto-execution (for example,
   * an inside-workspace edit under `workspace_auto`, or a read-only trusted MCP tool).
   */
  readonly policyAllowsAuto?: boolean;
  /**
   * True when an `L2_confirm` control-plane mutation supports reversible direct-apply
   * with ControlActions Undo in `workspace_auto` / `trusted` owner 1:1 chats.
   */
  readonly allowDirectApplyWithUndo?: boolean;
  /**
   * True when the specific invocation is destructive regardless of its static tier
   * (for example, a dynamically inspected destructive MCP tool).
   */
  readonly destructive?: boolean;
}

export interface ToolApprovalDecision {
  readonly requiresApproval: boolean;
  readonly destructive: boolean;
  readonly riskLevel: 'low' | 'medium' | 'high';
  readonly sessionApprovalEligible: boolean;
  readonly safetyFloorCategory?: TrustedSafetyFloorCategory;
  readonly nonBypassableOnTrustedUpgrade?: boolean;
}

/**
 * Projects a `ToolApprovalDecision` into the core safety-floor and risk fields
 * expected by `approve()` so callers cannot accidentally omit non-bypassable markers.
 */
export function fromApprovalDecision(
  decision: ToolApprovalDecision,
): Pick<ToolApprovalOptions, 'destructive' | 'riskLevel' | 'safetyFloorCategory' | 'nonBypassableOnTrustedUpgrade'> {
  return {
    destructive: decision.destructive,
    riskLevel: decision.riskLevel,
    ...(decision.safetyFloorCategory ? { safetyFloorCategory: decision.safetyFloorCategory } : {}),
    ...(decision.nonBypassableOnTrustedUpgrade || decision.safetyFloorCategory
      ? { nonBypassableOnTrustedUpgrade: true }
      : {}),
  };
}

/**
 * Runtime approval policy middleware consuming `BuiltinToolSpec.approvalTier` alongside
 * `ToolExecutionContext` and `TRUSTED_SAFETY_FLOOR_CATEGORIES` as a single source of truth.
 */
export function evaluateToolApprovalPolicy(input: ToolApprovalPolicyInput): ToolApprovalDecision {
  const { approvalTier, ctx, safetyFloorCategory, policyAllowsAuto, allowDirectApplyWithUndo } = input;
  const destructive = input.destructive === true || approvalTier === 'L3_destructive';

  if (safetyFloorCategory && requiresConfirmationUnderTrusted(safetyFloorCategory)) {
    return {
      requiresApproval: true,
      destructive: true,
      riskLevel: 'high',
      sessionApprovalEligible: false,
      safetyFloorCategory,
      nonBypassableOnTrustedUpgrade: true,
    };
  }

  if (approvalTier === 'L0_auto') {
    return {
      requiresApproval: false,
      destructive: false,
      riskLevel: 'low',
      sessionApprovalEligible: false,
    };
  }

  if (ctx.nonOwnerRun || ctx.isGroupChannel) {
    return {
      requiresApproval: true,
      destructive,
      riskLevel: destructive || ctx.isGroupChannel ? 'high' : 'medium',
      sessionApprovalEligible: false,
    };
  }

  if (ctx.trustedAutoApprove) {
    if (destructive) {
      return {
        requiresApproval: true,
        destructive: true,
        riskLevel: 'high',
        sessionApprovalEligible: false,
      };
    }
    return {
      requiresApproval: false,
      destructive: false,
      riskLevel: 'medium',
      sessionApprovalEligible: false,
    };
  }

  if (approvalTier === 'L1_policy') {
    const allowed = policyAllowsAuto === true;
    return {
      requiresApproval: !allowed,
      destructive,
      riskLevel: destructive ? 'high' : 'medium',
      sessionApprovalEligible: !allowed && !destructive,
    };
  }

  if (approvalTier === 'L2_confirm' && allowDirectApplyWithUndo && ctx.directApplyAllowed) {
    return {
      requiresApproval: false,
      destructive: false,
      riskLevel: 'medium',
      sessionApprovalEligible: false,
    };
  }

  return {
    requiresApproval: true,
    destructive,
    riskLevel: destructive ? 'high' : 'medium',
    sessionApprovalEligible: !destructive,
  };
}

/**
 * Convenience wrapper around `evaluateToolApprovalPolicy` for domain tool handlers
 * that receive flat boolean flags rather than a full `ToolExecutionContext`.
 */
export function shouldRequireToolApproval(params: {
  approvalTier: ToolApprovalTier;
  trustedAutoApprove?: boolean;
  directApplyAllowed?: boolean;
  nonOwnerRun?: boolean;
  isGroupChannel?: boolean;
  safetyFloorCategory?: TrustedSafetyFloorCategory;
  policyAllowsAuto?: boolean;
  allowDirectApplyWithUndo?: boolean;
  destructive?: boolean;
}): boolean {
  return evaluateToolApprovalPolicy({
    approvalTier: params.approvalTier,
    ctx: {
      trustedAutoApprove: params.trustedAutoApprove === true,
      directApplyAllowed: params.directApplyAllowed === true,
      nonOwnerRun: params.nonOwnerRun === true,
      isGroupChannel: params.isGroupChannel === true,
    },
    safetyFloorCategory: params.safetyFloorCategory,
    policyAllowsAuto: params.policyAllowsAuto,
    allowDirectApplyWithUndo: params.allowDirectApplyWithUndo,
    destructive: params.destructive,
  }).requiresApproval;
}
