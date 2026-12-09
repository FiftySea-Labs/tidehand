import { HostError, type Data, type Execution, type Run, type RunStep } from '../../../shared/host';
import type { OsPermissionErrorContext } from '../../../shared/system-permissions';
import type { SystemPermissionsService } from '../../platform/system-permissions/service';
import {
  classifyMacTccErrorText,
  inspectToolTccRequirement,
  type DetectedTccRequirement,
} from '../../platform/system-permissions/tcc-error-classifier';

export const DEFAULT_TCC_STALL_THRESHOLD_MS = 8_000;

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
    permissionId: req.permissionId,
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

/**
 * Layer 1: Silent pre-flight TCC gate.
 * - Fails fast with `OS_PERMISSION_REQUIRED` when permission is already denied.
 * - On remote or unattended runs, pauses via an L3 approval prompt (synced to
 *   Desktop, Mobile, Inbox, and Push) instead of letting a blocking macOS dialog
 *   silently stall the subprocess.
 */
export async function runTccPreflightGate(params: {
  execution: Execution;
  toolName: string;
  requirement: DetectedTccRequirement;
  hooks?: TccGuardHooks;
}): Promise<void> {
  const { execution, toolName, requirement, hooks } = params;
  const service = hooks?.systemPermissions;
  if (!service) return;

  const status = service.probeForPreflight({
    permissionId: requirement.permissionId,
    targetBundleId: requirement.targetBundleId,
  });

  if (status === 'denied') {
    throw new HostError('OS_PERMISSION_REQUIRED', {
      toolName,
      reason: formatTccDeniedReason(requirement),
      osPermission: buildOsPermissionContext(requirement, 'denied'),
    });
  }

  if (status === 'not-determined' && isUnattendedOrRemoteRun(execution.run, hooks?.isDesktopWindowFocused)) {
    const targetLabel = requirement.targetApp ?? requirement.permissionId;
    const answer = await execution.ask('approval', {
      toolName,
      riskLevel: 'medium',
      reason: 'OS_PERMISSION_PROMPT',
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
        osPermission: buildOsPermissionContext(requirement, 'not-determined'),
      });
    }
    hooks?.notifyMacAttention?.();
    const granted = await service.requestPermission(requirement.permissionId).catch(() => ({
      id: requirement.permissionId,
      status: 'denied' as const,
    }));
    if (granted.status === 'denied') {
      throw new HostError('OS_PERMISSION_REQUIRED', {
        toolName,
        reason: formatTccDeniedReason(requirement),
        osPermission: buildOsPermissionContext(requirement, 'denied'),
      });
    }
  }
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
  const { execution, toolName, baseStep, requirement, hooks, work } = params;
  if (!requirement?.highStallRisk) {
    return work();
  }
  const thresholdMs = hooks?.stallThresholdMs ?? DEFAULT_TCC_STALL_THRESHOLD_MS;
  let fired = false;
  const timer = setTimeout(() => {
    if (execution.signal.aborted) return;
    fired = true;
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

  try {
    return await work();
  } finally {
    clearTimeout(timer);
    void fired;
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
 * `osPermission` metadata when macOS TCC rejected the operation.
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
