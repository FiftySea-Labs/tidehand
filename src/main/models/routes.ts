import {
  HostError,
  type CrossProviderHandoffPolicy,
  type Data,
  type ModelSelection,
  type Store,
} from '../../shared/host';
import { routeStrategy, type RouteQuota } from '../../shared/model-routing';
import { ANTIGRAVITY_QUOTA_CACHE_TTL_MS } from './antigravity-quota';
import { enrichStoredModel, resolveModelMetadata, resolveStoreDataRoot } from './metadata-catalog';
import { effectiveRoute } from './time-rules';
import { catalogIdentity, modelRoutes, providerDataDomain } from './provider-pools';
import { selectRouteMembers, type DispatchPick } from './route-allocation';
import {
  getRecentFailedCandidates,
  getRefusalCooldownCandidates,
  pickRoute,
  quotaMetrics,
  routeCursor,
  running,
  type Member,
  type RouteDecision,
} from './strategy';
import { isToolCapablePiConnection } from './web-search-native';
import {
  asText,
  record,
  type CandidateConfig,
  type Connection,
  type Model,
  type OwnedSession,
  type Route,
} from './types';

const SETTINGS = 'model_settings';
export const TABLE = {
  connection: 'model_connections',
  model: 'models',
  route: 'model_routes',
  session: 'harness_sessions',
  settings: SETTINGS,
  quota: 'model_connection_quota',
} as const;

export function parseSelection(input: unknown): ModelSelection {
  const value = record(input);
  const effort = value.effort === undefined ? undefined : asText(value.effort, 64);
  const fast = value.fast === true ? true : undefined;
  if (value.kind === 'direct') {
    return {
      kind: 'direct',
      connectionId: asText(value.connectionId, 128),
      modelId: asText(value.modelId, 256),
      effort,
      fast,
    };
  }
  if (value.kind === 'modelRoute') return { kind: 'modelRoute', routeId: asText(value.routeId, 128), effort, fast };
  if (value.kind === 'providerRoute') {
    return {
      kind: 'providerRoute',
      routeId: asText(value.routeId, 128),
      modelKey: asText(value.modelKey, 640),
      effort,
      fast,
    };
  }
  throw new HostError('INVALID_MODEL_SELECTION');
}

export type Candidate = {
  connectionId: string;
  modelId?: string;
  modelKey?: string;
  effort?: string;
  connection?: Connection;
  model?: Model;
  status: 'eligible' | 'ineligible' | 'needs_handoff';
  reason?: string;
  key: string;
  weight: number;
  quota?: RouteQuota;
  retryAt?: number;
  reservePercent?: number;
};
export type RouteResult = {
  selection: ModelSelection;
  route?: Route;
  effective?: Route;
  candidates: Candidate[];
  autoFallback: boolean;
  ranking: RouteDecision;
  cursorId?: string;
  picked?: string;
  participants: Member[];
  accountPick?: DispatchPick;
  outerPicked?: string;
};
export type ResolveOptions = {
  tools?: boolean;
  previous?: OwnedSession;
  approved?: Set<string>;
  preferPrevious?: boolean;
  stickyPrevious?: boolean;
  handoffPolicy?: CrossProviderHandoffPolicy;
  explicitSwitch?: boolean;
  /** True only for the initial entry pick when an owner explicitly switched routes (e.g. direct -> modelRoute or route A -> route B). */
  explicitRouteEntrySwitch?: boolean;
  initialDestination?: string;
  allowFreshRoute?: boolean;
  dataRoot?: string;
  excluded?: ReadonlySet<string>;
  excludedCanonicalModels?: ReadonlySet<string>;
  permitted?: ReadonlySet<string>;
  rejectedConnections?: ReadonlySet<string>;
  /** Connections known to be offline or unreachable; skipped in smart/automatic routes while direct selections fail closed. */
  unavailableConnectionIds?: ReadonlySet<string>;
  /** Connections whose peer/host access has been revoked; excluded immediately from all route evaluations. */
  revokedConnectionIds?: ReadonlySet<string>;
  preferredKind?: Connection['kind'];
  preferredAccount?: string;
  matchConnection?: string;
  images?: boolean;
  /** Soft vision preference when historical conversation turns carry images (without hard-blocking direct text-only follow-ups). */
  preferImages?: boolean;
  reservations?: boolean;
  reservedDestination?: string;
  draft?: Route;
  /** When true, enforces configured account-pool / enabled-route Reserve Floor even on direct selections. */
  enforceReserveFloor?: boolean;
};
const NATIVE_TOOL_HARNESSES = new Set<Connection['kind']>(['codex', 'claude', 'opencode', 'antigravity']);

/**
 * Determines whether a stored model can safely execute TideHand-controlled tools.
 * Built-in tool-bridged harnesses, known cloud API presets on Pi (e.g. DeepSeek,
 * OpenAI, OpenRouter), and tool-capable ACP plugins are natively eligible even for
 * pre-upgrade catalog records where `model.tools` defaulted to false.
 */
export function modelSupportsTools(connection: Connection | undefined, model: Model | undefined): boolean {
  if (!connection || !model?.available) return false;
  if (model.tools) return true;
  if (connection.presetId === 'magpie' && model.source === 'catalog' && model.opaqueRoute) return false;
  if (NATIVE_TOOL_HARNESSES.has(connection.kind)) return true;
  if (isToolCapablePiConnection(connection)) return true;
  if (connection.kind === 'acp-plugin' && connection.pluginCapabilities?.tools === true) return true;
  return false;
}

/**
 * Resolves effective vision capability for a model using user override -> stored catalog
 * flag -> bundled metadata catalog fallback, preserving `undefined` for custom gateways.
 */
export function resolveEffectiveModelVisionSupport(
  model: Model | undefined,
  connection?: Connection,
  dataRoot?: string,
): boolean | undefined {
  if (!model) return undefined;
  if (typeof model.overrides?.images === 'boolean') return model.overrides.images;
  if (typeof model.images === 'boolean') return model.images;
  if (!connection) return undefined;
  const meta = resolveModelMetadata({
    modelId: model.modelId,
    presetId: connection.presetId,
    baseUrl: connection.baseUrl,
    modelKey: model.modelKey,
    dataRoot,
  });
  return meta?.images;
}

/**
 * Returns true only when a model explicitly declares `images === false` (via user override,
 * stored metadata, or bundled catalog metadata), preserving `undefined` for custom gateways
 * whose vision support is unknown.
 */
export function modelExplicitlyRejectsImages(
  model: Model | undefined,
  connection?: Connection,
  dataRoot?: string,
): boolean {
  return resolveEffectiveModelVisionSupport(model, connection, dataRoot) === false;
}

export function destination(connection: Connection): string {
  return connection.id + ':' + connection.identityEpoch;
}

export function canonicalModelFamily(candidate: Pick<Candidate, 'modelId' | 'modelKey' | 'model'>): string | undefined {
  const raw = (candidate.model?.modelKey ?? candidate.modelKey ?? candidate.model?.modelId ?? candidate.modelId)
    ?.trim()
    .toLowerCase();
  if (!raw) return undefined;
  const slash = raw.lastIndexOf('/');
  return slash >= 0 ? raw.slice(slash + 1) : raw;
}

export function candidateIdentity(candidate: Candidate): string {
  return JSON.stringify([
    candidate.connectionId,
    candidate.connection?.identityEpoch,
    candidate.connection?.version,
    candidate.modelId,
  ]);
}

function resolveLegacySuffixedAntigravityModel(
  models: readonly Model[],
  connection: Connection,
  requestedModelId: string,
): { model: Model; effort: string } | undefined {
  if (connection.kind !== 'antigravity') return undefined;
  let best: { model: Model; effort: string } | undefined;
  for (const item of models) {
    if (
      item.connectionId !== connection.id ||
      item.identityEpoch !== connection.identityEpoch ||
      !item.available ||
      item.disabled
    ) {
      continue;
    }
    const prefix = `${item.modelId}-`;
    if (!requestedModelId.startsWith(prefix)) continue;
    const suffix = requestedModelId.slice(prefix.length).toLowerCase();
    if (!suffix) continue;
    const matchedEffort = item.efforts.find((tier) => tier.toLowerCase() === suffix);
    if (!matchedEffort) continue;
    if (!best || item.modelId.length > best.model.modelId.length) {
      best = { model: item, effort: matchedEffort };
    }
  }
  return best;
}

export function resolve(store: Store, selection: ModelSelection, options: ResolveOptions = {}): RouteResult {
  const routes = selection.kind === 'direct' && !options.enforceReserveFloor ? [] : modelRoutes(store);
  if (options.draft && selection.kind !== 'direct') {
    const existing = routes.findIndex((route) => route.id === options.draft?.id);
    if (existing < 0) routes.push(options.draft);
    else routes[existing] = options.draft;
  }
  const route = selection.kind === 'direct' ? undefined : routes.find((item) => item.id === selection.routeId);
  if (
    selection.kind !== 'direct' &&
    (!route || route.kind !== selection.kind || route.removed || (!route.enabled && !route.automatic))
  ) {
    throw new HostError('MODEL_ROUTE_UNAVAILABLE', { id: selection.routeId });
  }
  const now = Date.now();
  const binding = options.preferPrevious ? options.previous?.routing : undefined;
  const priorRoute =
    binding?.id === route?.id && binding?.version === route?.version
      ? routes.find(
          (item) =>
            item.id === binding?.effectiveId &&
            item.version === binding?.effectiveVersion &&
            (item.enabled || item.automatic),
        )
      : undefined;
  const effective = route ? (priorRoute ?? effectiveRoute(route, routes, new Date(now))) : undefined;
  const configs: CandidateConfig[] =
    selection.kind === 'direct'
      ? [{ connectionId: selection.connectionId, modelId: selection.modelId, enabled: true }]
      : (effective?.candidates ?? []);
  const models = store.list<Model>(TABLE.model);
  const oldKey =
    selection.kind === 'providerRoute'
      ? models.find(
          (model) =>
            model.modelKey === selection.modelKey &&
            configs.some((config) => config.connectionId === model.connectionId),
        )
      : undefined;
  const oldConnection = oldKey && store.get<Connection>(TABLE.connection, oldKey.connectionId);
  const modelKey =
    selection.kind === 'providerRoute'
      ? oldConnection && oldKey
        ? catalogIdentity(oldConnection, oldKey)
        : selection.modelKey
      : undefined;
  const cursorId = effective ? JSON.stringify([effective.id, modelKey ?? null]) : undefined;
  const primary = configs.find((config) => config.enabled);
  const strategy = routeStrategy(effective?.strategy) ?? 'order';
  const accountPools = effective?.kind === 'providerRoute' ? routes.filter((row) => row.accountPool) : [];
  const candidates = configs.map((config): Candidate => {
    const connection = store.get<Connection>(TABLE.connection, config.connectionId);
    const exactStored = connection
      ? models.find(
          (item) =>
            item.connectionId === config.connectionId &&
            item.identityEpoch === connection.identityEpoch &&
            (selection.kind === 'providerRoute'
              ? catalogIdentity(connection, item) === modelKey || item.modelKey === selection.modelKey
              : item.modelId === config.modelId),
        )
      : undefined;
    const fallbackModelId =
      selection.kind === 'providerRoute'
        ? (exactStored?.modelId ?? (modelKey ?? selection.modelKey).replace(/^antigravity\//u, ''))
        : config.modelId;
    const legacyFallback =
      connection && fallbackModelId && !exactStored?.available
        ? resolveLegacySuffixedAntigravityModel(models, connection, fallbackModelId)
        : undefined;
    const stored = legacyFallback?.model ?? exactStored;
    const inferredEffort = config.effort ?? legacyFallback?.effort;
    const enriched = stored
      ? enrichStoredModel(stored, connection, options.dataRoot ?? resolveStoreDataRoot(store))
      : undefined;
    const model = enriched ? { ...enriched, ...enriched.overrides } : undefined;
    const quota = connection ? readQuota(store, connection, now) : undefined;
    const candidate: Candidate = {
      connectionId: config.connectionId,
      modelId: model?.modelId ?? config.modelId,
      modelKey: model?.modelKey,
      ...(inferredEffort ? { effort: inferredEffort } : {}),
      connection,
      model,
      quota,
      status: 'ineligible',
      weight: config.weight ?? 1,
      key: JSON.stringify([config.connectionId, config.modelId ?? null]),
    };
    const accountPool = accountPools.find((row) =>
      row.candidates.some((account) => account.connectionId === config.connectionId),
    );
    const accountEnabled =
      !accountPool ||
      (accountPool.enabled &&
        accountPool.candidates.some((account) => account.connectionId === config.connectionId && account.enabled));
    const boundOwned = Boolean(
      options.preferPrevious &&
        options.previous &&
        connection &&
        options.previous.connectionId === connection.id &&
        options.previous.identityEpoch === connection.identityEpoch &&
        model?.modelId === options.previous.modelId,
    );
    if (!connection || connection.removed) candidate.reason = 'MODEL_CONNECTION_MISSING';
    else if (options.revokedConnectionIds?.has(connection.id)) candidate.reason = 'MODEL_ACCESS_REVOKED';
    else if (options.unavailableConnectionIds?.has(connection.id)) candidate.reason = 'HOST_OFFLINE';
    else if (!config.enabled || !connection.enabled || !accountEnabled) candidate.reason = 'MODEL_CONNECTION_DISABLED';
    else if (connection.acceptTasks === false && !boundOwned && selection.kind !== 'direct')
      candidate.reason = 'MODEL_ACCOUNT_PAUSED';
    else if (connection.disconnected) candidate.reason = 'MODEL_AUTH_REQUIRED';
    else if (options.matchConnection && connection.id !== options.matchConnection)
      candidate.reason = 'MODEL_SOURCE_INCOMPATIBLE';
    else if (model?.disabled) candidate.reason = 'MODEL_DISABLED';
    else if (!model?.available || model.identityEpoch !== connection.identityEpoch)
      candidate.reason = 'MODEL_NOT_FOUND';
    else if (connection.authStatus === 'failed') candidate.reason = connection.error ?? 'MODEL_AUTH_FAILED';
    else if (!model.verified && !model.configured) candidate.reason = 'MODEL_UNVERIFIED';
    else if (!route && selection.effort && !model.efforts.includes(selection.effort))
      candidate.reason = 'MODEL_EFFORT_UNAVAILABLE';
    else if (!route && selection.fast && !model.fastTier) candidate.reason = 'MODEL_FAST_UNAVAILABLE';
    else if (
      connection.concurrency &&
      running(store, destination(connection)) - Number(options.reservedDestination === destination(connection)) >=
        connection.concurrency
    )
      candidate.reason = 'MODEL_CONCURRENCY_LIMIT';
    else if (options.tools && !modelSupportsTools(connection, model)) candidate.reason = 'MODEL_TOOLS_UNVERIFIED';
    else if (options.images && modelExplicitlyRejectsImages(model, connection, options.dataRoot))
      candidate.reason = 'MODEL_IMAGES_UNSUPPORTED';
    else {
      let directReserve = 0;
      if (selection.kind === 'direct' && options.enforceReserveFloor) {
        directReserve = accountPool?.reservePercent ?? 0;
        for (const r of routes) {
          if (r.removed || (!r.enabled && !r.automatic) || !r.reservePercent) continue;
          if (r.candidates.some((c) => c.connectionId === config.connectionId && c.enabled)) {
            directReserve = Math.max(directReserve, r.reservePercent);
          }
        }
      }
      const effectiveReserve =
        selection.kind === 'direct'
          ? directReserve
          : Math.max(effective?.reservePercent ?? 0, accountPool?.reservePercent ?? 0);
      const metrics = quotaMetrics(quota, now, candidate.modelId, effectiveReserve);
      if (metrics.blocked) {
        candidate.reason = 'MODEL_QUOTA_EXHAUSTED';
        candidate.retryAt = metrics.retryAt;
      } else if (metrics.spent && !connection.allowCredits) {
        // Check disabled paid credits before the reserve floor so 0%-remaining accounts
        // with allowCredits=false report MODEL_CREDITS_DISABLED instead of blaming reservePercent.
        // Accounts with allowCredits=true still fall through to the reserve floor check below.
        candidate.reason = 'MODEL_CREDITS_DISABLED';
        candidate.retryAt = metrics.retryAt;
      } else if (effectiveReserve > 0 && metrics.belowReserve) {
        candidate.reason = 'MODEL_QUOTA_BELOW_RESERVE';
        candidate.reservePercent = effectiveReserve;
        candidate.retryAt = metrics.reserveRetryAt;
      } else {
        candidate.status = 'eligible';
      }
    }
    return candidate;
  });
  const selectable = candidates.filter((candidate) => candidate.status === 'eligible');
  let available = selectable.filter(
    (candidate) =>
      !options.excluded?.has(candidate.key) &&
      !options.rejectedConnections?.has(candidate.connectionId) &&
      !(
        options.excludedCanonicalModels?.size &&
        canonicalModelFamily(candidate) &&
        options.excludedCanonicalModels.has(canonicalModelFamily(candidate)!)
      ) &&
      (!options.permitted || options.permitted.has(candidateIdentity(candidate))),
  );
  if (effective?.preferImages && (options.images || options.preferImages)) {
    const vision = available.filter(
      (candidate) =>
        resolveEffectiveModelVisionSupport(candidate.model, candidate.connection, options.dataRoot) === true,
    );
    if (vision.length) available = vision;
  }
  if (options.preferredAccount) {
    const account = accountPools.find((item) =>
      item.candidates.some((member) => member.connectionId === options.preferredAccount),
    );
    if (account) {
      const samePool = (candidate: Candidate) =>
        account.candidates.some((member) => member.connectionId === candidate.connectionId);
      const siblings = available.filter(samePool);
      if (!account.autoFallback) available = available.filter((candidate) => !samePool(candidate));
      else if (siblings.length) available = siblings;
    }
  }
  const close = options.preferredKind
    ? available.filter((candidate) => candidate.connection?.kind === options.preferredKind)
    : [];
  const availableForPick = close.length ? close : available;
  const makeMember = (candidate: Candidate): Member => ({
    key: candidate.key,
    weight: candidate.weight,
    quota: candidate.quota,
    modelId: candidate.modelId,
    running: candidate.connection ? running(store, destination(candidate.connection)) : 0,
    cost: candidate.model?.price ? candidate.model.price.input + candidate.model.price.output : undefined,
  });
  const allocation = selectRouteMembers(
    store,
    effective,
    routes,
    availableForPick,
    makeMember,
    modelKey,
    now,
    options.reservations,
  );
  const previous = options.previous;
  const stickyMatch = Boolean(
    previous && (options.preferPrevious || options.stickyPrevious) && (!route || priorRoute || !binding),
  );
  const owned = stickyMatch
    ? (available.find(
        (candidate) =>
          candidate.connection?.id === previous!.connectionId &&
          candidate.connection?.identityEpoch === previous!.identityEpoch &&
          candidate.model?.modelId === previous!.modelId,
      ) ??
      (options.stickyPrevious
        ? available.find(
            (candidate) =>
              candidate.connection?.id === previous!.connectionId &&
              candidate.connection?.identityEpoch === previous!.identityEpoch,
          )
        : undefined))
    : undefined;
  const useFailureDemotion = Boolean(route?.autoFallback && strategy !== 'order' && strategy !== 'rotate');
  const recentFailures = new Set<string>(useFailureDemotion ? getRecentFailedCandidates(store, now) : []);
  if (route?.autoFallback) {
    for (const key of getRefusalCooldownCandidates(store, now)) recentFailures.add(key);
  }
  const choice = route
    ? pickRoute(allocation.members, strategy, routeCursor(store, cursorId, options.reservations), now, {
        ...(owned && !recentFailures.has(owned.key) ? { keepKey: owned.key } : {}),
        ...(recentFailures.size > 0 ? { recentFailures } : {}),
      })
    : undefined;
  const account = choice?.picked ? allocation.accounts.get(choice.picked) : undefined;
  const picked = owned?.key ?? account?.picked ?? choice?.picked ?? (route ? undefined : available[0]?.key);
  const first = candidates.find((candidate) => candidate.key === picked);
  const handoffPolicy: CrossProviderHandoffPolicy = options.handoffPolicy ?? 'ask_on_cross_provider';
  const primaryKey = primary ? JSON.stringify([primary.connectionId, primary.modelId ?? null]) : undefined;
  const primaryCandidate = primaryKey ? candidates.find((candidate) => candidate.key === primaryKey) : undefined;
  const primaryUnavailableOnFreshRoute = Boolean(
    !previous &&
      selection.kind !== 'direct' &&
      options.allowFreshRoute !== false &&
      handoffPolicy !== 'strict_always_ask' &&
      (route?.autoFallback || route?.automatic) &&
      primaryCandidate &&
      primaryCandidate.status === 'ineligible' &&
      (primaryCandidate.reason === 'HOST_OFFLINE' ||
        primaryCandidate.reason === 'MODEL_ACCESS_REVOKED' ||
        primaryCandidate.reason === 'MODEL_CONNECTION_DISABLED' ||
        primaryCandidate.reason === 'MODEL_CONNECTION_MISSING' ||
        primaryCandidate.reason === 'MODEL_AUTH_REQUIRED'),
  );
  const anchor = previous
    ? previous.connectionId + ':' + previous.identityEpoch
    : (options.initialDestination ??
      ((options.allowFreshRoute ||
        primaryUnavailableOnFreshRoute ||
        (strategy !== 'order' && options.allowFreshRoute !== false)) &&
      first?.connection
        ? destination(first.connection)
        : undefined));
  const anchorConnectionId = previous ? previous.connectionId : anchor ? anchor.split(':')[0] : primary?.connectionId;
  const anchorConnection = anchorConnectionId ? store.get<Connection>(TABLE.connection, anchorConnectionId) : undefined;
  if (selection.kind !== 'direct' || previous) {
    for (const candidate of selectable) {
      if (!candidate.connection) continue;
      const target = destination(candidate.connection);
      const crossing = anchor
        ? target !== anchor
        : selection.kind !== 'direct' && primary?.connectionId !== candidate.connectionId;
      if (!crossing || options.approved?.has(target)) continue;
      if (handoffPolicy !== 'strict_always_ask') {
        if (options.explicitSwitch) continue;
        const isSyntheticRoleRoute = route?.id === 'subagent-dispatch' || route?.id === 'auxiliary-dispatch';
        const isOrderFallbackPastPrimary = Boolean(
          strategy === 'order' && !route?.autoFallback && primaryKey && candidate.key !== primaryKey,
        );
        if (
          options.explicitRouteEntrySwitch &&
          !isSyntheticRoleRoute &&
          !route?.automatic &&
          !isOrderFallbackPastPrimary &&
          candidate.key === picked
        ) {
          continue;
        }
        const sameProviderDomain = Boolean(
          anchorConnection && providerDataDomain(anchorConnection) === providerDataDomain(candidate.connection),
        );
        if (sameProviderDomain) continue;
        const routeTrusted = Boolean(
          selection.kind !== 'direct' &&
            route &&
            !route.automatic &&
            !isSyntheticRoleRoute &&
            (handoffPolicy === 'trust_configured_routes' ||
              (route.autoFallback === true && (previous !== undefined || options.allowFreshRoute !== false))),
        );
        if (routeTrusted) {
          continue;
        }
      }
      candidate.status = 'needs_handoff';
      candidate.reason = 'MODEL_HANDOFF_REQUIRED';
    }
  }
  candidates.sort((a, b) => Number(b.key === picked) - Number(a.key === picked));
  return {
    selection,
    route,
    effective,
    candidates,
    autoFallback: route?.autoFallback === true,
    picked,
    cursorId,
    ranking: owned ? 'continuity' : (choice?.ranking ?? 'configured_order'),
    participants: choice?.participants ?? [],
    outerPicked: choice?.picked,
    accountPick: owned ? undefined : account,
  };
}

export const QUOTA_DEFAULT_CACHE_TTL_MS = 5 * 60_000;

export interface StoredQuotaSnapshot {
  quota?: RouteQuota;
  stale: boolean;
  ttlMs: number;
}

export function quotaCacheTtlMs(connection: Pick<Connection, 'kind'>): number {
  return connection.kind === 'antigravity' ? ANTIGRAVITY_QUOTA_CACHE_TTL_MS : QUOTA_DEFAULT_CACHE_TTL_MS;
}

/**
 * Strips legacy synthetic 100%/0% windows persisted by older builds for balance-only
 * DeepSeek API connections so UI and routing never display or score a fake percentage
 * before the next balance refresh populates `balances`.
 */
function sanitizeStoredQuota(
  connection: Pick<Connection, 'presetId'>,
  raw: RouteQuota,
): { quota: RouteQuota; strippedLegacySyntheticWindow: boolean } {
  const preset = (connection.presetId ?? '').toLowerCase();
  const hasBalances = Array.isArray(raw.balances) && raw.balances.length > 0;
  if (preset === 'deepseek' && !hasBalances && Array.isArray(raw.windows) && raw.windows.length > 0) {
    const allLegacySynthetic = raw.windows.every(
      (w) =>
        w.minutes === undefined &&
        w.resetsAt === undefined &&
        !w.label &&
        !w.pool &&
        !(Array.isArray(w.models) && w.models.length > 0) &&
        (w.remaining === 100 || w.remaining === 0),
    );
    if (allLegacySynthetic) {
      return {
        quota: {
          ...raw,
          windows: [],
        },
        strippedLegacySyntheticWindow: true,
      };
    }
  }
  return { quota: raw, strippedLegacySyntheticWindow: false };
}

/**
 * Reads the persisted quota snapshot for UI display without discarding stale entries.
 * Windows whose `resetsAt` has already passed are stripped while preserving `observedAt`
 * and flagging `stale: true` so surfaces can show the last valid reading while refreshing.
 */
export function readQuotaSnapshot(store: Store, connection: Connection, now = Date.now()): StoredQuotaSnapshot {
  const ttlMs = quotaCacheTtlMs(connection);
  if (connection.kind === 'antigravity' && connection.authMode === 'api-key') {
    return { quota: undefined, stale: false, ttlMs };
  }
  const row = store.get(TABLE.quota, destination(connection));
  const storedRaw = row?.quota as RouteQuota | undefined;
  if (!storedRaw) return { quota: undefined, stale: true, ttlMs };
  const { quota: raw, strippedLegacySyntheticWindow } = sanitizeStoredQuota(connection, storedRaw);
  const crossedReset = raw.windows.some(
    (window) => window.resetsAt && raw.observedAt < window.resetsAt && window.resetsAt <= now,
  );
  const expired = now - raw.observedAt > ttlMs;
  const activeWindows = raw.windows.filter((window) => !window.resetsAt || window.resetsAt > now);
  const stillBlocked =
    raw.accountBlocked === true
      ? true
      : activeWindows.length > 0
        ? Boolean(raw.blocked && activeWindows.some((window) => window.remaining <= 0))
        : Boolean(raw.blocked && Array.isArray(raw.balances) && raw.balances.length > 0);
  return {
    quota: {
      ...raw,
      windows: activeWindows,
      blocked: stillBlocked,
    },
    stale: expired || crossedReset || strippedLegacySyntheticWindow,
    ttlMs,
  };
}

export function readQuotaWithMeta(
  store: Store,
  connection: Connection,
  now = Date.now(),
): { quota?: RouteQuota; strippedLegacySyntheticWindow: boolean } {
  if (connection.kind === 'antigravity' && connection.authMode === 'api-key') {
    return { quota: undefined, strippedLegacySyntheticWindow: false };
  }
  const row = store.get(TABLE.quota, destination(connection));
  const storedRaw = row?.quota as RouteQuota | undefined;
  if (!storedRaw) return { quota: undefined, strippedLegacySyntheticWindow: false };
  const { quota, strippedLegacySyntheticWindow } = sanitizeStoredQuota(connection, storedRaw);
  const ttlMs = quotaCacheTtlMs(connection);
  if (now - quota.observedAt <= ttlMs) {
    return { quota, strippedLegacySyntheticWindow };
  }
  const blocked = quota.windows.filter((window) => window.remaining === 0 && window.resetsAt && window.resetsAt > now);
  return {
    quota: blocked.length && !quota.credits ? { ...quota, windows: blocked, blocked: false } : undefined,
    strippedLegacySyntheticWindow,
  };
}

export function readQuota(store: Store, connection: Connection, now = Date.now()): RouteQuota | undefined {
  return readQuotaWithMeta(store, connection, now).quota;
}

export function writeQuota(store: Store, connection: Connection, quota: RouteQuota): void {
  if (connection.kind === 'antigravity' && connection.authMode === 'api-key') return;
  const id = destination(connection);
  const current = store.get<Connection>(TABLE.connection, connection.id);
  const previous = store.get(TABLE.quota, id)?.quota as RouteQuota | undefined;
  if (current?.identityEpoch !== connection.identityEpoch || (previous && previous.observedAt > quota.observedAt))
    return;
  store.put(TABLE.quota, { id, quota });
}

export function candidateSummary(candidate: Candidate): Data {
  return {
    connectionId: candidate.connectionId,
    connectionName: candidate.connection?.name,
    modelId: candidate.modelId,
    modelKey: candidate.modelKey,
    status: candidate.status,
    reason: candidate.reason,
    identityEpoch: candidate.connection?.identityEpoch,
    retryAt: candidate.retryAt,
    ...(candidate.reservePercent !== undefined ? { reservePercent: candidate.reservePercent } : {}),
  };
}
