import { formatCompactTokens as formatCompactTokensShared } from '@tidehand/i18n';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileModelCatalog } from './botChatTypes';

export function formatCompactTokens(tokens: number | undefined | null): string {
  return formatCompactTokensShared(tokens, {
    millionDecimals: 'adaptive',
    thousandDecimals: 'adaptive',
    stripTrailingZeros: true,
  });
}

export type MobileEffortLevel = string;
export type MobileStreamingMode = 'token' | 'step-committed';

const CANONICAL_EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] as const;

export interface ResolvedMobileModelSelection {
  /** Normalized selection key used to match list rows in ModelPickerModal. */
  selectionKey?: string;
  /** Resolved raw selection payload for the active model/route (used when updating effort/fast in place). */
  selection?: Record<string, unknown>;
  /** Human-readable model or route label. */
  label: string;
  /** Connection or route category label. */
  providerName?: string;
  /** Output streaming cadence reported by the active connection or model. */
  streamingMode?: MobileStreamingMode;
  /** True when backed by a standalone ACP plugin engine (including DeepSeek Harness and ACP Registry). */
  isAcpPlugin?: boolean;
  /** True when backed by the zero-config DeepSeek Harness (ACP) preset. */
  isDeepSeekHarness?: boolean;
  effort: MobileEffortLevel;
  fast: boolean;
  source: 'session' | 'bot' | 'workspace' | 'unset';
  /** True when the saved selection references a model/connection that is no longer active. */
  unavailable: boolean;
}

export interface SelectionModelCapabilities {
  /** Supported reasoning effort tiers declared by the matched active model(s). */
  supportedEfforts: string[];
  /** Effort tiers to display in pickers (supported tiers plus any persisted selection effort so it remains clearable). */
  displayEfforts: string[];
  /** Default reasoning effort declared by the primary matched model, if any. */
  defaultEffort?: string;
  /** True when at least one matched active model advertises Fast mode support. */
  supportsFast: boolean;
  /** True when the Fast mode chip should be rendered (supported or currently enabled on the selection). */
  showFastToggle: boolean;
  /** True when matched models came from a legacy scrubbed catalog that omitted the `efforts` field entirely. */
  capabilitiesUnknown: boolean;
}

export function normalizeEffort(value: unknown): MobileEffortLevel {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === 'none') return '';
  return trimmed;
}

export function formatEffortLabel(effort: MobileEffortLevel, language: MobileLanguage, short = false): string | null {
  const normalized = normalizeEffort(effort);
  if (!normalized) return null;
  switch (normalized.toLowerCase()) {
    case 'minimal':
      return tMobile(language, short ? 'mobile.effort.short.minimal' : 'mobile.effort.minimal');
    case 'low':
      return tMobile(language, short ? 'mobile.effort.short.low' : 'mobile.effort.low');
    case 'medium':
      return tMobile(language, short ? 'mobile.effort.short.medium' : 'mobile.effort.medium');
    case 'high':
      return tMobile(language, short ? 'mobile.effort.short.high' : 'mobile.effort.high');
    case 'xhigh':
      return tMobile(language, short ? 'mobile.effort.short.xhigh' : 'mobile.effort.xhigh');
    case 'max':
      return tMobile(language, short ? 'mobile.effort.short.max' : 'mobile.effort.max');
    case 'ultra':
      return tMobile(language, short ? 'mobile.effort.short.ultra' : 'mobile.effort.ultra');
    case 'persistent':
      return tMobile(language, short ? 'mobile.effort.short.persistent' : 'mobile.effort.persistent');
    default:
      return normalized;
  }
}

function orderEfforts(rawEfforts: readonly string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const item of rawEfforts) {
    const normalized = normalizeEffort(item);
    if (!normalized) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(normalized);
  }
  const canonicalRank = new Map<string, number>(CANONICAL_EFFORT_ORDER.map((tier, idx) => [tier, idx]));
  return unique.sort((a, b) => {
    const rankA = canonicalRank.get(a.toLowerCase());
    const rankB = canonicalRank.get(b.toLowerCase());
    if (rankA !== undefined && rankB !== undefined) return rankA - rankB;
    if (rankA !== undefined) return -1;
    if (rankB !== undefined) return 1;
    return 0;
  });
}

function resolveCatalogModelsForSelection(
  selection: Record<string, unknown> | undefined,
  catalog: MobileModelCatalog | null,
): MobileModelCatalog['models'] {
  if (!selection || typeof selection.kind !== 'string') return [];
  const filtered = filterActiveModelCatalog(catalog);
  if (!filtered) return [];

  if (selection.kind === 'direct') {
    const connectionId = typeof selection.connectionId === 'string' ? selection.connectionId : '';
    const modelId = typeof selection.modelId === 'string' ? selection.modelId : '';
    if (!modelId) return [];
    return filtered.models.filter(
      (m) =>
        (m.id === modelId || m.modelId === modelId) &&
        (!m.connectionId || !connectionId || m.connectionId === connectionId),
    );
  }

  if (selection.kind === 'modelRoute' || selection.kind === 'providerRoute') {
    const routeId = typeof selection.routeId === 'string' ? selection.routeId : '';
    const route = filtered.routes.find((r) => r.id === routeId);
    if (!route) return [];
    const modelKey = typeof selection.modelKey === 'string' ? selection.modelKey : undefined;
    const activeConnIds = new Set(filtered.connections.map((c) => c.id));
    if (Array.isArray(route.candidates) && route.candidates.length > 0) {
      const matched: MobileModelCatalog['models'] = [];
      for (const candidate of route.candidates) {
        if (candidate.enabled === false) continue;
        if (filtered.connections.length > 0 && !activeConnIds.has(candidate.connectionId)) continue;
        for (const model of filtered.models) {
          if (model.connectionId !== candidate.connectionId) continue;
          if (selection.kind === 'providerRoute') {
            if (!modelKey || model.modelKey === modelKey) matched.push(model);
          } else if (!candidate.modelId || model.id === candidate.modelId || model.modelId === candidate.modelId) {
            matched.push(model);
          }
        }
      }
      return matched;
    }
    if (Array.isArray(route.connectionIds) && route.connectionIds.length > 0) {
      const connSet = new Set(route.connectionIds);
      return filtered.models.filter(
        (m) =>
          typeof m.connectionId === 'string' &&
          connSet.has(m.connectionId) &&
          (selection.kind !== 'providerRoute' || !modelKey || m.modelKey === modelKey),
      );
    }
  }

  return [];
}

/**
 * Resolves reasoning effort and Fast mode capabilities for a direct model or route selection,
 * mirroring Desktop `ModelPicker.tsx` so Mobile never offers unsupported tiers that fail dispatch.
 */
export function resolveSelectionModelCapabilities(
  selection: Record<string, unknown> | undefined,
  catalog: MobileModelCatalog | null,
  options?: { excludeOptInEfforts?: boolean },
): SelectionModelCapabilities {
  const matchedModels = resolveCatalogModelsForSelection(selection, catalog);
  const excludeOptIn = options?.excludeOptInEfforts === true;
  const allowTier = (tier: string) => !excludeOptIn || tier.trim().toLowerCase() !== 'persistent';

  const supportedEfforts = orderEfforts(
    matchedModels.flatMap((m) => (Array.isArray(m.efforts) ? m.efforts : [])),
  ).filter(allowTier);

  const currentEffort = normalizeEffort(selection?.effort);
  const displayEfforts = orderEfforts([
    ...supportedEfforts,
    ...(currentEffort && allowTier(currentEffort) ? [currentEffort] : []),
  ]);

  const supportsFast = matchedModels.some((m) => m.fast === true);
  const showFastToggle = supportsFast || selection?.fast === true;
  const defaultEffort = matchedModels.map((m) => normalizeEffort(m.defaultEffort)).find((e) => Boolean(e)) || undefined;
  const capabilitiesUnknown = matchedModels.length > 0 && matchedModels.every((m) => m.efforts === undefined);

  return {
    supportedEfforts,
    displayEfforts,
    ...(defaultEffort ? { defaultEffort } : {}),
    supportsFast,
    showFastToggle,
    capabilitiesUnknown,
  };
}

/**
 * Formats a concise human-readable model summary including short effort and Fast tags
 * (used by Flow/Schedule form rows and composer pills).
 */
export function formatResolvedModelSummary(
  resolved: Pick<ResolvedMobileModelSelection, 'label' | 'effort' | 'fast'>,
  language: MobileLanguage,
): string {
  const parts = [resolved.label];
  const shortEffort = formatEffortLabel(resolved.effort, language, true);
  if (shortEffort) parts.push(shortEffort);
  if (resolved.fast) parts.push(tMobile(language, 'mobile.bots.fast'));
  return parts.join(' · ');
}

/**
 * Filters routes for Mobile's flat route list: `modelRoute` entries are always selectable,
 * whereas `providerRoute` pools require an explicit `modelKey` and are only retained when
 * matching an already-active `providerRoute` selection (preserving its `modelKey`).
 */
export function filterSelectableMobileRoutes<TRoute extends { id: string; kind?: string }>(
  routes: readonly TRoute[],
  activeSelection: Record<string, unknown> | undefined,
): TRoute[] {
  const activeRouteId =
    activeSelection?.kind === 'providerRoute' &&
    typeof activeSelection.routeId === 'string' &&
    typeof activeSelection.modelKey === 'string' &&
    activeSelection.modelKey.trim().length > 0
      ? activeSelection.routeId
      : undefined;
  return routes.filter((route) => {
    const isProviderPool = route.kind === 'provider' || route.kind === 'providerRoute';
    if (!isProviderPool) return true;
    return activeRouteId !== undefined && route.id === activeRouteId;
  });
}

/**
 * Builds the canonical target selection for a tapped route row, preserving `modelKey`
 * for an active `providerRoute` pool so host validation never rejects it.
 */
export function buildMobileRouteRowSelection(
  route: { id: string; kind?: string },
  activeSelection: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const isProviderPool = route.kind === 'provider' || route.kind === 'providerRoute';
  if (
    isProviderPool &&
    activeSelection?.kind === 'providerRoute' &&
    activeSelection.routeId === route.id &&
    typeof activeSelection.modelKey === 'string' &&
    activeSelection.modelKey.trim().length > 0
  ) {
    return {
      kind: 'providerRoute',
      routeId: route.id,
      modelKey: activeSelection.modelKey,
    };
  }
  return {
    kind: 'modelRoute',
    routeId: route.id,
  };
}

/**
 * Produces an updated selection payload with normalized `effort` and `fast` fields,
 * cleanly omitting unset flags instead of leaving empty/false properties behind.
 */
export function buildSelectionWithOptions(
  baseSelection: Record<string, unknown>,
  options: { effort?: MobileEffortLevel; fast?: boolean },
): Record<string, unknown> {
  const { effort: _prevEffort, fast: _prevFast, ...rest } = baseSelection;
  const nextEffort = normalizeEffort(options.effort);
  return {
    ...rest,
    ...(nextEffort ? { effort: nextEffort } : {}),
    ...(options.fast === true ? { fast: true } : {}),
  };
}

/**
 * Builds the selection payload when tapping a model or route row in `InlineModelPickerContent`.
 * Switching to a different model resets stale effort/fast (matching Desktop `ModelPicker.tsx`);
 * tapping the already-selected model or picking a first model from an unset state preserves
 * only options supported by the target model (aligning effort casing to the model's declared tier,
 * and preserving existing effort on legacy scrubbed catalogs where `efforts` was omitted).
 */
export function resolvePickerRowSelectionPayload(params: {
  targetSelection: Record<string, unknown>;
  isCurrentlySelected: boolean;
  hasActiveSelection: boolean;
  effort: MobileEffortLevel;
  fast: boolean;
  catalog: MobileModelCatalog | null;
  excludeOptInEfforts?: boolean;
}): Record<string, unknown> {
  if (!params.isCurrentlySelected && params.hasActiveSelection) {
    return buildSelectionWithOptions(params.targetSelection, { effort: '', fast: false });
  }
  const caps = resolveSelectionModelCapabilities(params.targetSelection, params.catalog, {
    excludeOptInEfforts: params.excludeOptInEfforts,
  });
  const normalizedEffort = normalizeEffort(params.effort);
  const matchedTier = normalizedEffort
    ? caps.supportedEfforts.find((tier) => tier.toLowerCase() === normalizedEffort.toLowerCase())
    : undefined;
  const allowLegacyOptIn = !params.excludeOptInEfforts || normalizedEffort.toLowerCase() !== 'persistent';
  const compatibleEffort =
    matchedTier ?? (caps.capabilitiesUnknown && normalizedEffort && allowLegacyOptIn ? normalizedEffort : '');
  const compatibleFast = params.fast === true && caps.supportsFast;
  return buildSelectionWithOptions(params.targetSelection, {
    effort: compatibleEffort,
    fast: compatibleFast,
  });
}

/**
 * Formats concise inline provider metadata for a model row in ModelPickerModal
 * (e.g. `Gemini CLI · ACP` or `DeepSeek Harness (ACP) · Step-committed output`).
 */
export function formatModelConnectionMeta(
  connection: MobileModelCatalog['connections'][number] | undefined,
  model: MobileModelCatalog['models'][number],
  language: MobileLanguage,
): string {
  const parts: string[] = [];
  const name = connection?.name ?? model.connectionId;
  if (name) parts.push(name);
  if (model.supplierLabel && model.supplierLabel !== name) {
    const supplier =
      model.supplierLabel === 'Routing Group' ? tMobile(language, 'mobile.bots.routingGroup') : model.supplierLabel;
    parts.push(supplier);
  }
  const isAcp = connection?.kind === 'acp-plugin';
  if (isAcp && !/\bacp\b/iu.test(name ?? '')) {
    parts.push(tMobile(language, 'mobile.bots.acpAgentTag'));
  }
  const streamingMode = connection?.pluginCapabilities?.streamingMode ?? model.streamingMode;
  if (streamingMode === 'step-committed') {
    parts.push(tMobile(language, 'mobile.bots.stepCommittedOutput'));
  }
  return parts.join(' · ');
}

/**
 * Defensively filters a remote model catalog on the mobile client so removed,
 * disconnected, disabled, or hidden connections and models never appear in pickers.
 * Preserves M18 non-owner ACL-scrubbed models when `catalog.connections` is empty.
 */
export function filterActiveModelCatalog(catalog: MobileModelCatalog | null): MobileModelCatalog | null {
  if (!catalog) return null;
  const rawConnections = catalog.connections ?? [];
  const activeConnections = rawConnections.filter(
    (c) => c.enabled !== false && c.removed !== true && c.disconnected !== true,
  );
  const activeConnIds = new Set(activeConnections.map((c) => c.id));
  const filterByConnection = rawConnections.length > 0;
  const activeModels = (catalog.models ?? []).filter((m) => {
    if (m.disabled === true || m.hidden === true || m.available === false) return false;
    if (filterByConnection) {
      return typeof m.connectionId === 'string' && activeConnIds.has(m.connectionId);
    }
    return true;
  });
  const activeRoutes = (catalog.routes ?? []).filter((r) => {
    if (r.enabled === false || r.available === false || r.removed === true) return false;
    if (Array.isArray(r.connectionIds) && r.connectionIds.length > 0) {
      return r.connectionIds.some((id) => activeConnIds.has(id));
    }
    if (Array.isArray(r.candidates) && r.candidates.length > 0) {
      return r.candidates.some((c) => c.enabled !== false && activeConnIds.has(c.connectionId));
    }
    return true;
  });
  return {
    ...catalog,
    connections: activeConnections,
    models: activeModels,
    routes: activeRoutes,
  };
}

/**
 * Resolves the effective model selection for a BOT (or conversation) by cascading:
 *   Session temporary override -> BOT explicit selection -> Workspace bot default -> Workspace global default.
 */
export function resolveEffectiveModelSelection(params: {
  sessionSelection?: Record<string, unknown>;
  botSelection?: Record<string, unknown>;
  catalog: MobileModelCatalog | null;
  language?: MobileLanguage;
}): ResolvedMobileModelSelection {
  const { sessionSelection, botSelection, catalog, language = 'en' } = params;
  const hasSessionSelection = Boolean(sessionSelection && typeof sessionSelection.kind === 'string');
  const hasBotSelection = Boolean(botSelection && typeof botSelection.kind === 'string');
  const workspaceSelection = catalog?.botSelection ?? catalog?.selection;
  const raw = hasSessionSelection
    ? sessionSelection
    : hasBotSelection
      ? botSelection
      : workspaceSelection && typeof workspaceSelection.kind === 'string'
        ? workspaceSelection
        : undefined;
  const source: 'session' | 'bot' | 'workspace' | 'unset' = hasSessionSelection
    ? 'session'
    : hasBotSelection
      ? 'bot'
      : raw
        ? 'workspace'
        : 'unset';

  if (!raw) {
    return {
      label: tMobile(language, 'mobile.bots.noModelConfigured'),
      effort: '',
      fast: false,
      source: 'unset',
      unavailable: false,
    };
  }

  const effort = normalizeEffort(raw.effort);
  const fast = raw.fast === true;
  const filtered = filterActiveModelCatalog(catalog);
  const connById = new Map((filtered?.connections ?? []).map((c) => [c.id, c]));

  if (raw.kind === 'direct') {
    const connectionId = typeof raw.connectionId === 'string' ? raw.connectionId : '';
    const modelId = typeof raw.modelId === 'string' ? raw.modelId : '';
    const selectionKey = connectionId && modelId ? `direct:${connectionId}:${modelId}` : undefined;
    const matched = (filtered?.models ?? []).find(
      (m) =>
        (m.id === modelId || m.modelId === modelId) &&
        (!m.connectionId || !connectionId || m.connectionId === connectionId),
    );
    if (matched) {
      const conn = matched.connectionId ? connById.get(matched.connectionId) : undefined;
      const streamingMode = conn?.pluginCapabilities?.streamingMode ?? matched.streamingMode;
      return {
        selectionKey,
        selection: raw,
        label: matched.label || matched.name || matched.id,
        providerName: conn?.name,
        ...(streamingMode ? { streamingMode } : {}),
        ...(conn?.kind === 'acp-plugin' ? { isAcpPlugin: true } : {}),
        ...(conn?.presetId === 'deepseek-harness' ? { isDeepSeekHarness: true } : {}),
        effort,
        fast,
        source,
        unavailable: false,
      };
    }
    const conn = connById.get(connectionId);
    const streamingMode = conn?.pluginCapabilities?.streamingMode;
    return {
      selectionKey,
      selection: raw,
      label: modelId || tMobile(language, 'mobile.bots.unavailableModel'),
      providerName: conn?.name,
      ...(streamingMode ? { streamingMode } : {}),
      ...(conn?.kind === 'acp-plugin' ? { isAcpPlugin: true } : {}),
      ...(conn?.presetId === 'deepseek-harness' ? { isDeepSeekHarness: true } : {}),
      effort,
      fast,
      source,
      unavailable: Boolean(filtered),
    };
  }

  if (raw.kind === 'providerRoute' || raw.kind === 'modelRoute') {
    const routeId = typeof raw.routeId === 'string' ? raw.routeId : '';
    const modelKey = typeof raw.modelKey === 'string' && raw.modelKey.trim() ? raw.modelKey.trim() : undefined;
    const selectionKey =
      raw.kind === 'providerRoute' && routeId && modelKey
        ? `providerRoute:${routeId}:${modelKey}`
        : routeId
          ? `route:${routeId}`
          : undefined;
    const matchedRoute = (filtered?.routes ?? []).find((r) => r.id === routeId);
    if (matchedRoute) {
      const primaryConnId =
        matchedRoute.candidates?.find((c) => c.enabled !== false && connById.has(c.connectionId))?.connectionId ??
        matchedRoute.connectionIds?.find((id) => connById.has(id));
      const primaryConn = primaryConnId ? connById.get(primaryConnId) : undefined;
      const streamingMode = primaryConn?.pluginCapabilities?.streamingMode;
      const matchedPoolModel =
        raw.kind === 'providerRoute' && modelKey
          ? (filtered?.models ?? []).find(
              (m) =>
                m.modelKey === modelKey &&
                (!m.connectionId ||
                  matchedRoute.candidates?.some((c) => c.enabled !== false && c.connectionId === m.connectionId) ||
                  matchedRoute.connectionIds?.includes(m.connectionId)),
            )
          : undefined;
      const poolModelLabel = matchedPoolModel?.label || matchedPoolModel?.name;
      const isScrubbed = filtered?.connectionsScrubbed === true || (filtered?.connections.length ?? 0) === 0;
      const poolModelUnavailable =
        raw.kind === 'providerRoute' && Boolean(modelKey) && Boolean(filtered) && !isScrubbed && !matchedPoolModel;
      return {
        selectionKey,
        selection: raw,
        label:
          raw.kind === 'providerRoute' && modelKey
            ? poolModelLabel || modelKey.split('/').slice(1).join('/') || modelKey
            : matchedRoute.name,
        providerName: raw.kind === 'providerRoute' ? matchedRoute.name : tMobile(language, 'mobile.bots.route'),
        ...(streamingMode ? { streamingMode } : {}),
        ...(primaryConn?.kind === 'acp-plugin' ? { isAcpPlugin: true } : {}),
        ...(primaryConn?.presetId === 'deepseek-harness' ? { isDeepSeekHarness: true } : {}),
        effort,
        fast,
        source,
        unavailable: poolModelUnavailable,
      };
    }
    return {
      selectionKey,
      selection: raw,
      label:
        modelKey?.split('/').slice(1).join('/') ||
        modelKey ||
        routeId ||
        tMobile(language, 'mobile.bots.unavailableRoute'),
      providerName: tMobile(language, 'mobile.bots.route'),
      effort,
      fast,
      source,
      unavailable: Boolean(filtered),
    };
  }

  return {
    selection: raw,
    label: tMobile(language, 'mobile.bots.defaultModel'),
    effort,
    fast,
    source,
    unavailable: false,
  };
}

export interface ModelSwitchFenceToken {
  readonly hostId: string;
  readonly targetKey: string;
  readonly epoch: number;
}

export interface ModelSwitchWriteFence {
  beginWrite(
    targetKey: string,
    nextSelection: Record<string, unknown> | undefined,
    hostId?: string,
  ): ModelSwitchFenceToken;
  finishWrite(token: ModelSwitchFenceToken, committed: boolean): boolean;
  getFencedSelection(
    targetKey: string,
    hostId?: string,
  ): { fenced: boolean; selection: Record<string, unknown> | undefined };
  reconcileBotList<T extends { id: string; selection?: Record<string, unknown> }>(
    bots: readonly T[],
    hostId?: string,
  ): T[];
  reconcileConversations<T extends { id: string; modelOverride?: Record<string, unknown> }>(
    botId: string,
    conversations: readonly T[],
    hostId?: string,
  ): T[];
  clearHost(hostId: string): void;
  clearAll(): void;
}

/**
 * Host-scoped monotonic write fence for mobile BOT and session model switching.
 * Prevents stale background snapshots or out-of-order RPC responses arriving
 * while a newer model switch is in-flight from bouncing the UI back to an
 * earlier model selection, while isolating entries strictly per `hostId`.
 */
export function createModelSwitchWriteFence(): ModelSwitchWriteFence {
  const entries = new Map<
    string,
    {
      hostId: string;
      epoch: number;
      inFlight: number;
      selection: Record<string, unknown> | undefined;
    }
  >();

  const makeEntryKey = (hostId: string, targetKey: string) => `${hostId}\u0000${targetKey}`;

  return {
    beginWrite(
      targetKey: string,
      nextSelection: Record<string, unknown> | undefined,
      hostId = '',
    ): ModelSwitchFenceToken {
      const key = makeEntryKey(hostId, targetKey);
      const prev = entries.get(key);
      const epoch = (prev?.epoch ?? 0) + 1;
      entries.set(key, {
        hostId,
        epoch,
        inFlight: (prev?.inFlight ?? 0) + 1,
        selection: nextSelection,
      });
      return { hostId, targetKey, epoch };
    },

    finishWrite(token: ModelSwitchFenceToken, _committed: boolean): boolean {
      const key = makeEntryKey(token.hostId, token.targetKey);
      const current = entries.get(key);
      if (!current) return false;
      current.inFlight = Math.max(0, current.inFlight - 1);
      const isLatest = current.epoch === token.epoch;
      if (current.inFlight === 0) {
        entries.delete(key);
      }
      return isLatest;
    },

    getFencedSelection(
      targetKey: string,
      hostId = '',
    ): { fenced: boolean; selection: Record<string, unknown> | undefined } {
      const current = entries.get(makeEntryKey(hostId, targetKey));
      if (!current || current.inFlight <= 0) {
        return { fenced: false, selection: undefined };
      }
      return { fenced: true, selection: current.selection };
    },

    reconcileBotList<T extends { id: string; selection?: Record<string, unknown> }>(
      bots: readonly T[],
      hostId = '',
    ): T[] {
      if (entries.size === 0) return bots as T[];
      let changed = false;
      const next = bots.map((bot) => {
        const fenced = entries.get(makeEntryKey(hostId, `bot:${bot.id}`));
        if (!fenced || fenced.inFlight <= 0) return bot;
        changed = true;
        return { ...bot, selection: fenced.selection };
      });
      return changed ? next : (bots as T[]);
    },

    reconcileConversations<T extends { id: string; modelOverride?: Record<string, unknown> }>(
      botId: string,
      conversations: readonly T[],
      hostId = '',
    ): T[] {
      if (entries.size === 0) return conversations as T[];
      let changed = false;
      const next = conversations.map((conv) => {
        const fenced = entries.get(makeEntryKey(hostId, `session:${botId}:${conv.id}`));
        if (!fenced || fenced.inFlight <= 0) return conv;
        changed = true;
        return { ...conv, modelOverride: fenced.selection };
      });
      return changed ? next : (conversations as T[]);
    },

    clearHost(hostId: string): void {
      for (const [key, entry] of entries.entries()) {
        if (entry.hostId === hostId) {
          entries.delete(key);
        }
      }
    },

    clearAll(): void {
      entries.clear();
    },
  };
}

export const sharedModelSwitchWriteFence = createModelSwitchWriteFence();
