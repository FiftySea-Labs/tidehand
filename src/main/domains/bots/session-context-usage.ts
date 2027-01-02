import type { Data, PreparedRun, Run, Runs, Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { queryRunsBySession } from '../../storage/domain-indexed-queries';
import { queryRunMetaForSession } from '../../storage/run-meta';
import { prepareCached } from '../../storage/statement-cache';
import { defaultSelection } from '../../models/settings';
import { extractReportedContextTokens, latestCompaction } from '../context';
import type { createBotAutoCompactor } from './auto-compaction';
import { isInteractiveSessionOverrideRun } from './session-model-override';
import type { Bot, Session } from './types';

export type ContextUsageCallerScope = {
  /** True when the caller is a non-owner principal with restricted visibility (e.g. memory/workspace/MCP hidden). */
  restrictedNonOwner: boolean;
  principalId?: string;
};

const NON_CONVERSATION_TRIGGERS = new Set(['memory_review', 'memory_curation', 'follow_up']);

function isConversationContextRun(run: Run): boolean {
  const trigger = run.request.trigger;
  if (NON_CONVERSATION_TRIGGERS.has(trigger)) return false;
  if (
    trigger === 'proactive' &&
    (run.request.origin?.kind === 'heartbeat_bootstrap' || run.request.origin?.kind === 'loop_capture')
  ) {
    return false;
  }
  return true;
}

function isRunReportedUsageVisibleToCaller(
  runPrincipalId: string | undefined,
  scope?: ContextUsageCallerScope,
): boolean {
  if (!scope?.restrictedNonOwner) return true;
  // Restricted non-owner callers must never inherit owner (or another principal's) reported token counts,
  // because owner-private memory, workspace AGENTS.md, and host MCP schemas would otherwise leak into `categories.runtime`.
  return Boolean(scope.principalId && runPrincipalId && runPrincipalId === scope.principalId);
}

/**
 * Returns the reported context token count from the most recent post-compaction succeeded BOT run
 * in the given session. Used by compaction checks and as the settled fallback for context meters.
 */
export function resolveLatestSettledSessionTokens(
  store: Store,
  botId: string,
  sessionId: string,
  callerScope?: ContextUsageCallerScope,
): number | undefined {
  const compaction = latestCompaction(store, botId, sessionId);
  const fastMeta = queryRunMetaForSession(store, sessionId, { botId, status: 'succeeded' });
  let recent: Run | undefined;
  if (fastMeta !== undefined) {
    recent = fastMeta
      .filter((r) => isConversationContextRun(r))
      .sort((a, b) => (b.endedAt ?? b.createdAt) - (a.endedAt ?? a.createdAt))[0];
  } else {
    const db = (store as Store & { db?: import('node:sqlite').DatabaseSync }).db;
    if (db) {
      const rows = prepareCached(
        db,
        `SELECT body FROM records
         WHERE scope = 'runs'
           AND json_extract(body, '$.request.executor.kind') = 'bot'
           AND json_extract(body, '$.request.executor.id') = ?
           AND json_extract(body, '$.request.target.sessionId') = ?
           AND json_extract(body, '$.status') = 'succeeded'
         ORDER BY COALESCE(json_extract(body, '$.endedAt'), json_extract(body, '$.createdAt')) DESC
         LIMIT 8`,
      ).all(botId, sessionId) as Array<{ body?: string }>;
      for (const row of rows) {
        if (!row.body) continue;
        const candidate = JSON.parse(row.body) as Run;
        if (isConversationContextRun(candidate)) {
          recent = candidate;
          break;
        }
      }
    } else {
      recent = queryRunsBySession(store, sessionId, botId)
        .filter((r) => r.status === 'succeeded' && isConversationContextRun(r))
        .sort((a, b) => (b.endedAt ?? b.createdAt) - (a.endedAt ?? a.createdAt))[0];
    }
  }
  if (!recent) return undefined;
  const session = store.get<Session>(STORE_TABLES.bot_sessions, sessionId);
  const recentAt = recent.endedAt ?? recent.createdAt;
  // Ignore stale pre-reset reported token counts after rewind, edit-and-resend, or message deletion.
  if (typeof session?.historyResetAt === 'number' && session.historyResetAt > 0 && recentAt <= session.historyResetAt) {
    return undefined;
  }
  // Ignore stale pre-compaction reported token counts until a newer turn completes after compaction.
  if (compaction && compaction.createdAt >= recentAt) {
    return undefined;
  }
  const runPrincipalId =
    typeof recent.request.origin?.principalId === 'string' ? recent.request.origin.principalId : undefined;
  if (!isRunReportedUsageVisibleToCaller(runPrincipalId, callerScope)) {
    return undefined;
  }
  return extractReportedContextTokens(recent.usage ?? (recent.result?.usage as Data | undefined));
}

/**
 * Resolves the freshest reported context tokens for UI inspection, preferring live in-flight run
 * usage when a turn is actively running and falling back to the last completed run otherwise.
 */
export function resolveSessionReportedContext(
  store: Store,
  runs: Runs,
  botId: string,
  sessionId: string,
  callerScope?: ContextUsageCallerScope,
): { tokens: number; live: boolean } | undefined {
  const live = runs.liveSessionUsage?.(botId, sessionId);
  if (live) {
    if (!isRunReportedUsageVisibleToCaller(live.principalId, callerScope)) {
      return undefined;
    }
    const liveTokens = extractReportedContextTokens(live.usage as Data);
    if (liveTokens !== undefined) {
      return { tokens: liveTokens, live: true };
    }
  }
  const settledTokens = resolveLatestSettledSessionTokens(store, botId, sessionId, callerScope);
  return settledTokens !== undefined ? { tokens: settledTokens, live: false } : undefined;
}

/**
 * Returns whether a settled BOT run should trigger post-turn usage observation and auto-compaction
 * (covering interactive `bot_message` runs and chat-session-bound `schedule` runs with session history).
 */
export function shouldObserveSettledRunCompaction(
  run: Run,
  prepared: PreparedRun | undefined,
  targetSession: Session,
): boolean {
  if (run.status !== 'succeeded') return false;
  const messageId = prepared?.metadata?.userMessageId ?? run.request.input?.messageId;
  const isDelegationWakeup = run.request.origin?.delegationWakeup === true;
  const isWaitWake = run.request.origin?.kind === 'wait_wake';
  if (run.request.trigger === 'bot_message' && (typeof messageId === 'string' || isDelegationWakeup || isWaitWake)) {
    return true;
  }
  return (
    run.request.trigger === 'schedule' && targetSession.purpose === 'chat' && run.request.input?.historyScope !== 'none'
  );
}

/**
 * Creates a bounded, idempotent post-run usage observation and auto-compaction handler for BOT sessions,
 * ensuring empty-text and `[[no-update]]` completions never bypass compaction or double-settle.
 */
export function createSettledUsageCompactor(deps: {
  store: Store;
  autoCompactor: ReturnType<typeof createBotAutoCompactor>;
}) {
  const settledUsageRunIds = new Set<string>();
  const markOnce = (runId: string): boolean => {
    if (settledUsageRunIds.has(runId)) return false;
    if (settledUsageRunIds.size >= 512) {
      const oldest = settledUsageRunIds.values().next().value;
      if (oldest !== undefined) settledUsageRunIds.delete(oldest);
    }
    settledUsageRunIds.add(runId);
    return true;
  };

  return (bot: Bot, targetSession: Session, run: Run, prepared: PreparedRun | undefined, fallbackTurnSeq?: number) => {
    if (!markOnce(run.id)) return;
    const observedUsage = run.usage ?? (run.result?.usage as Data | undefined);
    const effectiveSelection =
      run.request.modelOverride ??
      (isInteractiveSessionOverrideRun(run) ? targetSession.modelOverride : undefined) ??
      bot.selection ??
      defaultSelection(deps.store, 'bot');
    const selectionKey = effectiveSelection ? JSON.stringify(effectiveSelection) : undefined;
    deps.autoCompactor.observeUsage(targetSession.id, observedUsage, bot.id, selectionKey);
    deps.autoCompactor.reconcileObservedUsage(bot, targetSession, run);
    const rawNativeCompactions = run.result?.nativeCompactions;
    let midTurnOutcome: { recorded: boolean; needsFollowUpCheck: boolean } = {
      recorded: false,
      needsFollowUpCheck: true,
    };
    if (Array.isArray(rawNativeCompactions) && rawNativeCompactions.length > 0) {
      const turnUserSeq =
        typeof prepared?.metadata?.userMessageSeq === 'number' && Number.isFinite(prepared.metadata.userMessageSeq)
          ? prepared.metadata.userMessageSeq
          : fallbackTurnSeq;
      try {
        midTurnOutcome = deps.autoCompactor.recordMidTurnNativeCompactions(
          bot,
          targetSession,
          run,
          rawNativeCompactions as Array<{
            summary: string;
            beforeTokens?: number;
            afterTokens?: number;
            reason?: string;
          }>,
          {
            ...(turnUserSeq !== undefined ? { currentTurnStartSeq: turnUserSeq } : {}),
            ...(typeof prepared?.contextFingerprint === 'string'
              ? { expectedFingerprint: prepared.contextFingerprint }
              : {}),
            ...(typeof prepared?.metadata?.botVersion === 'number'
              ? { expectedBotVersion: prepared.metadata.botVersion }
              : {}),
            switchOnce: run.request.origin?.switchOnce === true,
          },
        );
      } catch {
        midTurnOutcome = { recorded: false, needsFollowUpCheck: true };
      }
    }
    if (midTurnOutcome.needsFollowUpCheck) {
      deps.autoCompactor.maybeAutoCompact(bot, targetSession, run);
    }
    deps.autoCompactor.sessionIdle(bot.id, targetSession.id);
  };
}
