import { useCallback } from 'react';
import type { RemoteRpcClient, RemoteTopic } from '@tidehand/remote-protocol';
import type { createBotChatController, MobileActiveRunStream } from '../../features/bots/botChatStore';
import type { MobileGroupRound } from '../../features/groups/groupChatStore';
import {
  isRunStatusActive,
  shouldApplyRunSnapshot,
  useRunStreamStore,
  type createStreamBatcher,
} from '../../stores/remoteStores';
import type { RunTarget } from './types';

export function useRunStreamControllers(params: {
  chatCtrlRef: { current: ReturnType<typeof createBotChatController> | null };
  streamBatcherRef: { current: ReturnType<typeof createStreamBatcher> | null };
  activeGroupSessionRef: { current: Map<string, string> };
  getActiveRpc: () => RemoteRpcClient | null;
  registerRunTarget: (runId: string, target: RunTarget) => void;
  clearRunTarget: (runId: string) => void;
}) {
  const { chatCtrlRef, streamBatcherRef, activeGroupSessionRef, getActiveRpc, registerRunTarget, clearRunTarget } =
    params;

  const reconcileTerminalRun = useCallback(
    (
      runId: string,
      snapshot: {
        status: string;
        text?: string;
        reasoning?: string;
        error?: string;
        errorDetail?: string | Record<string, unknown>;
        endedAt?: number;
        lastSeq?: number;
        result?: Record<string, unknown>;
        steps?: unknown[];
      },
    ) => {
      if (!runId || isRunStatusActive(snapshot.status)) return;
      const merged = chatCtrlRef.current?.reconcileRunSnapshot(runId, snapshot as Record<string, unknown>);
      streamBatcherRef.current?.delete(runId);
      useRunStreamStore.getState().updateActiveRuns((prev) => {
        const existing = prev[runId];
        const nextSnap: MobileActiveRunStream = merged ?? {
          ...(existing ?? {
            runId,
            status: snapshot.status,
            text: '',
            reasoningText: '',
            steps: [],
            lastSeq: 0,
          }),
          status: snapshot.status,
          ...(typeof snapshot.text === 'string' && snapshot.text.length >= (existing?.text.length ?? 0)
            ? { text: snapshot.text }
            : {}),
          ...(typeof snapshot.reasoning === 'string' &&
          snapshot.reasoning.length >= (existing?.reasoningText.length ?? 0)
            ? { reasoningText: snapshot.reasoning }
            : {}),
          ...(typeof snapshot.error === 'string' ? { error: snapshot.error } : {}),
          endedAt: snapshot.endedAt ?? existing?.endedAt ?? Date.now(),
          lastSeq: Math.max(existing?.lastSeq ?? 0, snapshot.lastSeq ?? 0),
        };
        return shouldApplyRunSnapshot(existing, nextSnap) ? { ...prev, [runId]: nextSnap } : prev;
      });
      clearRunTarget(runId);
      const rpc = getActiveRpc();
      if (rpc) {
        void rpc.unsubscribe([`run:${runId}` as RemoteTopic]).catch(() => {});
      }
    },
    [chatCtrlRef, clearRunTarget, getActiveRpc, streamBatcherRef],
  );

  const registerGroupRunStreams = useCallback(
    async (rpc: RemoteRpcClient, groupChatId: string, groupSessionId: string, runIds: string[], roundId?: string) => {
      activeGroupSessionRef.current.set(groupChatId, groupSessionId);
      const ctrl = chatCtrlRef.current;
      const botIdByRunId = new Map<string, string>();
      if (roundId && runIds.length > 0) {
        const round = await rpc.invoke<MobileGroupRound>('groupChats.rounds.get', { roundId }).catch(() => null);
        if (round && Array.isArray(round.targetBotIds) && Array.isArray(round.activeRunIds)) {
          round.activeRunIds.forEach((rid, idx) => {
            const bid = round.targetBotIds[idx];
            if (bid) botIdByRunId.set(rid, bid);
          });
        }
      }
      const activeTopics: RemoteTopic[] = [`group:${groupChatId}:sessions` as RemoteTopic];
      const terminalTopics: RemoteTopic[] = [];
      const seeded: MobileActiveRunStream[] = [];
      for (const rid of runIds) {
        const snapshot: MobileActiveRunStream = {
          runId: rid,
          status: 'running',
          text: '',
          reasoningText: '',
          steps: [],
          lastSeq: 0,
        };
        const merged = ctrl ? ctrl.seedActiveRun(snapshot) : snapshot;
        if (merged.endedAt !== undefined || !isRunStatusActive(merged.status)) {
          clearRunTarget(rid);
          terminalTopics.push(`run:${rid}` as RemoteTopic);
          continue;
        }
        registerRunTarget(rid, {
          kind: 'group',
          groupChatId,
          groupSessionId,
          roundId,
          botId: botIdByRunId.get(rid),
        });
        seeded.push(merged);
        activeTopics.push(`run:${rid}` as RemoteTopic);
      }
      if (seeded.length > 0) {
        useRunStreamStore.getState().updateActiveRuns((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const snap of seeded) {
            const existing = next[snap.runId];
            if (!existing || shouldApplyRunSnapshot(existing, snap)) {
              next[snap.runId] = snap;
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
      if (terminalTopics.length > 0) {
        void rpc.unsubscribe(terminalTopics).catch(() => {});
      }
      void rpc.subscribe(activeTopics).catch(() => {});
    },
    [activeGroupSessionRef, chatCtrlRef, clearRunTarget, registerRunTarget],
  );

  return { reconcileTerminalRun, registerGroupRunStreams };
}
