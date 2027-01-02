import type React from 'react';
import type { ConnectionState } from '@tidehand/remote-protocol';
import type { createBotChatController, MobileActiveRunStream } from '../../features/bots/botChatStore';
import type { createFlowController } from '../../features/flows/flowStore';
import { useProjectStudioStore } from '../../features/projects/projectStudioStore';
import {
  type createStreamBatcher,
  type HostSessionStoreState,
  useAttentionStore,
  useChatStore,
  useFlowStore,
  useHostSessionStore,
  useRosterStore,
  useRunStreamStore,
  type WorkspaceHydrationState,
} from '../../stores/remoteStores';
import type { PairedHostCredential } from '../../transport/secureStore';
import type { RunTarget } from './types';

export interface ClearWorkspaceViewRefs {
  streamBatcherRef: React.MutableRefObject<ReturnType<typeof createStreamBatcher<MobileActiveRunStream>> | null>;
  chatCtrlRef: React.MutableRefObject<ReturnType<typeof createBotChatController> | null>;
  chatCtrlHostIdRef?: React.MutableRefObject<string | null>;
  flowCtrlRef: React.MutableRefObject<ReturnType<typeof createFlowController> | null>;
  runTargetRef: React.MutableRefObject<Map<string, RunTarget>>;
  activeBotSessionRef: React.MutableRefObject<Map<string, string>>;
  activeGroupSessionRef: React.MutableRefObject<Map<string, string>>;
  nextBeforeSeqRef: React.MutableRefObject<Record<string, number | undefined>>;
  pageEtagBySessionRef: React.MutableRefObject<Map<string, string>>;
  hydrationStateRef: React.MutableRefObject<WorkspaceHydrationState>;
}

export interface ClearWorkspaceViewOptions {
  /**
   * When present, commits `activeHost` inside the same synchronous
   * `useHostSessionStore.patch(...)` call that clears `effectiveAcl`, `hostSummary`,
   * `hostCapabilities`, `hydrationState`, and (optionally) `connectionState`.
   * Prevents synchronous Zustand subscribers from observing a torn intermediate
   * `(nextHost, prevEffectiveAcl, prevConnectionState)` snapshot.
   */
  nextActiveHost?: PairedHostCredential | null;
  nextConnectionState?: ConnectionState;
}

/**
 * Atomically resets active workspace view state and controller references when
 * switching hosts, disconnecting, revoking, or leaving Demo Mode.
 *
 * Ordering invariants:
 * 1. Dispose and null outgoing `chatCtrlRef` / `flowCtrlRef` FIRST so no synchronous
 *    store subscriber can dispatch requests against the previous host's controller.
 * 2. Commit a single atomic `useHostSessionStore.patch(...)` updating `activeHost`,
 *    `effectiveAcl: null`, `hostSummary: null`, `hostCapabilities`, `hydrationState: 'empty'`,
 *    `quietStartUntil: 0`, and `connectionState` before clearing non-host stores so
 *    live-meta persistence sees `hydrationState === 'empty'` and never prunes/persists
 *    cleared roster slices against the outgoing host.
 * 3. Reset run-stream, roster, chat, flow, and attention stores.
 */
export function resetActiveWorkspaceView(refs: ClearWorkspaceViewRefs, options?: ClearWorkspaceViewOptions): void {
  refs.streamBatcherRef.current?.clear();
  refs.chatCtrlRef.current?.dispose();
  refs.chatCtrlRef.current = null;
  if (refs.chatCtrlHostIdRef) {
    refs.chatCtrlHostIdRef.current = null;
  }
  refs.flowCtrlRef.current = null;
  refs.runTargetRef.current.clear();
  refs.activeBotSessionRef.current.clear();
  refs.activeGroupSessionRef.current.clear();
  refs.nextBeforeSeqRef.current = {};
  refs.pageEtagBySessionRef.current.clear();

  const hostPatch: Partial<Omit<HostSessionStoreState, 'patch'>> = {
    hostSummary: null,
    effectiveAcl: null,
    hostCapabilities: new Set(),
    hydrationState: 'empty',
    quietStartUntil: 0,
    quietFallbackRoute: null,
  };
  if (options && 'nextActiveHost' in options) {
    hostPatch.activeHost = options.nextActiveHost ?? null;
  }
  if (options?.nextConnectionState !== undefined) {
    hostPatch.connectionState = options.nextConnectionState;
  }
  useHostSessionStore.getState().patch(hostPatch);
  if (refs.hydrationStateRef.current !== 'empty') {
    refs.hydrationStateRef.current = 'empty';
  }

  const runStreamStore = useRunStreamStore.getState();
  runStreamStore.clearActiveRuns();
  runStreamStore.clearAllFailedRuns();

  useRosterStore.getState().patch({
    bots: [],
    botGroups: [],
    sidebarPrefs: null,
    groupChats: [],
    projects: [],
  });
  useChatStore.getState().patch({
    groupSessionsByChat: {},
    groupMessagesBySession: {},
    conversationsByBot: {},
    messagesBySession: {},
    hasMoreBySession: {},
    queuedBySession: {},
    memoryEpochByBot: {},
  });
  useFlowStore.getState().patch({
    flows: [],
    flowGroups: [],
    schedules: [],
  });
  useProjectStudioStore.getState().clearAll();

  const attentionStore = useAttentionStore.getState();
  attentionStore.syncAttentions([], attentionStore.allPendingAttentions);
  const nextUnifiedInboxHostId =
    options && 'nextActiveHost' in options ? (options.nextActiveHost?.hostId ?? null) : null;
  attentionStore.setActiveHostUnifiedInbox(nextUnifiedInboxHostId);
}
