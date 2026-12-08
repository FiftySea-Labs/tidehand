import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, normalize, relative, resolve } from 'node:path';
import type { Data, ExecutorPermissionPolicy, Item, PreparedRun, Run, Store, ToolDefinition } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { detectDesktopInputShellBypass } from '../capabilities/desktop-input-guard';
import { isUnattendedFailClosedRun } from '../policy/run-origin';
import { isSensitivePath, isWithinWorkspace, resolveRealOrParent, SENSITIVE_SHELL_RE } from '../policy/sensitive-paths';
import { assessShellCommand } from '../policy/shell-guard';
import { isSegmentSeparator, tokenizeShell } from '../policy/shell-guard/parser';
import { isWorkspaceSkillConfigPath } from '../policy/skill-paths';
import { isNonOwnerChannelOrigin } from '../policy/trusted-policy';
import { extractRawPathsFromInput } from './acp/protocol';
import { listNativeCliAlignedKinds } from './harness-descriptors';
import type { Connection, Kind } from './types';

export { isNonOwnerChannelOrigin, isSensitivePath, isWithinWorkspace };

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
  dataRoot?: string;
  allowedReadFiles?: readonly string[];
  readOnlyDirs?: readonly string[];
  writableDirs?: readonly string[];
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

const TIDEHAND_DB_RE = /\btidehand\.db(?:-wal|-shm)?\b/i;

function expandHomeToken(token: string, home: string): string {
  if (token === '~' || token === '$HOME' || token === '$' + '{HOME}') return home;
  if (token.startsWith('~/')) return resolve(home, token.slice(2));
  return token.replace(/\$\{HOME\}|\$HOME(?=$|[\\/])/g, home);
}

/**
 * Token-level check for whether a shell command references TideHand's internal
 * `dataRoot` (including via concatenated quotes, `$HOME`, `cd` chains, or relative
 * `..` traversal) outside the executor's own workspace.
 */
export function shellReferencesDataRoot(
  command: string,
  dataRoot: string | undefined,
  cwd: string,
  ownWorkspacePath?: string,
): boolean {
  if (!command.trim()) return false;
  if (TIDEHAND_DB_RE.test(command)) return true;
  if (!dataRoot) return false;

  const realDataRoot = resolveRealOrParent(dataRoot);
  const realOwnWorkspace = ownWorkspacePath ? resolveRealOrParent(ownWorkspacePath) : undefined;
  const home = homedir();

  const matchesDataRootOutsideOwn = (candidate: string): boolean => {
    const resolved = resolveRealOrParent(candidate);
    if (!isWithinWorkspace(resolved, realDataRoot)) return false;
    if (realOwnWorkspace && isWithinWorkspace(resolved, realOwnWorkspace)) return false;
    return true;
  };

  const { tokens } = tokenizeShell(command);
  let trackedCwd = resolve(cwd);
  let segmentWords: string[] = [];

  const flushSegment = (): boolean => {
    if (segmentWords.length === 0) return false;
    const [cmdWord, ...rest] = segmentWords;
    if (cmdWord === 'cd') {
      const targetArg = rest.find((arg) => !arg.startsWith('-'));
      const nextDir = !targetArg ? home : resolve(trackedCwd, expandHomeToken(targetArg, home));
      trackedCwd = nextDir;
      if (matchesDataRootOutsideOwn(trackedCwd)) return true;
    }
    for (const rawWord of segmentWords) {
      if (!rawWord) continue;
      if (TIDEHAND_DB_RE.test(rawWord)) return true;
      const expanded = expandHomeToken(rawWord, home);
      if (expanded.includes(dataRoot) || expanded.includes(realDataRoot)) {
        if (
          !realOwnWorkspace ||
          (!expanded.includes(realOwnWorkspace) && !(ownWorkspacePath && expanded.includes(ownWorkspacePath)))
        ) {
          return true;
        }
      }
      if (expanded.includes('/') || expanded.includes('\\') || expanded.startsWith('.') || isAbsolute(expanded)) {
        const candidatePath = isAbsolute(expanded) ? expanded : resolve(trackedCwd, expanded);
        if (matchesDataRootOutsideOwn(candidatePath)) return true;
      }
    }
    segmentWords = [];
    return false;
  };

  for (const tok of tokens) {
    if (tok.kind === 'op') {
      if (isSegmentSeparator(tok.value)) {
        if (flushSegment()) return true;
      }
      continue;
    }
    segmentWords.push(tok.value);
  }
  if (flushSegment()) return true;

  // Substring fallback for unparseable / obfuscated command lines.
  const rawMatchesDataRoot = command.includes(dataRoot) || command.includes(realDataRoot);
  if (rawMatchesDataRoot) {
    const onlyOwnWorkspace =
      Boolean(realOwnWorkspace) &&
      (command.includes(realOwnWorkspace!) || (ownWorkspacePath ? command.includes(ownWorkspacePath) : false));
    if (!onlyOwnWorkspace) return true;
  }
  const dataRootBase = basename(realDataRoot);
  if (
    dataRootBase &&
    dataRootBase.length >= 4 &&
    command.includes(dataRootBase) &&
    /\b(?:vault|bots|schedules|attention_requests)\b/i.test(command) &&
    (!realOwnWorkspace || !command.includes(realOwnWorkspace))
  ) {
    return true;
  }
  return false;
}

function shellTouchesSensitiveTarget(
  command: string,
  dataRoot: string | undefined,
  cwd: string,
  ownWorkspacePath?: string,
): boolean {
  if (SENSITIVE_SHELL_RE.test(command)) return true;
  if (shellReferencesDataRoot(command, dataRoot, cwd, ownWorkspacePath)) return true;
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
  readOnlyDirs?: readonly string[];
  writableDirs?: readonly string[];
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
  const dataRoot =
    typeof meta.dataRoot === 'string' && meta.dataRoot.trim().length > 0 ? meta.dataRoot.trim() : undefined;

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
      ...(dataRoot ? { dataRoot } : {}),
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
  const metaReadOnlyDirs = Array.isArray(prepared.metadata?.readOnlyDirs)
    ? (prepared.metadata.readOnlyDirs as string[]).filter(
        (p): p is string => typeof p === 'string' && p.trim().length > 0,
      )
    : [];
  const metaWritableDirs = Array.isArray(prepared.metadata?.writableDirs)
    ? (prepared.metadata.writableDirs as string[]).filter(
        (p): p is string => typeof p === 'string' && p.trim().length > 0,
      )
    : [];
  const writableDirs = [...new Set([...(params.writableDirs ?? []), ...metaWritableDirs])];
  const readOnlyDirs = [...new Set([...(params.readOnlyDirs ?? []), ...metaReadOnlyDirs])].filter(
    (ro) => !isWithinWorkspace(ro, workspacePath) && !writableDirs.some((w) => isWithinWorkspace(ro, w)),
  );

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
      ...(dataRoot ? { dataRoot } : {}),
      ...(allowedReadFiles?.length ? { allowedReadFiles } : {}),
      ...(readOnlyDirs.length ? { readOnlyDirs } : {}),
      ...(writableDirs.length ? { writableDirs } : {}),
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
      ...(dataRoot ? { dataRoot } : {}),
      ...(allowedReadFiles?.length ? { allowedReadFiles } : {}),
      ...(readOnlyDirs.length ? { readOnlyDirs } : {}),
      ...(writableDirs.length ? { writableDirs } : {}),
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
    ...(dataRoot ? { dataRoot } : {}),
    ...(allowedReadFiles?.length ? { allowedReadFiles } : {}),
    ...(readOnlyDirs.length ? { readOnlyDirs } : {}),
    ...(writableDirs.length ? { writableDirs } : {}),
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
  isUnknownTool?: boolean;
  input: Data;
  command?: string;
  dataRoot?: string;
}): NativeToolDecision {
  const { profile, toolName, isWrite, isShell, isUnknownTool, input, command, dataRoot } = params;

  if (profile.mode === 'host_controlled_strict' || !profile.allowNativeFileTools || !profile.workspacePath) {
    return { action: 'deny', reason: 'Native CLI tools are disabled in host_controlled_strict mode.' };
  }

  if (isUnknownTool) {
    if (profile.planMode || profile.failClosedOnApproval) {
      return {
        action: 'deny',
        reason: `UNKNOWN_NATIVE_TOOL_BLOCKED: unclassified built-in tool "${toolName}" is blocked in Plan Mode or unattended runs.`,
      };
    }
    return {
      action: 'ask',
      riskLevel: 'high',
      reason: 'UNKNOWN_NATIVE_TOOL_REVIEW',
      argumentSummary: toolName,
    };
  }

  if (profile.planMode && (isWrite || isShell)) {
    return { action: 'deny', reason: 'PLAN_MODE_READ_ONLY: write and shell operations are disabled in Plan Mode.' };
  }

  const cwd = profile.workspacePath;
  const effectiveDataRoot = dataRoot ?? profile.dataRoot;
  const trustedNativeOwner =
    profile.mode === 'native_owner' && !profile.nonOwner && profile.permissionPolicy === 'trusted';
  const paths = extractPathsFromToolInput(input, cwd);
  if (profile.denySensitivePaths) {
    const readAllowlist = !isWrite ? profile.allowedReadFiles : undefined;
    const allowSafeSshConfig = !isWrite && trustedNativeOwner;
    for (const target of paths) {
      if (isSensitivePath(target, effectiveDataRoot, cwd, readAllowlist, { allowSafeSshConfig })) {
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
        if (shellReferencesDataRoot(cmd, effectiveDataRoot, cwd, cwd)) {
          return { action: 'deny', reason: 'SENSITIVE_PATH_BLOCKED: command references TideHand internal data root.' };
        }
      } else if (shellTouchesSensitiveTarget(cmd, effectiveDataRoot, cwd, cwd)) {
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
  const authorizedReadDirs = [cwd, ...(profile.readOnlyDirs ?? []), ...(profile.writableDirs ?? [])];
  const authorizedWriteDirs = [cwd, ...(profile.writableDirs ?? [])];
  const outsideReadPath = paths.find((p) => !isWithinAnyDir(p, authorizedReadDirs));
  const outsideWritePath = paths.find(
    (p) =>
      !isWithinAnyDir(p, authorizedWriteDirs) ||
      isBlockedByMoreSpecificReadOnlyDir(p, authorizedWriteDirs, profile.readOnlyDirs),
  );
  const summary = paths.length > 0 ? paths.join(', ').slice(0, 240) : toolName;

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
    if (profile.mode === 'native_confined_workspace') {
      if (profile.failClosedOnApproval) {
        return {
          action: 'deny',
          reason: `Read outside bound workspace is denied in confined mode: ${outsideReadPath}`,
        };
      }
      return {
        action: 'ask',
        riskLevel: 'medium',
        reason: `Read outside bound workspace (${outsideReadPath}) requires owner approval.`,
        argumentSummary: summary,
      };
    }
    if (profile.permissionPolicy === 'trusted') return { action: 'allow' };
    return {
      action: 'ask',
      riskLevel: 'medium',
      reason: `Read access outside bound workspace (${outsideReadPath}) requires owner approval.`,
      argumentSummary: summary,
    };
  }

  // Write tool
  if (outsideWritePath) {
    if (profile.failClosedOnApproval) {
      return {
        action: 'deny',
        reason: `Write outside bound workspace is denied in confined mode: ${outsideWritePath}`,
      };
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

  if (profile.permissionPolicy !== 'trusted') {
    const protectedSkillWrite = paths.find((p) => {
      const resolvedTarget = resolveRealOrParent(p);
      return authorizedWriteDirs.some((dir) => {
        if (!dir?.trim()) return false;
        const rel = relative(resolveRealOrParent(dir), resolvedTarget).replace(/\\/g, '/');
        return !rel.startsWith('..') && !isAbsolute(rel) && isWorkspaceSkillConfigPath(rel);
      });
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

export interface DispatchConnectionAvailability {
  getUnavailableConnectionIds?: () => Iterable<string>;
  getRevokedConnectionIds?: () => Iterable<string>;
}

const OFFLINE_CONNECTION_ERROR_CODES = new Set(['HOST_OFFLINE', 'PEER_OFFLINE', 'MODEL_HOST_OFFLINE']);
const REVOKED_CONNECTION_ERROR_CODES = new Set(['MODEL_ACCESS_REVOKED', 'DEVICE_REVOKED', 'ACCESS_REVOKED']);

/**
 * Computes live offline/unavailable and access-revoked connection ID sets from
 * persisted connection state (`enabled`, `authStatus`, `error`), run metadata,
 * and optional runtime availability hooks so `routes.resolve(...)` failover runs
 * against authoritative production state.
 */
export function collectConnectionAvailabilityState(
  store: Store,
  preparedMetadata?: Data,
  availability?: DispatchConnectionAvailability,
  runtimeUnavailable?: ReadonlySet<string>,
  runtimeRevoked?: ReadonlySet<string>,
  connectionTable = 'model_connections',
): { unavailableConnectionIds: Set<string>; revokedConnectionIds: Set<string> } {
  const unavailableConnectionIds = new Set<string>(runtimeUnavailable);
  const revokedConnectionIds = new Set<string>(runtimeRevoked);

  for (const conn of store.list<Connection>(connectionTable)) {
    if (conn.removed || conn.enabled === false) continue;
    const errCode = typeof conn.error === 'string' ? conn.error.trim() : '';
    if (!errCode) continue;
    if (REVOKED_CONNECTION_ERROR_CODES.has(errCode)) {
      revokedConnectionIds.add(conn.id);
      continue;
    }
    if (OFFLINE_CONNECTION_ERROR_CODES.has(errCode)) {
      unavailableConnectionIds.add(conn.id);
    }
  }

  for (const [list, target] of [
    [preparedMetadata?.unavailableConnectionIds, unavailableConnectionIds],
    [preparedMetadata?.revokedConnectionIds, revokedConnectionIds],
  ] as const) {
    if (Array.isArray(list)) {
      for (const id of list) {
        if (typeof id === 'string' && id.trim()) target.add(id.trim());
      }
    }
  }
  if (availability?.getUnavailableConnectionIds) {
    for (const id of availability.getUnavailableConnectionIds()) {
      if (typeof id === 'string' && id.trim()) unavailableConnectionIds.add(id.trim());
    }
  }
  if (availability?.getRevokedConnectionIds) {
    for (const id of availability.getRevokedConnectionIds()) {
      if (typeof id === 'string' && id.trim()) revokedConnectionIds.add(id.trim());
    }
  }
  return { unavailableConnectionIds, revokedConnectionIds };
}

/**
 * Projects active non-rule directory grants for an executor into read-only and
 * writable directory lists after verifying realpath and `dev:ino` `resourceIdentity`.
 * Any read-only directory already covered by a writable grant or `workspacePath` is excluded.
 */
export function collectVerifiedGrantedDirs(
  store: Store,
  executor: { kind: string; id: string },
  nowMs = Date.now(),
  workspacePath?: string,
): { readOnlyDirs: string[]; writableDirs: string[] } {
  const rawReadOnlyDirs = new Set<string>();
  const writableDirsSet = new Set<string>();
  for (const grant of store.list<
    Item & {
      executor?: { kind?: string; id?: string };
      toolName?: string;
      resourcePath?: string;
      resourceIdentity?: string;
      access?: string;
      ruleId?: string;
      purpose?: string;
      revoked?: boolean;
      expiresAt?: number;
    }
  >(STORE_TABLES.grants)) {
    if (grant.revoked === true) continue;
    if (typeof grant.expiresAt === 'number' && grant.expiresAt <= nowMs) continue;
    if (grant.ruleId || grant.purpose) continue;
    if (grant.executor?.kind !== executor.kind || grant.executor?.id !== executor.id) continue;
    const dir = typeof grant.resourcePath === 'string' ? grant.resourcePath.trim() : '';
    if (!dir) continue;
    let realDir: string;
    try {
      realDir = realpathSync(dir);
      const st = statSync(realDir, { bigint: true });
      if (!st.isDirectory()) continue;
      if (typeof grant.resourceIdentity === 'string' && grant.resourceIdentity.trim()) {
        if (`${String(st.dev)}:${String(st.ino)}` !== grant.resourceIdentity.trim()) continue;
      }
    } catch {
      continue;
    }
    if (grant.toolName === 'write_file' && grant.access === 'write') {
      writableDirsSet.add(realDir);
    } else if (grant.toolName === 'read_file' || grant.access === 'read') {
      rawReadOnlyDirs.add(realDir);
    }
  }
  const writableDirs = [...writableDirsSet];
  const readOnlyDirs = [...rawReadOnlyDirs].filter(
    (ro) =>
      (!workspacePath || !isWithinWorkspace(ro, workspacePath)) && !writableDirs.some((w) => isWithinWorkspace(ro, w)),
  );
  return { readOnlyDirs, writableDirs };
}
