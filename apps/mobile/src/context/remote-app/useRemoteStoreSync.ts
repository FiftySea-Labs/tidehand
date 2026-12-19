import { useEffect } from 'react';
import { Platform } from 'react-native';
import type { ConnectionState, EffectiveAclView, RelayEnvironment } from '@tidehand/remote-protocol';
import type { MobileAttentionItem } from '../../features/attention/attentionStore';
import type { MobileBotSummary, MobileChatMessage, MobileConversationItem } from '../../features/bots/botChatStore';
import type { MobileFlowGroup, MobileFlowSummary, MobileScheduleSummary } from '../../features/flows/flowStore';
import type {
  MobileBotGroup,
  MobileGroupChat,
  MobileGroupMessage,
  MobileGroupSession,
  MobileSidebarPrefs,
} from '../../features/groups/groupChatStore';
import type { HostPoolEntryState } from '../../features/hosts/hostPool';
import {
  formatKeepaliveNotificationCopy,
  NON_GMS_KEEPALIVE_STORAGE_KEY,
  normalizeKeepaliveMode,
  shouldRunNonGmsKeepalive,
  type NonGmsKeepaliveMode,
} from '../../features/notifications/nonGmsKeepalive';
import type { PushRegistrationStatus } from '../../features/notifications/pushRegistration';
import type { MobileProjectSummary } from '../../features/projects/projectClient';
import { syncNativeKeepaliveService } from '../../features/updates/androidInstallerBridge';
import type { MobileLanguage } from '../../i18n';
import {
  useAttentionStore,
  useChatStore,
  useFlowStore,
  useHostSessionStore,
  useRosterStore,
  type WorkspaceHydrationState,
} from '../../stores/remoteStores';
import type { getSharedMobilePrefsStorage } from '../../transport/persistentStorage';
import type { PairedHostCredential } from '../../transport/secureStore';
import type {
  CrossHostAttentionItem,
  HostSummarySnapshot,
  MobileConnectionSecurityEvent,
  PairingProgressState,
  QueuedSessionRun,
} from './types';

export interface RemoteStoreSyncParams {
  cacheStorage: ReturnType<typeof getSharedMobilePrefsStorage>;
  setNonGmsKeepaliveModeState: (next: NonGmsKeepaliveMode) => void;
  bootReady: boolean;
  demoMode: boolean;
  hydrationState: WorkspaceHydrationState;
  quietStartUntil: number;
  language: MobileLanguage;
  testEntryEnabled: boolean;
  relayEnv: RelayEnvironment;
  connectionState: ConnectionState;
  pairingState: PairingProgressState;
  activeHost: PairedHostCredential | null;
  hostPoolEntries: HostPoolEntryState[];
  pushStatus: PushRegistrationStatus | null;
  gmsAvailable: boolean;
  nonGmsKeepaliveMode: NonGmsKeepaliveMode;
  hostSummary: HostSummarySnapshot | null;
  effectiveAcl: EffectiveAclView | null;
  hostCapabilities: ReadonlySet<string>;
  securityEvents: MobileConnectionSecurityEvent[];
  bots: MobileBotSummary[];
  botGroups: MobileBotGroup[];
  sidebarPrefs: MobileSidebarPrefs | null;
  groupChats: MobileGroupChat[];
  projects?: MobileProjectSummary[];
  conversationsByBot: Record<string, MobileConversationItem[]>;
  messagesBySession: Record<string, MobileChatMessage[]>;
  hasMoreBySession: Record<string, boolean>;
  queuedBySession: Record<string, QueuedSessionRun[]>;
  groupSessionsByChat: Record<string, MobileGroupSession[]>;
  groupMessagesBySession: Record<string, MobileGroupMessage[]>;
  flows: MobileFlowSummary[];
  flowGroups: MobileFlowGroup[];
  schedules: MobileScheduleSummary[];
  attentions: MobileAttentionItem[];
  allPendingAttentions: CrossHostAttentionItem[];
}

/**
 * Mirrors fine-grained React state slices into Zustand stores and keeps Android's
 * non-GMS foreground keepalive service aligned with connection state.
 */
export function useRemoteStoreSync(params: RemoteStoreSyncParams) {
  const {
    cacheStorage,
    setNonGmsKeepaliveModeState,
    bootReady,
    demoMode,
    hydrationState,
    quietStartUntil,
    language,
    testEntryEnabled,
    relayEnv,
    connectionState,
    pairingState,
    activeHost,
    hostPoolEntries,
    pushStatus,
    gmsAvailable,
    nonGmsKeepaliveMode,
    hostSummary,
    effectiveAcl,
    hostCapabilities,
    securityEvents,
    bots,
    botGroups,
    sidebarPrefs,
    groupChats,
    projects,
    conversationsByBot,
    messagesBySession,
    hasMoreBySession,
    queuedBySession,
    groupSessionsByChat,
    groupMessagesBySession,
    flows,
    flowGroups,
    schedules,
    attentions,
    allPendingAttentions,
  } = params;

  // Hydrate and sync domestic non-GMS Android foreground keepalive service.
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    let active = true;
    void Promise.resolve(cacheStorage.getItem(NON_GMS_KEEPALIVE_STORAGE_KEY))
      .then((raw) => {
        if (active && raw) setNonGmsKeepaliveModeState(normalizeKeepaliveMode(raw));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [cacheStorage, setNonGmsKeepaliveModeState]);

  useEffect(() => {
    if (Platform.OS !== 'android') return;
    const onlineCount = hostPoolEntries.filter((e) => e.connectionState.kind === 'online').length;
    const shouldRun = shouldRunNonGmsKeepalive({
      platform: 'android',
      gmsAvailable,
      mode: nonGmsKeepaliveMode,
      hasPairedHosts: hostPoolEntries.length > 0,
    });
    const copy = formatKeepaliveNotificationCopy(language, activeHost?.hostName, onlineCount);
    void syncNativeKeepaliveService({
      shouldRun,
      title: copy.title,
      body: copy.body,
    });
  }, [activeHost?.hostName, gmsAvailable, hostPoolEntries, language, nonGmsKeepaliveMode]);

  useEffect(() => {
    useHostSessionStore.getState().patch({
      bootReady,
      demoMode,
      hydrationState,
      quietStartUntil,
      language,
      testEntryEnabled,
      relayEnv,
      connectionState,
      pairingState,
      activeHost,
      hostPoolEntries,
      pushStatus,
      gmsAvailable,
      nonGmsKeepaliveMode,
      hostSummary,
      effectiveAcl,
      hostCapabilities,
      securityEvents,
    });
  }, [
    bootReady,
    demoMode,
    hydrationState,
    quietStartUntil,
    language,
    testEntryEnabled,
    relayEnv,
    connectionState,
    pairingState,
    activeHost,
    hostPoolEntries,
    pushStatus,
    gmsAvailable,
    nonGmsKeepaliveMode,
    hostSummary,
    effectiveAcl,
    hostCapabilities,
    securityEvents,
  ]);

  useEffect(() => {
    useRosterStore.getState().patch({ bots, botGroups, sidebarPrefs, groupChats, ...(projects ? { projects } : {}) });
  }, [bots, botGroups, sidebarPrefs, groupChats, projects]);

  useEffect(() => {
    useChatStore.getState().patch({
      conversationsByBot,
      messagesBySession,
      hasMoreBySession,
      queuedBySession,
      groupSessionsByChat,
      groupMessagesBySession,
    });
  }, [
    conversationsByBot,
    messagesBySession,
    hasMoreBySession,
    queuedBySession,
    groupSessionsByChat,
    groupMessagesBySession,
  ]);

  useEffect(() => {
    useFlowStore.getState().patch({ flows, flowGroups, schedules });
  }, [flows, flowGroups, schedules]);

  useEffect(() => {
    useAttentionStore.getState().syncAttentions(attentions, allPendingAttentions);
  }, [attentions, allPendingAttentions]);
}
