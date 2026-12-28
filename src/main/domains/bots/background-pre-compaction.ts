import type { Item, ModelSelection, Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { queryRunsBySession } from '../../storage/domain-indexed-queries';
import { isLoopbackUrl } from '../../models/magpie';
import { modelRoutes } from '../../models/provider-pools';
import { defaultSelection } from '../../models/settings';
import { isSessionInPrivacyIsolatedProject } from '../../policy/project-privacy';
import { terminal } from '../common';
import {
  inspectSessionContext,
  latestCompaction,
  selectEligibleCompactionMessages,
  type CompactionSummarizer,
  type ContextMessage,
} from '../context';
import type { MemorySnapshot } from '../../context/memory-helpers';
import {
  isNativeOwnedCompactionSession,
  isOwnerPrivateBotSession,
  resolveEffectiveAutoCompactWindow,
} from './auto-compaction-helpers';
import { buildPostCutpointTailDigest, streamSessionHistoryRecords, type YieldFn } from './streaming-history-reader';
import type { Bot, Message, Session } from './types';

const LOCAL_LOOPBACK_PRESETS = new Set(['ollama', 'lmstudio', 'llamacpp', 'vllm', 'magpie']);

function isLoopbackConnection(store: Store, connectionId: string | undefined): boolean {
  if (!connectionId) return false;
  const conn = store.get<Item & { baseUrl?: string; presetId?: string }>(STORE_TABLES.model_connections, connectionId);
  if (!conn) return false;
  if (typeof conn.baseUrl === 'string' && conn.baseUrl.trim()) {
    return isLoopbackUrl(conn.baseUrl.trim());
  }
  const preset = typeof conn.presetId === 'string' ? conn.presetId.trim().toLowerCase() : '';
  return Boolean(preset && LOCAL_LOOPBACK_PRESETS.has(preset));
}

export function isLoopbackModelSelection(store: Store, selection: ModelSelection | undefined): boolean {
  if (!selection) return false;
  if (selection.kind === 'direct') {
    return isLoopbackConnection(store, selection.connectionId);
  }
  if (selection.kind === 'modelRoute' || selection.kind === 'providerRoute') {
    const route = modelRoutes(store).find((r) => r.id === selection.routeId);
    const enabledCandidates = route?.candidates?.filter((c) => c.enabled !== false) ?? [];
    return enabledCandidates.length > 0 && enabledCandidates.every((c) => isLoopbackConnection(store, c.connectionId));
  }
  return false;
}

export const BACKGROUND_PRE_COMPACTION_WATERMARK = 0.65;
export const BACKGROUND_PRE_COMPACTION_IDLE_MS = 20_000;
export const MAX_PREPARED_PRE_COMPACTIONS = 32;
export const PREPARED_PRE_COMPACTION_TTL_MS = 4 * 60 * 60 * 1000;

export interface PreparedPreCompactionEntry {
  readonly sessionId: string;
  readonly botId: string;
  readonly cutpointMessageId: string;
  readonly cutpointSeq: number;
  readonly modelScope: string;
  readonly beforeCompactionId?: string;
  readonly beforeHistoryEpoch: number;
  readonly beforeSessionHistoryEpoch: number;
  readonly summary: string;
  readonly createdAt: number;
}

export interface BackgroundPreCompactionDeps {
  store: Store;
  memory: (botId: string) => MemorySnapshot;
  sessionMessages: (botId: string, sessionId: string) => Message[];
  latestSessionReportedTokens: (botId: string, sessionId: string) => number | undefined;
  isSessionCompacting: (sessionId: string) => boolean;
  getCompactionSummarizer?: () => CompactionSummarizer | undefined;
  enabled?: () => boolean;
  now?: () => number;
  idleDelayMs?: number;
  watermark?: number;
  yieldEvery?: number;
  yieldFn?: YieldFn;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

/**
 * Reads the persisted opt-in `backgroundPreCompaction` toggle from desktop behavior settings.
 * Strictly defaults to `false` (opt-in only).
 */
export function isBackgroundPreCompactionEnabled(store: Store): boolean {
  const settings = store.get<Item & { behavior?: { backgroundPreCompaction?: unknown } }>(
    STORE_TABLES.settings,
    'desktop',
  );
  return settings?.behavior?.backgroundPreCompaction === true;
}

/**
 * Resolves the lightweight auxiliary model selection for background pre-compaction,
 * falling back cleanly to the active session/BOT selection when no auxiliary slot is configured.
 * When `requireLoopback` is true (e.g. `privacyIsolated: true` projects), strictly rejects
 * cloud/non-loopback models and returns `undefined` if no loopback model is available.
 */
export function resolvePreCompactionSelection(
  store: Store,
  sessionSelection: ModelSelection | undefined,
  options?: { requireLoopback?: boolean },
): ModelSelection | undefined {
  const requireLoopback = options?.requireLoopback === true;
  const roleDefaults = store.get<Item & { auxiliary?: unknown[] }>(STORE_TABLES.settings, 'role-defaults');
  const rawSlots = Array.isArray(roleDefaults?.auxiliary) ? roleDefaults.auxiliary : [];
  for (const slot of rawSlots) {
    if (slot && typeof slot === 'object' && !Array.isArray(slot)) {
      const candidate = slot as ModelSelection;
      if (candidate.kind === 'direct' || candidate.kind === 'modelRoute' || candidate.kind === 'providerRoute') {
        if (!requireLoopback || isLoopbackModelSelection(store, candidate)) {
          return candidate;
        }
      }
    }
  }
  const fallback = sessionSelection ?? defaultSelection(store, 'bot');
  if (requireLoopback) {
    return isLoopbackModelSelection(store, fallback) ? fallback : undefined;
  }
  return fallback;
}

export function computePreCompactionModelScope(selection: ModelSelection | undefined): string {
  if (!selection) return 'default';
  if (selection.kind === 'direct') return `direct:${selection.connectionId}:${selection.modelId}`;
  if (selection.kind === 'providerRoute') return `providerRoute:${selection.routeId}:${selection.modelKey}`;
  if (selection.kind === 'modelRoute') return `modelRoute:${selection.routeId}`;
  return 'default';
}

function hasPendingAttentionForSession(store: Store, sessionId: string, sessionRunIds: ReadonlySet<string>): boolean {
  const attentions = store.list<Item & { runId?: string; status?: string; details?: { sessionId?: string } }>(
    STORE_TABLES.attention_requests,
  );
  for (const item of attentions) {
    if (item.status !== 'pending' && item.status !== 'waiting') continue;
    if (item.details?.sessionId === sessionId) return true;
    if (typeof item.runId === 'string' && sessionRunIds.has(item.runId)) return true;
  }
  return false;
}

function isSessionBusyOrWaiting(store: Store, sessionId: string, isCompacting: boolean): boolean {
  if (isCompacting) return true;
  const sessionRunIds = new Set<string>();
  for (const run of queryRunsBySession(store, sessionId)) {
    if (run.request.executor.kind !== 'bot') continue;
    sessionRunIds.add(run.id);
    if (!terminal.has(run.status)) return true;
  }
  return hasPendingAttentionForSession(store, sessionId, sessionRunIds);
}

/**
 * Coordinates opt-in silent background pre-compaction when an idle BOT session reaches >= 65%
 * context usage, streaming history incrementally in 256-record chunks and caching the prepared
 * summary for instant consumption by real compaction.
 */
export class BackgroundPreCompactionManager {
  readonly #deps: BackgroundPreCompactionDeps;
  readonly #now: () => number;
  readonly #idleDelayMs: number;
  readonly #watermark: number;
  readonly #setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly #clearTimer: (timer: ReturnType<typeof setTimeout>) => void;
  readonly #timers = new Map<string, { botId: string; timer: ReturnType<typeof setTimeout> }>();
  readonly #inFlight = new Map<string, AbortController>();
  readonly #cache = new Map<string, PreparedPreCompactionEntry>();

  constructor(deps: BackgroundPreCompactionDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => Date.now());
    this.#idleDelayMs = deps.idleDelayMs ?? BACKGROUND_PRE_COMPACTION_IDLE_MS;
    this.#watermark = deps.watermark ?? BACKGROUND_PRE_COMPACTION_WATERMARK;
    this.#setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.#clearTimer = deps.clearTimer ?? ((timer) => clearTimeout(timer));
  }

  #isEnabled(): boolean {
    return this.#deps.enabled ? this.#deps.enabled() : isBackgroundPreCompactionEnabled(this.#deps.store);
  }

  #cancelTimer(sessionId: string): void {
    const entry = this.#timers.get(sessionId);
    if (!entry) return;
    this.#clearTimer(entry.timer);
    this.#timers.delete(sessionId);
  }

  #abortInFlight(sessionId: string): void {
    const controller = this.#inFlight.get(sessionId);
    if (!controller) return;
    controller.abort();
    this.#inFlight.delete(sessionId);
  }

  #putCache(entry: PreparedPreCompactionEntry): void {
    this.#cache.delete(entry.sessionId);
    this.#cache.set(entry.sessionId, entry);
    if (this.#cache.size > MAX_PREPARED_PRE_COMPACTIONS) {
      const oldest = this.#cache.keys().next().value;
      if (oldest !== undefined) this.#cache.delete(oldest);
    }
  }

  /**
   * Called when a new turn begins. Cancels any armed idle timer or in-flight pre-compaction
   * without discarding an already-prepared summary (which real pre-turn compaction can consume).
   */
  beginTurn(sessionId: string): void {
    this.#cancelTimer(sessionId);
    this.#abortInFlight(sessionId);
  }

  /**
   * Arms the 20s idle debounce timer once a BOT session settles.
   */
  sessionIdle(botId: string, sessionId: string): void {
    this.#cancelTimer(sessionId);
    if (!this.#isEnabled()) return;
    const timer = this.#setTimer(() => {
      this.#timers.delete(sessionId);
      void this.prepareNow(botId, sessionId);
    }, this.#idleDelayMs);
    timer.unref?.();
    this.#timers.set(sessionId, { botId, timer });
  }

  invalidateSession(sessionId: string): void {
    this.#cancelTimer(sessionId);
    this.#abortInFlight(sessionId);
    this.#cache.delete(sessionId);
  }

  invalidateBot(botId: string): void {
    for (const [sessionId, entry] of this.#timers) {
      if (entry.botId === botId) this.#cancelTimer(sessionId);
    }
    for (const [sessionId, entry] of this.#cache) {
      if (entry.botId === botId) {
        this.#abortInFlight(sessionId);
        this.#cache.delete(sessionId);
      }
    }
  }

  dispose(): void {
    for (const entry of this.#timers.values()) {
      this.#clearTimer(entry.timer);
    }
    this.#timers.clear();
    for (const controller of this.#inFlight.values()) {
      controller.abort();
    }
    this.#inFlight.clear();
    this.#cache.clear();
  }

  getPrepared(sessionId: string): PreparedPreCompactionEntry | undefined {
    if (!this.#isEnabled()) return undefined;
    const entry = this.#cache.get(sessionId);
    if (!entry) return undefined;
    if (this.#now() - entry.createdAt > PREPARED_PRE_COMPACTION_TTL_MS) {
      this.#cache.delete(sessionId);
      return undefined;
    }
    return entry;
  }

  hasPrepared(
    sessionId: string,
    expected?: {
      botId?: string;
      compactionId?: string;
      historyEpoch?: number;
      sessionHistoryEpoch?: number;
      modelScope?: string;
    },
  ): boolean {
    if (!this.#isEnabled()) return false;
    const entry = this.getPrepared(sessionId);
    if (!entry) return false;
    const session = this.#deps.store.get<Session>(STORE_TABLES.bot_sessions, sessionId);
    const bot = this.#deps.store.get<Bot>(STORE_TABLES.bots, entry.botId);
    if (!session || !bot || session.archived || bot.archived || !isOwnerPrivateBotSession(session)) {
      this.#cache.delete(sessionId);
      return false;
    }
    const sessionSelection = session.modelOverride ?? bot.selection;
    if (isNativeOwnedCompactionSession(this.#deps.store, bot.id, session, sessionSelection)) {
      this.#cache.delete(sessionId);
      return false;
    }
    if (expected?.botId && entry.botId !== expected.botId) return false;
    if (expected && Object.hasOwn(expected, 'compactionId') && entry.beforeCompactionId !== expected.compactionId) {
      return false;
    }
    if (expected?.historyEpoch !== undefined && entry.beforeHistoryEpoch !== expected.historyEpoch) return false;
    if (
      expected?.sessionHistoryEpoch !== undefined &&
      entry.beforeSessionHistoryEpoch !== expected.sessionHistoryEpoch
    ) {
      return false;
    }
    if (expected?.modelScope && entry.modelScope !== expected.modelScope) return false;
    return true;
  }

  /**
   * Executes one background pre-compaction pass for `(botId, sessionId)` if all eligibility
   * conditions hold. Safe to call directly in tests or from the 20s idle timer.
   */
  async prepareNow(botId: string, sessionId: string): Promise<PreparedPreCompactionEntry | undefined> {
    if (!this.#isEnabled()) return undefined;
    if (this.#inFlight.has(sessionId)) return undefined;
    const summarizer = this.#deps.getCompactionSummarizer?.();
    if (!summarizer) return undefined;
    if (isSessionBusyOrWaiting(this.#deps.store, sessionId, this.#deps.isSessionCompacting(sessionId))) {
      return undefined;
    }

    const bot = this.#deps.store.get<Bot>(STORE_TABLES.bots, botId);
    const session = this.#deps.store.get<Session>(STORE_TABLES.bot_sessions, sessionId);
    if (!bot || bot.archived || !session || session.botId !== botId || session.archived) return undefined;

    // Restrict background pre-compaction strictly to Owner private sessions.
    if (!isOwnerPrivateBotSession(session)) {
      this.#cache.delete(sessionId);
      return undefined;
    }

    const sessionSelection = session.modelOverride ?? bot.selection;
    // Skip sessions whose compaction is owned by a native runtime (`claude`/`codex` or warm `pi`)
    // so background pre-compaction never wastes tokens or renders a false "Ready" badge.
    if (isNativeOwnedCompactionSession(this.#deps.store, bot.id, session, sessionSelection)) {
      this.#cache.delete(sessionId);
      return undefined;
    }

    // Privacy Fence 8: for `privacyIsolated: true` projects, NEVER route background pre-compaction
    // to a cloud / non-loopback model.
    const privacyIsolated = isSessionInPrivacyIsolatedProject(this.#deps.store, session);
    const summarizerSelection = resolvePreCompactionSelection(this.#deps.store, sessionSelection, {
      requireLoopback: privacyIsolated,
    });
    if (privacyIsolated && !summarizerSelection) {
      this.#cache.delete(sessionId);
      return undefined;
    }

    const modelScope = computePreCompactionModelScope(sessionSelection);
    const latest = latestCompaction(this.#deps.store, bot.id, session.id);

    const controller = new AbortController();
    this.#inFlight.set(sessionId, controller);
    try {
      const streamed = await streamSessionHistoryRecords({
        store: this.#deps.store,
        botId: bot.id,
        sessionId: session.id,
        afterSeq: latest?.coveredUntilSeq ?? 0,
        yieldEvery: this.#deps.yieldEvery,
        yieldFn: this.#deps.yieldFn,
        signal: controller.signal,
        fallbackMessages: () => this.#deps.sessionMessages(bot.id, session.id),
      });
      if (streamed.aborted || controller.signal.aborted) return undefined;
      if (isSessionBusyOrWaiting(this.#deps.store, sessionId, this.#deps.isSessionCompacting(sessionId))) {
        return undefined;
      }

      const eligible = selectEligibleCompactionMessages(streamed.messages, 2);
      if (eligible.length < 2) return undefined;
      const cutpointMsg = eligible[eligible.length - 1]!;

      // Skip duplicate work if an identical prepared summary is already cached.
      const existing = this.getPrepared(sessionId);
      if (
        existing &&
        existing.cutpointMessageId === cutpointMsg.id &&
        existing.cutpointSeq === cutpointMsg.seq &&
        existing.modelScope === modelScope &&
        existing.beforeCompactionId === latest?.id &&
        existing.beforeHistoryEpoch === bot.historyEpoch &&
        existing.beforeSessionHistoryEpoch === (session.historyEpoch ?? 0)
      ) {
        return existing;
      }

      const remembered = this.#deps.memory(bot.id);
      const reported = this.#deps.latestSessionReportedTokens(bot.id, session.id);
      const breakdown = inspectSessionContext(this.#deps.store, {
        botId: bot.id,
        sessionId: session.id,
        botName: bot.name,
        botRole: bot.role,
        workspacePath: bot.workspacePath,
        selection: sessionSelection,
        memories: remembered.essentialItems ?? remembered.items,
        messages: streamed.messages,
        lastReportedContextTokens: reported,
        planMode: session.planMode === true,
        searchableMemoryCount: remembered.searchableCount ?? 0,
      });
      if (breakdown.windowTokens <= 0) return undefined;
      const effectiveWindow = resolveEffectiveAutoCompactWindow(breakdown.windowTokens, bot.allowExtendedContextWindow);
      if (effectiveWindow <= 0 || breakdown.usedTokens / effectiveWindow < this.#watermark) {
        return undefined;
      }

      const beforeHistoryEpoch = bot.historyEpoch;
      const beforeSessionHistoryEpoch = session.historyEpoch ?? 0;
      const beforeCompactionId = latest?.id;

      const summary = await summarizer({
        botId: bot.id,
        botName: bot.name,
        sessionId: session.id,
        selection: summarizerSelection,
        messages: eligible,
      });
      const trimmed = summary?.trim();
      if (!trimmed || trimmed.length < 24 || controller.signal.aborted || !this.#isEnabled()) {
        return undefined;
      }

      // Re-verify session stability before caching so concurrent rewinds/compactions discard stale work.
      const freshBot = this.#deps.store.get<Bot>(STORE_TABLES.bots, bot.id);
      const freshSession = this.#deps.store.get<Session>(STORE_TABLES.bot_sessions, session.id);
      const latestNow = latestCompaction(this.#deps.store, bot.id, session.id);
      if (
        !freshBot ||
        freshBot.archived ||
        !freshSession ||
        freshSession.archived ||
        !isOwnerPrivateBotSession(freshSession) ||
        freshBot.historyEpoch !== beforeHistoryEpoch ||
        (freshSession.historyEpoch ?? 0) !== beforeSessionHistoryEpoch ||
        latestNow?.id !== beforeCompactionId ||
        isSessionBusyOrWaiting(this.#deps.store, sessionId, this.#deps.isSessionCompacting(sessionId))
      ) {
        return undefined;
      }

      const entry: PreparedPreCompactionEntry = {
        sessionId: session.id,
        botId: bot.id,
        cutpointMessageId: cutpointMsg.id,
        cutpointSeq: cutpointMsg.seq,
        modelScope,
        beforeCompactionId,
        beforeHistoryEpoch,
        beforeSessionHistoryEpoch,
        summary: trimmed,
        createdAt: this.#now(),
      };
      this.#putCache(entry);
      return entry;
    } catch {
      // Background pre-compaction is strictly silent and best-effort.
      return undefined;
    } finally {
      if (this.#inFlight.get(sessionId) === controller) {
        this.#inFlight.delete(sessionId);
      }
    }
  }

  /**
   * Consumes a matching cached pre-compaction summary if still valid for the target
   * eligible messages, appending only a bounded digest for any post-cutpoint tail messages.
   */
  consumePrepared(params: {
    bot: Bot;
    session: Session;
    latestCompactionId?: string;
    selectionUsed?: ModelSelection;
    eligible: readonly ContextMessage[];
    instructions?: string;
  }): { summary: string; entry: PreparedPreCompactionEntry; tailCount: number } | undefined {
    if (!this.#isEnabled()) return undefined;
    if (!isOwnerPrivateBotSession(params.session)) return undefined;
    // Explicit custom user compaction instructions bypass the generic background summary.
    if (params.instructions?.trim()) return undefined;
    const entry = this.getPrepared(params.session.id);
    if (!entry) return undefined;
    const effectiveSelection = params.selectionUsed ?? params.session.modelOverride ?? params.bot.selection;
    if (isNativeOwnedCompactionSession(this.#deps.store, params.bot.id, params.session, effectiveSelection)) {
      this.#cache.delete(params.session.id);
      return undefined;
    }
    const expectedModelScope = computePreCompactionModelScope(effectiveSelection);
    if (
      entry.botId !== params.bot.id ||
      entry.beforeCompactionId !== params.latestCompactionId ||
      entry.beforeHistoryEpoch !== params.bot.historyEpoch ||
      entry.beforeSessionHistoryEpoch !== (params.session.historyEpoch ?? 0) ||
      entry.modelScope !== expectedModelScope
    ) {
      this.#cache.delete(params.session.id);
      return undefined;
    }
    const cutpointMatch = params.eligible.find(
      (msg) => msg.id === entry.cutpointMessageId && msg.seq === entry.cutpointSeq,
    );
    if (!cutpointMatch) {
      this.#cache.delete(params.session.id);
      return undefined;
    }
    const tail = params.eligible.filter((msg) => msg.seq > entry.cutpointSeq);
    const tailDigest = buildPostCutpointTailDigest(tail);
    this.#cache.delete(params.session.id);
    return {
      summary: `${entry.summary}${tailDigest}`,
      entry,
      tailCount: tail.length,
    };
  }
}
