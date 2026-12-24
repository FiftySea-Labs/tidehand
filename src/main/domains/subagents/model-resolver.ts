import { HostError, type ModelSelection, type Store } from '../../../shared/host';
import type { ModelRuntimeKind } from '../../../shared/runtime-descriptors';
import { modelRoutes } from '../../models/provider-pools';
import { modelSupportsTools, resolve, TABLE } from '../../models/routes';
import type { Connection, Model } from '../../models/types';

const MAX_TARGETS_PER_HARNESS = 4;
const MAX_SUMMARY_CHARS = 420;

export interface AvailableSubagentTarget {
  readonly harness: ModelRuntimeKind;
  readonly connectionId: string;
  readonly modelId: string;
  readonly label: string;
}

export interface SubagentTargetResolutionInput {
  readonly harness?: ModelRuntimeKind;
  readonly model?: string;
  readonly routeId?: string;
  readonly effort?: string;
  readonly requiresTools: boolean;
}

export interface SubagentTargetResolution {
  readonly selection: ModelSelection;
  readonly harnessKind?: ModelRuntimeKind;
  readonly resolvedModelId?: string;
}

function isConnectionReadyForDispatch(connection: Connection): boolean {
  if (!connection.enabled) return false;
  if (connection.removed === true || connection.disconnected === true || connection.pendingLogin === true) return false;
  if (connection.acceptTasks === false) return false;
  if (connection.configStatus === 'failed' || connection.authStatus === 'failed') return false;
  return true;
}

function listReadyConnectionsAndModels(store: Store, requiresTools: boolean): AvailableSubagentTarget[] {
  const connections = store
    .list<Connection>(TABLE.connection)
    .filter(isConnectionReadyForDispatch)
    .sort((a, b) => (a.sortOrder ?? Number.MAX_SAFE_INTEGER) - (b.sortOrder ?? Number.MAX_SAFE_INTEGER));
  if (connections.length === 0) return [];

  const connectionById = new Map(connections.map((c) => [c.id, c]));
  const models = store.list<Model>(TABLE.model);
  const out: AvailableSubagentTarget[] = [];

  for (const model of models) {
    if (!model.available || model.disabled === true || model.hidden === true) continue;
    const connection = connectionById.get(model.connectionId);
    if (!connection) continue;
    if (model.identityEpoch !== connection.identityEpoch) continue;
    if (!model.verified && !model.configured) continue;
    if (requiresTools && !modelSupportsTools(connection, model)) continue;
    const modelId = model.modelId?.trim();
    if (!modelId) continue;
    out.push({
      harness: connection.kind,
      connectionId: connection.id,
      modelId,
      label: model.overrides?.name?.trim() || model.name?.trim() || modelId,
    });
  }

  return out;
}

/**
 * Builds a compact, secret-free summary of ready host targets (harnesses and models)
 * injected into Owner 1:1 system prompts only when at least 2 distinct targets exist.
 * Never exposes API keys, account emails, or private endpoints.
 */
export function buildAvailableSubagentTargetsSummary(store: Store): string | undefined {
  const targets = listReadyConnectionsAndModels(store, true);
  if (targets.length === 0) return undefined;

  const grouped = new Map<ModelRuntimeKind, string[]>();
  const distinctKeys = new Set<string>();
  for (const item of targets) {
    distinctKeys.add(`${item.harness}:${item.modelId}`);
    const list = grouped.get(item.harness) ?? [];
    if (!list.includes(item.modelId) && list.length < MAX_TARGETS_PER_HARNESS) {
      list.push(item.modelId);
      grouped.set(item.harness, list);
    }
  }

  // Only surface heterogeneous hints when the host actually has >= 2 distinct targets.
  if (distinctKeys.size < 2) return undefined;

  const lines = [
    'Available subagent targets on this host (use run_subagent only for parallel, heterogeneous, or background tasks; handle single tightly coupled tasks directly):',
  ];
  for (const [harness, modelIds] of grouped) {
    lines.push(`- ${harness}: ${modelIds.join(', ')}`);
  }
  const joined = lines.join('\n');
  return joined.length <= MAX_SUMMARY_CHARS ? joined : `${joined.slice(0, MAX_SUMMARY_CHARS - 1)}…`;
}

export function buildOwnerSubagentTargets(
  store: Store,
  run: { request: { trigger: string } },
  session: { planMode?: boolean },
  isOwnerInteractive1on1: boolean,
): string | undefined {
  if (!isOwnerInteractive1on1 || run.request.trigger !== 'bot_message' || session.planMode === true) return undefined;
  return buildAvailableSubagentTargetsSummary(store);
}

function isQuotaReservedCandidate(reason: string | undefined): boolean {
  if (!reason) return false;
  return reason === 'MODEL_QUOTA_BELOW_RESERVE' || reason.toLowerCase().includes('reserve');
}

function checkDirectSelectionEligibility(
  store: Store,
  selection: ModelSelection,
  requiresTools: boolean,
):
  | { ok: true; harnessKind?: ModelRuntimeKind; modelId?: string }
  | { ok: false; quotaReserved: boolean; reason?: string } {
  try {
    const result = resolve(store, selection, {
      allowFreshRoute: false,
      tools: requiresTools,
      enforceReserveFloor: true,
    });
    const eligible = result.candidates.find((c) => c.status === 'eligible' || c.status === 'needs_handoff');
    if (eligible) {
      return {
        ok: true,
        harnessKind: eligible.connection?.kind,
        modelId: eligible.model?.modelId ?? (selection.kind === 'direct' ? selection.modelId : undefined),
      };
    }
    const reserved = result.candidates.some((c) => isQuotaReservedCandidate(c.reason));
    return {
      ok: false,
      quotaReserved: reserved,
      reason: result.candidates[0]?.reason,
    };
  } catch (err) {
    const code = err instanceof HostError ? err.code : undefined;
    return {
      ok: false,
      quotaReserved: isQuotaReservedCandidate(code),
      reason: code,
    };
  }
}

function parseExplicitModelSpec(raw: string): { connectionId?: string; modelId: string } {
  const trimmed = raw.trim();
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0 && colonIdx < trimmed.length - 1) {
    const left = trimmed.slice(0, colonIdx).trim();
    const right = trimmed.slice(colonIdx + 1).trim();
    if (left && right && !left.includes('/') && !left.includes(' ')) {
      return { connectionId: left, modelId: right };
    }
  }
  return { modelId: trimmed };
}

/**
 * Resolves an explicit heterogeneous subagent target (`routeId`, `harness`, and/or `model`)
 * into a validated `ModelSelection`.
 *
 * Security & fidelity guarantees:
 * - Never silently substitutes a different harness when a specific `harness` was requested.
 * - Never breaches a connection's configured Reserve Floor; falls back only to another healthy
 *   eligible connection of the same requested harness/model, otherwise fails explicitly with
 *   `SUBAGENT_TARGET_QUOTA_RESERVED`.
 */
export function resolveSubagentTargetSelection(
  store: Store,
  input: SubagentTargetResolutionInput,
): SubagentTargetResolution | undefined {
  const { harness, model, routeId, effort, requiresTools } = input;
  if (!harness && !model && !routeId) return undefined;

  const available = listReadyConnectionsAndModels(store, requiresTools);
  const compactAvailable = [...new Set(available.map((t) => `${t.harness}:${t.modelId}`))].slice(0, 12);

  // 1. Explicit model route ID (includes dynamic automatic account pools from modelRoutes)
  if (routeId) {
    const route = modelRoutes(store).find((item) => item.id === routeId && !item.removed);
    if (!route || (!route.enabled && !route.automatic)) {
      throw new HostError('SUBAGENT_TARGET_UNAVAILABLE', {
        requested: { routeId },
        reason: 'Route not found or disabled on this host.',
        availableTargets: compactAvailable,
      });
    }
    if (route.kind === 'providerRoute' && !model?.trim()) {
      throw new HostError('SUBAGENT_TARGET_UNAVAILABLE', {
        requested: { routeId },
        reason: 'Provider routes require an explicit model selector.',
        availableTargets: compactAvailable,
      });
    }
    const selection: ModelSelection =
      route.kind === 'providerRoute'
        ? { kind: 'providerRoute', routeId: route.id, modelKey: model!.trim(), ...(effort ? { effort } : {}) }
        : { kind: 'modelRoute', routeId: route.id, ...(effort ? { effort } : {}) };
    const check = checkDirectSelectionEligibility(store, selection, requiresTools);
    if (!check.ok) {
      throw new HostError(check.quotaReserved ? 'SUBAGENT_TARGET_QUOTA_RESERVED' : 'SUBAGENT_TARGET_UNAVAILABLE', {
        requested: { routeId, model },
        reason: check.reason ?? 'Route has no eligible candidates.',
        availableTargets: compactAvailable,
      });
    }
    return { selection, harnessKind: check.harnessKind, resolvedModelId: check.modelId };
  }

  // 2. Explicit harness and/or model selector
  const parsedModel = model ? parseExplicitModelSpec(model) : undefined;
  let matches = available.filter((t) => {
    if (harness && t.harness !== harness) return false;
    if (parsedModel?.connectionId && t.connectionId !== parsedModel.connectionId) return false;
    if (parsedModel?.modelId) {
      const want = parsedModel.modelId.toLowerCase();
      if (t.modelId.toLowerCase() !== want && t.label.toLowerCase() !== want) return false;
    }
    return true;
  });

  // Allow substring fallback within an explicit harness, or across harnesses only when unambiguous
  // (single unique harness+modelId identity so callers never silently land on an unexpected harness).
  if (matches.length === 0 && parsedModel?.modelId && !parsedModel.connectionId) {
    const want = parsedModel.modelId.toLowerCase();
    const fuzzy = available.filter((t) => {
      if (harness && t.harness !== harness) return false;
      return t.modelId.toLowerCase().includes(want) || t.label.toLowerCase().includes(want);
    });
    if (harness) {
      matches = fuzzy;
    } else {
      const distinctIdentities = new Set(fuzzy.map((t) => `${t.harness}:${t.modelId}`));
      if (distinctIdentities.size === 1) {
        matches = fuzzy;
      }
    }
  }

  if (matches.length === 0) {
    throw new HostError('SUBAGENT_TARGET_UNAVAILABLE', {
      requested: { ...(harness ? { harness } : {}), ...(model ? { model } : {}) },
      reason: 'Requested harness/model is not configured, signed in, or tool-capable on this host.',
      availableTargets: compactAvailable,
    });
  }

  let sawQuotaReserved = false;
  let lastReason: string | undefined;
  for (const candidate of matches) {
    const selection: ModelSelection = {
      kind: 'direct',
      connectionId: candidate.connectionId,
      modelId: candidate.modelId,
      ...(effort ? { effort } : {}),
    };
    const check = checkDirectSelectionEligibility(store, selection, requiresTools);
    if (check.ok) {
      return {
        selection,
        harnessKind: check.harnessKind ?? candidate.harness,
        resolvedModelId: check.modelId ?? candidate.modelId,
      };
    }
    if (check.quotaReserved) sawQuotaReserved = true;
    lastReason = check.reason;
  }

  throw new HostError(sawQuotaReserved ? 'SUBAGENT_TARGET_QUOTA_RESERVED' : 'SUBAGENT_TARGET_UNAVAILABLE', {
    requested: { ...(harness ? { harness } : {}), ...(model ? { model } : {}) },
    reason: lastReason ?? (sawQuotaReserved ? 'MODEL_QUOTA_BELOW_RESERVE' : 'Target unavailable'),
    availableTargets: compactAvailable,
  });
}

/**
 * Resolves the runtime harness kind for a settled or active Run from its `actualModel`
 * or `modelOverride` connection record.
 */
export function resolveRunHarnessKind(
  store: Store,
  run: { actualModel?: unknown; request?: { modelOverride?: ModelSelection } } | undefined,
): ModelRuntimeKind | undefined {
  if (!run) return undefined;
  const actual = run.actualModel as Record<string, unknown> | undefined;
  const connId =
    (typeof actual?.connectionId === 'string' && actual.connectionId.trim()) ||
    (run.request?.modelOverride?.kind === 'direct' ? run.request.modelOverride.connectionId : undefined);
  if (!connId) return undefined;
  const conn = store.get<Connection>(TABLE.connection, connId);
  return conn?.kind;
}
