/**
 * Focused remote projection helpers for `models.list`, `models.toggleFavorite`,
 * and `models.recordRecent`, keeping `projector.ts` cohesive and enforcing strict
 * owner/non-owner `pickerPrefs` isolation.
 */

type CanonicalPickerSelection =
  | { kind: 'direct'; connectionId: string; modelId: string }
  | { kind: 'modelRoute'; routeId: string }
  | { kind: 'providerRoute'; routeId: string; modelKey: string };

const MAX_FAVORITES = 40;
const MAX_RECENT = 8;

function safeToken(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max || /[\u0000-\u001f\u007f]/u.test(trimmed)) return undefined;
  return trimmed;
}

function sanitizePickerSelection(entry: unknown): CanonicalPickerSelection | undefined {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
  const obj = entry as Record<string, unknown>;
  if (obj.kind === 'direct') {
    const connectionId = safeToken(obj.connectionId, 128);
    const modelId = safeToken(obj.modelId, 256);
    if (!connectionId || !modelId) return undefined;
    return { kind: 'direct', connectionId, modelId };
  }
  if (obj.kind === 'modelRoute') {
    const routeId = safeToken(obj.routeId, 128);
    if (!routeId) return undefined;
    return { kind: 'modelRoute', routeId };
  }
  if (obj.kind === 'providerRoute') {
    const routeId = safeToken(obj.routeId, 128);
    const modelKey = safeToken(obj.modelKey, 640);
    if (!routeId || !modelKey) return undefined;
    return { kind: 'providerRoute', routeId, modelKey };
  }
  return undefined;
}

function selectionIdentity(sel: CanonicalPickerSelection): string {
  if (sel.kind === 'direct') return `direct:${sel.connectionId}:${sel.modelId}`;
  if (sel.kind === 'modelRoute') return `modelRoute:${sel.routeId}`;
  return `providerRoute:${sel.routeId}:${sel.modelKey}`;
}

function sanitizeSelectionList(
  rawList: unknown,
  max: number,
  predicate?: (sel: CanonicalPickerSelection) => boolean,
): CanonicalPickerSelection[] {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set<string>();
  const out: CanonicalPickerSelection[] = [];
  for (const entry of rawList) {
    const clean = sanitizePickerSelection(entry);
    if (!clean) continue;
    if (predicate && !predicate(clean)) continue;
    const id = selectionIdentity(clean);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(clean);
    if (out.length >= max) break;
  }
  return out;
}

export function projectModelPickerPrefsResult(raw: Record<string, unknown>): {
  favorites: CanonicalPickerSelection[];
  recent: CanonicalPickerSelection[];
} {
  return {
    favorites: sanitizeSelectionList(raw.favorites, MAX_FAVORITES),
    recent: sanitizeSelectionList(raw.recent, MAX_RECENT),
  };
}

export function projectModelsListResult(
  raw: Record<string, unknown>,
  sanitizeGenericValue: (value: unknown) => unknown,
): Record<string, unknown> {
  const rawConnections = Array.isArray(raw.connections) ? raw.connections : [];
  const activeConnectionIds = new Set<string>();
  const sanitizePluginCapabilities = (caps: unknown): Record<string, unknown> | undefined => {
    if (!caps || typeof caps !== 'object' || Array.isArray(caps)) return undefined;
    const obj = caps as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    if (typeof obj.tools === 'boolean') out.tools = obj.tools;
    if (typeof obj.permissionGate === 'boolean') out.permissionGate = obj.permissionGate;
    if (typeof obj.sameTurnSteer === 'boolean') out.sameTurnSteer = obj.sameTurnSteer;
    if (typeof obj.efforts === 'boolean') out.efforts = obj.efforts;
    if (typeof obj.models === 'boolean') out.models = obj.models;
    if (obj.streamingMode === 'token' || obj.streamingMode === 'step-committed') {
      out.streamingMode = obj.streamingMode;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };
  const connections = rawConnections.flatMap((conn) => {
    if (!conn || typeof conn !== 'object') return [];
    const item = conn as Record<string, unknown>;
    if (item.removed === true || item.disconnected === true || item.enabled === false) {
      return [];
    }
    if (typeof item.id === 'string' && item.id) {
      activeConnectionIds.add(item.id);
    }
    const pluginCapabilities = sanitizePluginCapabilities(item.pluginCapabilities);
    return [
      {
        id: item.id,
        name: item.name,
        kind: item.kind,
        presetId: item.presetId,
        protocol: item.protocol,
        providerKey: item.providerKey,
        ...(pluginCapabilities ? { pluginCapabilities } : {}),
        enabled: item.enabled !== false,
        disconnected: item.disconnected === true,
        removed: item.removed === true,
        hasCredential: item.hasCredential === true,
        status: item.status,
        configStatus: item.configStatus,
        authMode: item.authMode,
        authStatus: item.authStatus,
        catalogStatus: item.catalogStatus,
        poolMode: item.poolMode,
        acceptNewTasks: item.acceptNewTasks,
        maxConcurrency: item.maxConcurrency,
        allowPaidOverflow: item.allowPaidOverflow,
        subscription: item.subscription,
        reportsQuota: item.reportsQuota,
        quota: sanitizeGenericValue(item.quota),
      },
    ];
  });

  // Non-owner ACL responses intentionally scrub `connections` to `[]` after filtering models
  // against active host connections, so only require `activeConnectionIds` membership when
  // connections were supplied in the payload.
  const filterByActiveConnection = rawConnections.length > 0;
  const filteredModels = Array.isArray(raw.models)
    ? raw.models.filter((entry) => {
        if (!entry || typeof entry !== 'object') return false;
        const m = entry as Record<string, unknown>;
        if (
          filterByActiveConnection &&
          (typeof m.connectionId !== 'string' || !activeConnectionIds.has(m.connectionId))
        ) {
          return false;
        }
        if (m.disabled === true || m.hidden === true || m.available === false) return false;
        return true;
      })
    : [];
  const filteredRoutes = Array.isArray(raw.routes)
    ? raw.routes.filter((entry) => {
        if (!entry || typeof entry !== 'object') return false;
        const r = entry as Record<string, unknown>;
        if (r.enabled === false || r.available === false) return false;
        if (Array.isArray(r.connectionIds) && r.connectionIds.length > 0) {
          return r.connectionIds.some((id) => typeof id === 'string' && activeConnectionIds.has(id));
        }
        if (Array.isArray(r.targets) && r.targets.length > 0) {
          return r.targets.some((t) => {
            if (!t || typeof t !== 'object') return false;
            const connId = (t as Record<string, unknown>).connectionId;
            return typeof connId === 'string' && activeConnectionIds.has(connId);
          });
        }
        if (Array.isArray(r.candidates) && r.candidates.length > 0) {
          return r.candidates.some((c) => {
            if (!c || typeof c !== 'object') return false;
            const cand = c as Record<string, unknown>;
            return (
              cand.enabled !== false &&
              typeof cand.connectionId === 'string' &&
              activeConnectionIds.has(cand.connectionId)
            );
          });
        }
        return true;
      })
    : [];

  const isActiveSelection = (sel: CanonicalPickerSelection): boolean => {
    if (sel.kind === 'direct') {
      return filteredModels.some((entry) => {
        const m = entry as Record<string, unknown>;
        return m.connectionId === sel.connectionId && (m.id === sel.modelId || m.modelId === sel.modelId);
      });
    }
    const matchedRoute = filteredRoutes.find((entry) => {
      const r = entry as Record<string, unknown>;
      return r.id === sel.routeId && r.removed !== true;
    }) as Record<string, unknown> | undefined;
    if (!matchedRoute) return false;
    if (sel.kind === 'modelRoute') {
      if (matchedRoute.kind === 'providerRoute') return false;
      if (Array.isArray(matchedRoute.candidates) && matchedRoute.candidates.length > 0) {
        return matchedRoute.candidates.some((cand) => {
          if (!cand || typeof cand !== 'object') return false;
          const c = cand as Record<string, unknown>;
          if (c.enabled === false || typeof c.connectionId !== 'string' || !activeConnectionIds.has(c.connectionId)) {
            return false;
          }
          const candModelId = typeof c.modelId === 'string' && c.modelId ? c.modelId : undefined;
          return filteredModels.some((entry) => {
            const m = entry as Record<string, unknown>;
            if (m.connectionId !== c.connectionId) return false;
            return !candModelId || m.id === candModelId || m.modelId === candModelId;
          });
        });
      }
      if (Array.isArray(matchedRoute.connectionIds) && matchedRoute.connectionIds.length > 0) {
        const routeConns = new Set(
          matchedRoute.connectionIds.filter(
            (id): id is string => typeof id === 'string' && activeConnectionIds.has(id),
          ),
        );
        return filteredModels.some((entry) => {
          const m = entry as Record<string, unknown>;
          return typeof m.connectionId === 'string' && routeConns.has(m.connectionId);
        });
      }
      return true;
    }
    if (matchedRoute.kind !== 'providerRoute') return false;

    const routeConnIds = new Set<string>();
    if (Array.isArray(matchedRoute.candidates)) {
      for (const cand of matchedRoute.candidates) {
        if (!cand || typeof cand !== 'object') continue;
        const c = cand as Record<string, unknown>;
        if (c.enabled !== false && typeof c.connectionId === 'string' && activeConnectionIds.has(c.connectionId)) {
          routeConnIds.add(c.connectionId);
        }
      }
    }
    if (routeConnIds.size === 0 && Array.isArray(matchedRoute.connectionIds)) {
      for (const cid of matchedRoute.connectionIds) {
        if (typeof cid === 'string' && activeConnectionIds.has(cid)) routeConnIds.add(cid);
      }
    }
    return filteredModels.some((entry) => {
      const m = entry as Record<string, unknown>;
      return (
        m.modelKey === sel.modelKey &&
        typeof m.connectionId === 'string' &&
        (routeConnIds.size === 0 || routeConnIds.has(m.connectionId))
      );
    });
  };

  const projectedPickerPrefs =
    raw.connectionsScrubbed !== true &&
    raw.pickerPrefs &&
    typeof raw.pickerPrefs === 'object' &&
    !Array.isArray(raw.pickerPrefs)
      ? {
          favorites: sanitizeSelectionList(
            (raw.pickerPrefs as Record<string, unknown>).favorites,
            MAX_FAVORITES,
            isActiveSelection,
          ),
          recent: sanitizeSelectionList(
            (raw.pickerPrefs as Record<string, unknown>).recent,
            MAX_RECENT,
            isActiveSelection,
          ),
        }
      : undefined;

  return {
    connections,
    ...(raw.connectionsScrubbed === true ? { connectionsScrubbed: true } : {}),
    models: sanitizeGenericValue(filteredModels),
    routes: sanitizeGenericValue(filteredRoutes),
    ...(projectedPickerPrefs ? { pickerPrefs: projectedPickerPrefs } : {}),
    selection: sanitizeGenericValue(raw.selection),
    botSelection: sanitizeGenericValue(raw.botSelection),
    botInheritsFlow: raw.botInheritsFlow,
  };
}
