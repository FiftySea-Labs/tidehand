import { EXTENDED_CONTEXT_SOFT_CAP } from '../../shared/context';
import { HostError, type ModelSelection, type Run, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { estimateTokens } from '../context/tokens';
import { isOwnerPolicy, type PrincipalAclPolicy } from '../remote/acl';
import {
  evaluateAutoCompactionGuard,
  recordAutoCompactionFailure,
  recordAutoCompactionSuccess,
} from './compaction-guard';
import { buildCompactionSummary, type CompactionSummarizer, type ContextMessage } from './context';
import { turnBoundarySeq, type GroupBotCursor, type GroupDeliveredTurn } from './group-chat-history';
import type { GroupMessage, GroupSession } from './group-chats';
import { formatGroupTranscriptJsonlRow } from './group-mentions';

export interface GroupBotCompaction {
  summary: string;
  coveredUntilSeq: number;
  compactedTurnCount?: number;
  beforeTokens?: number;
  afterTokens?: number;
  updatedAt: number;
}

export const GROUP_COMPACTION_SOFT_CAP_TOKENS = EXTENDED_CONTEXT_SOFT_CAP;
export const GROUP_COMPACTION_THRESHOLD_RATIO = 0.8;
const KEEP_RECENT_GROUP_TURNS = 2;
const MIN_SEMANTIC_SUMMARY_CHARS = 24;
const MAX_SUMMARY_CHARS = 6_000;

export function groupCompactionGuardKey(groupSessionId: string, botId: string): string {
  return `group:${groupSessionId}:${botId}`;
}

const RETRYABLE_GROUP_RUN_STATUSES = new Set<Run['status']>(['failed', 'cancelled', 'interrupted']);

/**
 * Validates that a group chat member run is in a retryable failure state and that the
 * member BOT's delivery cursor has not already advanced past the failed round's trigger.
 */
export function assertGroupRetryEligible(
  failedRun: Run,
  triggerMessage: Pick<GroupMessage, 'seq'>,
  memberCursor: GroupBotCursor | undefined,
): void {
  const hasDeliveredContent = Boolean(
    failedRun.text?.trim() ||
      (failedRun.uiBlocks?.length ?? 0) > 0 ||
      (Array.isArray(failedRun.result?.attachments) && failedRun.result.attachments.length > 0),
  );
  const isEmptyPartial = failedRun.status === 'partial' && !hasDeliveredContent;
  if (!RETRYABLE_GROUP_RUN_STATUSES.has(failedRun.status) && !isEmptyPartial) {
    throw new HostError('RUN_NOT_RETRYABLE', {
      runId: failedRun.id,
      status: failedRun.status,
    });
  }
  const lastDeliveredSeq = memberCursor?.lastDeliveredSeq ?? 0;
  const alreadyInLedger = (memberCursor?.deliveredTurns ?? []).some((turn) =>
    turn.messageSeqs.includes(triggerMessage.seq),
  );
  if (lastDeliveredSeq >= triggerMessage.seq || alreadyInLedger) {
    throw new HostError('GROUP_RETRY_STALE_ROUND', {
      runId: failedRun.id,
      botId: failedRun.request.executor.id,
      triggerSeq: triggerMessage.seq,
      lastDeliveredSeq,
    });
  }
}

function buildGroupCompactionMessages(params: {
  priorCompaction?: GroupBotCompaction;
  turnsToCompact: readonly GroupDeliveredTurn[];
  bySeq: ReadonlyMap<number, GroupMessage>;
  botId: string;
  isVisible: (msg: GroupMessage) => boolean;
}): ContextMessage[] {
  const { priorCompaction, turnsToCompact, bySeq, botId, isVisible } = params;
  const out: ContextMessage[] = [];
  // Prefix `prior-compaction:` is recognized by both `buildCompactionPrompt` and `buildCompactionSummary`
  // so rolling group compactions merge the prior summary with newly compacted turns instead of dropping it.
  if (priorCompaction?.summary.trim()) {
    out.push({
      id: `prior-compaction:${priorCompaction.coveredUntilSeq}`,
      seq: priorCompaction.coveredUntilSeq,
      role: 'system',
      text: `Earlier group summary (through seq #${priorCompaction.coveredUntilSeq}):\n${priorCompaction.summary.trim()}`,
      createdAt: priorCompaction.updatedAt,
    });
  }
  for (const turn of turnsToCompact) {
    for (const seq of turn.messageSeqs) {
      const msg = bySeq.get(seq);
      if (!msg || !isVisible(msg)) continue;
      const role = msg.sender.kind === 'bot' && msg.sender.botId === botId ? 'assistant' : 'user';
      out.push({
        id: msg.id,
        seq: msg.seq,
        role,
        text: `[${msg.sender.displayName}]: ${msg.text}`,
        createdAt: msg.createdAt,
      });
    }
    if (typeof turn.replySeq === 'number') {
      const reply = bySeq.get(turn.replySeq);
      if (reply && !reply.hiddenNoReply) {
        out.push({
          id: reply.id,
          seq: reply.seq,
          role: 'assistant',
          text: reply.text,
          createdAt: reply.createdAt,
        });
      }
    }
  }
  return out;
}

export interface GroupCompactionCheckParams {
  groupSessionId: string;
  botId: string;
  botName: string;
  allowExtendedContextWindow?: boolean;
  selection?: ModelSelection;
  windowTokens: number;
  allMessages: readonly GroupMessage[];
  callerPolicy?: PrincipalAclPolicy;
  visibleBotIds: ReadonlySet<string>;
  renderedSystem: string;
  currentUserText: string;
}

/**
 * Per-(groupSessionId, botId) automatic compaction coordinator for long multi-BOT group chats.
 * Persists compact rolling summaries on `GroupSession.botCompactions` using `STORE_TABLES`
 * so deletion of a group chat or session cleans up compaction state automatically.
 */
export function createGroupAutoCompactor(
  store: Store,
  getCompactionSummarizer?: () => CompactionSummarizer | undefined,
) {
  const inFlight = new Map<string, Promise<GroupBotCompaction | undefined>>();

  async function runCompaction(params: GroupCompactionCheckParams): Promise<GroupBotCompaction | undefined> {
    const session = store.get<GroupSession>(STORE_TABLES.group_sessions, params.groupSessionId);
    if (!session || session.archived) return undefined;

    const cursor = session.botCursors?.[params.botId];
    if (!cursor) return undefined;
    const beforeHarnessEpoch = cursor.harnessEpoch ?? 0;

    const priorCompaction = session.botCompactions?.[params.botId];
    const coveredUntilSeq = priorCompaction?.coveredUntilSeq ?? 0;

    const uncoveredTurns = (cursor.deliveredTurns ?? []).filter((turn) => turnBoundarySeq(turn) > coveredUntilSeq);
    if (uncoveredTurns.length < 2) {
      return priorCompaction;
    }

    const bySeq = new Map<number, GroupMessage>(params.allMessages.map((msg) => [msg.seq, msg]));
    const isVisible = (msg: GroupMessage): boolean => {
      if (msg.hiddenNoReply) return false;
      if (params.callerPolicy && !isOwnerPolicy(params.callerPolicy) && msg.sender.kind === 'bot' && msg.sender.botId) {
        return params.visibleBotIds.has(msg.sender.botId);
      }
      return true;
    };

    const effectiveWindow =
      params.allowExtendedContextWindow === true
        ? params.windowTokens
        : Math.min(params.windowTokens, GROUP_COMPACTION_SOFT_CAP_TOKENS);
    if (!Number.isFinite(effectiveWindow) || effectiveWindow <= 0) {
      return priorCompaction;
    }
    const thresholdTokens = Math.floor(effectiveWindow * GROUP_COMPACTION_THRESHOLD_RATIO);

    const turnTokens = uncoveredTurns.map((turn) => {
      const turnMsgs = turn.messageSeqs
        .map((seq) => bySeq.get(seq))
        .filter((m): m is GroupMessage => Boolean(m && isVisible(m)));
      const replyMsg = turn.replySeq !== undefined ? bySeq.get(turn.replySeq) : undefined;
      const replyText = replyMsg && !replyMsg.hiddenNoReply ? replyMsg.text : 'NO_REPLY';
      if (turnMsgs.length > 0) {
        const block = `<group_transcript>\n${turnMsgs.map((row) => formatGroupTranscriptJsonlRow(row)).join('\n')}\n</group_transcript>`;
        return estimateTokens(block) + estimateTokens(replyText);
      }
      if (replyMsg && !replyMsg.hiddenNoReply) {
        return estimateTokens(replyMsg.text);
      }
      return 0;
    });
    const historyTokens = turnTokens.reduce((sum, tokens) => sum + tokens, 0);
    const systemTokens = estimateTokens(params.renderedSystem);
    const currentUserTokens = estimateTokens(params.currentUserText);
    const estimatedTotal = systemTokens + currentUserTokens + historyTokens;

    const guardKey = groupCompactionGuardKey(params.groupSessionId, params.botId);
    const guardCheck = evaluateAutoCompactionGuard(store, guardKey, {
      usedTokens: estimatedTotal,
      windowTokens: effectiveWindow,
      threshold: GROUP_COMPACTION_THRESHOLD_RATIO,
    });
    if (estimatedTotal < thresholdTokens || !guardCheck.allowed) {
      return priorCompaction;
    }

    const keepCount = uncoveredTurns.length > KEEP_RECENT_GROUP_TURNS ? KEEP_RECENT_GROUP_TURNS : 1;
    const turnsToCompact = uncoveredTurns.slice(0, uncoveredTurns.length - keepCount);
    if (turnsToCompact.length === 0) {
      return priorCompaction;
    }

    const newCoveredUntilSeq = Math.max(...turnsToCompact.map(turnBoundarySeq));
    if (newCoveredUntilSeq <= coveredUntilSeq) {
      return priorCompaction;
    }

    const contextMessages = buildGroupCompactionMessages({
      priorCompaction,
      turnsToCompact,
      bySeq,
      botId: params.botId,
      isVisible,
    });
    if (!contextMessages.some((m) => m.role === 'user' || m.role === 'assistant')) {
      return priorCompaction;
    }

    try {
      const instructions =
        'Summarize the earlier multi-BOT group chat turns concisely. Preserve participant display names, key decisions, constraints, and unresolved items.';
      let summaryText: string | undefined;
      const summarizer = getCompactionSummarizer?.();
      if (summarizer) {
        try {
          const semantic = await summarizer({
            botId: params.botId,
            botName: params.botName,
            sessionId: params.groupSessionId,
            selection: params.selection,
            messages: contextMessages,
            instructions,
          });
          if (semantic && semantic.trim().length >= MIN_SEMANTIC_SUMMARY_CHARS) {
            summaryText = semantic.trim().slice(0, MAX_SUMMARY_CHARS);
          }
        } catch {
          // Fall back to deterministic summary below if the semantic summarizer fails.
        }
      }
      const finalSummary =
        summaryText ?? buildCompactionSummary(contextMessages, instructions).slice(0, MAX_SUMMARY_CHARS);
      const keptHistoryTokens = turnTokens.slice(turnsToCompact.length).reduce((sum, tokens) => sum + tokens, 0);
      const priorSummaryTrimmed = priorCompaction?.summary.trim() ?? '';
      const baseSystemTokens =
        priorSummaryTrimmed && params.renderedSystem.includes(priorSummaryTrimmed)
          ? Math.max(0, systemTokens - estimateTokens(priorSummaryTrimmed))
          : systemTokens;
      const afterTokens = baseSystemTokens + estimateTokens(finalSummary) + currentUserTokens + keptHistoryTokens;

      const nextCompaction: GroupBotCompaction = {
        summary: finalSummary,
        coveredUntilSeq: newCoveredUntilSeq,
        compactedTurnCount: (priorCompaction?.compactedTurnCount ?? 0) + turnsToCompact.length,
        beforeTokens: estimatedTotal,
        afterTokens,
        updatedAt: Date.now(),
      };

      return store.transaction(() => {
        const fresh = store.get<GroupSession>(STORE_TABLES.group_sessions, params.groupSessionId);
        if (!fresh || fresh.archived) return undefined;
        const existing = fresh.botCompactions?.[params.botId];
        if (existing && existing.coveredUntilSeq >= newCoveredUntilSeq) {
          return existing;
        }
        const freshCursor = fresh.botCursors?.[params.botId];
        if (!freshCursor || (freshCursor.harnessEpoch ?? 0) !== beforeHarnessEpoch) {
          return fresh.botCompactions?.[params.botId];
        }
        const nextBotCursors = {
          ...fresh.botCursors,
          [params.botId]: {
            ...freshCursor,
            summaryVersion: (freshCursor.summaryVersion ?? 0) + 1,
            harnessEpoch: (freshCursor.harnessEpoch ?? 0) + 1,
            ...(freshCursor.deliveredTurns
              ? {
                  deliveredTurns: freshCursor.deliveredTurns.filter(
                    (turn) => turnBoundarySeq(turn) > newCoveredUntilSeq,
                  ),
                }
              : {}),
          },
        };
        store.put<GroupSession>(STORE_TABLES.group_sessions, {
          ...fresh,
          botCursors: nextBotCursors,
          botCompactions: {
            ...(fresh.botCompactions ?? {}),
            [params.botId]: nextCompaction,
          },
          updatedAt: Date.now(),
        });
        recordAutoCompactionSuccess(store, guardKey, {
          beforeTokens: estimatedTotal,
          afterTokens,
          windowTokens: effectiveWindow,
          threshold: GROUP_COMPACTION_THRESHOLD_RATIO,
        });
        return nextCompaction;
      });
    } catch {
      try {
        recordAutoCompactionFailure(store, guardKey);
      } catch {
        // Best-effort failure recording when storage itself is unavailable.
      }
      return priorCompaction;
    }
  }

  return {
    async maybeCompactBeforeTurn(params: GroupCompactionCheckParams): Promise<{
      compacted: boolean;
      compaction?: GroupBotCompaction;
    }> {
      const key = `${params.groupSessionId}:${params.botId}`;
      const prevCovered =
        store.get<GroupSession>(STORE_TABLES.group_sessions, params.groupSessionId)?.botCompactions?.[params.botId]
          ?.coveredUntilSeq ?? 0;

      const existingPromise = inFlight.get(key);
      if (existingPromise) {
        const result = await existingPromise.catch(() => undefined);
        return {
          compacted: Boolean(result && result.coveredUntilSeq > prevCovered),
          compaction: result,
        };
      }

      const work = runCompaction(params).finally(() => {
        if (inFlight.get(key) === work) {
          inFlight.delete(key);
        }
      });
      inFlight.set(key, work);
      const compaction = await work;
      return {
        compacted: Boolean(compaction && compaction.coveredUntilSeq > prevCovered),
        compaction,
      };
    },
  };
}
