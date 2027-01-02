import { STORE_TABLES } from '../../../shared/store-tables';
import { hasActiveRunForSession } from '../../storage/domain-indexed-queries';
import { renderMentionDisplayText } from '@tidehand/composer-kit';
import {
  HostError,
  type Data,
  type Item,
  type ModelSelection,
  type PromptMessage,
  type Run,
  type Store,
} from '../../../shared/host';
import type { MemorySnapshot } from '../../context/memory-helpers';
import { computeBotSessionPromptCacheKey, computeHarnessSessionKey } from '../../context/session-keys';
import { removeSessionWorkspaceDocSnapshots } from '../../context/workspace-instructions-snapshot';
import type { HarnessCompactionOwnership } from '../../models/harness-descriptors';
import { defaultSelection } from '../../models/settings';
import type { NativeMidTurnCompaction } from '../../models/types';
import { CacheExpiryCompactionScheduler } from '../cache-expiry-compaction';
import { OWNER_PRINCIPAL_ID } from '../../remote/acl/types';
import { replayContextFingerprint } from '../common';
import {
  evaluateAutoCompactionGuard,
  reconcileCompactionGuardUsage,
  recordAutoCompactionFailure,
  recordAutoCompactionSuccess,
  resetCompactionGuard,
} from '../compaction-guard';
import {
  extractReportedContextTokens,
  inspectSessionContext,
  latestCompaction,
  persistCompaction,
  resolveContextWindow,
  selectEligibleCompactionMessages,
  type CompactionSummarizer,
  type ContextMessage,
  type NativeCompactionTarget,
  type SessionCompaction,
  type WarmCompactionPrefix,
} from '../context';
import {
  computePostCompactionBaseTokens,
  createLiveWarmPrefixStore,
  EXTENDED_CONTEXT_SOFT_CAP,
  resolveEffectiveAutoCompactWindow,
  resolveSessionCompactionOwnership,
  type LiveWarmPrefixMessage,
  type LiveWarmPrefixSnapshot,
} from './auto-compaction-helpers';
import { BackgroundPreCompactionManager, computePreCompactionModelScope } from './background-pre-compaction';
import { isInteractiveSessionOverrideRun } from './session-model-override';
import { computeBotContextFingerprint, type Bot, type Message, type Session } from './types';

export {
  EXTENDED_CONTEXT_SOFT_CAP,
  resolveEffectiveAutoCompactWindow,
  type LiveWarmPrefixMessage,
  type LiveWarmPrefixSnapshot,
};

export interface BotAutoCompactionDeps {
  store: Store;
  memory: (botId: string) => MemorySnapshot;
  sessionMessages: (botId: string, sessionId: string) => Message[];
  latestSessionReportedTokens: (botId: string, sessionId: string) => number | undefined;
  writeMessage: (session: Session, role: Message['role'], body: string, fields?: Partial<Message>) => Message;
  onPreCompaction?: (botId: string) => void;
  onCompacted?: (sessionId: string) => void;
  onSessionCompacted?: (botId: string, sessionId: string) => void;
  getCompactionSummarizer?: () => CompactionSummarizer | undefined;
}

export function extractAuthoritativeNativeAfterTokens(usage?: Data): number | undefined {
  const value = usage?.contextTokens;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
}

function resolveAutoCompactSelection(params: {
  uncompacted: ContextMessage[];
  preExpiry: boolean;
  reported?: number;
  projectedTokens: number;
  effectiveWindow: number;
  threshold: number;
  runtimeTokens: number;
}): { keepRecent: number; eligible: ContextMessage[]; toolBloatFallback: boolean } {
  const defaultKeepRecent = params.preExpiry ? 0 : 2;
  const defaultEligible = selectEligibleCompactionMessages(params.uncompacted, defaultKeepRecent);
  if (defaultEligible.length >= 2) {
    return { keepRecent: defaultKeepRecent, eligible: defaultEligible, toolBloatFallback: false };
  }
  if (
    !params.preExpiry &&
    typeof params.reported === 'number' &&
    params.projectedTokens >= Math.floor(params.effectiveWindow * params.threshold) &&
    params.runtimeTokens > 0
  ) {
    // Multi-step tool calls can push a 1-3 message session over the auto-compact threshold.
    const allUncompacted = selectEligibleCompactionMessages(params.uncompacted, 0);
    if (allUncompacted.length >= 1) {
      return { keepRecent: 0, eligible: allUncompacted, toolBloatFallback: true };
    }
  }
  return { keepRecent: defaultKeepRecent, eligible: defaultEligible, toolBloatFallback: false };
}

export function createBotAutoCompactor(deps: BotAutoCompactionDeps) {
  const inFlightCompactions = new Map<string, Promise<void>>();
  const preCompactionAborters = new Map<string, { botId: string; controller: AbortController }>();
  const warmPrefixStore = createLiveWarmPrefixStore(deps.store);

  function abortActivePreCompactionOnly(sessionId: string): void {
    const active = preCompactionAborters.get(sessionId);
    if (!active) return;
    preCompactionAborters.delete(sessionId);
    active.controller.abort();
  }

  function abortAllActivePreCompactions(): void {
    for (const entry of preCompactionAborters.values()) entry.controller.abort();
    preCompactionAborters.clear();
  }

  function readSessionPreCompactionScope(botId: string, sessionId: string): string | undefined {
    const bot = deps.store.get<Bot>(STORE_TABLES.bots, botId);
    const session = deps.store.get<Session>(STORE_TABLES.bot_sessions, sessionId);
    if (!bot || !session) return undefined;
    return computePreCompactionModelScope(session.modelOverride ?? bot.selection);
  }

  const backgroundPreCompaction = new BackgroundPreCompactionManager({
    store: deps.store,
    memory: deps.memory,
    sessionMessages: deps.sessionMessages,
    latestSessionReportedTokens: deps.latestSessionReportedTokens,
    isSessionCompacting: (sessionId) => inFlightCompactions.has(sessionId),
    getCompactionSummarizer: () => {
      const baseSummarizer = deps.getCompactionSummarizer?.();
      if (!baseSummarizer) return undefined;
      return async (params) => {
        const sid = params.sessionId;
        if (!sid) return baseSummarizer(params);
        abortActivePreCompactionOnly(sid);
        const controller = new AbortController();
        preCompactionAborters.set(sid, { botId: params.botId, controller });
        const scopeBefore = readSessionPreCompactionScope(params.botId, sid);
        let onAbort: (() => void) | undefined;
        const abortPromise = new Promise<undefined>((resolve) => {
          if (controller.signal.aborted) return resolve(undefined);
          onAbort = () => resolve(undefined);
          controller.signal.addEventListener('abort', onAbort, { once: true });
        });
        try {
          const callParams: Parameters<CompactionSummarizer>[0] & { signal?: AbortSignal } = {
            ...params,
            signal: controller.signal,
          };
          const summaryPromise = baseSummarizer(callParams);
          void summaryPromise.catch(() => {
            // Swallow late rejection from an aborted background pre-compaction summarizer.
          });
          const summary = await Promise.race([summaryPromise, abortPromise]);
          if (controller.signal.aborted) return undefined;
          const scopeAfter = readSessionPreCompactionScope(params.botId, sid);
          return scopeBefore && scopeAfter === scopeBefore ? summary : undefined;
        } finally {
          if (onAbort) controller.signal.removeEventListener('abort', onAbort);
          if (preCompactionAborters.get(sid)?.controller === controller) preCompactionAborters.delete(sid);
        }
      };
    },
  });

  function abortAndClearSessionPreCompaction(sessionId: string): void {
    abortActivePreCompactionOnly(sessionId);
    backgroundPreCompaction.invalidateSession(sessionId);
  }

  function abortAndClearBotPreCompactions(botId: string): void {
    for (const [sessionId, entry] of [...preCompactionAborters.entries()]) {
      if (entry.botId === botId) {
        preCompactionAborters.delete(sessionId);
        entry.controller.abort();
      }
    }
    for (const session of deps.store.list<Session>(STORE_TABLES.bot_sessions)) {
      if (session.botId === botId) backgroundPreCompaction.invalidateSession(session.id);
    }
    backgroundPreCompaction.invalidateBot(botId);
  }

  function recordWarmPrefixSnapshot(sessionId: string, snapshot: LiveWarmPrefixSnapshot): void {
    warmPrefixStore.record(sessionId, snapshot);
  }

  function getLiveWarmPrefix(sessionId: string, compactionKey: string, selectionUsed?: ModelSelection) {
    const effectiveSelection = selectionUsed ?? defaultSelection(deps.store, 'bot');
    return warmPrefixStore.lookup(sessionId, compactionKey, effectiveSelection);
  }

  function invalidateBotWarmPrefixes(botId: string): void {
    warmPrefixStore.invalidateBot(botId);
    cacheExpiryCompaction.forgetBot(botId);
    abortAndClearBotPreCompactions(botId);
  }

  function invalidateSessionWarmPrefix(sessionId: string): void {
    warmPrefixStore.invalidateSession(sessionId);
    cacheExpiryCompaction.cancel(sessionId);
    abortAndClearSessionPreCompaction(sessionId);
  }

  const cacheExpiryCompaction = new CacheExpiryCompactionScheduler({
    enabled: () => {
      const pref = deps.store.get<Item & { expiryCompactionEnabled?: unknown }>(
        STORE_TABLES.model_settings,
        'prompt-cache',
      );
      return pref?.expiryCompactionEnabled !== false;
    },
    isSessionBusy: (sessionId) =>
      inFlightCompactions.has(sessionId) || hasActiveRunForSession(deps.store, sessionId, 'bot'),
    getSessionBudget: (botId, sessionId) => {
      const bot = deps.store.get<Bot>(STORE_TABLES.bots, botId);
      const session = deps.store.get<Session>(STORE_TABLES.bot_sessions, sessionId);
      if (!bot || bot.archived || !session || session.botId !== botId || session.archived) return undefined;
      const messages = deps.sessionMessages(bot.id, session.id);
      const remembered = deps.memory(bot.id);
      const reported = deps.latestSessionReportedTokens(bot.id, session.id);
      const breakdown = inspectSessionContext(deps.store, {
        botId: bot.id,
        sessionId: session.id,
        botName: bot.name,
        botRole: bot.role,
        workspacePath: bot.workspacePath,
        selection: session.modelOverride ?? bot.selection,
        memories: remembered.essentialItems ?? remembered.items,
        messages,
        lastReportedContextTokens: reported,
        planMode: session.planMode === true,
        searchableMemoryCount: remembered.searchableCount ?? 0,
      });
      return {
        usedTokens: breakdown.usedTokens,
        windowTokens: resolveEffectiveAutoCompactWindow(breakdown.windowTokens, bot.allowExtendedContextWindow),
      };
    },
    getBotSessionIds: (botId) =>
      deps.store
        .list<Session>(STORE_TABLES.bot_sessions)
        .filter((s) => s.botId === botId)
        .map((s) => s.id),
    onCompact: (botId, sessionId) => {
      void runAutoCompactAsync(botId, sessionId, { preExpiry: true });
    },
  });

  function commitAutoCompaction(
    botId: string,
    sessionId: string,
    uncompacted: ContextMessage[],
    beforeTokens: number,
    summaryOverride?: string,
    keepRecent = 2,
    guardMeta?: { windowTokens: number; threshold: number },
    nativeInPlace?: boolean,
    afterTokensOverride?: number,
    inheritedSnapshotKey?: string,
    postCompactionBaseTokens?: number,
    skipLowYieldCheck?: boolean,
    allowSingleMessageToolBloat?: boolean,
  ): ReturnType<typeof persistCompaction> | undefined {
    const bot = deps.store.get<Bot>(STORE_TABLES.bots, botId);
    const session = deps.store.get<Session>(STORE_TABLES.bot_sessions, sessionId);
    if (!bot || bot.archived || !session || session.botId !== botId || session.archived) return undefined;
    deps.onPreCompaction?.(bot.id);
    const compaction = persistCompaction(deps.store, {
      botId: bot.id,
      sessionId: session.id,
      messages: uncompacted,
      beforeTokens,
      keepRecent,
      minReductionRatio: nativeInPlace || skipLowYieldCheck ? 0 : 0.15,
      summaryOverride,
      nativeInPlace,
      skipLowYieldCheck,
      inheritedSnapshotKey,
      afterTokensOverride,
      postCompactionBaseTokens,
      ...(allowSingleMessageToolBloat ? { allowSingleMessageToolBloat: true } : {}),
    });
    const freshSession = deps.store.get<Session>(STORE_TABLES.bot_sessions, session.id) ?? session;
    deps.writeMessage(freshSession, 'system', compaction.summary, {
      kind: 'compaction',
      compaction: {
        beforeTokens: compaction.beforeTokens,
        afterTokens: compaction.afterTokens,
        coveredUntilSeq: compaction.coveredUntilSeq,
        auto: true,
      },
    });
    // Per-session compaction is tracked via `compaction.id` in `contextFingerprint` and
    // `validatePrepared`; avoid incrementing BOT-level `historyEpoch` so sibling sessions
    // keep their warm native session handles and KV prompt caches intact.
    if (guardMeta) {
      recordAutoCompactionSuccess(deps.store, session.id, {
        beforeTokens: compaction.beforeTokens,
        afterTokens: compaction.afterTokens,
        windowTokens: guardMeta.windowTokens,
        threshold: guardMeta.threshold,
      });
    } else {
      resetCompactionGuard(deps.store, session.id);
    }
    if (!nativeInPlace) {
      deps.onCompacted?.(session.id);
    }
    deps.onSessionCompacted?.(bot.id, session.id);
    cacheExpiryCompaction.cancel(session.id);
    backgroundPreCompaction.invalidateSession(session.id);
    warmPrefixStore.clearSession(session.id);
    return compaction;
  }

  interface CompactionExecutionPlan {
    readonly beforeHistoryEpoch: number;
    readonly beforeSessionHistoryEpoch: number;
    readonly beforeBotVersion: number;
    readonly beforePlanMode: boolean;
    readonly beforeBotSelectionJson: string;
    readonly beforeSessionSelectionJson: string;
    readonly beforeCompactionId?: string;
    readonly targetMaxSeq: number;
    readonly eligibleIds: string[];
    readonly compactionOwnership?: HarnessCompactionOwnership;
    readonly warmPrefix?: WarmCompactionPrefix;
    readonly nativeTarget?: NativeCompactionTarget;
  }

  function prepareCompactionPlan(
    bot: Bot,
    session: Session,
    eligible: ContextMessage[],
    latest: SessionCompaction | undefined,
    selectionUsed: ModelSelection | undefined,
  ): CompactionExecutionPlan {
    const beforeHistoryEpoch = bot.historyEpoch;
    const beforeSessionHistoryEpoch = session.historyEpoch ?? 0;
    const beforeBotVersion = bot.version;
    const beforePlanMode = session.planMode === true;
    const beforeBotSelectionJson = JSON.stringify(bot.selection ?? null);
    const beforeSessionSelectionJson = JSON.stringify(session.modelOverride ?? null);
    const beforeCompactionId = latest?.id;
    const targetMaxSeq = eligible[eligible.length - 1]!.seq;
    const eligibleIds = eligible.map((m) => m.id);

    let warmPrefix: WarmCompactionPrefix | undefined;
    let nativeTarget: NativeCompactionTarget | undefined;
    const isSharedSession = session.visibility === 'shared';
    const isOwnerPrivateSession =
      !isSharedSession && (!session.ownerPrincipalId || session.ownerPrincipalId === OWNER_PRINCIPAL_ID);
    const resolvedOwnership = resolveSessionCompactionOwnership(deps.store, bot.id, session.id, selectionUsed);
    const compactionOwnership = resolvedOwnership.ownership;
    const compactionKey = latest?.id ?? 'root';

    // For `native_cli` harnesses (`claude` `/compact`, `codex` `thread/compact/start`) and `pi`
    // (`compact` RPC + `get_session_stats`) with an active warm owned session on an owner 1:1
    // session, pass `nativeTarget` so the summarizer invokes runtime-native compaction.
    if (
      isOwnerPrivateSession &&
      resolvedOwnership.ownedFingerprint &&
      (compactionOwnership === 'native_cli' || resolvedOwnership.kind === 'pi')
    ) {
      nativeTarget = {
        sessionRef: session.id,
        contextFingerprint: resolvedOwnership.ownedFingerprint,
        harnessSessionKey: resolvedOwnership.harnessSessionKey,
        ...((resolvedOwnership.ownedCwd ?? bot.workspacePath)
          ? { cwd: resolvedOwnership.ownedCwd ?? bot.workspacePath }
          : {}),
      };
    }

    // Never inject owner `m1p1` memory/profile into `shared` or non-owner sessions, and only attach a
    // host warm-prefix payload when the active harness supports `host_warm_session` (or is unresolved
    // in minimal test harnesses) AND a live post-dispatch warm prefix hit exists in memory. On a miss
    // (for example, after host restart) or explicit invalidation (`cold_fallback`), omit `warmPrefix`
    // so the summarizer uses the bounded 48KB cold compaction prompt.
    if (isOwnerPrivateSession && (!compactionOwnership || compactionOwnership === 'host_warm_session')) {
      const prefixLookup = getLiveWarmPrefix(session.id, compactionKey, selectionUsed);
      if (prefixLookup.status === 'hit') {
        const capturedPrefix = prefixLookup.entry;
        let warmMessages: PromptMessage[] | undefined;
        if (capturedPrefix.messages && capturedPrefix.messages.length > 0) {
          const sliced: LiveWarmPrefixMessage[] = [];
          for (const entry of capturedPrefix.messages) {
            if (typeof entry.maxSeq === 'number' && entry.maxSeq <= targetMaxSeq) {
              sliced.push(entry);
            } else {
              break;
            }
          }
          if (sliced.length >= 2 && sliced[sliced.length - 1]!.maxSeq === targetMaxSeq) {
            warmMessages = sliced.map((entry) => ({
              role: entry.role,
              content: entry.content,
              ...(entry.parts?.length ? { parts: entry.parts } : {}),
            }));
          }
        }
        if (!warmMessages) {
          const rebuilt: PromptMessage[] = [];
          for (const m of eligible) {
            if (m.role !== 'user' && m.role !== 'assistant') continue;
            const textContent = renderMentionDisplayText(m.text);
            const prev = rebuilt[rebuilt.length - 1];
            if (prev && prev.role === m.role) {
              prev.content = `${prev.content}\n\n${textContent}`;
            } else {
              rebuilt.push({ role: m.role, content: textContent });
            }
          }
          warmMessages = rebuilt;
        }
        if (warmMessages.length > 0) {
          warmPrefix = {
            systemSegments: capturedPrefix.systemSegments,
            messages: warmMessages,
            promptCacheKey: capturedPrefix.promptCacheKey ?? computeBotSessionPromptCacheKey(bot.id, session.id),
            ...(capturedPrefix.tools ? { tools: capturedPrefix.tools } : {}),
            ...(capturedPrefix.connectionId ? { connectionId: capturedPrefix.connectionId } : {}),
            ...(capturedPrefix.modelId ? { modelId: capturedPrefix.modelId } : {}),
          };
        }
      }
    }

    return {
      beforeHistoryEpoch,
      beforeSessionHistoryEpoch,
      beforeBotVersion,
      beforePlanMode,
      beforeBotSelectionJson,
      beforeSessionSelectionJson,
      beforeCompactionId,
      targetMaxSeq,
      eligibleIds,
      ...(compactionOwnership ? { compactionOwnership } : {}),
      ...(warmPrefix ? { warmPrefix } : {}),
      ...(nativeTarget ? { nativeTarget } : {}),
    };
  }

  function advanceNativeHandleFingerprintIfUnchanged(
    freshBot: Bot,
    freshSession: Session,
    committed: SessionCompaction,
    nativeTarget: NativeCompactionTarget | undefined,
    plan: CompactionExecutionPlan,
  ): void {
    // Preserve the warm native CLI handle across an in-place compaction by advancing its
    // `harness_sessions.fingerprint` (replaying persisted skills/tools decorator stamps)
    // ONLY when bot version, planMode, and model selection did not mutate concurrently.
    if (
      !nativeTarget ||
      freshBot.version !== plan.beforeBotVersion ||
      (freshSession.planMode === true) !== plan.beforePlanMode ||
      JSON.stringify(freshBot.selection ?? null) !== plan.beforeBotSelectionJson ||
      JSON.stringify(freshSession.modelOverride ?? null) !== plan.beforeSessionSelectionJson
    ) {
      return;
    }
    const owned = deps.store.get<Item & { fingerprint?: string; decoratorStamps?: string[] }>(
      STORE_TABLES.harness_sessions,
      nativeTarget.harnessSessionKey,
    );
    if (owned && owned.fingerprint === nativeTarget.contextFingerprint) {
      const nextBaseFingerprint = computeBotContextFingerprint({
        botId: freshBot.id,
        version: freshBot.version,
        historyEpoch: freshBot.historyEpoch,
        sessionHistoryEpoch: freshSession.historyEpoch ?? 0,
        compactionId: committed.id,
        planMode: freshSession.planMode === true,
      });
      const nextFingerprint = replayContextFingerprint(nextBaseFingerprint, owned.decoratorStamps);
      deps.store.put(STORE_TABLES.harness_sessions, { ...owned, fingerprint: nextFingerprint });
    }
  }

  async function runAutoCompactAsync(
    botId: string,
    sessionId: string,
    options?: {
      completedRun?: Run;
      incomingInputTokens?: number;
      excludeFromSeq?: number;
      selectionOverride?: ModelSelection;
      preExpiry?: boolean;
    },
  ): Promise<void> {
    const existing = inFlightCompactions.get(sessionId);
    if (existing) {
      await existing.catch(() => {});
      return;
    }

    const work = (async () => {
      let lastBreakdown: { usedTokens: number; windowTokens: number } | undefined;
      let lastThreshold = 0.8;
      try {
        const bot = deps.store.get<Bot>(STORE_TABLES.bots, botId);
        const session = deps.store.get<Session>(STORE_TABLES.bot_sessions, sessionId);
        if (!bot || bot.archived || !session || session.botId !== botId || session.archived) return;
        const allMessages = deps.sessionMessages(bot.id, session.id);
        const messages =
          typeof options?.excludeFromSeq === 'number'
            ? allMessages.filter((m) => m.seq < options.excludeFromSeq!)
            : allMessages;
        const remembered = deps.memory(bot.id);
        const reported =
          extractReportedContextTokens(
            options?.completedRun?.usage ?? (options?.completedRun?.result?.usage as Data | undefined),
          ) ?? deps.latestSessionReportedTokens(bot.id, session.id);
        const allowSessionOverride = !options?.completedRun || isInteractiveSessionOverrideRun(options.completedRun);
        const selectionUsed =
          options?.selectionOverride ?? (allowSessionOverride ? session.modelOverride : undefined) ?? bot.selection;
        const breakdown = inspectSessionContext(deps.store, {
          botId: bot.id,
          sessionId: session.id,
          botName: bot.name,
          botRole: bot.role,
          workspacePath: bot.workspacePath,
          selection: selectionUsed,
          memories: remembered.essentialItems ?? remembered.items,
          messages,
          lastReportedContextTokens: reported,
          planMode: session.planMode === true,
          searchableMemoryCount: remembered.searchableCount ?? 0,
        });
        const threshold = bot.autoCompactThreshold ?? 0.8;
        if (breakdown.windowTokens <= 0) return;
        const effectiveWindow = resolveEffectiveAutoCompactWindow(
          breakdown.windowTokens,
          bot.allowExtendedContextWindow,
        );
        lastBreakdown = { usedTokens: breakdown.usedTokens, windowTokens: effectiveWindow };
        lastThreshold = threshold;
        const projectedTokens = breakdown.usedTokens + Math.max(0, options?.incomingInputTokens ?? 0);
        const guardCheck = evaluateAutoCompactionGuard(deps.store, session.id, {
          usedTokens: projectedTokens,
          windowTokens: effectiveWindow,
          threshold,
        });
        if (!options?.preExpiry && projectedTokens / effectiveWindow < threshold) return;
        if (!guardCheck.allowed) return;

        const latest = latestCompaction(deps.store, bot.id, session.id);
        const uncompacted = latest ? messages.filter((m) => m.seq > latest.coveredUntilSeq) : messages;
        const { eligible, toolBloatFallback } = resolveAutoCompactSelection({
          uncompacted,
          preExpiry: options?.preExpiry === true,
          reported,
          projectedTokens,
          effectiveWindow,
          threshold,
          runtimeTokens: breakdown.categories.runtime ?? 0,
        });
        if (eligible.length < (toolBloatFallback ? 1 : 2)) return;
        const plan = prepareCompactionPlan(bot, session, eligible, latest, selectionUsed);

        let summaryOverride: string | undefined;
        let nativeCompacted = false;
        let nativeAfterTokens: number | undefined;
        const prePrepared = !plan.nativeTarget
          ? backgroundPreCompaction.consumePrepared({
              bot,
              session,
              latestCompactionId: latest?.id,
              selectionUsed,
              eligible,
            })
          : undefined;
        if (prePrepared) {
          summaryOverride = prePrepared.summary;
        }
        const summarizer = !summaryOverride ? deps.getCompactionSummarizer?.() : undefined;
        if (summarizer) {
          try {
            summaryOverride = await summarizer({
              botId: bot.id,
              botName: bot.name,
              sessionId: session.id,
              selection: selectionUsed,
              messages: eligible,
              preExpiry: options?.preExpiry,
              warmPrefix: plan.warmPrefix,
              nativeTarget: plan.nativeTarget,
              onNativeCompacted: (info) => {
                nativeCompacted = true;
                nativeAfterTokens = extractAuthoritativeNativeAfterTokens(info?.usage);
              },
            });
          } catch {
            summaryOverride = undefined;
            nativeCompacted = false;
            nativeAfterTokens = undefined;
          }
        }
        deps.store.transaction(() => {
          const freshBot = deps.store.get<Bot>(STORE_TABLES.bots, bot.id);
          const freshSession = deps.store.get<Session>(STORE_TABLES.bot_sessions, session.id);
          if (
            !freshBot ||
            freshBot.archived ||
            !freshSession ||
            freshSession.botId !== bot.id ||
            freshSession.archived
          ) {
            return;
          }
          const latestNow = latestCompaction(deps.store, bot.id, session.id);
          const liveMessages = deps.sessionMessages(bot.id, session.id);
          const liveIds = new Set(liveMessages.map((m) => m.id));
          // Discard stale compaction if rewind, delete, or another compaction changed session history while summarizing.
          if (
            freshBot.historyEpoch !== plan.beforeHistoryEpoch ||
            (freshSession.historyEpoch ?? 0) !== plan.beforeSessionHistoryEpoch ||
            latestNow?.id !== plan.beforeCompactionId ||
            plan.eligibleIds.some((idVal) => !liveIds.has(idVal))
          ) {
            return;
          }
          const targetMessages = liveMessages.filter(
            (m) => (!latestNow || m.seq > latestNow.coveredUntilSeq) && m.seq <= plan.targetMaxSeq,
          );
          if (targetMessages.length < (toolBloatFallback ? 1 : 2)) return;
          const isNativeCliCompaction = nativeCompacted && plan.compactionOwnership === 'native_cli';
          const inheritedSnapshotKey = isNativeCliCompaction
            ? (latestNow?.inheritedSnapshotKey ?? latestNow?.id ?? 'root')
            : undefined;
          const postCompactionBaseTokens = computePostCompactionBaseTokens(breakdown, liveMessages, plan.targetMaxSeq);
          const committed = commitAutoCompaction(
            bot.id,
            session.id,
            targetMessages,
            breakdown.usedTokens,
            summaryOverride,
            0,
            {
              windowTokens: effectiveWindow,
              threshold,
            },
            isNativeCliCompaction,
            nativeAfterTokens,
            inheritedSnapshotKey,
            postCompactionBaseTokens,
            nativeCompacted,
            toolBloatFallback,
          );
          if (nativeCompacted && committed) {
            advanceNativeHandleFingerprintIfUnchanged(freshBot, freshSession, committed, plan.nativeTarget, plan);
          }
        });
      } catch (error) {
        if (error instanceof HostError && error.code === 'COMPACTION_LOW_YIELD' && lastBreakdown) {
          recordAutoCompactionSuccess(deps.store, sessionId, {
            beforeTokens: lastBreakdown.usedTokens,
            afterTokens: lastBreakdown.usedTokens,
            windowTokens: lastBreakdown.windowTokens,
            threshold: lastThreshold,
          });
        } else {
          recordAutoCompactionFailure(deps.store, sessionId);
        }
      }
    })();

    inFlightCompactions.set(sessionId, work);
    try {
      await work;
    } finally {
      if (inFlightCompactions.get(sessionId) === work) {
        inFlightCompactions.delete(sessionId);
      }
    }
  }

  function recordMidTurnNativeCompactions(
    bot: Bot,
    session: Session,
    completedRun: Run,
    compactions: readonly NativeMidTurnCompaction[],
    context?: {
      currentTurnStartSeq?: number;
      expectedFingerprint?: string;
      expectedBotVersion?: number;
      switchOnce?: boolean;
    },
  ): { recorded: boolean; needsFollowUpCheck: boolean } {
    const valid = compactions.filter((entry) => typeof entry?.summary === 'string' && entry.summary.trim().length > 0);
    const latestEntry = valid[valid.length - 1];
    if (!latestEntry) return { recorded: false, needsFollowUpCheck: true };

    const messages = deps.sessionMessages(bot.id, session.id);
    const latest = latestCompaction(deps.store, bot.id, session.id);
    const uncompacted = latest ? messages.filter((m) => m.seq > latest.coveredUntilSeq) : messages;
    // Never cover messages from the just-completed turn itself (its final answer was produced AFTER mid-turn compaction).
    const priorToCurrentTurn =
      typeof context?.currentTurnStartSeq === 'number' && Number.isFinite(context.currentTurnStartSeq)
        ? uncompacted.filter((m) => m.seq < context.currentTurnStartSeq!)
        : uncompacted;
    const eligible =
      typeof context?.currentTurnStartSeq === 'number' && Number.isFinite(context.currentTurnStartSeq)
        ? selectEligibleCompactionMessages(priorToCurrentTurn, 0)
        : selectEligibleCompactionMessages(uncompacted, 2);

    const remembered = deps.memory(bot.id);
    const selectionUsed =
      completedRun.request.modelOverride ??
      (isInteractiveSessionOverrideRun(completedRun) ? session.modelOverride : undefined) ??
      bot.selection;
    const reported =
      extractReportedContextTokens(completedRun.usage ?? (completedRun.result?.usage as Data | undefined)) ??
      deps.latestSessionReportedTokens(bot.id, session.id);
    const breakdown = inspectSessionContext(deps.store, {
      botId: bot.id,
      sessionId: session.id,
      botName: bot.name,
      botRole: bot.role,
      workspacePath: bot.workspacePath,
      selection: selectionUsed,
      memories: remembered.essentialItems ?? remembered.items,
      messages,
      lastReportedContextTokens: reported,
      planMode: session.planMode === true,
      searchableMemoryCount: remembered.searchableCount ?? 0,
    });
    const effectiveWindow = resolveEffectiveAutoCompactWindow(breakdown.windowTokens, bot.allowExtendedContextWindow);
    const threshold = bot.autoCompactThreshold ?? 0.8;
    const rebloatedAboveThreshold =
      typeof reported === 'number' && effectiveWindow > 0 && reported >= Math.floor(effectiveWindow * threshold);

    if (eligible.length < 2) {
      return { recorded: false, needsFollowUpCheck: rebloatedAboveThreshold };
    }

    const targetMaxSeq = eligible[eligible.length - 1]!.seq;
    const postCompactionBaseTokens = computePostCompactionBaseTokens(breakdown, messages, targetMaxSeq);
    const beforeTokens =
      typeof latestEntry.beforeTokens === 'number' &&
      Number.isFinite(latestEntry.beforeTokens) &&
      latestEntry.beforeTokens > 0
        ? Math.round(latestEntry.beforeTokens)
        : breakdown.usedTokens;
    const afterTokensOverride =
      typeof latestEntry.afterTokens === 'number' &&
      Number.isFinite(latestEntry.afterTokens) &&
      latestEntry.afterTokens > 0
        ? Math.round(latestEntry.afterTokens)
        : undefined;

    const committed = deps.store.transaction(() => {
      const saved = commitAutoCompaction(
        bot.id,
        session.id,
        eligible,
        beforeTokens,
        latestEntry.summary,
        0,
        { windowTokens: effectiveWindow, threshold },
        false,
        afterTokensOverride,
        undefined,
        postCompactionBaseTokens,
        true,
      );
      if (!saved) return undefined;

      if (context?.switchOnce !== true) {
        const freshBot = deps.store.get<Bot>(STORE_TABLES.bots, bot.id);
        const freshSession = deps.store.get<Session>(STORE_TABLES.bot_sessions, session.id);
        const canonicalKey = computeHarnessSessionKey(bot.id, session.id);
        const owned = deps.store.get<Item & { fingerprint?: string; decoratorStamps?: string[] }>(
          STORE_TABLES.harness_sessions,
          canonicalKey,
        );
        const botUnchanged =
          !freshBot || context?.expectedBotVersion === undefined || freshBot.version === context.expectedBotVersion;
        const fingerprintMatches = !context?.expectedFingerprint || owned?.fingerprint === context.expectedFingerprint;
        if (owned && freshBot && freshSession && botUnchanged && fingerprintMatches) {
          const nextBaseFingerprint = computeBotContextFingerprint({
            botId: freshBot.id,
            version: freshBot.version,
            historyEpoch: freshBot.historyEpoch,
            sessionHistoryEpoch: freshSession.historyEpoch ?? 0,
            compactionId: saved.id,
            planMode: freshSession.planMode === true,
          });
          const nextFingerprint = replayContextFingerprint(nextBaseFingerprint, owned.decoratorStamps);
          deps.store.put(STORE_TABLES.harness_sessions, { ...owned, fingerprint: nextFingerprint });
        }
      }
      return saved;
    });
    return { recorded: Boolean(committed), needsFollowUpCheck: !committed || rebloatedAboveThreshold };
  }

  function reconcileObservedUsage(bot: Bot, session: Session, completedRun?: Run) {
    const reported = extractReportedContextTokens(
      completedRun?.usage ?? (completedRun?.result?.usage as Data | undefined),
    );
    if (reported === undefined) return;
    const allowSessionOverride = !completedRun || isInteractiveSessionOverrideRun(completedRun);
    const selectionUsed =
      completedRun?.request.modelOverride ??
      (allowSessionOverride ? session.modelOverride : undefined) ??
      bot.selection;
    const windowTokens = resolveContextWindow(deps.store, selectionUsed);
    if (windowTokens <= 0) return;
    const effectiveWindow = resolveEffectiveAutoCompactWindow(windowTokens, bot.allowExtendedContextWindow);
    const threshold = bot.autoCompactThreshold ?? 0.8;
    reconcileCompactionGuardUsage(deps.store, session.id, {
      usedTokens: reported,
      windowTokens: effectiveWindow,
      threshold,
    });
  }

  function maybeAutoCompact(bot: Bot, session: Session, completedRun?: Run) {
    const allowSessionOverride = !completedRun || isInteractiveSessionOverrideRun(completedRun);
    const selectionUsed =
      completedRun?.request.modelOverride ??
      (allowSessionOverride ? session.modelOverride : undefined) ??
      bot.selection;
    if (deps.getCompactionSummarizer?.()) {
      queueMicrotask(() => {
        void runAutoCompactAsync(bot.id, session.id, {
          completedRun,
          selectionOverride: completedRun?.request.modelOverride,
        });
      });
      return;
    }
    let lastBreakdown: { usedTokens: number; windowTokens: number } | undefined;
    const threshold = bot.autoCompactThreshold ?? 0.8;
    try {
      const messages = deps.sessionMessages(bot.id, session.id);
      const remembered = deps.memory(bot.id);
      const reported =
        extractReportedContextTokens(completedRun?.usage ?? (completedRun?.result?.usage as Data | undefined)) ??
        deps.latestSessionReportedTokens(bot.id, session.id);
      const breakdown = inspectSessionContext(deps.store, {
        botId: bot.id,
        sessionId: session.id,
        botName: bot.name,
        botRole: bot.role,
        workspacePath: bot.workspacePath,
        selection: selectionUsed,
        memories: remembered.essentialItems ?? remembered.items,
        messages,
        lastReportedContextTokens: reported,
        planMode: session.planMode === true,
        searchableMemoryCount: remembered.searchableCount ?? 0,
      });
      if (breakdown.windowTokens <= 0) return;
      const effectiveWindow = resolveEffectiveAutoCompactWindow(breakdown.windowTokens, bot.allowExtendedContextWindow);
      lastBreakdown = { usedTokens: breakdown.usedTokens, windowTokens: effectiveWindow };
      const guardCheck = evaluateAutoCompactionGuard(deps.store, session.id, {
        usedTokens: breakdown.usedTokens,
        windowTokens: effectiveWindow,
        threshold,
      });
      if (breakdown.usedTokens / effectiveWindow < threshold) return;
      if (!guardCheck.allowed) return;

      const latest = latestCompaction(deps.store, bot.id, session.id);
      const uncompacted = latest ? messages.filter((m) => m.seq > latest.coveredUntilSeq) : messages;
      const { keepRecent, eligible, toolBloatFallback } = resolveAutoCompactSelection({
        uncompacted,
        preExpiry: false,
        reported,
        projectedTokens: breakdown.usedTokens,
        effectiveWindow,
        threshold,
        runtimeTokens: breakdown.categories.runtime ?? 0,
      });
      if (eligible.length < (toolBloatFallback ? 1 : 2)) return;
      const targetMaxSeq = eligible[eligible.length - 1]!.seq;
      const postCompactionBaseTokens = computePostCompactionBaseTokens(breakdown, messages, targetMaxSeq);
      commitAutoCompaction(
        bot.id,
        session.id,
        uncompacted,
        breakdown.usedTokens,
        undefined,
        keepRecent,
        {
          windowTokens: effectiveWindow,
          threshold,
        },
        undefined,
        undefined,
        undefined,
        postCompactionBaseTokens,
        undefined,
        toolBloatFallback,
      );
    } catch (error) {
      if (error instanceof HostError && error.code === 'COMPACTION_LOW_YIELD' && lastBreakdown) {
        recordAutoCompactionSuccess(deps.store, session.id, {
          beforeTokens: lastBreakdown.usedTokens,
          afterTokens: lastBreakdown.usedTokens,
          windowTokens: lastBreakdown.windowTokens,
          threshold,
        });
      } else {
        recordAutoCompactionFailure(deps.store, session.id);
      }
    }
  }

  async function awaitInFlight(sessionId: string): Promise<boolean> {
    let waited = false;
    while (true) {
      const existing = inFlightCompactions.get(sessionId);
      if (!existing) return waited;
      waited = true;
      await existing.catch(() => {});
    }
  }

  function trackManualCompaction<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const previous = inFlightCompactions.get(sessionId);
    let work: Promise<T>;
    if (previous) {
      work = previous.catch(() => {}).then(() => fn());
    } else {
      try {
        work = fn();
      } catch (err) {
        return Promise.reject(err);
      }
    }
    const settledMarker = work.then(
      () => {},
      () => {},
    );
    inFlightCompactions.set(sessionId, settledMarker);
    return work.finally(() => {
      if (inFlightCompactions.get(sessionId) === settledMarker) {
        inFlightCompactions.delete(sessionId);
      }
    });
  }

  async function runManualCompact(params: {
    botId: string;
    sessionId: string;
    instructions?: string;
    getActiveBot: (botId: string) => Bot;
    getActiveSession: (botId: string, sessionId: string) => Session;
    ensureNoActiveRun: () => void;
  }): Promise<SessionCompaction> {
    const { botId, sessionId, instructions, getActiveBot, getActiveSession, ensureNoActiveRun } = params;
    return trackManualCompaction(sessionId, async () => {
      const botSnapshot = getActiveBot(botId);
      const sessionSnapshot = getActiveSession(botId, sessionId);
      ensureNoActiveRun();
      const snapshotMessages = deps.sessionMessages(botId, sessionId);
      const latestBefore = latestCompaction(deps.store, botId, sessionId);
      const uncompactedBefore = latestBefore
        ? snapshotMessages.filter((m) => m.seq > latestBefore.coveredUntilSeq)
        : snapshotMessages;
      const eligibleBefore = selectEligibleCompactionMessages(uncompactedBefore, 0);
      const rememberedBefore = deps.memory(botId);
      const manualSelectionSnapshot = sessionSnapshot.modelOverride ?? botSnapshot.selection;
      let allowSingleMessageToolBloat = false;
      if (eligibleBefore.length < 2) {
        if (eligibleBefore.length === 1) {
          const preCheck = inspectSessionContext(deps.store, {
            botId,
            sessionId,
            botName: botSnapshot.name,
            botRole: botSnapshot.role,
            workspacePath: botSnapshot.workspacePath,
            selection: manualSelectionSnapshot,
            memories: rememberedBefore.essentialItems ?? rememberedBefore.items,
            messages: snapshotMessages,
            lastReportedContextTokens: deps.latestSessionReportedTokens(botId, sessionId),
            planMode: sessionSnapshot.planMode === true,
            searchableMemoryCount: rememberedBefore.searchableCount ?? 0,
          });
          allowSingleMessageToolBloat = !preCheck.estimated && (preCheck.categories.runtime ?? 0) > 0;
        }
        if (!allowSingleMessageToolBloat) throw new HostError('NOTHING_TO_COMPACT');
      }
      const plan = prepareCompactionPlan(
        botSnapshot,
        sessionSnapshot,
        eligibleBefore,
        latestBefore,
        manualSelectionSnapshot,
      );

      let summaryOverride: string | undefined;
      let nativeCompacted = false;
      let nativeAfterTokens: number | undefined;
      const prePrepared = !plan.nativeTarget
        ? backgroundPreCompaction.consumePrepared({
            bot: botSnapshot,
            session: sessionSnapshot,
            latestCompactionId: latestBefore?.id,
            selectionUsed: manualSelectionSnapshot,
            eligible: eligibleBefore,
            instructions,
          })
        : undefined;
      if (prePrepared) {
        summaryOverride = prePrepared.summary;
      }
      const summarizer = !summaryOverride ? deps.getCompactionSummarizer?.() : undefined;
      if (summarizer) {
        try {
          summaryOverride = await summarizer({
            botId: botSnapshot.id,
            botName: botSnapshot.name,
            sessionId,
            selection: manualSelectionSnapshot,
            messages: eligibleBefore,
            instructions,
            warmPrefix: plan.warmPrefix,
            nativeTarget: plan.nativeTarget,
            onNativeCompacted: (info) => {
              nativeCompacted = true;
              nativeAfterTokens = extractAuthoritativeNativeAfterTokens(info?.usage);
            },
          });
        } catch {
          summaryOverride = undefined;
          nativeCompacted = false;
          nativeAfterTokens = undefined;
        }
      }

      return deps.store.transaction(() => {
        const bot = getActiveBot(botId);
        const session = getActiveSession(botId, sessionId);
        ensureNoActiveRun();
        const messages = deps.sessionMessages(botId, sessionId);
        const latest = latestCompaction(deps.store, botId, sessionId);
        const liveIds = new Set(messages.map((m) => m.id));
        if (
          bot.historyEpoch !== plan.beforeHistoryEpoch ||
          (session.historyEpoch ?? 0) !== plan.beforeSessionHistoryEpoch ||
          latest?.id !== plan.beforeCompactionId ||
          plan.eligibleIds.some((idVal) => !liveIds.has(idVal))
        ) {
          throw new HostError('CONVERSATION_BUSY');
        }
        // Restrict compaction strictly to the exact messages summarized before `await summarizer()`
        // so any concurrent turn that arrived after targetMaxSeq is never silently swallowed.
        const uncompacted = messages.filter(
          (m) => (!latest || m.seq > latest.coveredUntilSeq) && m.seq <= plan.targetMaxSeq,
        );
        const remembered = deps.memory(botId);
        const before = inspectSessionContext(deps.store, {
          botId,
          sessionId,
          botName: bot.name,
          botRole: bot.role,
          workspacePath: bot.workspacePath,
          selection: session.modelOverride ?? bot.selection,
          memories: remembered.essentialItems ?? remembered.items,
          messages,
          lastReportedContextTokens: deps.latestSessionReportedTokens(botId, sessionId),
          planMode: session.planMode === true,
          searchableMemoryCount: remembered.searchableCount ?? 0,
        });
        const isNativeCliCompaction = nativeCompacted && plan.compactionOwnership === 'native_cli';
        const inheritedSnapshotKey = isNativeCliCompaction
          ? (latest?.inheritedSnapshotKey ?? latest?.id ?? 'root')
          : undefined;
        const postCompactionBaseTokens = computePostCompactionBaseTokens(before, messages, plan.targetMaxSeq);
        const compaction = persistCompaction(deps.store, {
          botId,
          sessionId,
          messages: uncompacted,
          beforeTokens: before.usedTokens,
          instructions,
          summaryOverride,
          nativeInPlace: isNativeCliCompaction,
          skipLowYieldCheck: nativeCompacted,
          inheritedSnapshotKey,
          afterTokensOverride: nativeAfterTokens,
          postCompactionBaseTokens,
          ...(allowSingleMessageToolBloat ? { allowSingleMessageToolBloat: true } : {}),
        });
        deps.writeMessage(session, 'system', compaction.summary, {
          kind: 'compaction',
          compaction: {
            beforeTokens: compaction.beforeTokens,
            afterTokens: compaction.afterTokens,
            coveredUntilSeq: compaction.coveredUntilSeq,
          },
        });
        if (nativeCompacted) {
          advanceNativeHandleFingerprintIfUnchanged(bot, session, compaction, plan.nativeTarget, plan);
        }
        resetCompactionGuard(deps.store, sessionId);
        cacheExpiryCompaction.cancel(sessionId);
        backgroundPreCompaction.invalidateSession(sessionId);
        warmPrefixStore.clearSession(sessionId);
        if (!isNativeCliCompaction) {
          deps.onCompacted?.(sessionId);
        }
        deps.onSessionCompacted?.(botId, sessionId);
        return compaction;
      });
    });
  }

  return {
    awaitInFlight,
    trackManualCompaction,
    runManualCompact,
    resetSessionFailures: (sessionId: string, opts?: { removeWorkspaceDocSnapshots?: boolean }) => {
      resetCompactionGuard(deps.store, sessionId);
      cacheExpiryCompaction.cancel(sessionId);
      abortAndClearSessionPreCompaction(sessionId);
      warmPrefixStore.resetSession(sessionId);
      if (opts?.removeWorkspaceDocSnapshots) {
        removeSessionWorkspaceDocSnapshots(deps.store, sessionId);
      }
    },
    recordWarmPrefixSnapshot,
    invalidateBotWarmPrefixes,
    invalidateSessionWarmPrefix,
    isPreCompactionInFlight: (sessionId: string) => preCompactionAborters.has(sessionId),
    hasPreparedPreCompaction: (bot: Bot, session: Session) => {
      const latest = latestCompaction(deps.store, bot.id, session.id);
      const modelScope = computePreCompactionModelScope(session.modelOverride ?? bot.selection);
      return backgroundPreCompaction.hasPrepared(session.id, {
        botId: bot.id,
        compactionId: latest?.id,
        historyEpoch: bot.historyEpoch,
        sessionHistoryEpoch: session.historyEpoch ?? 0,
        modelScope,
      });
    },
    prepareBackgroundPreCompactionNow: (botId: string, sessionId: string) =>
      backgroundPreCompaction.prepareNow(botId, sessionId),
    beginTurn: (sessionId: string) => {
      cacheExpiryCompaction.beginTurn(sessionId);
      abortActivePreCompactionOnly(sessionId);
      backgroundPreCompaction.beginTurn(sessionId);
    },
    observeUsage: (sessionId: string, usage?: Data, botId?: string, selectionKey?: string) =>
      cacheExpiryCompaction.observeUsage(sessionId, usage, botId, selectionKey),
    sessionIdle: (botId: string, sessionId: string) => {
      cacheExpiryCompaction.sessionIdle(botId, sessionId);
      backgroundPreCompaction.sessionIdle(botId, sessionId);
    },
    forgetBot: (botId: string) => {
      cacheExpiryCompaction.forgetBot(botId);
      abortAndClearBotPreCompactions(botId);
    },
    onBackgroundPreCompactionSettingChanged: (enabled: boolean) => {
      if (!enabled) {
        abortAllActivePreCompactions();
        backgroundPreCompaction.dispose();
      }
    },
    dispose: () => {
      cacheExpiryCompaction.dispose();
      abortAllActivePreCompactions();
      backgroundPreCompaction.dispose();
    },
    recordMidTurnNativeCompactions,
    reconcileObservedUsage,
    runAutoCompactAsync,
    maybeAutoCompact,
  };
}
