import { isAbsolute } from 'node:path';
import type { Data } from '../../shared/host';
import { isSensitivePath, isTrustedOwnerExecutionProfile, type ToolExecutionProfile } from './execution-profile';
import { record } from './types';

const CLAUDE_READONLY_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead']);
const CLAUDE_SAFE_STATEFUL_TOOLS = new Set(['TodoWrite', 'BashOutput', 'KillShell', 'KillBash']);
const CLAUDE_WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const CLAUDE_SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

export function classifyClaudeNativeTool(toolName: string): {
  isWrite: boolean;
  isShell: boolean;
  isUnknownTool: boolean;
} {
  const isShell = CLAUDE_SHELL_TOOLS.has(toolName);
  const isWrite = CLAUDE_WRITE_TOOLS.has(toolName);
  const isKnownSafe =
    CLAUDE_READONLY_TOOLS.has(toolName) ||
    CLAUDE_SAFE_STATEFUL_TOOLS.has(toolName) ||
    toolName.startsWith('mcp__tidehand__');
  return {
    isWrite,
    isShell,
    isUnknownTool: !isShell && !isWrite && !isKnownSafe,
  };
}

export const CLAUDE_ALWAYS_DISALLOWED = [
  'EnterPlanMode',
  'ExitPlanMode',
  'AskUserQuestion',
  'NotebookEdit',
  'Task',
  'Agent',
  'CronCreate',
  'CronDelete',
  'CronList',
  'ScheduleWakeup',
  'RemoteTrigger',
  'ListAgents',
  'Workflow',
  'WebFetch',
];

/**
 * Builds Claude Code's native OS sandbox settings for non-trusted native shell sessions.
 * Keeps `autoAllowBashIfSandboxed: false` so TideHand's permission policy remains authoritative.
 */
export function buildClaudeSandboxSettings(
  profile: ToolExecutionProfile | undefined,
  options?: { platform?: NodeJS.Platform; dataRoot?: string },
): Data | undefined {
  if (
    !profile ||
    profile.nonOwner ||
    profile.mode === 'host_controlled_strict' ||
    !profile.allowNativeFileTools ||
    !profile.allowNativeShell ||
    !profile.workspacePath
  ) {
    return undefined;
  }
  if (isTrustedOwnerExecutionProfile(profile) && !profile.planMode && profile.allowNativeFileWrites !== false) {
    return undefined;
  }
  const cwd = profile.workspacePath;
  const effectiveDataRoot = options?.dataRoot ?? profile.dataRoot;
  const allowWrite: string[] = [];
  if (profile.allowNativeFileWrites !== false) {
    const seen = new Set<string>();
    const addPath = (raw: string | undefined) => {
      const trimmed = raw?.trim();
      if (!trimmed || seen.has(trimmed)) return;
      if (trimmed !== cwd && (!isAbsolute(trimmed) || isSensitivePath(trimmed, effectiveDataRoot, cwd))) return;
      seen.add(trimmed);
      allowWrite.push(trimmed);
    };
    addPath(cwd);
    for (const dir of profile.writableDirs ?? []) addPath(dir);
  }
  const platform = options?.platform ?? process.platform;
  const offlineWorkspaceAuto = profile.permissionPolicy === 'workspace_auto';
  return {
    enabled: true,
    autoAllowBashIfSandboxed: false,
    allowUnsandboxedCommands: false,
    failIfUnavailable: platform === 'darwin',
    filesystem: {
      allowWrite,
    },
    ...(offlineWorkspaceAuto ? { network: { allowedDomains: [] } } : {}),
  };
}

/**
 * Returns true only when Claude Code's OS sandbox is configured fail-closed with
 * offline network denial (`network.allowedDomains: []`) for an owner `workspace_auto`
 * shell session.
 */
export function isClaudeOfflineSandboxActive(
  sandbox: Data | undefined,
  profile: ToolExecutionProfile | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!sandbox || !profile) return false;
  if (sandbox.enabled !== true || sandbox.allowUnsandboxedCommands !== false) return false;
  if ((platform !== 'darwin' && platform !== 'linux') || sandbox.failIfUnavailable !== true) return false;
  const network = record(sandbox.network);
  const allowedDomains = Array.isArray(network.allowedDomains) ? network.allowedDomains : undefined;
  if (!allowedDomains || allowedDomains.length > 0) return false;
  return Boolean(
    !profile.nonOwner &&
      profile.mode !== 'host_controlled_strict' &&
      profile.permissionPolicy === 'workspace_auto' &&
      !profile.planMode &&
      profile.allowNativeShell &&
      profile.allowNativeFileWrites !== false,
  );
}
