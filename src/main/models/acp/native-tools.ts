import { join } from 'node:path';
import type { ToolExecutionProfile } from '../execution-profile';

export type AcpNativeWorkspaceMode = {
  /** True when the run may use controlled native CLI workspace file/shell tools under `executionProfile`. */
  readonly enabled: boolean;
  readonly workspacePath?: string;
  readonly allowWrites: boolean;
  readonly allowShell: boolean;
  readonly planMode: boolean;
};

/**
 * Resolves whether an ACP harness run should operate in controlled native workspace
 * mode (`native_owner` / `native_confined_workspace`) or remain isolated in
 * `host_controlled_strict` mode (non-owner, group chats, internal meta runs, or
 * workspace-less runs).
 */
export function resolveAcpNativeWorkspaceMode(executionProfile?: ToolExecutionProfile): AcpNativeWorkspaceMode {
  const workspacePath = executionProfile?.workspacePath?.trim();
  const enabled = Boolean(
    executionProfile &&
      executionProfile.mode !== 'host_controlled_strict' &&
      !executionProfile.nonOwner &&
      executionProfile.allowNativeFileTools &&
      workspacePath,
  );
  if (!enabled || !executionProfile || !workspacePath) {
    return {
      enabled: false,
      allowWrites: false,
      allowShell: false,
      planMode: executionProfile?.planMode === true,
    };
  }
  return {
    enabled: true,
    workspacePath,
    allowWrites: !executionProfile.planMode && executionProfile.allowNativeFileWrites !== false,
    allowShell: !executionProfile.planMode && executionProfile.allowNativeShell === true,
    planMode: executionProfile.planMode === true,
  };
}

/**
 * Resolves the working directory for an ACP subprocess: binds the executor's
 * workspace path when controlled native CLI tools are active, otherwise keeps
 * the subprocess inside its isolated ephemeral `work` directory.
 */
export function resolveAcpSessionCwd(
  tempDir: string,
  executionProfile?: ToolExecutionProfile,
  supportsNativeCliTools = false,
): string {
  if (supportsNativeCliTools) {
    const mode = resolveAcpNativeWorkspaceMode(executionProfile);
    if (mode.enabled && mode.workspacePath) {
      return mode.workspacePath;
    }
  }
  return join(tempDir, 'work');
}

/**
 * Maps TideHand's execution profile onto an ACP `mode` config option value.
 * Never selects `auto` or `accept-edits` so the ACP runtime continues to route
 * writes, commands, and outside-workspace reads through `session/request_permission`.
 */
export function resolveAcpDesiredSessionMode(executionProfile?: ToolExecutionProfile): 'plan' | 'default' {
  return executionProfile?.planMode === true ? 'plan' : 'default';
}

/**
 * Builds a deterministic warm-pool key segment capturing native/strict isolation,
 * Plan Mode, write/shell permissions, and permission policy so warm ACP sessions
 * are never reused across mismatched security boundaries or working directories.
 */
export function acpNativeModePoolSuffix(
  executionProfile?: ToolExecutionProfile,
  supportsNativeCliTools = false,
): string {
  if (!supportsNativeCliTools) return 'strict';
  const mode = resolveAcpNativeWorkspaceMode(executionProfile);
  if (!mode.enabled) {
    return mode.planMode ? 'strict:plan' : 'strict:exec';
  }
  const policy = executionProfile?.permissionPolicy ?? 'workspace_auto';
  return `native:${mode.planMode ? 'plan' : 'exec'}:${mode.allowWrites ? 'rw' : 'ro'}:${mode.allowShell ? 'sh' : 'nosh'}:${policy}`;
}
