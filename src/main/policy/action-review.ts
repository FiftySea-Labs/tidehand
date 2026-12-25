import type { ToolDenialCode } from '../../shared/host';
import { isSensitivePath, isZeroFloorProtectedPath } from './sensitive-paths';

export type ActionReviewVerdict = 'auto_approve' | 'prompt' | 'prompt_each_time' | 'hard_deny';

export type PermissionDenialSource = 'policy' | 'user' | 'system';

export interface InteractivePolicyContext {
  readonly mode: 'native_owner' | 'native_confined_workspace' | 'host_controlled_strict';
  readonly nonOwner: boolean;
  readonly isGroupChannel?: boolean;
  readonly isNativeGroupChat?: boolean;
  readonly privateOwnerGroup?: boolean;
  readonly failClosedOnApproval: boolean;
}

/**
 * Returns true strictly for Owner interactive non-strict runs where TideHand can
 * present a live approval card and enforce `prompt-each-time` confirmation for
 * developer credential paths (e.g. `.env`, `.ssh`, `.aws`, `.config/gh`) instead
 * of hard-denying them.
 *
 * Non-owner runs, external IM group channels, shared native group chats, strict
 * controlled profiles, and unattended fail-closed runs ALWAYS return false.
 */
export function canPromptEachTimeForDevSensitivePath(profile: InteractivePolicyContext): boolean {
  if (profile.mode !== 'native_owner') return false;
  if (profile.nonOwner) return false;
  if (profile.isGroupChannel) return false;
  if (profile.isNativeGroupChat && profile.privateOwnerGroup !== true) return false;
  if (profile.failClosedOnApproval) return false;
  return true;
}

/**
 * Unified sensitive-path review predicate aligning TideHand's zero-floor hard-deny
 * boundaries with interactive `prompt-each-time` review for developer credentials.
 *
 * Precedence:
 * 1. Zero-floor protected paths (`tidehand.db*`, `vault/`, sibling BOT sandboxes,
 *    `Library/Keychains`, runtime OAuth/ACP tokens) ALWAYS return `'hard_deny'`.
 * 2. Owner `trusted` profiles return `'auto_approve'` for non-zero-floor paths.
 * 3. Other sensitive credential paths (`.env`, `.ssh`, `.aws`, `.kube`, `.config/gh`,
 *    etc.) return `'prompt_each_time'` for Owner interactive runs (never auto-remembered)
 *    and `'hard_deny'` for non-owner, group, strict, or unattended runs.
 */
export function evaluateSensitivePathReview(params: {
  targetPath: string;
  profile: InteractivePolicyContext;
  trustedOwnerProfile: boolean;
  dataRoot?: string;
  workspacePath?: string;
  allowedReadFiles?: readonly string[];
  allowedDataRootDirs?: readonly string[];
  allowSafeSshConfig?: boolean;
}): ActionReviewVerdict {
  const {
    targetPath,
    profile,
    trustedOwnerProfile,
    dataRoot,
    workspacePath,
    allowedReadFiles,
    allowedDataRootDirs,
    allowSafeSshConfig,
  } = params;

  if (isZeroFloorProtectedPath(targetPath, dataRoot, workspacePath, allowedReadFiles, allowedDataRootDirs)) {
    return 'hard_deny';
  }
  if (trustedOwnerProfile) {
    return 'auto_approve';
  }
  const sensitive = isSensitivePath(targetPath, dataRoot, workspacePath, allowedReadFiles, {
    allowSafeSshConfig,
    trustedOwnerBypass: false,
    ...(allowedDataRootDirs ? { allowedDataRootDirs } : {}),
  });
  if (!sensitive) {
    return 'auto_approve';
  }
  return canPromptEachTimeForDevSensitivePath(profile) ? 'prompt_each_time' : 'hard_deny';
}

const SYSTEM_DENIAL_CODES: ReadonlySet<string> = new Set([
  'approval_unavailable',
  'approval_error',
  'group_sharing_changed',
]);

/**
 * Classifies a `ToolDenialCode` into one of three attribution sources (`user`,
 * `system`, or `policy`) so runtime feedback and diagnostics never misreport a
 * system timeout or policy block as a user rejection.
 */
export function classifyToolDenialSource(code: ToolDenialCode | string): PermissionDenialSource {
  if (code === 'user_denied') return 'user';
  if (SYSTEM_DENIAL_CODES.has(code)) return 'system';
  return 'policy';
}

/**
 * Formats a sanitized, actionable denial message fed back to native runtimes
 * (Claude Code / Codex) distinguishing `user`, `system`, and `policy` rejections
 * without leaking raw secrets or encouraging blind retry loops.
 */
export function formatPermissionDenialFeedback(params: {
  source: PermissionDenialSource;
  denialCode?: ToolDenialCode | string;
  toolName?: string;
  reason?: string;
}): string {
  const { source, denialCode, toolName, reason } = params;
  const toolPart = toolName?.trim() ? ` (${toolName.trim().slice(0, 80)})` : '';
  const codePart = denialCode?.trim() ? ` [${denialCode.trim()}]` : '';
  const cleanReason = reason?.trim() ? reason.trim().slice(0, 240) : undefined;

  if (source === 'user') {
    return `User declined this tool call${toolPart}. Do not repeat the same call without the user's explicit request.`;
  }
  if (source === 'system') {
    return (
      `TideHand could not complete interactive confirmation${toolPart}${codePart}. ` +
      'This is NOT a user rejection — do not loop retrying the same interactive tool call. ' +
      'Use a non-interactive approach or report which permission is required.'
    );
  }
  return cleanReason
    ? `Blocked by TideHand security/permission policy${codePart}: ${cleanReason}`
    : `Blocked by TideHand security/permission policy${toolPart}${codePart}.`;
}
