import type React from 'react';
import { useEffect, useRef } from 'react';
import type { EffectiveAclView } from '@tidehand/remote-protocol';
import type { MobileBotSummary } from '../../features/bots/botChatStore';
import {
  buildWorkspaceMetaPatch,
  type createDebouncedMetaPersister,
  type PersistedSyncCursor,
} from '../../features/cache/workspaceCacheBridge';
import type { MobileFlowGroup, MobileFlowSummary, MobileScheduleSummary } from '../../features/flows/flowStore';
import type { MobileBotGroup, MobileGroupChat, MobileSidebarPrefs } from '../../features/groups/groupChatStore';
import { useRosterPrefsStore } from '../../features/groups/rosterPrefsStore';
import type { MobileProjectSummary } from '../../features/projects/projectClient';
import { getSharedProjectOfflineCache } from '../../features/projects/projectOfflineCache';
import type { MobileLanguage } from '../../i18n';
import {
  useAttentionStore,
  useFlowStore,
  useHostSessionStore,
  useRosterStore,
  type WorkspaceHydrationState,
} from '../../stores/remoteStores';
import type { PairedHostCredential } from '../../transport/secureStore';
import type { HostSummarySnapshot } from './types';

export interface LiveMetaPersistenceParams {
  metaPersister: ReturnType<typeof createDebouncedMetaPersister>;
  activeHostId: string | undefined;
  hydrationState: WorkspaceHydrationState;
  activeHostRef: React.MutableRefObject<PairedHostCredential | null>;
  hydrationStateRef: React.MutableRefObject<WorkspaceHydrationState>;
  languageRef: React.MutableRefObject<MobileLanguage>;
  syncCursorByHostRef?: React.MutableRefObject<Map<string, PersistedSyncCursor>>;
  bots: MobileBotSummary[];
  botGroups: MobileBotGroup[];
  flowGroups: MobileFlowGroup[];
  sidebarPrefs: MobileSidebarPrefs | null;
  groupChats: MobileGroupChat[];
  projects?: MobileProjectSummary[];
  flows: MobileFlowSummary[];
  schedules: MobileScheduleSummary[];
  effectiveAcl: EffectiveAclView | null;
  hostCapabilities: ReadonlySet<string>;
  hostSummary: HostSummarySnapshot | null;
  language: MobileLanguage;
}

function buildCurrentMetaPatch(hostId: string, language: MobileLanguage, syncCursor?: PersistedSyncCursor | null) {
  return buildWorkspaceMetaPatch({
    bots: useRosterStore.getState().bots,
    botGroups: useRosterStore.getState().botGroups,
    flowGroups: useFlowStore.getState().flowGroups,
    sidebarPrefs: useRosterStore.getState().sidebarPrefs,
    groupChats: useRosterStore.getState().groupChats,
    flows: useFlowStore.getState().flows,
    schedules: useFlowStore.getState().schedules,
    projects: useRosterStore.getState().projects,
    effectiveAcl: useHostSessionStore.getState().effectiveAcl,
    hostCapabilities: useHostSessionStore.getState().hostCapabilities,
    hostSummary: useHostSessionStore.getState().hostSummary,
    inboxSnapshot: useAttentionStore.getState().unifiedInboxByHost[hostId] ?? null,
    language,
    syncCursor,
  });
}

/**
 * Debounces persistence of live workspace metadata and redacted Unified Inbox snapshots
 * into the encrypted offline cache while the active host is in `live` hydration state.
 */
export function useLiveMetaPersistence(params: LiveMetaPersistenceParams) {
  const {
    metaPersister,
    activeHostId,
    hydrationState,
    activeHostRef,
    hydrationStateRef,
    languageRef,
    syncCursorByHostRef,
    bots,
    botGroups,
    flowGroups,
    sidebarPrefs,
    groupChats,
    projects,
    flows,
    schedules,
    effectiveAcl,
    hostCapabilities,
    hostSummary,
    language,
  } = params;

  useEffect(() => {
    if (!activeHostId || hydrationState !== 'live') return;
    useRosterPrefsStore.getState().pruneGroups(
      activeHostId,
      botGroups.map((g) => g.id),
      flowGroups.map((g) => g.id),
    );
    metaPersister.schedule(activeHostId, () => {
      if (activeHostRef.current?.hostId !== activeHostId || hydrationStateRef.current !== 'live') return null;
      return buildCurrentMetaPatch(activeHostId, languageRef.current, syncCursorByHostRef?.current.get(activeHostId));
    });
  }, [
    activeHostId,
    activeHostRef,
    botGroups,
    bots,
    effectiveAcl,
    flowGroups,
    flows,
    groupChats,
    hostCapabilities,
    hostSummary,
    hydrationState,
    hydrationStateRef,
    language,
    languageRef,
    metaPersister,
    projects,
    schedules,
    sidebarPrefs,
    syncCursorByHostRef,
  ]);

  // Enforce strict Tier-2 project cache ACL fence whenever active host ACL changes.
  const prevAclByHostRef = useRef<Map<string, EffectiveAclView | null>>(new Map());
  useEffect(() => {
    if (!activeHostId || !effectiveAcl) return;
    const prev = prevAclByHostRef.current.get(activeHostId);
    prevAclByHostRef.current.set(activeHostId, effectiveAcl);
    void getSharedProjectOfflineCache()
      ?.reconcileAcl(activeHostId, effectiveAcl, prev)
      .catch(() => {});
  }, [activeHostId, effectiveAcl]);

  // Also persist redacted Unified Inbox updates when inbox.changed arrives while live.
  useEffect(() => {
    return useAttentionStore.subscribe((state, prev) => {
      const hostId = activeHostRef.current?.hostId;
      if (!hostId || hydrationStateRef.current !== 'live') return;
      if (state.unifiedInboxByHost[hostId] === prev.unifiedInboxByHost[hostId]) return;
      metaPersister.schedule(hostId, () => {
        if (activeHostRef.current?.hostId !== hostId || hydrationStateRef.current !== 'live') return null;
        return buildCurrentMetaPatch(hostId, languageRef.current, syncCursorByHostRef?.current.get(hostId));
      });
    });
  }, [activeHostRef, hydrationStateRef, languageRef, metaPersister, syncCursorByHostRef]);
}
