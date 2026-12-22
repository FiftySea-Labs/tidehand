import {
  cadenceToRhythm,
  computeNextRhythmWakeMs,
  DEFAULT_QUIET_HOURS,
  isInQuietHours,
  nextDayActiveWindowMs,
  nextQuietWindowEndMs,
  normalizeQuietHours,
  resolveLocalClockMinutes,
  rhythmToCadence,
  type PendingBriefingPublic,
  type ProactiveAuditLogPublic,
  type ProactiveCadence,
  type ProactiveProposalAction,
  type ProactiveReachOutIntent,
  type ProactiveRhythm,
  type ProactiveTriggerKind,
  type QuietHoursConfig,
} from '@tidehand/remote-protocol';
import {
  HostError,
  type Data,
  type Handlers,
  type Item,
  type ModelSelection,
  type Run,
  type Runs,
  type Store,
  type UiBlock,
} from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { isSessionInPrivacyIsolatedProject } from '../policy/project-privacy';
import type { Bots, Bot, Message, Session } from './bots';
import { bool, id, optionalText, text, version } from './common';
import { flushDuePendingBriefings } from './proactive/briefings';
import { handleProactiveFeedbackAction } from './proactive/feedback-actions';
import { startProactiveBootstrap, startProactiveLoopCapture } from './proactive/run-starters';
import { settleProactiveRun } from './proactive/settlement';
import {
  buildHeartbeatInstruction,
  buildProactiveContextPacket,
  computeFailureBackoffMs,
  DEFAULT_CHAT_COOLDOWN_MINUTES,
  earliestOpenLoopRevisitAt,
  getActiveOpenLoops,
  hasActiveFocusOrLoop,
  hasUnreadProactiveMessage,
  isInChatCooldown,
  isOwnerPrivateChatSession,
  MAX_CHECKLIST_ITEMS,
  normalizeCadence,
  normalizeChecklist,
  normalizeOpenLoops,
  normalizeRhythm,
  pruneOpenLoops,
  resolvePrimaryChatSession,
  resolveReadinessState,
} from './proactive/helpers';

export const PROACTIVE_CONFIGS_TABLE = 'proactive_configs';
export const PROACTIVE_AUDIT_LOGS_TABLE = 'proactive_audit_logs';
export const PENDING_BRIEFINGS_TABLE = 'pending_briefings';
export const PROACTIVE_FEEDBACK_STATS_TABLE = 'proactive_feedback_stats';
export const PROACTIVE_FEEDBACK_STAGE_TABLE = 'proactive_feedback_stage';
export const PROACTIVE_BRIEFING_STAGE_TABLE = 'proactive_briefing_stage';
export const PROACTIVE_LOOP_CAPTURE_STATE_TABLE = 'proactive_loop_capture_state';

const MAX_AUDIT_LOGS_PER_BOT = 200;
const AUDIT_RETENTION_MS = 7 * 24 * 60 * 60_000;
const BRIEFING_RETENTION_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_DAILY_NOTIFICATION_CAP = 5;
const DEFAULT_DAILY_TOKEN_BUDGET = 200_000;
const DEFAULT_LOOP_CAPTURE_IDLE_MS = 10 * 60_000;

export type ProactiveConfigRecord = Item & import('@tidehand/remote-protocol').ProactiveConfigPublic;
export type ProactiveAuditLogRecord = Item & ProactiveAuditLogPublic;
export type PendingBriefingRecord = Item & PendingBriefingPublic;

export type ProactiveFeedbackStatsRecord = Item & {
  id: string;
  botId: string;
  sourceKey: string;
  consecutiveIgnores: number;
  lastEmittedAt: number;
  lastInteractedAt?: number;
  autoThrottled?: boolean;
  autoPaused?: boolean;
  updatedAt: number;
};

export interface ProactiveLoopUpdate {
  id: string;
  status: 'resolved' | 'dismissed';
  reason?: string;
}

export type StagedProactiveFeedback = Item & {
  id: string; // runId
  botId: string;
  sourceKind: Exclude<ProactiveTriggerKind, 'briefing'>;
  sourceKey: string;
  sourceLabel: string;
  intent?: ProactiveReachOutIntent;
  title: string;
  summary: string;
  reason?: string;
  dataSources: string[];
  actions: ProactiveProposalAction[];
  urgent?: boolean;
  nextDigest?: string;
  innerJournal?: string;
  loopUpdates?: ProactiveLoopUpdate[];
  stagedAt: number;
};

export type StagedBriefingQueueItem = Item & {
  id: string; // runId
  botId: string;
  sourceKind: Exclude<ProactiveTriggerKind, 'briefing'>;
  sourceKey: string;
  sourceLabel: string;
  title: string;
  summary: string;
  reason?: string;
  dataSources: string[];
  actions: ProactiveProposalAction[];
  innerJournal?: string;
  loopUpdates?: ProactiveLoopUpdate[];
  stagedAt: number;
};

export type LoopCaptureStateRecord = Item & {
  id: string; // botId
  botId: string;
  pendingSessionId?: string;
  lastTurnAt: number;
  lastCapturedAt: number;
};

type UsageLedgerRow = Item & {
  executorKind?: string;
  executorId?: string;
  trigger?: string;
  day?: string;
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  recordedAt?: number;
};

export interface ProactiveDomainOptions {
  getGlobalQuietHours?: () => QuietHoursConfig;
  now?: () => number;
  /** Idle duration after an interactive turn before open-loop capture runs (default 10m). */
  loopCaptureIdleMs?: number;
  onBriefingDelivered?: (params: {
    botId: string;
    botName: string;
    sessionId: string;
    count: number;
    title: string;
    summary: string;
    botNotificationLevel?: Bot['notificationLevel'];
  }) => void;
  onWatcherToggled?: (watcherId: string, enabled: boolean) => void;
  onScheduleChanged?: (scheduleId: string) => void;
  onSessionChanged?: (botId: string, sessionId: string) => void;
}

export function createProactiveDomain(store: Store, runs: Runs, bots: Bots, options: ProactiveDomainOptions = {}) {
  const nowFn = options.now ?? Date.now;
  const loopCaptureIdleMs = options.loopCaptureIdleMs ?? DEFAULT_LOOP_CAPTURE_IDLE_MS;
  const globalQuietHours = (): QuietHoursConfig => options.getGlobalQuietHours?.() ?? DEFAULT_QUIET_HOURS;

  function defaultConfig(botId: string): ProactiveConfigRecord {
    return {
      id: botId,
      version: 0,
      botId,
      enabled: false,
      rhythm: 'balanced',
      cadence: '4h',
      autoCaptureLoops: true,
      checklistItems: [],
      openLoops: [],
      dailyNotificationCap: DEFAULT_DAILY_NOTIFICATION_CAP,
      dailyTokenBudget: DEFAULT_DAILY_TOKEN_BUDGET,
      chatCooldownMinutes: DEFAULT_CHAT_COOLDOWN_MINUTES,
      updatedAt: 0,
    };
  }

  function hydrateRecord(raw: ProactiveConfigRecord): ProactiveConfigRecord {
    const cadence = normalizeCadence(raw.cadence, '4h');
    const rhythm = normalizeRhythm(raw.rhythm, cadence);
    return {
      ...raw,
      cadence,
      rhythm,
      autoCaptureLoops: raw.autoCaptureLoops !== false,
      checklistItems: Array.isArray(raw.checklistItems) ? raw.checklistItems : [],
      openLoops: Array.isArray(raw.openLoops) ? raw.openLoops : [],
      chatCooldownMinutes:
        typeof raw.chatCooldownMinutes === 'number' && Number.isFinite(raw.chatCooldownMinutes)
          ? raw.chatCooldownMinutes
          : DEFAULT_CHAT_COOLDOWN_MINUTES,
      ...(raw.innerJournal
        ? { innerJournal: raw.innerJournal }
        : raw.lastCheckDigest
          ? { innerJournal: raw.lastCheckDigest }
          : {}),
    };
  }

  function getConfig(botId: string): ProactiveConfigRecord {
    const stored = store.get<ProactiveConfigRecord>(PROACTIVE_CONFIGS_TABLE, botId);
    return stored ? hydrateRecord(stored) : defaultConfig(botId);
  }

  function effectiveQuietHours(botId: string): QuietHoursConfig {
    const cfg = getConfig(botId);
    if (cfg.activeHoursOverride) {
      return normalizeQuietHours(cfg.activeHoursOverride, globalQuietHours());
    }
    return globalQuietHours();
  }

  function ensurePrimaryChatSession(botId: string): Session {
    const existing = resolvePrimaryChatSession(store, botId);
    if (existing) return existing;
    return bots.handlers['conversations.create']({ botId, title: 'New conversation' }) as Session;
  }

  function todayDateKey(botId: string, nowMs = nowFn()): string {
    const qh = effectiveQuietHours(botId);
    return resolveLocalClockMinutes(nowMs, qh.timeZone).dateKey;
  }

  function computeDailyProactiveTokens(botId: string, nowMs = nowFn()): number {
    const dateKey = todayDateKey(botId, nowMs);
    const tz = effectiveQuietHours(botId).timeZone;
    const countedRunIds = new Set<string>();
    let total = 0;
    for (const row of store.list<UsageLedgerRow & { runId?: string }>(STORE_TABLES.usage_ledger)) {
      if (row.executorKind !== 'bot' || row.executorId !== botId) continue;
      const trig = row.trigger;
      if (trig !== 'proactive' && trig !== 'schedule') continue;
      if (row.day && row.day !== dateKey) continue;
      if (!row.day && typeof row.recordedAt === 'number') {
        const rowDate = resolveLocalClockMinutes(row.recordedAt, tz).dateKey;
        if (rowDate !== dateKey) continue;
      }
      const rowTotal =
        typeof row.totalTokens === 'number' && Number.isFinite(row.totalTokens)
          ? row.totalTokens
          : (typeof row.inputTokens === 'number' ? row.inputTokens : 0) +
            (typeof row.outputTokens === 'number' ? row.outputTokens : 0);
      total += Math.max(0, rowTotal);
      if (typeof row.runId === 'string' && row.runId) countedRunIds.add(row.runId);
    }
    for (const log of store.list<ProactiveAuditLogRecord>(PROACTIVE_AUDIT_LOGS_TABLE)) {
      if (log.botId !== botId || log.tokensUsed <= 0) continue;
      if (log.runId && countedRunIds.has(log.runId)) continue;
      const logDate = resolveLocalClockMinutes(log.createdAt, tz).dateKey;
      if (logDate === dateKey) total += log.tokensUsed;
    }
    return total;
  }

  function countTodayEmittedProactive(botId: string, nowMs = nowFn()): number {
    const dateKey = todayDateKey(botId, nowMs);
    const tz = effectiveQuietHours(botId).timeZone;
    let count = 0;
    for (const log of store.list<ProactiveAuditLogRecord>(PROACTIVE_AUDIT_LOGS_TABLE)) {
      if (log.botId !== botId) continue;
      if (log.outcome !== 'emitted' && log.outcome !== 'deferred_quiet_hours') continue;
      const logDate = resolveLocalClockMinutes(log.createdAt, tz).dateKey;
      if (logDate === dateKey) count += 1;
    }
    return count;
  }

  function pruneAuditLogs(botId: string, nowMs = nowFn()): void {
    const cutoff = nowMs - AUDIT_RETENTION_MS;
    const rows = store
      .list<ProactiveAuditLogRecord>(PROACTIVE_AUDIT_LOGS_TABLE)
      .filter((r) => r.botId === botId)
      .sort((a, b) => b.createdAt - a.createdAt);
    rows.forEach((row, index) => {
      if (index >= MAX_AUDIT_LOGS_PER_BOT || row.createdAt < cutoff) {
        store.remove(PROACTIVE_AUDIT_LOGS_TABLE, row.id);
      }
    });
  }

  function recordAudit(
    entry: Omit<ProactiveAuditLogPublic, 'id' | 'createdAt'> & { createdAt?: number },
  ): ProactiveAuditLogRecord {
    const nowMs = entry.createdAt ?? nowFn();
    const saved = store.put<ProactiveAuditLogRecord>(PROACTIVE_AUDIT_LOGS_TABLE, {
      ...entry,
      id: id(),
      toolsUsed: [...new Set(entry.toolsUsed)].slice(0, 30),
      dataSources: [...new Set(entry.dataSources)].slice(0, 12),
      tokensUsed: Math.max(0, Math.floor(entry.tokensUsed || 0)),
      createdAt: nowMs,
    });
    pruneAuditLogs(entry.botId, nowMs);
    return saved;
  }

  function stageFeedback(staged: StagedProactiveFeedback): void {
    store.put<StagedProactiveFeedback>(PROACTIVE_FEEDBACK_STAGE_TABLE, staged);
  }

  function consumeStagedFeedback(runId: string): StagedProactiveFeedback | undefined {
    const row = store.get<StagedProactiveFeedback>(PROACTIVE_FEEDBACK_STAGE_TABLE, runId);
    if (row) store.remove(PROACTIVE_FEEDBACK_STAGE_TABLE, runId);
    return row;
  }

  function stageBriefingQueue(staged: StagedBriefingQueueItem): void {
    store.put<StagedBriefingQueueItem>(PROACTIVE_BRIEFING_STAGE_TABLE, staged);
  }

  function consumeStagedBriefingQueue(runId: string): StagedBriefingQueueItem | undefined {
    const row = store.get<StagedBriefingQueueItem>(PROACTIVE_BRIEFING_STAGE_TABLE, runId);
    if (row) store.remove(PROACTIVE_BRIEFING_STAGE_TABLE, runId);
    return row;
  }

  function appendSystemChatNotice(
    botId: string,
    sessionId: string,
    messageText: string,
    uiBlocks?: UiBlock[],
    systemNotice?: { code: string; params?: Record<string, string | number> },
  ): void {
    store.transaction(() => {
      const session = store.get<Session>(STORE_TABLES.bot_sessions, sessionId);
      if (!session || session.botId !== botId) return;
      const nowMs = nowFn();
      const seq = session.nextSeq;
      store.put<Message>(STORE_TABLES.messages, {
        id: `proactive:${id()}`,
        botId,
        sessionId,
        role: 'assistant',
        text: messageText,
        seq,
        createdAt: nowMs,
        trigger: { kind: 'proactive_notice' },
        ...(systemNotice ? { systemNotice } : {}),
        ...(uiBlocks?.length ? { uiBlocks } : {}),
      });
      store.put<Session>(STORE_TABLES.bot_sessions, {
        ...session,
        nextSeq: seq + 1,
        updatedAt: nowMs,
        lastAssistantMessageAt: nowMs,
      });
    });
  }

  function hasActiveProactiveRun(botId: string): boolean {
    return store
      .list<Run>(STORE_TABLES.runs)
      .some(
        (r) =>
          r.request.executor.kind === 'bot' &&
          r.request.executor.id === botId &&
          r.request.trigger === 'proactive' &&
          (r.request.origin?.kind === 'heartbeat' ||
            r.request.origin?.kind === 'heartbeat_bootstrap' ||
            r.request.origin?.kind === 'loop_capture') &&
          r.status !== 'succeeded' &&
          r.status !== 'partial' &&
          r.status !== 'failed' &&
          r.status !== 'cancelled' &&
          r.status !== 'interrupted',
      );
  }

  function computeNextWake(cfg: ProactiveConfigRecord, nowMs: number): number | undefined {
    if (!cfg.enabled) return undefined;
    if (!hasActiveFocusOrLoop(cfg, nowMs)) return undefined;
    const qh = effectiveQuietHours(cfg.botId);
    const rhythm = normalizeRhythm(cfg.rhythm, cfg.cadence);
    const earliestLoop = earliestOpenLoopRevisitAt(cfg, nowMs);
    return computeNextRhythmWakeMs({
      nowMs,
      rhythm,
      quietHours: qh,
      earliestLoopRevisitAt: earliestLoop,
      jitterSeed: Math.floor(nowMs / 60_000) + cfg.version,
    });
  }

  function checkBudgetAndCap(
    botId: string,
    nowMs = nowFn(),
  ): {
    allowed: boolean;
    reason?: 'skipped_budget' | 'skipped_cap';
    usedTokens: number;
    budget: number;
    todayCount: number;
    cap: number;
  } {
    const cfg = getConfig(botId);
    const usedTokens = computeDailyProactiveTokens(botId, nowMs);
    const todayCount = countTodayEmittedProactive(botId, nowMs);
    if (cfg.dailyTokenBudget > 0 && usedTokens >= cfg.dailyTokenBudget) {
      const dateKey = todayDateKey(botId, nowMs);
      if (cfg.budgetPausedDate !== dateKey) {
        store.put<ProactiveConfigRecord>(PROACTIVE_CONFIGS_TABLE, {
          ...cfg,
          budgetPausedDate: dateKey,
          updatedAt: nowMs,
        });
        const session = resolvePrimaryChatSession(store, botId);
        if (session) {
          appendSystemChatNotice(
            botId,
            session.id,
            `Initiative wakeups for today paused after reaching the daily token budget (${usedTokens.toLocaleString()} / ${cfg.dailyTokenBudget.toLocaleString()} tokens). Manual conversations remain unaffected and wakeups resume tomorrow.`,
            undefined,
            {
              code: 'INITIATIVE_DAILY_BUDGET_PAUSED',
              params: {
                usedTokens: usedTokens.toLocaleString(),
                budget: cfg.dailyTokenBudget.toLocaleString(),
              },
            },
          );
        }
      }
      return {
        allowed: false,
        reason: 'skipped_budget',
        usedTokens,
        budget: cfg.dailyTokenBudget,
        todayCount,
        cap: cfg.dailyNotificationCap,
      };
    }
    if (cfg.dailyNotificationCap > 0 && todayCount >= cfg.dailyNotificationCap) {
      return {
        allowed: false,
        reason: 'skipped_cap',
        usedTokens,
        budget: cfg.dailyTokenBudget,
        todayCount,
        cap: cfg.dailyNotificationCap,
      };
    }
    return {
      allowed: true,
      usedTokens,
      budget: cfg.dailyTokenBudget,
      todayCount,
      cap: cfg.dailyNotificationCap,
    };
  }

  function deferToBriefing(params: {
    botId: string;
    sessionId: string;
    sourceKind: Exclude<ProactiveTriggerKind, 'briefing'>;
    sourceKey: string;
    sourceLabel: string;
    title: string;
    summary: string;
    dataSources: string[];
    actions?: ProactiveProposalAction[];
    deliverAfterMs: number;
  }): PendingBriefingRecord {
    const nowMs = nowFn();
    return store.put<PendingBriefingRecord>(PENDING_BRIEFINGS_TABLE, {
      id: id(),
      botId: params.botId,
      sessionId: params.sessionId,
      sourceKind: params.sourceKind,
      sourceKey: params.sourceKey,
      sourceLabel: params.sourceLabel,
      title: params.title.slice(0, 140),
      summary: params.summary.slice(0, 2000),
      dataSources: params.dataSources.slice(0, 8),
      ...(params.actions?.length ? { actions: params.actions.slice(0, 4) } : {}),
      createdAt: nowMs,
      deliverAfterMs: params.deliverAfterMs,
    });
  }

  function flushDueBriefings(nowMs = nowFn()): number {
    return flushDuePendingBriefings(
      {
        store,
        pendingBriefingsTable: PENDING_BRIEFINGS_TABLE,
        briefingRetentionMs: BRIEFING_RETENTION_MS,
        getConfig,
        effectiveQuietHours,
        ensurePrimaryChatSession,
        appendSystemChatNotice,
        onBriefingDelivered: options.onBriefingDelivered,
      },
      nowMs,
    );
  }

  /**
   * Self-heals stale `bootstrapStatus: 'running'` left behind by an unclean process exit
   * when no proactive run is actually active and more than 2 minutes have elapsed.
   */
  function healStuckBootstrapIfNeeded(botId: string, nowMs: number): ProactiveConfigRecord {
    const cfg = getConfig(botId);
    if (cfg.bootstrapStatus !== 'running') return cfg;
    if (hasActiveProactiveRun(botId)) return cfg;
    if (nowMs - cfg.updatedAt <= 2 * 60_000) return cfg;
    return store.transaction(() => {
      const fresh = getConfig(botId);
      if (fresh.bootstrapStatus !== 'running' || hasActiveProactiveRun(botId)) return fresh;
      const next: ProactiveConfigRecord = {
        ...fresh,
        version: fresh.version + 1,
        bootstrapStatus: hasActiveFocusOrLoop(fresh, nowMs) ? 'ready' : 'failed',
        bootstrapError: hasActiveFocusOrLoop(fresh, nowMs) ? undefined : 'Bootstrap interrupted',
        nextCheckAt: hasActiveFocusOrLoop(fresh, nowMs) ? computeNextWake(fresh, nowMs) : undefined,
        updatedAt: nowMs,
      };
      return store.put<ProactiveConfigRecord>(PROACTIVE_CONFIGS_TABLE, next);
    });
  }

  function settleRun(run: Run, options?: { hasDeliverableAttachments?: boolean }) {
    return settleProactiveRun(
      {
        store,
        nowFn,
        proactiveConfigsTable: PROACTIVE_CONFIGS_TABLE,
        getConfig,
        effectiveQuietHours,
        ensurePrimaryChatSession,
        computeNextWake,
        recordAudit,
        consumeStagedFeedback,
        consumeStagedBriefingQueue,
        deferToBriefing,
      },
      run,
      options,
    );
  }

  const runStarterDeps = {
    store,
    runs,
    nowFn,
    proactiveConfigsTable: PROACTIVE_CONFIGS_TABLE,
    loopCaptureStateTable: PROACTIVE_LOOP_CAPTURE_STATE_TABLE,
    getConfig,
    effectiveQuietHours,
    ensurePrimaryChatSession,
    hasActiveProactiveRun,
    computeNextWake,
    computeDailyProactiveTokens,
    countTodayEmittedProactive,
    recordAudit,
  };

  function startBootstrap(botId: string, manual = false): { started: boolean; runId?: string; reason?: string } {
    return startProactiveBootstrap(runStarterDeps, botId, manual);
  }

  function startLoopCapture(botId: string, sessionId: string): { started: boolean; runId?: string } {
    return startProactiveLoopCapture(runStarterDeps, botId, sessionId);
  }

  function onInteractiveTurnSettled(botId: string, sessionId?: string): void {
    const cfg = getConfig(botId);
    if (!cfg.enabled || cfg.autoCaptureLoops === false) return;
    const nowMs = nowFn();
    const candidateSession = sessionId
      ? store.get<Session>(STORE_TABLES.bot_sessions, sessionId)
      : resolvePrimaryChatSession(store, botId);
    if (!isOwnerPrivateChatSession(candidateSession) || candidateSession.botId !== botId) return;
    if (isSessionInPrivacyIsolatedProject(store, candidateSession)) return;
    const prev = store.get<LoopCaptureStateRecord>(PROACTIVE_LOOP_CAPTURE_STATE_TABLE, botId);
    store.put<LoopCaptureStateRecord>(PROACTIVE_LOOP_CAPTURE_STATE_TABLE, {
      id: botId,
      botId,
      pendingSessionId: candidateSession.id,
      lastTurnAt: nowMs,
      lastCapturedAt: prev?.lastCapturedAt ?? 0,
    });
  }

  function startHeartbeatCheck(botId: string, manual = false): { started: boolean; runId?: string; reason?: string } {
    const bot = store.get<Bot>(STORE_TABLES.bots, botId);
    if (!bot || bot.archived) return { started: false, reason: 'BOT_UNAVAILABLE' };
    const nowMs = nowFn();
    let cfg = getConfig(botId);

    // Expire stale open loops first so empty-ledger detection is accurate.
    const prunedLoops = pruneOpenLoops(cfg.openLoops ?? [], nowMs);
    if (prunedLoops.length !== (cfg.openLoops ?? []).length) {
      cfg = store.put<ProactiveConfigRecord>(PROACTIVE_CONFIGS_TABLE, {
        ...cfg,
        openLoops: prunedLoops,
        updatedAt: nowMs,
      });
    }

    const activeItems = cfg.checklistItems.filter((item) => item.enabled);
    const activeLoops = getActiveOpenLoops(cfg, nowMs);
    if (activeItems.length === 0 && activeLoops.length === 0) {
      if (manual) {
        return startBootstrap(botId, true);
      }
      // Clear nextCheckAt so tick() stops spinning every 30s on an empty ledger.
      if (cfg.nextCheckAt !== undefined) {
        store.put<ProactiveConfigRecord>(PROACTIVE_CONFIGS_TABLE, {
          ...cfg,
          nextCheckAt: undefined,
          updatedAt: nowMs,
        });
      }
      return { started: false, reason: 'EMPTY_CHECKLIST' };
    }

    const qh = effectiveQuietHours(botId);
    if (!manual && isInQuietHours(nowMs, qh)) {
      const nextAt = nextQuietWindowEndMs(nowMs, qh);
      store.put<ProactiveConfigRecord>(PROACTIVE_CONFIGS_TABLE, { ...cfg, nextCheckAt: nextAt, updatedAt: nowMs });
      return { started: false, reason: 'QUIET_HOURS' };
    }

    const cooldown = isInChatCooldown(store, botId, nowMs, cfg.chatCooldownMinutes ?? DEFAULT_CHAT_COOLDOWN_MINUTES);
    if (!manual && cooldown.inCooldown) {
      const nextAt = Math.max(nowMs + 5 * 60_000, cooldown.resumeAtMs ?? nowMs + 15 * 60_000);
      store.put<ProactiveConfigRecord>(PROACTIVE_CONFIGS_TABLE, { ...cfg, nextCheckAt: nextAt, updatedAt: nowMs });
      return { started: false, reason: 'CHAT_COOLDOWN' };
    }

    if (hasActiveProactiveRun(botId)) return { started: false, reason: 'PREVIOUS_CHECK_ACTIVE' };

    if (!manual) {
      const gate = checkBudgetAndCap(botId, nowMs);
      if (!gate.allowed) {
        recordAudit({
          botId,
          triggerKind: 'heartbeat',
          sourceLabel: 'Initiative',
          outcome: gate.reason ?? 'skipped_budget',
          reason:
            gate.reason === 'skipped_budget'
              ? `Daily token budget reached (${gate.usedTokens}/${gate.budget})`
              : `Daily proactive cap reached (${gate.todayCount}/${gate.cap})`,
          toolsUsed: [],
          dataSources: [],
          tokensUsed: 0,
        });
        store.transaction(() => {
          const fresh = getConfig(botId);
          store.put<ProactiveConfigRecord>(PROACTIVE_CONFIGS_TABLE, {
            ...fresh,
            version: fresh.version + 1,
            // Jump directly to tomorrow's first active window so daily cap/budget pause never spams logs today.
            nextCheckAt: nextDayActiveWindowMs(nowMs, qh),
            updatedAt: nowMs,
          });
        });
        return { started: false, reason: gate.reason };
      }
    }

    const session = ensurePrimaryChatSession(botId);
    const unreadProactive = hasUnreadProactiveMessage(store, botId);
    const contextPacket = buildProactiveContextPacket({
      store,
      bot,
      nowMs,
      todayReachOuts: countTodayEmittedProactive(botId, nowMs),
      dailyCap: cfg.dailyNotificationCap,
      lastUserMessageAt: cooldown.lastUserMessageAt,
      hasUnreadProactive: unreadProactive,
      timeZone: qh.timeZone,
    });
    const instruction = buildHeartbeatInstruction({
      bot,
      activeItems,
      activeLoops,
      innerJournal: cfg.innerJournal ?? cfg.lastCheckDigest,
      contextPacket,
    });

    try {
      const run = runs.start({
        requestId: `heartbeat:${botId}:${nowMs}:${id().slice(0, 8)}`,
        trigger: 'proactive',
        executor: { kind: 'bot', id: botId },
        target: { sessionId: session.id },
        input: {
          instruction,
          historyScope: 'none',
          silentByDefault: !manual,
        },
        origin: {
          kind: 'heartbeat',
          unattended: true,
          readOnlyOnly: true,
          manual,
          hasUnreadProactive: unreadProactive,
          sourceLabel: 'Initiative',
        },
        ...(cfg.modelOverride ? { modelOverride: cfg.modelOverride as ModelSelection } : {}),
      });

      store.transaction(() => {
        const fresh = getConfig(botId);
        store.put<ProactiveConfigRecord>(PROACTIVE_CONFIGS_TABLE, {
          ...fresh,
          version: fresh.version + 1,
          lastCheckAt: nowMs,
          nextCheckAt: computeNextWake(fresh, nowMs),
          updatedAt: nowMs,
        });
      });

      return { started: true, runId: run.id };
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'PROACTIVE_START_FAILED';
      store.transaction(() => {
        const fresh = getConfig(botId);
        const failures = (fresh.consecutiveFailures ?? 0) + 1;
        let backoffTarget = nowMs + computeFailureBackoffMs(failures);
        if (qh.enabled && isInQuietHours(backoffTarget, qh)) {
          backoffTarget = nextQuietWindowEndMs(backoffTarget, qh) + 5 * 60_000;
        }
        store.put<ProactiveConfigRecord>(PROACTIVE_CONFIGS_TABLE, {
          ...fresh,
          version: fresh.version + 1,
          consecutiveFailures: failures,
          nextCheckAt: backoffTarget,
          updatedAt: nowMs,
        });
      });
      recordAudit({
        botId,
        triggerKind: 'heartbeat',
        sourceLabel: 'Initiative',
        outcome: 'failed',
        reason: msg.slice(0, 200),
        toolsUsed: [],
        dataSources: [],
        tokensUsed: 0,
      });
      return { started: false, reason: msg };
    }
  }

  function tick(nowMs = nowFn()): void {
    try {
      flushDueBriefings(nowMs);
    } catch {
      // Isolate briefing flush failures so scheduled heartbeats still advance.
    }

    // 1. Trigger post-chat idle open-loop capture for bots with pending interactive turns.
    for (const state of store.list<LoopCaptureStateRecord>(PROACTIVE_LOOP_CAPTURE_STATE_TABLE)) {
      if (!state.pendingSessionId) continue;
      if (nowMs - state.lastTurnAt < loopCaptureIdleMs) continue;
      try {
        startLoopCapture(state.botId, state.pendingSessionId);
      } catch {
        // Isolate per-BOT loop capture errors so other BOTs remain unaffected.
      }
    }

    // 2. Wake due Initiative bots without spinning on empty ledgers.
    for (const rawCfg of store.list<ProactiveConfigRecord>(PROACTIVE_CONFIGS_TABLE)) {
      let cfg = hydrateRecord(rawCfg);
      if (!cfg.enabled) continue;
      if (cfg.bootstrapStatus === 'running') {
        cfg = healStuckBootstrapIfNeeded(cfg.botId, nowMs);
        if (cfg.bootstrapStatus === 'running') continue;
      }
      if (!hasActiveFocusOrLoop(cfg, nowMs)) {
        // Ensure stale nextCheckAt is cleared once instead of spinning every 30s.
        if (cfg.nextCheckAt !== undefined) {
          store.put<ProactiveConfigRecord>(PROACTIVE_CONFIGS_TABLE, {
            ...cfg,
            nextCheckAt: undefined,
            updatedAt: nowMs,
          });
        }
        continue;
      }
      if (cfg.nextCheckAt && cfg.nextCheckAt > nowMs) continue;
      try {
        startHeartbeatCheck(cfg.botId, false);
      } catch {
        // Isolate per-BOT heartbeat start errors so remaining BOTs are never starved.
      }
    }
  }

  function buildConfigView(botId: string, nowMs = nowFn()) {
    const cfg = healStuckBootstrapIfNeeded(botId, nowMs);
    const quietHours = effectiveQuietHours(botId);
    const dailyTokensUsed = computeDailyProactiveTokens(botId, nowMs);
    const todayNotificationCount = countTodayEmittedProactive(botId, nowMs);
    const activeFocusCount = cfg.checklistItems.filter((item) => item.enabled).length;
    const openLoopCount = getActiveOpenLoops(cfg, nowMs).length;
    const readinessState = resolveReadinessState({
      cfg,
      nowMs,
      quietHours,
      dailyTokensUsed,
      todayNotificationCount,
    });
    return {
      ...cfg,
      readinessState,
      activeFocusCount,
      openLoopCount,
      dailyTokensUsed,
      todayNotificationCount,
      effectiveQuietHours: quietHours,
    };
  }

  const handlers: Handlers = {
    'proactive.getConfig': (input) => {
      const botId = text(input.botId ?? input.id, 'botId', 200);
      bots.get(botId);
      return buildConfigView(botId);
    },

    'proactive.saveConfig': (input) => {
      const botId = text(input.botId ?? input.id, 'botId', 200);
      let shouldBootstrap = false;
      const saved = store.transaction(() => {
        bots.active(botId);
        const prev = getConfig(botId);
        if (prev.version > 0 && input.expectedVersion !== undefined) {
          version(prev, input.expectedVersion);
        }
        const nowMs = nowFn();
        const enabled = input.enabled === undefined ? prev.enabled : bool(input.enabled, 'enabled');

        // Keep rhythm and legacy cadence synchronized regardless of which field the caller sent.
        let rhythm: ProactiveRhythm;
        let cadence: ProactiveCadence;
        if (input.rhythm !== undefined) {
          rhythm = normalizeRhythm(input.rhythm, prev.cadence);
          cadence =
            input.cadence !== undefined
              ? normalizeCadence(input.cadence, rhythmToCadence(rhythm))
              : rhythmToCadence(rhythm);
        } else if (input.cadence !== undefined) {
          cadence = normalizeCadence(input.cadence, prev.cadence);
          rhythm = cadenceToRhythm(cadence);
        } else {
          cadence = prev.cadence;
          rhythm = normalizeRhythm(prev.rhythm, cadence);
        }

        const autoCaptureLoops =
          input.autoCaptureLoops === undefined
            ? prev.autoCaptureLoops !== false
            : bool(input.autoCaptureLoops, 'autoCaptureLoops');
        const checklistItems =
          input.checklistItems !== undefined ? normalizeChecklist(input.checklistItems, nowMs) : prev.checklistItems;
        const openLoops =
          input.openLoops !== undefined
            ? normalizeOpenLoops(input.openLoops, nowMs)
            : pruneOpenLoops(prev.openLoops ?? [], nowMs);
        const dailyNotificationCap =
          typeof input.dailyNotificationCap === 'number' && Number.isFinite(input.dailyNotificationCap)
            ? Math.max(1, Math.min(50, Math.floor(input.dailyNotificationCap)))
            : prev.dailyNotificationCap;
        const dailyTokenBudget =
          typeof input.dailyTokenBudget === 'number' && Number.isFinite(input.dailyTokenBudget)
            ? Math.max(10_000, Math.min(10_000_000, Math.floor(input.dailyTokenBudget)))
            : prev.dailyTokenBudget;
        const chatCooldownMinutes =
          typeof input.chatCooldownMinutes === 'number' && Number.isFinite(input.chatCooldownMinutes)
            ? Math.max(0, Math.min(240, Math.floor(input.chatCooldownMinutes)))
            : (prev.chatCooldownMinutes ?? DEFAULT_CHAT_COOLDOWN_MINUTES);
        const activeHoursOverride =
          input.activeHoursOverride === null
            ? undefined
            : input.activeHoursOverride !== undefined
              ? normalizeQuietHours(input.activeHoursOverride, globalQuietHours())
              : prev.activeHoursOverride;
        const modelOverride =
          input.modelOverride === null
            ? undefined
            : input.modelOverride && typeof input.modelOverride === 'object' && !Array.isArray(input.modelOverride)
              ? (input.modelOverride as Data)
              : prev.modelOverride;

        const hasFocusNow = hasActiveFocusOrLoop({ checklistItems, openLoops }, nowMs);
        const cadenceChanged = cadence !== prev.cadence || rhythm !== prev.rhythm;

        // Warm-bootstrap automatically when turning Initiative ON for the first time with an empty ledger.
        shouldBootstrap = Boolean(enabled && !prev.enabled && !hasFocusNow && !prev.bootstrappedAt);

        const effectiveQh = activeHoursOverride ?? globalQuietHours();
        const earliestLoop = earliestOpenLoopRevisitAt({ openLoops }, nowMs);
        const usedTokensToday = computeDailyProactiveTokens(botId, nowMs);
        const emittedToday = countTodayEmittedProactive(botId, nowMs);
        const budgetLifted = dailyTokenBudget > prev.dailyTokenBudget && usedTokensToday < dailyTokenBudget;
        const capLifted = dailyNotificationCap > prev.dailyNotificationCap && emittedToday < dailyNotificationCap;
        const nextBudgetPausedDate =
          prev.budgetPausedDate && usedTokensToday >= dailyTokenBudget ? prev.budgetPausedDate : undefined;

        const computedWake = computeNextRhythmWakeMs({
          nowMs,
          rhythm,
          quietHours: effectiveQh,
          earliestLoopRevisitAt: earliestLoop,
          jitterSeed: Math.floor(nowMs / 60_000) + prev.version + 1,
        });
        const nextCheckAt =
          !enabled || !hasFocusNow
            ? undefined
            : prev.enabled &&
                prev.nextCheckAt &&
                prev.nextCheckAt > nowMs &&
                !cadenceChanged &&
                !budgetLifted &&
                !capLifted
              ? earliestLoop !== undefined && computedWake < prev.nextCheckAt
                ? computedWake
                : prev.nextCheckAt
              : computedWake;

        // Clear stale bootstrap failure when disabling Initiative or once the user manually adds focus.
        const nextBootstrapStatus = !enabled
          ? 'idle'
          : hasFocusNow && prev.bootstrapStatus === 'failed'
            ? 'ready'
            : prev.bootstrapStatus;
        const nextBootstrapError =
          !enabled || (hasFocusNow && prev.bootstrapStatus === 'failed') ? undefined : prev.bootstrapError;

        const nextRecord: ProactiveConfigRecord = {
          id: botId,
          version: prev.version + 1,
          botId,
          enabled,
          rhythm,
          cadence,
          autoCaptureLoops,
          checklistItems,
          openLoops,
          dailyNotificationCap,
          dailyTokenBudget,
          chatCooldownMinutes,
          ...(modelOverride ? { modelOverride } : {}),
          ...(activeHoursOverride ? { activeHoursOverride } : {}),
          ...(prev.innerJournal ? { innerJournal: prev.innerJournal } : {}),
          ...(prev.lastCheckAt ? { lastCheckAt: prev.lastCheckAt } : {}),
          ...(prev.lastReachOutAt ? { lastReachOutAt: prev.lastReachOutAt } : {}),
          ...(prev.lastCheckDigest ? { lastCheckDigest: prev.lastCheckDigest } : {}),
          ...(prev.bootstrappedAt ? { bootstrappedAt: prev.bootstrappedAt } : {}),
          ...(nextBootstrapStatus ? { bootstrapStatus: nextBootstrapStatus } : {}),
          ...(nextBootstrapError ? { bootstrapError: nextBootstrapError } : {}),
          ...(nextBudgetPausedDate ? { budgetPausedDate: nextBudgetPausedDate } : {}),
          ...(prev.consecutiveFailures ? { consecutiveFailures: prev.consecutiveFailures } : {}),
          ...(nextCheckAt ? { nextCheckAt } : {}),
          updatedAt: nowMs,
        };
        return store.put<ProactiveConfigRecord>(PROACTIVE_CONFIGS_TABLE, nextRecord);
      });

      let bootstrapTriggered = false;
      if (shouldBootstrap) {
        const boot = startBootstrap(botId, false);
        bootstrapTriggered = boot.started;
      }

      return {
        ...buildConfigView(botId),
        version: store.get<ProactiveConfigRecord>(PROACTIVE_CONFIGS_TABLE, botId)?.version ?? saved.version,
        bootstrapTriggered,
      };
    },

    'proactive.bootstrapNow': (input) => {
      const botId = text(input.botId ?? input.id, 'botId', 200);
      bots.active(botId);
      const res = startBootstrap(botId, true);
      if (!res.started) {
        throw new HostError(res.reason || 'PROACTIVE_BOOTSTRAP_UNAVAILABLE');
      }
      return res;
    },

    'proactive.manageLoop': (input) =>
      store.transaction(() => {
        const botId = text(input.botId ?? input.id, 'botId', 200);
        const loopId = text(input.loopId, 'loopId', 80);
        const action = text(input.action, 'action', 40);
        bots.active(botId);
        const cfg = getConfig(botId);
        if (cfg.version > 0 && input.expectedVersion !== undefined) {
          version(cfg, input.expectedVersion);
        }
        const nowMs = nowFn();
        const target = (cfg.openLoops ?? []).find((l) => l.id === loopId);
        if (!target) throw new HostError('PROACTIVE_LOOP_NOT_FOUND');

        const nextItems = [...cfg.checklistItems];
        let nextLoops = [...(cfg.openLoops ?? [])];

        if (action === 'dismiss' || action === 'resolve') {
          nextLoops = nextLoops.map((l) =>
            l.id === loopId
              ? {
                  ...l,
                  status: action === 'dismiss' ? ('dismissed' as const) : ('resolved' as const),
                  updatedAt: nowMs,
                }
              : l,
          );
        } else if (action === 'promote') {
          if (nextItems.length >= MAX_CHECKLIST_ITEMS) throw new HostError('PROACTIVE_CHECKLIST_LIMIT');
          const alreadyExists = nextItems.some(
            (i) => i.text.trim().toLowerCase() === target.title.trim().toLowerCase(),
          );
          if (!alreadyExists) {
            nextItems.push({
              id: id(),
              text: target.title,
              enabled: true,
              origin: 'promoted',
              createdAt: nowMs,
              updatedAt: nowMs,
            });
          }
          nextLoops = nextLoops.map((l) =>
            l.id === loopId ? { ...l, status: 'resolved' as const, updatedAt: nowMs } : l,
          );
        } else {
          throw new HostError('INVALID_FIELD', { field: 'action' });
        }

        const pruned = pruneOpenLoops(nextLoops, nowMs);
        const updated: ProactiveConfigRecord = {
          ...cfg,
          version: cfg.version + 1,
          checklistItems: nextItems,
          openLoops: pruned,
          updatedAt: nowMs,
        };
        updated.nextCheckAt = computeNextWake(updated, nowMs);
        store.put<ProactiveConfigRecord>(PROACTIVE_CONFIGS_TABLE, updated);
        return buildConfigView(botId, nowMs);
      }),

    'proactive.listAuditLogs': (input) => {
      const botId = text(input.botId ?? input.id, 'botId', 200);
      bots.get(botId);
      const limit =
        typeof input.limit === 'number' && Number.isFinite(input.limit)
          ? Math.max(1, Math.min(100, Math.floor(input.limit)))
          : 30;
      return store
        .list<ProactiveAuditLogRecord>(PROACTIVE_AUDIT_LOGS_TABLE)
        .filter((row) => row.botId === botId)
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, limit);
    },

    'proactive.listBriefings': (input) => {
      const botId = optionalText(input.botId, 'botId', 200);
      return store
        .list<PendingBriefingRecord>(PENDING_BRIEFINGS_TABLE)
        .filter((row) => !row.deliveredAt && (!botId || row.botId === botId))
        .sort((a, b) => a.deliverAfterMs - b.deliverAfterMs);
    },

    'proactive.runCheckNow': (input) => {
      const botId = text(input.botId ?? input.id, 'botId', 200);
      bots.active(botId);
      const res = startHeartbeatCheck(botId, true);
      if (!res.started) {
        throw new HostError(res.reason || 'PROACTIVE_CHECK_UNAVAILABLE');
      }
      return res;
    },

    'proactive.feedbackAction': (input) =>
      handleProactiveFeedbackAction(
        {
          store,
          bots,
          nowFn,
          proactiveConfigsTable: PROACTIVE_CONFIGS_TABLE,
          feedbackStatsTable: PROACTIVE_FEEDBACK_STATS_TABLE,
          getConfig,
          computeNextWake,
          appendSystemChatNotice,
          onWatcherToggled: options.onWatcherToggled,
          onScheduleChanged: options.onScheduleChanged,
          onSessionChanged: options.onSessionChanged,
        },
        input,
      ),
  };

  return {
    handlers,
    getConfig,
    effectiveQuietHours,
    checkBudgetAndCap,
    recordAudit,
    stageFeedback,
    stageBriefingQueue,
    settleRun,
    startBootstrap,
    startHeartbeatCheck,
    onInteractiveTurnSettled,
    flushDueBriefings,
    tick,
    computeDailyProactiveTokens,
    countTodayEmittedProactive,
  };
}

export type ProactiveDomain = ReturnType<typeof createProactiveDomain>;
