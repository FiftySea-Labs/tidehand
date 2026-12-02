import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, normalize, relative, resolve } from 'node:path';
import type { Data, PreparedRun, Run, ToolDefinition } from '../../shared/host';
import type { Kind } from './types';

export type ToolExecutionMode = 'native_owner' | 'native_confined_workspace' | 'host_controlled_strict';

export type BotPermissionPolicy = 'ask' | 'workspace_auto' | 'full_access';

export interface ToolExecutionProfile {
  mode: ToolExecutionMode;
  allowNativeFileTools: boolean;
  allowNativeShell: boolean;
  allowNativeWeb: boolean;
  workspacePath?: string;
  permissionPolicy: BotPermissionPolicy;
  planMode: boolean;
  denySensitivePaths: boolean;
  requireHostApprovalForExternalWrite: boolean;
  failClosedOnApproval: boolean;
}

export interface NativeToolDecision {
  action: 'allow' | 'deny' | 'ask';
  reason?: string;
  riskLevel?: 'low' | 'medium' | 'high';
  argumentSummary?: string;
}

/**
 * Engines whose native CLI file/shell tools align cleanly with TideHand's
 * host-enforced permission & sandbox boundaries in Phase 1 (Batch 2B).
 */
export const NATIVE_CLI_ALIGNED_KINDS = new Set<Kind>(['claude', 'codex']);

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

const SENSITIVE_DIR_SEGMENTS = new Set(['.ssh', '.gnupg', '.aws', '.kube']);

const DANGEROUS_SHELL_PATTERNS: RegExp[] = [
  /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+\/(?:\s|$)/u,
  /\brm\s+-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*\s+\/(?:\s|$)/u,
  /\bsudo\b/u,
  /\bmkfs(?:\.[a-z0-9]+)?\b/u,
  /\bdd\s+if=/u,
  /\bcurl\b[^|\n]*\|\s*(?:ba|z|da)?sh\b/u,
  /\bwget\b[^|\n]*\|\s*(?:ba|z|da)?sh\b/u,
  /\bgit\s+push\s+[^\n]*(?:--force|-f)\b/u,
  /\bchmod\s+777\b/u,
];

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
export function isSensitivePath(targetPath: string, dataRoot?: string, workspacePath?: string): boolean {
  const resolved = resolveRealOrParent(targetPath);
  const inOwnWorkspace = workspacePath ? isWithinWorkspace(resolved, workspacePath) : false;
  if (dataRoot && isWithinWorkspace(resolved, dataRoot) && !inOwnWorkspace) return true;

  const segments = resolved.split(/[/\\]+/u).filter(Boolean);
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
    const seg = segments[i]!;
    if (SENSITIVE_DIR_SEGMENTS.has(seg)) return true;
    if (seg === '.docker' && segments[i + 1] === 'config.json') return true;
    if (seg === '.git' && segments[i + 1] === 'hooks') return true;
  }

  return false;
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

export function isDangerousShellCommand(command: string): boolean {
  return DANGEROUS_SHELL_PATTERNS.some((pattern) => pattern.test(command));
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
 * - Non-owner remote members, external IM group chats, native group chats,
 *   memory reviews, follow-ups, and workspace-less runs ALWAYS receive
 *   `host_controlled_strict`.
 * - Headless flows, unattended schedules, and async background delegations
 *   receive `native_confined_workspace` (workspace-only, fail-closed on approval).
 * - Owner 1:1 interactive conversations with a bound workspace receive
 *   `native_owner` (governed by `permissionPolicy` and `planMode`).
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
  const permissionPolicy: BotPermissionPolicy =
    rawPolicy === 'ask' || rawPolicy === 'full_access' || rawPolicy === 'workspace_auto' ? rawPolicy : 'workspace_auto';
  const workspacePath =
    typeof meta.workspacePath === 'string' && meta.workspacePath.trim().length > 0
      ? meta.workspacePath.trim()
      : undefined;

  const isGroupChannel = run.request.origin?.kind === 'channel' && run.request.origin?.chatType === 'group';
  const isNativeGroupChat =
    run.request.origin?.isGroupChat === true ||
    Boolean(run.request.target.groupChatId) ||
    run.request.trigger === 'group_message';
  const isInternalMetaRun = run.request.trigger === 'memory_review' || run.request.trigger === 'follow_up';
  const forcedStrict =
    run.request.origin?.toolExecutionMode === 'host_controlled_strict' ||
    meta.toolExecutionMode === 'host_controlled_strict';

  if (nonOwner || isGroupChannel || isNativeGroupChat || isInternalMetaRun || forcedStrict || !workspacePath) {
    return {
      mode: 'host_controlled_strict',
      allowNativeFileTools: false,
      allowNativeShell: false,
      allowNativeWeb,
      permissionPolicy,
      planMode,
      denySensitivePaths: true,
      requireHostApprovalForExternalWrite: true,
      failClosedOnApproval: true,
    };
  }

  const isHeadlessOrBackground =
    run.request.trigger === 'flow_manual' ||
    run.request.trigger === 'object_call' ||
    run.request.trigger === 'schedule' ||
    run.request.trigger === 'schedule_trial' ||
    run.request.origin?.sideThread === true ||
    run.request.origin?.asyncTask === true;

  if (isHeadlessOrBackground) {
    return {
      mode: 'native_confined_workspace',
      allowNativeFileTools: true,
      allowNativeShell: !planMode && permissionPolicy !== 'ask',
      allowNativeWeb,
      workspacePath,
      permissionPolicy,
      planMode,
      denySensitivePaths: true,
      requireHostApprovalForExternalWrite: true,
      failClosedOnApproval: true,
    };
  }

  return {
    mode: 'native_owner',
    allowNativeFileTools: true,
    allowNativeShell: !planMode,
    allowNativeWeb,
    workspacePath,
    permissionPolicy,
    planMode,
    denySensitivePaths: true,
    requireHostApprovalForExternalWrite: permissionPolicy !== 'full_access',
    failClosedOnApproval: false,
  };
}

/**
 * Evaluates a native CLI tool invocation (Claude `canUseTool` or Codex `requestApproval`)
 * against TideHand's unified security and permission policy.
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
  const paths = extractPathsFromToolInput(input, cwd);
  if (profile.denySensitivePaths) {
    for (const target of paths) {
      if (isSensitivePath(target, dataRoot, cwd)) {
        return { action: 'deny', reason: `SENSITIVE_PATH_BLOCKED: access to sensitive path is denied (${target}).` };
      }
    }
  }

  if (isShell) {
    if (!profile.allowNativeShell) {
      return { action: 'deny', reason: 'Native shell execution is disabled for this execution profile.' };
    }
    const cmd = (command ?? (typeof input.command === 'string' ? input.command : '')).trim();
    if (profile.denySensitivePaths && shellTouchesSensitiveTarget(cmd, dataRoot)) {
      return { action: 'deny', reason: 'SENSITIVE_PATH_BLOCKED: command references a protected path or credential.' };
    }
    const summary = cmd.slice(0, 240) || toolName;
    if (isDangerousShellCommand(cmd)) {
      if (profile.failClosedOnApproval) {
        return { action: 'deny', reason: `High-risk shell command blocked in unattended mode: ${summary}` };
      }
      return {
        action: 'ask',
        riskLevel: 'high',
        reason: 'High-risk shell command requires explicit owner approval.',
        argumentSummary: summary,
      };
    }
    if (profile.permissionPolicy === 'ask') {
      if (profile.failClosedOnApproval) {
        return { action: 'deny', reason: 'Shell execution requires interactive approval under ask policy.' };
      }
      return {
        action: 'ask',
        riskLevel: 'medium',
        reason: 'BOT permission policy requires approval before running shell commands.',
        argumentSummary: summary,
      };
    }
    // Check if an explicit cwd outside the workspace was requested.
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
    return { action: 'allow' };
  }

  // File / directory / search tools
  const outsidePath = paths.find((p) => !isWithinWorkspace(p, cwd));
  const summary = paths.length > 0 ? paths.join(', ').slice(0, 240) : toolName;

  if (!isWrite) {
    if (!outsidePath) return { action: 'allow' };
    if (profile.mode === 'native_confined_workspace') {
      return { action: 'deny', reason: `Read outside bound workspace is denied in confined mode: ${outsidePath}` };
    }
    if (profile.permissionPolicy === 'full_access') return { action: 'allow' };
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

  if (profile.permissionPolicy === 'ask') {
    if (profile.failClosedOnApproval) {
      return { action: 'deny', reason: 'Workspace write requires interactive approval under ask policy.' };
    }
    return {
      action: 'ask',
      riskLevel: 'medium',
      reason: 'BOT permission policy requires approval before modifying workspace files.',
      argumentSummary: summary,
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
