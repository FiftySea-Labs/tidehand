import { HostError, type Data } from '../../shared/host';
import { parseOutputLimitDetails } from '../../shared/models/output-limit';

const DEFAULT_BOUNDED_HANDOFF_CHARS = 32_000;
const MIN_BOUNDED_HANDOFF_CHARS = 4_000;
const MAX_DYNAMIC_HANDOFF_TOKENS = 100_000;
const MAX_DYNAMIC_HANDOFF_CHARS = 250_000;
const CHARS_PER_TOKEN_ESTIMATE = 4;
const MAX_SESSION_HANDOFF_BUCKETS = 200;

/**
 * Computes bounded history handoff character budget from the target model's
 * actual context window (30% share, capped at 100k estimated tokens / 250k chars,
 * reserving room for the incoming turn). Falls back to 32k chars when unknown.
 */
export function computeHandoffCharBudget(contextWindow: number | undefined, nextInputChars = 0): number {
  const safeInput = Math.max(0, Math.floor(nextInputChars));
  if (typeof contextWindow !== 'number' || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return Math.max(
      MIN_BOUNDED_HANDOFF_CHARS,
      DEFAULT_BOUNDED_HANDOFF_CHARS - Math.min(safeInput, DEFAULT_BOUNDED_HANDOFF_CHARS - MIN_BOUNDED_HANDOFF_CHARS),
    );
  }
  const shareTokens = Math.min(MAX_DYNAMIC_HANDOFF_TOKENS, Math.floor(contextWindow * 0.3));
  const rawBudget = Math.min(MAX_DYNAMIC_HANDOFF_CHARS, shareTokens * CHARS_PER_TOKEN_ESTIMATE);
  return Math.max(MIN_BOUNDED_HANDOFF_CHARS, rawBudget - safeInput);
}

// Ephemeral in-memory session-scoped model handoff approvals (cleared on host restart).
const sessionHandoffApprovals = new Map<string, Set<string>>();

export function rememberSessionHandoffApproval(sessionId: string, destinationId: string): void {
  let bucket = sessionHandoffApprovals.get(sessionId);
  if (!bucket) {
    if (sessionHandoffApprovals.size >= MAX_SESSION_HANDOFF_BUCKETS) {
      const oldest = sessionHandoffApprovals.keys().next().value;
      if (oldest) sessionHandoffApprovals.delete(oldest);
    }
    bucket = new Set<string>();
    sessionHandoffApprovals.set(sessionId, bucket);
  }
  bucket.add(destinationId);
}

export function clearSessionHandoffApprovals(sessionId: string): void {
  sessionHandoffApprovals.delete(sessionId);
}

export function listSessionHandoffApprovals(sessionId: string | undefined): string[] {
  if (!sessionId) return [];
  return [...(sessionHandoffApprovals.get(sessionId) ?? [])];
}

export function pickDispatchDiagnosticDetails(err: unknown): Data | undefined {
  if (!(err instanceof HostError) || !err.details) return undefined;
  const out: Data = {};
  if (typeof err.details.reason === 'string' && err.details.reason) {
    out.reason = err.details.reason;
  }
  if (typeof err.details.protocolCode === 'number') out.protocolCode = err.details.protocolCode;
  if (typeof err.details.protocolMessage === 'string' && err.details.protocolMessage) {
    out.protocolMessage = err.details.protocolMessage;
  }
  if (typeof err.details.errorName === 'string' && err.details.errorName) {
    out.errorName = err.details.errorName;
  }
  if (typeof err.details.retryAfterMs === 'number' && Number.isFinite(err.details.retryAfterMs)) {
    out.retryAfterMs = err.details.retryAfterMs;
  }
  if (typeof err.details.retryAttempts === 'number' && Number.isFinite(err.details.retryAttempts)) {
    out.retryAttempts = err.details.retryAttempts;
  }
  if (typeof err.details.timeoutKind === 'string' && err.details.timeoutKind) {
    out.timeoutKind = err.details.timeoutKind;
  }
  if (typeof err.details.timeoutMs === 'number' && Number.isFinite(err.details.timeoutMs)) {
    out.timeoutMs = err.details.timeoutMs;
  }
  const outputLimit = parseOutputLimitDetails(err.details.outputLimit);
  if (outputLimit) {
    out.outputLimit = outputLimit;
  }
  if (err.details.toolLoop && typeof err.details.toolLoop === 'object' && !Array.isArray(err.details.toolLoop)) {
    out.toolLoop = err.details.toolLoop;
  }
  if (Array.isArray(err.details.activeTools)) {
    const safeTools = err.details.activeTools.filter(
      (item): item is string => typeof item === 'string' && item.length > 0,
    );
    if (safeTools.length > 0) out.activeTools = safeTools;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function extractDispatchCutoffDetails(diagDetails: Data | undefined, error: unknown): Data {
  return {
    ...(diagDetails ?? {}),
    ...(error instanceof HostError && error.details
      ? {
          ...(typeof error.details.timeoutKind === 'string' ? { timeoutKind: error.details.timeoutKind } : {}),
          ...(typeof error.details.timeoutMs === 'number' ? { timeoutMs: error.details.timeoutMs } : {}),
          ...(typeof error.details.actualBytes === 'number' ? { actualBytes: error.details.actualBytes } : {}),
          ...(typeof error.details.maxBytes === 'number' ? { maxBytes: error.details.maxBytes } : {}),
        }
      : {}),
  };
}

export function isDeterministicReadOnlySafeCutoffCode(code: string): boolean {
  return (
    code === 'MODEL_PROTOCOL_TIMEOUT' || code === 'MODEL_TURN_STALL_TIMEOUT' || code === 'MODEL_TOOL_LOOP_DETECTED'
  );
}
