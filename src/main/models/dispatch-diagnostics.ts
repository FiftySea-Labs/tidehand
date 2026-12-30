import {
  HostError,
  type Data,
  type PreparedRun,
  type PromptBlockSource,
  type PromptMessage,
  type PromptSegmentBlock,
  type SystemSegments,
} from '../../shared/host';
import { parseOutputLimitDetails } from '../../shared/models/output-limit';
import { appendSystemBlocks, promptBlock, renderSystemSegments } from '../context/segments';
import { isWorkspaceInstructionsReadByCli } from '../context/workspace-instructions-snapshot';
import { HARNESS_NO_UI_TOOLS_FALLBACK_NOTE } from '../policy/rich-output-prompt';
import type { ToolExecutionProfile } from './execution-profile';
import type { WrapUpNudgeDecision } from './wrap-up-nudge';
import {
  isClaudeCompactionThrashingMessage,
  isContextOverflowErrorMessage,
  isProtocolTimeoutErrorMessage,
  isRefusedSessionMessage,
  type Kind,
} from './types';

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

function sanitizeActiveTools(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const safeTools = raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  return safeTools.length > 0 ? safeTools : undefined;
}

export function pickDispatchDiagnosticDetails(err: unknown): Data | undefined {
  if (!(err instanceof HostError) || !err.details) return undefined;
  const out: Data = {};
  if (typeof err.details.reason === 'string' && err.details.reason) {
    out.reason = err.details.reason;
  }
  if (typeof err.details.causeCode === 'string' && err.details.causeCode) {
    out.causeCode = err.details.causeCode;
  }
  if (typeof err.details.channel === 'string' && err.details.channel) {
    out.channel = err.details.channel;
  }
  if (typeof err.details.phase === 'string' && err.details.phase) {
    out.phase = err.details.phase;
  }
  if (typeof err.details.method === 'string' && err.details.method) {
    out.method = err.details.method;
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
  if (typeof err.details.lastEventType === 'string' && err.details.lastEventType) {
    out.lastEventType = err.details.lastEventType;
  }
  if (typeof err.details.msSinceLastEvent === 'number' && Number.isFinite(err.details.msSinceLastEvent)) {
    out.msSinceLastEvent = err.details.msSinceLastEvent;
  }
  const outputLimit = parseOutputLimitDetails(err.details.outputLimit);
  if (outputLimit) {
    out.outputLimit = outputLimit;
  }
  if (err.details.toolLoop && typeof err.details.toolLoop === 'object' && !Array.isArray(err.details.toolLoop)) {
    out.toolLoop = err.details.toolLoop;
  }
  const activeTools = sanitizeActiveTools(err.details.activeTools);
  if (activeTools) out.activeTools = activeTools;
  return Object.keys(out).length > 0 ? out : undefined;
}

export function classifyDispatchFailure(params: {
  error: unknown;
  code: string;
  diagDetails: Data | undefined;
  contextWindow?: number;
  estimatedTokens: () => number;
}): {
  readonly isClaudeCompactionThrashing: boolean;
  readonly isContextOverflow: boolean;
  readonly isSessionRefused: boolean;
  readonly effectiveCode: string;
  readonly effectiveDiagDetails: Data | undefined;
} {
  const { error, code, diagDetails, contextWindow, estimatedTokens } = params;
  const rawErrorText = [
    error instanceof Error ? error.message : String(error ?? ''),
    typeof diagDetails?.protocolMessage === 'string' ? diagDetails.protocolMessage : '',
  ]
    .filter(Boolean)
    .join(' ');
  const isClaudeCompactionThrashing =
    diagDetails?.reason === 'CLAUDE_COMPACTION_THRASHING' || isClaudeCompactionThrashingMessage(rawErrorText);
  const isContextOverflow =
    isClaudeCompactionThrashing || code === 'MODEL_CONTEXT_OVERFLOW' || isContextOverflowErrorMessage(rawErrorText);
  const isSessionRefused = code === 'MODEL_SESSION_REFUSED' || isRefusedSessionMessage(rawErrorText);
  const isProtocolTimeout =
    code === 'MODEL_PROTOCOL_ERROR' &&
    typeof diagDetails?.protocolMessage === 'string' &&
    isProtocolTimeoutErrorMessage(diagDetails.protocolMessage);
  const effectiveCode = isContextOverflow
    ? 'MODEL_CONTEXT_OVERFLOW'
    : isSessionRefused
      ? 'MODEL_SESSION_REFUSED'
      : isProtocolTimeout
        ? 'MODEL_PROTOCOL_TIMEOUT'
        : code;
  const effectiveDiagDetails = isContextOverflow
    ? {
        ...(diagDetails ?? {}),
        ...(isClaudeCompactionThrashing
          ? { reason: 'CLAUDE_COMPACTION_THRASHING', causeCode: 'context_too_long' }
          : {}),
        ...(typeof contextWindow === 'number' ? { contextWindow } : {}),
        estimatedTokens: estimatedTokens(),
      }
    : diagDetails;
  return {
    isClaudeCompactionThrashing,
    isContextOverflow,
    isSessionRefused,
    effectiveCode,
    effectiveDiagDetails,
  };
}

export function extractDispatchCutoffDetails(diagDetails: Data | undefined, error: unknown): Data {
  const errorActiveTools = error instanceof HostError ? sanitizeActiveTools(error.details?.activeTools) : undefined;
  return {
    ...(diagDetails ?? {}),
    ...(error instanceof HostError && error.details
      ? {
          ...(typeof error.details.timeoutKind === 'string' ? { timeoutKind: error.details.timeoutKind } : {}),
          ...(typeof error.details.timeoutMs === 'number' ? { timeoutMs: error.details.timeoutMs } : {}),
          ...(typeof error.details.lastEventType === 'string' ? { lastEventType: error.details.lastEventType } : {}),
          ...(typeof error.details.msSinceLastEvent === 'number'
            ? { msSinceLastEvent: error.details.msSinceLastEvent }
            : {}),
          ...(typeof error.details.actualBytes === 'number' ? { actualBytes: error.details.actualBytes } : {}),
          ...(typeof error.details.maxBytes === 'number' ? { maxBytes: error.details.maxBytes } : {}),
          ...(errorActiveTools ? { activeTools: errorActiveTools } : {}),
        }
      : {}),
  };
}

/**
 * Returns true when `MODEL_TURN_STALL_TIMEOUT` fired while one or more tools were
 * actively executing (`activeTools.length > 0`). Switching to another LLM candidate
 * cannot unblock a hung local/external tool invocation and would only burn a fresh
 * watchdog cycle on the same stalled tool.
 */
export function isActiveToolStallCutoff(code: string, details: Data | undefined): boolean {
  if (code !== 'MODEL_TURN_STALL_TIMEOUT') return false;
  const activeTools = details?.activeTools;
  return Array.isArray(activeTools) && activeTools.some((item) => typeof item === 'string' && item.trim().length > 0);
}

export function isDeterministicReadOnlySafeCutoffCode(code: string): boolean {
  return (
    code === 'MODEL_PROTOCOL_TIMEOUT' || code === 'MODEL_TURN_STALL_TIMEOUT' || code === 'MODEL_TOOL_LOOP_DETECTED'
  );
}

/**
 * Failure codes eligible for automatic mid-turn route failover when the failed attempt
 * performed zero external mutations (`!requiresVerification`) and emitted zero visible output (`!output`).
 */
export function isMidTurnAutoFallbackEligibleCode(code: string): boolean {
  return (
    isDeterministicReadOnlySafeCutoffCode(code) ||
    code === 'MODEL_CONTENT_FILTERED' ||
    code === 'MODEL_OUTPUT_TRUNCATED' ||
    code === 'MODEL_STREAM_INTERRUPTED' ||
    code === 'MODEL_PAYMENT_REQUIRED' ||
    code === 'MODEL_QUOTA_EXHAUSTED'
  );
}

/**
 * Removes duplicated Layer-2 workspace instructions (`AGENTS.md` / `CLAUDE.md`) when the
 * selected CLI runtime natively loads the same file under `nativeWorkspaceEnabled`, keeping
 * `messages[0]` and `systemSegments` strictly synchronized while preserving full instructions
 * on fallback to direct-API runtimes such as `pi`.
 */
export function applyCliWorkspaceInstructionDedupe(params: {
  runtimeKind: Kind;
  executionProfile?: ToolExecutionProfile;
  prepared: PreparedRun;
  messages: PromptMessage[];
  systemSegments?: SystemSegments;
}): { messages: PromptMessage[]; systemSegments?: SystemSegments } {
  const { runtimeKind, executionProfile, prepared, messages, systemSegments } = params;
  if (!systemSegments) return { messages, systemSegments };
  const docMeta =
    prepared.metadata?.workspaceDocMeta && typeof prepared.metadata.workspaceDocMeta === 'object'
      ? (prepared.metadata.workspaceDocMeta as { fileName?: unknown; realPath?: unknown })
      : undefined;
  const docFileName = typeof docMeta?.fileName === 'string' ? docMeta.fileName : undefined;
  const docRealPath = typeof docMeta?.realPath === 'string' ? docMeta.realPath : undefined;
  const nativeWorkspaceEnabled = Boolean(executionProfile?.allowNativeFileTools && executionProfile.workspacePath);
  if (
    !isWorkspaceInstructionsReadByCli({
      runtimeKind,
      nativeWorkspaceEnabled,
      workspacePath: executionProfile?.workspacePath,
      docFileName,
      docRealPath,
    })
  ) {
    return { messages, systemSegments };
  }
  const hasDocBlock = systemSegments.context.some((block) => block.source === 'workspace_instructions');
  if (!hasDocBlock) return { messages, systemSegments };
  const filteredSegments: SystemSegments = {
    ...systemSegments,
    context: systemSegments.context.filter((block) => block.source !== 'workspace_instructions'),
  };
  const nextRendered = renderSystemSegments(filteredSegments);
  const firstSystemIndex = messages.findIndex((msg) => msg.role === 'system');
  if (firstSystemIndex === -1) return { messages, systemSegments: filteredSegments };
  const nextMessages = messages.map((msg, idx) => (idx === firstSystemIndex ? { ...msg, content: nextRendered } : msg));
  return { messages: nextMessages, systemSegments: filteredSegments };
}

const PRIVATE_HANDOFF_BLOCK_SOURCES = new Set<PromptBlockSource>([
  'user_profile',
  'memory',
  'compaction_summary',
  'handoff',
  'delegations',
]);

/**
 * Strips owner-private or prior-conversation segments (`user_profile`, `memory`,
 * `compaction_summary`, `handoff`, `delegations`) when crossing an untrusted or
 * `strict_always_ask` provider boundary while preserving operational BOT instructions
 * (identity, anchor, capabilities, workspace policy/path, `AGENTS.md`, Plan Mode, skills).
 */
export function filterMinimizedHandoffSystemSegments(segments: SystemSegments): SystemSegments {
  const keep = (block: PromptSegmentBlock) => !PRIVATE_HANDOFF_BLOCK_SOURCES.has(block.source);
  return {
    stable: segments.stable.filter(keep),
    context: segments.context.filter(keep),
    volatile: segments.volatile.filter(keep),
  };
}

function matchSegmentsToSystemContent(segments: SystemSegments, actual: string): SystemSegments | undefined {
  const rendered = renderSystemSegments(segments);
  if (actual === rendered) return segments;
  if (actual === `${rendered}\n\n${HARNESS_NO_UI_TOOLS_FALLBACK_NOTE}`) {
    return appendSystemBlocks(segments, 'volatile', [
      promptBlock('dispatch:no_ui_tools', 'runtime_state', HARNESS_NO_UI_TOOLS_FALLBACK_NOTE),
    ]);
  }
  return undefined;
}

/**
 * Ensures `RuntimeInput.systemSegments` stays strictly synchronized with the actual
 * system message sent in `messages` (matching either full or minimized handoff segments,
 * returning `undefined` whenever another rewrite replaced the primary system prompt, and
 * appending any no-UI fallback note to the volatile tier so cacheable prefixes remain intact).
 */
export function resolveRuntimeSystemSegments(
  prepared: PreparedRun,
  messages: readonly PromptMessage[],
): SystemSegments | undefined {
  if (!prepared.systemSegments) return undefined;
  const systemMessages = messages.filter((item) => item.role === 'system');
  if (systemMessages.length !== 1) return undefined;
  const actual = systemMessages[0]!.content;
  const fullMatch = matchSegmentsToSystemContent(prepared.systemSegments, actual);
  if (fullMatch) return fullMatch;
  return matchSegmentsToSystemContent(filterMinimizedHandoffSystemSegments(prepared.systemSegments), actual);
}

export function withWrapUpNudges<T extends Data>(
  payload: T,
  nudges: readonly WrapUpNudgeDecision[],
): T & { wrapUpNudges?: readonly WrapUpNudgeDecision[] } {
  return nudges.length > 0 ? { ...payload, wrapUpNudges: nudges } : payload;
}

export const NON_COOLDOWN_REJECT_CODES = new Set([
  'MODEL_CONTENT_FILTERED',
  'MODEL_CONTEXT_OVERFLOW',
  'MODEL_IMAGES_UNSUPPORTED',
]);

export function resolveDispatchSessionIsolation(
  origin: Data | undefined,
  executorKind: string,
  prepared: Pick<PreparedRun, 'sessionMode' | 'sessionRef' | 'metadata'>,
  isNonOwnerChannel: boolean,
): { nonOwnerOrigin: boolean; isGroupChannel: boolean; isolatedPrincipalSession: boolean; isOwned: boolean } {
  const nonOwnerOrigin =
    (typeof origin?.principalId === 'string' &&
      origin.principalId.trim().length > 0 &&
      origin.principalId.trim() !== 'owner') ||
    isNonOwnerChannel;
  const isGroupChannel = origin?.kind === 'channel' && origin?.chatType === 'group';
  const isolatedPrincipalSession = nonOwnerOrigin || isGroupChannel || prepared.metadata?.nonOwner === true;
  const isOwned =
    !isolatedPrincipalSession &&
    executorKind === 'bot' &&
    prepared.sessionMode !== 'new_ephemeral' &&
    Boolean(prepared.sessionRef);
  return { nonOwnerOrigin, isGroupChannel, isolatedPrincipalSession, isOwned };
}
