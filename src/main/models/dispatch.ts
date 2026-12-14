import {
  HostError,
  type Data,
  type Execution,
  type ExecutionResult,
  type Item,
  type PreparedRun,
  type PromptMessage,
  type Store,
  type SwitchOffer,
} from '../../shared/host';
import { routeStrategy } from '../../shared/model-routing';
import { formatToolErrorText } from '../../shared/tool-errors';
import { isUnattendedFailClosedRun } from '../policy/run-origin';
import {
  extractDispatchCutoffDetails,
  isDeterministicReadOnlySafeCutoffCode,
  listSessionHandoffApprovals,
  pickDispatchDiagnosticDetails,
} from './dispatch-diagnostics';
import { resolveToolEffectClass } from './tool-effect';
import { createAttemptGuards, isProvenPreExecutionToolError } from './attempt-guards';
import { resolveRuntimeHarnessKind } from './runtime-events';
import { refreshRoutingQuota } from './account-quota';
import { runWithExecutionHarnessBridge } from './bridges/harness-router';
import { createCacheCompatPort, readPromptCachePreferences } from './cache-compat';
import { resolveAutoCompactTargetTokens } from './metadata-catalog';
import type { ChatGptSiwcService } from './chatgpt-siwc';
import { buildEmergencyOverflowMessages, estimatePromptPayloadTokens } from './dispatch-overflow';
import {
  assembleDispatchAttemptMessages,
  authorizeModelHandoffSwitch,
  buildBoundedHandoffMessages,
  buildDispatchAttemptRecord,
  buildDispatchExhaustedError,
  buildHandoffMessages,
  buildHistorySince,
  createFlowStepToolResolver,
  evaluateMidTurnAutoFallbackDecision,
  evaluateRouteHandoffPolicy,
  evaluateStepRelayFallbackDecision,
  isConnectionRejectingErrorCode,
  NON_SILENT_REPLAY_TOOLS,
  resolveAttemptEffortAndRouting,
  resolveExplicitSwitchIntent,
  resolveLogicalToolName,
  resolveMessageSequence,
  resolvePromptCacheKey,
  resolveReadOnlySafeMcpTools,
} from './dispatch-handoff';
import type { OAuthService } from './oauth';
import { clearCandidateFailure, recordCandidateFailure, reserveRoutePick, reserve } from './strategy';
import { isSubagentRoutePrimaryIneligible, readSubagentRoleSlot, roleRoute } from './role-routing';
import { modelRoutes } from './provider-pools';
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
import {
  isStepRelayEligibleCutoffCode,
  MAX_STEP_RELAY_FALLBACKS,
  readStepRelaySnapshot,
  type StepRelaySnapshot,
} from './step-relay';
import { computeHarnessSessionKey } from '../context/session-keys';
import { estimateTokens } from '../context/tokens';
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
} from './dispatch-diagnostics';
export { buildEmergencyOverflowMessages, resolvePromptCacheKey };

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
  const { explicitSwitch, explicitRouteEntrySwitch, forceRecoveryRebuild } = resolveExplicitSwitchIntent({
    run,
    prepared,
    selection,
    previous,
    handoffPolicy,
    isolatedPrincipalSession,
    unattendedFailClosed: isUnattendedFailClosedRun(run),
    hostedRole: Boolean(hostedRole),
    subagentSlotKind: subagentSlot.selection?.kind,
    subagentFallbackToBase,
  });
  const approved = new Set<string>(listSessionHandoffApprovals(sessionId));
  const handoffMessages = (options?: { preserveFullSystem?: boolean }) => buildHandoffMessages(run, prepared, options);
  const boundedHandoffMessages = (targetContextWindow?: number) =>
    buildBoundedHandoffMessages({
      store,
      run,
      prepared,
      handoffPolicy,
      nonOwnerOrigin,
      isGroupChannel,
      rawSessionId,
      targetContextWindow,
    });
  const sequenceOf = (id: unknown) => resolveMessageSequence(store, isOwned, prepared.sessionRef, id);
  const historySince = (floor: number | undefined) => buildHistorySince({ store, run, prepared, isOwned, floor });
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
    stickyPrevious: !!previous && !explicitSwitch && !explicitRouteEntrySwitch,
    handoffPolicy,
    explicitSwitch,
    explicitRouteEntrySwitch,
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
  let stepRelayCount = 0;
  let priorConfirmedExternalMutation = false;
  let pendingStepRelay:
    | {
        snapshot: StepRelaySnapshot;
        code: string;
        details: Data | undefined;
        failedCandidate: Candidate;
        failedConnection: Connection;
      }
    | undefined;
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
      explicitRouteEntrySwitch: explicitRouteEntrySwitch && attempted.size <= 1,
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
            explicitRouteEntrySwitch: false,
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
      if (pendingStepRelay || priorConfirmedExternalMutation) {
        const failed = pendingStepRelay;
        pendingStepRelay = undefined;
        throw new HostError('EXECUTION_UNKNOWN', {
          code: failed?.code ?? terminalCode ?? 'MODEL_NO_ELIGIBLE_CANDIDATE',
          ...(failed?.details ?? lastErrorDetails ?? {}),
        });
      }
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
    const { sameProviderFallback, routeTrustedFallback, requiresHandoff } = evaluateRouteHandoffPolicy({
      handoffPolicy,
      selectionKind: selection.kind,
      route: snapshot.route,
      fromConnectionId: fromConnection,
      fromConnection: fromConnRecord,
      targetConnection: connection,
      targetIdentity: identity,
      targetStatus: fresh.status,
      approved,
      checkConnectionSwitch: attempted.size > 1,
    });
    if (requiresHandoff) {
      const driftStepRelay = pendingStepRelay;
      const driftMidTurn = pendingMidTurnFallback;
      pendingStepRelay = undefined;
      pendingMidTurnFallback = undefined;
      await authorizeModelHandoffSwitch({
        run,
        execution,
        selection,
        snapshot,
        candidate,
        connection,
        model,
        identity,
        fromConnection,
        fromConnRecord,
        attempted,
        approved,
        sessionId,
        nonOwnerOrigin,
        isGroupChannel,
        roleSlotFallback:
          subagentFallbackToBase ||
          (Boolean(hostedRole) &&
            isSubagentRoutePrimaryIneligible(store, subagentSlot.selection, connection.id, needsTools)),
        tools,
        handoffMessages,
        pendingStepRelay: driftStepRelay,
        pendingMidTurnFallback: driftMidTurn,
        makeDriftOffer: (failedCandidate, failedConnection, code) =>
          selection.kind === 'direct'
            ? undefined
            : makeSwitchOffer(failedCandidate, failedConnection, code, true, 'handoff_policy'),
      });
    }
    if (execution.signal.aborted) throw new HostError('EXECUTION_CANCELLED');
    if (latest(candidate, next).status !== 'eligible') throw new HostError('MODEL_CANDIDATE_UNAVAILABLE');
    pendingMidTurnFallback = undefined;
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
    const isInitialExplicitRouteSwitch = explicitRouteEntrySwitch && attempted.size === 1;
    const preserveBoundedHistory =
      switchedDestination &&
      (explicitSwitch || isInitialExplicitRouteSwitch || sameProviderFallback || routeTrustedFallback);
    const configuredFirst = snapshot.effective?.candidates.find((item) => item.enabled)?.connectionId;
    const restrictedInitial = allowFreshRoute && !!configuredFirst && candidate.connectionId !== configuredFirst;
    const restrictHistory =
      (changedDestination && !preserveBoundedHistory) || restrictedInitial || previous?.restrictHistory === true;
    const historyFloor =
      (changedDestination && !preserveBoundedHistory) || restrictedInitial
        ? sequenceOf(prepared.metadata?.userMessageId)
        : previous?.historyFloor;
    const activeStepRelay = pendingStepRelay;
    pendingStepRelay = undefined;
    const { messages, systemSegments: runtimeSystemSegments } = assembleDispatchAttemptMessages({
      emergencyOverrideMessages,
      preserveBoundedHistory,
      changedDestination,
      restrictedInitial,
      restrictHistory,
      wantOwned,
      sameProviderFallback,
      routeTrustedFallback: routeTrustedFallback || isInitialExplicitRouteSwitch,
      handoffPolicy,
      historyFloor,
      modelContextWindow: model.contextWindow,
      effectiveHarness,
      executionProfile,
      prepared,
      tools,
      activeStepRelay,
      boundedHandoffMessages,
      handoffMessages,
      historySince,
    });
    const promptCacheKey = resolvePromptCacheKey(run, prepared, sessionId);
    const promptCachePrefs = readPromptCachePreferences(store);
    const cacheCompat = createCacheCompatPort(store);
    const { effort, fastTier, routing } = resolveAttemptEffortAndRouting({
      selection,
      candidate,
      snapshot,
      model,
      persistedEffort: wantOwned ? preferred?.effort : undefined,
    });
    const attemptId = execution.attempt(
      buildDispatchAttemptRecord({
        connection,
        model,
        effectiveHarness,
        effort,
        fastTier,
        next,
        snapshot,
        selection,
        activeStepRelay,
        isRetry,
        attemptedSize: attempted.size,
        fromConnection,
        terminalCode,
        toolsCount: tools.length,
        preparedToolsCount: prepared.tools?.length ?? 0,
        candidateSummary,
        messages,
        changedDestination,
        restrictedInitial,
      }),
    );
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
    const readOnlySafeMcpTools = resolveReadOnlySafeMcpTools(prepared);
    const resolveFlowStepToolName = createFlowStepToolResolver(prepared);
    const classifyToolEffect = (tool: (typeof tools)[number] | undefined, toolName: string, toolInput: Data) =>
      resolveToolEffectClass(tool, toolName, toolInput, tools, readOnlySafeMcpTools, resolveFlowStepToolName);
    let effect = false;
    let output = false;
    let unarchivedTextOutput = false;
    let committedUiOutput = false;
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
          unarchivedTextOutput = true;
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
        archiveInterimText: (explicitText) => {
          if (!explicitText) unarchivedTextOutput = false;
          execution.archiveInterimText?.(explicitText);
        },
        resetStreamText: () => {
          unarchivedTextOutput = false;
          execution.resetStreamText?.();
        },
        recordUiBlock(block) {
          accept();
          output = true;
          committedUiOutput = true;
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
        isMutatingTool: (toolName, toolInput) =>
          classifyToolEffect(
            tools.find((t) => t.name === toolName),
            toolName,
            toolInput,
          ) === 'external_mutation',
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
          const effectClass = classifyToolEffect(matchedTool, name, input);
          const logicalToolName = resolveLogicalToolName(name, input, resolveFlowStepToolName);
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
        if (priorConfirmedExternalMutation) {
          throw new HostError('EXECUTION_UNKNOWN', { code: effectiveCode, ...(effectiveDiagDetails ?? {}) });
        }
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
        if (isConnectionRejectingErrorCode(effectiveCode)) {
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
      const sharedFallbackCtx = {
        store,
        selection,
        snapshot,
        baseOptions,
        availabilityOptions: resolveAvailabilityOptions(),
        approved,
        initialDestination,
        reservedDestination,
        permitted,
        attempted,
        rejectedConnections,
        connection,
        handoffPolicy,
        output,
        nonReplayableActivity,
      };
      const tryScheduleMidTurnFallback = (
        details: Data | undefined,
        phaseExtra?: Data,
      ): { continued: true } | { continued: false; blockedReason?: SwitchOffer['autoFallbackBlockedReason'] } => {
        const decision = evaluateMidTurnAutoFallbackDecision({
          ...sharedFallbackCtx,
          effectiveCode,
          requiresVerification,
          midTurnFallbackCount,
          maxMidTurnFallbacks: MAX_MID_TURN_FALLBACKS,
        });
        if (decision.kind !== 'continue') {
          return { continued: false, blockedReason: decision.kind === 'blocked' ? decision.reason : undefined };
        }
        midTurnFallbackCount += 1;
        lastFailedCandidate = candidate;
        terminalCode = effectiveCode;
        lastErrorDetails = details;
        pendingMidTurnFallback = {
          code: effectiveCode,
          details,
          failedCandidate: candidate,
          failedConnection: connection,
        };
        execution.phase(attemptId, 'terminal', {
          code: effectiveCode,
          accepted,
          output,
          effect,
          midTurnFallback: true,
          ...(phaseExtra ?? {}),
        });
        return { continued: true };
      };
      const tryScheduleStepRelay = (): boolean => {
        if (!isStepRelayEligibleCutoffCode(effectiveCode)) return false;
        const relaySnapshot = readStepRelaySnapshot(error) ?? readStepRelaySnapshot(rawError);
        const hasCommittedFinalOutput = committedUiOutput || unarchivedTextOutput;
        const canRelay = evaluateStepRelayFallbackDecision({
          ...sharedFallbackCtx,
          output: hasCommittedFinalOutput,
          inFlightNonReadOnlyCount: effectSummary.inFlightNonReadOnlyCount,
          stepRelayCount,
          maxStepRelayFallbacks: MAX_STEP_RELAY_FALLBACKS,
          hasSnapshot: Boolean(relaySnapshot && relaySnapshot.records.length > 0),
        });
        if (!canRelay || !relaySnapshot) return false;
        stepRelayCount += 1;
        if (effectSummary.completedExternalMutation || relaySnapshot.confirmedMutations.length > 0) {
          priorConfirmedExternalMutation = true;
        }
        lastFailedCandidate = candidate;
        terminalCode = effectiveCode;
        lastErrorDetails = Object.keys(extraDetails).length > 0 ? extraDetails : effectiveDiagDetails;
        pendingStepRelay = {
          snapshot: relaySnapshot,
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
          stepRelay: true,
          relayedExchanges: relaySnapshot.exchangeCount,
          ...extraDetails,
        });
        return true;
      };
      if (isDeterministicReadOnlySafeCutoffCode(effectiveCode)) {
        if (!requiresVerification) {
          const fallback = tryScheduleMidTurnFallback(
            Object.keys(extraDetails).length > 0 ? extraDetails : effectiveDiagDetails,
            extraDetails,
          );
          if (fallback.continued) continue;
          if (tryScheduleStepRelay()) continue;
          switchOffer = offerSwitch(fallback.blockedReason);
          execution.phase(attemptId, 'terminal', { code: effectiveCode, accepted, output, effect, ...extraDetails });
          const combinedDetails = { ...extraDetails, ...(switchOffer ? { switchOffer } : {}) };
          throw new HostError(effectiveCode, Object.keys(combinedDetails).length > 0 ? combinedDetails : undefined);
        }
        if (tryScheduleStepRelay()) continue;
        execution.phase(attemptId, 'unknown', { code: effectiveCode, accepted, output, effect, ...extraDetails });
        throw new HostError('EXECUTION_UNKNOWN', { code: effectiveCode, ...extraDetails });
      }
      if (effectSummary.inFlightNonReadOnlyCount > 0 || priorConfirmedExternalMutation) {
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
          const fallback = tryScheduleMidTurnFallback(effectiveDiagDetails);
          if (fallback.continued) continue;
          switchOffer = offerSwitch(fallback.blockedReason);
        }
        if (tryScheduleStepRelay()) continue;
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
      if (tryScheduleStepRelay()) continue;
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
  throw buildDispatchExhaustedError({
    selection,
    snapshot,
    terminalCode,
    lastErrorDetails,
    lastFailedCandidate,
    switchOffer,
    candidateSummary,
    makeSwitchOffer: (failedCandidate, failedConnection, code) =>
      makeSwitchOffer(failedCandidate, failedConnection, code),
  });
}
