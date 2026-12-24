import { randomUUID } from 'node:crypto';
import { HostError, type Data, type Handlers, type ModelSelection, type Store } from '../../shared/host';
import { routeStrategy } from '../../shared/model-routing';
import { catalogIdentity, modelRoutes, providerIdentity } from './provider-pools';
import { candidateSummary, parseSelection, resolve, TABLE } from './routes';
import { readCrossProviderHandoffPolicy } from './handoff-policy';
import { parseWindows } from './time-rules';
import { asText, checkVersion, record, str, validModelId, type Connection, type Model, type Route } from './types';
import { STORE_TABLES } from '../../shared/store-tables';

export function routeSettings(
  store: Store,
  ports: {
    validateModel(connectionId: string, modelId: string): void;
    defaultSelection(): ModelSelection | undefined;
    impact(id: string): Data[];
  },
): Handlers {
  function editableRoute(input: Data, draft = false): Route {
    const id = input.id == null ? (draft ? 'route-preview' : randomUUID()) : asText(input.id, 128);
    const existing = modelRoutes(store).find((route) => route.id === id && !route.removed);
    if (input.id != null && !existing) throw new HostError('MODEL_ROUTE_UNAVAILABLE');
    checkVersion(existing, input.expectedVersion ?? input.version);
    const kind = input.kind ?? existing?.kind;
    if (kind !== 'modelRoute' && kind !== 'providerRoute') throw new HostError('INVALID_MODEL_ROUTE');
    if (existing && existing.kind !== kind) throw new HostError('INVALID_MODEL_ROUTE');
    const configs = input.candidates ?? existing?.candidates;
    if (!Array.isArray(configs) || configs.length === 0 || configs.length > 50)
      throw new HostError('INVALID_MODEL_ROUTE');
    const seen = new Set<string>();
    const candidates = configs.map((raw) => {
      const value = record(raw);
      const connectionId = asText(value.connectionId, 128);
      const existingConnection = store.get<Connection>(TABLE.connection, connectionId);
      if (
        !existing?.candidates.some((candidate) => candidate.connectionId === connectionId) &&
        (!existingConnection || existingConnection.removed)
      )
        throw new HostError('MODEL_CONNECTION_MISSING');
      const candidateId = kind === 'modelRoute' ? validModelId(value.modelId) : undefined;
      const retained = existing?.candidates.some(
        (candidate) => candidate.connectionId === connectionId && candidate.modelId === candidateId,
      );
      if (candidateId && !retained) ports.validateModel(connectionId, candidateId);
      const id = candidateId;
      const identity = JSON.stringify([connectionId, id]);
      if (seen.has(identity)) throw new HostError('MODEL_DUPLICATE_CANDIDATE');
      seen.add(identity);
      const weight = value.weight ?? 1;
      if (typeof weight !== 'number' || !Number.isInteger(weight) || weight < 1 || weight > 1000) {
        throw new HostError('MODEL_ROUTE_WEIGHT_INVALID');
      }
      const effort =
        value.effort === null || value.effort === undefined || value.effort === ''
          ? undefined
          : asText(value.effort, 64);
      return { connectionId, modelId: id, enabled: value.enabled !== false, weight, ...(effort ? { effort } : {}) };
    });
    if (existing?.automatic) {
      const all = new Set(existing.candidates.map((candidate) => candidate.connectionId));
      if (candidates.length !== all.size || candidates.some((candidate) => !all.has(candidate.connectionId))) {
        throw new HostError('MODEL_VERSION_CONFLICT');
      }
    }
    const strategy = routeStrategy(input.strategy ?? existing?.strategy ?? 'expiring');
    if (!strategy) throw new HostError('INVALID_MODEL_ROUTE');
    const windows =
      kind === 'modelRoute'
        ? parseWindows(input.windows ?? existing?.windows ?? [], id, modelRoutes(store))
        : undefined;
    const effort =
      input.effort === null ? undefined : input.effort === undefined ? existing?.effort : asText(input.effort, 64);
    let reservePercent: number | undefined;
    if (input.reservePercent === null || input.reservePercent === 0) {
      reservePercent = undefined;
    } else if (input.reservePercent === undefined) {
      reservePercent = existing?.reservePercent;
    } else if (
      typeof input.reservePercent === 'number' &&
      Number.isInteger(input.reservePercent) &&
      input.reservePercent >= 1 &&
      input.reservePercent <= 99
    ) {
      reservePercent = input.reservePercent;
    } else {
      throw new HostError('MODEL_ROUTE_RESERVE_INVALID');
    }
    const sources = new Set(
      candidates.map((candidate) => {
        const connection = store.get<Connection>(TABLE.connection, candidate.connectionId);
        return connection ? providerIdentity(connection) : candidate.connectionId;
      }),
    );
    if (strategy === 'cheapest' && sources.size < 2) throw new HostError('INVALID_MODEL_ROUTE');
    return {
      id,
      version: (existing?.version ?? 0) + 1,
      name: existing?.automatic ? existing.name : asText(input.name ?? existing?.name, 128),
      kind,
      strategy,
      candidates,
      windows,
      effort,
      ...(reservePercent !== undefined ? { reservePercent } : {}),
      automatic: existing?.automatic,
      accountPool: existing?.accountPool,
      preferImages:
        kind === 'modelRoute' &&
        (typeof input.preferImages === 'boolean' ? input.preferImages : existing?.preferImages),
      enabled: typeof input.enabled === 'boolean' ? input.enabled : (existing?.enabled ?? true),
      autoFallback: typeof input.autoFallback === 'boolean' ? input.autoFallback : (existing?.autoFallback ?? true),
    };
  }
  function preview(selection: ModelSelection, options: Parameters<typeof resolve>[2]) {
    const result = resolve(store, selection, {
      ...options,
      handoffPolicy: options?.handoffPolicy ?? readCrossProviderHandoffPolicy(store),
      allowFreshRoute: true,
    });
    return {
      selection: result.selection,
      route: result.route,
      effective: result.effective?.name,
      ranking: result.ranking,
      picked: result.picked,
      candidates: result.candidates.map((candidate) => ({
        ...candidateSummary(candidate),
        key: candidate.key,
        quotaObservedAt: candidate.quota?.observedAt,
      })),
    };
  }
  return {
    'models.setRoleDefault': (input) => {
      const id = 'role-defaults';
      const saved = store.get(TABLE.settings, id);
      if ((saved?.version ?? 0) !== input.expectedVersion) throw new HostError('MODEL_VERSION_CONFLICT');
      const selection = input.selection == null ? null : parseSelection(input.selection);
      if (selection) {
        const result = resolve(store, selection);
        if (
          !result.candidates.some(
            (candidate) =>
              candidate.connection &&
              candidate.model &&
              candidate.connection.kind !== 'acp-plugin' &&
              (input.role !== 'auxiliary' || candidate.model.tools),
          )
        )
          throw new HostError('MODEL_SOURCE_INCOMPATIBLE');
      }
      const next = { ...saved, id, version: (saved?.version ?? 0) + 1 };
      if (input.role === 'subagent') return store.put(TABLE.settings, { ...next, subagent: selection });
      if (input.role !== 'auxiliary' || typeof input.slot !== 'number' || ![0, 1, 2].includes(input.slot)) {
        throw new HostError('INVALID_MODEL_INPUT');
      }
      const slots = Array.from({ length: 3 }, (_, index) =>
        Array.isArray(saved?.auxiliary) ? (saved.auxiliary[index] ?? null) : null,
      );
      slots[input.slot] = selection;
      return store.put(TABLE.settings, { ...next, auxiliary: slots });
    },
    'models.saveRoute': (input) => store.put(TABLE.route, editableRoute(input)),
    'models.previewRouteDraft': (input) => {
      const draft = editableRoute(input, true);
      const first = draft.candidates.find((candidate) => candidate.enabled);
      const inferred =
        first &&
        store
          .list<Model>(TABLE.model)
          .find((model) => model.connectionId === first.connectionId && model.available && !model.disabled);
      const connection = inferred && store.get<Connection>(TABLE.connection, inferred.connectionId);
      const selection: ModelSelection =
        draft.kind === 'modelRoute'
          ? { kind: 'modelRoute', routeId: draft.id }
          : {
              kind: 'providerRoute',
              routeId: draft.id,
              modelKey: str(input.modelKey) ?? (inferred && connection ? catalogIdentity(connection, inferred) : ''),
            };
      return preview(selection, { draft: { ...draft, enabled: true }, images: input.images === true });
    },
    'models.routeInspection': (input) => {
      const id = asText(input.id, 128);
      const route = modelRoutes(store).find((item) => item.id === id);
      if (!route || route.removed) throw new HostError('MODEL_ROUTE_UNAVAILABLE');
      const recent = store
        .list(STORE_TABLES.run_attempts)
        .filter((attempt) => record(attempt.source).routeId === id && attempt.accepted === true)
        .sort(
          (a, b) =>
            Number(store.get(STORE_TABLES.runs, String(b.runId))?.startedAt ?? 0) -
            Number(store.get(STORE_TABLES.runs, String(a.runId))?.startedAt ?? 0),
        )
        .slice(0, 5)
        .map((attempt) => {
          const { connectionName, modelId, routingReason, fallbackReason } = record(attempt.source);
          return { runId: attempt.runId, connectionName, modelId, routingReason, fallbackReason };
        });
      return { affected: ports.impact(id), recent };
    },
    'models.removeRoute': (input) => {
      const id = asText(input.id, 128);
      const route = modelRoutes(store).find((item) => item.id === id && !item.removed);
      if (!route || route.automatic) throw new HostError('MODEL_ROUTE_UNAVAILABLE');
      checkVersion(route, input.expectedVersion);
      const affected = ports.impact(id);
      store.put(TABLE.route, { ...route, enabled: false, removed: true, version: route.version + 1 });
      return { affected };
    },
    'models.setRouteEnabled': (input) => {
      const id = asText(input.id ?? input.routeId, 128);
      const route = modelRoutes(store).find((item) => item.id === id && !item.removed);
      if (!route) throw new HostError('MODEL_ROUTE_UNAVAILABLE');
      checkVersion(route, input.expectedVersion ?? input.version);
      if (typeof input.enabled !== 'boolean') throw new HostError('INVALID_MODEL_INPUT');
      return {
        ...store.put<Route>(TABLE.route, { ...route, version: route.version + 1, enabled: input.enabled }),
        affected: ports.impact(id),
      };
    },
    'models.preview': (input) => {
      const raw = input.selection ?? (str(input.kind) ? input : ports.defaultSelection());
      if (!raw) throw new HostError('MODEL_SELECTION_REQUIRED');
      return preview(parseSelection(raw), { tools: input.tools === true, images: input.images === true });
    },
  };
}
