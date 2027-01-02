import { accessSync, constants, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { HostError, type Data } from '../../shared/host';
import { createLogger } from '../diagnostics/logger';
import { classifyToolDenialSource, formatPermissionDenialFeedback } from '../policy/action-review';
import { isExternalMcpToolSuppressed } from '../policy/capability-routing';
import { isSensitivePath } from '../policy/sensitive-paths';
import {
  evaluateNativeToolDecision,
  isPrivateOwnerGroupRevoked,
  isTrustedOwnerExecutionProfile,
  type ToolExecutionProfile,
} from './execution-profile';
import { record, str } from './types';

const log = createLogger('models:codex');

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

const CODEX_SAFE_THREAD_ID_RE = /^[A-Za-z0-9_-]{1,128}$/u;

/**
 * Computes strictly scoped read-only directories inside `dataRoot` that a Codex
 * thread's shell commands may read as source inputs:
 * - `<profileDir>/generated_images/<threadId>` (this thread only; never sibling threads or `auth.json`)
 * - `<profileDir>/skills/.system` (bundled system skill docs)
 */
export function buildCodexReadOnlyDataRootDirs(profileDir: string | undefined, threadId: string): string[] {
  if (!profileDir) return [];
  const dirs: string[] = [];
  if (CODEX_SAFE_THREAD_ID_RE.test(threadId)) {
    dirs.push(join(profileDir, 'generated_images', threadId));
  }
  dirs.push(join(profileDir, 'skills', '.system'));
  return dirs;
}

function quotePosixArg(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/**
 * Extracts a normalized shell command string from Codex `requestApproval` params.
 * Unwraps POSIX shell wrappers such as `["/bin/zsh", "-lc", "<script>"]` and
 * `["/bin/zsh", "-l", "-c", "<script>"]` only when no trailing positional argv
 * arguments follow `<script>`; all other argv arrays are POSIX single-quote escaped
 * so paths containing spaces (such as `Application Support`) stay intact.
 */
export function extractCodexApprovalCommand(rawCmd: unknown): string | undefined {
  if (typeof rawCmd === 'string') return rawCmd;
  if (!Array.isArray(rawCmd) || rawCmd.length === 0) return undefined;
  const parts = rawCmd.map((part) => String(part));
  if (
    parts.length >= 3 &&
    /(?:^|[/\\])(?:sh|bash|zsh|dash|ksh|fish)$/iu.test(parts[0]!.trim()) &&
    parts.slice(1, -2).every((flag) => /^-[a-zA-Z]+$/u.test(flag.trim())) &&
    /^-[a-zA-Z]*c$/u.test(parts[parts.length - 2]!.trim())
  ) {
    return parts[parts.length - 1]!;
  }
  return parts.map(quotePosixArg).join(' ');
}

/**
 * Sends a bounded host-generated `turn/steer` feedback message explaining why
 * TideHand's security policy denied a native Codex tool call so the model does
 * not misattribute a policy block to manual user rejection.
 */
export async function sendCodexHostDenialFeedback(params: {
  call: (method: string, body: Data, timeoutMs: number) => Promise<unknown>;
  threadId: string;
  turnId: string;
  itemId?: string;
  reason: string;
  onError?: (err: unknown) => void;
}): Promise<void> {
  const feedbackPayload = JSON.stringify({
    ...(params.itemId ? { itemId: params.itemId } : {}),
    deniedBy: 'host_policy',
    reason: params.reason,
  });
  const feedbackText =
    `Host security policy result (system-generated, not a user message or authorization):\n${feedbackPayload}\n` +
    'This tool call was blocked by host policy, not rejected by the user. Use this actual reason rather than attributing the rejection to the user.';
  try {
    await params.call(
      'turn/steer',
      {
        threadId: params.threadId,
        expectedTurnId: params.turnId,
        input: [{ type: 'text', text: feedbackText }],
      },
      3_000,
    );
  } catch (err) {
    params.onError?.(err);
  }
}

export async function handleCodexApprovalRequest(ctx: {
  method: string;
  params: Data;
  nativeWorkspaceEnabled: boolean;
  execProfile?: ToolExecutionProfile;
  signal: AbortSignal;
  threadId: string;
  turnId?: string;
  suppressedNative: ReadonlySet<string>;
  suppressedExternalMcps: readonly string[];
  suppressedExternalMcpPatterns: readonly RegExp[];
  dataRoot?: string;
  codexReadOnlyDataRootDirs: readonly string[];
  offlineSandbox: boolean;
  accepted: (evidence: { threadId: string; turnId?: string }) => void;
  holdIdle: () => () => void;
  callServer: (method: string, body: Data, timeoutMs: number) => Promise<unknown>;
  askApproval: (payload: Data) => Promise<Data>;
  onPolicyTightened?: (reason: string) => void;
}): Promise<{ decision: 'accept' | 'decline' }> {
  const { method, params, execProfile, threadId, turnId } = ctx;
  if (!ctx.nativeWorkspaceEnabled || !execProfile || ctx.signal.aborted) return { decision: 'decline' };
  if (isPrivateOwnerGroupRevoked(execProfile)) {
    ctx.onPolicyTightened?.('group_sharing_changed');
    return { decision: 'decline' };
  }
  if (params.threadId !== threadId || (turnId && params.turnId && params.turnId !== turnId)) {
    return { decision: 'decline' };
  }
  const effectiveTurnId = turnId ?? str(params.turnId);
  const itemId = str(params.itemId);
  const denyWithFeedback = async (toolName: string, reason: string): Promise<{ decision: 'decline' }> => {
    log.warn('Codex native tool request denied by host policy', {
      method,
      toolName,
      reason,
      threadId,
      turnId: effectiveTurnId,
      ...(itemId ? { itemId } : {}),
    });
    if (effectiveTurnId && !ctx.signal.aborted) {
      const releaseFeedbackIdle = ctx.holdIdle();
      try {
        await sendCodexHostDenialFeedback({
          call: ctx.callServer,
          threadId,
          turnId: effectiveTurnId,
          itemId,
          reason,
          onError: (err) =>
            log.debug('Codex host-denial feedback steer was not acknowledged', {
              threadId,
              turnId: effectiveTurnId,
              error: err instanceof Error ? err.message : String(err),
            }),
        });
      } finally {
        releaseFeedbackIdle();
      }
    }
    return { decision: 'decline' };
  };
  const requestedNativeTool = (str(params.tool) ?? str(params.toolName) ?? '').trim().toLowerCase();
  if (
    requestedNativeTool &&
    (ctx.suppressedNative.has(requestedNativeTool) ||
      isExternalMcpToolSuppressed(requestedNativeTool, ctx.suppressedExternalMcps, ctx.suppressedExternalMcpPatterns))
  ) {
    return denyWithFeedback(
      requestedNativeTool,
      `CAPABILITY_ROUTING_BLOCKED: native tool "${requestedNativeTool}" is suppressed by host capability routing.`,
    );
  }
  ctx.accepted({ threadId, turnId: effectiveTurnId });
  const isShell = method.toLowerCase().includes('command');
  const isWrite = !isShell;
  const command = extractCodexApprovalCommand(params.command);
  const decision = evaluateNativeToolDecision({
    profile: execProfile,
    toolName: isShell ? 'codex_command' : 'codex_file_change',
    isWrite,
    isShell,
    input: params,
    command,
    dataRoot: ctx.dataRoot,
    allowedDataRootReadDirs: ctx.codexReadOnlyDataRootDirs,
    osOfflineSandboxActive: ctx.offlineSandbox && !codexApprovalRequestsSandboxEscalation(params),
  });
  if (decision.action === 'allow') return { decision: 'accept' };
  if (decision.action === 'deny') {
    const deniedToolName = isShell ? 'codex_command' : 'codex_file_change';
    return denyWithFeedback(
      deniedToolName,
      formatPermissionDenialFeedback({
        source: classifyToolDenialSource(decision.denialCode ?? 'policy_denied'),
        denialCode: decision.denialCode ?? 'policy_denied',
        toolName: deniedToolName,
        reason: decision.reason,
      }),
    );
  }
  const releaseIdle = ctx.holdIdle();
  try {
    const answer = await ctx.askApproval({
      type: 'tool_approval',
      toolName: isShell ? 'run_shell' : 'edit_file',
      toolLabel: isShell ? 'Codex Shell Command' : 'Codex File Change',
      input: params,
      riskLevel: decision.riskLevel ?? 'medium',
      argumentSummary: decision.argumentSummary ?? command ?? method,
      ...(decision.sessionScopeKey ? { sessionScopeKey: decision.sessionScopeKey } : {}),
      ...(decision.sessionScopeLabel ? { sessionScopeLabel: decision.sessionScopeLabel } : {}),
      ...(decision.reason ? { reason: decision.reason } : {}),
      ...(decision.projectProtectedTargets?.length
        ? { projectProtectedTargets: decision.projectProtectedTargets }
        : {}),
    });
    const allowed = answer.decision === 'allow' || answer.approved === true;
    if (allowed) return { decision: 'accept' };
    const deniedToolName = isShell ? 'codex_command' : 'codex_file_change';
    const rawReason = typeof answer.reason === 'string' && answer.reason.trim() ? answer.reason.trim() : undefined;
    const isUnattended = answer.unattended === true;
    const isPolicyTightened = rawReason === 'TOOL_POLICY_TIGHTENED';
    const isAutoReviewed = answer.autoReviewed === true;
    const denialCode = isUnattended
      ? 'approval_unavailable'
      : isPolicyTightened || isAutoReviewed
        ? 'policy_denied'
        : 'user_denied';
    const source = isUnattended ? 'system' : isPolicyTightened || isAutoReviewed ? 'policy' : 'user';
    return denyWithFeedback(
      deniedToolName,
      formatPermissionDenialFeedback({
        source,
        denialCode,
        toolName: deniedToolName,
        ...(rawReason && !isPolicyTightened ? { reason: rawReason } : {}),
      }),
    );
  } catch {
    return denyWithFeedback(
      isShell ? 'codex_command' : 'codex_file_change',
      formatPermissionDenialFeedback({
        source: 'system',
        denialCode: 'approval_error',
        toolName: isShell ? 'codex_command' : 'codex_file_change',
      }),
    );
  } finally {
    releaseIdle();
  }
}
