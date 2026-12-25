import type { Data, Execution, ExecutorPermissionPolicy, ObjectRef, Run } from '../../shared/host';
import type { TrustedSafetyFloorCategory } from '../policy/trusted-policy';
import type { WorkspacePolicyInfo } from '../policy/workspace-scope';
import type { PrincipalAclPolicy } from '../remote/acl';

export type ResolvedWorkspace = WorkspacePolicyInfo;

export interface ToolApprovalOptions {
  sensitiveReason?: string;
  redactText?: boolean;
  destinationOverride?: string;
  approvalType?: string;
  destructive?: boolean;
  riskLevel?: 'low' | 'medium' | 'high';
  safetyFloorCategory?: TrustedSafetyFloorCategory;
  nonBypassableOnTrustedUpgrade?: boolean;
  sessionScopeKey?: string;
  sessionScopeLabel?: string;
  /** Prevents persisting or matching `approval_rules` rows when trust is managed by a dedicated store. */
  disableRulePersistence?: boolean;
  extraDetails?: Data;
  presenterRawInput?: Data;
  onApproved?: (response: Data) => void;
}

export type ApproveToolFn = (
  execution: Execution,
  name: string,
  input: Data,
  target?: ObjectRef,
  options?: ToolApprovalOptions,
) => Promise<void>;

/**
 * Per-call resolved execution context computed once at the entry of tool execution
 * so domain handlers never recompute principal ACL, workspace policy, or trusted
 * owner bypass flags repeatedly.
 */
export interface ToolExecutionContext {
  readonly run: Run;
  readonly principalPolicy?: PrincipalAclPolicy;
  readonly nonOwnerRun: boolean;
  readonly isGroupChannel: boolean;
  readonly isNativeGroupChat: boolean;
  readonly privateOwnerGroup?: boolean;
  readonly isReadOnlyHeartbeat: boolean;
  readonly allowHostMcpAndCua: boolean;
  readonly workspace: ResolvedWorkspace;
  readonly permissionPolicy: ExecutorPermissionPolicy;
  readonly trustedAutoApprove: boolean;
  readonly directApplyAllowed: boolean;
}

export type ToolStepLabelFormatter = (input: Data) => string;
