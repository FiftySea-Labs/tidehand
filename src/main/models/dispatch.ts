import { createHash } from 'node:crypto';
import {
  HostError,
  type Data,
  type Execution,
  type ExecutionResult,
  type Item,
  type PreparedRun,
  type PromptMessage,
  type Run,
  type Store,
  type SwitchOffer,
  type SystemSegments,
} from '../../shared/host';
import { routeStrategy } from '../../shared/model-routing';
import { isUnattendedFailClosedRun } from '../policy/run-origin';
import { refreshRoutingQuota } from './account-quota';
import { createCacheCompatPort, readPromptCachePreferences } from './cache-compat';
import type { ChatGptSiwcService } from './chatgpt-siwc';
import { buildHandoffWorkingStateLedger } from './handoff-ledger';
import type { OAuthService } from './oauth';
import { clearCandidateFailure, recordCandidateFailure, reserveRoutePick, reserve } from './strategy';
import { roleRoute } from './role-routing';
import { modelRoutes, providerDataDomain } from './provider-pools';
import {
  candidateIdentity,
  candidateSummary,
  destination,
  modelSupportsTools,
  parseSelection,
  readQuota,
  resolve,
  writeQuota,
  TABLE,
  type Candidate,
} from './routes';
import { credentialsFor, defaultSelection, readCrossProviderHandoffPolicy } from './settings';
import { computeSwitchOffer } from './switch-offer';
import { redactInlineSecrets } from '../policy/redact';
import { appendSystemBlocks, promptBlock, renderSystemSegments } from '../context/segments';
import { computeHarnessSessionKey, computeSessionPromptCacheKey } from '../context/session-keys';
import { estimateTokens } from '../context/tokens';
import { isWorkspaceInstructionsReadByCli } from '../context/workspace-instructions-snapshot';
import { applyNoUiToolsFallback, HARNESS_NO_UI_TOOLS_FALLBACK_NOTE } from '../policy/rich-output-prompt';
import {
  filterRedundantHostTools,
  isNonOwnerChannelOrigin,
  resolveExecutionProfile,
  type ToolExecutionProfile,
} from './execution-profile';
import { hasNativeRuntimeWebSearch } from './web-search-native';
import {
  failureCode,
  isContextOverflowErrorMessage,
  isRefusedSessionMessage,
  RunError,
  type Connection,
  type Kind,
  type OwnedSession,
  type Runtime,
  type Secrets,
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

function redactHandoffText(raw: string): string {
  return redactInlineSecrets(raw, '[REDACTED]');
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/**
 * Ensures `RuntimeInput.systemSegments` stays strictly synchronized with the actual
 * system message sent in `messages` (returning `undefined` whenever handoff or another
 * rewrite replaced the primary system prompt, and appending any no-UI fallback note
 * to the volatile tier so cacheable prefixes remain intact).
 */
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

export function resolveRuntimeSystemSegments(
  prepared: PreparedRun,
  messages: readonly PromptMessage[],
): SystemSegments | undefined {
  if (!prepared.systemSegments) return undefined;
  const systemMessages = messages.filter((item) => item.role === 'system');
  if (systemMessages.length !== 1) return undefined;
  const rendered = renderSystemSegments(prepared.systemSegments);
  const actual = systemMessages[0]!.content;
  if (actual === rendered) return prepared.systemSegments;
  if (actual === `${rendered}\n\n${HARNESS_NO_UI_TOOLS_FALLBACK_NOTE}`) {
    return appendSystemBlocks(prepared.systemSegments, 'volatile', [
      promptBlock('dispatch:no_ui_tools', 'runtime_state', HARNESS_NO_UI_TOOLS_FALLBACK_NOTE),
    ]);
  }
  return undefined;
}

/**
 * Derives an opaque, <=64-char prompt cache routing key:
 * - Owned BOT / Group sessions reuse `th_<sessionDigest>` across turns.
 * - Flow runs derive a deterministic key per `(flowId, definitionVersion, capabilityFingerprint)`
 *   so DAG nodes within a run and consecutive runs share the same cacheable prefix routing affinity,
 *   while boolean `condition` sub-prompts receive a separate key to avoid prefix collisions.
 */
export function resolvePromptCacheKey(
  run: Run,
  prepared: PreparedRun,
  sessionId: string | undefined,
): string | undefined {
  if (
    prepared.metadata?.warmCacheReuse === true &&
    typeof prepared.metadata?.promptCacheKeyOverride === 'string' &&
    prepared.metadata.promptCacheKeyOverride.trim()
  ) {
    return prepared.metadata.promptCacheKeyOverride.trim().slice(0, 64);
  }
  if (sessionId) return computeSessionPromptCacheKey(sessionId);
  if (run.request.executor.kind === 'flow') {
    const flowId = typeof prepared.metadata?.flowId === 'string' ? prepared.metadata.flowId : run.request.executor.id;
    const defVersion =
      typeof prepared.metadata?.definitionVersion === 'number' ? prepared.metadata.definitionVersion : 0;
    if (prepared.metadata?.dagStepKind === 'condition') {
      return `th_fcond_${digest([flowId, defVersion]).slice(0, 28)}`;
    }
    const capFp =
      typeof prepared.metadata?.capabilityFingerprint === 'string' ? prepared.metadata.capabilityFingerprint : '';
    return `th_flow_${digest([flowId, defVersion, capFp]).slice(0, 28)}`;
  }
  return undefined;
}

function stripMessageImagesToNotices(msg: PromptMessage): PromptMessage {
  if (!msg.parts?.length) return msg;
  const imageNotes: string[] = [];
  for (const part of msg.parts) {
    if (part.type === 'image') {
      imageNotes.push(`[Image omitted during context overflow recovery (${part.name}): ${JSON.stringify(part.path)}]`);
    }
  }
  if (!imageNotes.length) return msg;
  return {
    role: msg.role,
    content: msg.content ? `${msg.content}\n\n${imageNotes.join('\n')}` : imageNotes.join('\n'),
  };
}

function clipTextToTokenBudget(text: string, maxTokens: number): string {
  const currentTokens = estimateTokens(text);
  if (currentTokens <= maxTokens) return text;
  if (maxTokens <= 64) {
    const ratio = maxTokens / Math.max(1, currentTokens);
    return text.slice(0, Math.max(32, Math.floor(text.length * ratio)));
  }
  // Scale char budget using this text's actual CJK-aware chars-per-token ratio so
  // dense CJK transcripts never exceed the model's context window after emergency truncation.
  const charsPerToken = Math.max(0.5, text.length / Math.max(1, currentTokens));
  const maxChars = Math.max(200, Math.floor(maxTokens * charsPerToken));
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.6);
  const tail = Math.max(0, maxChars - head - 72);
  let clipped = `${text.slice(0, head)}\n...[truncated ${text.length - head - tail} chars due to context overflow]...\n${tail > 0 ? text.slice(-tail) : ''}`;
  if (estimateTokens(clipped) > maxTokens) {
    const tightenRatio = (maxTokens * 0.92) / Math.max(1, estimateTokens(clipped));
    const tightChars = Math.max(160, Math.floor(maxChars * tightenRatio));
    const tHead = Math.floor(tightChars * 0.6);
    const tTail = Math.max(0, tightChars - tHead - 72);
    clipped = `${text.slice(0, tHead)}\n...[truncated ${text.length - tHead - tTail} chars due to context overflow]...\n${tTail > 0 ? text.slice(-tTail) : ''}`;
  }
  return clipped;
}

function estimatePromptPayloadTokens(messages: readonly PromptMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    total += estimateTokens(msg.content);
    if (msg.parts?.length) {
      for (const part of msg.parts) {
        if (part.type === 'image') total += 4_000;
      }
    }
  }
  return total;
}

/**
 * Builds a bounded emergency message set when an upstream model rejects a request with
 * context-length overflow (strictly before any output or tool side effects):
 * - Level 1: Deterministically condenses older turns into a concise digest appended to the
 *   system prompt while keeping the latest turn intact.
 * - Level 2: Falls back to minimal handoff messages with inline images stripped and head+tail
 *   clipping bounded to 50% of the model context window (CJK-aware token estimation).
 * Returns `undefined` when the prompt is already minimal and cannot be reduced meaningfully.
 */
export function buildEmergencyOverflowMessages(params: {
  currentMessages: readonly PromptMessage[];
  contextWindow?: number;
  handoffMessages: () => PromptMessage[];
}): { messages: PromptMessage[]; level: 1 | 2 } | undefined {
  const originalTokens = estimatePromptPayloadTokens(params.currentMessages);
  if (originalTokens <= 600) return undefined;
  const windowTokens =
    typeof params.contextWindow === 'number' && Number.isFinite(params.contextWindow) && params.contextWindow > 0
      ? params.contextWindow
      : 128_000;
  const maxWindowTokens = Math.max(1_000, Math.min(60_000, Math.floor(windowTokens * 0.5)));
  const targetTokens = Math.min(maxWindowTokens, Math.max(500, Math.floor(originalTokens * 0.55)));

  const systemMsgs = params.currentMessages.filter((msg) => msg.role === 'system');
  const turnMsgs = params.currentMessages.filter((msg) => msg.role !== 'system');

  // Level 1: Multi-turn history exists -> condense older turns into a compact system digest.
  if (turnMsgs.length >= 2) {
    const older = turnMsgs.slice(0, -1);
    const latestTurn = stripMessageImagesToNotices(turnMsgs[turnMsgs.length - 1]!);
    const digestTokenBudget = Math.min(3_000, Math.max(250, Math.floor(targetTokens * 0.25)));
    const perLineTokenCap = Math.min(120, Math.max(32, Math.floor(digestTokenBudget / Math.max(1, older.length))));
    const lines: string[] = [];
    let usedTokens = 0;
    for (let i = older.length - 1; i >= 0; i -= 1) {
      const m = older[i]!;
      const cleaned = redactHandoffText(m.content).replace(/\s+/g, ' ').trim();
      const snippet =
        estimateTokens(cleaned) > perLineTokenCap ? `${clipTextToTokenBudget(cleaned, perLineTokenCap)}...` : cleaned;
      const line = `- ${m.role}: ${snippet}`;
      const lineTokens = estimateTokens(line);
      if (usedTokens + lineTokens > digestTokenBudget && lines.length > 0) break;
      lines.unshift(line);
      usedTokens += lineTokens;
    }
    const digestBlock =
      `[Emergency context summary — earlier turns were condensed after hitting the model context limit]\n` +
      lines.join('\n');
    const latestTokenBudget = Math.max(300, Math.floor(targetTokens * 0.45));
    const boundedLatest: PromptMessage = {
      role: latestTurn.role,
      content: clipTextToTokenBudget(latestTurn.content, latestTokenBudget),
    };
    const baseSystem = systemMsgs.map((m) => m.content).join('\n\n');
    const systemTokenBudget = Math.max(250, Math.floor(targetTokens * 0.3));
    const boundedSystem = baseSystem ? clipTextToTokenBudget(baseSystem, systemTokenBudget) : '';
    const mergedSystem = boundedSystem ? `${boundedSystem}\n\n${digestBlock}` : digestBlock;
    const candidate: PromptMessage[] = [{ role: 'system', content: mergedSystem }, boundedLatest];
    if (estimatePromptPayloadTokens(candidate) < originalTokens * 0.9) {
      return { level: 1, messages: candidate };
    }
  }

  // Level 2: Minimal handoff fallback with inline images stripped and deterministic truncation.
  const handoff = params.handoffMessages().map(stripMessageImagesToNotices);
  const handoffSystems = handoff.filter((m) => m.role === 'system');
  const handoffTurns = handoff.filter((m) => m.role !== 'system');
  const sysTokenCap = Math.max(200, Math.floor(targetTokens * 0.35));
  const turnTokenCap = Math.max(300, Math.floor(targetTokens * 0.65));
  const compactHandoff: PromptMessage[] = [
    ...(handoffSystems.length
      ? [
          {
            role: 'system' as const,
            content: clipTextToTokenBudget(handoffSystems.map((m) => m.content).join('\n\n'), sysTokenCap),
          },
        ]
      : []),
    ...handoffTurns.map((m) => ({
      role: m.role,
      content: clipTextToTokenBudget(
        m.content,
        Math.max(200, Math.floor(turnTokenCap / Math.max(1, handoffTurns.length))),
      ),
    })),
  ];
  if (compactHandoff.length > 0 && estimatePromptPayloadTokens(compactHandoff) < originalTokens * 0.9) {
    return { level: 2, messages: compactHandoff };
  }
  return undefined;
}
export async function dispatch(
  store: Store,
  secrets: Secrets,
  runtimes: Record<Kind, Runtime>,
  execution: Execution,
  oauth?: OAuthService,
  onSteerReady?: (handler: ((message: PromptMessage) => Promise<boolean>) | undefined) => void,
  chatGptSiwc?: ChatGptSiwcService,
): Promise<ExecutionResult> {
  const { run, prepared } = execution;
  const configured =
    run.request.modelOverride ?? prepared.selection ?? defaultSelection(store, run.request.executor.kind);
  if (!configured) throw new HostError('MODEL_SELECTION_REQUIRED');
  const baseSelection = parseSelection(configured);
  const hostedRole = roleRoute(store, baseSelection, execution);
  const selection = hostedRole ? { kind: 'modelRoute' as const, routeId: hostedRole.id } : baseSelection;
  const isOwned =
    run.request.executor.kind === 'bot' && prepared.sessionMode !== 'new_ephemeral' && !!prepared.sessionRef;
  const sessionId = isOwned ? computeHarnessSessionKey(run.request.executor.id, prepared.sessionRef!) : undefined;
  const rawSessionId = run.request.target.sessionId ?? prepared.sessionRef;
  const previous = sessionId ? store.get<OwnedSession>(TABLE.session, sessionId) : undefined;
  const preferred =
    prepared.sessionMode === 'resume_owned' &&
    prepared.contextFingerprint &&
    prepared.contextFingerprint === previous?.fingerprint
      ? previous
      : undefined;
  const handoffPolicy = readCrossProviderHandoffPolicy(store);
  const nonOwnerOrigin =
    (typeof run.request.origin?.principalId === 'string' &&
      run.request.origin.principalId.trim().length > 0 &&
      run.request.origin.principalId.trim() !== 'owner') ||
    isNonOwnerChannelOrigin(run.request.origin);
  const isGroupChannel = run.request.origin?.kind === 'channel' && run.request.origin?.chatType === 'group';
  const explicitSwitch = Boolean(
    !nonOwnerOrigin &&
      !isGroupChannel &&
      run.request.trigger !== 'memory_review' &&
      run.request.trigger !== 'memory_curation' &&
      run.request.trigger !== 'flow_retrospective' &&
      (run.request.modelOverride !== undefined ||
        run.request.origin?.switchOnce === true ||
        prepared.metadata?.explicitModelSwitch === true),
  );
  const approved = new Set<string>(sessionId ? [...(sessionHandoffApprovals.get(sessionId) ?? [])] : []);
  function handoffMessages(): PromptMessage[] {
    const latestInput = prepared.messages.findLast((item) => item.role === 'user');
    const system: PromptMessage[] =
      run.request.executor.kind === 'flow'
        ? prepared.messages.filter((item) => item.role === 'system')
        : [
            {
              role: 'system',
              content:
                typeof prepared.metadata?.handoffSystem === 'string'
                  ? prepared.metadata.handoffSystem
                  : 'Work with the current user input.',
            },
          ];
    return latestInput ? [...system, latestInput] : system;
  }
  function boundedHandoffMessages(targetContextWindow?: number): PromptMessage[] {
    if (handoffPolicy === 'strict_always_ask' || run.request.executor.kind === 'flow') {
      return handoffMessages();
    }
    const base = handoffMessages();
    const system = base.filter((item) => item.role === 'system');
    const latestInput = base.findLast((item) => item.role === 'user');
    const prior = prepared.messages.filter((item) => item.role !== 'system').slice(0, -1);
    const isNonOwner = nonOwnerOrigin || prepared.metadata?.nonOwner === true;
    let remaining = computeHandoffCharBudget(targetContextWindow, latestInput?.content.length ?? 0);
    const ledgerBudget = !isNonOwner && remaining > 512 ? Math.min(2_000, Math.floor(remaining * 0.25)) : 0;
    const ledger = ledgerBudget >= 120 ? buildHandoffWorkingStateLedger(store, rawSessionId, ledgerBudget) : undefined;
    if (!prior.length && !ledger) return base;
    const rawTurns: PromptMessage[] = [];
    if (ledger) {
      rawTurns.push({ role: 'user', content: ledger });
      remaining -= ledger.length;
    }
    const kept: PromptMessage[] = [];
    for (let i = prior.length - 1; i >= 0; i -= 1) {
      const msg = prior[i]!;
      const safeContent = redactHandoffText(msg.content);
      if (safeContent.length > remaining && kept.length > 0) break;
      const clipped = safeContent.length > remaining ? safeContent.slice(-remaining) : safeContent;
      kept.unshift({ role: msg.role, content: clipped });
      remaining -= clipped.length;
      if (remaining <= 256) break;
    }
    rawTurns.push(...kept);
    if (latestInput) rawTurns.push(latestInput);
    // Coalesce consecutive same-role messages so strict alternating providers (Anthropic)
    // never reject adjacent `role: 'user'` turns (e.g. `<working_state_ledger>` + user input).
    const coalesced: PromptMessage[] = [];
    for (const msg of rawTurns) {
      const prev = coalesced[coalesced.length - 1];
      if (prev && prev.role === msg.role) {
        const mergedContent =
          prev.content && msg.content ? `${prev.content}\n\n${msg.content}` : prev.content || msg.content;
        const mergedParts =
          prev.parts?.length || msg.parts?.length
            ? [
                ...(prev.parts ?? (prev.content ? [{ type: 'text' as const, text: prev.content }] : [])),
                ...(msg.parts ?? (msg.content ? [{ type: 'text' as const, text: msg.content }] : [])),
              ]
            : undefined;
        coalesced[coalesced.length - 1] = {
          role: prev.role,
          content: mergedContent,
          ...(mergedParts ? { parts: mergedParts } : {}),
        };
      } else {
        coalesced.push(msg);
      }
    }
    return [...system, ...coalesced];
  }
  function sequenceOf(id: unknown): number | undefined {
    if (!isOwned || typeof id !== 'string') return;
    const message = store.get('messages', id);
    return message?.sessionId === prepared.sessionRef && typeof message?.seq === 'number' ? message.seq : undefined;
  }
  function historySince(floor: number | undefined): PromptMessage[] {
    const history = prepared.metadata?.historyIds;
    if (floor === undefined || !Array.isArray(history)) return handoffMessages();
    const prior = prepared.messages.filter((item) => item.role !== 'system').slice(0, -1);
    if (prior.length !== history.length) return handoffMessages();
    const current = handoffMessages();
    const recent = prior.filter((_, index) => (sequenceOf(history[index]) ?? -1) >= floor);
    return [
      ...current.filter((item) => item.role === 'system'),
      ...recent,
      ...current.filter((item) => item.role === 'user'),
    ];
  }
  const needsTools = (prepared as PreparedRun & { requiresTools?: boolean }).requiresTools === true;
  const history = prepared.metadata?.historyIds;
  const allowFreshRoute =
    !previous &&
    run.request.trigger !== 'memory_review' &&
    !(Array.isArray(history) && history.length) &&
    !prepared.messages.slice(0, -1).some((message) => message.role !== 'system');
  const options = {
    previous,
    preferPrevious: !!preferred,
    stickyPrevious: !!previous && !explicitSwitch,
    handoffPolicy,
    explicitSwitch,
    tools: needsTools,
    allowFreshRoute,
    reservations: true,
    images: prepared.metadata?.hasImages === true,
    draft: hostedRole,
  };
  const preflight = resolve(store, selection, options);
  const now = Date.now();
  const stale = new Map(
    preflight.candidates.flatMap(({ connection, model }) => {
      // Never spawn `agy -p /usage` on the dispatch hot path; routing uses cached Antigravity snapshots.
      if (
        !connection ||
        connection.kind === 'antigravity' ||
        !model?.verified ||
        !connection.enabled ||
        connection.authStatus !== 'passed' ||
        !runtimes[connection.kind].quota
      )
        return [];
      const quota = readQuota(store, connection, now);
      const refresh =
        !quota ||
        now - quota.observedAt >= 4 * 60_000 ||
        quota.windows.some((window) => window.resetsAt && quota.observedAt < window.resetsAt && window.resetsAt <= now);
      return refresh ? [[connection.id, connection] as const] : [];
    }),
  );
  if (stale.size)
    await refreshRoutingQuota(store, [...stale.values()], (connection) => runtimes[connection.kind], execution.signal);
  const snapshot = stale.size ? resolve(store, selection, options) : preflight;
  const permitted = new Set(snapshot.candidates.map(candidateIdentity));
  const initial = snapshot.candidates.find((candidate) => candidate.key === snapshot.picked);
  const initialDestination =
    initial?.status === 'eligible' && initial.connection ? destination(initial.connection) : undefined;
  const rejectedConnections = new Set<string>();
  let lastConnection: Connection | undefined;
  let lastFailedCandidate: Candidate | undefined;
  const attempted = new Set<string>();
  let terminalCode: string | undefined;
  let switchOffer: SwitchOffer | undefined;
  let reservedDestination: string | undefined;
  let retry: typeof snapshot | undefined;
  const retried = new Set<string>();
  let rotatedStaleSession = false;
  let forceFreshSession = false;
  let overflowRecoveryAttempts = 0;
  let emergencyOverrideMessages: PromptMessage[] | undefined;
  let lastErrorDetails: Data | undefined;

  const pickDiagnosticDetails = (err: unknown): Data | undefined => {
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
    return Object.keys(out).length > 0 ? out : undefined;
  };

  function latest(candidate: NonNullable<typeof initial>, allocation: typeof snapshot) {
    if (hostedRole && store.get(TABLE.settings, 'role-defaults')?.version !== hostedRole.version) {
      throw new HostError('MODEL_VERSION_CONFLICT');
    }
    const current = resolve(store, selection, { ...options, approved, initialDestination, reservedDestination });
    if (
      allocation.accountPick &&
      !modelRoutes(store).some(
        (pool) => pool.id === allocation.accountPick?.id && pool.version === allocation.accountPick.version,
      )
    )
      throw new HostError('MODEL_VERSION_CONFLICT');
    if (
      current.route?.version !== snapshot.route?.version ||
      current.effective?.id !== snapshot.effective?.id ||
      current.effective?.version !== snapshot.effective?.version
    )
      throw new HostError('MODEL_VERSION_CONFLICT');
    const fresh = current.candidates.find((item) => candidateIdentity(item) === candidateIdentity(candidate));
    if (!fresh?.connection) {
      throw new HostError('MODEL_VERSION_CONFLICT');
    }
    return fresh;
  }

  while (!execution.signal.aborted) {
    const isRetry = !!retry;
    const next =
      retry ??
      (attempted.size
        ? resolve(store, selection, {
            ...options,
            approved,
            initialDestination,
            permitted,
            excluded: attempted,
            rejectedConnections,
            preferredKind: lastConnection?.kind,
            preferredAccount: lastConnection?.id,
          })
        : snapshot);
    retry = undefined;
    const candidate = next.candidates.find((item) => item.key === next.picked);
    if (!candidate?.connection || !candidate.model) break;
    const { connection, model } = candidate;
    const allowWebSearch = execution.prepared.metadata?.allowWebSearch === true;
    const executionProfile = resolveExecutionProfile({
      run,
      prepared,
      nonOwner: nonOwnerOrigin || prepared.metadata?.nonOwner === true,
    });
    const dataRoot =
      typeof prepared.metadata?.dataRoot === 'string' && prepared.metadata.dataRoot.trim()
        ? prepared.metadata.dataRoot.trim()
        : undefined;
    const webSearchConfig = store.get<Item & { provider?: string }>('web_search_settings', 'default');
    const customSearchProvider = typeof webSearchConfig?.provider === 'string' && webSearchConfig.provider !== 'auto';
    const rawTools =
      modelSupportsTools(connection, model) && runtimes[connection.kind].tools ? (prepared.tools ?? []) : [];
    // Hide TideHand's duplicate `web_search` function tool when the selected runtime
    // provides native first-party web search and no custom BYO search provider is configured,
    // and deduplicate host file/shell bridge tools when native CLI workspace tools are enabled.
    const webDedupedTools =
      allowWebSearch && hasNativeRuntimeWebSearch(connection.kind) && !customSearchProvider
        ? rawTools.filter((tool) => tool.name !== 'web_search')
        : rawTools;
    const tools = filterRedundantHostTools(webDedupedTools, executionProfile, connection.kind);
    const identity = destination(connection);
    attempted.add(candidate.key);
    const fromConnection = lastConnection?.id ?? previous?.connectionId;
    lastConnection = connection;
    if (!snapshot.autoFallback && attempted.size > 1) break;
    if (
      !snapshot.autoFallback &&
      selection.kind !== 'direct' &&
      candidate.status === 'needs_handoff' &&
      !previous &&
      candidate.connectionId !== snapshot.effective?.candidates.find((item) => item.enabled)?.connectionId
    )
      break;

    const fresh = latest(candidate, next);
    if (fresh.status === 'ineligible') throw new HostError(fresh.reason ?? 'MODEL_CANDIDATE_UNAVAILABLE');
    const fromConnRecord = fromConnection ? store.get<Connection>(TABLE.connection, fromConnection) : undefined;
    const sameProviderFallback = Boolean(
      handoffPolicy !== 'strict_always_ask' &&
        fromConnRecord &&
        providerDataDomain(fromConnRecord) === providerDataDomain(connection),
    );
    const routeTrustedFallback = Boolean(
      handoffPolicy === 'trust_configured_routes' &&
        selection.kind !== 'direct' &&
        snapshot.route &&
        !snapshot.route.automatic,
    );
    const switchingAfterAttempt =
      attempted.size > 1 &&
      fromConnection !== connection.id &&
      !approved.has(identity) &&
      !sameProviderFallback &&
      !routeTrustedFallback;
    if (fresh.status === 'needs_handoff' || switchingAfterAttempt) {
      if (
        run.request.trigger === 'memory_review' ||
        run.request.trigger === 'memory_curation' ||
        run.request.trigger === 'flow_retrospective'
      ) {
        throw new HostError('MODEL_HANDOFF_REVIEW_SCOPE_UNAVAILABLE');
      }
      const messages = handoffMessages();
      const canRememberHandoff = Boolean(sessionId && !nonOwnerOrigin && !isGroupChannel);
      const handoff = await execution.ask('approval', {
        type: 'model_handoff',
        riskLevel: 'low',
        from: fromConnection,
        destination: {
          connectionId: connection.id,
          name: connection.name,
          identityEpoch: connection.identityEpoch,
          modelId: model.modelId,
        },
        ...(canRememberHandoff ? { sessionApprovalEligible: true, sessionScopeLabel: connection.name } : {}),
        data: {
          categories: [
            run.request.executor.kind === 'flow' ? 'flow_definition' : 'bot_identity',
            'current_input',
            ...(tools.length ? ['tool_descriptions'] : []),
          ],
          messages: messages.length,
          digest: digest([messages, tools]),
        },
      });
      if (handoff.decision !== 'allow' && handoff.approved !== true) throw new HostError('MODEL_HANDOFF_DENIED');
      approved.add(identity);
      if (canRememberHandoff && handoff.rememberForSession === true && sessionId) {
        rememberSessionHandoffApproval(sessionId, identity);
      }
    }
    if (execution.signal.aborted) throw new HostError('EXECUTION_CANCELLED');
    if (latest(candidate, next).status !== 'eligible') throw new HostError('MODEL_CANDIDATE_UNAVAILABLE');
    const wantOwned =
      !forceFreshSession &&
      !!preferred?.handle &&
      preferred.connectionId === connection.id &&
      preferred.identityEpoch === connection.identityEpoch &&
      preferred.modelId === model.modelId;
    const previousIdentity = previous ? `${previous.connectionId}:${previous.identityEpoch}` : undefined;
    const switchedDestination = Boolean(previousIdentity && previousIdentity !== identity);
    const changedDestination = approved.has(identity) || switchedDestination;
    const preserveBoundedHistory = switchedDestination && (explicitSwitch || sameProviderFallback);
    const configuredFirst = snapshot.effective?.candidates.find((item) => item.enabled)?.connectionId;
    const restrictedInitial = allowFreshRoute && !!configuredFirst && candidate.connectionId !== configuredFirst;
    const restrictHistory =
      (changedDestination && !preserveBoundedHistory) || restrictedInitial || previous?.restrictHistory === true;
    const historyFloor =
      (changedDestination && !preserveBoundedHistory) || restrictedInitial
        ? sequenceOf(prepared.metadata?.userMessageId)
        : previous?.historyFloor;
    const baseMessages = emergencyOverrideMessages
      ? emergencyOverrideMessages
      : preserveBoundedHistory
        ? boundedHandoffMessages(model.contextWindow)
        : changedDestination || restrictedInitial
          ? handoffMessages()
          : restrictHistory
            ? historySince(historyFloor)
            : prepared.messages;
    const messagesWithUiFallback = emergencyOverrideMessages
      ? baseMessages
      : applyNoUiToolsFallback(baseMessages, prepared.tools, tools);
    const syncedSegments = emergencyOverrideMessages
      ? undefined
      : resolveRuntimeSystemSegments(prepared, messagesWithUiFallback);
    const deduped = emergencyOverrideMessages
      ? { messages: messagesWithUiFallback, systemSegments: undefined }
      : applyCliWorkspaceInstructionDedupe({
          runtimeKind: connection.kind,
          executionProfile,
          prepared,
          messages: messagesWithUiFallback,
          systemSegments: syncedSegments,
        });
    const messages = deduped.messages;
    const runtimeSystemSegments = deduped.systemSegments;
    const promptCacheKey = resolvePromptCacheKey(run, prepared, sessionId);
    const promptCachePrefs = readPromptCachePreferences(store);
    const cacheCompat = createCacheCompatPort(store);
    // Resolve reasoning effort in strict priority:
    // task selection -> candidate override -> route effort -> persisted session effort (cold resume cache stability) -> model default.
    const persistedEffort = wantOwned ? preferred?.effort : undefined;
    const effortChain = [
      selection.effort,
      candidate.effort,
      snapshot.effective?.effort,
      persistedEffort,
      model.overrides?.defaultEffort,
    ].filter((tier): tier is string => typeof tier === 'string' && tier.length > 0);
    const effort = effortChain.find((tier) => model.efforts.includes(tier));
    const fastTier = selection.fast ? model.fastTier : undefined;
    const routing =
      snapshot.route && snapshot.effective
        ? {
            id: snapshot.route.id,
            version: snapshot.route.version,
            effectiveId: snapshot.effective.id,
            effectiveVersion: snapshot.effective.version,
          }
        : undefined;
    const attemptId = execution.attempt({
      connectionId: connection.id,
      connectionName: connection.name,
      connectionVersion: connection.version,
      identityEpoch: connection.identityEpoch,
      modelId: model.modelId,
      harness: connection.kind,
      effort,
      fast: fastTier ? true : undefined,
      routingReason: next.ranking,
      routeName: snapshot.route?.name,
      effectiveRoute: snapshot.effective?.name,
      routeId: snapshot.route?.id,
      routeVersion: snapshot.route?.version,
      selection,
      decision: isRetry ? 'retry' : attempted.size > 1 ? 'fallback' : 'initial',
      fromConnection,
      fallbackReason: terminalCode,
      accountPoolId: next.accountPick?.id,
      exposedToolCount: tools.length,
      unavailableToolCount: (prepared.tools?.length ?? 0) - tools.length,
      candidates: snapshot.candidates.map(candidateSummary),
      context: {
        messages: messages.length,
        digest: digest(messages),
        handoff: changedDestination,
        restricted: restrictedInitial,
      },
    });
    const strategy = routeStrategy(next.effective?.strategy);
    const outerPick =
      !hostedRole && strategy && next.cursorId && next.outerPicked && next.ranking !== 'continuity'
        ? reserveRoutePick(store, next.cursorId, strategy, next.outerPicked, next.participants)
        : undefined;
    const account = next.accountPick;
    const innerPick = account
      ? reserveRoutePick(store, account.cursor, account.strategy, account.picked, account.participants)
      : undefined;
    const release = reserve(store, identity);
    reservedDestination = identity;
    const activeCandidateKey = candidate.key;
    let sent = false;
    let accepted = false;
    function accept(evidence?: Record<string, unknown>) {
      if (!sent) throw new HostError('MODEL_PROTOCOL_ERROR');
      if (accepted) return;
      execution.phase(attemptId, 'accepted', evidence);
      accepted = true;
      clearCandidateFailure(store, activeCandidateKey);
      outerPick?.accept();
      innerPick?.accept();
    }
    let effect = false;
    let output = false;
    const requestedMaxOutput =
      typeof prepared.metadata?.maxOutputTokens === 'number' && prepared.metadata.maxOutputTokens > 0
        ? Math.floor(prepared.metadata.maxOutputTokens)
        : undefined;
    const effectiveMaxOutput =
      requestedMaxOutput && model.maxOutput
        ? Math.min(model.maxOutput, requestedMaxOutput)
        : (requestedMaxOutput ?? model.maxOutput);
    const effectiveSignal =
      run.request.trigger === 'flow_retrospective'
        ? AbortSignal.any([execution.signal, AbortSignal.timeout(45_000)])
        : execution.signal;
    try {
      const response = await runtimes[connection.kind].run({
        connection,
        modelId: model.modelId,
        effort,
        fastTier,
        allowWebSearch,
        executionProfile,
        ...(dataRoot ? { dataRoot } : {}),
        contextWindow: model.contextWindow,
        maxOutput: effectiveMaxOutput,
        endpoint: model.endpoint,
        protocol: model.protocol,
        onQuota: (quota) => writeQuota(store, connection, quota),
        credentials: await credentialsFor(secrets, connection, oauth, { chatGptSiwc }),
        refreshCredentials:
          connection.authMode === 'oauth' && (oauth || chatGptSiwc)
            ? () => credentialsFor(secrets, connection, oauth, { chatGptSiwc, forceRefresh: true })
            : undefined,
        messages,
        ...(runtimeSystemSegments ? { systemSegments: runtimeSystemSegments } : {}),
        tools,
        handle: wantOwned ? preferred.handle : undefined,
        ...(promptCacheKey ? { promptCacheKey } : {}),
        promptCacheTtl: promptCachePrefs.ttl,
        cacheCompat,
        sessionMode: wantOwned ? 'resume_owned' : isOwned ? 'new_owned' : 'new_ephemeral',
        signal: effectiveSignal,
        sent() {
          if (execution.signal.aborted) throw new HostError('EXECUTION_CANCELLED');
          if (latest(candidate, next).status !== 'eligible') throw new HostError('MODEL_CANDIDATE_UNAVAILABLE');
          if (!sent) execution.phase(attemptId, 'send_intent');
          sent = true;
        },
        accepted: accept,
        delta(text) {
          if (!text) return;
          accept();
          output = true;
          execution.delta(text);
        },
        reasoningDelta(text) {
          if (!text) return;
          accept();
          execution.reasoningDelta?.(text);
        },
        recordUiBlock(block) {
          accept();
          output = true;
          execution.recordUiBlock?.(block);
        },
        stageGeneratedImage: execution.stageGeneratedImage,
        onSteerReady,
        callTool(callId, name, input) {
          if (!sent || execution.signal.aborted || !tools.some((tool) => tool.name === name)) {
            throw new HostError('MODEL_TOOL_DENIED');
          }
          const destinationNow = store.get<Connection>(TABLE.connection, connection.id);
          if (!destinationNow?.enabled || destinationNow.identityEpoch !== connection.identityEpoch) {
            throw new HostError('MODEL_TOOL_DENIED');
          }
          effect = true;
          return execution.callTool(attemptId, callId, name, input);
        },
        ask(details) {
          // Unattended scheduled/trial/webhook/child runs auto-dismiss interactive model questions instead of hanging 24h.
          if (isUnattendedFailClosedRun(run)) {
            return Promise.resolve({
              decision: 'deny',
              unattended: true,
              answer:
                'Unattended run cannot pause for interactive user input; proceed with safe defaults or report what needs human attention.',
            });
          }
          return execution.ask('input', details);
        },
        askApproval(details) {
          if (execution.approveNativeTool) {
            return execution.approveNativeTool({
              ...details,
              ...(executionProfile.failClosedOnApproval ? { failClosedOnApproval: true } : {}),
            });
          }
          if (executionProfile.failClosedOnApproval) {
            return Promise.resolve({ decision: 'deny', unattended: true });
          }
          return execution.ask('approval', details);
        },
      });
      if (!sent || !accepted) throw new HostError('MODEL_PROTOCOL_ERROR');
      execution.phase(attemptId, 'terminal', { accepted, output, effect });
      if (sessionId && run.request.origin?.switchOnce !== true) {
        const decoratorStamps = Array.isArray(prepared.metadata?.contextFingerprintStamps)
          ? (prepared.metadata.contextFingerprintStamps as unknown[]).filter(
              (s): s is string => typeof s === 'string' && s.length > 0,
            )
          : undefined;
        store.put<OwnedSession>(TABLE.session, {
          id: sessionId,
          connectionId: connection.id,
          identityEpoch: connection.identityEpoch,
          modelId: model.modelId,
          fingerprint: prepared.contextFingerprint ?? '',
          ...(decoratorStamps && decoratorStamps.length > 0 ? { decoratorStamps } : {}),
          ...(executionProfile.workspacePath ? { cwd: executionProfile.workspacePath } : {}),
          handle: response.handle ?? '',
          ...(effort ? { effort } : {}),
          restrictHistory,
          historyFloor,
          routing,
        });
      }
      const data: Record<string, unknown> = {};
      if (response.usage) data.usage = response.usage;
      if (response.usageMeta) data.usageMeta = response.usageMeta;
      return { text: response.text, data: Object.keys(data).length ? data : undefined };
    } catch (error) {
      const code = failureCode(error);
      const outcome = error instanceof RunError ? error.outcome : undefined;
      if (outcome === 'cancelled' || (!sent && execution.signal.aborted)) {
        execution.phase(attemptId, 'terminal', { cancelled: true, accepted, output, effect });
        throw new HostError('EXECUTION_CANCELLED');
      }
      const diagDetails = pickDiagnosticDetails(error);
      const rawErrorText = [
        error instanceof Error ? error.message : String(error ?? ''),
        typeof diagDetails?.protocolMessage === 'string' ? diagDetails.protocolMessage : '',
      ]
        .filter(Boolean)
        .join(' ');
      const isContextOverflow = code === 'MODEL_CONTEXT_OVERFLOW' || isContextOverflowErrorMessage(rawErrorText);
      if (isContextOverflow && overflowRecoveryAttempts === 0 && !output && !effect) {
        const recovered = buildEmergencyOverflowMessages({
          currentMessages: messages,
          contextWindow: model.contextWindow,
          handoffMessages,
        });
        if (recovered) {
          overflowRecoveryAttempts += 1;
          emergencyOverrideMessages = recovered.messages;
          if (sessionId) {
            forceFreshSession = true;
            store.remove(TABLE.session, sessionId);
          }
          execution.phase(attemptId, 'rejected_unexecuted', {
            code: 'MODEL_CONTEXT_OVERFLOW',
            sent,
            overflowRecoveryLevel: recovered.level,
          });
          attempted.delete(candidate.key);
          retry = next;
          continue;
        }
      }
      const refusedStaleSession =
        wantOwned &&
        !rotatedStaleSession &&
        !output &&
        !effect &&
        Boolean(sessionId) &&
        (code === 'MODEL_SESSION_REFUSED' || isRefusedSessionMessage(rawErrorText));
      if (refusedStaleSession && sessionId) {
        rotatedStaleSession = true;
        forceFreshSession = true;
        store.remove(TABLE.session, sessionId);
        execution.phase(attemptId, 'rejected_unexecuted', {
          code: 'MODEL_SESSION_REFUSED',
          sent,
          rotatedSession: true,
        });
        attempted.delete(candidate.key);
        retry = next;
        continue;
      }
      const effectiveCode = isContextOverflow ? 'MODEL_CONTEXT_OVERFLOW' : code;
      const effectiveDiagDetails = isContextOverflow
        ? {
            ...(diagDetails ?? {}),
            ...(typeof model.contextWindow === 'number' ? { contextWindow: model.contextWindow } : {}),
            estimatedTokens: estimatePromptPayloadTokens(messages),
          }
        : diagDetails;
      if (!sent || (outcome === 'unexecuted' && !accepted && !output && !effect)) {
        execution.phase(attemptId, 'rejected_unexecuted', { code: effectiveCode, sent });
        lastFailedCandidate = candidate;
        if (snapshot.autoFallback) {
          recordCandidateFailure(store, candidate.key);
        }
        if (sent && error instanceof RunError && !error.retryable) {
          if (!snapshot.autoFallback && selection.kind !== 'direct') {
            switchOffer = computeSwitchOffer(store, {
              selection,
              snapshot,
              failedCandidate: candidate,
              failedConnection: connection,
              failureCode: effectiveCode,
              previous,
              needsTools,
              hasImages: prepared.metadata?.hasImages === true,
            });
          }
          const combinedDetails = { ...(effectiveDiagDetails ?? {}), ...(switchOffer ? { switchOffer } : {}) };
          throw new HostError(effectiveCode, Object.keys(combinedDetails).length > 0 ? combinedDetails : undefined);
        }
        terminalCode = effectiveCode;
        lastErrorDetails = effectiveDiagDetails;
        if (effectiveCode === 'MODEL_UPSTREAM_TEMPORARY' && outcome === 'unexecuted' && !retried.has(candidate.key)) {
          retried.add(candidate.key);
          retry = next;
          continue;
        }
        if (
          effectiveCode.startsWith('MODEL_RUNTIME_') ||
          [
            'MODEL_AUTH_FAILED',
            'MODEL_AUTH_REQUIRED',
            'MODEL_ACCOUNT_CHANGED',
            'MODEL_RATE_LIMITED',
            'MODEL_RUNTIME_MISSING',
            'MODEL_PAYMENT_REQUIRED',
            'MODEL_CONNECTION_DISABLED',
          ].includes(effectiveCode)
        ) {
          rejectedConnections.add(connection.id);
        }
        continue;
      }
      if (outcome === 'failed') {
        execution.phase(attemptId, 'terminal', { code: effectiveCode, accepted, output, effect });
        throw new HostError(effectiveCode, effectiveDiagDetails);
      }
      const extraDetails = {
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
      execution.phase(attemptId, 'unknown', { code, accepted, output, effect, ...extraDetails });
      throw new HostError('EXECUTION_UNKNOWN', { code, ...extraDetails });
    } finally {
      reservedDestination = undefined;
      release();
      outerPick?.release();
      innerPick?.release();
    }
  }
  if (execution.signal.aborted) throw new HostError('EXECUTION_CANCELLED');
  const retryAt = Math.min(
    ...snapshot.candidates.flatMap((candidate) => (candidate.retryAt ? [candidate.retryAt] : [])),
  );
  const finalCode =
    terminalCode ?? (Number.isFinite(retryAt) ? 'MODEL_QUOTA_EXHAUSTED' : 'MODEL_NO_ELIGIBLE_CANDIDATE');
  if (!switchOffer && !snapshot.autoFallback && selection.kind !== 'direct') {
    const failedTarget = lastFailedCandidate ?? snapshot.candidates.find((candidate) => candidate.connection);
    if (failedTarget?.connection) {
      switchOffer = computeSwitchOffer(store, {
        selection,
        snapshot,
        failedCandidate: failedTarget,
        failedConnection: failedTarget.connection,
        failureCode: finalCode,
        previous,
        needsTools,
        hasImages: prepared.metadata?.hasImages === true,
      });
    }
  }
  const primaryReason =
    finalCode === 'MODEL_NO_ELIGIBLE_CANDIDATE'
      ? snapshot.candidates.find((candidate) => typeof candidate.reason === 'string' && candidate.reason.length > 0)
          ?.reason
      : undefined;
  throw new HostError(finalCode, {
    ...(lastErrorDetails ?? {}),
    ...(primaryReason ? { reason: primaryReason } : {}),
    candidates: snapshot.candidates.map(candidateSummary),
    retryAt: Number.isFinite(retryAt) ? retryAt : undefined,
    ...(switchOffer ? { switchOffer } : {}),
  });
}
