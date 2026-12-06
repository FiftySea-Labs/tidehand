import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, normalize, relative, resolve } from 'node:path';
import type { Data, ExecutorPermissionPolicy, PreparedRun, Run, ToolDefinition } from '../../shared/host';
import { detectDesktopInputShellBypass } from '../capabilities/desktop-input-guard';
import { assessShellCommand } from '../domains/shell-guard';
import { isWorkspaceSkillConfigPath } from '../domains/skill-files';
import { isUnattendedFailClosedRun } from '../domains/trusted-policy';
import { isSafeSshConfigOrPublicKeyPath, SENSITIVE_CREDENTIAL_DIR_SEGMENTS } from '../policy/sensitive-paths';
import { listNativeCliAlignedKinds } from './harness-descriptors';
import type { Kind } from './types';

export type ToolExecutionMode = 'native_owner' | 'native_confined_workspace' | 'host_controlled_strict';

export interface ToolExecutionProfile {
  mode: ToolExecutionMode;
  nonOwner: boolean;
  allowNativeFileTools: boolean;
  allowNativeShell: boolean;
  allowNativeWeb: boolean;
  workspacePath?: string;
  permissionPolicy: ExecutorPermissionPolicy;
  planMode: boolean;
  denySensitivePaths: boolean;
  requireHostApprovalForExternalWrite: boolean;
  failClosedOnApproval: boolean;
  computerUseEnabled?: boolean;
  allowedReadFiles?: readonly string[];
}

export interface NativeToolDecision {
  action: 'allow' | 'deny' | 'ask';
  reason?: string;
  riskLevel?: 'low' | 'medium' | 'high';
  argumentSummary?: string;
  sessionScopeKey?: string;
  sessionScopeLabel?: string;
}

/**
 * Returns true when an external IM channel message comes from a non-owner
 * (including `allowedUsers` guests whose DM carries `isOwner: false`).
 */
export function isNonOwnerChannelOrigin(origin: Data | undefined): boolean {
  return origin?.kind === 'channel' && origin?.isOwner !== true;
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

const SENSITIVE_BASENAMES = new Set([
  '.env',
  '.npmrc',
  '.netrc',
  '.pypirc',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'tidehand.db',
  'tidehand.db-wal',
  'tidehand.db-shm',
]);

const SENSITIVE_DIR_SEGMENTS = SENSITIVE_CREDENTIAL_DIR_SEGMENTS;

const SENSITIVE_SHELL_RE =
  /(?:~\/|\/|^|\s)(?:\.ssh|\.gnupg|\.aws|\.kube|\.netrc|\.npmrc|\.env(?:\.[a-zA-Z0-9_-]+)?|\.git\/hooks|id_rsa|id_ed25519)\b/u;

function resolveRealOrParent(targetPath: string): string {
  const normalized = normalize(resolve(targetPath));
  try {
    if (existsSync(normalized)) return realpathSync(normalized);
    let cursor = dirname(normalized);
    const tail: string[] = [normalized.slice(cursor.length).replace(/^[/\\]+/, '')];
    while (cursor && cursor !== dirname(cursor)) {
      if (existsSync(cursor)) {
        return normalize(resolve(realpathSync(cursor), ...tail));
      }
      const next = dirname(cursor);
      tail.unshift(cursor.slice(next.length).replace(/^[/\\]+/, ''));
      cursor = next;
    }
  } catch {
    // Fall back to normalized absolute path if filesystem inspection fails.
  }
  return normalized;
}

/**
 * Checks whether a path resides strictly inside the bound workspace directory,
 * resolving symlinks to prevent workspace escape.
 */
export function isWithinWorkspace(targetPath: string, workspacePath: string): boolean {
  const resolvedTarget = resolveRealOrParent(targetPath);
  const resolvedRoot = resolveRealOrParent(workspacePath);
  const rel = relative(resolvedRoot, resolvedTarget);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Hard-denies paths touching OS credentials, SSH/GPG keys, dotenv secrets,
 * Git hooks, or TideHand's own application data internals (while permitting
 * normal project files inside the BOT's own managed workspace directory).
 */
export function isSensitivePath(
  targetPath: string,
  dataRoot?: string,
  workspacePath?: string,
  allowedReadFiles?: readonly string[],
  options?: { allowSafeSshConfig?: boolean },
): boolean {
  const resolved = resolveRealOrParent(targetPath);
  if (allowedReadFiles?.length) {
    for (const allowed of allowedReadFiles) {
      if (resolveRealOrParent(allowed) === resolved) return false;
    }
  }
  const inOwnWorkspace = workspacePath ? isWithinWorkspace(resolved, workspacePath) : false;
  if (dataRoot && isWithinWorkspace(resolved, dataRoot) && !inOwnWorkspace) return true;

  const segments = resolved.split(/[/\\]+/u).filter(Boolean);
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (segments[i]!.toLowerCase() === 'library' && segments[i + 1]!.toLowerCase() === 'keychains') {
      return true;
    }
  }

  if (options?.allowSafeSshConfig && isSafeSshConfigOrPublicKeyPath(resolved)) {
    return false;
  }

  const base = segments[segments.length - 1] ?? '';
  const lowerBase = base.toLowerCase();

  if (SENSITIVE_BASENAMES.has(lowerBase)) return true;
  if (lowerBase.startsWith('.env.') && !lowerBase.endsWith('.example') && !lowerBase.endsWith('.template')) {
    return true;
  }
  if (lowerBase.endsWith('.pem') || lowerBase.endsWith('.key') || lowerBase.endsWith('.p12')) {
    return true;
  }

  for (let i = 0; i < segments.length; i += 1) {
    const lowerSeg = segments[i]!.toLowerCase();
    const lowerNext = segments[i + 1]?.toLowerCase();
    if (SENSITIVE_DIR_SEGMENTS.has(lowerSeg)) return true;
    if (lowerSeg === '.docker' && lowerNext === 'config.json') return true;
    if (lowerSeg === '.git' && lowerNext === 'hooks') return true;
  }

  return false;
}

/**
 * Returns `SSH_AUTH_SOCK` from the host environment exclusively for interactive
 * owner 1:1 `trusted` native CLI sessions with shell access enabled (and not in
 * read-only Plan Mode) so `ssh`/`git`/`rsync` can authenticate via ssh-agent.
 */
export function trustedSshAgentEnv(profile?: ToolExecutionProfile): Record<string, string> {
  if (
    profile?.mode !== 'native_owner' ||
    profile.nonOwner ||
    profile.permissionPolicy !== 'trusted' ||
    !profile.allowNativeShell ||
    profile.planMode
  ) {
    return {};
  }
  const sock = process.env.SSH_AUTH_SOCK?.trim();
  return sock ? { SSH_AUTH_SOCK: sock } : {};
}

/**
 * Extracts file or directory paths referenced in native tool arguments and
 * resolves relative paths against the workspace working directory.
 */
export function extractPathsFromToolInput(input: Data, cwd: string): string[] {
  const found: string[] = [];
  const pushString = (val: unknown) => {
    if (typeof val !== 'string') return;
    const trimmed = val.trim();
    if (!trimmed) return;
    found.push(isAbsolute(trimmed) ? normalize(trimmed) : resolve(cwd, trimmed));
  };

  for (const key of ['file_path', 'filePath', 'path', 'notebook_path', 'directory', 'dir', 'target', 'cwd']) {
    pushString(input[key]);
  }
  if (Array.isArray(input.paths)) {
    for (const item of input.paths) pushString(item);
  }
  if (Array.isArray(input.changes)) {
    for (const change of input.changes) {
      if (change && typeof change === 'object') {
        const rec = change as Data;
        pushString(rec.path ?? rec.file_path ?? rec.filePath);
      }
    }
  }
  return [...new Set(found)];
}

function shellTouchesSensitiveTarget(command: string, dataRoot?: string): boolean {
  if (SENSITIVE_SHELL_RE.test(command)) return true;
  if (dataRoot && command.includes(dataRoot)) return true;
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
 *   `native_owner` (governed by `permissionPolicy`, explicit `allowShell`, and `planMode`).
 * - Native Shell is NEVER enabled unless the BOT/Flow explicitly opted into `allowShell: true`.
 */
export function resolveExecutionProfile(params: {
  run: Run;
  prepared: PreparedRun;
  nonOwner: boolean;
}): ToolExecutionProfile {
  const { run, prepared, nonOwner } = params;
  const meta = prepared.metadata ?? {};
  const allowNativeWeb = meta.allowWebSearch === true;
  const planMode = meta.planMode === true;
  const rawPolicy = meta.permissionPolicy;
  const permissionPolicy: ExecutorPermissionPolicy =
    rawPolicy === 'ask' || rawPolicy === 'trusted' || rawPolicy === 'workspace_auto' ? rawPolicy : 'workspace_auto';
  const botAllowShell = meta.allowShell === true;
  const computerUseEnabled = meta.computerUseEnabled === true;
  const workspacePath =
    typeof meta.workspacePath === 'string' && meta.workspacePath.trim().length > 0
      ? meta.workspacePath.trim()
      : undefined;

  const isNonOwnerChannel = isNonOwnerChannelOrigin(run.request.origin);
  const effectiveNonOwner = nonOwner || isNonOwnerChannel;
  const isGroupChannel = run.request.origin?.kind === 'channel' && run.request.origin?.chatType === 'group';
  const isNativeGroupChat =
    run.request.origin?.isGroupChat === true ||
    Boolean(run.request.target.groupChatId) ||
    run.request.trigger === 'group_message';
  const isInternalMetaRun =
    run.request.trigger === 'memory_review' ||
    run.request.trigger === 'memory_curation' ||
    run.request.trigger === 'flow_retrospective' ||
    run.request.trigger === 'follow_up' ||
    (run.request.trigger === 'proactive' && run.request.origin?.kind === 'heartbeat');
  const forcedStrict =
    run.request.origin?.toolExecutionMode === 'host_controlled_strict' ||
    meta.toolExecutionMode === 'host_controlled_strict';

  if (effectiveNonOwner || isGroupChannel || isNativeGroupChat || isInternalMetaRun || forcedStrict || !workspacePath) {
    return {
      mode: 'host_controlled_strict',
      nonOwner: effectiveNonOwner,
      allowNativeFileTools: false,
      allowNativeShell: false,
      allowNativeWeb,
      permissionPolicy,
      planMode,
      denySensitivePaths: true,
      requireHostApprovalForExternalWrite: true,
      failClosedOnApproval: true,
      computerUseEnabled,
    };
  }

  const isOwnerChannelDm =
    run.request.origin?.kind === 'channel' &&
    run.request.origin?.isOwner === true &&
    run.request.origin?.chatType !== 'group';

  const isHeadlessOrBackground =
    run.request.trigger === 'flow_manual' ||
    run.request.trigger === 'object_call' ||
    isUnattendedFailClosedRun(run) ||
    run.request.origin?.sideThread === true ||
    run.request.origin?.asyncTask === true;

  const allowedReadFiles = Array.isArray(prepared.metadata?.runReadFilePaths)
    ? (prepared.metadata.runReadFilePaths as string[]).filter((p): p is string => typeof p === 'string')
    : undefined;

  if (isHeadlessOrBackground) {
    return {
      mode: 'native_confined_workspace',
      nonOwner: false,
      allowNativeFileTools: true,
      allowNativeShell: botAllowShell && !planMode && permissionPolicy !== 'ask',
      allowNativeWeb,
      workspacePath,
      permissionPolicy,
      planMode,
      denySensitivePaths: true,
      requireHostApprovalForExternalWrite: true,
      failClosedOnApproval: true,
      computerUseEnabled,
      ...(allowedReadFiles?.length ? { allowedReadFiles } : {}),
    };
  }

  if (isOwnerChannelDm) {
    return {
      mode: 'native_confined_workspace',
      nonOwner: false,
      allowNativeFileTools: true,
      allowNativeShell: botAllowShell && !planMode && permissionPolicy !== 'ask',
      allowNativeWeb,
      workspacePath,
      permissionPolicy,
      planMode,
      denySensitivePaths: true,
      requireHostApprovalForExternalWrite: true,
      failClosedOnApproval: false,
      computerUseEnabled,
      ...(allowedReadFiles?.length ? { allowedReadFiles } : {}),
    };
  }

  return {
    mode: 'native_owner',
    nonOwner: false,
    allowNativeFileTools: true,
    allowNativeShell: botAllowShell && !planMode,
    allowNativeWeb,
    workspacePath,
    permissionPolicy,
    planMode,
    denySensitivePaths: true,
    requireHostApprovalForExternalWrite: true,
    failClosedOnApproval: false,
    computerUseEnabled,
    ...(allowedReadFiles?.length ? { allowedReadFiles } : {}),
  };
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
  input: Data;
  command?: string;
  dataRoot?: string;
}): NativeToolDecision {
  const { profile, toolName, isWrite, isShell, input, command, dataRoot } = params;

  if (profile.mode === 'host_controlled_strict' || !profile.allowNativeFileTools || !profile.workspacePath) {
    return { action: 'deny', reason: 'Native CLI tools are disabled in host_controlled_strict mode.' };
  }

  if (profile.planMode && (isWrite || isShell)) {
    return { action: 'deny', reason: 'PLAN_MODE_READ_ONLY: write and shell operations are disabled in Plan Mode.' };
  }

  const cwd = profile.workspacePath;
  const trustedNativeOwner =
    profile.mode === 'native_owner' && !profile.nonOwner && profile.permissionPolicy === 'trusted';
  const paths = extractPathsFromToolInput(input, cwd);
  if (profile.denySensitivePaths) {
    const readAllowlist = !isWrite ? profile.allowedReadFiles : undefined;
    const allowSafeSshConfig = !isWrite && trustedNativeOwner;
    for (const target of paths) {
      if (isSensitivePath(target, dataRoot, cwd, readAllowlist, { allowSafeSshConfig })) {
        return { action: 'deny', reason: `SENSITIVE_PATH_BLOCKED: access to sensitive path is denied (${target}).` };
      }
    }
  }

  if (isShell) {
    if (!profile.allowNativeShell) {
      return { action: 'deny', reason: 'Native shell execution is disabled for this execution profile.' };
    }
    const cmd = (command ?? (typeof input.command === 'string' ? input.command : '')).trim();
    if (!profile.computerUseEnabled) {
      const bypass = detectDesktopInputShellBypass(cmd);
      if (bypass) {
        return {
          action: 'deny',
          reason: `DESKTOP_INPUT_SHELL_BLOCKED: Desktop GUI input automation (${bypass.reason}) is blocked while Computer Use is disabled. Call open_settings_link({ scope: "settings", page: "browser", target: "local.computerUse" }) to guide the user to enable Computer Use.`,
        };
      }
    }
    if (profile.denySensitivePaths) {
      if (trustedNativeOwner) {
        if (dataRoot && cmd.includes(dataRoot)) {
          return { action: 'deny', reason: 'SENSITIVE_PATH_BLOCKED: command references TideHand internal data root.' };
        }
      } else if (shellTouchesSensitiveTarget(cmd, dataRoot)) {
        return { action: 'deny', reason: 'SENSITIVE_PATH_BLOCKED: command references a protected path or credential.' };
      }
    }
    const summary = cmd.slice(0, 240) || toolName;
    const assessment = assessShellCommand(cmd, cwd);
    // Allow non-catastrophic shell commands for owner `trusted` profiles across both
    // `native_owner` and `native_confined_workspace` (owner Flows, schedules, owner IM DMs),
    // while strictly preserving catastrophic blocks, sensitive-path denials, and external-write guards.
    // Note: `host_controlled_strict` was already rejected at the top of this function.
    const trustedOwnerProfile = !profile.nonOwner && profile.permissionPolicy === 'trusted';

    if (trustedOwnerProfile ? assessment.catastrophic : assessment.risk === 'dangerous_blocked') {
      const blockReasons = trustedOwnerProfile ? assessment.catastrophicReasons : assessment.reasons;
      if (profile.failClosedOnApproval) {
        return {
          action: 'deny',
          reason: `High-risk shell command blocked in unattended mode: ${blockReasons.join('; ') || summary}`,
        };
      }
      return {
        action: 'ask',
        riskLevel: 'high',
        reason: blockReasons.join('; ') || 'High-risk shell command requires explicit owner approval.',
        argumentSummary: summary,
      };
    }

    const outsidePath = paths.find((p) => !isWithinWorkspace(p, cwd));
    if (outsidePath && profile.requireHostApprovalForExternalWrite) {
      if (profile.failClosedOnApproval) {
        return { action: 'deny', reason: `Command working directory escapes workspace: ${outsidePath}` };
      }
      return {
        action: 'ask',
        riskLevel: 'high',
        reason: `Command targets path outside workspace (${outsidePath}).`,
        argumentSummary: summary,
      };
    }

    if (profile.permissionPolicy === 'ask') {
      if (profile.failClosedOnApproval) {
        return { action: 'deny', reason: 'Shell execution requires interactive approval under ask policy.' };
      }
      const shellScopeKey = assessment.prefixKey ? `native:shell:${assessment.prefixKey}` : undefined;
      return {
        action: 'ask',
        riskLevel: 'medium',
        reason: 'BOT permission policy requires approval before running shell commands.',
        argumentSummary: summary,
        ...(shellScopeKey
          ? { sessionScopeKey: shellScopeKey, sessionScopeLabel: `Shell (${assessment.prefixKey})` }
          : {}),
      };
    }

    if (profile.permissionPolicy === 'workspace_auto') {
      if (assessment.risk === 'safe_readonly') {
        return { action: 'allow' };
      }
      if (profile.failClosedOnApproval) {
        return {
          action: 'deny',
          reason: `Non-readonly shell command blocked in unattended workspace_auto mode: ${assessment.reasons.join('; ') || summary}`,
        };
      }
      const shellScopeKey = assessment.prefixKey ? `native:shell:${assessment.prefixKey}` : undefined;
      return {
        action: 'ask',
        riskLevel: 'medium',
        reason: assessment.reasons.join('; ') || 'Non-readonly shell command requires owner approval.',
        argumentSummary: summary,
        ...(shellScopeKey
          ? { sessionScopeKey: shellScopeKey, sessionScopeLabel: `Shell (${assessment.prefixKey})` }
          : {}),
      };
    }

    // `trusted` policy: safe_readonly and workspace_write inside workspace are permitted;
    // dangerous_blocked and sensitive targets were already gated above.
    return { action: 'allow' };
  }

  // File / directory / search tools
  const outsidePath = paths.find((p) => !isWithinWorkspace(p, cwd));
  const summary = paths.length > 0 ? paths.join(', ').slice(0, 240) : toolName;

  if (!isWrite) {
    if (!outsidePath) return { action: 'allow' };
    if (
      profile.allowedReadFiles?.length &&
      paths.every(
        (p) =>
          isWithinWorkspace(p, cwd) ||
          profile.allowedReadFiles!.some((allowed) => resolveRealOrParent(allowed) === resolveRealOrParent(p)),
      )
    ) {
      return { action: 'allow' };
    }
    if (profile.mode === 'native_confined_workspace') {
      if (profile.failClosedOnApproval) {
        return { action: 'deny', reason: `Read outside bound workspace is denied in confined mode: ${outsidePath}` };
      }
      return {
        action: 'ask',
        riskLevel: 'medium',
        reason: `Read outside bound workspace (${outsidePath}) requires owner approval.`,
        argumentSummary: summary,
      };
    }
    if (profile.permissionPolicy === 'trusted') return { action: 'allow' };
    return {
      action: 'ask',
      riskLevel: 'medium',
      reason: `Read access outside bound workspace (${outsidePath}) requires owner approval.`,
      argumentSummary: summary,
    };
  }

  // Write tool
  if (outsidePath) {
    if (profile.failClosedOnApproval) {
      return { action: 'deny', reason: `Write outside bound workspace is denied in confined mode: ${outsidePath}` };
    }
    if (profile.requireHostApprovalForExternalWrite) {
      return {
        action: 'ask',
        riskLevel: 'high',
        reason: `Write outside bound workspace (${outsidePath}) requires owner approval.`,
        argumentSummary: summary,
      };
    }
    return { action: 'allow' };
  }

  if (profile.permissionPolicy !== 'trusted') {
    const protectedSkillWrite = paths.find((p) => {
      const rel = relative(resolveRealOrParent(cwd), resolveRealOrParent(p)).replace(/\\/g, '/');
      return !rel.startsWith('..') && isWorkspaceSkillConfigPath(rel);
    });
    if (protectedSkillWrite) {
      if (profile.failClosedOnApproval) {
        return {
          action: 'deny',
          reason: `Modifying workspace skill instructions requires owner approval (${protectedSkillWrite}).`,
        };
      }
      return {
        action: 'ask',
        riskLevel: 'high',
        reason: `Modifying project skill files (.agents/skills or .claude/skills) requires owner approval.`,
        argumentSummary: summary,
      };
    }
  }

  if (profile.permissionPolicy === 'ask') {
    if (profile.failClosedOnApproval) {
      return { action: 'deny', reason: 'Workspace write requires interactive approval under ask policy.' };
    }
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
  return tools.filter((tool) => {
    if (NATIVE_REDUNDANT_FILE_TOOLS.has(tool.name)) return false;
    if (profile.allowNativeShell && NATIVE_REDUNDANT_SHELL_TOOLS.has(tool.name)) return false;
    return true;
  });
}
