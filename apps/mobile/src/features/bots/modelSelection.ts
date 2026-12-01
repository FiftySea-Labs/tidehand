import type { MobileLanguage } from '../../i18n';
import type { MobileModelCatalog } from './botChatStore';

export type MobileEffortLevel = '' | 'low' | 'medium' | 'high';

export interface ResolvedMobileModelSelection {
  /** Normalized selection key used to match list rows in ModelPickerModal. */
  selectionKey?: string;
  /** Human-readable model or route label. */
  label: string;
  /** Connection or route category label. */
  providerName?: string;
  effort: MobileEffortLevel;
  fast: boolean;
  source: 'bot' | 'workspace' | 'unset';
  /** True when the saved selection references a model/connection that is no longer active. */
  unavailable: boolean;
}

/**
 * Formats token counts compactly using K / M suffixes matching Desktop's ContextGauge.
 */
export function formatCompactTokens(tokens: number | undefined | null): string {
  const n = typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0 ? tokens : 0;
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return `${m >= 10 ? m.toFixed(1) : Number(m.toFixed(2))}M`;
  }
  if (n >= 1_000) {
    const k = n / 1_000;
    return `${k >= 100 ? Math.round(k) : Number(k.toFixed(1))}K`;
  }
  return String(Math.round(n));
}

export function formatEffortLabel(
  effort: MobileEffortLevel,
  language: MobileLanguage,
  short = false,
): string | null {
  if (!effort) return null;
  if (language === 'zh-CN') {
    if (effort === 'low') return short ? '轻' : '轻度';
    if (effort === 'medium') return short ? '中' : '标准';
    return short ? '深' : '深度';
  }
  if (effort === 'low') return short ? 'Low' : 'Low';
  if (effort === 'medium') return short ? 'Med' : 'Medium';
  return short ? 'High' : 'High';
}

function normalizeEffort(value: unknown): MobileEffortLevel {
  return value === 'low' || value === 'medium' || value === 'high' ? value : '';
}

/**
 * Defensively filters a remote model catalog on the mobile client so removed,
 * disconnected, disabled, or hidden connections and models never appear in pickers.
 */
export function filterActiveModelCatalog(catalog: MobileModelCatalog | null): MobileModelCatalog | null {
  if (!catalog) return null;
  const activeConnections = (catalog.connections ?? []).filter(
    (c) => c.enabled !== false && c.removed !== true && c.disconnected !== true,
  );
  const activeConnIds = new Set(activeConnections.map((c) => c.id));
  const activeModels = (catalog.models ?? []).filter(
    (m) =>
      activeConnIds.has(m.connectionId) &&
      m.disabled !== true &&
      m.hidden !== true &&
      m.available !== false,
  );
  const activeRoutes = (catalog.routes ?? []).filter((r) => {
    if (r.enabled === false || r.available === false) return false;
    if (Array.isArray(r.connectionIds) && r.connectionIds.length > 0) {
      return r.connectionIds.some((id) => activeConnIds.has(id));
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
 * Resolves the effective model selection for a BOT by cascading:
 *   BOT explicit selection -> Workspace bot default -> Workspace global default.
 */
export function resolveEffectiveModelSelection(params: {
  botSelection?: Record<string, unknown>;
  catalog: MobileModelCatalog | null;
  language?: MobileLanguage;
}): ResolvedMobileModelSelection {
  const { botSelection, catalog, language = 'en' } = params;
  const hasBotSelection = Boolean(botSelection && typeof botSelection.kind === 'string');
  const workspaceSelection = catalog?.botSelection ?? catalog?.selection;
  const raw = hasBotSelection
    ? botSelection
    : workspaceSelection && typeof workspaceSelection.kind === 'string'
      ? workspaceSelection
      : undefined;
  const source: 'bot' | 'workspace' | 'unset' = hasBotSelection
    ? 'bot'
    : raw
      ? 'workspace'
      : 'unset';

  if (!raw) {
    return {
      label: language === 'zh-CN' ? '未配置模型' : 'No model configured',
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
      (m) => m.connectionId === connectionId && m.id === modelId,
    );
    if (matched) {
      return {
        selectionKey,
        label: matched.label || matched.name || matched.id,
        providerName: connById.get(matched.connectionId)?.name,
        effort,
        fast,
        source,
        unavailable: false,
      };
    }
    return {
      selectionKey,
      label: modelId || (language === 'zh-CN' ? '已失效模型' : 'Unavailable model'),
      providerName: connById.get(connectionId)?.name,
      effort,
      fast,
      source,
      unavailable: Boolean(filtered),
    };
  }

  if (raw.kind === 'providerRoute' || raw.kind === 'modelRoute') {
    const routeId = typeof raw.routeId === 'string' ? raw.routeId : '';
    const selectionKey = routeId ? `route:${routeId}` : undefined;
    const matchedRoute = (filtered?.routes ?? []).find((r) => r.id === routeId);
    const modelKey = typeof raw.modelKey === 'string' ? raw.modelKey : undefined;
    if (matchedRoute) {
      return {
        selectionKey,
        label: modelKey ? `${matchedRoute.name} · ${modelKey.split('/').pop() ?? modelKey}` : matchedRoute.name,
        providerName: language === 'zh-CN' ? '智能路由' : 'Route',
        effort,
        fast,
        source,
        unavailable: false,
      };
    }
    return {
      selectionKey,
      label: modelKey?.split('/').pop() || routeId || (language === 'zh-CN' ? '已失效路由' : 'Unavailable route'),
      providerName: language === 'zh-CN' ? '智能路由' : 'Route',
      effort,
      fast,
      source,
      unavailable: Boolean(filtered),
    };
  }

  return {
    label: language === 'zh-CN' ? '默认模型' : 'Default model',
    effort,
    fast,
    source,
    unavailable: false,
  };
}
