import { HostError, type Data } from '../../shared/host';
import type { ToolExecutionProfile } from './execution-profile';
import { record, str } from './types';

const RESTRICTED_PROFILE = 'tidehand-restricted';
const WORKSPACE_PROFILE = 'tidehand-workspace';
const PLAN_READONLY_PROFILE = 'tidehand-plan-readonly';

export function codexThreadPermissions(cwd: string, executionProfile?: ToolExecutionProfile) {
  if (
    !executionProfile ||
    executionProfile.mode === 'host_controlled_strict' ||
    !executionProfile.allowNativeFileTools
  ) {
    return {
      approvalPolicy: 'never',
      permissions: RESTRICTED_PROFILE,
      config: {
        default_permissions: RESTRICTED_PROFILE,
        ['permissions.' + RESTRICTED_PROFILE]: {
          filesystem: { ':root': 'deny', [cwd]: 'read' },
          network: { enabled: false },
        },
      },
    };
  }

  const readOnly = executionProfile.planMode === true;
  const profileId = readOnly ? PLAN_READONLY_PROFILE : WORKSPACE_PROFILE;
  return {
    approvalPolicy: 'on-request',
    sandbox: readOnly ? 'read-only' : 'workspace-write',
    sandboxPolicy: readOnly
      ? { type: 'readOnly' }
      : {
          type: 'workspaceWrite',
          writableRoots: [cwd],
          networkAccess: executionProfile.allowNativeWeb === true,
        },
    permissions: profileId,
    config: {
      default_permissions: profileId,
      ['permissions.' + profileId]: {
        filesystem: { ':root': 'deny', [cwd]: readOnly ? 'read' : 'write' },
        network: { enabled: executionProfile.allowNativeWeb === true },
      },
    },
  };
}

export function assertCodexThreadPermissions(response: Data, executionProfile?: ToolExecutionProfile) {
  if (
    !executionProfile ||
    executionProfile.mode === 'host_controlled_strict' ||
    !executionProfile.allowNativeFileTools
  ) {
    if (
      record(response.activePermissionProfile).id !== RESTRICTED_PROFILE ||
      (Array.isArray(response.instructionSources) && response.instructionSources.length > 0)
    ) {
      throw new HostError('MODEL_SESSION_ISOLATION_UNVERIFIED');
    }
    return;
  }

  const readOnly = executionProfile.planMode === true;
  const expectedProfile = readOnly ? PLAN_READONLY_PROFILE : WORKSPACE_PROFILE;
  const expectedSandbox = readOnly ? 'read-only' : 'workspace-write';
  const activeProfileId = str(record(response.activePermissionProfile).id);
  const activeSandbox = str(response.sandbox);

  if (activeProfileId && activeProfileId !== expectedProfile) {
    throw new HostError('MODEL_SESSION_ISOLATION_UNVERIFIED');
  }
  if (!activeProfileId && activeSandbox !== expectedSandbox) {
    throw new HostError('MODEL_SESSION_ISOLATION_UNVERIFIED');
  }
  if (Array.isArray(response.instructionSources) && response.instructionSources.length > 0) {
    throw new HostError('MODEL_SESSION_ISOLATION_UNVERIFIED');
  }
}
