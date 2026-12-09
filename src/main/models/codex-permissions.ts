import { accessSync, constants, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { HostError, type Data } from '../../shared/host';
import { isSensitivePath } from '../policy/sensitive-paths';
import { isTrustedOwnerExecutionProfile, type ToolExecutionProfile } from './execution-profile';
import { record, str } from './types';

const RESTRICTED_PROFILE = 'tidehand-restricted';
const WORKSPACE_PROFILE = 'tidehand-workspace';
const PLAN_READONLY_PROFILE = 'tidehand-plan-readonly';

function isTrustedFullAccessProfile(executionProfile?: ToolExecutionProfile): boolean {
  return Boolean(
    isTrustedOwnerExecutionProfile(executionProfile) &&
      executionProfile?.allowNativeShell &&
      !executionProfile.planMode &&
      executionProfile.allowNativeFileWrites !== false,
  );
}

function normalizeSandboxMode(raw: unknown): string | undefined {
  const asString = str(raw);
  if (asString) return asString;
  const type = str(record(raw).type);
  if (type === 'dangerFullAccess') return 'danger-full-access';
  if (type === 'workspaceWrite') return 'workspace-write';
  if (type === 'readOnly') return 'read-only';
  return undefined;
}

function canonicalPath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

function isWithinRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function hasExternalInstructionSource(sources: unknown, allowedRoot?: string): boolean {
  if (!Array.isArray(sources) || sources.length === 0) return false;
  if (!allowedRoot) return true;
  const canonicalRoot = canonicalPath(allowedRoot);
  for (const item of sources) {
    if (typeof item !== 'string' || !item.trim()) return true;
    const resolvedSource = isAbsolute(item) ? canonicalPath(item) : canonicalPath(resolve(canonicalRoot, item));
    if (!isWithinRoot(canonicalRoot, resolvedSource)) {
      return true;
    }
  }
  return false;
}

export interface CodexPermissionPlatformOptions {
  platform?: NodeJS.Platform;
  isWritableDir?: (dir: string) => boolean;
  dataRoot?: string;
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
        project_doc_max_bytes: 0,
        project_root_markers: [],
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
      // confinement should use `workspace_auto` (`tidehand-workspace` permission profile) instead.
      approvalPolicy: 'untrusted',
      sandbox: 'danger-full-access',
      sandboxPolicy: { type: 'dangerFullAccess' },
      config: {
        project_root_markers: [],
      },
    };
  }

  // Codex app-server rejects requests that combine `permissions` with `sandbox`.
  // Use the named permission profile exclusively so filesystem root denial and
  // network isolation remain active without violating the app-server contract.
  const readOnly = executionProfile.planMode === true || executionProfile.allowNativeFileWrites === false;
  const profileId = readOnly ? PLAN_READONLY_PROFILE : WORKSPACE_PROFILE;
  const filesystem: Record<string, 'deny' | 'read' | 'write'> = { ':root': 'deny' };

  const effectiveDataRoot = platformOptions?.dataRoot ?? executionProfile.dataRoot;
  for (const rawDir of executionProfile.readOnlyDirs ?? []) {
    const dir = rawDir.trim();
    if (!dir || !isAbsolute(dir) || isSensitivePath(dir, effectiveDataRoot, cwd)) continue;
    filesystem[dir] = 'read';
  }

  if (readOnly) {
    filesystem[cwd] = 'read';
    return {
      approvalPolicy: 'on-request',
      permissions: profileId,
      config: {
        default_permissions: profileId,
        ['permissions.' + profileId]: {
          filesystem,
          network: { enabled: false },
        },
        project_root_markers: [],
      },
    };
  }

  const extraWritable = (executionProfile.writableDirs ?? []).filter(
    (dir) => Boolean(dir.trim()) && isAbsolute(dir.trim()) && !isSensitivePath(dir.trim(), effectiveDataRoot, cwd),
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
    permissions: profileId,
    config: {
      default_permissions: profileId,
      ['permissions.' + profileId]: {
        filesystem,
        network: { enabled: false },
      },
      project_root_markers: [],
    },
  };
}

export function assertCodexThreadPermissions(response: Data, executionProfile?: ToolExecutionProfile, cwd?: string) {
  if (
    !executionProfile ||
    executionProfile.mode === 'host_controlled_strict' ||
    !executionProfile.allowNativeFileTools
  ) {
    if (
      record(response.activePermissionProfile).id !== RESTRICTED_PROFILE ||
      hasExternalInstructionSource(response.instructionSources, undefined)
    ) {
      throw new HostError('MODEL_SESSION_ISOLATION_UNVERIFIED');
    }
    return false;
  }

  const allowedRoot = cwd ?? executionProfile.workspacePath;

  if (isTrustedFullAccessProfile(executionProfile)) {
    const activeSandbox = normalizeSandboxMode(response.sandbox);
    if (activeSandbox && activeSandbox !== 'danger-full-access') {
      throw new HostError('MODEL_SESSION_ISOLATION_UNVERIFIED');
    }
    const activeApprovalPolicy = str(response.approvalPolicy);
    if (activeApprovalPolicy && activeApprovalPolicy !== 'untrusted') {
      throw new HostError('MODEL_SESSION_ISOLATION_UNVERIFIED');
    }
    if (hasExternalInstructionSource(response.instructionSources, allowedRoot)) {
      throw new HostError('MODEL_SESSION_ISOLATION_UNVERIFIED');
    }
    return false;
  }

  const readOnly = executionProfile.planMode === true || executionProfile.allowNativeFileWrites === false;
  const expectedProfile = readOnly ? PLAN_READONLY_PROFILE : WORKSPACE_PROFILE;
  const expectedSandbox = readOnly ? 'read-only' : 'workspace-write';
  const activeProfileId = str(record(response.activePermissionProfile).id);
  const activeSandbox = normalizeSandboxMode(response.sandbox);

  if (activeProfileId && activeProfileId !== expectedProfile) {
    throw new HostError('MODEL_SESSION_ISOLATION_UNVERIFIED');
  }
  if (!activeProfileId && activeSandbox !== expectedSandbox) {
    throw new HostError('MODEL_SESSION_ISOLATION_UNVERIFIED');
  }
  if (hasExternalInstructionSource(response.instructionSources, allowedRoot)) {
    throw new HostError('MODEL_SESSION_ISOLATION_UNVERIFIED');
  }
  const sandboxObj = record(response.sandbox);
  const networkConfirmedOff =
    activeProfileId === WORKSPACE_PROFILE ||
    (activeSandbox === 'workspace-write' && sandboxObj.networkAccess === false);
  return Boolean(
    process.platform === 'darwin' &&
      !readOnly &&
      !executionProfile.nonOwner &&
      executionProfile.permissionPolicy === 'workspace_auto' &&
      networkConfirmedOff,
  );
}

/**
 * Returns true when a Codex `requestApproval` payload asks to break out of the
 * active offline workspace sandbox (additional permissions, network access, or
 * escalated sandbox execution). Such requests must never be auto-allowed under
 * `workspace_auto` offline-sandbox rules.
 */
export function codexApprovalRequestsSandboxEscalation(params: Data): boolean {
  if (!params || typeof params !== 'object') return false;
  if (params.additionalPermissions && typeof params.additionalPermissions === 'object') return true;
  if (params.networkApprovalContext && typeof params.networkApprovalContext === 'object') return true;
  if (params.networkAccess === true || params.withEscalatedPermissions === true) return true;
  if (typeof params.sandboxPermissions === 'string' && params.sandboxPermissions.trim()) return true;
  if (params.sandboxPermissions && typeof params.sandboxPermissions === 'object') return true;
  if (typeof params.grantRoot === 'string' && params.grantRoot.trim()) return true;
  if (params.escalation && typeof params.escalation === 'object') return true;
  if (typeof params.sandboxPolicy === 'string' && /danger|full|network|unrestricted/i.test(params.sandboxPolicy)) {
    return true;
  }
  return false;
}
