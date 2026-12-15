import { formatCardActionPromptContent } from '@tidehand/remote-protocol';
import { renderMentionDisplayText } from '@tidehand/composer-kit';
import type { PromptMessage, PromptPart, Run, Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { resolveRunPrincipalId } from '../../remote/acl/grants';
import type { Attachments } from '../attachments';
import type { Message } from './types';

export const MAX_RETAINED_UNANSWERED_RUNS = 5;

const SAFE_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

export type TerminalUnansweredRunStatus = 'failed' | 'interrupted' | 'cancelled';

export interface RetainedUnansweredRun {
  readonly runId: string;
  readonly status: TerminalUnansweredRunStatus;
  readonly errorCode?: string;
}

export function sanitizeTurnStatusErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'string') return undefined;
  const trimmed = error.trim();
  return SAFE_ERROR_CODE_RE.test(trimmed) ? trimmed : undefined;
}

export function formatUnansweredTurnStatusBridge(status: TerminalUnansweredRunStatus, errorCode?: string): string {
  if (status === 'cancelled') {
    return '<tidehand_turn_status status="cancelled">The previous attempt for this user message was stopped by the user before producing a final reply. Only resume or act on this stopped request if the user explicitly asks to continue it, and verify workspace or external state before assuming whether any action took effect.</tidehand_turn_status>';
  }
  const safeCode = sanitizeTurnStatusErrorCode(errorCode);
  const codeAttr = safeCode ? ` code="${safeCode}"` : '';
  if (status === 'interrupted') {
    return `<tidehand_turn_status status="interrupted"${codeAttr}>The previous attempt for this user message was interrupted before producing a final reply. Verify workspace or external state before assuming whether any action took effect.</tidehand_turn_status>`;
  }
  return `<tidehand_turn_status status="failed"${codeAttr}>The previous attempt for this user message failed before producing a final reply. Verify workspace or external state before assuming whether any action took effect.</tidehand_turn_status>`;
}

/**
 * Collects up to `MAX_RETAINED_UNANSWERED_RUNS` most recent distinct terminal
 * unanswered (`failed` / `cancelled`) runs after the active compaction boundary
 * whose user messages may safely be retained in `prior` prompt history.
 */
export function collectRetainedUnansweredRuns(params: {
  store: Store;
  currentRun: Run;
  messages: readonly Message[];
  ownMessage: Message | undefined;
  attemptTime: number;
  sameRunCompanionIds: ReadonlySet<string>;
  answeredMessageIds: ReadonlySet<string>;
  answeredRunIds: ReadonlySet<string>;
  compactionCoveredUntilSeq?: number;
  enforcePrincipalMatch: boolean;
  maxRetainedRuns?: number;
}): Map<string, RetainedUnansweredRun> {
  const {
    store,
    currentRun,
    messages,
    ownMessage,
    attemptTime,
    sameRunCompanionIds,
    answeredMessageIds,
    answeredRunIds,
    compactionCoveredUntilSeq,
    enforcePrincipalMatch,
    maxRetainedRuns = MAX_RETAINED_UNANSWERED_RUNS,
  } = params;

  if (maxRetainedRuns <= 0) return new Map();

  const currentPrincipalId = enforcePrincipalMatch ? resolveRunPrincipalId(currentRun) : undefined;
  const runCache = new Map<string, Run | null>();
  const eligibleByRunId = new Map<string, { info: RetainedUnansweredRun; maxSeq: number }>();

  for (const message of messages) {
    if (message.role !== 'user') continue;
    if (sameRunCompanionIds.has(message.id)) continue;
    if (answeredMessageIds.has(message.id)) continue;
    if (ownMessage && message.seq >= ownMessage.seq) continue;
    if (!ownMessage && message.createdAt > attemptTime) continue;
    if (typeof compactionCoveredUntilSeq === 'number' && message.seq <= compactionCoveredUntilSeq) continue;

    const runId = typeof message.runId === 'string' && message.runId.trim() ? message.runId.trim() : undefined;
    if (!runId || runId === currentRun.id || answeredRunIds.has(runId)) continue;

    let priorRun = runCache.get(runId);
    if (priorRun === undefined) {
      priorRun = store.get<Run>(STORE_TABLES.runs, runId) ?? null;
      runCache.set(runId, priorRun);
    }
    if (!priorRun) continue;
    if (priorRun.status !== 'failed' && priorRun.status !== 'interrupted' && priorRun.status !== 'cancelled') continue;
    if (enforcePrincipalMatch && resolveRunPrincipalId(priorRun) !== currentPrincipalId) continue;

    const existing = eligibleByRunId.get(runId);
    if (existing) {
      existing.maxSeq = Math.max(existing.maxSeq, message.seq);
    } else {
      eligibleByRunId.set(runId, {
        info: {
          runId,
          status: priorRun.status,
          errorCode: sanitizeTurnStatusErrorCode(priorRun.error),
        },
        maxSeq: message.seq,
      });
    }
  }

  if (eligibleByRunId.size <= maxRetainedRuns) {
    return new Map([...eligibleByRunId.entries()].map(([runId, entry]) => [runId, entry.info]));
  }

  const kept = [...eligibleByRunId.entries()].sort((a, b) => a[1].maxSeq - b[1].maxSeq).slice(-maxRetainedRuns);
  return new Map(kept.map(([runId, entry]) => [runId, entry.info]));
}

export interface PriorBotHistoryResult {
  readonly prior: Message[];
  readonly answeredMessageIds: Set<string>;
  readonly answeredRunIds: Set<string>;
  readonly retainedUnansweredRuns: Map<string, RetainedUnansweredRun>;
  readonly lastCompletedInteractiveSeq: number;
}

/**
 * Selects chronological prior conversation messages for a BOT turn, keeping all
 * assistant replies, answered user messages, and up to `MAX_RETAINED_UNANSWERED_RUNS`
 * terminal unanswered (`failed` / `interrupted` / `cancelled`) user turns.
 */
export function buildPriorBotHistory(params: {
  store: Store;
  currentRun: Run;
  messages: readonly Message[];
  ownMessage: Message | undefined;
  attemptTime: number;
  sameRunCompanionIds: ReadonlySet<string>;
  compactionCoveredUntilSeq?: number;
  includeUnanswered: boolean;
  enforcePrincipalMatch: boolean;
}): PriorBotHistoryResult {
  const {
    store,
    currentRun,
    messages,
    ownMessage,
    attemptTime,
    sameRunCompanionIds,
    compactionCoveredUntilSeq,
    includeUnanswered,
    enforcePrincipalMatch,
  } = params;

  const byId = new Map(messages.map((message) => [message.id, message]));
  const answeredMessageIds = new Set(
    messages.flatMap((message) => (message.userMessageId ? [message.userMessageId] : [])),
  );
  const answeredRunAnchor = new Map<string, Message | undefined>();
  let lastCompletedInteractiveSeq = 0;
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    const originalUser = message.userMessageId ? byId.get(message.userMessageId) : undefined;
    if (typeof message.completedSeq === 'number') {
      // Anchor on the answered user message's seq when present so a user message queued while this
      // turn was still running (with seq between originalUser.seq and assistant.seq) that later
      // fails is still recognized as a trailing unanswered turn requiring native-session rebuild.
      lastCompletedInteractiveSeq = Math.max(
        lastCompletedInteractiveSeq,
        originalUser ? originalUser.seq : message.seq,
      );
    }
    if (!message.runId) continue;
    if (!answeredRunAnchor.has(message.runId) || (!answeredRunAnchor.get(message.runId) && originalUser)) {
      answeredRunAnchor.set(message.runId, originalUser);
    }
  }
  const answeredRunIds = new Set(answeredRunAnchor.keys());
  const retainedUnansweredRuns = includeUnanswered
    ? collectRetainedUnansweredRuns({
        store,
        currentRun,
        messages,
        ownMessage,
        attemptTime,
        sameRunCompanionIds,
        answeredMessageIds,
        answeredRunIds,
        compactionCoveredUntilSeq,
        enforcePrincipalMatch,
      })
    : new Map<string, RetainedUnansweredRun>();

  const priorEntries: Array<{ message: Message; anchorSeq: number; roleOrder: number }> = [];
  for (const message of messages) {
    if (message.role === 'system') continue;
    if (sameRunCompanionIds.has(message.id)) continue;
    const isAnsweredRunUser = message.role === 'user' && Boolean(message.runId && answeredRunAnchor.has(message.runId));
    const isRetainedUnansweredUser =
      message.role === 'user' &&
      !answeredMessageIds.has(message.id) &&
      !isAnsweredRunUser &&
      Boolean(message.runId && retainedUnansweredRuns.has(message.runId));
    const authorMessage = message.userMessageId
      ? byId.get(message.userMessageId)
      : isAnsweredRunUser && message.runId
        ? answeredRunAnchor.get(message.runId)
        : undefined;
    const position = authorMessage ?? message;
    if (ownMessage && position.seq >= ownMessage.seq) continue;
    if (!ownMessage && position.createdAt > attemptTime) continue;
    if (
      !(
        message.role === 'assistant' ||
        answeredMessageIds.has(message.id) ||
        isAnsweredRunUser ||
        isRetainedUnansweredUser
      )
    ) {
      continue;
    }
    priorEntries.push({
      message,
      anchorSeq: position.seq,
      roleOrder: message.role === 'assistant' ? 1 : 0,
    });
  }
  // Keep answered assistant replies logically adjacent to their user turn anchor so a message
  // queued during an earlier turn (e.g. U1(1), U2_queued(2), A1(3)) orders as [U1, A1, U2].
  priorEntries.sort((a, b) => a.anchorSeq - b.anchorSeq || a.roleOrder - b.roleOrder || a.message.seq - b.message.seq);
  const prior = priorEntries.map((entry) => entry.message);

  return { prior, answeredMessageIds, answeredRunIds, retainedUnansweredRuns, lastCompletedInteractiveSeq };
}

/**
 * Coalesces selected prior messages into strict alternating `PromptMessage[]` turns,
 * pairing terminal unanswered user run groups with factual `<tidehand_turn_status>`
 * assistant bridges while maintaining 1:1 `historyIdGroups` / `historyMaxSeqs` alignment.
 */
export function buildCoalescedBotHistory(params: {
  botId: string;
  selectedMessages: readonly Message[];
  attachments?: Attachments;
  answeredMessageIds: ReadonlySet<string>;
  answeredRunIds: ReadonlySet<string>;
  retainedUnansweredRuns: ReadonlyMap<string, RetainedUnansweredRun>;
  lastCompletedInteractiveSeq: number;
}): {
  coalescedHistory: PromptMessage[];
  coalescedHistoryIdGroups: string[][];
  coalescedHistoryMaxSeqs: number[];
  historyHasImages: boolean;
  hasTrailingUnansweredTurns: boolean;
} {
  const {
    botId,
    selectedMessages,
    attachments,
    answeredMessageIds,
    answeredRunIds,
    retainedUnansweredRuns,
    lastCompletedInteractiveSeq,
  } = params;

  let historyHasImages = false;
  let hasTrailingUnansweredTurns = false;
  const coalescedHistory: PromptMessage[] = [];
  const coalescedHistoryIdGroups: string[][] = [];
  const coalescedHistoryMaxSeqs: number[] = [];
  let pendingUnansweredBridge: { run: RetainedUnansweredRun; ids: string[]; maxSeq: number } | undefined;
  let lastEntryUnansweredRunId: string | undefined;

  const flushPendingUnansweredBridge = () => {
    if (!pendingUnansweredBridge) return;
    const bridgeText = formatUnansweredTurnStatusBridge(
      pendingUnansweredBridge.run.status,
      pendingUnansweredBridge.run.errorCode,
    );
    coalescedHistory.push({ role: 'assistant', content: bridgeText });
    coalescedHistoryIdGroups.push([...pendingUnansweredBridge.ids]);
    coalescedHistoryMaxSeqs.push(pendingUnansweredBridge.maxSeq);
    pendingUnansweredBridge = undefined;
    lastEntryUnansweredRunId = undefined;
  };

  for (const message of selectedMessages) {
    const role = message.role as 'user' | 'assistant';
    const unansweredRun =
      role === 'user' &&
      !answeredMessageIds.has(message.id) &&
      !(message.runId && answeredRunIds.has(message.runId)) &&
      message.runId
        ? retainedUnansweredRuns.get(message.runId)
        : undefined;
    if (pendingUnansweredBridge && (!unansweredRun || unansweredRun.runId !== pendingUnansweredBridge.run.runId)) {
      flushPendingUnansweredBridge();
    }
    if (unansweredRun && message.seq > lastCompletedInteractiveSeq) {
      hasTrailingUnansweredTurns = true;
    }
    const rawContent = renderMentionDisplayText(message.text);
    const content =
      role === 'user' && message.cardAction
        ? formatCardActionPromptContent(rawContent, message.cardAction)
        : rawContent ||
          (role === 'user' && message.location
            ? `[Shared location (${message.location.precision}): ${message.location.label}]`
            : '');
    let imageParts: PromptPart[] | undefined;
    if (role === 'user' && attachments && message.attachments?.length) {
      const imgIds = message.attachments
        .filter((att) => att.kind === 'image' || att.mimeType?.startsWith('image/'))
        .map((att) => att.id);
      if (imgIds.length > 0) {
        const resolvedHist = attachments.resolveForPrompt(botId, imgIds);
        const imgs = resolvedHist.parts.filter((part: PromptPart) => part.type === 'image');
        if (imgs.length > 0) {
          imageParts = imgs;
          historyHasImages = true;
        }
      }
    }
    const prev = coalescedHistory[coalescedHistory.length - 1];
    // Never merge an unanswered user turn into an answered user entry (or vice versa) so
    // `historyIdGroups` floor filtering (`buildHistorySince`) can never leak pre-floor messages.
    const sameCategoryUser =
      role !== 'user' || lastEntryUnansweredRunId === (unansweredRun ? unansweredRun.runId : undefined);
    if (prev && prev.role === role && sameCategoryUser) {
      prev.content = `${prev.content}\n\n${content}`;
      if (prev.parts?.length) {
        const updatedParts: PromptPart[] = prev.parts.map((part, idx) =>
          idx === 0 && part.type === 'text' ? { type: 'text', text: prev.content } : part,
        );
        if (updatedParts[0]?.type !== 'text') {
          updatedParts.unshift({ type: 'text', text: prev.content });
        }
        prev.parts = imageParts?.length ? [...updatedParts, ...imageParts] : updatedParts;
      } else if (imageParts?.length) {
        prev.parts = [{ type: 'text', text: prev.content }, ...imageParts];
      }
      const activeGroup = coalescedHistoryIdGroups[coalescedHistoryIdGroups.length - 1]!;
      activeGroup.push(message.id);
      const nextMaxSeq = Math.max(coalescedHistoryMaxSeqs[coalescedHistoryMaxSeqs.length - 1]!, message.seq);
      coalescedHistoryMaxSeqs[coalescedHistoryMaxSeqs.length - 1] = nextMaxSeq;
      if (unansweredRun && pendingUnansweredBridge) {
        pendingUnansweredBridge.ids.push(message.id);
        pendingUnansweredBridge.maxSeq = Math.max(pendingUnansweredBridge.maxSeq, message.seq);
      }
    } else {
      coalescedHistory.push({
        role,
        content,
        ...(imageParts?.length ? { parts: [{ type: 'text', text: content }, ...imageParts] } : {}),
      });
      coalescedHistoryIdGroups.push([message.id]);
      coalescedHistoryMaxSeqs.push(message.seq);
      lastEntryUnansweredRunId = role === 'user' ? unansweredRun?.runId : undefined;
      if (unansweredRun) {
        pendingUnansweredBridge = { run: unansweredRun, ids: [message.id], maxSeq: message.seq };
      }
    }
  }
  flushPendingUnansweredBridge();

  return {
    coalescedHistory,
    coalescedHistoryIdGroups,
    coalescedHistoryMaxSeqs,
    historyHasImages,
    hasTrailingUnansweredTurns,
  };
}
