import { isAbsolute, normalize, relative, resolve } from 'node:path';
import type {
  Data,
  ExecutorPermissionPolicy,
  PreparedRun,
  Run,
  ToolDefinition,
  ToolDenialCode,
} from '../../shared/host';
import { detectDesktopInputShellBypass } from '../capabilities/desktop-input-guard';
import { detectMacosHeadlessChromeShell } from '../capabilities/macos-headless-chrome-guard';
import { createLogger } from '../diagnostics/logger';
import { canPromptEachTimeForDevSensitivePath, evaluateSensitivePathReview } from '../policy/action-review';
import {
  shellReferencesHardProtectedHostAsset,
  shellReferencesHostStateDir,
  shellTargetsDirectory,
} from '../policy/host-state-guard';
import { isReadOnlySkillScriptExecution } from '../policy/skill-script-readonly-guard';
import { shellReferencesKeychain } from '../policy/keychain-shell-guard';
import { isPathInImmutableDir, isProjectMetadataRelPath, readProjectImmutableDirsSync } from '../policy/project-scope';
import {
  buildVisibleProjectProtectedTargets,
  type ProjectProtectedTargetSummary,
  type ProjectProtectionRoot,
} from '../policy/project-shell-guard';
import {
  isForcedStrictExecutionRun,
  isInternalMetaExecutionRun,
  shouldFailClosedOnApproval,
} from '../policy/run-origin';
import {
  isSensitivePath,
  isWithinWorkspace,
  resolveRealOrParent,
  RUNTIME_TOKEN_SHELL_RE,
  SENSITIVE_SHELL_RE,
} from '../policy/sensitive-paths';
import {
  assessShellCommand,
  shellSegmentsReferenceOutsideWorkspace,
  shellTouchesWorkspaceSkillPath,
} from '../policy/shell-guard';
import { canAutoAllowSandboxedWorkspaceShell } from '../policy/shell-policy';
import { isWorkspaceSkillConfigPath } from '../policy/skill-paths';
import { isNonOwnerChannelOrigin, resolveEffectiveExecutorPolicy } from '../policy/trusted-policy';
import { extractRawPathsFromInput } from './acp/protocol';
import { getHarnessDescriptor, listNativeCliAlignedKinds } from './harness-descriptors';
import type { Kind } from './types';

export {
  collectConnectionAvailabilityState,
  collectVerifiedGrantedDirs,
  type DispatchConnectionAvailability,
} from './execution-profile-helpers';
export { isNonOwnerChannelOrigin, isSensitivePath, isWithinWorkspace };

const log = createLogger('models/execution-profile');

/**
 * Checks whether a target path resides strictly inside at least one authorized
 * directory, resolving symlinks to prevent directory-escape bypasses.
 */
export function isWithinAnyDir(targetPath: string, dirs?: readonly string[]): boolean {
  if (!dirs || dirs.length === 0) return false;
  return dirs.some((dir) => Boolean(dir?.trim()) && isWithinWorkspace(targetPath, dir));
}

function isBlockedByMoreSpecificReadOnlyDir(
  targetPath: string,
  writeDirs: readonly string[],
  readOnlyDirs?: readonly string[],
): boolean {
  if (!readOnlyDirs || readOnlyDirs.length === 0) return false;
  let bestWriteLen = -1;
  for (const dir of writeDirs) {
    if (!dir?.trim() || !isWithinWorkspace(targetPath, dir)) continue;
    const len = resolveRealOrParent(dir).length;
    if (len > bestWriteLen) bestWriteLen = len;
  }
  if (bestWriteLen < 0) return false;
  return readOnlyDirs.some(
    (dir) =>
      Boolean(dir?.trim()) && isWithinWorkspace(targetPath, dir) && resolveRealOrParent(dir).length > bestWriteLen,
  );
}

export type ToolExecutionMode = 'native_owner' | 'native_confined_workspace' | 'host_controlled_strict';

export interface ToolExecutionProfile {
  mode: ToolExecutionMode;
  /** Optional sanitized explanation for why `host_controlled_strict` was selected. */
  strictModeReason?: 'no_workspace' | 'non_owner' | 'group_chat' | 'internal_run' | 'restricted_profile';
  /** Optional sanitized explanation for why `allowNativeShell` is false on a non-strict profile. */
  shellDisabledReason?: 'disabled' | 'approval_policy';
  nonOwner: boolean;
  isGroupChannel?: boolean;
  isNativeGroupChat?: boolean;
  privateOwnerGroup?: boolean;
  /**
   * Live TOCTOU re-evaluator attached to owner-exclusive private native group runs.
   * Returns false as soon as the group is shared with any non-owner principal or
   * otherwise loses private-owner eligibility mid-run.
   */
  isPrivateOwnerGroupStillValid?: () => boolean;
  allowNativeFileTools: boolean;
  allowNativeFileWrites?: boolean;
  allowNativeShell: boolean;
  allowNativeWeb: boolean;
  workspacePath?: string;
  permissionPolicy: ExecutorPermissionPolicy;
  planMode: boolean;
  denySensitivePaths: boolean;
  requireHostApprovalForExternalWrite: boolean;
  failClosedOnApproval: boolean;
  computerUseEnabled?: boolean;
  dataRoot?: string;
  ownBotSandboxPath?: string;
  projectProtections?: readonly ProjectProtectionRoot[];
  /**
   * When explicitly false (e.g., shared/scheduled session, excludedSubdirs, ephemeral subagent,
   * or delegation wakeup), pure read-only shell access to `<projectRoot>/.tidehand/**` stays gated
   * even when the executor policy is `trusted`.
   */
  allowProjectMetadataReadOnly?: boolean;
  allowedReadFiles?: readonly string[];
  readOnlyDirs?: readonly string[];
  writableDirs?: readonly string[];
  /** Canonical realpaths of enabled managed Skill directories under `<dataRoot>/skills/<slug>` (read-only + script execution for Owner runs). */
  allowedSkillDirs?: readonly string[];
}

export interface NativeToolDecision {
  action: 'allow' | 'deny' | 'ask';
  reason?: string;
  /** Sanitized, machine-readable policy category explaining why a call was denied. */
  denialCode?: ToolDenialCode;
  riskLevel?: 'low' | 'medium' | 'high';
  argumentSummary?: string;
  sessionScopeKey?: string;
  sessionScopeLabel?: string;
  projectProtectedTargets?: readonly ProjectProtectedTargetSummary[];
}

const RUNTIME_TOKEN_BASENAMES = new Set(['antigravity-oauth-token', 'acp_token.json']);
const DATA_ROOT_DB_BASENAMES = new Set([
  'tidehand.db',
  'tidehand.db-wal',
  'tidehand.db-shm',
  'workspace.sqlite',
  'workspace.sqlite-wal',
  'workspace.sqlite-shm',
  'state.sqlite',
  'state.sqlite-wal',
  'state.sqlite-shm',
  'master.key',
]);

/**
 * Classifies an already-denied sensitive path into a sanitized, non-leaking
 * `ToolDenialCode` without modifying any underlying security predicate.
 */
export function classifySensitivePathDenialCode(
  targetPath: string,
  dataRoot?: string,
  workspacePath?: string,
): 'keychain_protected' | 'runtime_token_protected' | 'data_root_protected' | 'sensitive_path_protected' {
  const resolved = resolveRealOrParent(targetPath);
  const segments = resolved.split(/[/\\]+/u).filter(Boolean);
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (segments[i]!.toLowerCase() === 'library' && segments[i + 1]!.toLowerCase() === 'keychains') {
      return 'keychain_protected';
    }
  }
  const lowerBase = (segments[segments.length - 1] ?? '').toLowerCase();
  if (RUNTIME_TOKEN_BASENAMES.has(lowerBase)) {
    return 'runtime_token_protected';
  }
  if (DATA_ROOT_DB_BASENAMES.has(lowerBase)) {
    return 'data_root_protected';
  }
  if (
    dataRoot &&
    isWithinWorkspace(resolved, dataRoot) &&
    (!workspacePath || !isWithinWorkspace(resolved, workspacePath))
  ) {
    return 'data_root_protected';
  }
  return 'sensitive_path_protected';
}

/**
 * Engines whose native CLI file/shell tools align cleanly with TideHand's
 * host-enforced permission & sandbox boundaries.
 */
export const NATIVE_CLI_ALIGNED_KINDS = new Set<Kind>(listNativeCliAlignedKinds());

/**
 * Builtin TideHand MCP bridge file tools superseded when a native CLI runtime
 * executes file operations directly inside the BOT workspace.
 */
export const NATIVE_REDUNDANT_FILE_TOOLS = new Set([
  'read_file',
  'write_file',
  'edit_file',
  'list_files',
  'search_files',
]);

export const NATIVE_REDUNDANT_SHELL_TOOLS = new Set(['run_shell']);

/**
 * Returns true when an execution profile started under owner-exclusive private
 * native group inheritance (`privateOwnerGroup === true`) and live host state
 * reports that the group has since lost private-owner eligibility (TOCTOU).
 */
export function isPrivateOwnerGroupRevoked(profile?: ToolExecutionProfile): boolean {
  return Boolean(
    profile?.isNativeGroupChat === true &&
      profile.privateOwnerGroup === true &&
      typeof profile.isPrivateOwnerGroupStillValid === 'function' &&
      profile.isPrivateOwnerGroupStillValid() !== true,
  );
}

/**
 * Returns a live fail-closed view of `profile`: if a private native group chat
 * was shared mid-run, immediately downgrades the profile to `host_controlled_strict`
 * with all native file/shell privileges disabled.
 */
export function resolveLiveExecutionProfile(profile?: ToolExecutionProfile): ToolExecutionProfile | undefined {
  if (!profile) return undefined;
  if (!isPrivateOwnerGroupRevoked(profile)) return profile;
  return {
    ...profile,
    mode: 'host_controlled_strict',
    strictModeReason: 'group_chat',
    privateOwnerGroup: false,
    allowNativeFileTools: false,
    allowNativeFileWrites: false,
    allowNativeShell: false,
    denySensitivePaths: true,
    requireHostApprovalForExternalWrite: true,
    failClosedOnApproval: true,
  };
}

/**
 * Returns true when an execution profile represents a genuine Owner `trusted`
 * run (covering interactive `native_owner` chats, verified owner-exclusive
 * private native group chats, and owner `native_confined_workspace` runs such
 * as schedules, Flows, and owner IM DMs, while strictly excluding
 * `host_controlled_strict` and non-owner runs).
 */
export function isTrustedOwnerExecutionProfile(profile?: ToolExecutionProfile): boolean {
  const live = resolveLiveExecutionProfile(profile);
  return Boolean(
    live &&
      live.mode !== 'host_controlled_strict' &&
      !live.nonOwner &&
      !live.isGroupChannel &&
      (!live.isNativeGroupChat || live.privateOwnerGroup === true) &&
      live.permissionPolicy === 'trusted',
  );
}

/**
 * Returns `SSH_AUTH_SOCK` from the host environment for owner `trusted` native
 * CLI runs (interactive 1:1, owner Flows, owner schedules, and owner IM DMs)
 * with shell access enabled and not in read-only Plan Mode so `ssh`/`git`/`rsync`
 * can authenticate via ssh-agent.
 */
export function trustedSshAgentEnv(profile?: ToolExecutionProfile): Record<string, string> {
  if (!isTrustedOwnerExecutionProfile(profile) || !profile?.allowNativeShell || profile.planMode) {
    return {};
  }
  const sock = process.env.SSH_AUTH_SOCK?.trim();
  return sock ? { SSH_AUTH_SOCK: sock } : {};
}

/**
 * Extracts file or directory paths referenced in native tool arguments (case-insensitive,
 * bounded recursion across scalar path keys and `paths`/`files`/`targets`/`changes`/`edits`)
 * and resolves relative paths against the workspace working directory.
 */
export function extractPathsFromToolInput(input: Data, cwd: string): string[] {
  const found: string[] = [];
  for (const rawPath of extractRawPathsFromInput(input)) {
    const trimmed = rawPath.trim();
    if (!trimmed) continue;
    found.push(isAbsolute(trimmed) ? normalize(trimmed) : resolve(cwd, trimmed));
  }
  return [...new Set(found)];
}

function shellTouchesSensitiveTarget(
  command: string,
  dataRoot: string | undefined,
  cwd: string,
  ownWorkspacePath?: string,
  allowedDataRootFiles?: readonly string[],
  allowedDataRootReadDirs?: readonly string[],
): boolean {
  if (SENSITIVE_SHELL_RE.test(command)) return true;
  if (
    shellReferencesHostStateDir(command, dataRoot, cwd, ownWorkspacePath, {
      ...(allowedDataRootFiles?.length ? { allowedReadFiles: allowedDataRootFiles } : {}),
      ...(allowedDataRootReadDirs?.length ? { allowedReadDirs: allowedDataRootReadDirs } : {}),
    })
  ) {
    return true;
  }
  return false;
}

/**
 * Resolves the 3-tier native CLI tool execution profile for a run.
 *
 * Security invariants:
 * - Non-owner remote members, external IM non-owner DMs (`isOwner !== true`),
 *   external IM group chats, native group chats, memory reviews, follow-ups,
 *   and workspace-less runs ALWAYS receive `host_controlled_strict`.
 * - Owner external IM DMs receive `native_confined_workspace` (workspace-scoped,
 *   interactive approval via IM DM cards rather than silent external escape).
 * - Headless flows, unattended schedules, and async background delegations
 *   receive `native_confined_workspace` (workspace-only, fail-closed on approval).
 * - Owner 1:1 desktop/mobile conversations with a bound workspace receive
 *   `native_owner` (governed by `permissionPolicy`, `allowShell` opt-out, and `planMode`).
 * - Native Shell is enabled when `allowShell !== false` (opt-out) and `!planMode` (unless blocked by strict/ask rules).
 */
export function resolveExecutionProfile(params: {
  run: Run;
  prepared: PreparedRun;
  nonOwner: boolean;
  privateOwnerGroup?: boolean;
  isPrivateOwnerGroupStillValid?: () => boolean;
  readOnlyDirs?: readonly string[];
  writableDirs?: readonly string[];
  allowedSkillDirs?: readonly string[];
  ownBotSandboxPath?: string;
  projectProtections?: readonly ProjectProtectionRoot[];
  allowProjectMetadataReadOnly?: boolean;
}): ToolExecutionProfile {
  const { run, prepared, nonOwner } = params;
  const meta = prepared.metadata ?? {};
  const allowNativeWeb = meta.allowWebSearch === true;
  const planMode = meta.planMode === true;
  const executorKind = run.request.executor.kind === 'flow' ? 'flow' : 'bot';
  const permissionPolicy: ExecutorPermissionPolicy = resolveEffectiveExecutorPolicy(
    executorKind,
    meta.permissionPolicy,
    run.request.origin,
  );
  const botAllowShell = meta.allowShell === true;
  const computerUseEnabled = meta.computerUseEnabled === true;
  const workspacePath =
    typeof meta.workspacePath === 'string' && meta.workspacePath.trim().length > 0
      ? meta.workspacePath.trim()
      : undefined;
  const dataRoot =
    typeof meta.dataRoot === 'string' && meta.dataRoot.trim().length > 0 ? meta.dataRoot.trim() : undefined;

  const isNonOwnerChannel = isNonOwnerChannelOrigin(run.request.origin);
  const effectiveNonOwner = nonOwner || isNonOwnerChannel;
  const isGroupChannel = run.request.origin?.kind === 'channel' && run.request.origin?.chatType === 'group';
  const isNativeGroupChat =
    run.request.origin?.isGroupChat === true ||
    Boolean(run.request.target.groupChatId) ||
    run.request.trigger === 'group_message';
  const privateOwnerGroup =
    isNativeGroupChat && !effectiveNonOwner && !isGroupChannel && params.privateOwnerGroup === true;
  const isInternalMetaRun = isInternalMetaExecutionRun(run);
  const forcedStrict = isForcedStrictExecutionRun(run, meta);

  const allowNativeFileWrites = !planMode && (run.request.executor.kind === 'bot' || meta.allowWorkspaceWrite === true);

  if (
    effectiveNonOwner ||
    isGroupChannel ||
    (isNativeGroupChat && !privateOwnerGroup) ||
    isInternalMetaRun ||
    forcedStrict ||
    !workspacePath
  ) {
    // Interactive sync owner 1:1 ephemeral subagents bubble approvals up to the parent session
    // via attention-lineage; async/unattended subagents still fail closed via `shouldFailClosedOnApproval`.
    const isSyncOwnerSubagent =
      run.request.origin?.ephemeralSubagent === true &&
      run.request.origin?.asyncTask !== true &&
      !effectiveNonOwner &&
      !isGroupChannel &&
      !isNativeGroupChat;
    const strictModeReason: NonNullable<ToolExecutionProfile['strictModeReason']> = effectiveNonOwner
      ? 'non_owner'
      : isGroupChannel || (isNativeGroupChat && !privateOwnerGroup)
        ? 'group_chat'
        : isInternalMetaRun
          ? 'internal_run'
          : forcedStrict
            ? 'restricted_profile'
            : 'no_workspace';
    return {
      mode: 'host_controlled_strict',
      strictModeReason,
      nonOwner: effectiveNonOwner,
      isGroupChannel,
      isNativeGroupChat,
      privateOwnerGroup: false,
      allowNativeFileTools: false,
      allowNativeFileWrites: false,
      allowNativeShell: false,
      allowNativeWeb,
      permissionPolicy,
      planMode,
      denySensitivePaths: true,
      requireHostApprovalForExternalWrite: true,
      failClosedOnApproval: isSyncOwnerSubagent ? shouldFailClosedOnApproval(run) : true,
      computerUseEnabled,
      ...(dataRoot ? { dataRoot } : {}),
    };
  }

  const isOwnerChannelDm =
    run.request.origin?.kind === 'channel' &&
    run.request.origin?.isOwner === true &&
    run.request.origin?.chatType !== 'group';

  const failClosedOnApproval = shouldFailClosedOnApproval(run);

  const isHeadlessOrBackground =
    run.request.trigger === 'flow_manual' ||
    run.request.trigger === 'object_call' ||
    failClosedOnApproval ||
    run.request.origin?.sideThread === true;

  const allowedReadFiles = Array.isArray(prepared.metadata?.runReadFilePaths)
    ? (prepared.metadata.runReadFilePaths as string[]).filter((p): p is string => typeof p === 'string')
    : undefined;
  const runDirectoryPaths = Array.isArray(prepared.metadata?.runDirectoryPaths)
    ? (prepared.metadata.runDirectoryPaths as string[])
        .map((p) => (typeof p === 'string' ? p.trim() : ''))
        .filter((p) => p.length > 0)
    : [];
  const metaReadOnlyDirs = [
    ...(Array.isArray(prepared.metadata?.readOnlyDirs)
      ? (prepared.metadata.readOnlyDirs as string[])
          .map((p) => (typeof p === 'string' ? p.trim() : ''))
          .filter((p) => p.length > 0)
      : []),
    ...runDirectoryPaths,
  ];
  const metaWritableDirs = Array.isArray(prepared.metadata?.writableDirs)
    ? (prepared.metadata.writableDirs as string[]).filter(
        (p): p is string => typeof p === 'string' && p.trim().length > 0,
      )
    : [];
  const writableDirs = [...new Set([...(params.writableDirs ?? []), ...metaWritableDirs])];
  const readOnlyDirs = [...new Set([...(params.readOnlyDirs ?? []), ...metaReadOnlyDirs])].filter(
    (ro) => !isWithinWorkspace(ro, workspacePath) && !writableDirs.some((w) => isWithinWorkspace(ro, w)),
  );

  const ownBotSandboxPath = params.ownBotSandboxPath;
  const projectProtections = params.projectProtections;
  const allowedSkillDirs = params.allowedSkillDirs?.length ? [...new Set(params.allowedSkillDirs)] : undefined;
  const extraProfileFields = {
    ...(dataRoot ? { dataRoot } : {}),
    ...(ownBotSandboxPath ? { ownBotSandboxPath } : {}),
    ...(projectProtections?.length ? { projectProtections } : {}),
    ...(params.allowProjectMetadataReadOnly === false ? { allowProjectMetadataReadOnly: false } : {}),
    ...(allowedReadFiles?.length ? { allowedReadFiles } : {}),
    ...(readOnlyDirs.length ? { readOnlyDirs } : {}),
    ...(writableDirs.length ? { writableDirs } : {}),
    ...(allowedSkillDirs?.length ? { allowedSkillDirs } : {}),
  };

  if (isHeadlessOrBackground) {
    const allowNativeShell = botAllowShell && !planMode && (!failClosedOnApproval || permissionPolicy !== 'ask');
    return {
      mode: 'native_confined_workspace',
      nonOwner: false,
      allowNativeFileTools: true,
      allowNativeFileWrites,
      allowNativeShell,
      ...(!allowNativeShell && !planMode
        ? { shellDisabledReason: botAllowShell ? ('approval_policy' as const) : ('disabled' as const) }
        : {}),
      allowNativeWeb,
      workspacePath,
      permissionPolicy,
      planMode,
      denySensitivePaths: true,
      requireHostApprovalForExternalWrite: true,
      failClosedOnApproval,
      computerUseEnabled,
      ...extraProfileFields,
    };
  }

  if (isOwnerChannelDm) {
    // Owner external IM DMs support interactive approval cards (`failClosedOnApproval: false`),
    // so `ask` mode keeps native shell available and routes each command to IM DM confirmation.
    const allowNativeShell = botAllowShell && !planMode;
    return {
      mode: 'native_confined_workspace',
      nonOwner: false,
      allowNativeFileTools: true,
      allowNativeFileWrites,
      allowNativeShell,
      ...(!allowNativeShell && !planMode ? { shellDisabledReason: 'disabled' as const } : {}),
      allowNativeWeb,
      workspacePath,
      permissionPolicy,
      planMode,
      denySensitivePaths: true,
      requireHostApprovalForExternalWrite: true,
      failClosedOnApproval: false,
      computerUseEnabled,
      ...extraProfileFields,
    };
  }

  const allowNativeShell = botAllowShell && !planMode;
  return {
    mode: 'native_owner',
    nonOwner: false,
    ...(isNativeGroupChat
      ? {
          isNativeGroupChat: true,
          privateOwnerGroup,
          ...(privateOwnerGroup && params.isPrivateOwnerGroupStillValid
            ? { isPrivateOwnerGroupStillValid: params.isPrivateOwnerGroupStillValid }
            : {}),
        }
      : {}),
    allowNativeFileTools: true,
    allowNativeFileWrites,
    allowNativeShell,
    ...(!allowNativeShell && !planMode ? { shellDisabledReason: 'disabled' as const } : {}),
    allowNativeWeb,
    workspacePath,
    permissionPolicy,
    planMode,
    denySensitivePaths: true,
    requireHostApprovalForExternalWrite: true,
    failClosedOnApproval: false,
    computerUseEnabled,
    ...extraProfileFields,
  };
}

/**
 * Returns true when an eligible Owner non-strict execution profile may mutate active
 * managed Skill directories and the BOT's own sandbox under normal permission policy
 * (`trusted` auto-allows; `ask` / `workspace_auto` prompt interactively).
 * Always false for non-owner, external group, shared native group, Plan Mode,
 * read-only Flows (`allowNativeFileWrites === false`), fail-closed unattended runs,
 * and `host_controlled_strict`.
 */
export function canMutateOwnerSkillAndSandbox(profile: ToolExecutionProfile | undefined): boolean {
  if (!profile) return false;
  return (
    profile.mode !== 'host_controlled_strict' &&
    !profile.nonOwner &&
    !profile.isGroupChannel &&
    (!profile.isNativeGroupChat || profile.privateOwnerGroup === true) &&
    !profile.planMode &&
    !profile.failClosedOnApproval &&
    profile.allowNativeFileWrites !== false
  );
}

/**
 * Returns true only for interactive Owner Full Access (`trusted`) profiles
 * (Owner 1:1 BOT, verified private owner group, interactive writable manual Flow,
 * or Owner IM DM). Under this tier, application-layer path/shell security blacklists
 * are bypassed directly while preserving explicit capability toggles (`allowShell`,
 * `computerUseEnabled`, `planMode`, `projectProtections`) and keeping full isolation
 * active for all non-owner, group, unattended, and non-`trusted` runs.
 */
export function isInteractiveTrustedOwnerProfile(profile: ToolExecutionProfile | undefined): boolean {
  return isTrustedOwnerExecutionProfile(profile) && canMutateOwnerSkillAndSandbox(profile);
}

/**
 * Evaluates a native CLI tool invocation (Claude `PreToolUse` / `canUseTool`
 * or Codex `requestApproval`) against TideHand's unified security and permission policy.
 */
export function evaluateNativeToolDecision(params: {
  profile: ToolExecutionProfile;
  toolName: string;
  isWrite: boolean;
  isShell: boolean;
  isUnknownTool?: boolean;
  input: Data;
  command?: string;
  dataRoot?: string;
  /** Optional harness-scoped read-only directories inside `dataRoot` (e.g., current thread's generated images). */
  allowedDataRootReadDirs?: readonly string[];
  /** True only when the native runtime verified an active OS-enforced offline workspace sandbox. */
  osOfflineSandboxActive?: boolean;
  /** Optional platform override (defaults to `process.platform`, mainly for cross-platform tests). */
  platform?: NodeJS.Platform;
}): NativeToolDecision {
  const {
    toolName,
    isWrite,
    isShell,
    isUnknownTool,
    input,
    command,
    dataRoot,
    allowedDataRootReadDirs,
    osOfflineSandboxActive,
    platform,
  } = params;
  const profile = resolveLiveExecutionProfile(params.profile) ?? params.profile;

  if (profile.mode === 'host_controlled_strict' || !profile.allowNativeFileTools || !profile.workspacePath) {
    const denialCode: ToolDenialCode =
      profile.strictModeReason === 'no_workspace' ||
      (!profile.workspacePath && profile.mode !== 'host_controlled_strict')
        ? 'workspace_unbound'
        : 'strict_mode_disabled';
    return {
      action: 'deny',
      denialCode,
      reason: 'Native CLI tools are disabled in host_controlled_strict mode.',
    };
  }

  if (isUnknownTool && profile.planMode) {
    return {
      action: 'deny',
      denialCode: 'plan_mode_readonly',
      reason: `UNKNOWN_NATIVE_TOOL_BLOCKED: unclassified built-in tool "${toolName}" is blocked in Plan Mode.`,
    };
  }

  if (profile.planMode && (isWrite || isShell)) {
    return {
      action: 'deny',
      denialCode: 'plan_mode_readonly',
      reason: 'PLAN_MODE_READ_ONLY: write and shell operations are disabled in Plan Mode.',
    };
  }

  if ((isWrite || isUnknownTool) && profile.allowNativeFileWrites === false) {
    return {
      action: 'deny',
      denialCode: 'workspace_write_disabled',
      reason: 'Workspace writes are disabled for this Flow.',
    };
  }

  const cwd = profile.workspacePath;
  const effectiveDataRoot = dataRoot ?? profile.dataRoot;
  const effectiveAllowedDataRootDirs = profile.ownBotSandboxPath ? [profile.ownBotSandboxPath] : undefined;
  const effectiveAllowedDataRootReadDirs = [
    ...(allowedDataRootReadDirs ?? []),
    ...(effectiveAllowedDataRootDirs ?? []),
  ];
  const effectiveAllowedSkillDirs = profile.allowedSkillDirs?.length ? profile.allowedSkillDirs : undefined;
  const canMutateOwnerSkillAndSandboxFlag = canMutateOwnerSkillAndSandbox(profile);
  const hostStateWritableDirs = [
    ...(canMutateOwnerSkillAndSandboxFlag && profile.ownBotSandboxPath ? [profile.ownBotSandboxPath] : []),
    ...(canMutateOwnerSkillAndSandboxFlag && effectiveAllowedSkillDirs ? effectiveAllowedSkillDirs : []),
  ];
  const hostStateGuardOptions = {
    ...(profile.allowedReadFiles?.length ? { allowedReadFiles: profile.allowedReadFiles } : {}),
    ...(effectiveAllowedDataRootReadDirs.length ? { allowedReadDirs: effectiveAllowedDataRootReadDirs } : {}),
    ...(hostStateWritableDirs.length ? { allowedWritableDirs: hostStateWritableDirs } : {}),
  };
  const effectiveReadAllowedDataRootDirs = [
    ...(effectiveAllowedDataRootDirs ?? []),
    ...(effectiveAllowedSkillDirs ?? []),
  ];
  const effectiveWriteAllowedDataRootDirs = [
    ...(effectiveAllowedDataRootDirs ?? []),
    ...(canMutateOwnerSkillAndSandboxFlag && effectiveAllowedSkillDirs ? effectiveAllowedSkillDirs : []),
  ];
  // Owner `trusted` profiles span both `native_owner` and `native_confined_workspace`
  // (owner Flows, schedules, owner IM DMs). Interactive Owner Full Access (`interactiveTrustedOwner`)
  // passes straight through without application-layer path/shell security blacklists, while
  // unattended `trusted`, Plan Mode, read-only Flows, `ask`, `workspace_auto`, and `host_controlled_strict`
  // keep full host-state and credential isolation enforced.
  const trustedOwnerProfile = isTrustedOwnerExecutionProfile(profile);
  const interactiveTrustedOwner = isInteractiveTrustedOwnerProfile(profile);
  const paths = extractPathsFromToolInput(input, cwd);
  if (isWrite && effectiveAllowedSkillDirs?.length && !canMutateOwnerSkillAndSandboxFlag) {
    for (const target of paths) {
      if (isWithinAnyDir(target, effectiveAllowedSkillDirs)) {
        return {
          action: 'deny',
          denialCode: 'readonly_dir_protected',
          reason: 'MANAGED_SKILL_READ_ONLY: managed Skill directories are read-only; modify skills via update_skill.',
        };
      }
    }
  }
  let requiresSensitivePathPrompt = false;
  if (profile.denySensitivePaths && !interactiveTrustedOwner) {
    const readAllowlist = !isWrite && !isUnknownTool ? profile.allowedReadFiles : undefined;
    const allowSafeSshConfig = !isWrite && !isUnknownTool && trustedOwnerProfile;
    const pathAllowedDataRootDirs =
      !isWrite && !isUnknownTool
        ? effectiveReadAllowedDataRootDirs.length
          ? effectiveReadAllowedDataRootDirs
          : undefined
        : effectiveWriteAllowedDataRootDirs.length
          ? effectiveWriteAllowedDataRootDirs
          : undefined;
    for (const target of paths) {
      const verdict = evaluateSensitivePathReview({
        targetPath: target,
        profile,
        trustedOwnerProfile,
        dataRoot: effectiveDataRoot,
        workspacePath: cwd,
        allowedReadFiles: readAllowlist,
        allowedDataRootDirs: pathAllowedDataRootDirs,
        allowSafeSshConfig,
      });
      if (verdict === 'hard_deny') {
        return {
          action: 'deny',
          denialCode: classifySensitivePathDenialCode(target, effectiveDataRoot, cwd),
          reason: `SENSITIVE_PATH_BLOCKED: access to sensitive path is denied (${target}).`,
        };
      }
      if (verdict === 'prompt_each_time') {
        requiresSensitivePathPrompt = true;
      }
    }
  }

  // Enforce `.tidehand/` metadata and `immutableDirs` protection across primary and registered project roots
  // on ALL write tools — even under `trustedOwnerProfile` (never silently overwrite protected project state).
  const effectiveProjectProtections: ProjectProtectionRoot[] = [...(profile.projectProtections ?? [])];
  if (!effectiveProjectProtections.some((p) => isWithinWorkspace(cwd, p.rootPath))) {
    const cwdImmutable = readProjectImmutableDirsSync(cwd);
    effectiveProjectProtections.push({
      rootPath: cwd,
      ...(cwdImmutable.length > 0 ? { immutableDirs: cwdImmutable } : {}),
    });
  }
  if (isWrite) {
    for (const target of paths) {
      const resolvedTarget = resolveRealOrParent(target);
      for (const prj of effectiveProjectProtections) {
        const realPrjRoot = resolveRealOrParent(prj.rootPath);
        if (!isWithinWorkspace(resolvedTarget, realPrjRoot)) continue;
        const rel = relative(realPrjRoot, resolvedTarget).replace(/\\/g, '/');
        if (isProjectMetadataRelPath(rel)) {
          return {
            action: 'deny',
            denialCode: 'project_metadata_protected',
            reason: `SENSITIVE_PATH_BLOCKED: modifying protected project metadata (${rel}) is denied.`,
          };
        }
        if (prj.immutableDirs && prj.immutableDirs.length > 0) {
          const immutable = isPathInImmutableDir(realPrjRoot, resolvedTarget, prj.immutableDirs);
          if (immutable.blocked) {
            return {
              action: 'deny',
              denialCode: 'immutable_dir_protected',
              reason: `IMMUTABLE_SOURCE_DIR: "${immutable.matchedDir}" is protected as AI read-only source material. Write companion *.notes.md files instead.`,
            };
          }
        }
      }
    }
  }

  const rawCmd = (command ?? (typeof input.command === 'string' ? input.command : '')).trim();
  const effectiveShellCwd = typeof input.cwd === 'string' && input.cwd.trim() ? resolve(cwd, input.cwd.trim()) : cwd;

  const checkShellDataRootDenial = (targetCmd: string): NativeToolDecision | undefined => {
    if (interactiveTrustedOwner) {
      return undefined;
    }
    if (shellReferencesHardProtectedHostAsset(targetCmd)) {
      return {
        action: 'deny',
        denialCode: 'data_root_protected',
        reason: 'SENSITIVE_PATH_BLOCKED: command references TideHand internal database or secret key.',
      };
    }

    // For read-only / unattended runs where managed skills may NOT be mutated, permit
    // strictly verified read-only inspection and bundled script execution while denying
    // any write, redirection, symlink, or package mutation inside managed skill dirs.
    let verifiedReadOnlySkillExec = false;
    if (!canMutateOwnerSkillAndSandboxFlag && effectiveAllowedSkillDirs?.length) {
      const targetsSkillDir = effectiveAllowedSkillDirs.some((dir) =>
        shellTargetsDirectory(targetCmd, effectiveShellCwd, dir),
      );
      if (targetsSkillDir) {
        if (!isReadOnlySkillScriptExecution(targetCmd, effectiveShellCwd, effectiveAllowedSkillDirs)) {
          return {
            action: 'deny',
            denialCode: 'readonly_dir_protected',
            reason: 'MANAGED_SKILL_READ_ONLY: managed Skill directory is read-only for this run.',
          };
        }
        verifiedReadOnlySkillExec = true;
      }
    }
    const effectiveOptions =
      verifiedReadOnlySkillExec && effectiveAllowedSkillDirs?.length
        ? {
            ...hostStateGuardOptions,
            allowedWritableDirs: [...(hostStateGuardOptions.allowedWritableDirs ?? []), ...effectiveAllowedSkillDirs],
          }
        : hostStateGuardOptions;
    if (shellReferencesHostStateDir(targetCmd, effectiveDataRoot, effectiveShellCwd, cwd, effectiveOptions)) {
      return {
        action: 'deny',
        denialCode: 'data_root_protected',
        reason: 'SENSITIVE_PATH_BLOCKED: command references TideHand internal host state directory.',
      };
    }
    return undefined;
  };

  if (isUnknownTool) {
    if (rawCmd.length > 0) {
      if (!profile.computerUseEnabled) {
        const bypass = detectDesktopInputShellBypass(rawCmd);
        if (bypass) {
          return {
            action: 'deny',
            denialCode: 'computer_use_disabled',
            reason: `DESKTOP_INPUT_SHELL_BLOCKED: Desktop GUI input automation (${bypass.reason}) is blocked while Computer Use is disabled. Call open_settings_link({ scope: "settings", page: "browser", target: "local.computerUse" }) to guide the user to enable Computer Use.`,
          };
        }
      }
      const headlessChrome = detectMacosHeadlessChromeShell(rawCmd, platform);
      if (headlessChrome) {
        return {
          action: 'deny',
          denialCode: 'headless_chrome_blocked',
          reason: `MACOS_HEADLESS_CHROME_BLOCKED: ${headlessChrome.reason} Use built-in tools instead: html_preview, docs_render_pdf, or browser_screenshot.`,
        };
      }
      if (profile.denySensitivePaths && !interactiveTrustedOwner) {
        if (RUNTIME_TOKEN_SHELL_RE.test(rawCmd)) {
          return {
            action: 'deny',
            denialCode: 'runtime_token_protected',
            reason: 'SENSITIVE_PATH_BLOCKED: command references protected runtime OAuth token.',
          };
        }
        if (shellReferencesKeychain(rawCmd, effectiveShellCwd)) {
          return {
            action: 'deny',
            denialCode: 'keychain_protected',
            reason: 'SENSITIVE_PATH_BLOCKED: command references macOS Keychains.',
          };
        }
        const dataRootDenial = checkShellDataRootDenial(rawCmd);
        if (dataRootDenial) return dataRootDenial;
      }
    }
    if (trustedOwnerProfile) {
      log.info('Auto-allowing unclassified native CLI tool in owner Full access mode', {
        toolName,
        mode: profile.mode,
      });
      return {
        action: 'allow',
        reason: 'TRUSTED_UNKNOWN_NATIVE_TOOL_AUTO_ALLOWED',
      };
    }
    return {
      action: 'ask',
      riskLevel: 'high',
      reason: 'UNKNOWN_NATIVE_TOOL_REVIEW',
      argumentSummary: toolName,
    };
  }

  if (isShell) {
    if (!profile.allowNativeShell) {
      return {
        action: 'deny',
        denialCode: profile.shellDisabledReason === 'approval_policy' ? 'approval_unavailable' : 'shell_disabled',
        reason: 'Native shell execution is disabled for this execution profile.',
      };
    }
    const cmd = rawCmd;
    if (!profile.computerUseEnabled) {
      const bypass = detectDesktopInputShellBypass(cmd);
      if (bypass) {
        return {
          action: 'deny',
          denialCode: 'computer_use_disabled',
          reason: `DESKTOP_INPUT_SHELL_BLOCKED: Desktop GUI input automation (${bypass.reason}) is blocked while Computer Use is disabled. Call open_settings_link({ scope: "settings", page: "browser", target: "local.computerUse" }) to guide the user to enable Computer Use.`,
        };
      }
    }
    const headlessChrome = detectMacosHeadlessChromeShell(cmd, platform);
    if (headlessChrome) {
      return {
        action: 'deny',
        denialCode: 'headless_chrome_blocked',
        reason: `MACOS_HEADLESS_CHROME_BLOCKED: ${headlessChrome.reason} Use built-in tools instead: html_preview, docs_render_pdf, or browser_screenshot.`,
      };
    }
    if (profile.denySensitivePaths && !interactiveTrustedOwner) {
      if (RUNTIME_TOKEN_SHELL_RE.test(cmd)) {
        return {
          action: 'deny',
          denialCode: 'runtime_token_protected',
          reason: 'SENSITIVE_PATH_BLOCKED: command references protected runtime OAuth token.',
        };
      }
      if (shellReferencesKeychain(cmd, effectiveShellCwd)) {
        return {
          action: 'deny',
          denialCode: 'keychain_protected',
          reason: 'SENSITIVE_PATH_BLOCKED: command references macOS Keychains.',
        };
      }
      const dataRootDenial = checkShellDataRootDenial(cmd);
      if (dataRootDenial) return dataRootDenial;
      if (!trustedOwnerProfile && (SENSITIVE_SHELL_RE.test(cmd) || requiresSensitivePathPrompt)) {
        if (canPromptEachTimeForDevSensitivePath(profile)) {
          return {
            action: 'ask',
            riskLevel: 'high',
            reason: 'SENSITIVE_CREDENTIAL_PROMPT_EACH_TIME',
            argumentSummary: cmd.slice(0, 240) || toolName,
          };
        }
        return {
          action: 'deny',
          denialCode: 'sensitive_path_protected',
          reason: 'SENSITIVE_PATH_BLOCKED: command references a protected path or credential.',
        };
      }
    }
    const summary = cmd.slice(0, 240) || toolName;
    const shellSafeReadOnlyDirs = [...(profile.readOnlyDirs ?? []), ...(effectiveAllowedSkillDirs ?? [])];
    const assessment = assessShellCommand(cmd, cwd, shellSafeReadOnlyDirs.length ? shellSafeReadOnlyDirs : undefined, {
      cwd: effectiveShellCwd,
      projectProtections: effectiveProjectProtections,
    });

    // Guard real project `.tidehand/` metadata and `immutableDirs` via canonical path-anchored
    // inspection — never matching non-project paths such as `~/.tidehand` or unrelated substrings.
    // Under interactive Owner `trusted`, strictly read-only access is allowed (unless explicitly
    // restricted by session/scope flags), while any mutation, deletion, or unverified dynamic command
    // always requires explicit high-risk confirmation.
    const projectProtection = assessment.projectProtection;
    const allowMetadataReadOnly = interactiveTrustedOwner && profile.allowProjectMetadataReadOnly !== false;
    const requiresProjectProtectedApproval = Boolean(
      projectProtection &&
        (projectProtection.hasMutationOrUnverified ||
          (projectProtection.hasMetadataReadOnly && !allowMetadataReadOnly)),
    );
    if (requiresProjectProtectedApproval && projectProtection) {
      const reasonCode = projectProtection.hasMutationOrUnverified
        ? (projectProtection.mutationReasonCodes[0] ?? 'SHELL_PROJECT_METADATA')
        : (projectProtection.readReasonCodes[0] ?? 'SHELL_PROJECT_METADATA_READ');
      const projectProtectedTargets = buildVisibleProjectProtectedTargets(projectProtection, {
        nonOwner: profile.nonOwner,
      });
      return {
        action: 'ask',
        riskLevel: 'high',
        reason: reasonCode,
        argumentSummary: summary,
        ...(projectProtectedTargets ? { projectProtectedTargets } : {}),
      };
    }

    if (!trustedOwnerProfile && assessment.promptEachTime === true) {
      return {
        action: 'ask',
        riskLevel: 'high',
        reason: 'ENV_DUMP_CONFIRM',
        argumentSummary: summary,
      };
    }

    if (!trustedOwnerProfile && assessment.risk === 'dangerous_blocked') {
      const blockReasons = assessment.reasons;
      return {
        action: 'ask',
        riskLevel: 'high',
        reason: blockReasons.join('; ') || 'High-risk shell command requires explicit owner approval.',
        argumentSummary: summary,
      };
    }

    const outsidePath = paths.find((p) => !isWithinWorkspace(p, cwd));
    if (outsidePath && profile.requireHostApprovalForExternalWrite && !trustedOwnerProfile) {
      return {
        action: 'ask',
        riskLevel: 'high',
        reason: `Command targets path outside workspace (${outsidePath}).`,
        argumentSummary: summary,
      };
    }

    if (profile.permissionPolicy === 'ask') {
      return {
        action: 'ask',
        riskLevel: 'medium',
        reason: 'BOT permission policy requires approval before running shell commands.',
        argumentSummary: summary,
        ...(assessment.prefixKey
          ? {
              sessionScopeKey: assessment.prefixKey,
              sessionScopeLabel: `Shell (${assessment.prefixLabel ?? assessment.prefixKey})`,
            }
          : {}),
      };
    }

    if (profile.permissionPolicy === 'workspace_auto') {
      if (assessment.risk === 'safe_readonly') {
        return { action: 'allow' };
      }
      const touchesSensitiveOrSkill =
        shellTouchesSensitiveTarget(
          cmd,
          effectiveDataRoot,
          effectiveShellCwd,
          cwd,
          profile.allowedReadFiles,
          effectiveAllowedDataRootReadDirs.length ? effectiveAllowedDataRootReadDirs : undefined,
        ) || shellTouchesWorkspaceSkillPath(cmd, effectiveShellCwd);
      const touchesOutside =
        Boolean(outsidePath) ||
        shellSegmentsReferenceOutsideWorkspace(assessment.segments, cwd, cwd, profile.writableDirs ?? []);
      if (
        canAutoAllowSandboxedWorkspaceShell({
          permissionPolicy: profile.permissionPolicy,
          nonOwnerRun: profile.nonOwner,
          isGroupChannel: profile.isGroupChannel === true,
          isNativeGroupChat: profile.isNativeGroupChat === true,
          privateOwnerGroup: profile.privateOwnerGroup === true,
          planMode: profile.planMode,
          osOfflineSandboxActive: osOfflineSandboxActive === true,
          allowNetwork: false,
          hasVaultEnv: false,
          assessmentRisk: assessment.risk,
          touchesOutsideWorkspace: touchesOutside,
          touchesSensitiveTarget: touchesSensitiveOrSkill,
          hasNetworkIntent: assessment.hasNetworkIntent === true,
        })
      ) {
        return { action: 'allow' };
      }
      return {
        action: 'ask',
        riskLevel: 'medium',
        reason: assessment.reasons.join('; ') || 'Non-readonly shell command requires owner approval.',
        argumentSummary: summary,
        ...(assessment.prefixKey
          ? {
              sessionScopeKey: assessment.prefixKey,
              sessionScopeLabel: `Shell (${assessment.prefixLabel ?? assessment.prefixKey})`,
            }
          : {}),
      };
    }

    // `trusted` policy: safe_readonly and workspace_write inside workspace are permitted;
    // dangerous_blocked and sensitive targets were already gated above.
    return { action: 'allow' };
  }

  // File / directory / search tools
  const authorizedReadDirs = [
    cwd,
    ...(profile.readOnlyDirs ?? []),
    ...(profile.writableDirs ?? []),
    ...(effectiveAllowedSkillDirs ?? []),
  ];
  const authorizedWriteDirs = [cwd, ...(profile.writableDirs ?? [])];
  const outsideReadPath = paths.find((p) => !isWithinAnyDir(p, authorizedReadDirs));
  const outsideWritePath = paths.find(
    (p) =>
      !isWithinAnyDir(p, authorizedWriteDirs) ||
      isBlockedByMoreSpecificReadOnlyDir(p, authorizedWriteDirs, profile.readOnlyDirs),
  );
  const summary = paths.length > 0 ? paths.join(', ').slice(0, 240) : toolName;

  if (requiresSensitivePathPrompt) {
    return {
      action: 'ask',
      riskLevel: 'high',
      reason: 'SENSITIVE_CREDENTIAL_PROMPT_EACH_TIME',
      argumentSummary: summary,
    };
  }

  if (!isWrite) {
    if (!outsideReadPath) return { action: 'allow' };
    if (
      profile.allowedReadFiles?.length &&
      paths.every(
        (p) =>
          isWithinAnyDir(p, authorizedReadDirs) ||
          profile.allowedReadFiles!.some((allowed) => resolveRealOrParent(allowed) === resolveRealOrParent(p)),
      )
    ) {
      return { action: 'allow' };
    }
    if (trustedOwnerProfile) return { action: 'allow' };
    return {
      action: 'ask',
      riskLevel: 'medium',
      reason: `Read access outside bound workspace (${outsideReadPath}) requires owner approval.`,
      argumentSummary: summary,
    };
  }

  // Write tool
  if (outsideWritePath) {
    if (trustedOwnerProfile) {
      return { action: 'allow' };
    }
    if (profile.requireHostApprovalForExternalWrite) {
      return {
        action: 'ask',
        riskLevel: 'high',
        reason: `Write outside bound workspace (${outsideWritePath}) requires owner approval.`,
        argumentSummary: summary,
      };
    }
    return { action: 'allow' };
  }

  if (!trustedOwnerProfile) {
    const protectedSkillWrite = paths.find((p) => {
      const resolvedTarget = resolveRealOrParent(p);
      return authorizedWriteDirs.some((dir) => {
        if (!dir?.trim()) return false;
        const rel = relative(resolveRealOrParent(dir), resolvedTarget).replace(/\\/g, '/');
        return !rel.startsWith('..') && !isAbsolute(rel) && isWorkspaceSkillConfigPath(rel);
      });
    });
    if (protectedSkillWrite) {
      return {
        action: 'ask',
        riskLevel: 'high',
        reason: `Modifying project skill files (.agents/skills or .claude/skills) requires owner approval.`,
        argumentSummary: summary,
      };
    }
  }

  if (profile.permissionPolicy === 'ask') {
    return {
      action: 'ask',
      riskLevel: 'medium',
      reason: 'BOT permission policy requires approval before modifying workspace files.',
      argumentSummary: summary,
      sessionScopeKey: 'workspace:edit',
      sessionScopeLabel: 'Edit workspace files',
    };
  }

  return { action: 'allow' };
}

/**
 * Removes TideHand MCP bridge file/shell tools that duplicate native CLI tools
 * already enabled for the selected runtime under the active execution profile.
 */
export function filterRedundantHostTools(
  tools: ToolDefinition[],
  profile: ToolExecutionProfile | undefined,
  runtimeKind: Kind,
): ToolDefinition[] {
  if (!profile || !NATIVE_CLI_ALIGNED_KINDS.has(runtimeKind) || !profile.allowNativeFileTools) {
    return tools;
  }
  const descriptor = getHarnessDescriptor(runtimeKind);
  const supersededFileTools = descriptor.nativeSupersededFileTools
    ? new Set(descriptor.nativeSupersededFileTools)
    : NATIVE_REDUNDANT_FILE_TOOLS;
  return tools.filter((tool) => {
    if (supersededFileTools.has(tool.name)) return false;
    if (profile.allowNativeShell && NATIVE_REDUNDANT_SHELL_TOOLS.has(tool.name)) return false;
    return true;
  });
}
