import type { Data, ModelSelection, Run, Store } from '../../../shared/host';
import type { MemorySnapshot } from '../../context/memory-helpers';
import {
  extractReportedContextTokens,
  inspectSessionContext,
  latestCompaction,
  persistCompaction,
  selectEligibleCompactionMessages,
  type CompactionSummarizer,
} from '../context';
import type { Bot, Message, Session } from './types';

export interface BotAutoCompactionDeps {
  store: Store;
  memory: (botId: string) => MemorySnapshot;
  sessionMessages: (botId: string, sessionId: string) => Message[];
  latestSessionReportedTokens: (botId: string, sessionId: string) => number | undefined;
  writeMessage: (session: Session, role: Message['role'], body: string, fields?: Partial<Message>) => Message;
  onPreCompaction?: (botId: string) => void;
  getCompactionSummarizer?: () => CompactionSummarizer | undefined;
}

export function createBotAutoCompactor(deps: BotAutoCompactionDeps) {
  const autoCompactFailures = new Map<string, number>();
  const inFlightCompactions = new Map<string, Promise<void>>();

  function commitAutoCompaction(
    botId: string,
    sessionId: string,
    uncompacted: Message[],
    beforeTokens: number,
    summaryOverride?: string,
    keepRecent = 2,
  ): void {
    const bot = deps.store.get<Bot>('bots', botId);
    const session = deps.store.get<Session>('bot_sessions', sessionId);
    if (!bot || bot.archived || !session || session.botId !== botId || session.archived) return;
    deps.onPreCompaction?.(bot.id);
    const compaction = persistCompaction(deps.store, {
      botId: bot.id,
      sessionId: session.id,
      messages: uncompacted,
      beforeTokens,
      keepRecent,
      minReductionRatio: 0.15,
      summaryOverride,
    });
    const freshSession = deps.store.get<Session>('bot_sessions', session.id) ?? session;
    deps.writeMessage(freshSession, 'system', compaction.summary, {
      kind: 'compaction',
      compaction: {
        beforeTokens: compaction.beforeTokens,
        afterTokens: compaction.afterTokens,
        coveredUntilSeq: compaction.coveredUntilSeq,
        auto: true,
      },
    });
    deps.store.put<Bot>('bots', { ...bot, historyEpoch: bot.historyEpoch + 1, updatedAt: Date.now() });
    autoCompactFailures.delete(session.id);
  }

  async function runAutoCompactAsync(
    botId: string,
    sessionId: string,
    options?: {
      completedRun?: Run;
      incomingInputTokens?: number;
      excludeFromSeq?: number;
      selectionOverride?: ModelSelection;
    },
  ): Promise<void> {
    const existing = inFlightCompactions.get(sessionId);
    if (existing) {
      await existing.catch(() => {});
      return;
    }
    const failures = autoCompactFailures.get(sessionId) ?? 0;
    if (failures >= 3) return;

    const work = (async () => {
      try {
        const bot = deps.store.get<Bot>('bots', botId);
        const session = deps.store.get<Session>('bot_sessions', sessionId);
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
        });
        const threshold = bot.autoCompactThreshold ?? 0.8;
        if (breakdown.windowTokens <= 0) return;
        const projectedTokens = breakdown.usedTokens + Math.max(0, options?.incomingInputTokens ?? 0);
        if (projectedTokens / breakdown.windowTokens < threshold) return;
        if (breakdown.messageCount < 6) return;

        const latest = latestCompaction(deps.store, bot.id, session.id);
        const uncompacted = latest ? messages.filter((m) => m.seq > latest.coveredUntilSeq) : messages;
        const eligible = selectEligibleCompactionMessages(uncompacted, 2);
        if (eligible.length < 2) return;
        const beforeHistoryEpoch = bot.historyEpoch;
        const beforeCompactionId = latest?.id;
        const targetMaxSeq = eligible[eligible.length - 1]!.seq;
        const eligibleIds = eligible.map((m) => m.id);

        let summaryOverride: string | undefined;
        const summarizer = deps.getCompactionSummarizer?.();
        if (summarizer) {
          try {
            summaryOverride = await summarizer({
              botId: bot.id,
              botName: bot.name,
              selection: selectionUsed,
              messages: eligible,
            });
          } catch {
            summaryOverride = undefined;
          }
        }
        deps.store.transaction(() => {
          const freshBot = deps.store.get<Bot>('bots', bot.id);
          const freshSession = deps.store.get<Session>('bot_sessions', session.id);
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
            freshBot.historyEpoch !== beforeHistoryEpoch ||
            latestNow?.id !== beforeCompactionId ||
            eligibleIds.some((idVal) => !liveIds.has(idVal))
          ) {
            return;
          }
          const targetMessages = liveMessages.filter(
            (m) => (!latestNow || m.seq > latestNow.coveredUntilSeq) && m.seq <= targetMaxSeq,
          );
          if (targetMessages.length < 2) return;
          commitAutoCompaction(bot.id, session.id, targetMessages, breakdown.usedTokens, summaryOverride, 0);
        });
      } catch {
        autoCompactFailures.set(sessionId, failures + 1);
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
    const failures = autoCompactFailures.get(session.id) ?? 0;
    if (failures >= 3) return;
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
      });
      const threshold = bot.autoCompactThreshold ?? 0.8;
      if (breakdown.windowTokens <= 0) return;
      if (breakdown.usedTokens / breakdown.windowTokens < threshold) return;
      if (breakdown.messageCount < 6) return;

      const latest = latestCompaction(deps.store, bot.id, session.id);
      const uncompacted = latest ? messages.filter((m) => m.seq > latest.coveredUntilSeq) : messages;
      commitAutoCompaction(bot.id, session.id, uncompacted, breakdown.usedTokens);
    } catch {
      autoCompactFailures.set(session.id, failures + 1);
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

  return {
    awaitInFlight,
    trackManualCompaction,
    resetSessionFailures: (sessionId: string) => autoCompactFailures.delete(sessionId),
    runAutoCompactAsync,
    maybeAutoCompact,
  };
}
