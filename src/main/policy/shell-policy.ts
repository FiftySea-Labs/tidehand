import type { ExecutorPermissionPolicy } from '../../shared/host';
import type { ShellRiskLevel } from './shell-guard/parser';

/**
 * Pure shell-permission policy helper shared across capabilities, approval
 * enforcement, and domain execution without coupling back into `domains/`.
 * Both BOTs and Flows use opt-out shell availability (`allowShell !== false`);
 * untrusted external imports and explicit user opt-outs persist `allowShell: false`.
 */
export function isShellAllowed(_kind: 'bot' | 'flow', entity?: { allowShell?: boolean }): boolean {
  return entity?.allowShell !== false;
}

export interface SandboxedWorkspaceShellAutoCheck {
  readonly permissionPolicy: ExecutorPermissionPolicy;
  readonly nonOwnerRun: boolean;
  readonly isGroupChannel: boolean;
  readonly isNativeGroupChat: boolean;
  /** True ONLY when the native group chat is verified owner-exclusive (unshared & uncontaminated). */
  readonly privateOwnerGroup?: boolean;
  readonly planMode?: boolean;
  /** True ONLY when an OS-level offline workspace sandbox is verifiably active. */
  readonly osOfflineSandboxActive: boolean;
  readonly allowNetwork: boolean;
  readonly hasVaultEnv: boolean;
  readonly assessmentRisk: ShellRiskLevel;
  readonly touchesOutsideWorkspace: boolean;
  readonly touchesSensitiveTarget: boolean;
  readonly hasNetworkIntent: boolean;
}

/**
 * Single source of truth for whether a shell command under `workspace_auto` can
 * execute without interactive approval because it is confined inside a verified
 * OS-level offline workspace sandbox and passes all static safety checks.
 */
export function canAutoAllowSandboxedWorkspaceShell(p: SandboxedWorkspaceShellAutoCheck): boolean {
  if (p.permissionPolicy !== 'workspace_auto') return false;
  if (p.nonOwnerRun || p.isGroupChannel || (p.isNativeGroupChat && p.privateOwnerGroup !== true) || p.planMode) {
    return false;
  }
  if (!p.osOfflineSandboxActive) return false;
  if (p.allowNetwork || p.hasVaultEnv) return false;
  if (p.touchesOutsideWorkspace || p.touchesSensitiveTarget) return false;
  if (p.hasNetworkIntent) return false;
  return p.assessmentRisk === 'safe_readonly' || p.assessmentRisk === 'workspace_write';
}
