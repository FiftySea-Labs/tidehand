import { createHash } from 'node:crypto';
import type {
  CrossProviderHandoffPolicy,
  Data,
  ModelSelection,
  PreparedRun,
  PromptMessage,
  Run,
  Store,
  SwitchOffer,
  ToolDefinition,
} from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { computeSessionPromptCacheKey } from '../context/session-keys';
import { computeHandoffCharBudget, isMidTurnAutoFallbackEligibleCode } from './dispatch-diagnostics';
import { redactHandoffText } from './dispatch-overflow';
import { buildHandoffWorkingStateLedger } from './handoff-ledger';
import { providerDataDomain } from './provider-pools';
import { destination, resolve, type Candidate } from './routes';
import type { CandidateConfig, Connection, Model } from './types';

export const NON_SILENT_REPLAY_TOOLS = new Set([
  'ask_user',
  'request_user_location',
  'attach_file',
  'browser_evaluate',
]);

export function resolveLogicalToolName(name: string, input: Data): string {
  if (name !== 'tool_call') return name;
  const nested =
    typeof input.name === 'string' && input.name.trim()
      ? input.name.trim()
      : typeof input.tool === 'string' && input.tool.trim()
        ? input.tool.trim()
        : undefined;
  return nested ?? name;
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

export function buildHandoffMessages(run: Run, prepared: PreparedRun): PromptMessage[] {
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
  const base = buildHandoffMessages(run, prepared);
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
  if (floor === undefined || !groups) return buildHandoffMessages(run, prepared);
  const prior = prepared.messages.filter((item) => item.role !== 'system').slice(0, -1);
  if (prior.length !== groups.length) return buildHandoffMessages(run, prepared);
  const current = buildHandoffMessages(run, prepared);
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

export type MidTurnAutoFallbackDecision =
  | { kind: 'continue' }
  | { kind: 'blocked'; reason: NonNullable<SwitchOffer['autoFallbackBlockedReason']> }
  | { kind: 'none' };

export function evaluateMidTurnAutoFallbackDecision(params: {
  store: Store;
  selection: ModelSelection;
  snapshot: ReturnType<typeof resolve>;
  baseOptions: Parameters<typeof resolve>[2];
  availabilityOptions: {
    unavailableConnectionIds?: Set<string>;
    revokedConnectionIds?: Set<string>;
  };
  approved: Set<string>;
  initialDestination: string | undefined;
  reservedDestination: string | undefined;
  permitted: Set<string>;
  attempted: Set<string>;
  rejectedConnections: Set<string>;
  connection: Connection;
  handoffPolicy: CrossProviderHandoffPolicy;
  effectiveCode: string;
  requiresVerification: boolean;
  output: boolean;
  nonReplayableActivity: boolean;
  midTurnFallbackCount: number;
  maxMidTurnFallbacks: number;
}): MidTurnAutoFallbackDecision {
  const {
    store,
    selection,
    snapshot,
    baseOptions,
    availabilityOptions,
    approved,
    initialDestination,
    reservedDestination,
    permitted,
    attempted,
    rejectedConnections,
    connection,
    handoffPolicy,
    effectiveCode,
    requiresVerification,
    output,
    nonReplayableActivity,
    midTurnFallbackCount,
    maxMidTurnFallbacks,
  } = params;
  if (
    !snapshot.autoFallback ||
    selection.kind === 'direct' ||
    requiresVerification ||
    !isMidTurnAutoFallbackEligibleCode(effectiveCode)
  ) {
    return { kind: 'none' };
  }
  if (output) return { kind: 'blocked', reason: 'mid_turn_output' };
  if (nonReplayableActivity) return { kind: 'none' };
  if (midTurnFallbackCount >= maxMidTurnFallbacks) {
    return { kind: 'blocked', reason: 'fallback_limit' };
  }
  const peek = resolve(store, selection, {
    ...baseOptions,
    ...availabilityOptions,
    approved,
    initialDestination,
    reservedDestination,
    permitted,
    excluded: attempted,
    rejectedConnections,
    preferredKind: connection.kind,
    preferredAccount: connection.id,
    reservations: false,
  });
  const nextCandidate = peek.candidates.find((item) => item.key === peek.picked);
  if (!nextCandidate?.connection || !nextCandidate.model) {
    const hasHandoffCandidate = peek.candidates.some(
      (item) =>
        item.connection &&
        item.model &&
        !attempted.has(item.key) &&
        !rejectedConnections.has(item.connectionId) &&
        item.status === 'needs_handoff' &&
        !item.retryAt,
    );
    return hasHandoffCandidate ? { kind: 'blocked', reason: 'handoff_policy' } : { kind: 'none' };
  }
  const nextIdentity = destination(nextCandidate.connection);
  const nextSameProvider = Boolean(
    handoffPolicy !== 'strict_always_ask' &&
      providerDataDomain(connection) === providerDataDomain(nextCandidate.connection),
  );
  const nextRouteTrusted = Boolean(
    handoffPolicy === 'trust_configured_routes' && snapshot.route && !snapshot.route.automatic,
  );
  const nextRequiresHandoff =
    nextCandidate.status === 'needs_handoff' ||
    (nextCandidate.connection.id !== connection.id &&
      !approved.has(nextIdentity) &&
      !nextSameProvider &&
      !nextRouteTrusted);
  if (nextRequiresHandoff) {
    return { kind: 'blocked', reason: 'handoff_policy' };
  }
  return nextCandidate.status === 'eligible' ? { kind: 'continue' } : { kind: 'none' };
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
