import { HostError, type Data, type Execution, type Run, type RunStep } from '../../../shared/host';
import type { OsPermissionErrorContext } from '../../../shared/system-permissions';
import { isUnattendedFailClosedRun } from '../../policy/trusted-policy';
import type { SystemPermissionsService } from '../../platform/system-permissions/service';
import {
  classifyMacTccErrorText,
  inspectToolTccRequirement,
  type DetectedTccRequirement,
} from '../../platform/system-permissions/tcc-error-classifier';

export const DEFAULT_TCC_STALL_THRESHOLD_MS = 8_000;
const TCC_REQUEST_TIMEOUT_MS = 60_000;
export const OS_PERMISSION_REMEDIATION_HINT =
  'Open TideHand Settings -> Permissions -> System permissions (or macOS System Settings -> Privacy & Security) to grant access, then retry.';

export interface TccStallAlertPayload {
  run: Run;
  requirement: DetectedTccRequirement;
  toolName: string;
}

export interface TccGuardHooks {
  systemPermissions?: Pick<SystemPermissionsService, 'probeForPreflight' | 'requestPermission'>;
  isDesktopWindowFocused?: () => boolean;
  notifyMacAttention?: () => void;
  onTccStallAlert?: (payload: TccStallAlertPayload) => void;
  stallThresholdMs?: number;
  requestTimeoutMs?: number;
  platform?: NodeJS.Platform;
}

export function isUnattendedOrRemoteRun(run: Run, isDesktopWindowFocused?: () => boolean): boolean {
  const origin = run.request.origin;
  if (origin) {
    if (origin.remote === true) return true;
    if (typeof origin.deviceId === 'string' && origin.deviceId.trim().length > 0) return true;
    if (typeof origin.channelId === 'string' && origin.channelId.trim().length > 0) return true;
    if (typeof origin.webhookId === 'string' && origin.webhookId.trim().length > 0) return true;
    if (typeof origin.scheduleId === 'string' && origin.scheduleId.trim().length > 0) return true;
  }
  const trigger = run.request.trigger;
  if (trigger !== 'bot_message' && trigger !== 'flow_manual') {
    return true;
  }
  if (isDesktopWindowFocused && isDesktopWindowFocused() === false) {
    return true;
  }
  return false;
}

function buildOsPermissionContext(
  req: DetectedTccRequirement,
  status: OsPermissionErrorContext['status'],
): OsPermissionErrorContext {
  return {
    permissionId: req.permissionId ?? 'automation',
    settingsArea: req.settingsArea,
    status,
    ...(req.targetApp ? { targetApp: req.targetApp } : {}),
    ...(req.targetBundleId ? { targetBundleId: req.targetBundleId } : {}),
  };
}

function formatTccWaitSummary(req: DetectedTccRequirement): string {
  const target = req.targetApp ? ` (${req.targetApp})` : '';
  return `Waiting for macOS system permission dialog on your Mac${target} — check your Mac screen to allow, or cancel.`;
}

function formatTccDeniedReason(req: DetectedTccRequirement): string {
  const target = req.targetApp ? ` for ${req.targetApp}` : '';
  return `macOS system permission${target} is denied. Open macOS System Settings to grant access, then retry.`;
}

function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number, onTimeout: () => T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(onTimeout());
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Layer 1: Silent pre-flight TCC gate (invoked AFTER business/ACL/Plan Mode/approval guards).
 * - Skips unknown generic targets (when `requirement.permissionId` is absent) so they only use Layer 2/3.
 * - Fails fast with `OS_PERMISSION_REQUIRED` when already denied.
 * - Fails closed immediately on unattended runs (schedules, proactive, webhooks) when `not-determined`
 *   so unattended jobs never hang 24h on `waiting_approval`.
 * - On interactive remote/unfocused runs, pauses via an L3 approval prompt (synced to Desktop,
 *   Mobile, Inbox, and Push), then runs the OS prompt under the stall watchdog + bounded timeout.
 */
export async function runTccPreflightGate(params: {
  execution: Execution;
  toolName: string;
  requirement: DetectedTccRequirement;
  baseStep?: Omit<RunStep, 'status'>;
  hooks?: TccGuardHooks;
}): Promise<void> {
  const { execution, toolName, requirement, baseStep, hooks } = params;
  const service = hooks?.systemPermissions;
  const permissionId = requirement.permissionId;
  if (!service || !permissionId) return;

  const status = service.probeForPreflight({
    permissionId,
    targetBundleId: requirement.targetBundleId,
  });

  if (status === 'denied') {
    throw new HostError('OS_PERMISSION_REQUIRED', {
      toolName,
      reason: formatTccDeniedReason(requirement),
      hint: OS_PERMISSION_REMEDIATION_HINT,
      osPermission: buildOsPermissionContext(requirement, 'denied'),
    });
  }

  if (status === 'not-determined') {
    const targetLabel = requirement.targetApp ?? permissionId;
    if (isUnattendedFailClosedRun(execution.run)) {
      throw new HostError('OS_PERMISSION_REQUIRED', {
        toolName,
        reason: `Unattended run cannot prompt for macOS ${targetLabel} permission. Authorize it in Settings -> Permissions -> System permissions first.`,
        hint: OS_PERMISSION_REMEDIATION_HINT,
        osPermission: buildOsPermissionContext(requirement, 'not-determined'),
      });
    }

    if (isUnattendedOrRemoteRun(execution.run, hooks?.isDesktopWindowFocused)) {
      const answer = await execution.ask('approval', {
        toolName,
        riskLevel: 'medium',
        reason: 'OS_PERMISSION_PROMPT',
        nonBypassableOnTrustedUpgrade: true,
        summary: `Allow macOS permission for ${targetLabel} on your Mac before continuing`,
        osPermission: buildOsPermissionContext(requirement, 'not-determined'),
      });
      const decision = typeof answer?.decision === 'string' ? answer.decision : '';
      const approved =
        answer?.approved === true || decision === 'allow' || decision === 'allow_once' || decision === 'always_allow';
      if (!approved) {
        throw new HostError('OS_PERMISSION_REQUIRED', {
          toolName,
          reason: `macOS system permission prompt for ${targetLabel} was declined.`,
          hint: OS_PERMISSION_REMEDIATION_HINT,
          osPermission: buildOsPermissionContext(requirement, 'not-determined'),
        });
      }
      hooks?.notifyMacAttention?.();
      const timeoutMs = hooks?.requestTimeoutMs ?? TCC_REQUEST_TIMEOUT_MS;
      const runRequest = () =>
        raceWithTimeout(
          service.requestPermission(permissionId).catch(() => ({
            id: permissionId,
            status: 'denied' as const,
          })),
          timeoutMs,
          () => ({ id: permissionId, status: 'not-determined' as const }),
        );
      const granted = baseStep
        ? await withTccStallWatchdog({
            execution,
            toolName,
            baseStep,
            requirement,
            hooks,
            work: runRequest,
          })
        : await runRequest();
      if (granted.status === 'denied' || granted.status === 'not-determined') {
        throw new HostError('OS_PERMISSION_REQUIRED', {
          toolName,
          reason:
            granted.status === 'denied'
              ? formatTccDeniedReason(requirement)
              : `Timed out waiting for macOS ${targetLabel} permission confirmation on your Mac.`,
          hint: OS_PERMISSION_REMEDIATION_HINT,
          osPermission: buildOsPermissionContext(
            requirement,
            granted.status === 'denied' ? 'denied' : 'not-determined',
          ),
        });
      }
    }
  }
}

/**
 * Arms a bounded Layer 2 stall timer on TCC-suspect tool invocations and returns
 * a cleanup callback to disarm it once the underlying subprocess/MCP call settles.
 */
export function startTccStallWatchdog(params: {
  execution: Execution;
  toolName: string;
  baseStep: Omit<RunStep, 'status'>;
  requirement: DetectedTccRequirement | null;
  hooks?: TccGuardHooks;
}): () => void {
  const { execution, toolName, baseStep, requirement, hooks } = params;
  if (!requirement?.highStallRisk) {
    return () => {};
  }
  const thresholdMs = hooks?.stallThresholdMs ?? DEFAULT_TCC_STALL_THRESHOLD_MS;
  const timer = setTimeout(() => {
    if (execution.signal.aborted) return;
    execution.recordStep?.({
      ...baseStep,
      status: 'running',
      summary: formatTccWaitSummary(requirement),
    });
    hooks?.notifyMacAttention?.();
    hooks?.onTccStallAlert?.({
      run: execution.run,
      requirement,
      toolName,
    });
  }, thresholdMs);
  timer.unref?.();
  return () => clearTimeout(timer);
}

/**
 * Layer 2: Runtime TCC Stall Watchdog.
 * Arms a bounded timer on TCC-suspect tool invocations; if the subprocess remains
 * blocked without completing, immediately updates the live running step summary,
 * bounces the macOS Dock icon, and alerts connected remote/mobile clients.
 */
export async function withTccStallWatchdog<T>(params: {
  execution: Execution;
  toolName: string;
  baseStep: Omit<RunStep, 'status'>;
  requirement: DetectedTccRequirement | null;
  hooks?: TccGuardHooks;
  work: () => Promise<T>;
}): Promise<T> {
  const stop = startTccStallWatchdog(params);
  try {
    return await params.work();
  } finally {
    stop();
  }
}

function collectErrorStrings(error: HostError, extraText?: string): string {
  const parts: string[] = [];
  if (extraText) parts.push(extraText);
  const d = error.details;
  if (d) {
    if (typeof d.reason === 'string') parts.push(d.reason);
    if (typeof d.protocolMessage === 'string') parts.push(d.protocolMessage);
    if (typeof d.message === 'string') parts.push(d.message);
    if (typeof d.stderr === 'string') parts.push(d.stderr);
    if (Array.isArray(d.stderrTail)) {
      for (const line of d.stderrTail) {
        if (typeof line === 'string') parts.push(line);
      }
    }
  }
  return parts.join('\n');
}

/**
 * Layer 3: Enriches runtime tool errors (stderr / MCP output) with structured
 * `osPermission` metadata and actionable remediation hints when macOS TCC rejected the call.
 */
export function enrichErrorWithMacTccContext(
  error: HostError,
  options?: { extraText?: string; platform?: NodeJS.Platform; homeDir?: string },
): HostError {
  if (error.details?.osPermission) return error;
  const combined = collectErrorStrings(error, options?.extraText);
  if (!combined) return error;
  const classified = classifyMacTccErrorText(combined, {
    platform: options?.platform,
    homeDir: options?.homeDir,
  });
  if (!classified) return error;
  const nextCode = error.code === 'TOOL_EXECUTION_FAILED' ? 'OS_PERMISSION_REQUIRED' : error.code;
  return new HostError(nextCode, {
    ...(error.details ?? {}),
    hint: OS_PERMISSION_REMEDIATION_HINT,
    osPermission: classified,
  });
}

/**
 * Extracts TCC error hints from a shell tool result payload (non-zero exit code with stderr).
 */
export function inspectShellResultForTccError(
  result: unknown,
  options?: { platform?: NodeJS.Platform; homeDir?: string },
): OsPermissionErrorContext | null {
  if (!result || typeof result !== 'object') return null;
  const record = result as Data;
  const exitCode = typeof record.exitCode === 'number' ? record.exitCode : 0;
  if (exitCode === 0) return null;
  const stderr = typeof record.stderr === 'string' ? record.stderr : '';
  const stdout = typeof record.stdout === 'string' ? record.stdout : '';
  const combined = `${stderr}\n${stdout}`.trim();
  if (!combined) return null;
  return classifyMacTccErrorText(combined, options);
}

export { inspectToolTccRequirement, type DetectedTccRequirement };
