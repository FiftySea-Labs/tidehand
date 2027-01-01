/**
 * Pure domain model for the redesigned Mobile Model Picker.
 *
 * Aligns Mobile's catalog presentation with Desktop `ModelPicker.tsx`:
 * - Resolves and deduplicates `direct`, `modelRoute`, and auto-merged `providerRoute` choices
 * - Folds connections already covered by automatic `providerRoute` pools to prevent duplicate rows
 * - Resolves synced `favorites` and `recent` lists across all three selection kinds
 * - Drives Favorites-first default tab selection, source filter pills, and multi-token search
 *   with favorites-boosted ranking
 *
 * Zero React Native imports so every rule executes directly under Node unit tests.
 */

import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileModelCatalog, MobileModelPickerPrefs } from './botChatTypes';
import { filterActiveModelCatalog } from './modelSelection';

export type CanonicalMobileModelSelection =
  | { kind: 'direct'; connectionId: string; modelId: string }
  | { kind: 'modelRoute'; routeId: string }
  | { kind: 'providerRoute'; routeId: string; modelKey: string };

export interface MobileModelPickerChoice {
  /** Canonical identity key (`direct:...`, `modelRoute:...`, `providerRoute:...`). */
  identity: string;
  /** Selection key matching `resolveEffectiveModelSelection().selectionKey`. */
  selectionKey: string;
  /** Clean base selection payload passed to `resolvePickerRowSelectionPayload`. */
  selection: CanonicalMobileModelSelection;
  /** Primary display title. */
  label: string;
  /** Source/provider group label (connection name, merged pool name, or localized "Route"). */
  sourceName?: string;
  /** Extra disambiguation detail (e.g., supplier, modelId when distinct, ACP/step-committed tags, route count). */
  detail?: string;
  /** Lowest remaining quota percentage (0..100) across matching active windows, when available. */
  quotaRemainingPercent?: number;
  /** Normalized searchable text fields used for multi-token search. */
  searchTokensText: string;
  /** True when the entry is starred in the effective favorites list. */
  isFavorite: boolean;
}

export type MobileModelPickerTabKind = 'favorites' | 'recent' | 'all' | 'routes' | 'provider' | 'connection';

export interface MobileModelPickerTab {
  key: string;
  kind: MobileModelPickerTabKind;
  label: string;
  count?: number;
}

export type MobileModelPickerListRow =
  | { key: string; kind: 'header'; title: string }
  | { key: string; kind: 'choice'; choice: MobileModelPickerChoice; mixedView: boolean };

export interface MobileModelPickerCatalogModel {
  isScrubbed: boolean;
  totalSelectableCount: number;
  favoriteChoices: MobileModelPickerChoice[];
  recentChoices: MobileModelPickerChoice[];
  routeChoices: MobileModelPickerChoice[];
  sourceSections: Array<{
    key: string;
    kind: 'provider' | 'connection' | 'available';
    title: string;
    choices: MobileModelPickerChoice[];
  }>;
  allChoicesByIdentity: ReadonlyMap<string, MobileModelPickerChoice>;
  favoriteIdentitySet: ReadonlySet<string>;
}

const ROUTING_GROUP_SUPPLIER = 'Routing Group';

function safeString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return undefined;
  return trimmed;
}

/**
 * Strips `effort`/`fast` and unknown fields from a raw selection payload to produce a
 * canonical model identity suitable for favorite/recent matching and storage.
 */
export function toCanonicalPickerSelection(raw: unknown): CanonicalMobileModelSelection | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.kind === 'direct') {
    const connectionId = safeString(obj.connectionId, 128);
    const modelId = safeString(obj.modelId, 256);
    if (!connectionId || !modelId) return undefined;
    return { kind: 'direct', connectionId, modelId };
  }
  if (obj.kind === 'modelRoute') {
    const routeId = safeString(obj.routeId, 128);
    if (!routeId) return undefined;
    return { kind: 'modelRoute', routeId };
  }
  if (obj.kind === 'providerRoute') {
    const routeId = safeString(obj.routeId, 128);
    const modelKey = safeString(obj.modelKey, 640);
    if (!routeId || !modelKey) return undefined;
    return { kind: 'providerRoute', routeId, modelKey };
  }
  return undefined;
}

export function getPickerSelectionIdentity(raw: unknown): string {
  const clean = toCanonicalPickerSelection(raw);
  if (!clean) return '';
  if (clean.kind === 'direct') return `direct:${clean.connectionId}:${clean.modelId}`;
  if (clean.kind === 'modelRoute') return `modelRoute:${clean.routeId}`;
  return `providerRoute:${clean.routeId}:${clean.modelKey}`;
}

export function getPickerSelectionKey(sel: CanonicalMobileModelSelection): string {
  if (sel.kind === 'direct') return `direct:${sel.connectionId}:${sel.modelId}`;
  if (sel.kind === 'modelRoute') return `route:${sel.routeId}`;
  return `providerRoute:${sel.routeId}:${sel.modelKey}`;
}

function normalizeQuotaModelId(raw: string): string {
  let norm = raw.trim().toLowerCase();
  const slash = norm.lastIndexOf('/');
  if (slash >= 0) norm = norm.slice(slash + 1);
  if (norm.startsWith('models/')) norm = norm.slice('models/'.length);
  return norm;
}

type QuotaPoolKind = 'gemini' | 'claude_gpt';

function inferQuotaPoolFromText(raw?: unknown): QuotaPoolKind | undefined {
  if (typeof raw !== 'string') return undefined;
  const lower = raw.trim().toLowerCase();
  if (!lower) return undefined;
  if (lower.includes('gemini')) return 'gemini';
  if (
    lower.includes('claude') ||
    lower.includes('gpt') ||
    lower.includes('openai') ||
    lower.includes('anthropic') ||
    lower.includes('3p') ||
    lower.includes('third-party') ||
    lower.includes('third party')
  ) {
    return 'claude_gpt';
  }
  return undefined;
}

function inferQuotaPoolForModel(modelId?: string): QuotaPoolKind | undefined {
  if (!modelId) return undefined;
  const norm = normalizeQuotaModelId(modelId);
  if (!norm) return undefined;
  if (/(?:^|[/\-_.])gemini(?:$|[/\-_.0-9])/u.test(norm) || norm.startsWith('gemini')) return 'gemini';
  if (
    /(?:^|[/\-_.])(?:claude|gpt|chatgpt|o[134])(?:$|[/\-_.0-9])/u.test(norm) ||
    norm.startsWith('claude') ||
    norm.startsWith('gpt')
  ) {
    return 'claude_gpt';
  }
  return undefined;
}

/**
 * Computes clamped minimum remaining quota percentage (0..100) from a projected connection
 * quota snapshot for a given model, mirroring Desktop's `quotaRemainingPercentForModel`
 * (including multi-pool isolation so Antigravity Gemini/Claude pools never bleed across models).
 */
export function extractConnectionQuotaRemainingPercent(
  quota: unknown,
  modelId?: string,
  now = Date.now(),
): number | undefined {
  if (!quota || typeof quota !== 'object' || Array.isArray(quota)) return undefined;
  const windows = (quota as { windows?: unknown }).windows;
  if (!Array.isArray(windows) || windows.length === 0) return undefined;

  type RawWindow = { remaining?: unknown; resetsAt?: unknown; models?: unknown; pool?: unknown; label?: unknown };
  const parsed = windows.filter((w): w is RawWindow => Boolean(w && typeof w === 'object' && !Array.isArray(w)));
  if (parsed.length === 0) return undefined;

  const normModel = modelId ? normalizeQuotaModelId(modelId) : '';
  const isScoped = (w: RawWindow) =>
    (Array.isArray(w.models) && w.models.length > 0) ||
    (typeof w.pool === 'string' && w.pool.trim().length > 0) ||
    inferQuotaPoolFromText(w.label) !== undefined;

  let scoped = parsed;
  if (normModel) {
    const exact = parsed.filter(
      (w) =>
        Array.isArray(w.models) &&
        w.models.some((entry) => typeof entry === 'string' && normalizeQuotaModelId(entry) === normModel),
    );
    if (exact.length > 0) {
      scoped = [...exact, ...parsed.filter((w) => !isScoped(w))];
    } else {
      const prefix = parsed.filter(
        (w) =>
          Array.isArray(w.models) &&
          w.models.some((entry) => {
            if (typeof entry !== 'string') return false;
            const normEntry = normalizeQuotaModelId(entry);
            return (
              Boolean(normEntry) && (normModel.startsWith(`${normEntry}-`) || normEntry.startsWith(`${normModel}-`))
            );
          }),
      );
      if (prefix.length > 0) {
        scoped = [...prefix, ...parsed.filter((w) => !isScoped(w))];
      } else {
        const candidatePool = inferQuotaPoolForModel(normModel);
        if (candidatePool) {
          scoped = parsed.filter((w) => {
            if (!isScoped(w)) return true;
            if (Array.isArray(w.models) && w.models.length > 0) return false;
            const winPool = w.pool === 'gemini' || w.pool === 'claude_gpt' ? w.pool : inferQuotaPoolFromText(w.label);
            return winPool !== undefined && winPool === candidatePool;
          });
        } else {
          // Unknown model family: only inherit unscoped global windows, never another model's explicit window.
          scoped = parsed.filter((w) => !isScoped(w));
        }
      }
    }
  }

  const active = scoped.filter((w) => {
    if (typeof w.remaining !== 'number' || !Number.isFinite(w.remaining)) return false;
    if (typeof w.resetsAt === 'number' && Number.isFinite(w.resetsAt) && w.resetsAt > 0 && w.resetsAt <= now) {
      return false;
    }
    return true;
  });
  if (active.length === 0) return undefined;
  return Math.min(...active.map((w) => Math.max(0, Math.min(100, Math.round(w.remaining as number)))));
}

function isScrubbedCatalog(catalog: MobileModelCatalog | null): boolean {
  if (!catalog) return false;
  if (catalog.connectionsScrubbed === true) return true;
  return (catalog.connections?.length ?? 0) === 0 && (catalog.models?.length ?? 0) > 0;
}

function formatModelExtraDetail(
  connection: MobileModelCatalog['connections'][number] | undefined,
  model: MobileModelCatalog['models'][number],
  displayLabel: string,
  language: MobileLanguage,
): string | undefined {
  const parts: string[] = [];
  if (model.supplierLabel && model.supplierLabel !== connection?.name) {
    parts.push(
      model.supplierLabel === ROUTING_GROUP_SUPPLIER
        ? tMobile(language, 'mobile.bots.routingGroup')
        : model.supplierLabel,
    );
  }
  const mid = model.modelId || model.id;
  if (mid && mid !== displayLabel) {
    parts.push(mid);
  }
  if (connection?.kind === 'acp-plugin' && !/\bacp\b/iu.test(connection.name ?? '')) {
    parts.push(tMobile(language, 'mobile.bots.acpAgentTag'));
  }
  const streamingMode = connection?.pluginCapabilities?.streamingMode ?? model.streamingMode;
  if (streamingMode === 'step-committed') {
    parts.push(tMobile(language, 'mobile.bots.stepCommittedOutput'));
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

function routeMembers(
  catalog: MobileModelCatalog,
  route: MobileModelCatalog['routes'][number],
  activeConnIds: ReadonlySet<string>,
  modelKey?: string,
): MobileModelCatalog['models'] {
  if (Array.isArray(route.candidates) && route.candidates.length > 0) {
    const out: MobileModelCatalog['models'] = [];
    for (const candidate of route.candidates) {
      if (candidate.enabled === false) continue;
      if (!activeConnIds.has(candidate.connectionId)) continue;
      for (const m of catalog.models) {
        if (m.connectionId !== candidate.connectionId) continue;
        if (route.kind === 'providerRoute') {
          if (!modelKey || m.modelKey === modelKey) out.push(m);
        } else if (!candidate.modelId || m.id === candidate.modelId || m.modelId === candidate.modelId) {
          out.push(m);
        }
      }
    }
    return out;
  }
  if (Array.isArray(route.connectionIds) && route.connectionIds.length > 0) {
    const allowed = new Set(route.connectionIds.filter((id) => activeConnIds.has(id)));
    return catalog.models.filter(
      (m) =>
        typeof m.connectionId === 'string' &&
        allowed.has(m.connectionId) &&
        (route.kind !== 'providerRoute' || !modelKey || m.modelKey === modelKey),
    );
  }
  return [];
}

/**
 * Builds the complete structured Mobile Model Picker catalog from the raw host catalog
 * and effective `pickerPrefs` (host-synced for owners, or local fallback for non-owners/legacy hosts).
 */
export function buildMobileModelPickerCatalog(params: {
  catalog: MobileModelCatalog | null;
  pickerPrefs?: MobileModelPickerPrefs | null;
  language: MobileLanguage;
  now?: number;
}): MobileModelPickerCatalogModel {
  const { language, now = Date.now() } = params;
  const filtered = filterActiveModelCatalog(params.catalog);
  const effectivePrefs = params.pickerPrefs ?? filtered?.pickerPrefs;
  const favoriteIdentitySet = new Set(
    (effectivePrefs?.favorites ?? []).map(getPickerSelectionIdentity).filter(Boolean),
  );

  if (!filtered) {
    return {
      isScrubbed: false,
      totalSelectableCount: 0,
      favoriteChoices: [],
      recentChoices: [],
      routeChoices: [],
      sourceSections: [],
      allChoicesByIdentity: new Map(),
      favoriteIdentitySet,
    };
  }

  const scrubbed = isScrubbedCatalog(filtered);
  const connById = new Map(filtered.connections.map((c) => [c.id, c]));
  const activeConnIds = new Set(filtered.connections.map((c) => c.id));
  const allChoicesByIdentity = new Map<string, MobileModelPickerChoice>();
  const directChoicesByIdentity = new Map<string, MobileModelPickerChoice>();

  const makeDirectChoice = (model: MobileModelCatalog['models'][number]): MobileModelPickerChoice | undefined => {
    const connId = model.connectionId ?? '';
    const mid = model.id || model.modelId || '';
    if (!mid) return undefined;
    // Scrubbed non-owner catalogs with canSelectBotModel include connectionId; read-only display entries omit it.
    if (!connId && scrubbed) return undefined;
    const selection: CanonicalMobileModelSelection = { kind: 'direct', connectionId: connId, modelId: mid };
    const identity = getPickerSelectionIdentity(selection);
    const conn = connId ? connById.get(connId) : undefined;
    const label = model.label || model.name || mid;
    const detail = formatModelExtraDetail(conn, model, label, language);
    const quotaRemainingPercent = conn ? extractConnectionQuotaRemainingPercent(conn.quota, mid, now) : undefined;
    const searchTokensText = [
      label,
      model.name ?? '',
      model.id,
      model.modelId ?? '',
      model.modelKey ?? '',
      conn?.name ?? '',
      model.supplierLabel ?? '',
      detail ?? '',
    ]
      .join(' ')
      .toLocaleLowerCase();
    return {
      identity,
      selectionKey: getPickerSelectionKey(selection),
      selection,
      label,
      sourceName:
        conn?.name ||
        (model.supplierLabel && model.supplierLabel !== ROUTING_GROUP_SUPPLIER ? model.supplierLabel : undefined),
      detail,
      quotaRemainingPercent,
      searchTokensText,
      isFavorite: favoriteIdentitySet.has(identity),
    };
  };

  for (const model of filtered.models) {
    const choice = makeDirectChoice(model);
    if (choice) directChoicesByIdentity.set(choice.identity, choice);
  }

  if (scrubbed) {
    const availableChoices = [...directChoicesByIdentity.values()];
    for (const c of availableChoices) allChoicesByIdentity.set(c.identity, c);
    const resolveFromMap = (rawList: readonly Record<string, unknown>[] | undefined) => {
      const seen = new Set<string>();
      const out: MobileModelPickerChoice[] = [];
      for (const raw of rawList ?? []) {
        const id = getPickerSelectionIdentity(raw);
        if (!id || seen.has(id)) continue;
        const found = allChoicesByIdentity.get(id);
        if (!found) continue;
        seen.add(id);
        out.push(found);
      }
      return out;
    };
    return {
      isScrubbed: true,
      totalSelectableCount: availableChoices.length,
      favoriteChoices: resolveFromMap(effectivePrefs?.favorites),
      recentChoices: resolveFromMap(effectivePrefs?.recent),
      routeChoices: [],
      sourceSections:
        availableChoices.length > 0
          ? [
              {
                key: 'available',
                kind: 'available',
                title: tMobile(language, 'mobile.bots.model'),
                choices: availableChoices,
              },
            ]
          : [],
      allChoicesByIdentity,
      favoriteIdentitySet,
    };
  }

  // 1. User-configured modelRoutes (Smart Routes)
  const routeChoices: MobileModelPickerChoice[] = [];
  const routeLabel = tMobile(language, 'mobile.bots.route');
  for (const route of filtered.routes) {
    if (route.kind === 'providerRoute' || route.removed === true) continue;
    const members = routeMembers(filtered, route, activeConnIds);
    const hasDeclaredTargets =
      (Array.isArray(route.candidates) && route.candidates.length > 0) ||
      (Array.isArray(route.connectionIds) && route.connectionIds.length > 0);
    if (hasDeclaredTargets && members.length === 0) continue;
    const selection: CanonicalMobileModelSelection = { kind: 'modelRoute', routeId: route.id };
    const identity = getPickerSelectionIdentity(selection);
    const candidateCount = Array.isArray(route.candidates)
      ? route.candidates.filter((c) => c.enabled !== false && activeConnIds.has(c.connectionId)).length
      : (route.connectionIds?.filter((id) => activeConnIds.has(id)).length ?? 0);
    const detail =
      candidateCount > 0 ? tMobile(language, 'mobile.bots.routeSourceCount', { count: candidateCount }) : routeLabel;
    const firstModel = members[0];
    const firstConn = firstModel?.connectionId ? connById.get(firstModel.connectionId) : undefined;
    const quotaRemainingPercent = firstConn
      ? extractConnectionQuotaRemainingPercent(firstConn.quota, firstModel?.id, now)
      : undefined;
    const choice: MobileModelPickerChoice = {
      identity,
      selectionKey: getPickerSelectionKey(selection),
      selection,
      label: route.name,
      sourceName: routeLabel,
      detail,
      quotaRemainingPercent,
      searchTokensText: `${route.name} ${route.id} ${routeLabel}`.toLocaleLowerCase(),
      isFavorite: favoriteIdentitySet.has(identity),
    };
    routeChoices.push(choice);
    allChoicesByIdentity.set(identity, choice);
  }

  // 2. Auto-merged providerRoute pools (matching Desktop ModelPicker.tsx)
  const providerPools = filtered.routes.filter(
    (r) =>
      r.kind === 'providerRoute' &&
      r.enabled !== false &&
      r.accountPool !== true &&
      r.removed !== true &&
      routeMembers(filtered, r, activeConnIds).length > 0,
  );
  const foldedConnIds = new Set<string>(
    providerPools
      .filter((r) => r.automatic === true)
      .flatMap((r) => (r.candidates ?? []).filter((c) => c.enabled !== false).map((c) => c.connectionId)),
  );

  const sourceSections: MobileModelPickerCatalogModel['sourceSections'] = [];

  for (const pool of providerPools) {
    const members = routeMembers(filtered, pool, activeConnIds);
    const byModelKey = new Map<string, MobileModelCatalog['models']>();
    for (const m of members) {
      const mk = m.modelKey?.trim();
      if (!mk) continue;
      const bucket = byModelKey.get(mk) ?? [];
      bucket.push(m);
      byModelKey.set(mk, bucket);
    }
    const poolChoices: MobileModelPickerChoice[] = [];
    for (const [modelKey, groupModels] of byModelKey.entries()) {
      const first = groupModels[0];
      if (!first) continue;
      const selection: CanonicalMobileModelSelection = { kind: 'providerRoute', routeId: pool.id, modelKey };
      const identity = getPickerSelectionIdentity(selection);
      const label = first.label || first.name || modelKey.split('/').slice(1).join('/') || modelKey;
      const firstConn = first.connectionId ? connById.get(first.connectionId) : undefined;
      const mid = first.modelId || first.id;
      const detail = mid && mid !== label ? mid : undefined;
      const quotaRemainingPercent = firstConn
        ? extractConnectionQuotaRemainingPercent(firstConn.quota, first.id, now)
        : undefined;
      const searchTokensText = [
        label,
        pool.name,
        modelKey,
        ...groupModels.flatMap((m) => [m.id, m.modelId ?? '', m.name ?? '', m.supplierLabel ?? '']),
      ]
        .join(' ')
        .toLocaleLowerCase();
      const choice: MobileModelPickerChoice = {
        identity,
        selectionKey: getPickerSelectionKey(selection),
        selection,
        label,
        sourceName: pool.name,
        detail,
        quotaRemainingPercent,
        searchTokensText,
        isFavorite: favoriteIdentitySet.has(identity),
      };
      poolChoices.push(choice);
      allChoicesByIdentity.set(identity, choice);
    }
    if (poolChoices.length > 0) {
      sourceSections.push({
        key: `provider:${pool.id}`,
        kind: 'provider',
        title: pool.name,
        choices: poolChoices,
      });
    }
  }

  // 3. Individual active connections not folded into an automatic providerRoute pool
  for (const conn of filtered.connections) {
    if (foldedConnIds.has(conn.id)) continue;
    const connChoices: MobileModelPickerChoice[] = [];
    for (const model of filtered.models) {
      if (model.connectionId !== conn.id) continue;
      const choice = directChoicesByIdentity.get(`direct:${conn.id}:${model.id || model.modelId || ''}`);
      if (!choice) continue;
      connChoices.push(choice);
      allChoicesByIdentity.set(choice.identity, choice);
    }
    if (connChoices.length > 0) {
      sourceSections.push({
        key: `connection:${conn.id}`,
        kind: 'connection',
        title: conn.name,
        choices: connChoices,
      });
    }
  }

  // Resolve favorites and recent entries — including direct selections on folded connections
  // so a user who explicitly starred a specific connection account on Desktop still sees it.
  const resolveSavedList = (rawList: readonly Record<string, unknown>[] | undefined): MobileModelPickerChoice[] => {
    const seen = new Set<string>();
    const out: MobileModelPickerChoice[] = [];
    for (const raw of rawList ?? []) {
      const id = getPickerSelectionIdentity(raw);
      if (!id || seen.has(id)) continue;
      const found = allChoicesByIdentity.get(id) ?? directChoicesByIdentity.get(id);
      if (!found) continue;
      seen.add(id);
      out.push(found);
    }
    return out;
  };

  const favoriteChoices = resolveSavedList(effectivePrefs?.favorites);
  const recentChoices = resolveSavedList(effectivePrefs?.recent);
  const totalSelectableCount = routeChoices.length + sourceSections.reduce((sum, s) => sum + s.choices.length, 0);

  return {
    isScrubbed: false,
    totalSelectableCount,
    favoriteChoices,
    recentChoices,
    routeChoices,
    sourceSections,
    allChoicesByIdentity,
    favoriteIdentitySet,
  };
}

/**
 * Smart default landing tab: opens directly on `favorites` when the user has starred models,
 * otherwise falls back to `all`.
 */
export function resolveInitialPickerTab(favoriteCount: number): string {
  return favoriteCount > 0 ? 'favorites' : 'all';
}

export function buildMobileModelPickerTabs(params: {
  model: MobileModelPickerCatalogModel;
  language: MobileLanguage;
  keepFavoritesTabVisible?: boolean;
}): MobileModelPickerTab[] {
  const { model, language, keepFavoritesTabVisible = false } = params;
  const tabs: MobileModelPickerTab[] = [];

  if (model.favoriteChoices.length > 0 || keepFavoritesTabVisible) {
    tabs.push({
      key: 'favorites',
      kind: 'favorites',
      label: tMobile(language, 'mobile.bots.modelPickerTabFavorites'),
      count: model.favoriteChoices.length,
    });
  }
  if (model.recentChoices.length > 0) {
    tabs.push({
      key: 'recent',
      kind: 'recent',
      label: tMobile(language, 'mobile.bots.modelPickerTabRecent'),
      count: model.recentChoices.length,
    });
  }

  tabs.push({
    key: 'all',
    kind: 'all',
    label: tMobile(language, 'mobile.bots.modelPickerTabAll'),
  });

  if (model.routeChoices.length > 0) {
    tabs.push({
      key: 'routes',
      kind: 'routes',
      label: tMobile(language, 'mobile.bots.route'),
    });
  }

  if (!model.isScrubbed) {
    const showIndividualSources =
      model.sourceSections.length >= 2 || (model.routeChoices.length > 0 && model.sourceSections.length >= 1);
    if (showIndividualSources) {
      for (const sec of model.sourceSections) {
        if (sec.kind === 'available') continue;
        tabs.push({
          key: sec.key,
          kind: sec.kind,
          label: sec.title,
        });
      }
    }
  }

  return tabs;
}

/**
 * Multi-token case-insensitive cross-source search with canonical deduplication
 * and deterministic favorites-first ranking.
 */
export function filterMobileModelPickerSearchRows(
  model: MobileModelPickerCatalogModel,
  searchQuery: string,
): MobileModelPickerListRow[] {
  const tokens = searchQuery.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];

  const firstToken = tokens[0] ?? '';
  const candidates: Array<{ choice: MobileModelPickerChoice; order: number; rank: number }> = [];
  let order = 0;

  for (const choice of model.allChoicesByIdentity.values()) {
    if (!tokens.every((tok) => choice.searchTokensText.includes(tok))) continue;
    const lowerLabel = choice.label.toLocaleLowerCase();
    const favBoost = choice.isFavorite ? 0 : 10;
    const textRank = lowerLabel.startsWith(firstToken) ? 0 : lowerLabel.includes(firstToken) ? 1 : 2;
    candidates.push({ choice, order: order++, rank: favBoost + textRank });
  }

  // Also include starred direct choices on folded connections if they match the query.
  for (const fav of model.favoriteChoices) {
    if (model.allChoicesByIdentity.has(fav.identity)) continue;
    if (!tokens.every((tok) => fav.searchTokensText.includes(tok))) continue;
    const lowerLabel = fav.label.toLocaleLowerCase();
    const textRank = lowerLabel.startsWith(firstToken) ? 0 : lowerLabel.includes(firstToken) ? 1 : 2;
    candidates.push({ choice: fav, order: order++, rank: textRank });
  }

  candidates.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.order - b.order));
  return candidates.map(({ choice }) => ({
    key: `search:${choice.identity}`,
    kind: 'choice',
    choice,
    mixedView: true,
  }));
}

export function buildMobileModelPickerRows(params: {
  model: MobileModelPickerCatalogModel;
  activeTab: string;
  searchQuery: string;
  language: MobileLanguage;
}): MobileModelPickerListRow[] {
  const { model, activeTab, searchQuery, language } = params;
  if (searchQuery.trim().length > 0) {
    return filterMobileModelPickerSearchRows(model, searchQuery);
  }

  if (activeTab === 'favorites') {
    return model.favoriteChoices.map((choice) => ({
      key: `fav:${choice.identity}`,
      kind: 'choice',
      choice,
      mixedView: true,
    }));
  }

  if (activeTab === 'recent') {
    return model.recentChoices.map((choice) => ({
      key: `recent:${choice.identity}`,
      kind: 'choice',
      choice,
      mixedView: true,
    }));
  }

  if (activeTab === 'routes') {
    return model.routeChoices.map((choice) => ({
      key: `route:${choice.identity}`,
      kind: 'choice',
      choice,
      mixedView: false,
    }));
  }

  if (activeTab !== 'all') {
    const section = model.sourceSections.find((sec) => sec.key === activeTab);
    if (section) {
      return section.choices.map((choice) => ({
        key: `${section.key}:${choice.identity}`,
        kind: 'choice',
        choice,
        mixedView: false,
      }));
    }
  }

  // `all` tab: grouped cleanly by Smart Routes -> each Source section, zero duplicates.
  const rows: MobileModelPickerListRow[] = [];
  if (model.routeChoices.length > 0) {
    rows.push({
      key: 'header:routes',
      kind: 'header',
      title: tMobile(language, 'mobile.bots.route'),
    });
    for (const choice of model.routeChoices) {
      rows.push({
        key: `all:${choice.identity}`,
        kind: 'choice',
        choice,
        mixedView: false,
      });
    }
  }
  const showSectionHeaders = !model.isScrubbed && (model.routeChoices.length > 0 || model.sourceSections.length > 1);
  for (const section of model.sourceSections) {
    if (showSectionHeaders) {
      rows.push({
        key: `header:${section.key}`,
        kind: 'header',
        title: section.title,
      });
    }
    for (const choice of section.choices) {
      rows.push({
        key: `all:${choice.identity}`,
        kind: 'choice',
        choice,
        mixedView: false,
      });
    }
  }
  return rows;
}
