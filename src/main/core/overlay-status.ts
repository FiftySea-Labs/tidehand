import type { EntityAvatarConfig } from '@tidehand/avatar-kit';
import { resolveLocale, sanitizeLiveActivityCopy, type SupportedLocale } from '@tidehand/i18n';
import { translateForMain } from '@tidehand/i18n/main';
import {
  ACTIVE_RUN_STATUSES,
  extractAttentionPresentation,
  isHighRiskAttentionDetails,
} from '@tidehand/remote-protocol';
import type { Data, HostResponse, Item, Run, Store } from '../../shared/host';
import type {
  OverlayActionableItem,
  OverlayActiveRunSummary,
  OverlayRecentCompletion,
  OverlayRiskLevel,
} from '../../shared/overlay';
import { STORE_TABLES } from '../../shared/store-tables';
import {
  queryActiveRuns,
  queryLatestRunForScope,
  queryPendingAttentionRecords,
  querySwitchOfferRuns,
} from '../storage/indexed-queries';
import {
  clipOverlayText,
  deriveOverlayRunPresentation,
  formatOverlayCompletionDetail,
  type OverlayEntityMetadata,
  type OverlayFormatRun,
  resolveOverlayAttentionPresentation,
  resolveOverlayEntityIdentity,
} from './overlay-status-format';

const DEFAULT_MAX_ACTIVE_RUNS = 6;
const DEFAULT_MAX_ACTIONABLE = 8;

export type StoredAttentionRow = Item & {
  version?: number;
  runId?: string;
  kind?: string;
  status?: string;
  details?: Data;
  createdAt?: number;
  expiresAt?: number;
};

export type StoredRunWithSteps = OverlayFormatRun & {
  progressNote?: string;
};

function resolveRunRoute(run: Run | undefined): string {
  if (!run) return 'inbox';
  if (run.request.trigger === 'group_message' && run.request.target.groupChatId) {
    return run.request.target.groupSessionId
      ? `groups/${run.request.target.groupChatId}/${run.request.target.groupSessionId}`
      : `groups/${run.request.target.groupChatId}`;
  }
  if (run.request.executor.kind === 'flow') {
    return `flows/${run.request.executor.id}/runs/${run.id}`;
  }
  if (run.request.target.sessionId) {
    return `bots/${run.request.executor.id}/${run.request.target.sessionId}`;
  }
  return `bots/${run.request.executor.id}`;
}

export function resolveOverlayAttentionRiskLevel(att: StoredAttentionRow): OverlayRiskLevel {
  const details = att.details && typeof att.details === 'object' ? att.details : undefined;
  if (!details || Object.keys(details).length === 0) {
    return att.kind === 'approval' ? 'high' : 'medium';
  }
  if (details.secretHandoff === true || details.ephemeralPrivacy === true || details.hasSecretQuestion === true) {
    return 'high';
  }
  const pres = extractAttentionPresentation(details);
  const legacyPushCanQuickApprove = (pres as { push?: { canQuickApprove?: boolean } } | undefined)?.push
    ?.canQuickApprove;
  const quickApproveDisallowed =
    att.kind === 'approval' && (pres?.notification?.canQuickApprove === false || legacyPushCanQuickApprove === false);
  if (
    isHighRiskAttentionDetails(details) ||
    pres?.risk?.level === 'high' ||
    pres?.risk?.destructive === true ||
    pres?.capabilities?.requireStrongConfirm === true ||
    quickApproveDisallowed
  ) {
    return 'high';
  }
  if (pres?.risk?.level === 'medium' || pres?.risk?.level === 'low') {
    return pres.risk.level;
  }
  const rawRisk = typeof details.riskLevel === 'string' ? details.riskLevel.toLowerCase() : '';
  if (rawRisk === 'high' || rawRisk === 'critical') return 'high';
  if (rawRisk === 'low') return 'low';
  if (att.kind === 'input' || details.type === 'browser_handoff') return 'medium';
  return 'medium';
}

export interface OverlayStatusProjection {
  activeRunCount?: number;
  activeRunSummaries: OverlayActiveRunSummary[];
  actionableItems: OverlayActionableItem[];
  settledRunsById?: ReadonlyMap<string, OverlayRecentCompletion>;
}

function buildMetadataMaps(records: {
  botNames?: ReadonlyMap<string, string>;
  flowNames?: ReadonlyMap<string, string>;
  bots?: ReadonlyMap<string, OverlayEntityMetadata>;
  flows?: ReadonlyMap<string, OverlayEntityMetadata>;
  groups?: ReadonlyMap<string, OverlayEntityMetadata>;
}): {
  bots: Map<string, OverlayEntityMetadata>;
  flows: Map<string, OverlayEntityMetadata>;
  groups: Map<string, OverlayEntityMetadata>;
} {
  const bots = new Map<string, OverlayEntityMetadata>();
  if (records.bots) {
    for (const [id, meta] of records.bots) bots.set(id, meta);
  }
  if (records.botNames) {
    for (const [id, name] of records.botNames) {
      if (!bots.has(id)) bots.set(id, { id, name });
    }
  }

  const flows = new Map<string, OverlayEntityMetadata>();
  if (records.flows) {
    for (const [id, meta] of records.flows) flows.set(id, meta);
  }
  if (records.flowNames) {
    for (const [id, name] of records.flowNames) {
      if (!flows.has(id)) flows.set(id, { id, name });
    }
  }

  const groups = new Map<string, OverlayEntityMetadata>();
  if (records.groups) {
    for (const [id, meta] of records.groups) groups.set(id, meta);
  }
  return { bots, flows, groups };
}

function resolveRunEntityTarget(run: Run | undefined): { kind: 'bot' | 'flow' | 'group'; id: string } | undefined {
  if (!run) return undefined;
  if (run.request?.trigger === 'group_message' && run.request?.target?.groupChatId) {
    return { kind: 'group', id: run.request.target.groupChatId };
  }
  if (run.request?.executor?.kind === 'flow' && run.request?.executor?.id) {
    return { kind: 'flow', id: run.request.executor.id };
  }
  if (run.request?.executor?.id) {
    return { kind: 'bot', id: run.request.executor.id };
  }
  return undefined;
}

export function projectOverlayAttentionItem(
  att: StoredAttentionRow,
  run?: Run,
  options: {
    locale?: SupportedLocale;
    bots?: ReadonlyMap<string, OverlayEntityMetadata>;
    flows?: ReadonlyMap<string, OverlayEntityMetadata>;
    groups?: ReadonlyMap<string, OverlayEntityMetadata>;
  } = {},
): OverlayActionableItem {
  const locale = options.locale ?? 'en';
  const isBrowserHandoff = att.details?.type === 'browser_handoff';
  const kind = isBrowserHandoff
    ? 'browser_handoff'
    : att.kind === 'approval'
      ? 'attention_approval'
      : 'attention_input';
  const copy = resolveOverlayAttentionPresentation(att, locale);
  const riskLevel = resolveOverlayAttentionRiskLevel(att);
  const executorKind = run?.request?.executor?.kind;
  const executorId = run?.request?.executor?.id;
  const sessionId = run?.request?.target?.sessionId;
  const target = resolveRunEntityTarget(run);
  const entity = target ? resolveOverlayEntityIdentity(target.kind, target.id, options) : undefined;
  return {
    id: `att:${att.id}`,
    kind,
    ...(entity ? { entity } : {}),
    phaseLabel: copy.phaseLabel,
    title: copy.title,
    ...(copy.subtitle ? { subtitle: copy.subtitle } : {}),
    riskLevel,
    ...(executorKind === 'bot' && executorId ? { botId: executorId } : {}),
    ...(executorKind === 'flow' && executorId ? { flowId: executorId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(run ? { runId: run.id } : typeof att.runId === 'string' ? { runId: att.runId } : {}),
    approvalId: att.id,
    ...(typeof att.version === 'number' ? { expectedVersion: att.version } : {}),
    route: resolveRunRoute(run),
  };
}

function resolveOverlayRunScopeKey(run: Pick<StoredRunWithSteps, 'id' | 'request'>): string {
  if (run.request?.trigger === 'group_message' && run.request?.target?.groupChatId) {
    return `group:${run.request.target.groupChatId}:${run.request.target.groupSessionId ?? ''}`;
  }
  if (run.request?.executor?.kind === 'flow') {
    return `flow:${run.request.executor.id}`;
  }
  if (run.request?.executor?.id) {
    return `bot:${run.request.executor.id}:${run.request.target?.sessionId ?? ''}`;
  }
  return `run:${run.id}`;
}

function isDisplayableSwitchOfferRun(
  run: Pick<StoredRunWithSteps, 'status' | 'switchOffer' | 'needsVerification'>,
): boolean {
  return (
    Boolean(run.switchOffer && typeof run.switchOffer === 'object') &&
    !run.needsVerification &&
    (ACTIVE_RUN_STATUSES.has(run.status) ||
      run.status === 'failed' ||
      run.status === 'interrupted' ||
      run.status === 'partial')
  );
}

/**
 * Pure projection builder shared by local SQLite store snapshots and remote-host RPC payloads.
 */
export function projectOverlayStatusFromRecords(
  records: {
    runs: readonly StoredRunWithSteps[];
    attentions: readonly StoredAttentionRow[];
    botNames?: ReadonlyMap<string, string>;
    flowNames?: ReadonlyMap<string, string>;
    bots?: ReadonlyMap<string, OverlayEntityMetadata>;
    flows?: ReadonlyMap<string, OverlayEntityMetadata>;
    groups?: ReadonlyMap<string, OverlayEntityMetadata>;
  },
  options: {
    maxRuns?: number;
    maxActionable?: number;
    nowMs?: number;
    locale?: SupportedLocale;
    settledRunIds?: readonly string[];
  } = {},
): OverlayStatusProjection & { activeRunCount: number } {
  const maxRuns = options.maxRuns ?? DEFAULT_MAX_ACTIVE_RUNS;
  const maxActionable = options.maxActionable ?? DEFAULT_MAX_ACTIONABLE;
  const nowMs = options.nowMs ?? Date.now();
  const locale = options.locale ?? 'en';
  const meta = buildMetadataMaps(records);
  const settledRunIdSet =
    options.settledRunIds && options.settledRunIds.length > 0 ? new Set(options.settledRunIds) : undefined;
  const RECENT_SETTLED_WINDOW_MS = 60_000;

  const runsById = new Map<string, StoredRunWithSteps>();
  const activeRuns: StoredRunWithSteps[] = [];
  const latestRunByScope = new Map<string, StoredRunWithSteps>();
  const settledRunsById = new Map<string, OverlayRecentCompletion>();

  for (const run of records.runs) {
    if (!run || typeof run.id !== 'string') continue;
    runsById.set(run.id, run);
    if (ACTIVE_RUN_STATUSES.has(run.status)) {
      activeRuns.push(run);
    } else if (
      run.status === 'succeeded' ||
      run.status === 'failed' ||
      run.status === 'interrupted' ||
      run.status === 'partial'
    ) {
      const endedAt =
        typeof run.endedAt === 'number' ? run.endedAt : typeof run.updatedAt === 'number' ? run.updatedAt : nowMs;
      const shouldIncludeReceipt = settledRunIdSet
        ? settledRunIdSet.has(run.id)
        : Math.abs(nowMs - endedAt) <= RECENT_SETTLED_WINDOW_MS;
      if (shouldIncludeReceipt) {
        const target = resolveRunEntityTarget(run);
        if (target) {
          const identity = resolveOverlayEntityIdentity(target.kind, target.id, meta);
          const receiptStatus: 'completed' | 'failed' = run.status === 'succeeded' ? 'completed' : 'failed';
          const stepTotal = target.kind === 'flow' ? meta.flows.get(target.id)?.stepCount : undefined;
          settledRunsById.set(run.id, {
            runId: run.id,
            status: receiptStatus,
            identity,
            detail: formatOverlayCompletionDetail(receiptStatus, locale, {
              isFlow: target.kind === 'flow',
              stepTotal,
            }),
            route: resolveRunRoute(run),
            endedAt,
          });
        }
      }
    }
    const scopeKey = resolveOverlayRunScopeKey(run);
    const prev = latestRunByScope.get(scopeKey);
    const prevTs = prev ? (prev.createdAt ?? prev.startedAt ?? 0) : -1;
    const curTs = run.createdAt ?? run.startedAt ?? 0;
    if (!prev || curTs >= prevTs) {
      latestRunByScope.set(scopeKey, run);
    }
  }
  activeRuns.sort((a, b) => (b.startedAt ?? b.createdAt ?? 0) - (a.startedAt ?? a.createdAt ?? 0));

  const activeRunSummaries: OverlayActiveRunSummary[] = activeRuns.slice(0, maxRuns).map((run) => {
    const isGroup = run.request?.trigger === 'group_message' && Boolean(run.request?.target?.groupChatId);
    const kind: 'bot' | 'flow' | 'group' = isGroup ? 'group' : run.request?.executor?.kind === 'flow' ? 'flow' : 'bot';
    const executorId = isGroup ? (run.request?.target?.groupChatId ?? run.id) : (run.request?.executor?.id ?? run.id);
    const identity = resolveOverlayEntityIdentity(kind, executorId, meta);
    const flowMeta = kind === 'flow' ? meta.flows.get(executorId) : undefined;
    const presentation = deriveOverlayRunPresentation(run, {
      flowStepTotal: flowMeta?.stepCount,
      flowStepTitles: flowMeta?.stepTitles,
      locale,
    });
    const sessionId = isGroup ? run.request?.target?.groupSessionId : run.request?.target?.sessionId;
    const route = resolveRunRoute(run);
    return {
      runId: run.id,
      executorKind: kind,
      executorId,
      executorName: identity.name,
      identity,
      ...(sessionId ? { sessionId } : {}),
      route,
      stepSummary: presentation.detail,
      phase: presentation.phase,
      phaseLabel: presentation.phaseLabel,
      detail: presentation.detail,
      progressMode: presentation.progressMode,
      stepCompleted: presentation.stepCompleted,
      stepTotal: presentation.stepTotal,
      startedAt: run.startedAt ?? run.createdAt ?? nowMs,
    };
  });

  const actionableItems: OverlayActionableItem[] = [];
  const pendingAttentions = records.attentions
    .filter((att) => att && att.status === 'pending' && (att.expiresAt === undefined || att.expiresAt > nowMs))
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));

  for (const att of pendingAttentions) {
    if (actionableItems.length >= maxActionable) break;
    const run = typeof att.runId === 'string' ? runsById.get(att.runId) : undefined;
    actionableItems.push(projectOverlayAttentionItem(att, run, { locale, ...meta }));
  }

  const switchOfferRuns = [...latestRunByScope.values()]
    .filter((run) => isDisplayableSwitchOfferRun(run))
    .sort((a, b) => (b.endedAt ?? b.createdAt ?? 0) - (a.endedAt ?? a.createdAt ?? 0));

  for (const run of switchOfferRuns) {
    if (actionableItems.length >= maxActionable) break;
    const offer = run.switchOffer!;
    const candidateLabel =
      sanitizeLiveActivityCopy(offer.candidate?.modelName ?? '', 40) ||
      sanitizeLiveActivityCopy(offer.candidate?.modelId ?? '', 40) ||
      sanitizeLiveActivityCopy(offer.routeName ?? '', 40);
    const t = translateForMain(locale);
    const title = candidateLabel
      ? t('main.overlay.switchToModel', { model: candidateLabel })
      : t('main.overlay.switchSuggested');
    const subtitle = sanitizeLiveActivityCopy(offer.reason ?? offer.routeName ?? '', 56);
    const executorKind = run.request?.executor?.kind;
    const executorId = run.request?.executor?.id;
    const target = resolveRunEntityTarget(run);
    const entity = target ? resolveOverlayEntityIdentity(target.kind, target.id, meta) : undefined;
    actionableItems.push({
      id: `switch:${run.id}`,
      kind: 'model_switch_offer',
      ...(entity ? { entity } : {}),
      phaseLabel: t('main.overlay.phaseSwitch'),
      title,
      ...(subtitle && subtitle !== title ? { subtitle } : {}),
      riskLevel: 'high',
      ...(executorKind === 'bot' && executorId ? { botId: executorId } : {}),
      ...(executorKind === 'flow' && executorId ? { flowId: executorId } : {}),
      ...(run.request?.target?.sessionId ? { sessionId: run.request.target.sessionId } : {}),
      runId: run.id,
      route: resolveRunRoute(run),
    });
  }

  return { activeRunCount: activeRuns.length, activeRunSummaries, actionableItems, settledRunsById };
}

function readEntityAvatar(rec: Item): { avatar?: EntityAvatarConfig; avatarColor?: string } {
  const avatar =
    rec.avatar && typeof rec.avatar === 'object' && !Array.isArray(rec.avatar)
      ? (rec.avatar as EntityAvatarConfig)
      : undefined;
  const avatarColor = typeof rec.avatarColor === 'string' ? rec.avatarColor : undefined;
  return { ...(avatar ? { avatar } : {}), ...(avatarColor ? { avatarColor } : {}) };
}

function extractFlowStepMetadata(rawSteps: unknown): {
  stepCount?: number;
  stepTitles?: Map<string, string>;
} {
  if (!Array.isArray(rawSteps)) return {};
  const stepTitles = new Map<string, string>();
  for (const step of rawSteps) {
    if (!step || typeof step !== 'object') continue;
    const s = step as Record<string, unknown>;
    const id = typeof s.id === 'string' ? s.id.trim() : '';
    if (!id) continue;
    const label = clipOverlayText(s.title, 44) ?? clipOverlayText(s.name, 44) ?? clipOverlayText(s.instruction, 44);
    if (label) stepTitles.set(id, label);
  }
  return {
    stepCount: rawSteps.length,
    ...(stepTitles.size > 0 ? { stepTitles } : {}),
  };
}

/**
 * Builds lightweight bounded projections for the Top Status Island and Tray
 * directly from indexed SQLite store queries with zero full-table `runs` scans.
 */
export function buildOverlayStatusProjection(
  store: Store,
  options: {
    maxRuns?: number;
    maxActionable?: number;
    nowMs?: number;
    locale?: SupportedLocale;
    settledRunIds?: readonly string[];
  } = {},
): OverlayStatusProjection & { activeRunCount: number } {
  const bots = new Map<string, OverlayEntityMetadata>();
  for (const bot of store.list(STORE_TABLES.bots)) {
    bots.set(bot.id, {
      id: bot.id,
      name: clipOverlayText(bot.name, 32) ?? bot.id,
      ...readEntityAvatar(bot),
    });
  }
  const flows = new Map<string, OverlayEntityMetadata>();
  for (const flow of store.list(STORE_TABLES.flows)) {
    const stepMeta = extractFlowStepMetadata(flow.steps);
    flows.set(flow.id, {
      id: flow.id,
      name: clipOverlayText(flow.name, 32) ?? flow.id,
      ...readEntityAvatar(flow),
      ...stepMeta,
    });
  }
  const groups = new Map<string, OverlayEntityMetadata>();
  for (const group of store.list(STORE_TABLES.group_chats)) {
    const memberBotIds = Array.isArray(group.memberBotIds)
      ? group.memberBotIds.filter((id): id is string => typeof id === 'string')
      : undefined;
    groups.set(group.id, {
      id: group.id,
      name: clipOverlayText(group.name, 32) ?? group.id,
      ...(memberBotIds ? { memberBotIds } : {}),
    });
  }

  const pendingAttentions = queryPendingAttentionRecords<StoredAttentionRow & { status: string; createdAt: number }>(
    store,
  );
  const runsById = new Map<string, StoredRunWithSteps>();
  for (const run of queryActiveRuns(store)) {
    runsById.set(run.id, run as StoredRunWithSteps);
  }
  const seenOfferScopes = new Set<string>();
  for (const candidate of querySwitchOfferRuns(store)) {
    const typed = candidate as StoredRunWithSteps;
    if (!isDisplayableSwitchOfferRun(typed)) continue;
    const scopeKey = resolveOverlayRunScopeKey(typed);
    if (seenOfferScopes.has(scopeKey)) continue;
    seenOfferScopes.add(scopeKey);
    const latest = queryLatestRunForScope(store, candidate);
    if (latest && latest.id !== candidate.id) {
      if (!runsById.has(latest.id)) runsById.set(latest.id, latest as StoredRunWithSteps);
      continue;
    }
    if (!runsById.has(candidate.id)) {
      runsById.set(candidate.id, typed);
    }
  }
  for (const att of pendingAttentions) {
    if (typeof att.runId === 'string' && att.runId && !runsById.has(att.runId)) {
      const linked = store.get<StoredRunWithSteps>(STORE_TABLES.runs, att.runId);
      if (linked) runsById.set(linked.id, linked);
    }
  }
  if (options.settledRunIds) {
    for (const runId of options.settledRunIds) {
      if (runId && !runsById.has(runId)) {
        const settled = store.get<StoredRunWithSteps>(STORE_TABLES.runs, runId);
        if (settled) runsById.set(settled.id, settled);
      }
    }
  }

  const { activeRunCount, activeRunSummaries, actionableItems, settledRunsById } = projectOverlayStatusFromRecords(
    { runs: [...runsById.values()], attentions: pendingAttentions, bots, flows, groups },
    options,
  );
  return { activeRunCount, activeRunSummaries, actionableItems, settledRunsById };
}

export interface OverlayHostStatusSnapshot {
  statusIslandEnabled: boolean;
  statusIslandQuietOnFocusedRoute?: boolean;
  activeHostId: string;
  activeHostName?: string;
  activeRunCount: number;
  activeRunSummaries: OverlayActiveRunSummary[];
  actionableItems: OverlayActionableItem[];
  settledRunsById?: ReadonlyMap<string, OverlayRecentCompletion>;
}

export interface OverlayHostBridgeDeps {
  getHost: () =>
    | {
        store: Store;
        invoke: (action: string, input?: Record<string, unknown>) => Promise<HostResponse>;
        getLanguage?: () => string;
        getBehavior: () => { statusIslandEnabled?: boolean; statusIslandQuietOnFocusedRoute?: boolean };
        getOverlayStatus?: (settledRunIds?: readonly string[]) => {
          activeRunCount: number;
          activeRunSummaries: OverlayActiveRunSummary[];
          actionableItems: OverlayActionableItem[];
          settledRunsById?: ReadonlyMap<string, OverlayRecentCompletion>;
        };
        getTrayStatus: () => {
          activeRunCount: number;
          activeRunSummaries?: OverlayActiveRunSummary[];
          actionableItems?: OverlayActionableItem[];
          settledRunsById?: ReadonlyMap<string, OverlayRecentCompletion>;
        };
      }
    | undefined;
  getHostRouter?: () => { invoke: (action: string, input?: unknown) => Promise<HostResponse> } | undefined;
  getRemoteClients: () =>
    | {
        activeHostId: string;
        getPublicState?: () => { hosts: Array<{ hostId: string; name?: string }> };
      }
    | undefined;
  onRemoteProjectionUpdated?: () => void;
  now?: () => number;
  minRefreshMs?: number;
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (timer: ReturnType<typeof setTimeout>) => void;
}

const REMOTE_OVERLAY_MIN_REFRESH_MS = 400;
const REMOTE_OVERLAY_NAMES_TTL_MS = 15_000;

/**
 * Coordinates host-scoped overlay status projection, remote-host RPC caching,
 * live attention verification, and strict host-pinned `quickDecide` dispatch so
 * local and remote host state/IDs are never mixed.
 */
export function createOverlayHostBridge(deps: OverlayHostBridgeDeps) {
  const now = deps.now ?? (() => Date.now());
  const minRefreshMs = deps.minRefreshMs ?? REMOTE_OVERLAY_MIN_REFRESH_MS;
  const setTimeoutFn = deps.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimeoutFn = deps.clearTimeoutFn ?? ((timer) => clearTimeout(timer));
  let remoteCache:
    | {
        hostId: string;
        fetchedAt: number;
        activeRunCount: number;
        activeRunSummaries: OverlayActiveRunSummary[];
        actionableItems: OverlayActionableItem[];
        settledRunsById?: ReadonlyMap<string, OverlayRecentCompletion>;
      }
    | undefined;
  let remoteMetaCache:
    | {
        hostId: string;
        fetchedAt: number;
        bots: Map<string, OverlayEntityMetadata>;
        flows: Map<string, OverlayEntityMetadata>;
        groups: Map<string, OverlayEntityMetadata>;
      }
    | undefined;
  let inFlight: { hostId: string; token: object; promise: Promise<void> } | undefined;
  let trailingTimer: ReturnType<typeof setTimeout> | undefined;
  let trailingHostId: string | undefined;
  let dirtyWhileInFlight = false;
  let disposed = false;

  function resolveCurrentLocale(): SupportedLocale {
    const raw = deps.getHost()?.getLanguage?.();
    return resolveLocale(raw ?? 'en');
  }

  function clearTrailingTimer(): void {
    if (trailingTimer !== undefined) {
      clearTimeoutFn(trailingTimer);
      trailingTimer = undefined;
    }
    trailingHostId = undefined;
  }

  function scheduleTrailingRefresh(hostId: string, delayMs: number): void {
    if (disposed || hostId === 'local') return;
    if ((deps.getRemoteClients()?.activeHostId ?? 'local') !== hostId) return;
    if (trailingTimer !== undefined) {
      if (trailingHostId === hostId) return;
      clearTrailingTimer();
    }
    trailingHostId = hostId;
    trailingTimer = setTimeoutFn(
      () => {
        trailingTimer = undefined;
        const target = trailingHostId;
        trailingHostId = undefined;
        if (!disposed && target && (deps.getRemoteClients()?.activeHostId ?? 'local') === target) {
          void refreshRemoteStatus(target, false);
        }
      },
      Math.max(0, delayMs),
    );
    if (typeof trailingTimer === 'object' && trailingTimer && 'unref' in trailingTimer) {
      (trailingTimer as NodeJS.Timeout).unref?.();
    }
  }

  function activeHostInfo(): { activeHostId: string; activeHostName?: string } {
    const clients = deps.getRemoteClients();
    const activeHostId = clients?.activeHostId ?? 'local';
    if (activeHostId === 'local') return { activeHostId };
    const entry = clients?.getPublicState?.().hosts.find((h) => h.hostId === activeHostId);
    return {
      activeHostId,
      ...(entry?.name ? { activeHostName: entry.name } : {}),
    };
  }

  async function fetchRemoteMetaIfStale(
    hostId: string,
    router: { invoke: (action: string, input?: unknown) => Promise<HostResponse> },
  ): Promise<{
    bots: Map<string, OverlayEntityMetadata>;
    flows: Map<string, OverlayEntityMetadata>;
    groups: Map<string, OverlayEntityMetadata>;
  }> {
    const ts = now();
    if (
      remoteMetaCache &&
      remoteMetaCache.hostId === hostId &&
      ts - remoteMetaCache.fetchedAt < REMOTE_OVERLAY_NAMES_TTL_MS
    ) {
      return { bots: remoteMetaCache.bots, flows: remoteMetaCache.flows, groups: remoteMetaCache.groups };
    }
    const [botsRes, flowsRes, groupsRes] = await Promise.all([
      router.invoke('bots.list', {}).catch(() => ({ ok: false as const, error: { code: 'RPC_FAILED' } })),
      router.invoke('flows.list', {}).catch(() => ({ ok: false as const, error: { code: 'RPC_FAILED' } })),
      router.invoke('groupChats.list', {}).catch(() => ({ ok: false as const, error: { code: 'RPC_FAILED' } })),
    ]);
    const bots = new Map<string, OverlayEntityMetadata>();
    if (botsRes.ok && Array.isArray(botsRes.value)) {
      for (const b of botsRes.value as Array<Item & { name?: unknown }>) {
        if (typeof b?.id === 'string') {
          bots.set(b.id, {
            id: b.id,
            name: clipOverlayText(b.name, 32) ?? b.id,
            ...readEntityAvatar(b),
          });
        }
      }
    }
    const flows = new Map<string, OverlayEntityMetadata>();
    if (flowsRes.ok && Array.isArray(flowsRes.value)) {
      for (const f of flowsRes.value as Array<Item & { name?: unknown; steps?: unknown }>) {
        if (typeof f?.id === 'string') {
          const stepMeta = extractFlowStepMetadata(f.steps);
          flows.set(f.id, {
            id: f.id,
            name: clipOverlayText(f.name, 32) ?? f.id,
            ...readEntityAvatar(f),
            ...stepMeta,
          });
        }
      }
    }
    const groups = new Map<string, OverlayEntityMetadata>();
    if (groupsRes.ok && Array.isArray(groupsRes.value)) {
      for (const g of groupsRes.value as Array<Item & { name?: unknown; memberBotIds?: unknown }>) {
        if (typeof g?.id === 'string') {
          const memberBotIds = Array.isArray(g.memberBotIds)
            ? g.memberBotIds.filter((id): id is string => typeof id === 'string')
            : undefined;
          groups.set(g.id, {
            id: g.id,
            name: clipOverlayText(g.name, 32) ?? g.id,
            ...(memberBotIds ? { memberBotIds } : {}),
          });
        }
      }
    }
    if ((deps.getRemoteClients()?.activeHostId ?? 'local') === hostId) {
      remoteMetaCache = { hostId, fetchedAt: now(), bots, flows, groups };
    }
    return { bots, flows, groups };
  }

  async function refreshRemoteStatus(hostId: string, force = false): Promise<void> {
    if (disposed || hostId === 'local') return;
    if ((deps.getRemoteClients()?.activeHostId ?? 'local') !== hostId) return;
    const router = deps.getHostRouter?.();
    if (!router) return;

    if (inFlight && inFlight.hostId === hostId) {
      dirtyWhileInFlight = true;
      return inFlight.promise;
    }

    const ts = now();
    if (!force && remoteCache && remoteCache.hostId === hostId && ts - remoteCache.fetchedAt < minRefreshMs) {
      const remainingMs = minRefreshMs - (ts - remoteCache.fetchedAt);
      scheduleTrailingRefresh(hostId, remainingMs);
      return;
    }

    clearTrailingTimer();
    dirtyWhileInFlight = false;

    const token = {};
    const task = (async () => {
      try {
        const [runsRes, attRes, meta] = await Promise.all([
          router.invoke('runs.list', { limit: 30, projection: 'summary' }),
          router.invoke('attention.list', {}),
          fetchRemoteMetaIfStale(hostId, router),
        ]);
        if (disposed || (deps.getRemoteClients()?.activeHostId ?? 'local') !== hostId) return;
        const runs = runsRes.ok && Array.isArray(runsRes.value) ? (runsRes.value as StoredRunWithSteps[]) : [];
        const attentions = attRes.ok && Array.isArray(attRes.value) ? (attRes.value as StoredAttentionRow[]) : [];
        const projected = projectOverlayStatusFromRecords(
          { runs, attentions, bots: meta.bots, flows: meta.flows, groups: meta.groups },
          { nowMs: now(), locale: resolveCurrentLocale() },
        );
        remoteCache = {
          hostId,
          fetchedAt: now(),
          activeRunCount: projected.activeRunCount,
          activeRunSummaries: projected.activeRunSummaries,
          actionableItems: projected.actionableItems,
          settledRunsById: projected.settledRunsById,
        };
        deps.onRemoteProjectionUpdated?.();
      } catch {
        // Keep previous remote projection (or empty remote projection) if RPC is temporarily offline.
      } finally {
        if (inFlight?.token === token) {
          inFlight = undefined;
          if (dirtyWhileInFlight && !disposed && (deps.getRemoteClients()?.activeHostId ?? 'local') === hostId) {
            dirtyWhileInFlight = false;
            void refreshRemoteStatus(hostId, true);
          }
        }
      }
    })();

    inFlight = { hostId, token, promise: task };
    return task;
  }

  function readStatus(settledRunIds?: readonly string[]): OverlayHostStatusSnapshot {
    const host = deps.getHost();
    const { activeHostId, activeHostName } = activeHostInfo();
    const behavior = host?.getBehavior();
    const statusIslandEnabled = behavior?.statusIslandEnabled !== false;
    const statusIslandQuietOnFocusedRoute = behavior?.statusIslandQuietOnFocusedRoute !== false;

    if (activeHostId !== 'local') {
      if (remoteCache && remoteCache.hostId === activeHostId) {
        return {
          statusIslandEnabled,
          statusIslandQuietOnFocusedRoute,
          activeHostId,
          ...(activeHostName ? { activeHostName } : {}),
          activeRunCount: remoteCache.activeRunCount,
          activeRunSummaries: remoteCache.activeRunSummaries,
          actionableItems: remoteCache.actionableItems,
          ...(remoteCache.settledRunsById ? { settledRunsById: remoteCache.settledRunsById } : {}),
        };
      }
      void refreshRemoteStatus(activeHostId, false);
      return {
        statusIslandEnabled,
        statusIslandQuietOnFocusedRoute,
        activeHostId,
        ...(activeHostName ? { activeHostName } : {}),
        activeRunCount: 0,
        activeRunSummaries: [],
        actionableItems: [],
      };
    }

    if (!host) {
      return {
        statusIslandEnabled,
        statusIslandQuietOnFocusedRoute,
        activeHostId,
        activeRunCount: 0,
        activeRunSummaries: [],
        actionableItems: [],
      };
    }

    const overlayStatus = host.getOverlayStatus ? host.getOverlayStatus(settledRunIds) : host.getTrayStatus();
    return {
      statusIslandEnabled,
      statusIslandQuietOnFocusedRoute,
      activeHostId,
      activeRunCount: overlayStatus.activeRunCount,
      activeRunSummaries: overlayStatus.activeRunSummaries ?? [],
      actionableItems: overlayStatus.actionableItems ?? [],
      ...(overlayStatus.settledRunsById ? { settledRunsById: overlayStatus.settledRunsById } : {}),
    };
  }

  async function resolveLiveAttentionItem(
    approvalId: string,
    targetHostId: string,
  ): Promise<OverlayActionableItem | null> {
    const ts = now();
    const locale = resolveCurrentLocale();
    if (targetHostId === 'local') {
      const store = deps.getHost()?.store;
      if (!store) return null;
      const att = store.get(STORE_TABLES.attention_requests, approvalId) as StoredAttentionRow | undefined;
      if (!att || att.status !== 'pending' || (att.expiresAt !== undefined && att.expiresAt <= ts)) {
        return null;
      }
      const run =
        typeof att.runId === 'string' ? (store.get(STORE_TABLES.runs, att.runId) as Run | undefined) : undefined;
      return projectOverlayAttentionItem(att, run, { locale });
    }

    if ((deps.getRemoteClients()?.activeHostId ?? 'local') !== targetHostId) return null;
    const router = deps.getHostRouter?.();
    if (!router) return null;

    const [attRes, runsRes] = await Promise.all([
      router.invoke('attention.list', {}),
      router
        .invoke('runs.list', { limit: 30, projection: 'summary' })
        .catch(() => ({ ok: false as const, error: { code: 'RPC_FAILED' } })),
    ]);
    if ((deps.getRemoteClients()?.activeHostId ?? 'local') !== targetHostId) return null;
    if (!attRes.ok || !Array.isArray(attRes.value)) return null;
    const attentions = attRes.value as StoredAttentionRow[];
    const att = attentions.find(
      (entry) =>
        entry &&
        entry.id === approvalId &&
        entry.status === 'pending' &&
        (entry.expiresAt === undefined || entry.expiresAt > ts),
    );
    if (!att) return null;
    const runs = runsRes.ok && Array.isArray(runsRes.value) ? (runsRes.value as Run[]) : [];
    const run = typeof att.runId === 'string' ? runs.find((r) => r.id === att.runId) : undefined;
    return projectOverlayAttentionItem(att, run, { locale });
  }

  async function invokeForHost(
    targetHostId: string,
    action: string,
    input: Record<string, unknown>,
  ): Promise<HostResponse> {
    if (targetHostId === 'local') {
      const host = deps.getHost();
      if (!host) return { ok: false, error: { code: 'STORAGE_UNAVAILABLE' } };
      return host.invoke(action, input);
    }
    if ((deps.getRemoteClients()?.activeHostId ?? 'local') !== targetHostId) {
      return { ok: false, error: { code: 'HOST_CONTEXT_CHANGED' } };
    }
    const router = deps.getHostRouter?.();
    if (!router) return { ok: false, error: { code: 'REMOTE_HOST_UNAVAILABLE' } };
    const res = await router.invoke(action, input);
    if (
      (action === 'attention.respond' || action === 'attention.cancelRequest' || action === 'runs.cancel') &&
      res.ok
    ) {
      void refreshRemoteStatus(targetHostId, true);
    }
    return res;
  }

  function onHostContextChanged(): void {
    const activeHostId = deps.getRemoteClients()?.activeHostId ?? 'local';
    clearTrailingTimer();
    dirtyWhileInFlight = false;
    if (inFlight && inFlight.hostId !== activeHostId) {
      inFlight = undefined;
    }
    if (remoteCache && remoteCache.hostId !== activeHostId) {
      remoteCache = undefined;
    }
    if (activeHostId !== 'local') {
      void refreshRemoteStatus(activeHostId, true);
    }
  }

  function onSyncRequested(): void {
    if (disposed) return;
    const activeHostId = deps.getRemoteClients()?.activeHostId ?? 'local';
    if (activeHostId !== 'local') {
      void refreshRemoteStatus(activeHostId, false);
    }
  }

  function dispose(): void {
    disposed = true;
    clearTrailingTimer();
    dirtyWhileInFlight = false;
    inFlight = undefined;
  }

  return {
    readStatus,
    refreshRemoteStatus,
    resolveLiveAttentionItem,
    invokeForHost,
    onHostContextChanged,
    onSyncRequested,
    dispose,
  };
}
