import { useCallback, useMemo } from 'react';
import type React from 'react';
import type { MobileConversationItem } from '../../features/bots/botChatStore';

interface ActiveRpcLike {
  invoke: (action: string, input?: Record<string, unknown>) => Promise<unknown>;
}

interface QueueControlHandle {
  promoteQueuedToSteer: (runId: string) => Promise<unknown>;
  resumePausedQueue: (runId: string) => Promise<unknown>;
}

/**
 * Cohesive hook for AI conversation title regeneration and queued BOT run controls
 * (promote to steer, resume paused, and split into a new conversation).
 */
export function useBotTitleAndQueueActions<TQueued extends { runId: string; restorePaused?: boolean }>(params: {
  getActiveRpc: () => ActiveRpcLike | null;
  chatCtrlRef: React.MutableRefObject<QueueControlHandle | null>;
  requireOnline: (ctrl: QueueControlHandle | null) => QueueControlHandle;
  setConversationsByBot: React.Dispatch<React.SetStateAction<Record<string, MobileConversationItem[]>>>;
  setQueuedBySession: React.Dispatch<React.SetStateAction<Record<string, TQueued[]>>>;
}) {
  const { getActiveRpc, chatCtrlRef, requireOnline, setConversationsByBot, setQueuedBySession } = params;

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
    async (sessionId: string, runId: string) => {
      const ctrl = chatCtrlRef.current;
      if (!ctrl) return;
      await ctrl.promoteQueuedToSteer(runId);
      setQueuedBySession((prev) => ({
        ...prev,
        [sessionId]: (prev[sessionId] ?? []).filter((item) => item.runId !== runId),
      }));
    },
    [chatCtrlRef, setQueuedBySession],
  );

  const resumePausedQueue = useCallback(
    async (sessionId: string, runId: string) => {
      await requireOnline(chatCtrlRef.current).resumePausedQueue(runId);
      setQueuedBySession((prev) => ({
        ...prev,
        [sessionId]: (prev[sessionId] ?? []).map((item) =>
          item.runId === runId ? { ...item, restorePaused: undefined } : item,
        ),
      }));
    },
    [chatCtrlRef, requireOnline, setQueuedBySession],
  );

  return useMemo(
    () => ({ regenerateBotSessionTitle, splitQueuedRunToNewSession, promoteQueuedToSteer, resumePausedQueue }),
    [regenerateBotSessionTitle, splitQueuedRunToNewSession, promoteQueuedToSteer, resumePausedQueue],
  );
}
