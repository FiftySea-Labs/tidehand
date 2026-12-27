import { useCallback, useMemo } from 'react';
import type React from 'react';
import type { MobileChatMessage, MobileConversationItem } from '../../features/bots/botChatStore';
import { normalizeSteerDeliveryResult } from '../../features/bots/durableOutbox';
import { appendOptimisticSteeredMessage, useChatStore, useRunStreamStore } from '../../stores/remoteStores';
import { prioritizeQueuedSessionRun } from './botQueueSendHelpers';

interface ActiveRpcLike {
  invoke: (action: string, input?: Record<string, unknown>) => Promise<unknown>;
}

interface QueueControlHandle {
  promoteQueuedToSteer: (runId: string) => Promise<unknown>;
  resumePausedQueue: (runId: string) => Promise<unknown>;
  pauseQueuedRun: (runId: string) => Promise<unknown>;
  mergeQueuedRuns: (botId: string, sessionId: string, runIds: string[]) => Promise<unknown>;
  lockQueuedEdit: (runId: string, lock: boolean) => Promise<unknown>;
  updateQueued: (runId: string, text: string) => Promise<unknown>;
  reorderQueued: (botId: string, sessionId: string, runIds: string[]) => Promise<unknown>;
  loadPage: (
    botId: string,
    sessionId: string,
  ) => Promise<{ messages: MobileChatMessage[]; hasMore: boolean; nextBeforeSeq?: number }>;
}

export interface PromoteQueuedToSteerResult {
  delivery: 'steered' | 'queued';
  runId?: string;
  messageId?: string;
  reason?: string;
}

/**
 * Cohesive hook for AI conversation title regeneration and queued BOT run controls
 * (promote to steer, edit, reorder, pause/resume, multi-item merge, and split into a new conversation).
 */
export function useBotTitleAndQueueActions<
  TQueued extends { runId: string; text: string; restorePaused?: boolean; userPaused?: boolean },
>(params: {
  getActiveRpc: () => ActiveRpcLike | null;
  chatCtrlRef: React.MutableRefObject<QueueControlHandle | null>;
  activeHostRef: React.MutableRefObject<{ hostId: string } | null>;
  nextBeforeSeqRef: React.MutableRefObject<Record<string, number | undefined>>;
  requireOnline: (ctrl: QueueControlHandle | null) => QueueControlHandle;
  setConversationsByBot: React.Dispatch<React.SetStateAction<Record<string, MobileConversationItem[]>>>;
  setQueuedBySession: React.Dispatch<React.SetStateAction<Record<string, TQueued[]>>>;
  setMessagesBySession: React.Dispatch<React.SetStateAction<Record<string, MobileChatMessage[]>>>;
  setHasMoreBySession: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  setProjectedSessionMessages: (sessionId: string, incoming: readonly MobileChatMessage[]) => void;
}) {
  const {
    getActiveRpc,
    chatCtrlRef,
    activeHostRef,
    nextBeforeSeqRef,
    requireOnline,
    setConversationsByBot,
    setQueuedBySession,
    setMessagesBySession,
    setHasMoreBySession,
    setProjectedSessionMessages,
  } = params;

  const regenerateBotSessionTitle = useCallback(
    async (botId: string, sessionId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      const updated = (await rpc.invoke('conversations.regenerateTitle', { botId, sessionId })) as
        | { title?: string; titleSource?: MobileConversationItem['titleSource']; version?: number }
        | undefined;
      if (updated?.title) {
        setConversationsByBot((prev) => ({
          ...prev,
          [botId]: (prev[botId] ?? []).map((c) =>
            c.id === sessionId
              ? {
                  ...c,
                  title: updated.title!,
                  ...(updated.titleSource ? { titleSource: updated.titleSource } : {}),
                  ...(typeof updated.version === 'number' ? { version: updated.version } : {}),
                }
              : c,
          ),
        }));
      }
    },
    [getActiveRpc, setConversationsByBot],
  );

  const splitQueuedRunToNewSession = useCallback(
    async (runId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) return undefined;
      return (await rpc.invoke('runs.splitQueuedToNewSession', { runId })) as { sessionId?: string } | undefined;
    },
    [getActiveRpc],
  );

  const promoteQueuedToSteer = useCallback(
    async (sessionId: string, runId: string): Promise<PromoteQueuedToSteerResult> => {
      const ctrl = requireOnline(chatCtrlRef.current);
      const existingQueued = (useChatStore.getState().queuedBySession[sessionId] ?? []).find(
        (item) => item.runId === runId,
      );
      const raw = (await ctrl.promoteQueuedToSteer(runId)) as
        | { delivery?: string; runId?: string; messageId?: string; reason?: string }
        | undefined;
      const normalized = normalizeSteerDeliveryResult(raw);
      const messageId = typeof raw?.messageId === 'string' && raw.messageId.trim() ? raw.messageId.trim() : undefined;
      if (normalized.delivery === 'steered') {
        const targetRunId = normalized.runId || runId;
        setQueuedBySession((prev) => ({
          ...prev,
          [sessionId]: (prev[sessionId] ?? []).filter((item) => item.runId !== runId),
        }));
        if (existingQueued?.text) {
          const syntheticReqId = messageId || `promote-${targetRunId}-${Date.now().toString(36)}`;
          setMessagesBySession((prev) => {
            const current = prev[sessionId] ?? [];
            const next = appendOptimisticSteeredMessage(current, {
              messageId,
              requestId: syntheticReqId,
              text: existingQueued.text,
              runId: targetRunId,
              steered: true,
            });
            return next === current ? prev : { ...prev, [sessionId]: next };
          });
          useRunStreamStore.getState().recordOptimisticSteeredInput(targetRunId, {
            id: messageId || syntheticReqId,
            text: existingQueued.text,
          });
          const hostId = activeHostRef.current?.hostId;
          const target = useRunStreamStore.getState().runTargets[targetRunId];
          if (hostId && target?.kind === 'bot') {
            void ctrl
              .loadPage(target.botId, sessionId)
              .then((page) => {
                if (activeHostRef.current?.hostId !== hostId || chatCtrlRef.current !== ctrl) return;
                nextBeforeSeqRef.current[sessionId] = page.nextBeforeSeq;
                setHasMoreBySession((prev) => ({ ...prev, [sessionId]: page.hasMore }));
                setProjectedSessionMessages(sessionId, page.messages);
              })
              .catch(() => {
                // Best-effort post-promotion transcript reconciliation.
              });
          }
        }
        return {
          delivery: 'steered',
          runId: targetRunId,
          ...(messageId ? { messageId } : {}),
        };
      }
      // Fallback queued: preserve the entry and prioritize it to the head unless host kept cross-principal ordering.
      if (normalized.reason !== 'CROSS_PRINCIPAL_ACTIVE_TURN') {
        setQueuedBySession((prev) => prioritizeQueuedSessionRun(prev, sessionId, runId));
      }
      return {
        delivery: 'queued',
        runId: normalized.runId || runId,
        ...(normalized.reason ? { reason: normalized.reason } : {}),
      };
    },
    [
      activeHostRef,
      chatCtrlRef,
      nextBeforeSeqRef,
      requireOnline,
      setHasMoreBySession,
      setMessagesBySession,
      setProjectedSessionMessages,
      setQueuedBySession,
    ],
  );

  const updateQueuedMessage = useCallback(
    async (sessionId: string, runId: string, text: string) => {
      const ctrl = chatCtrlRef.current;
      const trimmed = text.trim();
      if (!ctrl || !trimmed) return;
      await ctrl.lockQueuedEdit(runId, true).catch(() => {});
      try {
        await ctrl.updateQueued(runId, trimmed);
        setQueuedBySession((prev) => ({
          ...prev,
          [sessionId]: (prev[sessionId] ?? []).map((item) =>
            item.runId === runId ? { ...item, text: trimmed } : item,
          ),
        }));
      } finally {
        await ctrl.lockQueuedEdit(runId, false).catch(() => {});
      }
    },
    [chatCtrlRef, setQueuedBySession],
  );

  const reorderQueuedMessages = useCallback(
    async (botId: string, sessionId: string, runIds: string[]) => {
      const ctrl = chatCtrlRef.current;
      if (!ctrl || !botId || !sessionId || runIds.length < 2) return;
      await ctrl.reorderQueued(botId, sessionId, runIds);
      setQueuedBySession((prev) => {
        const current = prev[sessionId] ?? [];
        const byId = new Map(current.map((item) => [item.runId, item]));
        const reordered = runIds.map((id) => byId.get(id)).filter((x): x is TQueued => Boolean(x));
        return { ...prev, [sessionId]: reordered };
      });
    },
    [chatCtrlRef, setQueuedBySession],
  );

  const resumePausedQueue = useCallback(
    async (sessionId: string, runId: string) => {
      await requireOnline(chatCtrlRef.current).resumePausedQueue(runId);
      setQueuedBySession((prev) => ({
        ...prev,
        [sessionId]: (prev[sessionId] ?? []).map((item) =>
          item.runId === runId ? { ...item, restorePaused: undefined, userPaused: undefined } : item,
        ),
      }));
    },
    [chatCtrlRef, requireOnline, setQueuedBySession],
  );

  const pauseQueuedRun = useCallback(
    async (sessionId: string, runId: string) => {
      await requireOnline(chatCtrlRef.current).pauseQueuedRun(runId);
      setQueuedBySession((prev) => ({
        ...prev,
        [sessionId]: (prev[sessionId] ?? []).map((item) =>
          item.runId === runId ? { ...item, userPaused: true } : item,
        ),
      }));
    },
    [chatCtrlRef, requireOnline, setQueuedBySession],
  );

  const mergeQueuedRuns = useCallback(
    async (botId: string, sessionId: string, runIds: string[]) => {
      if (runIds.length < 2) return;
      const res = (await requireOnline(chatCtrlRef.current).mergeQueuedRuns(botId, sessionId, runIds)) as
        | {
            run?: { id?: string; userPaused?: boolean; request?: { input?: { text?: string } } };
            mergedRunIds?: string[];
          }
        | undefined;
      const survivorId = res?.run?.id ?? runIds[0]!;
      const absorbed = new Set(res?.mergedRunIds ?? runIds.slice(1));
      const nextText = typeof res?.run?.request?.input?.text === 'string' ? res.run.request.input.text : undefined;
      setQueuedBySession((prev) => {
        const list = prev[sessionId] ?? [];
        const fallbackMergedText =
          nextText ??
          list
            .filter((item) => runIds.includes(item.runId))
            .map((item) => item.text.trim())
            .filter(Boolean)
            .join('\n\n');
        return {
          ...prev,
          [sessionId]: list
            .filter((item) => !absorbed.has(item.runId))
            .map((item) =>
              item.runId === survivorId
                ? {
                    ...item,
                    text: fallbackMergedText,
                    restorePaused: undefined,
                    userPaused: res?.run?.userPaused === true ? true : undefined,
                  }
                : item,
            ),
        };
      });
    },
    [chatCtrlRef, requireOnline, setQueuedBySession],
  );

  return useMemo(
    () => ({
      regenerateBotSessionTitle,
      splitQueuedRunToNewSession,
      promoteQueuedToSteer,
      updateQueuedMessage,
      reorderQueuedMessages,
      resumePausedQueue,
      pauseQueuedRun,
      mergeQueuedRuns,
    }),
    [
      regenerateBotSessionTitle,
      splitQueuedRunToNewSession,
      promoteQueuedToSteer,
      updateQueuedMessage,
      reorderQueuedMessages,
      resumePausedQueue,
      pauseQueuedRun,
      mergeQueuedRuns,
    ],
  );
}
