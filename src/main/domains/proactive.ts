import {
  cadenceToIntervalMs,
  DEFAULT_QUIET_HOURS,
  isInQuietHours,
  nextQuietWindowEndMs,
  normalizeProactiveFeedbackBlock,
  normalizeQuietHours,
  resolveLocalClockMinutes,
  stepDownCadence,
  type PendingBriefingPublic,
  type ProactiveAuditLogPublic,
  type ProactiveCadence,
  type ProactiveChecklistItem,
  type ProactiveConfigPublic,
  type ProactiveFeedbackUiBlock,
  type ProactiveProposalAction,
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
import type { Bots, Bot, Message, Session } from './bots';
import { bool, id, optionalText, text, version } from './common';

export const PROACTIVE_CONFIGS_TABLE = 'proactive_configs';
export const PROACTIVE_AUDIT_LOGS_TABLE = 'proactive_audit_logs';
export const PENDING_BRIEFINGS_TABLE = 'pending_briefings';
export const PROACTIVE_FEEDBACK_STATS_TABLE = 'proactive_feedback_stats';
export const PROACTIVE_FEEDBACK_STAGE_TABLE = 'proactive_feedback_stage';

const MAX_CHECKLIST_ITEMS = 20;
const MAX_AUDIT_LOGS_PER_BOT = 200;
const AUDIT_RETENTION_MS = 7 * 24 * 60 * 60_000;
const BRIEFING_RETENTION_MS = 7 * 24 * 60 * 60_000;
const IGNORE_STREAK_THRESHOLD = 3;
const DEFAULT_DAILY_NOTIFICATION_CAP = 5;
const DEFAULT_DAILY_TOKEN_BUDGET = 200_000;

export type ProactiveConfigRecord = Item & ProactiveConfigPublic;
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

export type StagedProactiveFeedback = Item & {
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
  urgent?: boolean;
  nextDigest?: string;
  stagedAt: number;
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

const VALID_CADENCES = new Set<ProactiveCadence>(['1h', '2h', '4h', 'twice_daily']);

function normalizeCadence(raw: unknown, fallback: ProactiveCadence = '2h'): ProactiveCadence {
  if (typeof raw === 'string' && VALID_CADENCES.has(raw as ProactiveCadence)) {
    return raw as ProactiveCadence;
  }
  return fallback;
}

function normalizeChecklist(raw: unknown): ProactiveChecklistItem[] {
  if (!Array.isArray(raw)) return [];
  const out: ProactiveChecklistItem[] = [];
  const seen = new Set<string>();
  const now = Date.now();
  for (const entry of raw.slice(0, MAX_CHECKLIST_ITEMS)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const textVal = typeof rec.text === 'string' ? rec.text.trim().slice(0, 400) : '';
    if (!textVal) continue;
    const itemId =
      typeof rec.id === 'string' && rec.id.trim() && !seen.has(rec.id.trim()) ? rec.id.trim().slice(0, 80) : id();
    seen.add(itemId);
    out.push({
      id: itemId,
      text: textVal,
      enabled: rec.enabled !== false,
      ...(typeof rec.ignoredStreak === 'number' && rec.ignoredStreak > 0
        ? { ignoredStreak: Math.min(99, Math.floor(rec.ignoredStreak)) }
        : {}),
      ...(typeof rec.pausedReason === 'string' && rec.pausedReason.trim()
        ? { pausedReason: rec.pausedReason.trim().slice(0, 160) }
        : {}),
      updatedAt: typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : now,
    });
  }
  return out;
}

export interface ProactiveDomainOptions {
  getGlobalQuietHours?: () => QuietHoursConfig;
  now?: () => number;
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
}

export function createProactiveDomain(store: Store, runs: Runs, bots: Bots, options: ProactiveDomainOptions = {}) {
  const nowFn = options.now ?? Date.now;
  const globalQuietHours = (): QuietHoursConfig => options.getGlobalQuietHours?.() ?? DEFAULT_QUIET_HOURS;

  function defaultConfig(botId: string): ProactiveConfigRecord {
    return {
      id: botId,
      version: 0,
      botId,
      enabled: false,
      cadence: '2h',
      checklistItems: [],
      dailyNotificationCap: DEFAULT_DAILY_NOTIFICATION_CAP,
      dailyTokenBudget: DEFAULT_DAILY_TOKEN_BUDGET,
      updatedAt: 0,
    };
  }

  function getConfig(botId: string): ProactiveConfigRecord {
    return store.get<ProactiveConfigRecord>(PROACTIVE_CONFIGS_TABLE, botId) ?? defaultConfig(botId);
  }

  function effectiveQuietHours(botId: string): QuietHoursConfig {
    const cfg = getConfig(botId);
    if (cfg.activeHoursOverride) {
      return normalizeQuietHours(cfg.activeHoursOverride, globalQuietHours());
    }
    return globalQuietHours();
  }

  function resolvePrimaryChatSession(botId: string): Session | undefined {
    const sessions = store
      .list<Session>('bot_sessions')
      .filter((s) => s.botId === botId && !s.archived && s.purpose === 'chat')
      .sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.updatedAt - a.updatedAt);
    return sessions[0];
  }

  function ensurePrimaryChatSession(botId: string): Session {
    const existing = resolvePrimaryChatSession(botId);
    if (existing) return existing;
    const created = bots.handlers['conversations.create']({ botId, title: 'New conversation' }) as Session;
    return created;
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
    for (const row of store.list<UsageLedgerRow & { runId?: string }>('usage_ledger')) {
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
    // Always include audit-log recorded tokens (covers webhooks and lightweight/test providers) without double-counting ledger runs.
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
    let count = 0;
    for (const log of store.list<ProactiveAuditLogRecord>(PROACTIVE_AUDIT_LOGS_TABLE)) {
      if (log.botId !== botId) continue;
      if (log.outcome !== 'emitted' && log.outcome !== 'deferred_quiet_hours') continue;
      const logDate = resolveLocalClockMinutes(log.createdAt, effectiveQuietHours(botId).timeZone).dateKey;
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

  function appendSystemChatNotice(botId: string, sessionId: string, messageText: string, uiBlocks?: UiBlock[]): void {
    const session = store.get<Session>('bot_sessions', sessionId);
    if (!session || session.botId !== botId) return;
    const nowMs = nowFn();
    const nextSeq = session.nextSeq + 1;
    store.put<Message>('messages', {
      id: `proactive:${id()}`,
      botId,
      sessionId,
      role: 'assistant',
      text: messageText,
      seq: nextSeq,
      createdAt: nowMs,
      trigger: { kind: 'proactive_notice' },
      ...(uiBlocks?.length ? { uiBlocks } : {}),
    });
    store.put<Session>('bot_sessions', {
      ...session,
      nextSeq,
      updatedAt: nowMs,
      lastAssistantMessageAt: nowMs,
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
        const session = resolvePrimaryChatSession(botId);
        if (session) {
          appendSystemChatNotice(
            botId,
            session.id,
            `Proactive checks for today paused after reaching the daily token budget (${usedTokens.toLocaleString()} / ${cfg.dailyTokenBudget.toLocaleString()} tokens). Manual conversations remain unaffected and checks resume tomorrow.`,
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
    const cutoff = nowMs - BRIEFING_RETENTION_MS;
    const pendingByTarget = new Map<string, PendingBriefingRecord[]>();
    for (const row of store.list<PendingBriefingRecord>(PENDING_BRIEFINGS_TABLE)) {
      if (row.deliveredAt) {
        if (row.deliveredAt < cutoff) store.remove(PENDING_BRIEFINGS_TABLE, row.id);
        continue;
      }
      if (row.deliverAfterMs > nowMs) continue;
      // Double-check the BOT is no longer inside Quiet Hours before delivering.
      const qh = effectiveQuietHours(row.botId);
      if (isInQuietHours(nowMs, qh)) continue;
      const key = `${row.botId}:${row.sessionId}`;
      const bucket = pendingByTarget.get(key) ?? [];
      bucket.push(row);
      pendingByTarget.set(key, bucket);
    }

    let deliveredBatches = 0;
    for (const items of pendingByTarget.values()) {
      items.sort((a, b) => a.createdAt - b.createdAt);
      const first = items[0]!;
      const bot = store.get<Bot>('bots', first.botId);
      if (!bot || bot.archived) {
        for (const item of items) store.remove(PENDING_BRIEFINGS_TABLE, item.id);
        continue;
      }
      const lines = items.map((item, idx) => `${idx + 1}. **${item.title}** _(${item.sourceLabel})_\n${item.summary}`);
      const body =
        items.length === 1
          ? `**${first.title}**\n\n${first.summary}`
          : `**Morning briefing · ${items.length} updates collected during quiet hours**\n\n${lines.join('\n\n')}`;
      const dataSources = [...new Set(items.flatMap((i) => i.dataSources))].slice(0, 8);
      const actions = items.flatMap((i) => i.actions ?? []).slice(0, 4);
      const block: ProactiveFeedbackUiBlock = {
        id: `proactive-briefing:${id()}`,
        kind: 'proactive_feedback',
        sourceKind: 'briefing',
        sourceKey: `briefing:${first.botId}`,
        sourceLabel: items.length === 1 ? first.sourceLabel : `Briefing (${items.length})`,
        reason: 'Collected during quiet hours',
        dataSources,
        actions,
        feedbackState: 'active',
        createdAt: nowMs,
      };
      const targetSession =
        store.get<Session>('bot_sessions', first.sessionId) ?? ensurePrimaryChatSession(first.botId);
      appendSystemChatNotice(first.botId, targetSession.id, body, [block]);
      for (const item of items) {
        store.put<PendingBriefingRecord>(PENDING_BRIEFINGS_TABLE, { ...item, deliveredAt: nowMs });
      }
      options.onBriefingDelivered?.({
        botId: first.botId,
        botName: bot.name,
        sessionId: targetSession.id,
        count: items.length,
        title: items.length === 1 ? first.title : `Morning briefing (${items.length})`,
        summary:
          items.length === 1 ? first.summary.slice(0, 180) : `${items.length} updates collected during quiet hours`,
        botNotificationLevel: bot.notificationLevel,
      });
      deliveredBatches += 1;
    }
    return deliveredBatches;
  }

  function startHeartbeatCheck(botId: string, manual = false): { started: boolean; runId?: string; reason?: string } {
    const bot = store.get<Bot>('bots', botId);
    if (!bot || bot.archived) return { started: false, reason: 'BOT_UNAVAILABLE' };
    const cfg = getConfig(botId);
    const activeItems = cfg.checklistItems.filter((item) => item.enabled);
    if (activeItems.length === 0) {
      return { started: false, reason: 'EMPTY_CHECKLIST' };
    }
    const nowMs = nowFn();
    const qh = effectiveQuietHours(botId);
    if (!manual && isInQuietHours(nowMs, qh)) {
      const nextAt = nextQuietWindowEndMs(nowMs, qh);
      store.put<ProactiveConfigRecord>(PROACTIVE_CONFIGS_TABLE, { ...cfg, nextCheckAt: nextAt, updatedAt: nowMs });
      return { started: false, reason: 'QUIET_HOURS' };
    }

    const activeHeartbeat = store
      .list<Run>('runs')
      .some(
        (r) =>
          r.request.executor.kind === 'bot' &&
          r.request.executor.id === botId &&
          r.request.trigger === 'proactive' &&
          r.request.origin?.kind === 'heartbeat' &&
          r.status !== 'succeeded' &&
          r.status !== 'partial' &&
          r.status !== 'failed' &&
          r.status !== 'cancelled' &&
          r.status !== 'interrupted',
      );
    if (activeHeartbeat) return { started: false, reason: 'PREVIOUS_CHECK_ACTIVE' };

    if (!manual) {
      const gate = checkBudgetAndCap(botId, nowMs);
      if (!gate.allowed) {
        recordAudit({
          botId,
          triggerKind: 'heartbeat',
          sourceLabel: 'Proactive check-in',
          outcome: gate.reason ?? 'skipped_budget',
          reason:
            gate.reason === 'skipped_budget'
              ? `Daily token budget reached (${gate.usedTokens}/${gate.budget})`
              : `Daily proactive cap reached (${gate.todayCount}/${gate.cap})`,
          toolsUsed: [],
          dataSources: [],
          tokensUsed: 0,
        });
        store.put<ProactiveConfigRecord>(PROACTIVE_CONFIGS_TABLE, {
          ...cfg,
          nextCheckAt: nowMs + cadenceToIntervalMs(cfg.cadence),
          updatedAt: nowMs,
        });
        return { started: false, reason: gate.reason };
      }
    }

    const session = ensurePrimaryChatSession(botId);
    const checklistBlock = activeItems.map((item, i) => `${i + 1}. [id:${item.id}] ${item.text}`).join('\n');
    const digestNote = cfg.lastCheckDigest ? `\nPrevious check digest:\n${cfg.lastCheckDigest}\n` : '';
    const instruction = [
      'You are performing a scheduled read-only Proactive Check-in (Heartbeat) for your owner.',
      'Rules:',
      '- Read-only observation ONLY. Do NOT mutate files, run destructive shell commands, or send external messages.',
      '- Inspect the checklist items below using available read-only tools and memory.',
      "- Silent is the default: if nothing substantive changed or requires the owner's attention, call `proactive_stay_silent` with a concise reason and `nextDigest` for the next check.",
      '- Only if there is a genuine, actionable update, call `proactive_emit_feedback` with a concise title, summary, transparent `dataSources` list, and 1-3 optional one-click proposal `actions` (prompts the owner can click to execute interactively).',
      '',
      'Checklist items:',
      checklistBlock,
      digestNote,
    ]
      .filter(Boolean)
      .join('\n');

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
        sourceLabel: 'Proactive check-in',
      },
      ...(cfg.modelOverride ? { modelOverride: cfg.modelOverride as ModelSelection } : {}),
    });

    store.put<ProactiveConfigRecord>(PROACTIVE_CONFIGS_TABLE, {
      ...cfg,
      lastCheckAt: nowMs,
      nextCheckAt: nowMs + cadenceToIntervalMs(cfg.cadence),
      updatedAt: nowMs,
    });

    return { started: true, runId: run.id };
  }

  function settleRun(run: Run): {
    suppressChatMessage?: boolean;
    deferredToBriefing?: boolean;
    feedbackBlock?: ProactiveFeedbackUiBlock;
    urgent?: boolean;
    nextDigest?: string;
  } {
    if (run.request.executor.kind !== 'bot') return {};
    const botId = run.request.executor.id;
    const isHeartbeat = run.request.trigger === 'proactive' && run.request.origin?.kind === 'heartbeat';
    const isWatcher = run.request.trigger === 'proactive' && run.request.origin?.kind === 'watcher';
    const isWebhook = run.request.origin?.kind === 'webhook';
    const isSchedule = run.request.trigger === 'schedule';
    const isWaitWake = run.request.origin?.kind === 'wait_wake';
    if (!isHeartbeat && !isWatcher && !isWebhook && !isSchedule && !isWaitWake) return {};

    const triggerKind: Exclude<ProactiveTriggerKind, 'briefing'> = isHeartbeat
      ? 'heartbeat'
      : isWatcher
        ? 'watcher'
        : isWebhook
          ? 'webhook'
          : isWaitWake
            ? 'wait_wake'
            : 'schedule';
    const sourceLabel =
      typeof run.request.origin?.sourceLabel === 'string' && run.request.origin.sourceLabel.trim()
        ? run.request.origin.sourceLabel.trim()
        : isHeartbeat
          ? 'Proactive check-in'
          : isWatcher
            ? 'Workspace watcher'
            : isWebhook
              ? 'Webhook'
              : isWaitWake
                ? 'Event wake'
                : 'Schedule';

    const staged = consumeStagedFeedback(run.id);
    const toolsUsed = (run.steps ?? [])
      .filter((s) => s.kind === 'tool')
      .map((s) => s.name)
      .filter(Boolean);
    const tokensUsed =
      typeof run.usage?.totalTokens === 'number'
        ? run.usage.totalTokens
        : (run.usage?.inputTokens ?? 0) + (run.usage?.outputTokens ?? 0);
    const hasGuardrailAlert = Boolean(run.result?.unattendedBlocked || run.result?.browserAuthRequired);
    const failed = run.status !== 'succeeded' && run.status !== 'partial';
    const silentByDefault = run.request.input?.silentByDefault === true;
    const noUpdate = run.result?.noUpdate === true;
    const nowMs = nowFn();

    // Persist digest if heartbeat or staged provided one.
    const nextDigest =
      staged?.nextDigest ?? (typeof run.result?.nextDigest === 'string' ? run.result.nextDigest : undefined);
    if (isHeartbeat && nextDigest) {
      const cfg = getConfig(botId);
      store.put<ProactiveConfigRecord>(PROACTIVE_CONFIGS_TABLE, {
        ...cfg,
        lastCheckDigest: nextDigest.slice(0, 1500),
        updatedAt: nowMs,
      });
    }

    if (failed || hasGuardrailAlert) {
      recordAudit({
        botId,
        runId: run.id,
        triggerKind,
        sourceLabel,
        outcome: 'failed',
        reason: run.error || (hasGuardrailAlert ? 'Unattended guardrail alert' : 'Run failed'),
        toolsUsed,
        dataSources: staged?.dataSources ?? [],
        tokensUsed,
      });
      return { urgent: true };
    }

    // Silent suppression: explicit noUpdate, OR silentByDefault without explicit proactive_emit_feedback.
    if (noUpdate || (silentByDefault && !staged)) {
      recordAudit({
        botId,
        runId: run.id,
        triggerKind,
        sourceLabel,
        outcome: 'silent',
        reason:
          typeof run.result?.noUpdateReason === 'string'
            ? run.result.noUpdateReason
            : silentByDefault
              ? 'No substantive update emitted'
              : 'Reported no update',
        toolsUsed,
        dataSources: staged?.dataSources ?? [],
        tokensUsed,
      });
      return { suppressChatMessage: true };
    }

    const qh = effectiveQuietHours(botId);
    const urgent = staged?.urgent === true || run.request.origin?.urgent === true;
    const sessionId = run.request.target.sessionId ?? ensurePrimaryChatSession(botId).id;

    if (isInQuietHours(nowMs, qh) && !(qh.allowUrgent && urgent)) {
      const deliverAfterMs = nextQuietWindowEndMs(nowMs, qh);
      deferToBriefing({
        botId,
        sessionId,
        sourceKind: triggerKind,
        sourceKey: staged?.sourceKey ?? `${triggerKind}:${botId}`,
        sourceLabel: staged?.sourceLabel ?? sourceLabel,
        title: staged?.title ?? sourceLabel,
        summary: staged?.summary ?? run.text.trim().slice(0, 1500),
        dataSources: staged?.dataSources ?? toolsUsed.slice(0, 6),
        actions: staged?.actions,
        deliverAfterMs,
      });
      recordAudit({
        botId,
        runId: run.id,
        triggerKind,
        sourceLabel: staged?.sourceLabel ?? sourceLabel,
        outcome: 'deferred_quiet_hours',
        reason: `Deferred until ${qh.end}`,
        toolsUsed,
        dataSources: staged?.dataSources ?? [],
        tokensUsed,
      });
      return { suppressChatMessage: true, deferredToBriefing: true };
    }

    const originSourceKey =
      typeof run.request.origin?.sourceKey === 'string' && run.request.origin.sourceKey.trim()
        ? run.request.origin.sourceKey.trim()
        : isWatcher && typeof run.request.origin?.watcherId === 'string'
          ? `watcher:${run.request.origin.watcherId}`
          : isWebhook && typeof run.request.origin?.webhookId === 'string'
            ? `webhook:${run.request.origin.webhookId}`
            : isSchedule && typeof run.request.origin?.scheduleId === 'string'
              ? `schedule:${run.request.origin.scheduleId}`
              : `${triggerKind}:${botId}`;

    const feedbackBlock: ProactiveFeedbackUiBlock | undefined = staged
      ? {
          id: `proactive:${run.id}`,
          kind: 'proactive_feedback',
          sourceKind: staged.sourceKind,
          sourceKey:
            staged.sourceKind === 'watcher' || staged.sourceKind === 'webhook' || staged.sourceKind === 'schedule'
              ? originSourceKey
              : staged.sourceKey,
          sourceLabel: staged.sourceLabel,
          ...(staged.reason ? { reason: staged.reason } : {}),
          dataSources: staged.dataSources.length > 0 ? staged.dataSources : toolsUsed.slice(0, 5),
          actions: staged.actions,
          feedbackState: 'active',
          createdAt: nowMs,
        }
      : isHeartbeat || isWatcher || isWebhook
        ? {
            id: `proactive:${run.id}`,
            kind: 'proactive_feedback',
            sourceKind: triggerKind,
            sourceKey: originSourceKey,
            sourceLabel,
            dataSources: toolsUsed.slice(0, 5),
            actions: [],
            feedbackState: 'active',
            createdAt: nowMs,
          }
        : undefined;

    recordAudit({
      botId,
      runId: run.id,
      triggerKind,
      sourceLabel: staged?.sourceLabel ?? sourceLabel,
      outcome: 'emitted',
      ...(staged?.reason ? { reason: staged.reason } : {}),
      toolsUsed,
      dataSources: feedbackBlock?.dataSources ?? [],
      tokensUsed,
    });

    return {
      feedbackBlock,
      urgent,
    };
  }

  function tick(nowMs = nowFn()): void {
    flushDueBriefings(nowMs);
    for (const cfg of store.list<ProactiveConfigRecord>(PROACTIVE_CONFIGS_TABLE)) {
      if (!cfg.enabled) continue;
      if (cfg.nextCheckAt && cfg.nextCheckAt > nowMs) continue;
      startHeartbeatCheck(cfg.botId, false);
    }
  }

  function updateMessageBlockState(
    botId: string,
    sessionId: string,
    messageId: string,
    blockId: string,
    nextState: ProactiveFeedbackUiBlock['feedbackState'],
    actedActionId?: string,
  ): ProactiveFeedbackUiBlock | undefined {
    const msg = store.get<Message>('messages', messageId);
    if (!msg || msg.botId !== botId || msg.sessionId !== sessionId || !Array.isArray(msg.uiBlocks)) {
      return undefined;
    }
    let updatedBlock: ProactiveFeedbackUiBlock | undefined;
    const nextBlocks = msg.uiBlocks.map((block) => {
      if (block.kind === 'proactive_feedback' && block.id === blockId) {
        const normalized = normalizeProactiveFeedbackBlock({
          ...block,
          feedbackState: nextState,
          ...(actedActionId ? { actedActionId } : {}),
        });
        if (normalized) {
          updatedBlock = normalized;
          return normalized;
        }
      }
      return block;
    });
    if (updatedBlock) {
      store.put<Message>('messages', { ...msg, uiBlocks: nextBlocks });
    }
    return updatedBlock;
  }

  const handlers: Handlers = {
    'proactive.getConfig': (input) => {
      const botId = text(input.botId ?? input.id, 'botId', 200);
      bots.get(botId);
      const cfg = getConfig(botId);
      const nowMs = nowFn();
      return {
        ...cfg,
        dailyTokensUsed: computeDailyProactiveTokens(botId, nowMs),
        todayNotificationCount: countTodayEmittedProactive(botId, nowMs),
        effectiveQuietHours: effectiveQuietHours(botId),
      };
    },

    'proactive.saveConfig': (input) =>
      store.transaction(() => {
        const botId = text(input.botId ?? input.id, 'botId', 200);
        bots.active(botId);
        const prev = getConfig(botId);
        if (prev.version > 0 && input.expectedVersion !== undefined) {
          version(prev, input.expectedVersion);
        }
        const nowMs = nowFn();
        const enabled = input.enabled === undefined ? prev.enabled : bool(input.enabled, 'enabled');
        const cadence = normalizeCadence(input.cadence, prev.cadence);
        const checklistItems =
          input.checklistItems !== undefined ? normalizeChecklist(input.checklistItems) : prev.checklistItems;
        const dailyNotificationCap =
          typeof input.dailyNotificationCap === 'number' && Number.isFinite(input.dailyNotificationCap)
            ? Math.max(1, Math.min(50, Math.floor(input.dailyNotificationCap)))
            : prev.dailyNotificationCap;
        const dailyTokenBudget =
          typeof input.dailyTokenBudget === 'number' && Number.isFinite(input.dailyTokenBudget)
            ? Math.max(10_000, Math.min(10_000_000, Math.floor(input.dailyTokenBudget)))
            : prev.dailyTokenBudget;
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

        const nextCheckAt = enabled
          ? prev.enabled && prev.nextCheckAt && prev.nextCheckAt > nowMs && cadence === prev.cadence
            ? prev.nextCheckAt
            : nowMs + cadenceToIntervalMs(cadence)
          : undefined;

        const saved: ProactiveConfigRecord = {
          id: botId,
          version: prev.version + 1,
          botId,
          enabled,
          cadence,
          checklistItems,
          dailyNotificationCap,
          dailyTokenBudget,
          ...(modelOverride ? { modelOverride } : {}),
          ...(activeHoursOverride ? { activeHoursOverride } : {}),
          ...(prev.lastCheckAt ? { lastCheckAt: prev.lastCheckAt } : {}),
          ...(prev.lastCheckDigest ? { lastCheckDigest: prev.lastCheckDigest } : {}),
          ...(nextCheckAt ? { nextCheckAt } : {}),
          updatedAt: nowMs,
        };
        return store.put<ProactiveConfigRecord>(PROACTIVE_CONFIGS_TABLE, saved);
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

    'proactive.feedbackAction': (input) => {
      const botId = text(input.botId, 'botId', 200);
      const sessionId = text(input.sessionId, 'sessionId', 200);
      const messageId = text(input.messageId, 'messageId', 200);
      const blockId = text(input.blockId, 'blockId', 200);
      const action = text(input.action, 'action', 40);
      bots.active(botId);
      bots.getSession(botId, sessionId, true);

      const msg = store.get<Message>('messages', messageId);
      if (!msg || msg.botId !== botId || msg.sessionId !== sessionId) {
        throw new HostError('PROACTIVE_FEEDBACK_NOT_FOUND');
      }
      const targetBlock = msg.uiBlocks?.find(
        (b): b is ProactiveFeedbackUiBlock => b.kind === 'proactive_feedback' && b.id === blockId,
      );
      if (!targetBlock) throw new HostError('PROACTIVE_FEEDBACK_NOT_FOUND');

      const statsKey = `${botId}:${targetBlock.sourceKey}`;
      const nowMs = nowFn();
      const prevStats = store.get<ProactiveFeedbackStatsRecord>(PROACTIVE_FEEDBACK_STATS_TABLE, statsKey);

      const parseRuleId = (prefix: string): string | undefined => {
        if (!targetBlock.sourceKey.startsWith(`${prefix}:`)) return undefined;
        const rest = targetBlock.sourceKey.slice(prefix.length + 1).trim();
        return rest || undefined;
      };

      const applyThrottleForSource = (): { adjusted: 'throttled' | 'paused' | undefined; detail?: string } => {
        if (targetBlock.sourceKind === 'heartbeat') {
          const cfg = getConfig(botId);
          const nextCadence = stepDownCadence(cfg.cadence);
          if (nextCadence !== cfg.cadence) {
            store.put<ProactiveConfigRecord>(PROACTIVE_CONFIGS_TABLE, {
              ...cfg,
              cadence: nextCadence,
              version: cfg.version + 1,
              nextCheckAt: nowMs + cadenceToIntervalMs(nextCadence),
              updatedAt: nowMs,
            });
            return { adjusted: 'throttled', detail: nextCadence };
          }
          return { adjusted: undefined };
        }
        if (targetBlock.sourceKind === 'watcher') {
          const watcherId = parseRuleId('watcher');
          const watcher = watcherId
            ? store.get<Item & { botId: string; cooldownSeconds: number; version: number; enabled: boolean }>(
                'workspace_watchers',
                watcherId,
              )
            : undefined;
          if (watcher && watcher.botId === botId && watcher.cooldownSeconds < 86_400) {
            const nextCooldown = Math.min(86_400, Math.max(60, watcher.cooldownSeconds * 2));
            store.put('workspace_watchers', {
              ...watcher,
              cooldownSeconds: nextCooldown,
              version: watcher.version + 1,
              updatedAt: nowMs,
            });
            return { adjusted: 'throttled', detail: `${nextCooldown}s cooldown` };
          }
          return { adjusted: undefined };
        }
        if (targetBlock.sourceKind === 'webhook') {
          const webhookId = parseRuleId('webhook');
          const hook = webhookId
            ? store.get<
                Item & {
                  target?: { kind?: string; id?: string };
                  cooldownSeconds?: number;
                  version: number;
                  enabled: boolean;
                }
              >('inbound_webhooks', webhookId)
            : undefined;
          if (hook && hook.target?.kind === 'bot' && hook.target.id === botId) {
            const currentCooldown = hook.cooldownSeconds ?? 300;
            if (currentCooldown < 86_400) {
              const nextCooldown = Math.min(86_400, Math.max(60, currentCooldown * 2));
              store.put('inbound_webhooks', {
                ...hook,
                cooldownSeconds: nextCooldown,
                version: hook.version + 1,
                updatedAt: nowMs,
              });
              return { adjusted: 'throttled', detail: `${nextCooldown}s cooldown` };
            }
          }
          return { adjusted: undefined };
        }
        return { adjusted: undefined };
      };

      const applyPauseForSource = (): boolean => {
        if (targetBlock.sourceKind === 'heartbeat') {
          const cfg = getConfig(botId);
          store.put<ProactiveConfigRecord>(PROACTIVE_CONFIGS_TABLE, {
            ...cfg,
            enabled: false,
            version: cfg.version + 1,
            nextCheckAt: undefined,
            updatedAt: nowMs,
          });
          return true;
        }
        if (targetBlock.sourceKind === 'watcher') {
          const watcherId = parseRuleId('watcher');
          const watcher = watcherId
            ? store.get<Item & { botId: string; version: number; enabled: boolean }>('workspace_watchers', watcherId)
            : undefined;
          if (watcher && watcher.botId === botId) {
            store.put('workspace_watchers', {
              ...watcher,
              enabled: false,
              pausedReason: 'USER_PAUSED',
              version: watcher.version + 1,
              updatedAt: nowMs,
            });
            options.onWatcherToggled?.(watcher.id, false);
            return true;
          }
          return false;
        }
        if (targetBlock.sourceKind === 'webhook') {
          const webhookId = parseRuleId('webhook');
          const hook = webhookId
            ? store.get<Item & { target?: { kind?: string; id?: string }; version: number; enabled: boolean }>(
                'inbound_webhooks',
                webhookId,
              )
            : undefined;
          if (hook && hook.target?.kind === 'bot' && hook.target.id === botId) {
            store.put('inbound_webhooks', {
              ...hook,
              enabled: false,
              pausedReason: 'USER_PAUSED',
              version: hook.version + 1,
              updatedAt: nowMs,
            });
            return true;
          }
          return false;
        }
        if (targetBlock.sourceKind === 'schedule') {
          const scheduleId = parseRuleId('schedule');
          const rule = scheduleId
            ? store.get<Item & { mode?: string; targetId?: string; version: number; enabled: boolean }>(
                'schedules',
                scheduleId,
              )
            : undefined;
          if (rule && rule.mode === 'bot' && rule.targetId === botId) {
            store.put('schedules', {
              ...rule,
              enabled: false,
              version: rule.version + 1,
              updatedAt: nowMs,
            });
            options.onScheduleChanged?.(rule.id);
            return true;
          }
          return false;
        }
        return false;
      };

      if (action === 'act') {
        const proposalActionId = text(input.actionId, 'actionId', 80);
        const proposal = targetBlock.actions.find((a) => a.id === proposalActionId);
        if (!proposal) throw new HostError('PROACTIVE_ACTION_NOT_FOUND');
        updateMessageBlockState(botId, sessionId, messageId, blockId, 'acted', proposal.id);
        store.put<ProactiveFeedbackStatsRecord>(PROACTIVE_FEEDBACK_STATS_TABLE, {
          id: statsKey,
          botId,
          sourceKey: targetBlock.sourceKey,
          consecutiveIgnores: 0,
          lastEmittedAt: prevStats?.lastEmittedAt ?? targetBlock.createdAt,
          lastInteractedAt: nowMs,
          updatedAt: nowMs,
        });
        const sent = bots.submit({
          botId,
          sessionId,
          requestId: `proactive-act:${blockId}:${proposal.id}:${nowMs}`,
          text: proposal.prompt,
        });
        return { ok: true, action: 'act', ...sent };
      }

      if (action === 'dismiss') {
        const streak = (prevStats?.consecutiveIgnores ?? 0) + 1;
        updateMessageBlockState(botId, sessionId, messageId, blockId, 'dismissed');
        let autoAdjusted: 'throttled' | 'paused' | undefined;
        let adjustDetail: string | undefined;
        if (streak >= IGNORE_STREAK_THRESHOLD) {
          const throttled = applyThrottleForSource();
          if (throttled.adjusted === 'throttled') {
            autoAdjusted = 'throttled';
            adjustDetail = throttled.detail;
          } else if (applyPauseForSource()) {
            autoAdjusted = 'paused';
          }
          if (autoAdjusted) {
            appendSystemChatNotice(
              botId,
              sessionId,
              autoAdjusted === 'throttled'
                ? `You dismissed "${targetBlock.sourceLabel}" ${streak} times in a row, so I reduced its trigger frequency (${adjustDetail ?? 'lower cadence'}). You can adjust it anytime in Automation.`
                : `You dismissed "${targetBlock.sourceLabel}" ${streak} times in a row, so I paused "${targetBlock.sourceLabel}". Re-enable anytime in Automation.`,
            );
          }
        }
        store.put<ProactiveFeedbackStatsRecord>(PROACTIVE_FEEDBACK_STATS_TABLE, {
          id: statsKey,
          botId,
          sourceKey: targetBlock.sourceKey,
          consecutiveIgnores: streak,
          lastEmittedAt: prevStats?.lastEmittedAt ?? targetBlock.createdAt,
          autoThrottled: autoAdjusted === 'throttled' || prevStats?.autoThrottled,
          autoPaused: autoAdjusted === 'paused' || prevStats?.autoPaused,
          updatedAt: nowMs,
        });
        return { ok: true, action: 'dismiss', consecutiveIgnores: streak, autoAdjusted };
      }

      if (action === 'throttle') {
        const result = applyThrottleForSource();
        if (result.adjusted === 'throttled') {
          updateMessageBlockState(botId, sessionId, messageId, blockId, 'throttled');
        }
        return { ok: true, action: 'throttle', applied: result.adjusted === 'throttled', detail: result.detail };
      }

      if (action === 'pause') {
        const paused = applyPauseForSource();
        if (paused) {
          updateMessageBlockState(botId, sessionId, messageId, blockId, 'paused');
        }
        return { ok: true, action: 'pause', applied: paused };
      }

      throw new HostError('INVALID_FIELD', { field: 'action' });
    },
  };

  return {
    handlers,
    getConfig,
    effectiveQuietHours,
    checkBudgetAndCap,
    recordAudit,
    stageFeedback,
    settleRun,
    startHeartbeatCheck,
    flushDueBriefings,
    tick,
    computeDailyProactiveTokens,
    countTodayEmittedProactive,
  };
}

export type ProactiveDomain = ReturnType<typeof createProactiveDomain>;
