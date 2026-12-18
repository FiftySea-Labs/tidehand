import { createHash } from 'node:crypto';
import {
  HostError,
  type CrossProviderHandoffPolicy,
  type Data,
  type Execution,
  type ModelSelection,
  type PreparedRun,
  type PromptMessage,
  type Run,
  type Store,
  type SwitchOffer,
  type ToolDefinition,
} from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { renderSystemSegments } from '../context/segments';
import { computeSessionPromptCacheKey } from '../context/session-keys';
import { applyNoUiToolsFallback } from '../policy/rich-output-prompt';
import { isUnattendedFailClosedRun } from '../policy/run-origin';
import { unwrapDeferredToolCall } from '../tools/redaction';
import { clampAutomatedPersistentEffort } from './codex-effort';
import type { ToolExecutionProfile } from './execution-profile';
import {
  applyCliWorkspaceInstructionDedupe,
  computeHandoffCharBudget,
  filterMinimizedHandoffSystemSegments,
  isMidTurnAutoFallbackEligibleCode,
  rememberSessionHandoffApproval,
  resolveRuntimeSystemSegments,
} from './dispatch-diagnostics';
import {
  applyFallbackCompactionSummary,
  redactHandoffText,
  resolveFallbackCompactionSummary,
} from './dispatch-overflow';
import { buildHandoffWorkingStateLedger } from './handoff-ledger';
import { providerDataDomain } from './provider-pools';
import {
  canonicalModelFamily,
  destination,
  modelExplicitlyRejectsImages,
  readQuota,
  resolve,
  type Candidate,
} from './routes';
import { buildStepRelayMessages, type StepRelaySnapshot } from './step-relay';
import type { CandidateConfig, Connection, Model, OwnedSession } from './types';

export function attachDispatchedWarmSnapshot(params: {
  sessionId?: string;
  run: Run;
  prepared: PreparedRun;
  emergencyOverrideMessages?: PromptMessage[];
  changedDestination: boolean;
  runtimeSystemSegments?: ReturnType<typeof resolveRuntimeSystemSegments>;
  connection: Connection;
  model: Model;
  snapshot: ReturnType<typeof resolve>;
  selection: ModelSelection;
  promptCacheKey?: string;
  tools: ToolDefinition[];
  messages: PromptMessage[];
}): void {
  const {
    sessionId,
    run,
    prepared,
    emergencyOverrideMessages,
    changedDestination,
    runtimeSystemSegments,
    connection,
    model,
    snapshot,
    selection,
    promptCacheKey,
    tools,
    messages,
  } = params;
  if (
    !sessionId ||
    run.request.executor.kind !== 'bot' ||
    run.request.trigger !== 'bot_message' ||
    prepared.metadata?.nonOwner === true ||
    emergencyOverrideMessages ||
    changedDestination ||
    !runtimeSystemSegments
  ) {
    return;
  }
  prepared.metadata = {
    ...(prepared.metadata ?? {}),
    __dispatchedWarmSnapshot: {
      connectionId: connection.id,
      modelId: model.modelId,
      ...(snapshot.route
        ? {
            routeId: snapshot.route.id,
            routeVersion: snapshot.route.version,
            ...(selection.kind === 'providerRoute' ? { routeModelKey: selection.modelKey } : {}),
          }
        : {}),
      ...(promptCacheKey ? { promptCacheKey } : {}),
      systemSegments: runtimeSystemSegments,
      tools,
      sentMessages: messages
        .filter((msg) => msg.role === 'user' || msg.role === 'assistant')
        .map((msg) => ({
          role: msg.role as 'user' | 'assistant',
          content: msg.content,
          ...(msg.parts?.length ? { parts: msg.parts } : {}),
        })),
      capturedAt: Date.now(),
    },
  };
}

export const NON_SILENT_REPLAY_TOOLS = new Set([
  'ask_user',
  'request_user_location',
  'attach_file',
  'browser_evaluate',
]);

export function resolveLogicalToolName(
  name: string,
  input: Data,
  resolveFlowStepToolName?: (stepId: string) => string | undefined,
): string {
  return unwrapDeferredToolCall(name, input, resolveFlowStepToolName ? { resolveFlowStepToolName } : undefined)
    .effectiveName;
}

export function createFlowStepToolResolver(
  prepared: PreparedRun,
): ((stepId: string) => string | undefined) | undefined {
  const steps = prepared.metadata?.steps;
  if (!Array.isArray(steps) || steps.length === 0) return undefined;
  const byStepId = new Map<string, string>();
  for (const item of steps as Array<{ id?: unknown; kind?: unknown; toolName?: unknown }>) {
    if (
      item?.kind === 'tool' &&
      typeof item.id === 'string' &&
      item.id.trim() &&
      typeof item.toolName === 'string' &&
      item.toolName.trim()
    ) {
      byStepId.set(item.id.trim(), item.toolName.trim());
    }
  }
  return byStepId.size > 0 ? (stepId: string) => byStepId.get(stepId) : undefined;
}

export function resolveReadOnlySafeMcpTools(prepared: PreparedRun): ReadonlySet<string> | undefined {
  return Array.isArray(prepared.metadata?.readOnlySafeMcpToolNames)
    ? new Set(
        (prepared.metadata.readOnlySafeMcpToolNames as unknown[]).filter(
          (name): name is string => typeof name === 'string' && name.length > 0,
        ),
      )
    : undefined;
}

export function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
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

export function buildHandoffMessages(
  run: Run,
  prepared: PreparedRun,
  options?: { preserveFullSystem?: boolean },
): PromptMessage[] {
  const latestInput = prepared.messages.findLast((item) => item.role === 'user');
  let system: PromptMessage[];
  if (run.request.executor.kind === 'flow') {
    system = prepared.messages.filter((item) => item.role === 'system');
  } else if (prepared.systemSegments) {
    const segments = options?.preserveFullSystem
      ? prepared.systemSegments
      : filterMinimizedHandoffSystemSegments(prepared.systemSegments);
    const rendered = renderSystemSegments(segments);
    system = [
      {
        role: 'system',
        content: rendered.trim()
          ? rendered
          : typeof prepared.metadata?.handoffSystem === 'string'
            ? prepared.metadata.handoffSystem
            : 'Work with the current user input.',
      },
    ];
  } else {
    system = [
      {
        role: 'system',
        content:
          typeof prepared.metadata?.handoffSystem === 'string'
            ? prepared.metadata.handoffSystem
            : 'Work with the current user input.',
      },
    ];
  }
  return latestInput ? [...system, latestInput] : system;
}

export function buildBoundedHandoffMessages(params: {
  store: Store;
  run: Run;
  prepared: PreparedRun;
  handoffPolicy: CrossProviderHandoffPolicy;
  nonOwnerOrigin: boolean;
  isGroupChannel: boolean;
  rawSessionId: string | undefined;
  targetContextWindow?: number;
}): PromptMessage[] {
  const { store, run, prepared, handoffPolicy, nonOwnerOrigin, isGroupChannel, rawSessionId, targetContextWindow } =
    params;
  if (handoffPolicy === 'strict_always_ask' || run.request.executor.kind === 'flow') {
    return buildHandoffMessages(run, prepared);
  }
  const base = buildHandoffMessages(run, prepared, { preserveFullSystem: true });
  const system = base.filter((item) => item.role === 'system');
  const latestInput = base.findLast((item) => item.role === 'user');
  const prior = prepared.messages.filter((item) => item.role !== 'system').slice(0, -1);
  const isNonOwner = nonOwnerOrigin || prepared.metadata?.nonOwner === true;
  let remaining = computeHandoffCharBudget(targetContextWindow, latestInput?.content.length ?? 0);
  const ledgerBudget =
    !isNonOwner && !isGroupChannel && remaining > 512 ? Math.min(2_000, Math.floor(remaining * 0.25)) : 0;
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

export function resolveMessageSequence(
  store: Store,
  isOwned: boolean,
  sessionRef: string | undefined,
  id: unknown,
): number | undefined {
  if (!isOwned || typeof id !== 'string') return;
  const message = store.get(STORE_TABLES.messages, id);
  return message?.sessionId === sessionRef && typeof message?.seq === 'number' ? message.seq : undefined;
}

export function buildHistorySince(params: {
  store: Store;
  run: Run;
  prepared: PreparedRun;
  isOwned: boolean;
  floor: number | undefined;
}): PromptMessage[] {
  const { store, run, prepared, isOwned, floor } = params;
  const rawGroups = prepared.metadata?.historyIdGroups;
  const legacyHistory = prepared.metadata?.historyIds;
  const groups: string[][] | undefined = Array.isArray(rawGroups)
    ? (rawGroups as unknown[]).map((entry) =>
        Array.isArray(entry) ? entry.filter((v): v is string => typeof v === 'string') : [],
      )
    : Array.isArray(legacyHistory)
      ? (legacyHistory as unknown[]).map((entry) => (typeof entry === 'string' ? [entry] : []))
      : undefined;
  if (floor === undefined || !groups) return buildHandoffMessages(run, prepared, { preserveFullSystem: false });
  const prior = prepared.messages.filter((item) => item.role !== 'system').slice(0, -1);
  if (prior.length !== groups.length) return buildHandoffMessages(run, prepared, { preserveFullSystem: false });
  const current = buildHandoffMessages(run, prepared, { preserveFullSystem: false });
  const recent = prior.filter((_, index) =>
    groups[index]!.some((id) => (resolveMessageSequence(store, isOwned, prepared.sessionRef, id) ?? -1) >= floor),
  );
  while (recent.length > 0 && recent[0]!.role !== 'user') {
    recent.shift();
  }
  return [
    ...current.filter((item) => item.role === 'system'),
    ...recent,
    ...current.filter((item) => item.role === 'user'),
  ];
}

export interface RouteFallbackContext {
  store: Store;
  selection: ModelSelection;
  snapshot: ReturnType<typeof resolve>;
  baseOptions: Parameters<typeof resolve>[2];
  availabilityOptions: { unavailableConnectionIds?: Set<string>; revokedConnectionIds?: Set<string> };
  approved: Set<string>;
  initialDestination: string | undefined;
  reservedDestination: string | undefined;
  permitted: Set<string>;
  attempted: Set<string>;
  rejectedConnections: Set<string>;
  excludedCanonicalModels?: Set<string>;
  connection: Connection;
  handoffPolicy: CrossProviderHandoffPolicy;
}

/**
 * Evaluates whether switching from `fromConnection` to `targetConnection` is covered by
 * same-provider affinity, configured-route trust, or prior approval, or requires handoff confirmation.
 */
export function evaluateRouteHandoffPolicy(params: {
  handoffPolicy: CrossProviderHandoffPolicy;
  selectionKind: ModelSelection['kind'];
  route: ReturnType<typeof resolve>['route'];
  fromConnectionId?: string;
  fromConnection?: Connection;
  targetConnection: Connection;
  targetIdentity?: string;
  targetStatus: Candidate['status'];
  approved: ReadonlySet<string>;
  checkConnectionSwitch?: boolean;
}) {
  const allowImplicit = params.handoffPolicy !== 'strict_always_ask';
  const sameProviderFallback = Boolean(
    allowImplicit &&
      params.fromConnection &&
      providerDataDomain(params.fromConnection) === providerDataDomain(params.targetConnection),
  );
  const routeTrustedFallback = Boolean(
    allowImplicit &&
      params.selectionKind !== 'direct' &&
      params.route &&
      !params.route.automatic &&
      (params.handoffPolicy === 'trust_configured_routes' || params.route.autoFallback === true),
  );
  const identity = params.targetIdentity ?? destination(params.targetConnection);
  const fromId = params.fromConnectionId ?? params.fromConnection?.id;
  const requiresHandoff =
    params.targetStatus === 'needs_handoff' ||
    ((params.checkConnectionSwitch ?? true) &&
      fromId !== params.targetConnection.id &&
      !params.approved.has(identity) &&
      !sameProviderFallback &&
      !routeTrustedFallback);
  return { sameProviderFallback, routeTrustedFallback, requiresHandoff };
}

/** Non-mutating route peek resolving the next candidate and its cross-provider handoff policy. */
export function peekNextRouteCandidatePolicy(
  ctx: RouteFallbackContext,
  preferredKind: Connection['kind'] = ctx.connection.kind,
) {
  const peek = resolve(ctx.store, ctx.selection, {
    ...ctx.baseOptions,
    ...ctx.availabilityOptions,
    explicitRouteEntrySwitch: false,
    approved: ctx.approved,
    initialDestination: ctx.initialDestination,
    reservedDestination: ctx.reservedDestination,
    permitted: ctx.permitted,
    excluded: ctx.attempted,
    rejectedConnections: ctx.rejectedConnections,
    ...(ctx.excludedCanonicalModels?.size ? { excludedCanonicalModels: ctx.excludedCanonicalModels } : {}),
    preferredKind,
    preferredAccount: ctx.connection.id,
    reservations: false,
  });
  const nextCandidate = peek.candidates.find((item) => item.key === peek.picked);
  if (!nextCandidate?.connection || !nextCandidate.model) {
    const hasHandoffCandidate = peek.candidates.some(
      (item) =>
        item.connection &&
        item.model &&
        !ctx.attempted.has(item.key) &&
        !ctx.rejectedConnections.has(item.connectionId) &&
        !(
          ctx.excludedCanonicalModels?.size &&
          canonicalModelFamily(item) &&
          ctx.excludedCanonicalModels.has(canonicalModelFamily(item)!)
        ) &&
        item.status === 'needs_handoff' &&
        !item.retryAt,
    );
    return { nextCandidate: undefined, policy: undefined, hasHandoffCandidate };
  }
  const policy = evaluateRouteHandoffPolicy({
    handoffPolicy: ctx.handoffPolicy,
    selectionKind: ctx.selection.kind,
    route: ctx.snapshot.route,
    fromConnection: ctx.connection,
    targetConnection: nextCandidate.connection,
    targetStatus: nextCandidate.status,
    approved: ctx.approved,
  });
  return { nextCandidate, policy, hasHandoffCandidate: false };
}

export type MidTurnAutoFallbackDecision =
  | { kind: 'continue' }
  | { kind: 'blocked'; reason: NonNullable<SwitchOffer['autoFallbackBlockedReason']> }
  | { kind: 'none' };

export function evaluateMidTurnAutoFallbackDecision(
  params: RouteFallbackContext & {
    effectiveCode: string;
    requiresVerification: boolean;
    activeToolStall?: boolean;
    output: boolean;
    nonReplayableActivity: boolean;
    midTurnFallbackCount: number;
    maxMidTurnFallbacks: number;
  },
): MidTurnAutoFallbackDecision {
  if (
    !params.snapshot.autoFallback ||
    params.selection.kind === 'direct' ||
    params.requiresVerification ||
    params.activeToolStall ||
    !isMidTurnAutoFallbackEligibleCode(params.effectiveCode)
  ) {
    return { kind: 'none' };
  }
  if (params.output) return { kind: 'blocked', reason: 'mid_turn_output' };
  if (params.nonReplayableActivity) return { kind: 'none' };
  if (params.midTurnFallbackCount >= params.maxMidTurnFallbacks) {
    return { kind: 'blocked', reason: 'fallback_limit' };
  }
  const { nextCandidate, policy, hasHandoffCandidate } = peekNextRouteCandidatePolicy(params);
  if (!nextCandidate || !policy) {
    return hasHandoffCandidate ? { kind: 'blocked', reason: 'handoff_policy' } : { kind: 'none' };
  }
  if (policy.requiresHandoff) return { kind: 'blocked', reason: 'handoff_policy' };
  return nextCandidate.status === 'eligible' ? { kind: 'continue' } : { kind: 'none' };
}

function isNativePiConnection(conn: Connection): boolean {
  return conn.kind === 'pi' && conn.executionHarness !== 'claude' && conn.executionHarness !== 'codex';
}

/**
 * Evaluates whether a failed Pi attempt with completed closed steps and zero
 * in-flight unconfirmed writes can safely relay remaining work to the next Pi candidate.
 */
export function evaluateStepRelayFallbackDecision(
  params: RouteFallbackContext & {
    activeToolStall?: boolean;
    output: boolean;
    nonReplayableActivity: boolean;
    inFlightNonReadOnlyCount: number;
    stepRelayCount: number;
    maxStepRelayFallbacks: number;
    hasSnapshot: boolean;
  },
): boolean {
  if (
    !params.hasSnapshot ||
    !params.snapshot.autoFallback ||
    params.selection.kind === 'direct' ||
    !isNativePiConnection(params.connection) ||
    params.activeToolStall ||
    params.output ||
    params.nonReplayableActivity ||
    params.inFlightNonReadOnlyCount > 0 ||
    params.stepRelayCount >= params.maxStepRelayFallbacks
  ) {
    return false;
  }
  const { nextCandidate, policy } = peekNextRouteCandidatePolicy(params, 'pi');
  return Boolean(
    nextCandidate?.connection &&
      policy &&
      isNativePiConnection(nextCandidate.connection) &&
      !policy.requiresHandoff &&
      nextCandidate.status === 'eligible',
  );
}

/**
 * Assembles the final prompt messages and optional structured system segments
 * for a dispatch attempt, applying bounded handoff history, fallback compaction
 * summaries, optional Pi-to-Pi step-relay context, and CLI instruction dedupe.
 */
export function assembleDispatchAttemptMessages(params: {
  emergencyOverrideMessages?: PromptMessage[];
  preserveBoundedHistory: boolean;
  changedDestination: boolean;
  restrictedInitial: boolean;
  restrictHistory: boolean;
  wantOwned: boolean;
  sameProviderFallback: boolean;
  routeTrustedFallback?: boolean;
  handoffPolicy: CrossProviderHandoffPolicy;
  historyFloor: number | undefined;
  modelContextWindow: number | undefined;
  effectiveHarness: Connection['kind'];
  executionProfile: ToolExecutionProfile;
  prepared: PreparedRun;
  tools: ToolDefinition[];
  activeStepRelay?: { snapshot: StepRelaySnapshot; code: string };
  boundedHandoffMessages: (targetContextWindow?: number) => PromptMessage[];
  handoffMessages: (options?: { preserveFullSystem?: boolean }) => PromptMessage[];
  historySince: (floor: number | undefined) => PromptMessage[];
}): { messages: PromptMessage[]; systemSegments?: ReturnType<typeof resolveRuntimeSystemSegments> } {
  if (params.emergencyOverrideMessages) {
    return { messages: params.emergencyOverrideMessages, systemSegments: undefined };
  }
  const preserveFullHandoffSystem = Boolean(
    params.handoffPolicy !== 'strict_always_ask' &&
      (params.activeStepRelay || params.sameProviderFallback || params.routeTrustedFallback === true),
  );
  const baseMessages = params.preserveBoundedHistory
    ? params.boundedHandoffMessages(params.modelContextWindow)
    : params.changedDestination || params.restrictedInitial
      ? params.handoffMessages({ preserveFullSystem: preserveFullHandoffSystem })
      : params.restrictHistory
        ? params.historySince(params.historyFloor)
        : params.prepared.messages;
  const uiMessages = applyNoUiToolsFallback(baseMessages, params.prepared.tools, params.tools);
  const withFallback = applyFallbackCompactionSummary({
    fallbackSummary: resolveFallbackCompactionSummary({
      wantOwned: params.wantOwned,
      emergencyOverride: false,
      changedDestination: params.changedDestination,
      restrictHistory: params.restrictHistory,
      preserveBoundedHistory: params.preserveBoundedHistory,
      sameProviderFallback: params.sameProviderFallback,
      handoffPolicy: params.handoffPolicy,
      rawSummary: params.prepared.metadata?.fallbackCompactionSummary,
    }),
    messages: uiMessages,
    systemSegments: resolveRuntimeSystemSegments(params.prepared, uiMessages),
  });
  const relayedMessages = params.activeStepRelay
    ? buildStepRelayMessages({
        baseMessages: withFallback.messages,
        snapshot: params.activeStepRelay.snapshot,
        reasonCode: params.activeStepRelay.code,
        targetContextWindow: params.modelContextWindow,
      })
    : withFallback.messages;
  return applyCliWorkspaceInstructionDedupe({
    runtimeKind: params.effectiveHarness,
    executionProfile: params.executionProfile,
    prepared: params.prepared,
    messages: relayedMessages,
    systemSegments: withFallback.systemSegments,
  });
}

/**
 * Prompts the user for explicit cross-provider model handoff approval (or fails closed
 * when concurrent routing drift invalidated a pending mid-turn fallback / step relay).
 */
export async function authorizeModelHandoffSwitch(params: {
  run: Run;
  execution: Execution;
  selection: ModelSelection;
  snapshot: ReturnType<typeof resolve>;
  candidate: Candidate;
  connection: Connection;
  model: Model;
  identity: string;
  fromConnection: string | undefined;
  fromConnRecord: Connection | undefined;
  attempted: Set<string>;
  approved: Set<string>;
  sessionId: string | undefined;
  nonOwnerOrigin: boolean;
  isGroupChannel: boolean;
  roleSlotFallback: boolean;
  tools: readonly ToolDefinition[];
  handoffMessages: () => PromptMessage[];
  pendingStepRelay?: { code: string; details: Data | undefined };
  pendingMidTurnFallback?: {
    code: string;
    details: Data | undefined;
    failedCandidate: Candidate;
    failedConnection: Connection;
  };
  makeDriftOffer: (failedCandidate: Candidate, failedConnection: Connection, code: string) => SwitchOffer | undefined;
}): Promise<void> {
  if (params.pendingStepRelay) {
    params.attempted.delete(params.candidate.key);
    throw new HostError('EXECUTION_UNKNOWN', {
      code: params.pendingStepRelay.code,
      ...(params.pendingStepRelay.details ?? {}),
    });
  }
  if (params.pendingMidTurnFallback) {
    const failed = params.pendingMidTurnFallback;
    params.attempted.delete(params.candidate.key);
    const driftOffer = params.makeDriftOffer(failed.failedCandidate, failed.failedConnection, failed.code);
    const combined = { ...(failed.details ?? {}), ...(driftOffer ? { switchOffer: driftOffer } : {}) };
    throw new HostError(failed.code, Object.keys(combined).length > 0 ? combined : undefined);
  }
  if (
    params.run.request.trigger === 'memory_review' ||
    params.run.request.trigger === 'memory_curation' ||
    params.run.request.trigger === 'flow_retrospective' ||
    params.run.request.trigger === 'flow_builder'
  ) {
    throw new HostError('MODEL_HANDOFF_REVIEW_SCOPE_UNAVAILABLE');
  }
  const messages = params.handoffMessages();
  const canRememberHandoff = Boolean(params.sessionId && !params.nonOwnerOrigin && !params.isGroupChannel);
  const handoffReason = classifyModelHandoffReason({
    attemptedCount: params.attempted.size,
    selectionKind: params.selection.kind,
    effectiveCandidates: params.snapshot.effective?.candidates,
    snapshotCandidates: params.snapshot.candidates,
    targetConnectionId: params.connection.id,
    roleSlotFallback: params.roleSlotFallback,
  });
  const handoff = await params.execution.ask(
    'approval',
    buildModelHandoffApprovalDetails({
      handoffReason,
      fromConnectionId: params.fromConnection,
      fromConnectionName: params.fromConnRecord?.name,
      connection: params.connection,
      model: params.model,
      canRememberHandoff,
      executorKind: params.run.request.executor.kind,
      messages,
      tools: params.tools,
    }),
  );
  if (handoff.decision !== 'allow' && handoff.approved !== true) throw new HostError('MODEL_HANDOFF_DENIED');
  params.approved.add(params.identity);
  if (canRememberHandoff && handoff.rememberForSession === true && params.sessionId) {
    rememberSessionHandoffApproval(params.sessionId, params.identity);
  }
}

const CONNECTION_REJECTING_ERROR_CODES = new Set([
  'MODEL_AUTH_FAILED',
  'MODEL_AUTH_REQUIRED',
  'MODEL_ACCOUNT_CHANGED',
  'MODEL_RATE_LIMITED',
  'MODEL_RUNTIME_MISSING',
  'MODEL_PAYMENT_REQUIRED',
  'MODEL_CONNECTION_DISABLED',
  'HOST_OFFLINE',
  'MODEL_ACCESS_REVOKED',
]);

export function shouldRetryUpstreamTemporary(
  effectiveCode: string,
  outcome: string | undefined,
  error: unknown,
  retried: ReadonlySet<string>,
  candidateKey: string,
): boolean {
  if (effectiveCode !== 'MODEL_UPSTREAM_TEMPORARY' || outcome !== 'unexecuted') return false;
  if (error instanceof HostError && error.details?.retriesExhausted === true) return false;
  return !retried.has(candidateKey);
}

export function isConnectionRejectingErrorCode(code: string): boolean {
  return code.startsWith('MODEL_RUNTIME_') || CONNECTION_REJECTING_ERROR_CODES.has(code);
}

/**
 * Returns true when any prompt message in `messages` carries an `image` content part.
 */
export function messagesContainImageParts(messages: readonly PromptMessage[]): boolean {
  return messages.some(
    (message) => Array.isArray(message.parts) && message.parts.some((part) => part.type === 'image'),
  );
}

/**
 * Fails fast before upstream dispatch when a turn carries image parts and the selected model
 * explicitly declares `images === false` (preserving `undefined` for custom gateways).
 */
export function assertVisionCapabilityBeforeSend(
  prepared: PreparedRun,
  messages: readonly PromptMessage[],
  connection: Connection,
  model: Model,
): void {
  const carriesImages = prepared.metadata?.hasImages === true || messagesContainImageParts(messages);
  if (carriesImages && modelExplicitlyRejectsImages(model)) {
    throw new HostError('MODEL_IMAGES_UNSUPPORTED', {
      connectionId: connection.id,
      modelId: model.modelId,
    });
  }
}

/**
 * Builds the terminal `HostError` thrown when `dispatch()` exhausts all route candidates.
 */
export function buildDispatchExhaustedError(params: {
  selection: ModelSelection;
  snapshot: ReturnType<typeof resolve>;
  terminalCode: string | undefined;
  lastErrorDetails: Data | undefined;
  lastFailedCandidate: Candidate | undefined;
  switchOffer: SwitchOffer | undefined;
  candidateSummary: (candidate: Candidate) => Data;
  makeSwitchOffer: (failedCandidate: Candidate, failedConnection: Connection, code: string) => SwitchOffer | undefined;
}): HostError {
  const retryAt = Math.min(
    ...params.snapshot.candidates.flatMap((candidate) => (candidate.retryAt ? [candidate.retryAt] : [])),
  );
  const belowReserveCandidates = params.snapshot.candidates.filter(
    (candidate) => candidate.reason === 'MODEL_QUOTA_BELOW_RESERVE',
  );
  const reservePercents = belowReserveCandidates.flatMap((candidate) =>
    typeof candidate.reservePercent === 'number' ? [candidate.reservePercent] : [],
  );
  const reservePercent = reservePercents.length > 0 ? Math.max(...reservePercents) : undefined;
  const allImagesUnsupported =
    params.snapshot.candidates.length > 0 &&
    params.snapshot.candidates.every((candidate) => candidate.reason === 'MODEL_IMAGES_UNSUPPORTED');
  const finalCode =
    params.terminalCode ??
    (allImagesUnsupported
      ? 'MODEL_IMAGES_UNSUPPORTED'
      : belowReserveCandidates.length > 0
        ? 'MODEL_QUOTA_BELOW_RESERVE'
        : Number.isFinite(retryAt)
          ? 'MODEL_QUOTA_EXHAUSTED'
          : 'MODEL_NO_ELIGIBLE_CANDIDATE');
  let switchOffer = params.switchOffer;
  if (!switchOffer && !params.snapshot.autoFallback && params.selection.kind !== 'direct') {
    const failedTarget = params.lastFailedCandidate ?? params.snapshot.candidates.find((c) => c.connection);
    if (failedTarget?.connection) {
      switchOffer = params.makeSwitchOffer(failedTarget, failedTarget.connection, finalCode);
    }
  }
  const primaryReason =
    finalCode === 'MODEL_NO_ELIGIBLE_CANDIDATE'
      ? params.snapshot.candidates.find((c) => typeof c.reason === 'string' && c.reason.length > 0)?.reason
      : undefined;
  return new HostError(finalCode, {
    ...(params.lastErrorDetails ?? {}),
    ...(primaryReason ? { reason: primaryReason } : {}),
    ...(finalCode === 'MODEL_QUOTA_BELOW_RESERVE' && reservePercent !== undefined ? { reservePercent } : {}),
    candidates: params.snapshot.candidates.map(params.candidateSummary),
    retryAt: Number.isFinite(retryAt) ? retryAt : undefined,
    ...(switchOffer ? { switchOffer } : {}),
  });
}

/** Builds the structured `run_attempts` payload for `execution.attempt()`. */
export function buildDispatchAttemptRecord(params: {
  connection: Connection;
  model: Model;
  effectiveHarness: Connection['kind'];
  effort: string | undefined;
  fastTier: string | undefined;
  next: ReturnType<typeof resolve>;
  snapshot: ReturnType<typeof resolve>;
  selection: ModelSelection;
  activeStepRelay?: { snapshot: StepRelaySnapshot };
  isRetry: boolean;
  attemptedSize: number;
  fromConnection: string | undefined;
  terminalCode: string | undefined;
  toolsCount: number;
  preparedToolsCount: number;
  candidateSummary: (candidate: Candidate) => Data;
  messages: readonly PromptMessage[];
  changedDestination: boolean;
  restrictedInitial: boolean;
}): Data {
  return {
    connectionId: params.connection.id,
    connectionName: params.connection.name,
    connectionVersion: params.connection.version,
    identityEpoch: params.connection.identityEpoch,
    modelId: params.model.modelId,
    harness: params.effectiveHarness,
    effort: params.effort,
    fast: params.fastTier ? true : undefined,
    routingReason: params.next.ranking,
    routeName: params.snapshot.route?.name,
    effectiveRoute: params.snapshot.effective?.name,
    routeId: params.snapshot.route?.id,
    routeVersion: params.snapshot.route?.version,
    selection: params.selection,
    decision: params.activeStepRelay
      ? 'step_relay'
      : params.isRetry
        ? 'retry'
        : params.attemptedSize > 1
          ? 'fallback'
          : 'initial',
    ...(params.activeStepRelay
      ? {
          relayedExchanges: params.activeStepRelay.snapshot.exchangeCount,
          relayedConfirmedMutations: params.activeStepRelay.snapshot.confirmedMutations.length,
        }
      : {}),
    fromConnection: params.fromConnection,
    fallbackReason: params.terminalCode,
    accountPoolId: params.next.accountPick?.id,
    exposedToolCount: params.toolsCount,
    unavailableToolCount: params.preparedToolsCount - params.toolsCount,
    candidates: params.snapshot.candidates.map(params.candidateSummary),
    context: {
      messages: params.messages.length,
      digest: digest(params.messages),
      handoff: params.changedDestination,
      restricted: params.restrictedInitial,
    },
  };
}

/**
 * Resolves reasoning effort (selection -> candidate -> route -> persisted session -> model default)
 * and route-binding metadata for a dispatch attempt.
 */
export function resolveAttemptEffortAndRouting(params: {
  run?: Run;
  selection: ModelSelection;
  candidate: Candidate;
  snapshot: ReturnType<typeof resolve>;
  model: Model;
  persistedEffort: string | undefined;
}): {
  effort: string | undefined;
  fastTier: string | undefined;
  routing:
    | { id: string; version: number; effectiveId: string; effectiveVersion: number; modelKey?: string }
    | undefined;
} {
  const effortChain = [
    params.selection.effort,
    params.candidate.effort,
    params.snapshot.effective?.effort,
    params.persistedEffort,
    params.model.overrides?.defaultEffort,
  ].filter((tier): tier is string => typeof tier === 'string' && tier.length > 0);
  const rawEffort = effortChain.find((tier) => params.model.efforts.includes(tier));
  const disallowPersistent =
    params.run !== undefined &&
    (params.run.request.executor.kind === 'flow' ||
      isUnattendedFailClosedRun(params.run) ||
      params.run.request.trigger === 'follow_up' ||
      params.run.request.trigger === 'memory_review' ||
      params.run.request.trigger === 'memory_curation' ||
      params.run.request.trigger === 'flow_retrospective' ||
      params.run.request.trigger === 'flow_builder');
  const effort = disallowPersistent ? clampAutomatedPersistentEffort(rawEffort, params.model.efforts) : rawEffort;
  const fastTier = params.selection.fast ? params.model.fastTier : undefined;
  const routing =
    params.snapshot.route && params.snapshot.effective
      ? {
          id: params.snapshot.route.id,
          version: params.snapshot.route.version,
          effectiveId: params.snapshot.effective.id,
          effectiveVersion: params.snapshot.effective.version,
          ...(params.selection.kind === 'providerRoute' ? { modelKey: params.selection.modelKey } : {}),
        }
      : undefined;
  return { effort, fastTier, routing };
}

export type ModelHandoffReason = 'fallback' | 'provider_change';

/**
 * Classifies whether a model handoff approval represents a genuine fallback away from an
 * unavailable primary route candidate (runtime failover or preflight ineligibility) vs.
 * a healthy cross-provider switch (direct change or healthy non-order routing strategy).
 */
export function classifyModelHandoffReason(params: {
  attemptedCount: number;
  selectionKind: ModelSelection['kind'];
  effectiveCandidates?: readonly CandidateConfig[];
  snapshotCandidates?: readonly Candidate[];
  targetConnectionId: string;
  roleSlotFallback?: boolean;
}): ModelHandoffReason {
  if (params.attemptedCount > 1 || params.roleSlotFallback === true) return 'fallback';
  if (params.selectionKind !== 'direct') {
    const primaryConfig = params.effectiveCandidates?.find((item) => item.enabled);
    if (primaryConfig && params.targetConnectionId !== primaryConfig.connectionId) {
      const primaryKey = JSON.stringify([primaryConfig.connectionId, primaryConfig.modelId ?? null]);
      const primaryCandidate = params.snapshotCandidates?.find((candidate) => candidate.key === primaryKey);
      if (primaryCandidate?.status === 'ineligible') return 'fallback';
    }
  }
  return 'provider_change';
}

/** Builds the structured `model_handoff` approval request payload for `execution.ask`. */
export function buildModelHandoffApprovalDetails(params: {
  handoffReason: ModelHandoffReason;
  fromConnectionId?: string;
  fromConnectionName?: string;
  connection: Connection;
  model: Model;
  canRememberHandoff: boolean;
  executorKind: Run['request']['executor']['kind'];
  messages: readonly PromptMessage[];
  tools: readonly ToolDefinition[];
}): Data {
  const payloadDigest = createHash('sha256')
    .update(JSON.stringify([params.messages, params.tools]))
    .digest('hex');
  return {
    type: 'model_handoff',
    riskLevel: 'low',
    handoffReason: params.handoffReason,
    from: params.fromConnectionId,
    ...(params.fromConnectionName ? { fromName: params.fromConnectionName } : {}),
    destination: {
      connectionId: params.connection.id,
      name: params.connection.name,
      identityEpoch: params.connection.identityEpoch,
      modelId: params.model.modelId,
    },
    ...(params.canRememberHandoff ? { sessionApprovalEligible: true, sessionScopeLabel: params.connection.name } : {}),
    data: {
      categories: [
        params.executorKind === 'flow' ? 'flow_definition' : 'bot_identity',
        'current_input',
        ...(params.tools.length ? ['tool_descriptions'] : []),
      ],
      messages: params.messages.length,
      digest: payloadDigest,
    },
  };
}

/**
 * Computes explicit direct-model and initial cross-route entry switch flags for an owner BOT turn,
 * strictly respecting fail-closed triggers, `strict_always_ask`, and role-slot fallbacks.
 */
export function resolveExplicitSwitchIntent(params: {
  run: Run;
  prepared: PreparedRun;
  selection: ModelSelection;
  previous: OwnedSession | undefined;
  handoffPolicy: CrossProviderHandoffPolicy;
  isolatedPrincipalSession: boolean;
  unattendedFailClosed: boolean;
  hostedRole: boolean;
  subagentSlotKind: ModelSelection['kind'] | undefined;
  subagentFallbackToBase: boolean;
}): { explicitSwitch: boolean; explicitRouteEntrySwitch: boolean; forceRecoveryRebuild: boolean } {
  const {
    run,
    prepared,
    selection,
    previous,
    handoffPolicy,
    isolatedPrincipalSession,
    unattendedFailClosed,
    hostedRole,
    subagentSlotKind,
    subagentFallbackToBase,
  } = params;
  const interactiveOwnerEligible =
    !isolatedPrincipalSession &&
    !unattendedFailClosed &&
    run.request.trigger !== 'memory_review' &&
    run.request.trigger !== 'memory_curation' &&
    run.request.trigger !== 'flow_retrospective';
  const allowMetadataExplicitSwitch =
    prepared.metadata?.explicitModelSwitch === true &&
    !subagentFallbackToBase &&
    (hostedRole ? subagentSlotKind === 'direct' : selection.kind === 'direct');
  const explicitSwitch = Boolean(
    interactiveOwnerEligible &&
      (run.request.modelOverride !== undefined ||
        run.request.origin?.switchOnce === true ||
        allowMetadataExplicitSwitch),
  );
  const explicitRouteEntrySwitch = Boolean(
    interactiveOwnerEligible &&
      !hostedRole &&
      !subagentFallbackToBase &&
      handoffPolicy !== 'strict_always_ask' &&
      prepared.metadata?.explicitRouteSwitchEligible === true &&
      (selection.kind === 'modelRoute' || selection.kind === 'providerRoute') &&
      previous !== undefined &&
      (previous.routing?.id !== selection.routeId ||
        (selection.kind === 'providerRoute' && previous.routing?.modelKey !== selection.modelKey)),
  );
  return {
    explicitSwitch,
    explicitRouteEntrySwitch,
    forceRecoveryRebuild: prepared.metadata?.hasTrailingUnansweredTurns === true,
  };
}

/**
 * Computes per-attempt session ownership, bounded-history preservation, and history
 * floor restrictions right before prompt assembly.
 */
export function computeAttemptHistoryPolicy(params: {
  forceFreshSession: boolean;
  forceRecoveryRebuild: boolean;
  preferred: OwnedSession | undefined;
  previous: OwnedSession | undefined;
  connection: Connection;
  model: Model;
  identity: string;
  approved: ReadonlySet<string>;
  explicitSwitch: boolean;
  explicitRouteEntrySwitch: boolean;
  attemptedSize: number;
  requiredHandoffApproval: boolean;
  sameProviderFallback: boolean;
  routeTrustedFallback: boolean;
  snapshot: ReturnType<typeof resolve>;
  allowFreshRoute: boolean;
  currentUserMessageSeq: number | undefined;
}): {
  wantOwned: boolean;
  switchedDestination: boolean;
  changedDestination: boolean;
  isInitialExplicitRouteSwitch: boolean;
  preserveBoundedHistory: boolean;
  restrictedInitial: boolean;
  restrictHistory: boolean;
  historyFloor: number | undefined;
} {
  const {
    forceFreshSession,
    forceRecoveryRebuild,
    preferred,
    previous,
    connection,
    model,
    identity,
    approved,
    explicitSwitch,
    explicitRouteEntrySwitch,
    attemptedSize,
    requiredHandoffApproval,
    sameProviderFallback,
    routeTrustedFallback,
    snapshot,
    allowFreshRoute,
    currentUserMessageSeq,
  } = params;
  const wantOwned =
    !forceFreshSession &&
    !forceRecoveryRebuild &&
    !!preferred?.handle &&
    preferred.connectionId === connection.id &&
    preferred.identityEpoch === connection.identityEpoch &&
    preferred.modelId === model.modelId;
  const previousIdentity = previous ? `${previous.connectionId}:${previous.identityEpoch}` : undefined;
  const switchedDestination = Boolean(previousIdentity && previousIdentity !== identity);
  const changedDestination = approved.has(identity) || switchedDestination;
  const configuredFirst = snapshot.effective?.candidates.find((item) => item.enabled)?.connectionId;
  const isOrderFallbackPastPrimary = Boolean(
    (snapshot.effective?.strategy ?? 'order') === 'order' &&
      !snapshot.autoFallback &&
      configuredFirst &&
      connection.id !== configuredFirst,
  );
  const isInitialExplicitRouteSwitch =
    explicitRouteEntrySwitch &&
    attemptedSize === 1 &&
    !requiredHandoffApproval &&
    !isOrderFallbackPastPrimary &&
    !snapshot.route?.automatic;
  const preserveBoundedHistory =
    switchedDestination &&
    (explicitSwitch || isInitialExplicitRouteSwitch || sameProviderFallback || routeTrustedFallback);
  const restrictedInitial = allowFreshRoute && !!configuredFirst && connection.id !== configuredFirst;
  const restrictHistory =
    (changedDestination && !preserveBoundedHistory) || restrictedInitial || previous?.restrictHistory === true;
  const historyFloor =
    (changedDestination && !preserveBoundedHistory) || restrictedInitial
      ? currentUserMessageSeq
      : previous?.historyFloor;
  return {
    wantOwned,
    switchedDestination,
    changedDestination,
    isInitialExplicitRouteSwitch,
    preserveBoundedHistory,
    restrictedInitial,
    restrictHistory,
    historyFloor,
  };
}

/** Collects verified connections whose cached routing quota snapshot should refresh before dispatch. */
export function collectStaleQuotaConnections(
  store: Store,
  candidates: readonly Candidate[],
  hasQuotaProbe: (kind: Connection['kind']) => boolean,
  now: number,
): Connection[] {
  const stale = new Map<string, Connection>();
  for (const { connection, model } of candidates) {
    // Never spawn `agy -p /usage` on the dispatch hot path; routing uses cached Antigravity snapshots.
    if (
      !connection ||
      connection.kind === 'antigravity' ||
      !model?.verified ||
      !connection.enabled ||
      connection.authStatus !== 'passed' ||
      !hasQuotaProbe(connection.kind)
    )
      continue;
    const quota = readQuota(store, connection, now);
    const refresh =
      !quota ||
      now - quota.observedAt >= 4 * 60_000 ||
      quota.windows.some((window) => window.resetsAt && quota.observedAt < window.resetsAt && window.resetsAt <= now);
    if (refresh) stale.set(connection.id, connection);
  }
  return [...stale.values()];
}
