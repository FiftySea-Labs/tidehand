import type { Execution, ModelSelection, Store } from '../../shared/host';
import { parseSelection, resolve, TABLE } from './routes';
import type { Route } from './types';

export interface SubagentRoleSlot {
  present: boolean;
  selection?: ModelSelection;
}

/**
 * Reads an explicitly persisted `role-defaults.subagent` slot selection.
 * Distinguishes an absent slot (`present: false`) from a configured but
 * unparseable or non-direct slot (`present: true`) so callers never mistake
 * a passive fallback to the base selection for an explicit direct switch.
 */
export function readSubagentRoleSlot(store: Store): SubagentRoleSlot {
  const raw = store.get(TABLE.settings, 'role-defaults')?.subagent;
  if (!raw) return { present: false };
  try {
    return { present: true, selection: parseSelection(raw) };
  } catch {
    return { present: true, selection: undefined };
  }
}

/**
 * Checks whether a non-direct `role-defaults.subagent` route had to skip an
 * ineligible primary candidate before landing on `targetConnectionId`.
 */
export function isSubagentRoutePrimaryIneligible(
  store: Store,
  selection: ModelSelection | undefined,
  targetConnectionId: string,
  tools?: boolean,
): boolean {
  if (!selection || selection.kind === 'direct') return false;
  const preflight = resolve(store, selection, { allowFreshRoute: false, tools });
  const primaryConfig = preflight.effective?.candidates.find((item) => item.enabled);
  if (!primaryConfig || primaryConfig.connectionId === targetConnectionId) return false;
  const primaryKey = JSON.stringify([primaryConfig.connectionId, primaryConfig.modelId ?? null]);
  return preflight.candidates.some((candidate) => candidate.key === primaryKey && candidate.status === 'ineligible');
}

/**
 * Resolves role-based dispatch routes for auxiliary tasks (`memory_review`) and
 * subagent calls (`object_call`). Supports cross-connection routing so users can
 * assign lightweight/local/cost-optimized providers independently from the
 * primary conversation connection.
 */
export function roleRoute(store: Store, _configured: ModelSelection, execution: Execution): Route | undefined {
  const { run, prepared } = execution;
  const settings = store.get(TABLE.settings, 'role-defaults');
  if (!settings || run.request.modelOverride) return;
  const origin = run.request.origin ?? {};
  const subagentTier = typeof origin.subagentModelTier === 'string' ? origin.subagentModelTier : undefined;
  if (subagentTier === 'inherit') return;
  const explicitSubagentEffort =
    typeof origin.subagentEffort === 'string' && origin.subagentEffort.trim().length > 0
      ? origin.subagentEffort.trim()
      : undefined;
  const isAuxiliary =
    run.request.trigger === 'memory_review' ||
    run.request.trigger === 'memory_curation' ||
    run.request.trigger === 'flow_retrospective' ||
    run.request.trigger === 'session_title';
  const isChild = run.request.trigger === 'object_call';
  if (!isAuxiliary && !isChild) return;
  const auxList = Array.isArray(settings.auxiliary) ? settings.auxiliary : [];
  const slots: unknown[] = isAuxiliary
    ? auxList
    : subagentTier === 'fast'
      ? [...auxList, settings.subagent]
      : [settings.subagent];
  if (!slots.some(Boolean)) return;

  const candidates: Route['candidates'] = [];
  const unique = new Set<string>();
  let resolvedRouteEffort: string | undefined = explicitSubagentEffort;
  for (const value of slots) {
    if (!value) continue;
    try {
      const selection = parseSelection(value);
      const result = resolve(store, selection, { allowFreshRoute: false, tools: prepared.requiresTools });
      const slotEffort = selection.effort ?? result.effective?.effort;
      if (!resolvedRouteEffort && slotEffort) resolvedRouteEffort = slotEffort;
      for (const item of result.candidates) {
        if (item.status !== 'eligible' || !item.connection || !item.model) continue;
        const dedupeKey = `${item.connection.id}:${item.model.modelId}`;
        if (unique.has(dedupeKey)) continue;
        unique.add(dedupeKey);
        const candidateEffort = explicitSubagentEffort ?? slotEffort ?? item.effort;
        candidates.push({
          connectionId: item.connection.id,
          modelId: item.model.modelId,
          enabled: true,
          ...(candidateEffort ? { effort: candidateEffort } : {}),
        });
      }
    } catch {
      // Ignore invalid or unavailable role-routing slot candidates and try remaining slots.
    }
  }
  if (!candidates.length) return;
  return {
    id: isAuxiliary ? 'auxiliary-dispatch' : 'subagent-dispatch',
    version: settings.version ?? 0,
    name: isAuxiliary ? 'Auxiliary models' : 'Subagent',
    kind: 'modelRoute',
    strategy: 'order',
    ...(resolvedRouteEffort ? { effort: resolvedRouteEffort } : {}),
    candidates,
    enabled: true,
    autoFallback: true,
  };
}

export function selectionForHostedRole(hostedRole: Route | undefined, baseSelection: ModelSelection): ModelSelection {
  if (!hostedRole) return baseSelection;
  return {
    kind: 'modelRoute',
    routeId: hostedRole.id,
    ...(hostedRole.effort ? { effort: hostedRole.effort } : {}),
  };
}

export function resolveHostedRoleSelection(
  store: Store,
  configured: unknown,
  execution: Execution,
): { hostedRole: Route | undefined; selection: ModelSelection } {
  const baseSelection = parseSelection(configured);
  const hostedRole = roleRoute(store, baseSelection, execution);
  if (hostedRole) {
    return { hostedRole, selection: selectionForHostedRole(hostedRole, baseSelection) };
  }
  const explicitSubagentEffort =
    typeof execution.run.request.origin?.subagentEffort === 'string' &&
    execution.run.request.origin.subagentEffort.trim().length > 0
      ? execution.run.request.origin.subagentEffort.trim()
      : undefined;
  return {
    hostedRole,
    selection: explicitSubagentEffort ? { ...baseSelection, effort: explicitSubagentEffort } : baseSelection,
  };
}
