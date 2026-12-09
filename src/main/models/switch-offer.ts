import type { ModelSelection, Store, SwitchOffer, SwitchOfferCandidate } from '../../shared/host';
import { destination, resolve, type Candidate, type RouteResult } from './routes';
import type { Connection, OwnedSession } from './types';

export type SwitchOfferInput = {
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
   * `MODEL_TOOL_LOOP_DETECTED`, etc.) where automatic silent fallback cannot run after `accepted`.
   */
  allowWhenAutoFallback?: boolean;
};

const ACCOUNT_LEVEL_ERRORS = new Set([
  'MODEL_AUTH_FAILED',
  'MODEL_AUTH_REQUIRED',
  'MODEL_ACCOUNT_CHANGED',
  'MODEL_RATE_LIMITED',
  'MODEL_QUOTA_EXHAUSTED',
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
    selection,
    snapshot,
    failedCandidate,
    failedConnection,
    failureCode,
    previous,
    needsTools,
    hasImages,
    allowWhenAutoFallback,
  } = input;
  if (
    selection.kind === 'direct' ||
    (snapshot.autoFallback && !allowWhenAutoFallback) ||
    !snapshot.route ||
    !snapshot.effective
  ) {
    return undefined;
  }

  const excluded = new Set<string>([failedCandidate.key]);
  const rejectedConnections = new Set<string>();
  if (ACCOUNT_LEVEL_ERRORS.has(failureCode) || failureCode.startsWith('MODEL_RUNTIME_')) {
    rejectedConnections.add(failedConnection.id);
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
    preferredKind: failedConnection.kind,
  });

  const anchor = previous ? `${previous.connectionId}:${previous.identityEpoch}` : destination(failedConnection);

  const usable = next.candidates.filter(
    (candidate) =>
      candidate.connection &&
      candidate.model &&
      !excluded.has(candidate.key) &&
      !rejectedConnections.has(candidate.connectionId) &&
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
    candidate: candidates[0],
    alternatives: candidates.slice(1),
  };
}
