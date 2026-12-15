import type { ModelSelection, Run, Store, SwitchOffer, SwitchOfferCandidate } from '../../shared/host';
import { canonicalModelFamily, destination, resolve, type Candidate, type RouteResult } from './routes';
import type { Connection, OwnedSession } from './types';

/**
 * Returns true only when `run` has a concrete, executable one-time switch-retry path:
 * - Flow runs (retried via `flows.start` or schedule trial)
 * - Direct interactive BOT turns (`trigger === 'bot_message'` with a bound `sessionId`, retried via `conversations.retry`)
 * - Scheduled / schedule-trial runs carrying `origin.scheduleId` (retried via `schedules.runNow` with `modelOverride`)
 *
 * Excludes triggers without a switch-retry entry (`proactive`, `object_call`, `group_message`,
 * `memory_curation`, `memory_review`, `webhook`, `watcher`, `follow_up`, `flow_retrospective`).
 */
export function canRetryWithSwitchOffer(run: Run): boolean {
  const req = run.request;
  if (req.trigger === 'schedule' || req.trigger === 'schedule_trial') {
    const scheduleId = typeof req.origin?.scheduleId === 'string' ? req.origin.scheduleId.trim() : '';
    return scheduleId.length > 0;
  }
  if (req.executor.kind === 'flow') {
    return req.trigger === 'flow_manual';
  }
  if (req.executor.kind === 'bot') {
    return req.trigger === 'bot_message' && typeof req.target.sessionId === 'string' && req.target.sessionId.length > 0;
  }
  return false;
}

export type SwitchOfferInput = {
  run?: Run;
  selection: ModelSelection;
  snapshot: RouteResult;
  failedCandidate: Candidate;
  failedConnection: Connection;
  failureCode: string;
  previous?: OwnedSession;
  needsTools: boolean;
  hasImages: boolean;
  /**
   * Allow offering a manual switch-once candidate even when the route enables `autoFallback`.
   * Used for mid-turn read-only failures (`MODEL_OUTPUT_TRUNCATED`, `MODEL_CONTENT_FILTERED`,
   * `MODEL_TOOL_LOOP_DETECTED`, etc.) when automatic silent fallback cannot intervene.
   */
  allowWhenAutoFallback?: boolean;
  /** Specific reason automatic mid-turn fallback did not intervene when `autoFallback` is enabled. */
  autoFallbackBlockedReason?: SwitchOffer['autoFallbackBlockedReason'];
  /** Candidate keys already attempted earlier in this run so switch offers only suggest untried backups. */
  attemptedKeys?: ReadonlySet<string>;
  /** Currently reserved destination for the active attempt so concurrency-1 same-connection backups remain eligible. */
  reservedDestination?: string;
  /** Connections already rejected earlier in this run (e.g. auth/offline failures). */
  rejectedConnections?: ReadonlySet<string>;
  /** Canonical model families excluded after content-filter refusals. */
  excludedCanonicalModels?: ReadonlySet<string>;
};

const ACCOUNT_LEVEL_ERRORS = new Set([
  'MODEL_AUTH_FAILED',
  'MODEL_AUTH_REQUIRED',
  'MODEL_ACCOUNT_CHANGED',
  'MODEL_RATE_LIMITED',
  'MODEL_QUOTA_EXHAUSTED',
  'MODEL_QUOTA_BELOW_RESERVE',
  'MODEL_PAYMENT_REQUIRED',
  'MODEL_CONNECTION_DISABLED',
  'MODEL_RUNTIME_MISSING',
]);

/**
 * Pure, read-only switch-once offer calculator.
 * Computes the next eligible candidate when `autoFallback` is off and the primary
 * source fails without executing. Never mutates store or advances route cursors.
 */
export function computeSwitchOffer(store: Store, input: SwitchOfferInput): SwitchOffer | undefined {
  const {
    run,
    selection,
    snapshot,
    failedCandidate,
    failedConnection,
    failureCode,
    previous,
    needsTools,
    hasImages,
    allowWhenAutoFallback,
    autoFallbackBlockedReason,
    attemptedKeys,
    reservedDestination,
    rejectedConnections: extraRejectedConnections,
    excludedCanonicalModels: extraExcludedCanonicalModels,
  } = input;
  if (run && !canRetryWithSwitchOffer(run)) {
    return undefined;
  }
  if (
    selection.kind === 'direct' ||
    (snapshot.autoFallback && !allowWhenAutoFallback) ||
    !snapshot.route ||
    !snapshot.effective
  ) {
    return undefined;
  }

  const excluded = new Set<string>([failedCandidate.key, ...(attemptedKeys ?? [])]);
  const rejectedConnections = new Set<string>(extraRejectedConnections ?? []);
  const excludedCanonicalModels = new Set<string>(extraExcludedCanonicalModels ?? []);
  if (ACCOUNT_LEVEL_ERRORS.has(failureCode) || failureCode.startsWith('MODEL_RUNTIME_')) {
    rejectedConnections.add(failedConnection.id);
  }
  if (failureCode === 'MODEL_CONTENT_FILTERED') {
    const family = canonicalModelFamily(failedCandidate);
    if (family) excludedCanonicalModels.add(family);
  }

  // Evaluate remaining candidates strictly read-only (`reservations: false`).
  const next = resolve(store, selection, {
    previous,
    preferPrevious: false,
    tools: needsTools,
    images: hasImages,
    reservations: false,
    excluded,
    rejectedConnections,
    ...(excludedCanonicalModels.size > 0 ? { excludedCanonicalModels } : {}),
    ...(reservedDestination ? { reservedDestination } : {}),
    preferredKind: failedConnection.kind,
  });

  const anchor = previous ? `${previous.connectionId}:${previous.identityEpoch}` : destination(failedConnection);

  const usable = next.candidates.filter(
    (candidate) =>
      candidate.connection &&
      candidate.model &&
      !excluded.has(candidate.key) &&
      !rejectedConnections.has(candidate.connectionId) &&
      !(
        excludedCanonicalModels.size > 0 &&
        canonicalModelFamily(candidate) &&
        excludedCanonicalModels.has(canonicalModelFamily(candidate)!)
      ) &&
      (candidate.status === 'eligible' || candidate.status === 'needs_handoff') &&
      !candidate.retryAt,
  );

  if (!usable.length) return undefined;

  const pickedFirst = usable.find((candidate) => candidate.key === next.picked) ?? usable[0];
  const ordered = [pickedFirst, ...usable.filter((candidate) => candidate.key !== pickedFirst.key)].slice(0, 4);

  const toOfferCandidate = (candidate: Candidate): SwitchOfferCandidate => {
    const conn = candidate.connection!;
    const model = candidate.model!;
    const targetDestination = destination(conn);
    const crossConnection = conn.id !== failedConnection.id;
    const requiresHandoff = targetDestination !== anchor;
    return {
      connectionId: conn.id,
      connectionName: conn.name,
      modelId: model.modelId,
      modelName: model.overrides?.name ?? model.name,
      harness: conn.kind,
      selection: {
        kind: 'direct',
        connectionId: conn.id,
        modelId: model.modelId,
        ...(selection.effort && model.efforts.includes(selection.effort) ? { effort: selection.effort } : {}),
        ...(selection.fast && model.fastTier ? { fast: true } : {}),
      },
      crossConnection,
      requiresHandoff,
    };
  };

  const candidates = ordered.map(toOfferCandidate);
  const fromModel =
    failedCandidate.model?.overrides?.name ?? failedCandidate.model?.name ?? failedCandidate.modelId ?? '';
  const fromLabel = [fromModel, failedConnection.name].filter(Boolean).join(' · ');

  return {
    routeId: snapshot.route.id,
    routeName: snapshot.route.name,
    fromLabel: fromLabel || undefined,
    reason: failureCode,
    ...(snapshot.autoFallback ? { autoFallbackEnabled: true } : {}),
    ...(snapshot.autoFallback && autoFallbackBlockedReason ? { autoFallbackBlockedReason } : {}),
    candidate: candidates[0],
    alternatives: candidates.slice(1),
  };
}
