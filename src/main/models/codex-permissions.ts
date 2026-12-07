import { accessSync, constants } from 'node:fs';
import { isAbsolute } from 'node:path';
import { HostError, type Data } from '../../shared/host';
import { isSensitivePath } from '../policy/sensitive-paths';
import type { ToolExecutionProfile } from './execution-profile';
import { record, str } from './types';

const RESTRICTED_PROFILE = 'tidehand-restricted';
const WORKSPACE_PROFILE = 'tidehand-workspace';
const PLAN_READONLY_PROFILE = 'tidehand-plan-readonly';

function isTrustedFullAccessProfile(executionProfile?: ToolExecutionProfile): boolean {
  return Boolean(
    executionProfile &&
      executionProfile.mode === 'native_owner' &&
      !executionProfile.nonOwner &&
      executionProfile.permissionPolicy === 'trusted' &&
      executionProfile.allowNativeShell &&
      !executionProfile.planMode,
  );
}

export interface CodexPermissionPlatformOptions {
  platform?: NodeJS.Platform;
  isWritableDir?: (dir: string) => boolean;
}

function defaultIsWritableDir(dir: string): boolean {
  try {
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Filters candidate writable roots for the Codex sandbox. On Linux, directories
 * failing `W_OK` pre-check are omitted so Landlock / read-only bind mounts do
 * not cause Codex thread startup to fail.
 */
export function filterCodexWritableRoots(roots: readonly string[], options?: CodexPermissionPlatformOptions): string[] {
  const platform = options?.platform ?? process.platform;
  const checkWritable = options?.isWritableDir ?? defaultIsWritableDir;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of roots) {
    const dir = raw.trim();
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    if (platform === 'linux' && !checkWritable(dir)) {
      continue;
    }
    out.push(dir);
  }
  return out;
}

export function codexThreadPermissions(
  cwd: string,
  executionProfile?: ToolExecutionProfile,
  platformOptions?: CodexPermissionPlatformOptions,
) {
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

  if (isTrustedFullAccessProfile(executionProfile)) {
    return {
      // Intentionally pair `danger-full-access` with `approvalPolicy: 'untrusted'` in Trusted
      // mode: every mutating, destructive, or external write command routes through host
      // `requestApproval` -> `evaluateNativeToolDecision` (enforcing the host safety floor),
      // while read-only commands execute directly without approval prompts to preserve
      // cross-directory developer ergonomics. Callers that need strict host-wide read
      // confinement should use `workspace_auto` (`workspace-write` sandbox) instead.
      approvalPolicy: 'untrusted',
      sandbox: 'danger-full-access',
      sandboxPolicy: { type: 'dangerFullAccess' },
    };
  }

  const readOnly = executionProfile.planMode === true;
  const profileId = readOnly ? PLAN_READONLY_PROFILE : WORKSPACE_PROFILE;
  const filesystem: Record<string, 'deny' | 'read' | 'write'> = { ':root': 'deny' };

  for (const rawDir of executionProfile.readOnlyDirs ?? []) {
    const dir = rawDir.trim();
    if (!dir || !isAbsolute(dir) || isSensitivePath(dir)) continue;
    filesystem[dir] = 'read';
  }

  if (readOnly) {
    filesystem[cwd] = 'read';
    return {
      approvalPolicy: 'on-request',
      sandbox: 'read-only',
      sandboxPolicy: { type: 'readOnly' },
      permissions: profileId,
      config: {
        default_permissions: profileId,
        ['permissions.' + profileId]: {
          filesystem,
          network: { enabled: false },
        },
      },
    };
  }

  const extraWritable = (executionProfile.writableDirs ?? []).filter(
    (dir) => Boolean(dir.trim()) && isAbsolute(dir.trim()) && !isSensitivePath(dir.trim()),
  );
  const writableRoots = filterCodexWritableRoots([cwd, ...extraWritable], platformOptions);
  if (!writableRoots.includes(cwd)) {
    filesystem[cwd] = 'read';
  }
  for (const dir of writableRoots) {
    filesystem[dir] = 'write';
  }

  return {
    approvalPolicy: 'on-request',
    sandbox: 'workspace-write',
    sandboxPolicy: {
      type: 'workspaceWrite',
      writableRoots,
      networkAccess: false,
    },
    permissions: profileId,
    config: {
      default_permissions: profileId,
      ['permissions.' + profileId]: {
        filesystem,
        network: { enabled: false },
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

  if (isTrustedFullAccessProfile(executionProfile)) {
    const activeSandbox = str(response.sandbox);
    if (activeSandbox && activeSandbox !== 'danger-full-access') {
      throw new HostError('MODEL_SESSION_ISOLATION_UNVERIFIED');
    }
    const activeApprovalPolicy = str(response.approvalPolicy);
    if (activeApprovalPolicy && activeApprovalPolicy !== 'untrusted') {
      throw new HostError('MODEL_SESSION_ISOLATION_UNVERIFIED');
    }
    if (Array.isArray(response.instructionSources) && response.instructionSources.length > 0) {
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
