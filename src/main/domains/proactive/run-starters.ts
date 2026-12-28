/**
 * Background reflection run starters for TideHand Proactive Presence ("Initiative"):
 * - Warm Bootstrap (`heartbeat_bootstrap`): read-only cold-start focus proposal.
 * - Idle Open-Loop Capture (`loop_capture`): zero-tool post-chat commitment extraction.
 */

import { isInQuietHours, type ProactiveAuditLogPublic, type QuietHoursConfig } from '@tidehand/remote-protocol';
import type { ModelSelection, Runs, Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { queryAllSessionMessages } from '../../storage/indexed-queries';
import { isSessionInPrivacyIsolatedProject } from '../../policy/project-privacy';
import type { Bot, Message, Session } from '../bots';
import { id } from '../common';
import type { LoopCaptureStateRecord, ProactiveConfigRecord } from '../proactive';
import {
  buildBootstrapInstruction,
  buildLoopCaptureInstruction,
  buildProactiveContextPacket,
  getActiveOpenLoops,
  hasActiveFocusOrLoop,
  hasUnreadProactiveMessage,
  isInChatCooldown,
  isOwnerPrivateChatSession,
} from './helpers';

export interface RunStarterDeps {
  store: Store;
  runs: Runs;
  nowFn: () => number;
  proactiveConfigsTable: string;
  loopCaptureStateTable: string;
  getConfig: (botId: string) => ProactiveConfigRecord;
  effectiveQuietHours: (botId: string) => QuietHoursConfig;
  ensurePrimaryChatSession: (botId: string) => Session;
  hasActiveProactiveRun: (botId: string) => boolean;
  computeNextWake: (cfg: ProactiveConfigRecord, nowMs: number) => number | undefined;
  computeDailyProactiveTokens: (botId: string, nowMs: number) => number;
  countTodayEmittedProactive: (botId: string, nowMs: number) => number;
  recordAudit: (entry: Omit<ProactiveAuditLogPublic, 'id' | 'createdAt'> & { createdAt?: number }) => void;
}

export function startProactiveBootstrap(
  deps: RunStarterDeps,
  botId: string,
  manual = false,
): { started: boolean; runId?: string; reason?: string } {
  const {
    store,
    runs,
    nowFn,
    proactiveConfigsTable,
    getConfig,
    ensurePrimaryChatSession,
    hasActiveProactiveRun,
    computeNextWake,
    countTodayEmittedProactive,
    recordAudit,
  } = deps;

  const bot = store.get<Bot>(STORE_TABLES.bots, botId);
  if (!bot || bot.archived) return { started: false, reason: 'BOT_UNAVAILABLE' };
  if (hasActiveProactiveRun(botId)) return { started: false, reason: 'PREVIOUS_CHECK_ACTIVE' };

  const nowMs = nowFn();
  const cfg = getConfig(botId);
  const session = ensurePrimaryChatSession(botId);
  const cooldown = isInChatCooldown(store, botId, nowMs, 0);
  const contextPacket = buildProactiveContextPacket({
    store,
    bot,
    nowMs,
    todayReachOuts: countTodayEmittedProactive(botId, nowMs),
    dailyCap: cfg.dailyNotificationCap,
    lastUserMessageAt: cooldown.lastUserMessageAt,
    hasUnreadProactive: hasUnreadProactiveMessage(store, botId),
    timeZone: deps.effectiveQuietHours(botId).timeZone,
  });
  const instruction = buildBootstrapInstruction({
    bot,
    contextPacket,
    existingFocusTexts: cfg.checklistItems.map((i) => i.text),
  });

  store.transaction(() => {
    const fresh = getConfig(botId);
    store.put<ProactiveConfigRecord>(proactiveConfigsTable, {
      ...fresh,
      version: fresh.version + 1,
      bootstrapStatus: 'running',
      bootstrapError: undefined,
      updatedAt: nowMs,
    });
  });

  try {
    const run = runs.start({
      requestId: `heartbeat-bootstrap:${botId}:${nowMs}:${id().slice(0, 8)}`,
      trigger: 'proactive',
      executor: { kind: 'bot', id: botId },
      target: { reviewId: `proactive:heartbeat_bootstrap:${botId}` },
      input: {
        instruction,
        sessionId: session.id,
        historyScope: 'none',
        silentByDefault: true,
      },
      origin: {
        kind: 'heartbeat_bootstrap',
        unattended: true,
        readOnlyOnly: true,
        manual,
        sourceSessionId: session.id,
        sourceLabel: 'Initiative setup',
      },
      ...(cfg.modelOverride ? { modelOverride: cfg.modelOverride as ModelSelection } : {}),
    });
    return { started: true, runId: run.id };
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'BOOTSTRAP_FAILED';
    store.transaction(() => {
      const fresh = getConfig(botId);
      store.put<ProactiveConfigRecord>(proactiveConfigsTable, {
        ...fresh,
        version: fresh.version + 1,
        bootstrapStatus: 'failed',
        bootstrapError: msg.slice(0, 200),
        nextCheckAt: hasActiveFocusOrLoop(fresh, nowMs) ? computeNextWake(fresh, nowMs) : undefined,
        updatedAt: nowMs,
      });
    });
    recordAudit({
      botId,
      triggerKind: 'heartbeat',
      sourceLabel: 'Initiative setup',
      outcome: 'failed',
      reason: msg.slice(0, 200),
      toolsUsed: [],
      dataSources: [],
      tokensUsed: 0,
    });
    return { started: false, reason: msg };
  }
}

export function startProactiveLoopCapture(
  deps: RunStarterDeps,
  botId: string,
  sessionId: string,
): { started: boolean; runId?: string } {
  const {
    store,
    runs,
    nowFn,
    loopCaptureStateTable,
    getConfig,
    effectiveQuietHours,
    hasActiveProactiveRun,
    computeDailyProactiveTokens,
  } = deps;

  const bot = store.get<Bot>(STORE_TABLES.bots, botId);
  if (!bot || bot.archived) {
    store.remove(loopCaptureStateTable, botId);
    return { started: false };
  }
  const session = store.get<Session>(STORE_TABLES.bot_sessions, sessionId);
  if (
    !isOwnerPrivateChatSession(session) ||
    session.botId !== botId ||
    isSessionInPrivacyIsolatedProject(store, session)
  ) {
    store.remove(loopCaptureStateTable, botId);
    return { started: false };
  }
  const cfg = getConfig(botId);
  if (!cfg.enabled || cfg.autoCaptureLoops === false) {
    const stale = store.get<LoopCaptureStateRecord>(loopCaptureStateTable, botId);
    if (stale?.pendingSessionId) {
      store.put<LoopCaptureStateRecord>(loopCaptureStateTable, {
        ...stale,
        pendingSessionId: undefined,
      });
    }
    return { started: false };
  }
  if (hasActiveProactiveRun(botId)) return { started: false };

  const nowMs = nowFn();
  const qh = effectiveQuietHours(botId);
  if (isInQuietHours(nowMs, qh)) return { started: false };
  // Loop capture is silent (never notifies the user), so gate only on daily token budget, not notification cap.
  if (cfg.dailyTokenBudget > 0 && computeDailyProactiveTokens(botId, nowMs) >= cfg.dailyTokenBudget) {
    return { started: false };
  }

  const state = store.get<LoopCaptureStateRecord>(loopCaptureStateTable, botId);
  const since = state?.lastCapturedAt ?? 0;
  const deltaMsgs = queryAllSessionMessages<Message>(store, botId, sessionId)
    .filter(
      (m) =>
        (m.role === 'user' || m.role === 'assistant') &&
        m.createdAt > since &&
        typeof m.text === 'string' &&
        m.text.trim().length > 0,
    )
    .sort((a, b) => a.seq - b.seq)
    .slice(-10);
  if (deltaMsgs.length < 2) {
    store.put<LoopCaptureStateRecord>(loopCaptureStateTable, {
      id: botId,
      botId,
      lastTurnAt: state?.lastTurnAt ?? nowMs,
      lastCapturedAt: nowMs,
    });
    return { started: false };
  }

  const recentTurnsBlock = `Recent conversation turns:\n${deltaMsgs
    .map((m) => `- [${m.role === 'user' ? 'User' : bot.name}]: ${m.text.replace(/\s+/g, ' ').trim().slice(0, 320)}`)
    .join('\n')}`;
  const instruction = buildLoopCaptureInstruction({
    bot,
    recentTurnsBlock,
    existingOpenLoops: getActiveOpenLoops(cfg, nowMs),
  });

  try {
    const run = runs.start({
      requestId: `loop-capture:${botId}:${nowMs}:${id().slice(0, 8)}`,
      trigger: 'proactive',
      executor: { kind: 'bot', id: botId },
      target: { reviewId: `proactive:loop_capture:${botId}` },
      input: {
        instruction,
        sessionId,
        historyScope: 'none',
        silentByDefault: true,
      },
      origin: {
        kind: 'loop_capture',
        unattended: true,
        readOnlyOnly: true,
        sourceSessionId: sessionId,
        sourceLabel: 'Open loop reflection',
      },
      ...(cfg.modelOverride ? { modelOverride: cfg.modelOverride as ModelSelection } : {}),
    });
    // Advance lastCapturedAt only after runs.start succeeds so transient errors do not lose turns.
    store.put<LoopCaptureStateRecord>(loopCaptureStateTable, {
      id: botId,
      botId,
      pendingSessionId: undefined,
      lastTurnAt: state?.lastTurnAt ?? nowMs,
      lastCapturedAt: nowMs,
    });
    return { started: true, runId: run.id };
  } catch {
    // Best-effort background reflection; back off retry via lastTurnAt without losing uncaptured turns.
    store.put<LoopCaptureStateRecord>(loopCaptureStateTable, {
      id: botId,
      botId,
      pendingSessionId: sessionId,
      lastTurnAt: nowMs,
      lastCapturedAt: since,
    });
    return { started: false };
  }
}
