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
} from '../../shared/host';
import { routeStrategy } from '../../shared/model-routing';
import { formatToolErrorText } from '../../shared/tool-errors';
import { isUnattendedFailClosedRun } from '../policy/run-origin';
import {
  applyCliWorkspaceInstructionDedupe,
  clearSessionHandoffApprovals,
  computeHandoffCharBudget,
  extractDispatchCutoffDetails,
  isDeterministicReadOnlySafeCutoffCode,
  isMidTurnAutoFallbackEligibleCode,
  listSessionHandoffApprovals,
  pickDispatchDiagnosticDetails,
  rememberSessionHandoffApproval,
  resolveRuntimeSystemSegments,
} from './dispatch-diagnostics';
import { resolveToolEffectClass } from './tool-effect';
import { createAttemptGuards, isProvenPreExecutionToolError } from './attempt-guards';
import { resolveRuntimeHarnessKind } from './runtime-events';
import { refreshRoutingQuota } from './account-quota';
import { runWithExecutionHarnessBridge } from './bridges/harness-router';
import { createCacheCompatPort, readPromptCachePreferences } from './cache-compat';
import { resolveAutoCompactTargetTokens } from './metadata-catalog';
import type { ChatGptSiwcService } from './chatgpt-siwc';
import {
  applyFallbackCompactionSummary,
  buildEmergencyOverflowMessages,
  estimatePromptPayloadTokens,
  redactHandoffText,
  resolveFallbackCompactionSummary,
} from './dispatch-overflow';
import { buildModelHandoffApprovalDetails, classifyModelHandoffReason } from './dispatch-handoff';
import { buildHandoffWorkingStateLedger } from './handoff-ledger';
import type { OAuthService } from './oauth';
import { clearCandidateFailure, recordCandidateFailure, reserveRoutePick, reserve } from './strategy';
import { isSubagentRoutePrimaryIneligible, readSubagentRoleSlot, roleRoute } from './role-routing';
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
import { computeHarnessSessionKey, computeSessionPromptCacheKey } from '../context/session-keys';
import { estimateTokens } from '../context/tokens';
import { applyNoUiToolsFallback } from '../policy/rich-output-prompt';
import {
  collectConnectionAvailabilityState,
  collectVerifiedGrantedDirs,
  filterRedundantHostTools,
  isNonOwnerChannelOrigin,
  resolveExecutionProfile,
  type DispatchConnectionAvailability,
} from './execution-profile';

export { collectConnectionAvailabilityState, type DispatchConnectionAvailability };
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

export {
  applyCliWorkspaceInstructionDedupe,
  clearSessionHandoffApprovals,
  computeHandoffCharBudget,
  rememberSessionHandoffApproval,
  resolveRuntimeSystemSegments,
};

const NON_SILENT_REPLAY_TOOLS = new Set(['ask_user', 'request_user_location', 'attach_file', 'browser_evaluate']);

function resolveLogicalToolName(name: string, input: Data): string {
  if (name !== 'tool_call') return name;
  const nested =
    typeof input.name === 'string' && input.name.trim()
      ? input.name.trim()
      : typeof input.tool === 'string' && input.tool.trim()
        ? input.tool.trim()
        : undefined;
  return nested ?? name;
}

function digest(value: unknown): string {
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

export { buildEmergencyOverflowMessages };

export async function dispatch(
  store: Store,
  secrets: Secrets,
  runtimes: Record<Kind, Runtime>,
  execution: Execution,
  oauth?: OAuthService,
  onSteerReady?: (handler: ((message: PromptMessage) => Promise<boolean>) | undefined) => void,
  chatGptSiwc?: ChatGptSiwcService,
  availability?: DispatchConnectionAvailability,
): Promise<ExecutionResult> {
  const { run, prepared } = execution;
  const configured =
    run.request.modelOverride ?? prepared.selection ?? defaultSelection(store, run.request.executor.kind);
  if (!configured) throw new HostError('MODEL_SELECTION_REQUIRED');
  const baseSelection = parseSelection(configured);
  const hostedRole = roleRoute(store, baseSelection, execution);
  const selection = hostedRole ? { kind: 'modelRoute' as const, routeId: hostedRole.id } : baseSelection;
  const nonOwnerOrigin =
    (typeof run.request.origin?.principalId === 'string' &&
      run.request.origin.principalId.trim().length > 0 &&
      run.request.origin.principalId.trim() !== 'owner') ||
    isNonOwnerChannelOrigin(run.request.origin);
  const isGroupChannel = run.request.origin?.kind === 'channel' && run.request.origin?.chatType === 'group';
  const isolatedPrincipalSession = nonOwnerOrigin || isGroupChannel || prepared.metadata?.nonOwner === true;
  const isOwned =
    !isolatedPrincipalSession &&
    run.request.executor.kind === 'bot' &&
    prepared.sessionMode !== 'new_ephemeral' &&
    !!prepared.sessionRef;
  const sessionId = isOwned ? computeHarnessSessionKey(run.request.executor.id, prepared.sessionRef!) : undefined;
  const rawSessionId = run.request.target.sessionId ?? prepared.sessionRef;
  const previous = sessionId ? store.get<OwnedSession>(TABLE.session, sessionId) : undefined;
  const preferred =
    !isolatedPrincipalSession &&
    prepared.sessionMode === 'resume_owned' &&
    prepared.contextFingerprint &&
    prepared.contextFingerprint === previous?.fingerprint
      ? previous
      : undefined;
  const handoffPolicy = readCrossProviderHandoffPolicy(store);
  const subagentSlot =
    run.request.trigger === 'object_call' && !run.request.modelOverride
      ? readSubagentRoleSlot(store)
      : { present: false };
  const subagentFallbackToBase = Boolean(subagentSlot.present && !hostedRole);
  const allowMetadataExplicitSwitch =
    prepared.metadata?.explicitModelSwitch === true &&
    !subagentFallbackToBase &&
    (hostedRole ? subagentSlot.selection?.kind === 'direct' : selection.kind === 'direct');
  const explicitSwitch = Boolean(
    !isolatedPrincipalSession &&
      !isUnattendedFailClosedRun(run) &&
      run.request.trigger !== 'memory_review' &&
      run.request.trigger !== 'memory_curation' &&
      run.request.trigger !== 'flow_retrospective' &&
      (run.request.modelOverride !== undefined ||
        run.request.origin?.switchOnce === true ||
        allowMetadataExplicitSwitch),
  );
  const approved = new Set<string>(listSessionHandoffApprovals(sessionId));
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
  function sequenceOf(id: unknown): number | undefined {
    if (!isOwned || typeof id !== 'string') return;
    const message = store.get('messages', id);
    return message?.sessionId === prepared.sessionRef && typeof message?.seq === 'number' ? message.seq : undefined;
  }
  function historySince(floor: number | undefined): PromptMessage[] {
    const rawGroups = prepared.metadata?.historyIdGroups;
    const legacyHistory = prepared.metadata?.historyIds;
    const groups: string[][] | undefined = Array.isArray(rawGroups)
      ? (rawGroups as unknown[]).map((entry) =>
          Array.isArray(entry) ? entry.filter((v): v is string => typeof v === 'string') : [],
        )
      : Array.isArray(legacyHistory)
        ? (legacyHistory as unknown[]).map((entry) => (typeof entry === 'string' ? [entry] : []))
        : undefined;
    if (floor === undefined || !groups) return handoffMessages();
    const prior = prepared.messages.filter((item) => item.role !== 'system').slice(0, -1);
    if (prior.length !== groups.length) return handoffMessages();
    const current = handoffMessages();
    const recent = prior.filter((_, index) => groups[index]!.some((id) => (sequenceOf(id) ?? -1) >= floor));
    while (recent.length > 0 && recent[0]!.role !== 'user') {
      recent.shift();
    }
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
  const runtimeUnavailableConnectionIds = new Set<string>();
  const runtimeRevokedConnectionIds = new Set<string>();
  const resolveAvailabilityOptions = () => {
    const live = collectConnectionAvailabilityState(
      store,
      prepared.metadata,
      availability,
      runtimeUnavailableConnectionIds,
      runtimeRevokedConnectionIds,
    );
    return {
      ...(live.unavailableConnectionIds.size > 0 ? { unavailableConnectionIds: live.unavailableConnectionIds } : {}),
      ...(live.revokedConnectionIds.size > 0 ? { revokedConnectionIds: live.revokedConnectionIds } : {}),
    };
  };
  const dataRoot =
    typeof prepared.metadata?.dataRoot === 'string' && prepared.metadata.dataRoot.trim()
      ? prepared.metadata.dataRoot.trim()
      : undefined;
  const baseOptions = {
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
    ...(dataRoot ? { dataRoot } : {}),
  };
  const preflight = resolve(store, selection, { ...baseOptions, ...resolveAvailabilityOptions() });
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
  const snapshot = stale.size
    ? resolve(store, selection, { ...baseOptions, ...resolveAvailabilityOptions() })
    : preflight;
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
  const makeSwitchOffer = (
    failedCandidate: Candidate,
    failedConnection: Connection,
    failureCode: string,
    allowWhenAutoFallback = false,
    autoFallbackBlockedReason?: SwitchOffer['autoFallbackBlockedReason'],
  ) =>
    computeSwitchOffer(store, {
      run,
      selection,
      snapshot,
      failedCandidate,
      failedConnection,
      failureCode,
      previous,
      needsTools,
      hasImages: prepared.metadata?.hasImages === true,
      ...(allowWhenAutoFallback ? { allowWhenAutoFallback: true } : {}),
      ...(autoFallbackBlockedReason ? { autoFallbackBlockedReason } : {}),
      ...(attempted.size > 0 ? { attemptedKeys: attempted } : {}),
      ...(reservedDestination ? { reservedDestination } : {}),
      ...(rejectedConnections.size > 0 ? { rejectedConnections } : {}),
    });
  const MAX_MID_TURN_FALLBACKS = 2;
  let midTurnFallbackCount = 0;
  let pendingMidTurnFallback:
    | {
        code: string;
        details: Data | undefined;
        failedCandidate: Candidate;
        failedConnection: Connection;
      }
    | undefined;
  let reservedDestination: string | undefined;
  let retry: typeof snapshot | undefined;
  const retried = new Set<string>();
  let rotatedStaleSession = false;
  let forceFreshSession = false;
  let lastOverflowRecoveryLevel: 0 | 1 | 2 = 0;
  let overflowCandidateKey: string | undefined;
  let overflowCandidateWindow: number | undefined;
  let emergencyOverrideMessages: PromptMessage[] | undefined;
  let lastErrorDetails: Data | undefined;

  const pickDiagnosticDetails = pickDispatchDiagnosticDetails;

  function latest(candidate: NonNullable<typeof initial>, allocation: typeof snapshot) {
    if (hostedRole && store.get(TABLE.settings, 'role-defaults')?.version !== hostedRole.version) {
      throw new HostError('MODEL_VERSION_CONFLICT');
    }
    const current = resolve(store, selection, {
      ...baseOptions,
      ...resolveAvailabilityOptions(),
      approved,
      initialDestination,
      reservedDestination,
    });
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
            ...baseOptions,
            ...resolveAvailabilityOptions(),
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
    if (!candidate?.connection || !candidate.model) {
      if (pendingMidTurnFallback) {
        const failed = pendingMidTurnFallback;
        pendingMidTurnFallback = undefined;
        throw new HostError(failed.code, failed.details);
      }
      break;
    }
    const { connection, model } = candidate;
    if (overflowCandidateKey && overflowCandidateKey !== candidate.key) {
      if ((model.contextWindow ?? 0) > (overflowCandidateWindow ?? 0)) {
        lastOverflowRecoveryLevel = 0;
        emergencyOverrideMessages = undefined;
      } else if (
        typeof model.contextWindow === 'number' &&
        typeof overflowCandidateWindow === 'number' &&
        model.contextWindow < overflowCandidateWindow &&
        lastOverflowRecoveryLevel === 2
      ) {
        // Allow one bounded Level-2 re-clip against a smaller fallback candidate's window.
        lastOverflowRecoveryLevel = 1;
      }
      overflowCandidateKey = candidate.key;
      overflowCandidateWindow = model.contextWindow;
    }
    const allowWebSearch = execution.prepared.metadata?.allowWebSearch === true;
    const workspacePathHint =
      typeof prepared.metadata?.workspacePath === 'string' && prepared.metadata.workspacePath.trim()
        ? prepared.metadata.workspacePath.trim()
        : undefined;
    const { readOnlyDirs: grantedReadOnlyDirs, writableDirs: grantedWritableDirs } = collectVerifiedGrantedDirs(
      store,
      run.request.executor,
      undefined,
      workspacePathHint,
    );
    const executionProfile = resolveExecutionProfile({
      run,
      prepared,
      nonOwner: nonOwnerOrigin || prepared.metadata?.nonOwner === true,
      ...(grantedReadOnlyDirs.length ? { readOnlyDirs: grantedReadOnlyDirs } : {}),
      ...(grantedWritableDirs.length ? { writableDirs: grantedWritableDirs } : {}),
    });
    const webSearchConfig = store.get<Item & { provider?: string }>('web_search_settings', 'default');
    const customSearchProvider = typeof webSearchConfig?.provider === 'string' && webSearchConfig.provider !== 'auto';
    const effectiveHarness: Kind =
      connection.kind === 'pi' && (connection.executionHarness === 'claude' || connection.executionHarness === 'codex')
        ? connection.executionHarness
        : connection.kind;
    const rawTools =
      modelSupportsTools(connection, model) && runtimes[effectiveHarness].tools ? (prepared.tools ?? []) : [];
    // Hide TideHand's duplicate `web_search` function tool when the selected runtime
    // provides native first-party web search and no custom BYO search provider is configured,
    // and deduplicate host file/shell bridge tools when native CLI workspace tools are enabled.
    const webDedupedTools =
      allowWebSearch && hasNativeRuntimeWebSearch(effectiveHarness) && !customSearchProvider
        ? rawTools.filter((tool) => tool.name !== 'web_search')
        : rawTools;
    const tools = filterRedundantHostTools(webDedupedTools, executionProfile, effectiveHarness);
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
      if (pendingMidTurnFallback) {
        // Fail-closed double guard: concurrent routing drift after `peek` must never silently prompt
        // or park an unattended run; surface the original mid-turn failure with a handoff_policy offer.
        const failed = pendingMidTurnFallback;
        pendingMidTurnFallback = undefined;
        attempted.delete(candidate.key);
        const driftOffer =
          selection.kind === 'direct'
            ? undefined
            : makeSwitchOffer(failed.failedCandidate, failed.failedConnection, failed.code, true, 'handoff_policy');
        const combined = { ...(failed.details ?? {}), ...(driftOffer ? { switchOffer: driftOffer } : {}) };
        throw new HostError(failed.code, Object.keys(combined).length > 0 ? combined : undefined);
      }
      if (
        run.request.trigger === 'memory_review' ||
        run.request.trigger === 'memory_curation' ||
        run.request.trigger === 'flow_retrospective'
      ) {
        throw new HostError('MODEL_HANDOFF_REVIEW_SCOPE_UNAVAILABLE');
      }
      const messages = handoffMessages();
      const canRememberHandoff = Boolean(sessionId && !nonOwnerOrigin && !isGroupChannel);
      const roleSlotFallback =
        subagentFallbackToBase ||
        (Boolean(hostedRole) &&
          isSubagentRoutePrimaryIneligible(store, subagentSlot.selection, connection.id, needsTools));
      const handoffReason = classifyModelHandoffReason({
        attemptedCount: attempted.size,
        selectionKind: selection.kind,
        effectiveCandidates: snapshot.effective?.candidates,
        snapshotCandidates: snapshot.candidates,
        targetConnectionId: connection.id,
        roleSlotFallback,
      });
      const handoff = await execution.ask(
        'approval',
        buildModelHandoffApprovalDetails({
          handoffReason,
          fromConnectionId: fromConnection,
          fromConnectionName: fromConnRecord?.name,
          connection,
          model,
          canRememberHandoff,
          executorKind: run.request.executor.kind,
          messages,
          tools,
        }),
      );
      if (handoff.decision !== 'allow' && handoff.approved !== true) throw new HostError('MODEL_HANDOFF_DENIED');
      approved.add(identity);
      if (canRememberHandoff && handoff.rememberForSession === true && sessionId) {
        rememberSessionHandoffApproval(sessionId, identity);
      }
    }
    if (execution.signal.aborted) throw new HostError('EXECUTION_CANCELLED');
    if (latest(candidate, next).status !== 'eligible') throw new HostError('MODEL_CANDIDATE_UNAVAILABLE');
    pendingMidTurnFallback = undefined;
    const wantOwned =
      !forceFreshSession &&
      !!preferred?.handle &&
      preferred.connectionId === connection.id &&
      preferred.identityEpoch === connection.identityEpoch &&
      preferred.modelId === model.modelId;
    const previousIdentity = previous ? `${previous.connectionId}:${previous.identityEpoch}` : undefined;
    const switchedDestination = Boolean(previousIdentity && previousIdentity !== identity);
    const changedDestination = approved.has(identity) || switchedDestination;
    const preserveBoundedHistory =
      switchedDestination && (explicitSwitch || sameProviderFallback || routeTrustedFallback);
    const configuredFirst = snapshot.effective?.candidates.find((item) => item.enabled)?.connectionId;
    const restrictedInitial = allowFreshRoute && !!configuredFirst && candidate.connectionId !== configuredFirst;
    const restrictHistory =
      (changedDestination && !preserveBoundedHistory) || restrictedInitial || previous?.restrictHistory === true;
    const historyFloor =
      (changedDestination && !preserveBoundedHistory) || restrictedInitial
        ? sequenceOf(prepared.metadata?.userMessageId)
        : previous?.historyFloor;
    const { messages, systemSegments: runtimeSystemSegments } = emergencyOverrideMessages
      ? { messages: emergencyOverrideMessages, systemSegments: undefined }
      : (() => {
          const baseMessages = preserveBoundedHistory
            ? boundedHandoffMessages(model.contextWindow)
            : changedDestination || restrictedInitial
              ? handoffMessages()
              : restrictHistory
                ? historySince(historyFloor)
                : prepared.messages;
          const uiMessages = applyNoUiToolsFallback(baseMessages, prepared.tools, tools);
          const withFallback = applyFallbackCompactionSummary({
            fallbackSummary: resolveFallbackCompactionSummary({
              wantOwned,
              emergencyOverride: false,
              changedDestination,
              restrictHistory,
              preserveBoundedHistory,
              sameProviderFallback,
              handoffPolicy,
              rawSummary: prepared.metadata?.fallbackCompactionSummary,
            }),
            messages: uiMessages,
            systemSegments: resolveRuntimeSystemSegments(prepared, uiMessages),
          });
          return applyCliWorkspaceInstructionDedupe({
            runtimeKind: effectiveHarness,
            executionProfile,
            prepared,
            messages: withFallback.messages,
            systemSegments: withFallback.systemSegments,
          });
        })();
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
      harness: effectiveHarness,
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
    const readOnlySafeMcpTools: ReadonlySet<string> | undefined = Array.isArray(
      prepared.metadata?.readOnlySafeMcpToolNames,
    )
      ? new Set(
          (prepared.metadata.readOnlySafeMcpToolNames as unknown[]).filter(
            (name): name is string => typeof name === 'string' && name.length > 0,
          ),
        )
      : undefined;
    let effect = false;
    let output = false;
    let nonReplayableActivity = false;
    let activeSteerHandler: ((message: PromptMessage) => Promise<boolean>) | undefined;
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
    const latestUserGoal = messages.findLast((msg) => msg.role === 'user')?.content;
    const attemptGuards = createAttemptGuards({
      baseSignal: effectiveSignal,
      sessionId: sessionId ?? run.id,
      modelId: model.modelId,
      harnessKind: resolveRuntimeHarnessKind(connection),
      userGoal: typeof latestUserGoal === 'string' ? latestUserGoal : undefined,
      tools,
      readOnlySafeMcpTools,
      store,
      runId: run.id,
      reviewerDeps: { store, secrets, runtimes, oauth, chatGptSiwc, dataRoot },
      canWrapUpSteer: () => Boolean(activeSteerHandler && !attemptGuards.signal.aborted),
      onWrapUpSteer: (content) =>
        activeSteerHandler && !attemptGuards.signal.aborted
          ? activeSteerHandler({ role: 'user', content }).catch(() => false)
          : false,
    });
    const rawCompactPolicy =
      connection.kind === 'pi' &&
      isOwned &&
      run.request.origin?.switchOnce !== true &&
      prepared.metadata?.autoCompactPolicy &&
      typeof prepared.metadata.autoCompactPolicy === 'object'
        ? (prepared.metadata.autoCompactPolicy as { threshold?: unknown; allowExtendedContextWindow?: unknown })
        : undefined;
    const autoCompactTargetTokens = resolveAutoCompactTargetTokens(rawCompactPolicy, model.contextWindow);
    try {
      const response = await runWithExecutionHarnessBridge(runtimes, {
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
        ...(autoCompactTargetTokens !== undefined ? { autoCompactTargetTokens } : {}),
        sessionMode: wantOwned ? 'resume_owned' : isOwned ? 'new_owned' : 'new_ephemeral',
        signal: attemptGuards.signal,
        sent() {
          if (execution.signal.aborted) throw new HostError('EXECUTION_CANCELLED');
          if (attemptGuards.abortError()) throw attemptGuards.abortError()!;
          if (latest(candidate, next).status !== 'eligible') throw new HostError('MODEL_CANDIDATE_UNAVAILABLE');
          if (!sent) execution.phase(attemptId, 'send_intent');
          sent = true;
          attemptGuards.noteActivity('send_intent');
        },
        accepted(evidence) {
          accept(evidence);
          attemptGuards.noteActivity('accepted');
        },
        delta(text) {
          if (!text) return;
          accept();
          output = true;
          attemptGuards.onAssistantText(text);
          execution.delta(text);
        },
        reasoningDelta(text) {
          if (!text) return;
          accept();
          attemptGuards.noteActivity('reasoning_delta');
          execution.reasoningDelta?.(text);
        },
        reportUsage(usage, meta) {
          if (!usage || execution.signal.aborted) return;
          attemptGuards.noteActivity('usage');
          const mode = meta?.mode ?? 'cumulative';
          const scopedReceiptId = meta?.receiptId
            ? `${attemptId}:${meta.receiptId}`
            : mode === 'cumulative'
              ? `${attemptId}:cumulative`
              : undefined;
          execution.reportUsage?.(usage, {
            mode,
            ...(scopedReceiptId ? { receiptId: scopedReceiptId } : {}),
          });
        },
        onRetryProgress(progress) {
          if (execution.signal.aborted) return;
          attemptGuards.noteActivity('retry_progress');
          execution.reportRetryProgress?.(progress);
        },
        onEvent: (ev) => {
          attemptGuards.onRuntimeEvent(ev);
          if (ev.kind === 'native_tool_start') effect = true;
        },
        archiveInterimText: (explicitText) => execution.archiveInterimText?.(explicitText),
        recordUiBlock(block) {
          accept();
          output = true;
          attemptGuards.noteActivity('ui_block');
          execution.recordUiBlock?.(block);
        },
        stageGeneratedImage: execution.stageGeneratedImage
          ? (imageInput) => {
              nonReplayableActivity = true;
              return execution.stageGeneratedImage!(imageInput);
            }
          : undefined,
        spillToolOutput: execution.spillToolOutput,
        onSteerReady: (handler) => {
          activeSteerHandler = handler;
          onSteerReady?.(handler);
        },
        async callTool(callId, name, input, callOptions) {
          if (attemptGuards.abortError()) throw attemptGuards.abortError()!;
          const matchedTool = tools.find((tool) => tool.name === name);
          if (!sent || execution.signal.aborted || !matchedTool) {
            throw new HostError('MODEL_TOOL_DENIED');
          }
          if (callOptions?.signal?.aborted) {
            throw new HostError('EXECUTION_CANCELLED');
          }
          const destinationNow = store.get<Connection>(TABLE.connection, connection.id);
          if (!destinationNow?.enabled || destinationNow.identityEpoch !== connection.identityEpoch) {
            throw new HostError('MODEL_TOOL_DENIED');
          }
          const effectClass = resolveToolEffectClass(matchedTool, name, input, tools, readOnlySafeMcpTools);
          const logicalToolName = resolveLogicalToolName(name, input);
          const marksNonReplayable = effectClass === 'ephemeral_ui' || NON_SILENT_REPLAY_TOOLS.has(logicalToolName);
          effect = true;
          attemptGuards.onToolStart(callId, name, input, effectClass);
          try {
            const toolResult = await execution.callTool(attemptId, callId, name, input, callOptions);
            if (marksNonReplayable) nonReplayableActivity = true;
            return attemptGuards.onToolFinish(callId, toolResult, false);
          } catch (toolErr) {
            const unexecuted = isProvenPreExecutionToolError(toolErr);
            if (marksNonReplayable && !unexecuted) nonReplayableActivity = true;
            const guardErrorOutput =
              toolErr instanceof HostError
                ? formatToolErrorText(toolErr)
                : toolErr instanceof Error
                  ? toolErr.message
                  : String(toolErr);
            attemptGuards.onToolFinish(callId, guardErrorOutput, true, {
              unexecuted,
            });
            throw toolErr;
          }
        },
        async ask(details: Data, askOptions?: { signal?: AbortSignal }) {
          // Unattended scheduled/trial/webhook/child runs auto-dismiss interactive model questions instead of hanging 24h.
          if (isUnattendedFailClosedRun(run)) {
            return {
              decision: 'deny',
              unattended: true,
              answer:
                'Unattended run cannot pause for interactive user input; proceed with safe defaults or report what needs human attention.',
            };
          }
          nonReplayableActivity = true;
          const releaseGuard = attemptGuards.holdForInteraction();
          try {
            return await execution.ask('input', details, askOptions);
          } finally {
            releaseGuard();
          }
        },
        async askApproval(details: Data, askOptions?: { signal?: AbortSignal }) {
          if (execution.approveNativeTool) {
            if (!executionProfile.failClosedOnApproval) nonReplayableActivity = true;
            const releaseGuard = attemptGuards.holdForInteraction();
            try {
              return await execution.approveNativeTool(
                {
                  ...details,
                  ...(executionProfile.failClosedOnApproval ? { failClosedOnApproval: true } : {}),
                },
                askOptions,
              );
            } finally {
              releaseGuard();
            }
          }
          if (executionProfile.failClosedOnApproval) {
            return { decision: 'deny', unattended: true };
          }
          nonReplayableActivity = true;
          const releaseGuard = attemptGuards.holdForInteraction();
          try {
            return await execution.ask('approval', details, askOptions);
          } finally {
            releaseGuard();
          }
        },
      });
      if (attemptGuards.abortError()) throw attemptGuards.abortError()!;
      if (!sent || !accepted) throw new HostError('MODEL_PROTOCOL_ERROR');
      execution.phase(attemptId, 'terminal', { accepted, output, effect });
      if (
        sessionId &&
        run.request.executor.kind === 'bot' &&
        run.request.trigger === 'bot_message' &&
        prepared.metadata?.nonOwner !== true &&
        !emergencyOverrideMessages &&
        !changedDestination &&
        runtimeSystemSegments
      ) {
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
      if (sessionId && !isolatedPrincipalSession && run.request.origin?.switchOnce !== true) {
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
      if (response.nativeCompactions?.length) data.nativeCompactions = response.nativeCompactions;
      return { text: response.text, data: Object.keys(data).length ? data : undefined };
    } catch (rawError) {
      const error = attemptGuards.abortError() ?? rawError;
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
      if (isContextOverflow && lastOverflowRecoveryLevel < 2 && !output && !effect) {
        const toolTokensEstimate = tools.length > 0 ? estimateTokens(JSON.stringify(tools)) : 0;
        const recovered = buildEmergencyOverflowMessages({
          currentMessages: messages,
          contextWindow: model.contextWindow,
          toolTokensEstimate,
          minLevel: lastOverflowRecoveryLevel === 0 ? 1 : 2,
          handoffMessages,
        });
        if (recovered) {
          lastOverflowRecoveryLevel = recovered.level;
          overflowCandidateKey = candidate.key;
          overflowCandidateWindow = model.contextWindow;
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
        if (wantOwned && preferred?.handle && sessionId && !rotatedStaleSession) {
          rotatedStaleSession = true;
          forceFreshSession = true;
          store.remove(TABLE.session, sessionId);
          execution.phase(attemptId, 'rejected_unexecuted', {
            code: 'MODEL_CONTEXT_OVERFLOW',
            sent,
            rotatedOverflowSession: true,
          });
          attempted.delete(candidate.key);
          retry = next;
          continue;
        }
      }
      const isSessionRefused = code === 'MODEL_SESSION_REFUSED' || isRefusedSessionMessage(rawErrorText);
      const refusedStaleSession =
        wantOwned && !rotatedStaleSession && !output && !effect && Boolean(sessionId) && isSessionRefused;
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
      const effectiveCode = isContextOverflow
        ? 'MODEL_CONTEXT_OVERFLOW'
        : isSessionRefused
          ? 'MODEL_SESSION_REFUSED'
          : code;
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
        if (
          snapshot.autoFallback &&
          effectiveCode !== 'MODEL_CONTENT_FILTERED' &&
          effectiveCode !== 'MODEL_CONTEXT_OVERFLOW'
        ) {
          recordCandidateFailure(store, candidate.key);
        }
        if (sent && error instanceof RunError && !error.retryable) {
          if (!snapshot.autoFallback && selection.kind !== 'direct') {
            switchOffer = makeSwitchOffer(candidate, connection, effectiveCode);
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
        if (effectiveCode === 'HOST_OFFLINE') {
          runtimeUnavailableConnectionIds.add(connection.id);
        } else if (effectiveCode === 'MODEL_ACCESS_REVOKED') {
          runtimeRevokedConnectionIds.add(connection.id);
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
            'HOST_OFFLINE',
            'MODEL_ACCESS_REVOKED',
          ].includes(effectiveCode)
        ) {
          rejectedConnections.add(connection.id);
        }
        continue;
      }
      const effectSummary = attemptGuards.effectSummary();
      const requiresVerification =
        effectSummary.completedExternalMutation ||
        effectSummary.inFlightNonReadOnlyCount > 0 ||
        (resolveRuntimeHarnessKind(connection) === 'acp' && accepted && !effectSummary.anyToolCalled);
      const extraDetails = extractDispatchCutoffDetails(diagDetails, error);
      const offerSwitch = (blockedReason?: SwitchOffer['autoFallbackBlockedReason']) =>
        selection.kind === 'direct'
          ? undefined
          : makeSwitchOffer(candidate, connection, effectiveCode, true, blockedReason);
      const evaluateMidTurnAutoFallback = ():
        | { kind: 'continue' }
        | { kind: 'blocked'; reason: NonNullable<SwitchOffer['autoFallbackBlockedReason']> }
        | { kind: 'none' } => {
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
        if (midTurnFallbackCount >= MAX_MID_TURN_FALLBACKS) {
          return { kind: 'blocked', reason: 'fallback_limit' };
        }
        const peek = resolve(store, selection, {
          ...baseOptions,
          ...resolveAvailabilityOptions(),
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
      };
      if (isDeterministicReadOnlySafeCutoffCode(effectiveCode)) {
        if (!requiresVerification) {
          const fallbackDecision = evaluateMidTurnAutoFallback();
          if (fallbackDecision.kind === 'continue') {
            midTurnFallbackCount += 1;
            lastFailedCandidate = candidate;
            terminalCode = effectiveCode;
            lastErrorDetails = Object.keys(extraDetails).length > 0 ? extraDetails : effectiveDiagDetails;
            pendingMidTurnFallback = {
              code: effectiveCode,
              details: lastErrorDetails,
              failedCandidate: candidate,
              failedConnection: connection,
            };
            execution.phase(attemptId, 'terminal', {
              code: effectiveCode,
              accepted,
              output,
              effect,
              midTurnFallback: true,
              ...extraDetails,
            });
            continue;
          }
          switchOffer = offerSwitch(fallbackDecision.kind === 'blocked' ? fallbackDecision.reason : undefined);
          execution.phase(attemptId, 'terminal', { code: effectiveCode, accepted, output, effect, ...extraDetails });
          const combinedDetails = { ...extraDetails, ...(switchOffer ? { switchOffer } : {}) };
          throw new HostError(effectiveCode, Object.keys(combinedDetails).length > 0 ? combinedDetails : undefined);
        }
        execution.phase(attemptId, 'unknown', { code: effectiveCode, accepted, output, effect, ...extraDetails });
        throw new HostError('EXECUTION_UNKNOWN', { code: effectiveCode, ...extraDetails });
      }
      if (
        outcome === 'failed' ||
        effectiveCode === 'MODEL_CONTEXT_OVERFLOW' ||
        effectiveCode === 'MODEL_SESSION_REFUSED'
      ) {
        if (
          !requiresVerification &&
          (effectiveCode === 'MODEL_OUTPUT_TRUNCATED' || effectiveCode === 'MODEL_CONTENT_FILTERED')
        ) {
          const fallbackDecision = evaluateMidTurnAutoFallback();
          if (fallbackDecision.kind === 'continue') {
            midTurnFallbackCount += 1;
            lastFailedCandidate = candidate;
            terminalCode = effectiveCode;
            lastErrorDetails = effectiveDiagDetails;
            pendingMidTurnFallback = {
              code: effectiveCode,
              details: effectiveDiagDetails,
              failedCandidate: candidate,
              failedConnection: connection,
            };
            execution.phase(attemptId, 'terminal', {
              code: effectiveCode,
              accepted,
              output,
              effect,
              midTurnFallback: true,
            });
            continue;
          }
          switchOffer = offerSwitch(fallbackDecision.kind === 'blocked' ? fallbackDecision.reason : undefined);
        }
        const observedLimit =
          effectiveCode === 'MODEL_OUTPUT_TRUNCATED' ? attemptGuards.outputLimitDetails() : undefined;
        const mergedDiag =
          observedLimit && !effectiveDiagDetails?.outputLimit
            ? { ...(effectiveDiagDetails ?? {}), outputLimit: observedLimit }
            : effectiveDiagDetails;
        execution.phase(attemptId, 'terminal', { code: effectiveCode, accepted, output, effect });
        const failedDetails =
          mergedDiag || switchOffer ? { ...(mergedDiag ?? {}), ...(switchOffer ? { switchOffer } : {}) } : undefined;
        throw new HostError(effectiveCode, failedDetails);
      }
      execution.phase(attemptId, 'unknown', { code, accepted, output, effect, ...extraDetails });
      throw new HostError('EXECUTION_UNKNOWN', { code, ...extraDetails });
    } finally {
      attemptGuards.dispose();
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
      switchOffer = makeSwitchOffer(failedTarget, failedTarget.connection, finalCode);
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
