import {
  HostError,
  isToolDenialCode,
  type Run,
  type RunErrorDetail,
  type RunStatus,
  type RunStep,
  type RunToolDenialDetail,
  type RunToolLoopDetail,
} from '../../shared/host';
import {
  isSystemPermissionSettingsArea,
  type OsPermissionErrorContext,
  type SystemPermissionId,
} from '../../shared/system-permissions';
import { parseOutputLimitDetails } from '../../shared/models/output-limit';
import { redactText } from '../diagnostics/redact';

const OPAQUE_MCP_TOOL_NAME_RE = /^mcp_[0-9a-f]{16,}$/iu;

function resolveToolLoopLabel(
  toolName: string | undefined,
  explicitLabel: unknown,
  steps?: readonly RunStep[],
): string | undefined {
  if (typeof explicitLabel === 'string' && explicitLabel.trim()) {
    return redactText(explicitLabel.trim(), { maxLength: 120 });
  }
  if (!toolName || !steps?.length) return undefined;
  // Built-in tools have localized tool-level labels (e.g. `create_bot` -> "Create BOT" / "创建助手"),
  // while their step labels are instance-specific (e.g. "Create BOT: 瓦里斯"). Only resolve
  // `step.label` from steps for MCP tool identifiers (`mcp_<hex>` or `mcp__<server>__<tool>`)
  // whose server/tool display name lives on `step.label`.
  if (!OPAQUE_MCP_TOOL_NAME_RE.test(toolName) && !toolName.startsWith('mcp__')) return undefined;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i];
    if (!step || step.name !== toolName) continue;
    const candidate = typeof step.label === 'string' && step.label.trim() ? step.label.trim() : undefined;
    if (candidate) {
      return redactText(candidate, { maxLength: 120 });
    }
  }
  return undefined;
}

/**
 * Extracts a sanitized, structured RunErrorDetail payload from a thrown run error
 * for persistence on the Run record and display in Desktop/Mobile error cards.
 */
export function buildRunErrorDetail(
  error: unknown,
  code: string,
  diag: { errRef: string; message?: string },
  options?: { steps?: readonly RunStep[] },
): RunErrorDetail {
  if (!(error instanceof HostError) || !error.details) {
    return { errRef: diag.errRef, reason: diag.message };
  }
  const rawReason =
    typeof error.details.reason === 'string' && error.details.reason.trim()
      ? redactText(error.details.reason.trim(), { maxLength: 256 })
      : undefined;
  const underlyingCode =
    typeof error.details.code === 'string' && error.details.code !== code ? error.details.code : undefined;
  const causeCode =
    typeof error.details.causeCode === 'string' && error.details.causeCode.trim()
      ? error.details.causeCode.trim()
      : undefined;
  const timeoutKind = typeof error.details.timeoutKind === 'string' ? error.details.timeoutKind : undefined;
  const timeoutMs = typeof error.details.timeoutMs === 'number' ? error.details.timeoutMs : undefined;
  const actualBytes = typeof error.details.actualBytes === 'number' ? error.details.actualBytes : undefined;
  const maxBytes = typeof error.details.maxBytes === 'number' ? error.details.maxBytes : undefined;
  const reason =
    rawReason ??
    (underlyingCode
      ? timeoutKind && timeoutMs
        ? `${underlyingCode} (${timeoutKind} ${Math.round(timeoutMs / 1000)}s)`
        : actualBytes !== undefined && maxBytes !== undefined
          ? `${underlyingCode} (${(actualBytes / (1024 * 1024)).toFixed(1)} MB > ${(maxBytes / (1024 * 1024)).toFixed(1)} MB)`
          : underlyingCode
      : undefined);
  const protocolCode = typeof error.details.protocolCode === 'number' ? error.details.protocolCode : undefined;
  const protocolMessage =
    typeof error.details.protocolMessage === 'string'
      ? redactText(error.details.protocolMessage, { maxLength: 512 })
      : undefined;
  const field = typeof error.details.field === 'string' ? error.details.field : undefined;
  const stderrTail = Array.isArray(error.details.stderrTail)
    ? error.details.stderrTail.filter((line): line is string => typeof line === 'string').slice(-5)
    : undefined;
  const rawCandidates = Array.isArray(error.details.candidates) ? error.details.candidates : undefined;
  const candidates = rawCandidates?.slice(0, 6).flatMap((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const row = item as Record<string, unknown>;
    const candidateReason = typeof row.reason === 'string' ? row.reason : undefined;
    const connectionName = typeof row.connectionName === 'string' ? row.connectionName : undefined;
    const modelId = typeof row.modelId === 'string' ? row.modelId : undefined;
    return candidateReason || connectionName || modelId
      ? [
          {
            ...(connectionName ? { connectionName } : {}),
            ...(modelId ? { modelId } : {}),
            ...(candidateReason ? { reason: candidateReason } : {}),
          },
        ]
      : [];
  });
  const retryAttempts =
    typeof error.details.retryAttempts === 'number' && Number.isFinite(error.details.retryAttempts)
      ? error.details.retryAttempts
      : undefined;
  const outputLimit = parseOutputLimitDetails(error.details.outputLimit);
  const rawToolLoop =
    error.details.toolLoop && typeof error.details.toolLoop === 'object' && !Array.isArray(error.details.toolLoop)
      ? (error.details.toolLoop as Record<string, unknown>)
      : undefined;
  const rawToolLoopKind = rawToolLoop?.kind;
  const toolLoopKind =
    rawToolLoopKind === 'consecutive' ||
    rawToolLoopKind === 'pingpong' ||
    rawToolLoopKind === 'rotation' ||
    rawToolLoopKind === 'contract'
      ? rawToolLoopKind
      : undefined;
  const toolLoopCount =
    typeof rawToolLoop?.count === 'number' && Number.isFinite(rawToolLoop.count) && rawToolLoop.count > 0
      ? Math.round(rawToolLoop.count)
      : undefined;
  const toolLoopName =
    typeof rawToolLoop?.toolName === 'string' && rawToolLoop.toolName.trim() ? rawToolLoop.toolName.trim() : undefined;
  const toolLoopLabel = resolveToolLoopLabel(toolLoopName, rawToolLoop?.toolLabel, options?.steps);
  const toolLoop: RunToolLoopDetail | undefined =
    toolLoopKind && toolLoopCount !== undefined
      ? {
          kind: toolLoopKind,
          count: toolLoopCount,
          ...(toolLoopName ? { toolName: toolLoopName } : {}),
          ...(toolLoopLabel ? { toolLabel: toolLoopLabel } : {}),
        }
      : undefined;
  const rawToolDenial =
    error.details.toolDenial && typeof error.details.toolDenial === 'object' && !Array.isArray(error.details.toolDenial)
      ? (error.details.toolDenial as Record<string, unknown>)
      : undefined;
  let toolDenial: RunToolDenialDetail | undefined;
  if (rawToolDenial && isToolDenialCode(rawToolDenial.code)) {
    const toolName =
      typeof rawToolDenial.toolName === 'string' && rawToolDenial.toolName.trim()
        ? redactText(rawToolDenial.toolName.trim(), { maxLength: 120 })
        : undefined;
    const kind =
      typeof rawToolDenial.kind === 'string' && rawToolDenial.kind.trim()
        ? rawToolDenial.kind.trim().slice(0, 32)
        : undefined;
    const source =
      rawToolDenial.source === 'policy' || rawToolDenial.source === 'user' || rawToolDenial.source === 'system'
        ? rawToolDenial.source
        : undefined;
    const count =
      typeof rawToolDenial.count === 'number' && Number.isFinite(rawToolDenial.count) && rawToolDenial.count > 1
        ? Math.round(rawToolDenial.count)
        : undefined;
    toolDenial = {
      code: rawToolDenial.code,
      ...(source ? { source } : {}),
      ...(toolName ? { toolName } : {}),
      ...(kind ? { kind } : {}),
      ...(count !== undefined ? { count } : {}),
    };
  } else if (Array.isArray(error.details.rejectedTools) && error.details.rejectedTools.length > 0) {
    const last = error.details.rejectedTools[error.details.rejectedTools.length - 1];
    if (last && typeof last === 'object' && !Array.isArray(last)) {
      const row = last as Record<string, unknown>;
      const code = isToolDenialCode(row.reason) ? row.reason : 'policy_denied';
      const source =
        row.source === 'policy' || row.source === 'user' || row.source === 'system' ? row.source : undefined;
      const toolName =
        typeof row.toolName === 'string' && row.toolName.trim()
          ? redactText(row.toolName.trim(), { maxLength: 120 })
          : undefined;
      const kind = typeof row.kind === 'string' && row.kind.trim() ? row.kind.trim().slice(0, 32) : undefined;
      toolDenial = {
        code,
        ...(source ? { source } : {}),
        ...(toolName ? { toolName } : {}),
        ...(kind ? { kind } : {}),
        ...(error.details.rejectedTools.length > 1 ? { count: error.details.rejectedTools.length } : {}),
      };
    }
  }
  const activeTools = Array.isArray(error.details.activeTools)
    ? error.details.activeTools
        .filter((item): item is string => typeof item === 'string' && item.length > 0)
        .slice(0, 8)
    : undefined;
  const lastEventType =
    typeof error.details.lastEventType === 'string' && error.details.lastEventType.trim()
      ? error.details.lastEventType.trim().slice(0, 64)
      : undefined;
  const msSinceLastEvent =
    typeof error.details.msSinceLastEvent === 'number' &&
    Number.isFinite(error.details.msSinceLastEvent) &&
    error.details.msSinceLastEvent >= 0
      ? Math.round(error.details.msSinceLastEvent)
      : undefined;
  const rawOsPerm =
    error.details.osPermission &&
    typeof error.details.osPermission === 'object' &&
    !Array.isArray(error.details.osPermission)
      ? (error.details.osPermission as Record<string, unknown>)
      : undefined;
  const osPermission: OsPermissionErrorContext | undefined =
    rawOsPerm && typeof rawOsPerm.permissionId === 'string' && isSystemPermissionSettingsArea(rawOsPerm.settingsArea)
      ? {
          permissionId: rawOsPerm.permissionId as SystemPermissionId,
          settingsArea: rawOsPerm.settingsArea,
          ...(rawOsPerm.status === 'denied' || rawOsPerm.status === 'not-determined' || rawOsPerm.status === 'unknown'
            ? { status: rawOsPerm.status }
            : {}),
          ...(typeof rawOsPerm.targetApp === 'string' && rawOsPerm.targetApp.trim()
            ? { targetApp: rawOsPerm.targetApp.trim().slice(0, 80) }
            : {}),
          ...(typeof rawOsPerm.targetBundleId === 'string' && rawOsPerm.targetBundleId.trim()
            ? { targetBundleId: rawOsPerm.targetBundleId.trim().slice(0, 128) }
            : {}),
        }
      : undefined;
  return {
    errRef: diag.errRef,
    ...(underlyingCode ? { code: underlyingCode } : {}),
    ...(causeCode ? { causeCode } : {}),
    ...(reason ? { reason } : {}),
    ...(protocolCode !== undefined ? { protocolCode } : {}),
    ...(protocolMessage ? { protocolMessage } : {}),
    ...(field ? { field } : {}),
    ...(stderrTail?.length ? { stderrTail } : {}),
    ...(candidates?.length ? { candidates } : {}),
    ...(retryAttempts !== undefined ? { retryAttempts } : {}),
    ...(timeoutKind === 'idle' || timeoutKind === 'total' || timeoutKind === 'stall' ? { timeoutKind } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(lastEventType ? { lastEventType } : {}),
    ...(msSinceLastEvent !== undefined ? { msSinceLastEvent } : {}),
    ...(outputLimit ? { outputLimit } : {}),
    ...(toolLoop ? { toolLoop } : {}),
    ...(toolDenial ? { toolDenial } : {}),
    ...(activeTools?.length ? { activeTools } : {}),
    ...(osPermission ? { osPermission } : {}),
  };
}

/**
 * Transitions any in-flight `image_generation` UI blocks to a terminal failed/interrupted
 * state when a run settles so cards never remain stuck in a loading spinner.
 */
export function finalizePendingUiBlocks(
  current: Run,
  status: RunStatus,
  patch: Partial<Run>,
  now: () => number,
): Partial<Run> {
  const blocks = patch.uiBlocks ?? current.uiBlocks;
  if (!blocks?.some((block) => block.kind === 'image_generation' && block.status === 'generating')) {
    return patch;
  }
  const interrupted = status === 'cancelled' || status === 'interrupted';
  const nextStatus = interrupted ? ('interrupted' as const) : ('failed' as const);
  const fallbackError = interrupted ? 'Image generation was interrupted.' : 'Image generation did not return an image.';
  const endedAt = patch.endedAt ?? now();
  return {
    ...patch,
    uiBlocks: blocks.map((block) =>
      block.kind === 'image_generation' && block.status === 'generating'
        ? { ...block, status: nextStatus, error: block.error ?? fallbackError, completedAt: endedAt }
        : block,
    ),
  };
}
