import type React from 'react';
import { useEffect, useRef } from 'react';
import type { EffectiveAclView } from '@tidehand/remote-protocol';
import {
  buildWorkspaceMetaPatch,
  type createDebouncedMetaPersister,
  type PersistedSyncCursor,
} from '../../features/cache/workspaceCacheBridge';
import { useRosterPrefsStore } from '../../features/groups/rosterPrefsStore';
import { getSharedProjectOfflineCache, type ProjectOfflineCache } from '../../features/projects/projectOfflineCache';
import type { MobileLanguage } from '../../i18n';
import {
  type HostSessionStoreState,
  useAttentionStore,
  useFlowStore,
  useHostSessionStore,
  useRosterStore,
  type WorkspaceHydrationState,
} from '../../stores/remoteStores';
import type { PairedHostCredential } from '../../transport/secureStore';

export interface LiveMetaPersistenceParams {
  metaPersister: ReturnType<typeof createDebouncedMetaPersister>;
  activeHostRef: React.MutableRefObject<PairedHostCredential | null>;
  hydrationStateRef: React.MutableRefObject<WorkspaceHydrationState>;
  languageRef: React.MutableRefObject<MobileLanguage>;
  syncCursorByHostRef?: React.MutableRefObject<Map<string, PersistedSyncCursor>>;
}

/**
 * Defense-in-depth ACL reconciliation guard: returns true only when `state.effectiveAcl`
 * is non-null and actually updated for `state.activeHost`, never when a host switch
 * carries over the outgoing host's `effectiveAcl` reference.
 */
export function shouldReconcileHostAcl(
  state: Pick<HostSessionStoreState, 'activeHost' | 'effectiveAcl'>,
  prev: Pick<HostSessionStoreState, 'activeHost' | 'effectiveAcl'>,
): boolean {
  const nextHostId = state.activeHost?.hostId;
  if (!nextHostId || !state.effectiveAcl) return false;
  const hostChanged = nextHostId !== prev.activeHost?.hostId;
  const aclChanged = state.effectiveAcl !== prev.effectiveAcl;
  if (hostChanged && !aclChanged) return false;
  return aclChanged;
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

export interface LiveMetaPersistenceBindingParams extends LiveMetaPersistenceParams {
  prevAclByHost: Map<string, EffectiveAclView | null>;
  getProjectOfflineCache?: () => Pick<ProjectOfflineCache, 'reconcileAcl'> | null;
}

/**
 * Binds debounced workspace metadata persistence and ACL-fenced project offline cache
 * reconciliation directly to the Zustand remote stores.
 */
export function bindLiveMetaPersistence(params: LiveMetaPersistenceBindingParams): () => void {
  const {
    metaPersister,
    activeHostRef,
    hydrationStateRef,
    languageRef,
    syncCursorByHostRef,
    prevAclByHost,
    getProjectOfflineCache = getSharedProjectOfflineCache,
  } = params;

  const scheduleLiveMeta = (pruneGroups: boolean) => {
    const hostState = useHostSessionStore.getState();
    const hostId = hostState.activeHost?.hostId;
    if (!hostId || hostState.hydrationState !== 'live') return;
    if (pruneGroups) {
      useRosterPrefsStore.getState().pruneGroups(
        hostId,
        useRosterStore.getState().botGroups.map((g) => g.id),
        useFlowStore.getState().flowGroups.map((g) => g.id),
      );
    }
    metaPersister.schedule(hostId, () => {
      if (activeHostRef.current?.hostId !== hostId || hydrationStateRef.current !== 'live') return null;
      return buildCurrentMetaPatch(hostId, languageRef.current, syncCursorByHostRef?.current.get(hostId));
    });
  };

  const reconcileAcl = (hostId: string | undefined, effectiveAcl: EffectiveAclView | null) => {
    if (!hostId || !effectiveAcl) return;
    const prev = prevAclByHost.get(hostId);
    if (prev === effectiveAcl) return;
    prevAclByHost.set(hostId, effectiveAcl);
    void getProjectOfflineCache()
      ?.reconcileAcl(hostId, effectiveAcl, prev)
      .catch(() => {
        // Best-effort offline cache ACL reconciliation.
      });
  };

  const initialHost = useHostSessionStore.getState();
  reconcileAcl(initialHost.activeHost?.hostId, initialHost.effectiveAcl);
  scheduleLiveMeta(true);

  const unsubHost = useHostSessionStore.subscribe((state, prev) => {
    const hostChanged = state.activeHost?.hostId !== prev.activeHost?.hostId;
    if (shouldReconcileHostAcl(state, prev)) {
      reconcileAcl(state.activeHost?.hostId, state.effectiveAcl);
    }
    if (
      hostChanged ||
      state.hydrationState !== prev.hydrationState ||
      state.effectiveAcl !== prev.effectiveAcl ||
      state.hostCapabilities !== prev.hostCapabilities ||
      state.hostSummary !== prev.hostSummary ||
      state.language !== prev.language
    ) {
      scheduleLiveMeta(hostChanged || state.hydrationState !== prev.hydrationState);
    }
  });

  const unsubRoster = useRosterStore.subscribe((state, prev) => {
    if (
      state.bots !== prev.bots ||
      state.botGroups !== prev.botGroups ||
      state.sidebarPrefs !== prev.sidebarPrefs ||
      state.groupChats !== prev.groupChats ||
      state.projects !== prev.projects
    ) {
      scheduleLiveMeta(state.botGroups !== prev.botGroups);
    }
  });

  const unsubFlow = useFlowStore.subscribe((state, prev) => {
    if (state.flows !== prev.flows || state.flowGroups !== prev.flowGroups || state.schedules !== prev.schedules) {
      scheduleLiveMeta(state.flowGroups !== prev.flowGroups);
    }
  });

  const unsubAttention = useAttentionStore.subscribe((state, prev) => {
    const hostId = activeHostRef.current?.hostId;
    if (!hostId || hydrationStateRef.current !== 'live') return;
    if (state.unifiedInboxByHost[hostId] === prev.unifiedInboxByHost[hostId]) return;
    scheduleLiveMeta(false);
  });

  return () => {
    unsubHost();
    unsubRoster();
    unsubFlow();
    unsubAttention();
  };
}

/**
 * Debounces persistence of live workspace metadata and redacted Unified Inbox snapshots
 * into the encrypted offline cache by subscribing directly to the Zustand remote stores.
 */
export function useLiveMetaPersistence(params: LiveMetaPersistenceParams) {
  const { metaPersister, activeHostRef, hydrationStateRef, languageRef, syncCursorByHostRef } = params;
  const prevAclByHostRef = useRef<Map<string, EffectiveAclView | null>>(new Map());

  useEffect(
    () =>
      bindLiveMetaPersistence({
        metaPersister,
        activeHostRef,
        hydrationStateRef,
        languageRef,
        syncCursorByHostRef,
        prevAclByHost: prevAclByHostRef.current,
      }),
    [activeHostRef, hydrationStateRef, languageRef, metaPersister, syncCursorByHostRef],
  );
}
