import type React from 'react';
import type { ConnectionState, EffectiveAclView, RelayEnvironment, TransportMode } from '@tidehand/remote-protocol';
import type { MobileAttentionItem } from '../features/attention/attentionStore';
import type { MobileBotSummary, MobileChatMessage, MobileConversationItem } from '../features/bots/botChatStore';
import type { MobileFlowGroup, MobileFlowSummary, MobileScheduleSummary } from '../features/flows/flowStore';
import type {
  MobileBotGroup,
  MobileGroupChat,
  MobileGroupMessage,
  MobileGroupSession,
  MobileSidebarPrefs,
} from '../features/groups/groupChatStore';
import type { HostPoolEntryState } from '../features/hosts/hostPool';
import type { NonGmsKeepaliveMode } from '../features/notifications/nonGmsKeepalive';
import type { PushRegistrationStatus } from '../features/notifications/pushRegistration';
import type { MobileProjectSummary } from '../features/projects/projectClient';
import { setCurrentMobileLanguage, type MobileLanguage } from '../i18n';
import type { PairedHostCredential } from '../transport/secureStore';
import {
  useAttentionStore,
  useChatStore,
  useFlowStore,
  useHostSessionStore,
  useRosterStore,
  type HostSessionStoreState,
  type RemoteConnectionSecurityEvent,
  type RemoteCrossHostAttentionItem,
  type RemoteHostSummarySnapshot,
  type RemotePairingProgressState,
  type RemoteQueuedSessionRun,
  type WorkspaceHydrationState,
} from './remoteStores';

/**
 * Applies initial language and runtime environment flags to `useHostSessionStore`
 * idempotently. Safe to run synchronously on first render and re-run inside a mount
 * effect after Strict Mode / remount `resetAllRemoteStores()` cleanup.
 */
export function syncHostSessionBootDefaults(params: {
  initialLanguage: MobileLanguage;
  testEntryEnabled: boolean;
  gmsAvailable: boolean;
}): void {
  const { initialLanguage, testEntryEnabled, gmsAvailable } = params;
  setCurrentMobileLanguage(initialLanguage);
  const state = useHostSessionStore.getState();
  const nextPatch: Partial<Omit<HostSessionStoreState, 'patch'>> = {};
  if (state.language !== initialLanguage) nextPatch.language = initialLanguage;
  if (state.testEntryEnabled !== testEntryEnabled) nextPatch.testEntryEnabled = testEntryEnabled;
  if (state.gmsAvailable !== gmsAvailable) nextPatch.gmsAvailable = gmsAvailable;
  if (Object.keys(nextPatch).length > 0) {
    state.patch(nextPatch);
  }
}

export type StoreStateSetter<T> = React.Dispatch<React.SetStateAction<T>>;

function resolveNextValue<T>(prev: T, nextOrUpdater: React.SetStateAction<T>): T {
  return typeof nextOrUpdater === 'function' ? (nextOrUpdater as (curr: T) => T)(prev) : nextOrUpdater;
}

function createPatchSetter<
  S extends { patch: (partial: Partial<Omit<S, 'patch'>>) => void },
  K extends keyof Omit<S, 'patch'>,
>(store: { getState: () => S }, key: K, onBeforePatch?: (value: S[K]) => void): StoreStateSetter<S[K]> {
  return (nextOrUpdater) => {
    const state = store.getState();
    const prev = state[key];
    const next = resolveNextValue(prev, nextOrUpdater);
    if (Object.is(prev, next)) return;
    onBeforePatch?.(next);
    state.patch({ [key]: next } as unknown as Partial<Omit<S, 'patch'>>);
  };
}

/**
 * Creates a `MutableRefObject`-compatible view over a Zustand store slice.
 * Reads return live store state synchronously, and assignments route through
 * the idempotent store setter so callers never observe stale render-lagged refs
 * or trigger duplicate notifications.
 */
export function createStoreRef<S, T>(
  store: { getState: () => S },
  select: (state: S) => T,
  write?: StoreStateSetter<T>,
): React.MutableRefObject<T> {
  return {
    get current() {
      return select(store.getState());
    },
    set current(value: T) {
      write?.(value);
    },
  };
}

export interface RemoteStoreSetters {
  setBootReady: StoreStateSetter<boolean>;
  setHydrationState: StoreStateSetter<WorkspaceHydrationState>;
  setQuietStartUntil: StoreStateSetter<number>;
  setQuietFallbackRoute: StoreStateSetter<TransportMode | null>;
  setLanguageState: StoreStateSetter<MobileLanguage>;
  setRelayEnvState: StoreStateSetter<RelayEnvironment>;
  setConnectionState: StoreStateSetter<ConnectionState>;
  setPairingState: StoreStateSetter<RemotePairingProgressState>;
  setActiveHost: StoreStateSetter<PairedHostCredential | null>;
  setDemoMode: StoreStateSetter<boolean>;
  setHostPoolEntries: StoreStateSetter<HostPoolEntryState[]>;
  setPushStatus: StoreStateSetter<PushRegistrationStatus | null>;
  setNonGmsKeepaliveModeState: StoreStateSetter<NonGmsKeepaliveMode>;
  setHostSummary: StoreStateSetter<RemoteHostSummarySnapshot | null>;
  setEffectiveAcl: StoreStateSetter<EffectiveAclView | null>;
  setHostCapabilities: StoreStateSetter<ReadonlySet<string>>;
  setSecurityEvents: StoreStateSetter<RemoteConnectionSecurityEvent[]>;
  setBots: StoreStateSetter<MobileBotSummary[]>;
  setBotGroups: StoreStateSetter<MobileBotGroup[]>;
  setSidebarPrefs: StoreStateSetter<MobileSidebarPrefs | null>;
  setGroupChats: StoreStateSetter<MobileGroupChat[]>;
  setProjects: StoreStateSetter<MobileProjectSummary[]>;
  setConversationsByBot: StoreStateSetter<Record<string, MobileConversationItem[]>>;
  setMessagesBySession: StoreStateSetter<Record<string, MobileChatMessage[]>>;
  setHasMoreBySession: StoreStateSetter<Record<string, boolean>>;
  setQueuedBySession: StoreStateSetter<Record<string, RemoteQueuedSessionRun[]>>;
  setGroupSessionsByChat: StoreStateSetter<Record<string, MobileGroupSession[]>>;
  setGroupMessagesBySession: StoreStateSetter<Record<string, MobileGroupMessage[]>>;
  setFlows: StoreStateSetter<MobileFlowSummary[]>;
  setFlowGroups: StoreStateSetter<MobileFlowGroup[]>;
  setSchedules: StoreStateSetter<MobileScheduleSummary[]>;
  setAttentions: StoreStateSetter<MobileAttentionItem[]>;
  setAllPendingAttentions: StoreStateSetter<RemoteCrossHostAttentionItem[]>;
}

export interface RemoteStoreRefs {
  languageRef: React.MutableRefObject<MobileLanguage>;
  relayEnvRef: React.MutableRefObject<RelayEnvironment>;
  activeHostRef: React.MutableRefObject<PairedHostCredential | null>;
  demoModeRef: React.MutableRefObject<boolean>;
  hydrationStateRef: React.MutableRefObject<WorkspaceHydrationState>;
  botsRef: React.MutableRefObject<MobileBotSummary[]>;
  conversationsByBotRef: React.MutableRefObject<Record<string, MobileConversationItem[]>>;
  groupSessionsByChatRef: React.MutableRefObject<Record<string, MobileGroupSession[]>>;
}

/**
 * Builds referentially stable setters backed directly by the 5 Zustand remote stores.
 * Eliminates React `useState` mirroring in `RemoteAppProvider` so store writes commit once.
 */
export function createRemoteStoreSetters(): RemoteStoreSetters {
  const setAttentions: StoreStateSetter<MobileAttentionItem[]> = (nextOrUpdater) => {
    const state = useAttentionStore.getState();
    const next = resolveNextValue(state.attentions, nextOrUpdater);
    if (Object.is(state.attentions, next)) return;
    state.syncAttentions(next, state.allPendingAttentions);
  };

  const setAllPendingAttentions: StoreStateSetter<RemoteCrossHostAttentionItem[]> = (nextOrUpdater) => {
    const state = useAttentionStore.getState();
    const next = resolveNextValue(state.allPendingAttentions, nextOrUpdater);
    if (Object.is(state.allPendingAttentions, next)) return;
    state.syncAttentions(state.attentions, next);
  };

  return {
    setBootReady: createPatchSetter(useHostSessionStore, 'bootReady'),
    setHydrationState: createPatchSetter(useHostSessionStore, 'hydrationState'),
    setQuietStartUntil: createPatchSetter(useHostSessionStore, 'quietStartUntil'),
    setQuietFallbackRoute: createPatchSetter(useHostSessionStore, 'quietFallbackRoute'),
    setLanguageState: createPatchSetter(useHostSessionStore, 'language', (next) => {
      setCurrentMobileLanguage(next);
    }),
    setRelayEnvState: createPatchSetter(useHostSessionStore, 'relayEnv'),
    setConnectionState: createPatchSetter(useHostSessionStore, 'connectionState'),
    setPairingState: createPatchSetter(useHostSessionStore, 'pairingState'),
    setActiveHost: createPatchSetter(useHostSessionStore, 'activeHost'),
    setDemoMode: createPatchSetter(useHostSessionStore, 'demoMode'),
    setHostPoolEntries: createPatchSetter(useHostSessionStore, 'hostPoolEntries'),
    setPushStatus: createPatchSetter(useHostSessionStore, 'pushStatus'),
    setNonGmsKeepaliveModeState: createPatchSetter(useHostSessionStore, 'nonGmsKeepaliveMode'),
    setHostSummary: createPatchSetter(useHostSessionStore, 'hostSummary'),
    setEffectiveAcl: createPatchSetter(useHostSessionStore, 'effectiveAcl'),
    setHostCapabilities: createPatchSetter(useHostSessionStore, 'hostCapabilities'),
    setSecurityEvents: createPatchSetter(useHostSessionStore, 'securityEvents'),
    setBots: createPatchSetter(useRosterStore, 'bots'),
    setBotGroups: createPatchSetter(useRosterStore, 'botGroups'),
    setSidebarPrefs: createPatchSetter(useRosterStore, 'sidebarPrefs'),
    setGroupChats: createPatchSetter(useRosterStore, 'groupChats'),
    setProjects: createPatchSetter(useRosterStore, 'projects'),
    setConversationsByBot: createPatchSetter(useChatStore, 'conversationsByBot'),
    setMessagesBySession: createPatchSetter(useChatStore, 'messagesBySession'),
    setHasMoreBySession: createPatchSetter(useChatStore, 'hasMoreBySession'),
    setQueuedBySession: createPatchSetter(useChatStore, 'queuedBySession'),
    setGroupSessionsByChat: createPatchSetter(useChatStore, 'groupSessionsByChat'),
    setGroupMessagesBySession: createPatchSetter(useChatStore, 'groupMessagesBySession'),
    setFlows: createPatchSetter(useFlowStore, 'flows'),
    setFlowGroups: createPatchSetter(useFlowStore, 'flowGroups'),
    setSchedules: createPatchSetter(useFlowStore, 'schedules'),
    setAttentions,
    setAllPendingAttentions,
  };
}

/**
 * Builds live store-backed refs for internal `context/remote-app/*` hooks so they
 * read up-to-date Zustand state without subscribing `RemoteAppProvider` to React renders.
 */
export function createRemoteStoreRefs(setters: RemoteStoreSetters): RemoteStoreRefs {
  return {
    languageRef: createStoreRef(useHostSessionStore, (s) => s.language, setters.setLanguageState),
    relayEnvRef: createStoreRef(useHostSessionStore, (s) => s.relayEnv, setters.setRelayEnvState),
    activeHostRef: createStoreRef(useHostSessionStore, (s) => s.activeHost, setters.setActiveHost),
    demoModeRef: createStoreRef(useHostSessionStore, (s) => s.demoMode, setters.setDemoMode),
    hydrationStateRef: createStoreRef(useHostSessionStore, (s) => s.hydrationState, setters.setHydrationState),
    botsRef: createStoreRef(useRosterStore, (s) => s.bots, setters.setBots),
    conversationsByBotRef: createStoreRef(useChatStore, (s) => s.conversationsByBot, setters.setConversationsByBot),
    groupSessionsByChatRef: createStoreRef(useChatStore, (s) => s.groupSessionsByChat, setters.setGroupSessionsByChat),
  };
}
