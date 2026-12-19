import type React from 'react';
import type { EffectiveAclView } from '@tidehand/remote-protocol';
import type { MobileAttentionItem } from '../../features/attention/attentionStore';
import type {
  createBotChatController,
  MobileActiveRunStream,
  MobileBotSummary,
  MobileChatMessage,
  MobileConversationItem,
} from '../../features/bots/botChatStore';
import type {
  createFlowController,
  MobileFlowGroup,
  MobileFlowSummary,
  MobileScheduleSummary,
} from '../../features/flows/flowStore';
import type {
  MobileBotGroup,
  MobileGroupChat,
  MobileGroupMessage,
  MobileGroupSession,
  MobileSidebarPrefs,
} from '../../features/groups/groupChatStore';
import type { MobileProjectSummary } from '../../features/projects/projectClient';
import {
  type createStreamBatcher,
  useAttentionStore,
  useRunStreamStore,
  type WorkspaceHydrationState,
} from '../../stores/remoteStores';
import type { HostSummarySnapshot, QueuedSessionRun, RunTarget } from './types';

export interface ClearWorkspaceViewRefs {
  streamBatcherRef: React.MutableRefObject<ReturnType<typeof createStreamBatcher<MobileActiveRunStream>> | null>;
  chatCtrlRef: React.MutableRefObject<ReturnType<typeof createBotChatController> | null>;
  flowCtrlRef: React.MutableRefObject<ReturnType<typeof createFlowController> | null>;
  runTargetRef: React.MutableRefObject<Map<string, RunTarget>>;
  activeBotSessionRef: React.MutableRefObject<Map<string, string>>;
  activeGroupSessionRef: React.MutableRefObject<Map<string, string>>;
  nextBeforeSeqRef: React.MutableRefObject<Record<string, number | undefined>>;
  pageEtagBySessionRef: React.MutableRefObject<Map<string, string>>;
  hydrationStateRef: React.MutableRefObject<WorkspaceHydrationState>;
  setBots: React.Dispatch<React.SetStateAction<MobileBotSummary[]>>;
  setBotGroups: React.Dispatch<React.SetStateAction<MobileBotGroup[]>>;
  setFlowGroups: React.Dispatch<React.SetStateAction<MobileFlowGroup[]>>;
  setSidebarPrefs: React.Dispatch<React.SetStateAction<MobileSidebarPrefs | null>>;
  setGroupChats: React.Dispatch<React.SetStateAction<MobileGroupChat[]>>;
  setProjects?: React.Dispatch<React.SetStateAction<MobileProjectSummary[]>>;
  setGroupSessionsByChat: React.Dispatch<React.SetStateAction<Record<string, MobileGroupSession[]>>>;
  setGroupMessagesBySession: React.Dispatch<React.SetStateAction<Record<string, MobileGroupMessage[]>>>;
  setConversationsByBot: React.Dispatch<React.SetStateAction<Record<string, MobileConversationItem[]>>>;
  setMessagesBySession: React.Dispatch<React.SetStateAction<Record<string, MobileChatMessage[]>>>;
  setHasMoreBySession: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  setQueuedBySession: React.Dispatch<React.SetStateAction<Record<string, QueuedSessionRun[]>>>;
  setFlows: React.Dispatch<React.SetStateAction<MobileFlowSummary[]>>;
  setSchedules: React.Dispatch<React.SetStateAction<MobileScheduleSummary[]>>;
  setAttentions: React.Dispatch<React.SetStateAction<MobileAttentionItem[]>>;
  setHostSummary: React.Dispatch<React.SetStateAction<HostSummarySnapshot | null>>;
  setEffectiveAcl: React.Dispatch<React.SetStateAction<EffectiveAclView | null>>;
  setHostCapabilities: React.Dispatch<React.SetStateAction<ReadonlySet<string>>>;
  setHydrationState: React.Dispatch<React.SetStateAction<WorkspaceHydrationState>>;
  setQuietStartUntil: React.Dispatch<React.SetStateAction<number>>;
}

/**
 * Resets all active workspace view state and controller references when switching
 * hosts, disconnecting, or leaving Demo Mode.
 */
export function resetActiveWorkspaceView(refs: ClearWorkspaceViewRefs): void {
  refs.streamBatcherRef.current?.clear();
  refs.chatCtrlRef.current?.dispose();
  refs.chatCtrlRef.current = null;
  refs.flowCtrlRef.current = null;
  refs.runTargetRef.current.clear();
  refs.activeBotSessionRef.current.clear();
  refs.activeGroupSessionRef.current.clear();
  refs.nextBeforeSeqRef.current = {};
  refs.pageEtagBySessionRef.current.clear();
  useRunStreamStore.getState().clearActiveRuns();
  refs.setBots([]);
  refs.setBotGroups([]);
  refs.setFlowGroups([]);
  refs.setSidebarPrefs(null);
  refs.setGroupChats([]);
  refs.setProjects?.([]);
  refs.setGroupSessionsByChat({});
  refs.setGroupMessagesBySession({});
  refs.setConversationsByBot({});
  refs.setMessagesBySession({});
  refs.setHasMoreBySession({});
  refs.setQueuedBySession({});
  useRunStreamStore.getState().clearAllFailedRuns();
  refs.setFlows([]);
  refs.setSchedules([]);
  refs.setAttentions([]);
  useAttentionStore.getState().setActiveHostUnifiedInbox(null);
  refs.setHostSummary(null);
  refs.setEffectiveAcl(null);
  refs.setHostCapabilities(new Set());
  refs.setHydrationState('empty');
  refs.hydrationStateRef.current = 'empty';
  refs.setQuietStartUntil(0);
}
