import { STORE_TABLES } from '../../../shared/store-tables';
import { renderMentionDisplayText } from '@tidehand/composer-kit';
import {
  HostError,
  type Data,
  type ExecutorPermissionPolicy,
  type Item,
  type ModelSelection,
  type PromptMessage,
  type PromptPart,
  type Run,
  type Store,
  type SystemSegments,
  type ToolDefinition,
} from '../../../shared/host';
import { evaluateCapabilities } from '../../capabilities/registry';
import { assembleBotSystemContext } from '../../context/assemblers';
import type { MemorySnapshot } from '../../context/memory-helpers';
import { appendSystemBlocks, promptBlock } from '../../context/segments';
import { computeBotSessionPromptCacheKey, computeHarnessSessionKey } from '../../context/session-keys';
import {
  removeSessionWorkspaceDocSnapshots,
  WORKSPACE_DOC_SNAPSHOTS_TABLE,
  type WorkspaceDocSnapshotRecord,
} from '../../context/workspace-instructions-snapshot';
import { HARNESS_DESCRIPTORS, type HarnessCompactionOwnership } from '../../models/harness-descriptors';
import { modelRoutes } from '../../models/provider-pools';
import type { Kind } from '../../models/types';
import { CacheExpiryCompactionScheduler } from '../cache-expiry-compaction';
import { OWNER_PRINCIPAL_ID } from '../../remote/acl/types';
import { replayContextFingerprint, terminal } from '../common';
import {
  evaluateAutoCompactionGuard,
  recordAutoCompactionFailure,
  recordAutoCompactionSuccess,
  resetCompactionGuard,
} from '../compaction-guard';
import {
  extractReportedContextTokens,
  inspectSessionContext,
  latestCompaction,
  persistCompaction,
  readWorkspaceInstructions,
  selectEligibleCompactionMessages,
  type CompactionSummarizer,
  type ContextMessage,
  type NativeCompactionTarget,
  type SessionCompaction,
  type WarmCompactionPrefix,
} from '../context';
import { memorySnapshotId } from '../memory-prompt';
import type { MemorySessionSnapshot } from '../memory-model';
import { formatWorkspaceRosterPrompt } from '../object-calls';
import {
  computeBotContextFingerprint,
  formatRuntimeEnvironmentContext,
  type Bot,
  type Message,
  type Session,
} from './types';

export interface BotAutoCompactionDeps {
  store: Store;
  memory: (botId: string) => MemorySnapshot;
  sessionMessages: (botId: string, sessionId: string) => Message[];
  latestSessionReportedTokens: (botId: string, sessionId: string) => number | undefined;
  writeMessage: (session: Session, role: Message['role'], body: string, fields?: Partial<Message>) => Message;
  onPreCompaction?: (botId: string) => void;
  onCompacted?: (sessionId: string) => void;
  getCompactionSummarizer?: () => CompactionSummarizer | undefined;
}

interface ResolvedCompactionOwnership {
  ownership?: HarnessCompactionOwnership;
  harnessSessionKey: string;
  ownedFingerprint?: string;
  ownedCwd?: string;
}

function resolveSessionCompactionOwnership(
  store: Store,
  botId: string,
  sessionId: string,
  selection?: ModelSelection,
): ResolvedCompactionOwnership {
  const resolveKindByConnectionId = (connectionId: string | undefined): Kind | undefined => {
    if (!connectionId) return undefined;
    const conn = store.get<Item & { kind?: Kind }>(STORE_TABLES.model_connections, connectionId);
    return conn?.kind;
  };
  const canonicalKey = computeHarnessSessionKey(botId, sessionId);
  const canonicalOwned = store.get<Item & { connectionId?: string; fingerprint?: string; cwd?: string }>(
    STORE_TABLES.harness_sessions,
    canonicalKey,
  );
  const legacyOwned = canonicalOwned
    ? undefined
    : store.get<Item & { connectionId?: string; fingerprint?: string; cwd?: string }>(
        STORE_TABLES.harness_sessions,
        sessionId,
      );
  const owned = canonicalOwned ?? legacyOwned;
  const harnessSessionKey = canonicalOwned ? canonicalKey : legacyOwned ? sessionId : canonicalKey;
  let kind = resolveKindByConnectionId(owned?.connectionId);
  if (!kind && selection?.kind === 'direct') {
    kind = resolveKindByConnectionId(selection.connectionId);
  } else if (!kind && (selection?.kind === 'modelRoute' || selection?.kind === 'providerRoute')) {
    const route = modelRoutes(store).find((r) => r.id === selection.routeId);
    const first = route?.candidates?.find((c) => c.enabled !== false);
    kind = resolveKindByConnectionId(first?.connectionId);
  }
  return {
    ownership: kind ? HARNESS_DESCRIPTORS[kind]?.compactionOwnership : undefined,
    harnessSessionKey,
    ownedFingerprint: typeof owned?.fingerprint === 'string' && owned.fingerprint ? owned.fingerprint : undefined,
    ownedCwd: typeof owned?.cwd === 'string' && owned.cwd ? owned.cwd : undefined,
  };
}

export interface LiveWarmPrefixMessage {
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly parts?: PromptPart[];
  /** Max DB message seq represented by this wire message (used for exact prefix slicing when keepRecent > 0). */
  readonly maxSeq?: number;
}

export const EXTENDED_CONTEXT_SOFT_CAP = 200_000;

/**
 * Caps automatic compaction window calculation at 200K tokens for ultra-long-window models
 * unless the BOT explicitly opts into extended context pricing via `allowExtendedContextWindow`.
 */
export function resolveEffectiveAutoCompactWindow(windowTokens: number, allowExtendedContextWindow?: boolean): number {
  if (windowTokens > EXTENDED_CONTEXT_SOFT_CAP && allowExtendedContextWindow !== true) {
    return EXTENDED_CONTEXT_SOFT_CAP;
  }
  return windowTokens;
}

export interface LiveWarmPrefixSnapshot {
  readonly botId?: string;
  readonly compactionId: string;
  readonly connectionId?: string;
  readonly modelId?: string;
  readonly routeId?: string;
  readonly routeVersion?: number;
  readonly routeModelKey?: string;
  readonly promptCacheKey?: string;
  readonly steerMutatedPrefix?: boolean;
  readonly systemSegments: SystemSegments;
  readonly tools?: ToolDefinition[];
  /** Exact post-dispatch non-system messages sent to upstream (including <turn-context>, <referenced-context>, parts), plus the settled assistant turn. */
  readonly messages?: readonly LiveWarmPrefixMessage[];
  readonly capturedAt?: number;
}

const MAX_LIVE_WARM_PREFIXES = 64;
const WARM_PREFIX_TTL_MS = 65 * 60_000;

export function createBotAutoCompactor(deps: BotAutoCompactionDeps) {
  const inFlightCompactions = new Map<string, Promise<void>>();
  const liveWarmPrefixes = new Map<string, LiveWarmPrefixSnapshot & { readonly capturedAt: number }>();
  const invalidatedWarmSessions = new Set<string>();

  type LiveWarmPrefixLookup =
    | { readonly status: 'hit'; readonly entry: LiveWarmPrefixSnapshot & { readonly capturedAt: number } }
    | { readonly status: 'missing' }
    | { readonly status: 'cold_fallback' };

  function recordWarmPrefixSnapshot(sessionId: string, snapshot: LiveWarmPrefixSnapshot): void {
    const now = snapshot.capturedAt ?? Date.now();
    // Ignore pre-dispatch stubs while a session is explicitly invalidated (e.g. after model switch)
    // until an actual upstream turn settles with a confirmed connection or wire transcript.
    if (invalidatedWarmSessions.has(sessionId) && !snapshot.connectionId && !snapshot.messages?.length) {
      return;
    }
    const existing = liveWarmPrefixes.get(sessionId);
    // Preserve an unexpired post-dispatch wire snapshot (with messages) against pre-dispatch overwrites
    // so a failed/cancelled next turn never degrades warm compaction back to DB reconstruction.
    if (
      !snapshot.messages?.length &&
      existing?.messages?.length &&
      existing.compactionId === snapshot.compactionId &&
      now - existing.capturedAt <= WARM_PREFIX_TTL_MS
    ) {
      return;
    }
    invalidatedWarmSessions.delete(sessionId);
    const normalized: LiveWarmPrefixSnapshot & { readonly capturedAt: number } = {
      ...snapshot,
      capturedAt: now,
    };
    liveWarmPrefixes.delete(sessionId);
    liveWarmPrefixes.set(sessionId, normalized);
    if (liveWarmPrefixes.size > MAX_LIVE_WARM_PREFIXES) {
      const oldest = liveWarmPrefixes.keys().next().value;
      if (oldest !== undefined) liveWarmPrefixes.delete(oldest);
    }
  }

  function getLiveWarmPrefix(
    sessionId: string,
    compactionKey: string,
    selectionUsed?: ModelSelection,
  ): LiveWarmPrefixLookup {
    if (invalidatedWarmSessions.has(sessionId)) {
      return { status: 'cold_fallback' };
    }
    const entry = liveWarmPrefixes.get(sessionId);
    if (!entry) return { status: 'missing' };
    if (Date.now() - entry.capturedAt > WARM_PREFIX_TTL_MS) {
      liveWarmPrefixes.delete(sessionId);
      return { status: 'cold_fallback' };
    }
    if (entry.compactionId !== compactionKey) return { status: 'cold_fallback' };
    if (selectionUsed?.kind === 'direct') {
      if (entry.routeId !== undefined) return { status: 'cold_fallback' };
      if (
        entry.connectionId &&
        (entry.connectionId !== selectionUsed.connectionId ||
          (entry.modelId && entry.modelId !== selectionUsed.modelId))
      ) {
        return { status: 'cold_fallback' };
      }
    } else if (selectionUsed?.kind === 'modelRoute' || selectionUsed?.kind === 'providerRoute') {
      if (entry.routeId !== selectionUsed.routeId) return { status: 'cold_fallback' };
      if (selectionUsed.kind === 'providerRoute' && entry.routeModelKey !== selectionUsed.modelKey) {
        return { status: 'cold_fallback' };
      }
      const route = modelRoutes(deps.store).find((r) => r.id === selectionUsed.routeId);
      if (!route || route.removed || route.enabled === false) return { status: 'cold_fallback' };
      if (entry.routeVersion !== undefined && route.version !== entry.routeVersion) {
        return { status: 'cold_fallback' };
      }
      if (entry.connectionId) {
        const enabledCandidates = (route.candidates ?? []).filter((c) => c.enabled !== false);
        const matchesCandidate = enabledCandidates.some(
          (c) =>
            c.connectionId === entry.connectionId &&
            (selectionUsed.kind !== 'modelRoute' || !c.modelId || !entry.modelId || c.modelId === entry.modelId),
        );
        if (!matchesCandidate) return { status: 'cold_fallback' };
      }
    }
    liveWarmPrefixes.delete(sessionId);
    liveWarmPrefixes.set(sessionId, entry);
    return { status: 'hit', entry };
  }

  function invalidateBotWarmPrefixes(botId: string): void {
    const botSessionIds = new Set(
      deps.store
        .list<Session>(STORE_TABLES.bot_sessions)
        .filter((s) => s.botId === botId)
        .map((s) => s.id),
    );
    for (const [sessionId, entry] of liveWarmPrefixes) {
      if (entry.botId === botId || botSessionIds.has(sessionId)) {
        liveWarmPrefixes.delete(sessionId);
        botSessionIds.add(sessionId);
      }
    }
    for (const sessionId of botSessionIds) {
      invalidatedWarmSessions.delete(sessionId);
      invalidatedWarmSessions.add(sessionId);
      if (invalidatedWarmSessions.size > MAX_LIVE_WARM_PREFIXES * 4) {
        const oldest = invalidatedWarmSessions.values().next().value;
        if (oldest !== undefined) invalidatedWarmSessions.delete(oldest);
      }
    }
    cacheExpiryCompaction.forgetBot(botId);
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
      inFlightCompactions.has(sessionId) ||
      deps.store
        .list<Run>(STORE_TABLES.runs)
        .some(
          (r) =>
            r.request.executor.kind === 'bot' && r.request.target.sessionId === sessionId && !terminal.has(r.status),
        ),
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
        selection: bot.selection,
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
    onCompact: (botId, sessionId) => {
      void runAutoCompactAsync(botId, sessionId, { preExpiry: true });
    },
  });

  function commitAutoCompaction(
    botId: string,
    sessionId: string,
    uncompacted: Message[],
    beforeTokens: number,
    summaryOverride?: string,
    keepRecent = 2,
    guardMeta?: { windowTokens: number; threshold: number },
    nativeInPlace?: boolean,
    afterTokensOverride?: number,
    inheritedSnapshotKey?: string,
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
      minReductionRatio: nativeInPlace ? 0 : 0.15,
      summaryOverride,
      nativeInPlace,
      inheritedSnapshotKey,
      afterTokensOverride,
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
    cacheExpiryCompaction.cancel(session.id);
    liveWarmPrefixes.delete(session.id);
    return compaction;
  }

  interface CompactionExecutionPlan {
    readonly beforeHistoryEpoch: number;
    readonly beforeSessionHistoryEpoch: number;
    readonly beforeBotVersion: number;
    readonly beforePlanMode: boolean;
    readonly beforeBotSelectionJson: string;
    readonly beforeCompactionId?: string;
    readonly targetMaxSeq: number;
    readonly eligibleIds: string[];
    readonly warmPrefix?: WarmCompactionPrefix;
    readonly nativeTarget?: NativeCompactionTarget;
  }

  function prepareCompactionPlan(
    bot: Bot,
    session: Session,
    eligible: ContextMessage[],
    latest: SessionCompaction | undefined,
    selectionUsed: ModelSelection | undefined,
    remembered: MemorySnapshot,
  ): CompactionExecutionPlan {
    const beforeHistoryEpoch = bot.historyEpoch;
    const beforeSessionHistoryEpoch = session.historyEpoch ?? 0;
    const beforeBotVersion = bot.version;
    const beforePlanMode = session.planMode === true;
    const beforeBotSelectionJson = JSON.stringify(bot.selection ?? null);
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

    // For `native_cli` harnesses with an active warm owned session on an owner 1:1 session,
    // pass the native target so the summarizer invokes native in-place compaction (`/compact`
    // or `thread/compact/start`) instead of degrading to a cold host summary.
    if (isOwnerPrivateSession && compactionOwnership === 'native_cli' && resolvedOwnership.ownedFingerprint) {
      nativeTarget = {
        sessionRef: session.id,
        contextFingerprint: resolvedOwnership.ownedFingerprint,
        harnessSessionKey: resolvedOwnership.harnessSessionKey,
        ...((resolvedOwnership.ownedCwd ?? bot.workspacePath)
          ? { cwd: resolvedOwnership.ownedCwd ?? bot.workspacePath }
          : {}),
      };
    }

    // Never inject owner `m1p1` memory/profile into `shared` or non-owner sessions, and only build a
    // host warm-prefix payload when the active harness supports `host_warm_session` (or is
    // unresolved in minimal test harnesses). Skip warm synthesis altogether when affinity failed or
    // the BOT's warm cache was explicitly invalidated so the summarizer uses the bounded 48KB cold prompt.
    if (isOwnerPrivateSession && (!compactionOwnership || compactionOwnership === 'host_warm_session')) {
      const prefixLookup = getLiveWarmPrefix(session.id, compactionKey, selectionUsed);
      if (prefixLookup.status !== 'cold_fallback') {
        const capturedPrefix = prefixLookup.status === 'hit' ? prefixLookup.entry : undefined;
        let segments: SystemSegments;
        let capturedTools: ToolDefinition[] | undefined;
        let capturedCacheKey: string | undefined;
        if (capturedPrefix) {
          segments = capturedPrefix.systemSegments;
          capturedTools = capturedPrefix.tools;
          capturedCacheKey = capturedPrefix.promptCacheKey;
        } else {
          const policy: ExecutorPermissionPolicy = bot.permissionPolicy ?? 'workspace_auto';
          const workspaceBound = Boolean(bot.workspacePath);
          const frozenSnapshot = deps.store.get<MemorySessionSnapshot>(
            STORE_TABLES.memory_session_snapshots,
            memorySnapshotId('bot_chat', bot.id, session.id, compactionKey, 'm1p1'),
          );
          const frozenWsDocRow = bot.workspacePath
            ? deps.store
                .list<WorkspaceDocSnapshotRecord>(WORKSPACE_DOC_SNAPSHOTS_TABLE)
                .find(
                  (row) =>
                    row.scopeKind === 'bot_chat' &&
                    row.botId === bot.id &&
                    row.sessionId === session.id &&
                    row.compactionKey === compactionKey &&
                    row.workspacePath === bot.workspacePath,
                )
            : undefined;
          const workspaceDoc = frozenWsDocRow
            ? frozenWsDocRow.present && frozenWsDocRow.fileName && frozenWsDocRow.content
              ? { fileName: frozenWsDocRow.fileName, content: frozenWsDocRow.content }
              : undefined
            : readWorkspaceInstructions(bot.workspacePath);
          const capSnap = evaluateCapabilities({
            executorKind: 'bot',
            executorId: bot.id,
            trigger: 'bot_message',
            permissionPolicy: policy,
            trustedEffective: policy === 'trusted',
            planMode: session.planMode === true,
            nonOwner: false,
            isGroupChannel: false,
            isNativeGroupChat: false,
            isReadOnlyHeartbeat: false,
            workspaceBound,
            hasWorkspaceRead: workspaceBound,
            hasWorkspaceWrite: workspaceBound,
            hasRunOutputDir: false,
            allowShell: bot.allowShell !== false,
            memoryAllowed: true,
            allowHostMcpAndCua: true,
            browserEnabled: true,
            browserProfileAvailable: bot.browserProfile?.mode !== 'disabled',
          });
          const workspaceRoster = formatWorkspaceRosterPrompt(deps.store, bot.id);
          const syntheticRun: Run = {
            id: `compact-env:${session.id}`,
            request: {
              requestId: `compact-env:${session.id}`,
              trigger: 'bot_message',
              executor: { kind: 'bot', id: bot.id },
              target: { sessionId: session.id },
              input: {},
            },
            status: 'running',
            lastSeq: 0,
            text: '',
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          segments = assembleBotSystemContext({
            botName: bot.name,
            botRole: bot.role,
            trigger: 'bot_message',
            planMode: session.planMode === true,
            snapshot: capSnap,
            workspacePath: bot.workspacePath,
            workspaceDoc,
            runtimeEnvLines: formatRuntimeEnvironmentContext(syntheticRun, Date.now(), frozenSnapshot?.frozenDate),
            workspaceRosterText: workspaceRoster.text,
            userProfileText: frozenSnapshot?.renderedProfile,
            frozenMemoryBlock: frozenSnapshot?.renderedBlock,
            memoryAllowed: true,
            searchableMemoryCount: remembered.searchableCount ?? 0,
          }).segments;
          if (latest?.summary) {
            segments = appendSystemBlocks(segments, 'context', [
              promptBlock('bot:compaction_summary', 'compaction_summary', latest.summary),
            ]);
          }
        }

        let warmMessages: PromptMessage[] | undefined;
        if (capturedPrefix?.messages && capturedPrefix.messages.length > 0) {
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
            systemSegments: segments,
            messages: warmMessages,
            promptCacheKey: capturedCacheKey ?? computeBotSessionPromptCacheKey(bot.id, session.id),
            ...(capturedTools ? { tools: capturedTools } : {}),
            ...(capturedPrefix?.connectionId ? { connectionId: capturedPrefix.connectionId } : {}),
            ...(capturedPrefix?.modelId ? { modelId: capturedPrefix.modelId } : {}),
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
      beforeCompactionId,
      targetMaxSeq,
      eligibleIds,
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
      JSON.stringify(freshBot.selection ?? null) !== plan.beforeBotSelectionJson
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
        const selectionUsed = options?.selectionOverride ?? bot.selection;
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
        const keepRecent = options?.preExpiry ? 0 : 2;
        const eligible = selectEligibleCompactionMessages(uncompacted, keepRecent);
        if (eligible.length < 2) return;
        const plan = prepareCompactionPlan(bot, session, eligible, latest, selectionUsed, remembered);

        let summaryOverride: string | undefined;
        let nativeCompacted = false;
        let nativeAfterTokens: number | undefined;
        const summarizer = deps.getCompactionSummarizer?.();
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
                nativeAfterTokens = extractReportedContextTokens(info?.usage);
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
          if (targetMessages.length < 2) return;
          const inheritedSnapshotKey = nativeCompacted
            ? (latestNow?.inheritedSnapshotKey ?? latestNow?.id ?? 'root')
            : undefined;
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
            nativeCompacted,
            nativeAfterTokens,
            inheritedSnapshotKey,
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

  function maybeAutoCompact(bot: Bot, session: Session, completedRun?: Run) {
    if (deps.getCompactionSummarizer?.()) {
      queueMicrotask(() => {
        void runAutoCompactAsync(bot.id, session.id, { completedRun });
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
        selection: bot.selection,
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
      const eligible = selectEligibleCompactionMessages(uncompacted, 2);
      if (eligible.length < 2) return;
      commitAutoCompaction(bot.id, session.id, uncompacted, breakdown.usedTokens, undefined, 2, {
        windowTokens: effectiveWindow,
        threshold,
      });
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
      if (eligibleBefore.length < 2) throw new HostError('NOTHING_TO_COMPACT');
      const rememberedBefore = deps.memory(botId);
      const plan = prepareCompactionPlan(
        botSnapshot,
        sessionSnapshot,
        eligibleBefore,
        latestBefore,
        botSnapshot.selection,
        rememberedBefore,
      );

      let summaryOverride: string | undefined;
      let nativeCompacted = false;
      let nativeAfterTokens: number | undefined;
      const summarizer = deps.getCompactionSummarizer?.();
      if (summarizer) {
        try {
          summaryOverride = await summarizer({
            botId: botSnapshot.id,
            botName: botSnapshot.name,
            sessionId,
            selection: botSnapshot.selection,
            messages: eligibleBefore,
            instructions,
            warmPrefix: plan.warmPrefix,
            nativeTarget: plan.nativeTarget,
            onNativeCompacted: (info) => {
              nativeCompacted = true;
              nativeAfterTokens = extractReportedContextTokens(info?.usage);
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
          selection: bot.selection,
          memories: remembered.essentialItems ?? remembered.items,
          messages,
          lastReportedContextTokens: deps.latestSessionReportedTokens(botId, sessionId),
          planMode: session.planMode === true,
          searchableMemoryCount: remembered.searchableCount ?? 0,
        });
        const inheritedSnapshotKey = nativeCompacted
          ? (latest?.inheritedSnapshotKey ?? latest?.id ?? 'root')
          : undefined;
        const compaction = persistCompaction(deps.store, {
          botId,
          sessionId,
          messages: uncompacted,
          beforeTokens: before.usedTokens,
          instructions,
          summaryOverride,
          nativeInPlace: nativeCompacted,
          inheritedSnapshotKey,
          afterTokensOverride: nativeAfterTokens,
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
        liveWarmPrefixes.delete(sessionId);
        if (!nativeCompacted) {
          deps.onCompacted?.(sessionId);
        }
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
      liveWarmPrefixes.delete(sessionId);
      invalidatedWarmSessions.delete(sessionId);
      if (opts?.removeWorkspaceDocSnapshots) {
        removeSessionWorkspaceDocSnapshots(deps.store, sessionId);
      }
    },
    recordWarmPrefixSnapshot,
    invalidateBotWarmPrefixes,
    beginTurn: (sessionId: string) => cacheExpiryCompaction.beginTurn(sessionId),
    observeUsage: (sessionId: string, usage?: Data) => cacheExpiryCompaction.observeUsage(sessionId, usage),
    sessionIdle: (botId: string, sessionId: string) => cacheExpiryCompaction.sessionIdle(botId, sessionId),
    forgetBot: (botId: string) => cacheExpiryCompaction.forgetBot(botId),
    dispose: () => cacheExpiryCompaction.dispose(),
    runAutoCompactAsync,
    maybeAutoCompact,
  };
}
