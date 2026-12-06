import '../transport/polyfills';
import type React from 'react';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Platform } from 'react-native';
import Constants from 'expo-constants';
import * as Network from 'expo-network';
import { router, usePathname } from 'expo-router';
import { isTabRouteHref, resolveTabReturnAction } from '../features/navigation/tabletShell';
import { reconcileReconnectedHost } from '@tidehand/remote-client';
import {
  WorkspaceFrameCache,
  type ConnectionState,
  type EffectiveAclView,
  type MobileNetworkKind,
  type RelayEnvironment,
  type RemoteRpcClient,
  type RemoteTopic,
  type UnifiedInboxSnapshot,
} from '@tidehand/remote-protocol';
import { clearFormatCaches, setCurrentMobileLanguage, type MobileLanguage } from '../i18n';
import { setMobileAvatarFetcher, type RemoteAvatarBlob } from '../features/media/avatarCache';
import { wipeHostMediaDir } from '../features/media/hostMediaCache';
import {
  buildWorkspaceMetaPatch,
  createDebouncedMetaPersister,
  toCacheableConversations,
  toCacheableGroupMessages,
} from '../features/cache/workspaceCacheBridge';
import { bindSharedMobileDraftStore } from '../features/composer/draftStore';
import { bindRosterPrefsStorage, useRosterPrefsStore } from '../features/groups/rosterPrefsStore';
import type { createAttentionController, MobileAttentionItem } from '../features/attention/attentionStore';
import {
  createBotChatController,
  type MobileActiveRunStream,
  type MobileBotSummary,
  type MobileChatMessage,
  type MobileConversationItem,
  type MobileHydratedActiveRun,
} from '../features/bots/botChatStore';
import { projectGroupMessages, projectStreamMessages } from '../features/bots/streamProjection';
import {
  createStreamBatcher,
  isRunStatusActive,
  resetAllRemoteStores,
  shouldApplyRunSnapshot,
  useAttentionStore,
  useFlowStore,
  useHostSessionStore,
  useRosterStore,
  useRunStreamStore,
  type WorkspaceHydrationState,
} from '../stores/remoteStores';
import type {
  MobileBotGroup,
  MobileGroupChat,
  MobileGroupMessage,
  MobileGroupRound,
  MobileGroupSession,
  MobileSidebarPrefs,
} from '../features/groups/groupChatStore';
import type { createMultiHostPool, HostPoolEntryState } from '../features/hosts/hostPool';
import {
  createNativePushSealBridge,
  resolveNativePushToken,
  subscribeNativePushTokenChanges,
} from '../features/notifications/nativePushToken';
import type { NonGmsKeepaliveMode } from '../features/notifications/nonGmsKeepalive';
import {
  dismissDeliveredAttentionNotifications,
  presentLocalNotification,
  registerNotificationCategories,
  startNotificationResponseListener,
} from '../features/notifications/notificationRuntime';
import { isAndroidGmsAvailable } from '../features/updates/androidInstallerBridge';
import { runBackgroundQuickApproval } from '../features/notifications/quickApprovalRunner';
import { registerHostSealedPush, type PushRegistrationStatus } from '../features/notifications/pushRegistration';
import { createMobileHostManager } from '../features/security/hostManager';
import {
  createFlowController,
  normalizeMobileFlowList,
  normalizeScheduleList,
  type MobileFlowGroup,
  type MobileScheduleSummary,
  type MobileFlowSummary,
} from '../features/flows/flowStore';
import { isMobileTestBuild, resolveMobileEffectiveRelayUrl } from '../features/testing/testEnvironment';
import { connectPairedHost, MOBILE_REMOTE_CAPABILITIES, type ConnectedHostSession } from '../transport/connectHost';
import { resolveMobileDeviceIdentity } from '../transport/deviceInfo';
import {
  consumePendingHostSwitchId,
  interceptIncomingDeepLink,
  subscribePendingHostSwitch,
} from '../transport/pairIntentStore';
import {
  createEncryptedKeyValueStorage,
  createFileKeyValueStorage,
  createMobileSecretStorage,
  getSharedMobileEncryptedMetaStorage,
  getSharedMobilePrefsStorage,
} from '../transport/persistentStorage';
import type { PairedHostCredential } from '../transport/secureStore';
import {
  isActiveStatus,
  LANGUAGE_STORAGE_KEY,
  mapAppState,
  mapNetworkState,
  mergeOlderMessages,
  toCacheableMessages,
} from './remote-app/helpers';
import type {
  CrossHostAttentionItem,
  HostSummarySnapshot,
  MobileActiveGroupRunEntry,
  MobileConnectionSecurityEvent,
  PairingProgressState,
  QueuedSessionRun,
  RemoteAppActionsValue,
  RunTarget,
  UploadedMobileAttachment,
} from './remote-app/types';
import { useBotMemoryAndFollowUpActions } from './remote-app/useBotMemoryAndFollowUpActions';
import { useCapabilitiesAndOnboardingActions } from './remote-app/useCapabilitiesAndOnboardingActions';
import { useBotConversationActions } from './remote-app/useBotConversationActions';
import { useFilesAndBotLifecycleActions } from './remote-app/useFilesAndBotLifecycleActions';
import { useFlowAndScheduleActions } from './remote-app/useFlowAndScheduleActions';
import { useGovernanceAndInboxActions } from './remote-app/useGovernanceAndInboxActions';
import { useGroupChatAndRosterActions } from './remote-app/useGroupChatAndRosterActions';
import { useHostLifecycleActions } from './remote-app/useHostLifecycleActions';
import { useLiveMetaPersistence } from './remote-app/useLiveMetaPersistence';
import { useMultiHostPool } from './remote-app/useMultiHostPool';
import { useOfflineCacheHydration } from './remote-app/useOfflineCacheHydration';
import { useRemoteStoreSync } from './remote-app/useRemoteStoreSync';

export type {
  CrossHostAttentionItem,
  HostSummarySnapshot,
  MobileActiveGroupRunEntry,
  MobileConnectionSecurityEvent,
  PairingProgressState,
  QueuedSessionRun,
  RemoteAppActionsValue,
  RunTarget,
  UploadedMobileAttachment,
};

const RemoteActionsContext = createContext<RemoteAppActionsValue | null>(null);

const secretStorage = createMobileSecretStorage();
const nativePushSealBridge = createNativePushSealBridge();
const cacheStorage = getSharedMobilePrefsStorage();
const encryptedMetaStorage = getSharedMobileEncryptedMetaStorage(secretStorage);
const encryptedPagesStorage = createEncryptedKeyValueStorage({
  inner: createFileKeyValueStorage(),
  secrets: secretStorage,
});
const workspaceCache = new WorkspaceFrameCache(encryptedMetaStorage, Date.now, encryptedPagesStorage);
const draftStore = bindSharedMobileDraftStore(() => encryptedMetaStorage);
bindRosterPrefsStorage(() => cacheStorage);
const metaPersister = createDebouncedMetaPersister(workspaceCache, 1_000);
const hostManager = createMobileHostManager({
  secrets: secretStorage,
  workspaceCache,
  mediaCache: {
    async wipeHostMedia(hostId: string) {
      await wipeHostMediaDir(hostId);
    },
  },
});

export function RemoteAppProvider(props: { children: React.ReactNode }) {
  const pathname = usePathname();
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;

  const testEntryEnabled = useMemo(() => {
    const extra = (Constants.expoConfig?.extra ?? {}) as { appEnv?: string };
    return isMobileTestBuild({
      isDev: typeof __DEV__ === 'boolean' && __DEV__,
      appEnv: extra.appEnv,
    });
  }, []);

  const [bootReady, setBootReady] = useState(false);
  const [hydrationState, setHydrationState] = useState<WorkspaceHydrationState>('empty');
  const [quietStartUntil, setQuietStartUntil] = useState<number>(0);
  // Default to English per TideHand AGENTS.md §6, reading synchronously from MMKV when available.
  const [language, setLanguageState] = useState<MobileLanguage>(() => {
    const syncLang = cacheStorage.getItemSync(LANGUAGE_STORAGE_KEY);
    return syncLang === 'en' || syncLang === 'zh-CN' ? syncLang : 'en';
  });
  const [relayEnv, setRelayEnvState] = useState<RelayEnvironment>('production');
  const [connectionState, setConnectionState] = useState<ConnectionState>({ kind: 'unpaired' });
  const [pairingState, setPairingState] = useState<PairingProgressState>({ phase: 'idle' });
  const [activeHost, setActiveHost] = useState<PairedHostCredential | null>(null);
  const [hostPoolEntries, setHostPoolEntries] = useState<HostPoolEntryState[]>([]);
  const [allPendingAttentions, setAllPendingAttentions] = useState<CrossHostAttentionItem[]>([]);
  const [pushStatus, setPushStatus] = useState<PushRegistrationStatus | null>(null);
  const [gmsAvailable] = useState<boolean>(() => (Platform.OS === 'android' ? isAndroidGmsAvailable() : true));
  const [nonGmsKeepaliveMode, setNonGmsKeepaliveModeState] = useState<NonGmsKeepaliveMode>('auto');
  const [hostSummary, setHostSummary] = useState<HostSummarySnapshot | null>(null);
  const [effectiveAcl, setEffectiveAcl] = useState<EffectiveAclView | null>(null);
  const [hostCapabilities, setHostCapabilities] = useState<ReadonlySet<string>>(() => new Set());
  const [securityEvents, setSecurityEvents] = useState<MobileConnectionSecurityEvent[]>([]);
  const [bots, setBots] = useState<MobileBotSummary[]>([]);
  const [botGroups, setBotGroups] = useState<MobileBotGroup[]>([]);
  const [flowGroups, setFlowGroups] = useState<MobileFlowGroup[]>([]);
  const [sidebarPrefs, setSidebarPrefs] = useState<MobileSidebarPrefs | null>(null);
  const [groupChats, setGroupChats] = useState<MobileGroupChat[]>([]);
  const [groupSessionsByChat, setGroupSessionsByChat] = useState<Record<string, MobileGroupSession[]>>({});
  const [groupMessagesBySession, setGroupMessagesBySession] = useState<Record<string, MobileGroupMessage[]>>({});
  const [conversationsByBot, setConversationsByBot] = useState<Record<string, MobileConversationItem[]>>({});
  const [messagesBySession, setMessagesBySession] = useState<Record<string, MobileChatMessage[]>>({});
  const [hasMoreBySession, setHasMoreBySession] = useState<Record<string, boolean>>({});
  const [queuedBySession, setQueuedBySession] = useState<Record<string, QueuedSessionRun[]>>({});
  const [flows, setFlows] = useState<MobileFlowSummary[]>([]);
  const syncCursorByHostRef = useRef<Map<string, { revision: number; aclVersion: number }>>(new Map());
  const pendingAttentionIdsByHostRef = useRef<Map<string, Set<string>>>(new Map());

  const reconcileAttentionNotifications = useCallback((hostId: string, list: readonly MobileAttentionItem[]) => {
    const nextPending = new Set<string>();
    const explicitlySettled: string[] = [];
    for (const item of list) {
      if (item.status === 'pending') nextPending.add(item.id);
      else explicitlySettled.push(item.id);
    }
    const prevPending = pendingAttentionIdsByHostRef.current.get(hostId);
    const newlySettled = new Set<string>(explicitlySettled);
    if (prevPending) {
      for (const oldId of prevPending) {
        if (!nextPending.has(oldId)) newlySettled.add(oldId);
      }
    }
    pendingAttentionIdsByHostRef.current.set(hostId, nextPending);
    if (newlySettled.size > 0) {
      void dismissDeliveredAttentionNotifications(newlySettled, hostId).catch(() => {});
    }
  }, []);
  const [schedules, setSchedules] = useState<MobileScheduleSummary[]>([]);
  const [attentions, setAttentions] = useState<MobileAttentionItem[]>([]);

  const languageRef = useRef<MobileLanguage>(language);
  languageRef.current = language;
  setCurrentMobileLanguage(language);
  const relayEnvRef = useRef<RelayEnvironment>(relayEnv);
  relayEnvRef.current = relayEnv;
  const relayEnvHydratedRef = useRef(false);
  const botsRef = useRef<MobileBotSummary[]>(bots);
  botsRef.current = bots;
  const conversationsByBotRef = useRef<Record<string, MobileConversationItem[]>>(conversationsByBot);
  conversationsByBotRef.current = conversationsByBot;
  const foregroundCatchUpRef = useRef<(() => void) | null>(null);
  const activeHostRef = useRef<PairedHostCredential | null>(activeHost);
  activeHostRef.current = activeHost;
  const hydrationStateRef = useRef<WorkspaceHydrationState>(hydrationState);
  hydrationStateRef.current = hydrationState;
  const hostSwitchEpochRef = useRef<number>(0);
  const pageRestoreLockRef = useRef<Map<string, number>>(new Map());
  const deferredPageWritesRef = useRef<Map<string, Array<() => Promise<void>>>>(new Map());

  const appendSecurityEvent = useCallback((hostId: string, route: string, event: string) => {
    setSecurityEvents((prev) => [{ at: Date.now(), hostId, route, event }, ...prev].slice(0, 10));
  }, []);
  const nextBeforeSeqRef = useRef<Record<string, number | undefined>>({});
  const pageEtagBySessionRef = useRef<Map<string, string>>(new Map());
  const probingTimeoutHostsRef = useRef<Set<string>>(new Set());
  const networkKindRef = useRef<MobileNetworkKind>('wifi');
  const poolRef = useRef<ReturnType<typeof createMultiHostPool> | null>(null);
  const credsByHostRef = useRef<Map<string, PairedHostCredential>>(new Map());
  const lanHintsByHostRef = useRef<Map<string, string[]>>(new Map());
  const overlayHintsByHostRef = useRef<Map<string, string[]>>(new Map());
  const lanUpgradeInFlightRef = useRef<Set<string>>(new Set());
  const overlayUpgradeInFlightRef = useRef<Set<string>>(new Set());
  const tryUpgradeLanRef = useRef<((hostId: string) => void) | null>(null);
  const connectionsByHostRef = useRef<Map<string, ConnectedHostSession>>(new Map());
  const attentionCtrlsByHostRef = useRef<Map<string, ReturnType<typeof createAttentionController>>>(new Map());
  const chatCtrlRef = useRef<ReturnType<typeof createBotChatController> | null>(null);
  const flowCtrlRef = useRef<ReturnType<typeof createFlowController> | null>(null);
  const runTargetRef = useRef<Map<string, RunTarget>>(new Map());
  const activeBotSessionRef = useRef<Map<string, string>>(new Map());
  const activeGroupSessionRef = useRef<Map<string, string>>(new Map());
  const groupSessionsByChatRef = useRef<Record<string, MobileGroupSession[]>>({});
  groupSessionsByChatRef.current = groupSessionsByChat;
  const convListSeqByBotRef = useRef<Map<string, number>>(new Map());
  const pairingAbortRef = useRef<AbortController | null>(null);

  // Coalesce high-frequency streaming deltas into 36ms frames so JS/UI threads
  // stay smooth even under rapid token output while settling immediately.
  const streamBatcherRef = useRef<ReturnType<typeof createStreamBatcher<MobileActiveRunStream>> | null>(null);
  if (!streamBatcherRef.current) {
    streamBatcherRef.current = createStreamBatcher<MobileActiveRunStream>((batch) => {
      useRunStreamStore.getState().updateActiveRuns((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const [runId, snap] of batch) {
          if (shouldApplyRunSnapshot(prev[runId], snap)) {
            next[runId] = snap;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }, 36);
  }

  useEffect(() => {
    return () => {
      streamBatcherRef.current?.clear();
      resetAllRemoteStores();
    };
  }, []);

  /** Preserves untouched message row object references via O(1) projection. */
  const setProjectedSessionMessages = useCallback((sessionId: string, incoming: readonly MobileChatMessage[]) => {
    setMessagesBySession((prev) => {
      const existing = prev[sessionId];
      const projected = existing ? projectStreamMessages(existing, incoming) : [...incoming];
      if (existing === projected) return prev;
      return { ...prev, [sessionId]: projected };
    });
  }, []);

  /** Preserves untouched BOT conversation lists so identical reloads never trigger re-renders. */
  const setProjectedBotConversations = useCallback((botId: string, incoming: MobileConversationItem[]) => {
    setConversationsByBot((prev) => {
      const existing = prev[botId];
      if (
        existing &&
        existing.length === incoming.length &&
        existing.every(
          (row, idx) =>
            row.id === incoming[idx]?.id &&
            row.botId === incoming[idx]?.botId &&
            row.title === incoming[idx]?.title &&
            row.updatedAt === incoming[idx]?.updatedAt &&
            row.version === incoming[idx]?.version &&
            row.archived === incoming[idx]?.archived,
        )
      ) {
        return prev;
      }
      return { ...prev, [botId]: incoming };
    });
  }, []);

  /** Preserves untouched group session lists so identical reloads never trigger re-renders. */
  const setProjectedGroupSessions = useCallback((groupChatId: string, incoming: MobileGroupSession[]) => {
    setGroupSessionsByChat((prev) => {
      const existing = prev[groupChatId];
      if (
        existing &&
        existing.length === incoming.length &&
        existing.every(
          (row, idx) =>
            row.id === incoming[idx]?.id &&
            row.groupChatId === incoming[idx]?.groupChatId &&
            row.title === incoming[idx]?.title &&
            row.updatedAt === incoming[idx]?.updatedAt,
        )
      ) {
        return prev;
      }
      return { ...prev, [groupChatId]: incoming };
    });
  }, []);

  /** Preserves untouched group message row object references via O(1) projection. */
  const setProjectedGroupMessages = useCallback((sessionId: string, incoming: readonly MobileGroupMessage[]) => {
    setGroupMessagesBySession((prev) => {
      const existing = prev[sessionId];
      const projected = existing ? projectGroupMessages(existing, incoming) : [...incoming];
      if (existing === projected) return prev;
      return { ...prev, [sessionId]: projected };
    });
  }, []);

  useEffect(() => {
    let mounted = true;
    void Promise.resolve(cacheStorage.getItem(LANGUAGE_STORAGE_KEY))
      .then((raw) => {
        if (!mounted) return;
        if (raw === 'en' || raw === 'zh-CN') {
          setLanguageState(raw);
        }
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, []);

  const setLanguage = useCallback((next: MobileLanguage) => {
    setLanguageState(next);
    void Promise.resolve(cacheStorage.setItem(LANGUAGE_STORAGE_KEY, next)).catch(() => {});
  }, []);

  const syncPoolView = useCallback(() => {
    const pool = poolRef.current;
    if (!pool) {
      setHostPoolEntries([]);
      setAllPendingAttentions([]);
      setConnectionState({ kind: 'unpaired' });
      return;
    }
    const entries = pool.getSnapshot();
    setHostPoolEntries(entries);
    setAllPendingAttentions(pool.listAggregatedPendingAttention('all'));
    const activeEntry = entries.find((e) => e.profile.hostId === pool.activeHostId);
    setConnectionState(activeEntry?.connectionState ?? { kind: 'unpaired' });
  }, []);

  const registerRunTarget = useCallback((runId: string, target: RunTarget) => {
    runTargetRef.current.set(runId, target);
    useRunStreamStore.getState().updateRunTargets((prev) => ({ ...prev, [runId]: target }));
  }, []);

  const clearRunTarget = useCallback((runId: string) => {
    runTargetRef.current.delete(runId);
    useRunStreamStore.getState().updateRunTargets((prev) => {
      if (!(runId in prev)) return prev;
      const next = { ...prev };
      delete next[runId];
      return next;
    });
  }, []);

  const reconcileCaughtTerminalRun = useCallback(
    (
      hostId: string,
      rpc: RemoteRpcClient,
      chatCtrl: ReturnType<typeof createBotChatController>,
      flowCtrl: ReturnType<typeof createFlowController> | null,
      runId: string,
      caught: MobileActiveRunStream,
    ) => {
      const target = runTargetRef.current.get(runId);
      if (target?.kind === 'bot') {
        if (caught.status === 'failed' || caught.status === 'interrupted') {
          useRunStreamStore.getState().setSessionFailedRun(target.sessionId, {
            runId,
            status: caught.status,
            error: caught.error || 'EXECUTION_FAILED',
            ...(caught.errorDetail ? { errorDetail: caught.errorDetail } : {}),
            endedAt: caught.endedAt ?? Date.now(),
            ...(caught.reasoningText ? { reasoningText: caught.reasoningText } : {}),
            ...(caught.steps.length > 0 ? { steps: caught.steps } : {}),
            retryable: true,
            source: 'live',
          });
          clearRunTarget(runId);
          void rpc.unsubscribe([`run:${runId}` as RemoteTopic]).catch(() => {});
        } else if (caught.status === 'succeeded') {
          useRunStreamStore.getState().setSessionFailedRun(target.sessionId, null);
          clearRunTarget(runId);
          void rpc.unsubscribe([`run:${runId}` as RemoteTopic]).catch(() => {});
          const prevEtag = pageEtagBySessionRef.current.get(target.sessionId);
          void chatCtrl
            .loadPage(target.botId, target.sessionId, undefined, 30, prevEtag)
            .then((page) => {
              if (activeHostRef.current?.hostId !== hostId) return;
              if (page.etag) pageEtagBySessionRef.current.set(target.sessionId, page.etag);
              if (page.unchanged) return;
              nextBeforeSeqRef.current[target.sessionId] = page.nextBeforeSeq;
              setHasMoreBySession((prev) => ({ ...prev, [target.sessionId]: page.hasMore }));
              setProjectedSessionMessages(target.sessionId, page.messages);
            })
            .catch(() => {});
        } else if (!isRunStatusActive(caught.status)) {
          clearRunTarget(runId);
          void rpc.unsubscribe([`run:${runId}` as RemoteTopic]).catch(() => {});
        }
      } else if (target?.kind === 'flow' && !isRunStatusActive(caught.status)) {
        clearRunTarget(runId);
        void rpc.unsubscribe([`run:${runId}` as RemoteTopic]).catch(() => {});
        if (flowCtrl) {
          void flowCtrl
            .listOverview()
            .then((nextOverview) => {
              if (activeHostRef.current?.hostId !== hostId) return;
              setFlows(nextOverview.flows);
              setSchedules(nextOverview.schedules);
            })
            .catch(() => {});
        }
      } else if (target?.kind === 'group' && !isRunStatusActive(caught.status)) {
        clearRunTarget(runId);
        void rpc.unsubscribe([`run:${runId}` as RemoteTopic]).catch(() => {});
        void rpc
          .invoke<{ items: MobileGroupMessage[] }>('groupChats.messages.page', {
            groupChatId: target.groupChatId,
            groupSessionId: target.groupSessionId,
            limit: 80,
          })
          .then((page) => {
            if (activeHostRef.current?.hostId !== hostId) return;
            if (page?.items) {
              setProjectedGroupMessages(target.groupSessionId, page.items);
            }
          })
          .catch(() => {});
      }
    },
    [clearRunTarget, setProjectedGroupMessages, setProjectedSessionMessages],
  );

  const removeQueuedRun = useCallback((runId: string) => {
    setQueuedBySession((prev) => {
      let changed = false;
      const next: Record<string, QueuedSessionRun[]> = {};
      for (const [sid, list] of Object.entries(prev)) {
        const filtered = list.filter((item) => item.runId !== runId);
        if (filtered.length !== list.length) changed = true;
        if (filtered.length > 0) next[sid] = filtered;
      }
      return changed ? next : prev;
    });
  }, []);

  const clearActiveWorkspaceView = useCallback(() => {
    streamBatcherRef.current?.clear();
    chatCtrlRef.current?.dispose();
    chatCtrlRef.current = null;
    flowCtrlRef.current = null;
    runTargetRef.current.clear();
    activeBotSessionRef.current.clear();
    activeGroupSessionRef.current.clear();
    nextBeforeSeqRef.current = {};
    pageEtagBySessionRef.current.clear();
    useRunStreamStore.getState().clearActiveRuns();
    setBots([]);
    setBotGroups([]);
    setFlowGroups([]);
    setSidebarPrefs(null);
    setGroupChats([]);
    setGroupSessionsByChat({});
    setGroupMessagesBySession({});
    setConversationsByBot({});
    setMessagesBySession({});
    setHasMoreBySession({});
    setQueuedBySession({});
    useRunStreamStore.getState().clearAllFailedRuns();
    setFlows([]);
    setSchedules([]);
    setAttentions([]);
    useAttentionStore.getState().setActiveHostUnifiedInbox(null);
    setHostSummary(null);
    setEffectiveAcl(null);
    setHostCapabilities(new Set());
    setHydrationState('empty');
    hydrationStateRef.current = 'empty';
    setQuietStartUntil(0);
  }, []);

  const { runPageCacheWrite, hydrateOfflinePagesLazy, hydrateOfflineSkeleton } = useOfflineCacheHydration({
    workspaceCache,
    draftStore,
    activeHostRef,
    hostSwitchEpochRef,
    hydrationStateRef,
    pageRestoreLockRef,
    deferredPageWritesRef,
    setBots,
    setBotGroups,
    setFlowGroups,
    setSidebarPrefs,
    setGroupChats,
    setFlows,
    setSchedules,
    setEffectiveAcl,
    setHostCapabilities,
    setHostSummary,
    setHydrationState,
    setQuietStartUntil,
    setConversationsByBot,
    setMessagesBySession,
    setGroupSessionsByChat,
    setGroupMessagesBySession,
  });

  const getActiveRpc = useCallback((): RemoteRpcClient | null => {
    const hostId = activeHostRef.current?.hostId;
    if (!hostId) return null;
    return connectionsByHostRef.current.get(hostId)?.rpc ?? null;
  }, []);

  const hydrateBotActiveRuns = useCallback(
    (
      botId: string,
      runs: readonly MobileHydratedActiveRun[] | undefined,
      fallbackSessionId?: string,
      rpcOverride?: RemoteRpcClient | null,
    ) => {
      if (!runs || runs.length === 0) return;
      const ctrl = chatCtrlRef.current;
      const rpc = rpcOverride ?? getActiveRpc();
      const topicsToSubscribe: RemoteTopic[] = [];
      const topicsToUnsubscribe: RemoteTopic[] = [];
      const seeded: MobileActiveRunStream[] = [];
      for (const item of runs) {
        const sid = item.sessionId ?? fallbackSessionId;
        if (!item.runId || !sid) continue;
        const snapshot: MobileActiveRunStream = {
          runId: item.runId,
          status: item.status,
          text: item.text,
          reasoningText: item.reasoningText,
          steps: item.steps,
          ...(item.uiBlocks ? { uiBlocks: item.uiBlocks } : {}),
          ...(item.error ? { error: item.error } : {}),
          ...(item.errorDetail ? { errorDetail: item.errorDetail } : {}),
          ...(item.endedAt !== undefined ? { endedAt: item.endedAt } : {}),
          lastSeq: item.lastSeq,
        };
        const merged = ctrl ? ctrl.seedActiveRun(snapshot) : snapshot;
        if (merged.endedAt !== undefined || !isRunStatusActive(merged.status)) {
          clearRunTarget(item.runId);
          topicsToUnsubscribe.push(`run:${item.runId}` as RemoteTopic);
          continue;
        }
        registerRunTarget(item.runId, { kind: 'bot', botId, sessionId: sid });
        seeded.push(merged);
        topicsToSubscribe.push(`run:${item.runId}` as RemoteTopic);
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
      if (rpc && topicsToUnsubscribe.length > 0) {
        void rpc.unsubscribe(topicsToUnsubscribe).catch(() => {});
      }
      if (rpc && topicsToSubscribe.length > 0) {
        void rpc.subscribe(topicsToSubscribe).catch(() => {});
      }
    },
    [clearRunTarget, getActiveRpc, registerRunTarget],
  );

  /**
   * Binds full BOT/Flow/Attention controllers and reconciles data for the active host.
   */
  const hydrateActiveHostFull = useCallback(
    async (hostId: string, rpc: RemoteRpcClient) => {
      const chatCtrl = createBotChatController(rpc);
      const flowCtrl = createFlowController(rpc);

      chatCtrlRef.current?.dispose();
      chatCtrlRef.current = chatCtrl;
      flowCtrlRef.current = flowCtrl;

      chatCtrl.subscribe((caughtUpRunId) => {
        if (!caughtUpRunId || activeHostRef.current?.hostId !== hostId) return;
        const snap = chatCtrl.getActiveRun(caughtUpRunId);
        if (!snap) return;
        const isSettled = snap.endedAt !== undefined || !isRunStatusActive(snap.status);
        streamBatcherRef.current?.enqueue(caughtUpRunId, snap, isSettled);
      });

      const attCtrl = attentionCtrlsByHostRef.current.get(hostId);
      if (attCtrl) {
        setAttentions(attCtrl.listAll());
      }

      rpc.onTopicEvent((ev) => {
        if (ev.topic === 'attention:inbox' && ev.type === 'inbox.changed') {
          if (rpc.hasNegotiatedCapability('unified-inbox-v1')) {
            void rpc
              .invoke<UnifiedInboxSnapshot>('inbox.snapshot', { includeResolved: true })
              .then((snap) => {
                if (snap) {
                  useAttentionStore.getState().syncUnifiedInbox(hostId, snap, activeHostRef.current?.hostId);
                }
              })
              .catch(() => {});
          }
          return;
        }
        if (activeHostRef.current?.hostId !== hostId) return;
        if (ev.topic === 'host:status' && ev.type === 'acl.updated') {
          const nextAcl = (ev.payload as { effectiveAcl?: EffectiveAclView }).effectiveAcl;
          if (nextAcl && typeof nextAcl === 'object') {
            setEffectiveAcl(nextAcl);
            const allowedBotIds = new Set(Object.keys(nextAcl.botModes ?? {}));
            if (!nextAcl.isOwner) {
              setConversationsByBot((prev) => {
                const pruned: Record<string, MobileConversationItem[]> = {};
                for (const [bid, list] of Object.entries(prev)) {
                  if (allowedBotIds.has(bid)) pruned[bid] = list;
                }
                return pruned;
              });
            }
          }
          void Promise.all([
            chatCtrl.listBots().catch(() => null),
            flowCtrl.listOverview().catch(() => null),
            attCtrl ? attCtrl.sync().catch(() => null) : Promise.resolve(null),
            rpc.invoke<HostSummarySnapshot>('remote.hostSummary', {}).catch(() => null),
          ]).then(([nextBots, nextOverview, nextAtt, nextSummary]) => {
            if (activeHostRef.current?.hostId !== hostId) return;
            if (nextBots !== null) setBots(nextBots);
            if (nextOverview !== null) {
              setFlows(nextOverview.flows);
              setSchedules(nextOverview.schedules);
            }
            if (nextAtt !== null) {
              setAttentions(nextAtt);
              poolRef.current?.updateHostAttentions(hostId, nextAtt);
            }
            if (nextSummary) setHostSummary(nextSummary);
          });
          return;
        }
        if (ev.topic === 'host:status' && ev.type === 'sidebar.changed') {
          void Promise.all([
            rpc.invoke<MobileBotGroup[]>('botGroups.list', {}).catch(() => null),
            rpc.invoke<MobileSidebarPrefs>('sidebarPrefs.get', {}).catch(() => null),
            chatCtrl.listBots().catch(() => null),
            rpc.invoke<MobileGroupChat[]>('groupChats.list', {}).catch(() => null),
            rpc.hasNegotiatedCapability('flow-groups-v1')
              ? rpc.invoke<MobileFlowGroup[]>('flowGroups.list', {}).catch(() => null)
              : Promise.resolve(null),
            flowCtrl.listOverview().catch(() => null),
          ]).then(([nextGroups, nextPrefs, nextBots, nextGroupChats, nextFlowGroups, nextOverview]) => {
            if (activeHostRef.current?.hostId !== hostId) return;
            if (Array.isArray(nextGroups)) setBotGroups(nextGroups);
            if (nextPrefs) setSidebarPrefs(nextPrefs);
            if (nextBots !== null) setBots(nextBots);
            if (Array.isArray(nextGroupChats)) setGroupChats(nextGroupChats);
            if (Array.isArray(nextFlowGroups)) setFlowGroups(nextFlowGroups);
            if (nextOverview) {
              setFlows(nextOverview.flows);
              setSchedules(nextOverview.schedules);
            }
          });
          return;
        }
        if (ev.topic.startsWith('bot:') && ev.type === 'sessions.changed') {
          const payloadBotId =
            typeof ev.payload.botId === 'string' && ev.payload.botId
              ? ev.payload.botId
              : (ev.topic.split(':')[1] ?? '');
          if (!payloadBotId) return;
          const payloadSessionIds = Array.isArray(ev.payload.sessionIds)
            ? ev.payload.sessionIds.filter((s): s is string => typeof s === 'string' && s.length > 0)
            : [];
          const trackedSid = activeBotSessionRef.current.get(payloadBotId);
          const sessionIdsToReload = new Set<string>(payloadSessionIds);
          if (trackedSid) sessionIdsToReload.add(trackedSid);

          void rpc
            .invoke<MobileConversationItem[]>('conversations.list', { botId: payloadBotId })
            .then((nextSessions) => {
              if (activeHostRef.current?.hostId !== hostId) return;
              const list = Array.isArray(nextSessions) ? nextSessions : [];
              setProjectedBotConversations(payloadBotId, list);
              if (sessionIdsToReload.size === 0 && list[0]) {
                sessionIdsToReload.add(list[0].id);
              }
              const activeBySession = useRunStreamStore.getState().activeRunsBySession;
              for (const sid of sessionIdsToReload) {
                const sessionMeta = list.find((s) => s.id === sid);
                const runtimeState = sessionMeta?.runtimeSummary?.state;
                const looksRunning = runtimeState === 'running' || runtimeState === 'awaiting';
                if (looksRunning && !isRunStatusActive(activeBySession[sid]?.status)) {
                  void chatCtrl
                    .openBot(payloadBotId, sid)
                    .then((opened) => {
                      if (activeHostRef.current?.hostId !== hostId) return;
                      if (opened.activeRuns?.length) {
                        hydrateBotActiveRuns(payloadBotId, opened.activeRuns, sid, rpc);
                      }
                      if (opened.latestFailedRun !== undefined) {
                        useRunStreamStore.getState().setSessionFailedRun(sid, opened.latestFailedRun);
                      }
                      if (opened.page) {
                        if (opened.page.etag) pageEtagBySessionRef.current.set(sid, opened.page.etag);
                        nextBeforeSeqRef.current[sid] = opened.page.nextBeforeSeq;
                        setHasMoreBySession((prev) => ({ ...prev, [sid]: opened.page!.hasMore }));
                        setProjectedSessionMessages(sid, opened.page.messages);
                        runPageCacheWrite(hostId, () =>
                          workspaceCache.saveSessionSnapshot(hostId, {
                            botId: payloadBotId,
                            sessionId: sid,
                            title: sessionMeta?.title,
                            lastSeq: opened.page!.messages.at(-1)?.seq ?? 0,
                            updatedAt: Date.now(),
                            messages: toCacheableMessages(opened.page!.messages),
                          }),
                        );
                      }
                    })
                    .catch(() => {});
                  continue;
                }
                const prevEtag = pageEtagBySessionRef.current.get(sid);
                void chatCtrl
                  .loadPage(payloadBotId, sid, undefined, 30, prevEtag)
                  .then((page) => {
                    if (activeHostRef.current?.hostId !== hostId) return;
                    if (page.etag) pageEtagBySessionRef.current.set(sid, page.etag);
                    if (page.unchanged) return;
                    nextBeforeSeqRef.current[sid] = page.nextBeforeSeq;
                    setHasMoreBySession((prev) => ({ ...prev, [sid]: page.hasMore }));
                    setProjectedSessionMessages(sid, page.messages);
                    runPageCacheWrite(hostId, () =>
                      workspaceCache.saveSessionSnapshot(hostId, {
                        botId: payloadBotId,
                        sessionId: sid,
                        title: sessionMeta?.title,
                        lastSeq: page.messages.at(-1)?.seq ?? 0,
                        updatedAt: Date.now(),
                        messages: toCacheableMessages(page.messages),
                      }),
                    );
                  })
                  .catch(() => {});
              }
            })
            .catch(() => {});
          return;
        }
        if (ev.topic.startsWith('group:') && ev.type === 'group.sessions.changed') {
          const payloadGroupId =
            typeof ev.payload.groupChatId === 'string' && ev.payload.groupChatId
              ? ev.payload.groupChatId
              : (ev.topic.split(':')[1] ?? '');
          if (!payloadGroupId) return;
          const payloadSessionIds = Array.isArray(ev.payload.sessionIds)
            ? ev.payload.sessionIds.filter((s): s is string => typeof s === 'string' && s.length > 0)
            : [];
          const trackedSid = activeGroupSessionRef.current.get(payloadGroupId);
          const sessionIdsToReload = new Set<string>(payloadSessionIds);
          if (trackedSid) sessionIdsToReload.add(trackedSid);

          void Promise.all([
            rpc.invoke<MobileGroupChat[]>('groupChats.list', {}).catch(() => null),
            rpc
              .invoke<MobileGroupSession[]>('groupChats.sessions.list', { groupChatId: payloadGroupId })
              .catch(() => null),
          ]).then(([nextGroupChats, nextSessions]) => {
            if (activeHostRef.current?.hostId !== hostId) return;
            if (Array.isArray(nextGroupChats)) setGroupChats(nextGroupChats);
            if (Array.isArray(nextSessions)) {
              setProjectedGroupSessions(payloadGroupId, nextSessions);
              if (sessionIdsToReload.size === 0 && nextSessions[0]) {
                sessionIdsToReload.add(nextSessions[0].id);
              }
            }
            for (const sid of sessionIdsToReload) {
              void rpc
                .invoke<{ items: MobileGroupMessage[] }>('groupChats.messages.page', {
                  groupChatId: payloadGroupId,
                  groupSessionId: sid,
                  limit: 80,
                })
                .then((page) => {
                  if (activeHostRef.current?.hostId !== hostId) return;
                  if (page?.items) {
                    setProjectedGroupMessages(sid, page.items);
                    const matchedSession = nextSessions?.find((s) => s.id === sid);
                    runPageCacheWrite(hostId, () =>
                      workspaceCache.saveGroupSessionSnapshot(hostId, {
                        groupChatId: payloadGroupId,
                        sessionId: sid,
                        title: matchedSession?.title,
                        updatedAt: Date.now(),
                        messages: toCacheableGroupMessages(page.items),
                      }),
                    );
                  }
                })
                .catch(() => {});
            }
          });
          return;
        }
        if (ev.topic === 'flows:overview') {
          void flowCtrl
            .listOverview()
            .then((overview) => {
              setFlows(overview.flows);
              setSchedules(overview.schedules);
            })
            .catch(() => {});
          return;
        }
        if (!ev.topic.startsWith('run:')) return;
        const runId = ev.topic.slice(4);
        const snap = chatCtrl.getActiveRun(runId);
        const isSettledEvent = ev.type === 'settled' || ev.type === 'run.settled';
        if (snap) {
          streamBatcherRef.current?.enqueue(runId, snap, isSettledEvent);
        }
        if (isSettledEvent) {
          removeQueuedRun(runId);
          void rpc.unsubscribe([`run:${runId}` as RemoteTopic]).catch(() => {});
          const target = runTargetRef.current.get(runId);
          if (target) {
            if (target.kind === 'bot') {
              const settledStatus =
                typeof ev.payload.status === 'string' ? ev.payload.status : (snap?.status ?? 'succeeded');
              if (settledStatus === 'failed' || settledStatus === 'interrupted') {
                const errCode =
                  typeof ev.payload.error === 'string' && ev.payload.error.trim()
                    ? ev.payload.error.trim()
                    : snap?.error || 'EXECUTION_FAILED';
                const errDetail =
                  ev.payload.errorDetail &&
                  typeof ev.payload.errorDetail === 'object' &&
                  !Array.isArray(ev.payload.errorDetail)
                    ? (ev.payload.errorDetail as Record<string, unknown>)
                    : snap?.errorDetail;
                useRunStreamStore.getState().setSessionFailedRun(target.sessionId, {
                  runId,
                  status: settledStatus,
                  error: errCode,
                  ...(errDetail ? { errorDetail: errDetail } : {}),
                  endedAt: snap?.endedAt ?? Date.now(),
                  ...(snap?.reasoningText ? { reasoningText: snap.reasoningText } : {}),
                  ...(snap?.steps?.length ? { steps: snap.steps } : {}),
                  retryable: true,
                  source: 'live',
                });
              } else if (settledStatus === 'succeeded') {
                useRunStreamStore.getState().setSessionFailedRun(target.sessionId, null);
              }
            }
            clearRunTarget(runId);
            if (target.kind === 'bot') {
              const prevEtag = pageEtagBySessionRef.current.get(target.sessionId);
              void chatCtrl
                .loadPage(target.botId, target.sessionId, undefined, 30, prevEtag)
                .then((page) => {
                  if (page.etag) pageEtagBySessionRef.current.set(target.sessionId, page.etag);
                  if (page.unchanged) return;
                  nextBeforeSeqRef.current[target.sessionId] = page.nextBeforeSeq;
                  setHasMoreBySession((prev) => ({ ...prev, [target.sessionId]: page.hasMore }));
                  setProjectedSessionMessages(target.sessionId, page.messages);
                  runPageCacheWrite(hostId, () =>
                    workspaceCache.saveSessionSnapshot(hostId, {
                      botId: target.botId,
                      sessionId: target.sessionId,
                      lastSeq: snap?.lastSeq ?? 0,
                      updatedAt: Date.now(),
                      messages: toCacheableMessages(page.messages),
                    }),
                  );
                })
                .catch(() => {});
            } else if (target.kind === 'group') {
              void rpc
                .invoke<{ items: MobileGroupMessage[] }>('groupChats.messages.page', {
                  groupChatId: target.groupChatId,
                  groupSessionId: target.groupSessionId,
                  limit: 80,
                })
                .then((page) => {
                  if (activeHostRef.current?.hostId !== hostId) return;
                  if (page?.items) {
                    setProjectedGroupMessages(target.groupSessionId, page.items);
                    runPageCacheWrite(hostId, () =>
                      workspaceCache.saveGroupSessionSnapshot(hostId, {
                        groupChatId: target.groupChatId,
                        sessionId: target.groupSessionId,
                        updatedAt: Date.now(),
                        messages: toCacheableGroupMessages(page.items),
                      }),
                    );
                  }
                })
                .catch(() => {});
            } else {
              void flowCtrl
                .listOverview()
                .then((overview) => {
                  setFlows(overview.flows);
                  setSchedules(overview.schedules);
                })
                .catch(() => {});
            }
          }
          void rpc
            .invoke<HostSummarySnapshot>('remote.hostSummary', {})
            .then((sum) => setHostSummary(sum))
            .catch(() => {});
        }
      });

      // Capture in-flight run cursors so reconnects catch up missed delta events via `afterSeq` (M15 P0-3).
      const activeRunCursors = new Map<string, number>();
      for (const [runId, stream] of Object.entries(useRunStreamStore.getState().activeRuns)) {
        if (isActiveStatus(stream.status) || runTargetRef.current.has(runId)) {
          activeRunCursors.set(runId, stream.lastSeq ?? 0);
        }
      }
      const initialTopics = [
        'host:status' as const,
        'attention:inbox' as const,
        'flows:overview' as const,
        ...[...activeRunCursors.keys()].map((id) => `run:${id}` as const),
      ];

      let summary: HostSummarySnapshot | null = null;
      let attList: MobileAttentionItem[] | null = null;
      let botList: MobileBotSummary[] | null = null;
      let groupList: MobileBotGroup[] | null = null;
      let flowGroupList: MobileFlowGroup[] | null = null;
      let prefsRes: MobileSidebarPrefs | null = null;
      let groupChatList: MobileGroupChat[] | null = null;
      let overview: { flows: MobileFlowSummary[]; schedules: MobileScheduleSummary[] } | null = null;

      // Round 1: pipeline topic subscription + `remote.syncSnapshot` (1 compressed RTT instead of 7 serial RPCs).
      const syncPromise = rpc.hasNegotiatedCapability('sync-v1')
        ? rpc
            .invoke<{
              unchanged?: boolean;
              revision?: number;
              aclVersion?: number;
              hostSummary?: HostSummarySnapshot;
              bots?: MobileBotSummary[];
              botGroups?: MobileBotGroup[];
              flowGroups?: MobileFlowGroup[];
              sidebarPrefs?: MobileSidebarPrefs;
              groupChats?: MobileGroupChat[];
              flows?: MobileFlowSummary[];
              schedules?: MobileScheduleSummary[];
              attentions?: MobileAttentionItem[];
              inboxSnapshot?: UnifiedInboxSnapshot;
            }>('remote.syncSnapshot', { sinceRevision: 0, sinceAclVersion: -1 })
            .catch(() => null)
        : Promise.resolve(null);

      const [, snapshot] = await Promise.all([rpc.subscribe(initialTopics).catch(() => {}), syncPromise]);

      if (snapshot && snapshot.unchanged !== true && typeof snapshot.revision === 'number') {
        syncCursorByHostRef.current.set(hostId, {
          revision: snapshot.revision,
          aclVersion: typeof snapshot.aclVersion === 'number' ? snapshot.aclVersion : 0,
        });
        summary = snapshot.hostSummary ?? null;
        botList = Array.isArray(snapshot.bots) ? snapshot.bots : null;
        groupList = Array.isArray(snapshot.botGroups) ? snapshot.botGroups : null;
        flowGroupList = Array.isArray(snapshot.flowGroups) ? snapshot.flowGroups : null;
        prefsRes = snapshot.sidebarPrefs ?? null;
        groupChatList = Array.isArray(snapshot.groupChats) ? snapshot.groupChats : null;
        overview = {
          flows: Array.isArray(snapshot.flows) ? normalizeMobileFlowList(snapshot.flows) : [],
          schedules: snapshot.schedules !== undefined ? normalizeScheduleList(snapshot.schedules) : [],
        };
        if (Array.isArray(snapshot.attentions)) {
          attList = attCtrl ? attCtrl.hydrate(snapshot.attentions) : snapshot.attentions;
        }
        if (snapshot.inboxSnapshot && typeof snapshot.inboxSnapshot === 'object') {
          useAttentionStore.getState().syncUnifiedInbox(hostId, snapshot.inboxSnapshot, activeHostRef.current?.hostId);
        } else {
          useAttentionStore.getState().syncUnifiedInbox(hostId, null, activeHostRef.current?.hostId);
        }
      } else {
        // Legacy host fallback without `sync-v1`: run lists in parallel in a single round.
        const [reconciled, legacyBots, legacyOverview, legacyGroups, legacyPrefs, legacyGroupChats] = await Promise.all(
          [
            reconcileReconnectedHost({
              rpc,
              activeRunCursors,
              onRunEvents: () => {},
            }).catch(() => null),
            chatCtrl.listBots().catch(() => null),
            flowCtrl.listOverview().catch(() => null),
            rpc.invoke<MobileBotGroup[]>('botGroups.list', {}).catch(() => null),
            rpc.invoke<MobileSidebarPrefs>('sidebarPrefs.get', {}).catch(() => null),
            rpc.invoke<MobileGroupChat[]>('groupChats.list', {}).catch(() => null),
          ],
        );
        summary = (reconciled?.hostSummary as HostSummarySnapshot | null) ?? null;
        botList = legacyBots;
        overview = legacyOverview;
        groupList = legacyGroups;
        prefsRes = legacyPrefs;
        groupChatList = legacyGroupChats;
        if (reconciled?.pendingAttentions) {
          const items = reconciled.pendingAttentions as unknown as MobileAttentionItem[];
          attList = attCtrl ? attCtrl.hydrate(items) : items;
        } else if (attCtrl) {
          attList = await attCtrl.sync().catch(() => null);
        }
      }

      if (activeRunCursors.size > 0 && activeHostRef.current?.hostId === hostId) {
        await Promise.all(
          [...activeRunCursors.keys()].map(async (runId) => {
            try {
              const caught = await chatCtrl.catchUpRun(runId);
              if (caught && activeHostRef.current?.hostId === hostId) {
                streamBatcherRef.current?.delete(runId);
                useRunStreamStore
                  .getState()
                  .updateActiveRuns((prev) =>
                    shouldApplyRunSnapshot(prev[runId], caught) ? { ...prev, [runId]: caught } : prev,
                  );
                reconcileCaughtTerminalRun(hostId, rpc, chatCtrl, flowCtrl, runId, caught);
              }
            } catch {
              // Run may already have settled on host; conversation refresh will display final output.
            }
          }),
        );
      }

      if (activeHostRef.current?.hostId !== hostId) return;

      const hasFreshSnapshot =
        Boolean(snapshot && snapshot.unchanged !== true && typeof snapshot.revision === 'number') ||
        summary !== null ||
        botList !== null ||
        attList !== null ||
        overview !== null ||
        Array.isArray(groupList) ||
        Array.isArray(flowGroupList) ||
        prefsRes !== null ||
        Array.isArray(groupChatList);
      if (!hasFreshSnapshot) {
        // Every hydration RPC failed (e.g. instant disconnect after handshake): keep cached
        // state intact without falsely flipping to `live` or overwriting disk cache with empties.
        return;
      }

      if (summary) setHostSummary(summary);
      if (attList !== null) {
        reconcileAttentionNotifications(hostId, attList);
        setAttentions(attList);
        poolRef.current?.updateHostAttentions(hostId, attList);
      }
      if (botList !== null) setBots(botList);
      if (Array.isArray(groupList)) setBotGroups(groupList);
      if (Array.isArray(flowGroupList)) setFlowGroups(flowGroupList);
      if (prefsRes) setSidebarPrefs(prefsRes);
      if (Array.isArray(groupChatList)) setGroupChats(groupChatList);
      if (overview !== null) {
        setFlows(overview.flows);
        setSchedules(overview.schedules);
      }
      setHydrationState('live');
      hydrationStateRef.current = 'live';
      setQuietStartUntil(0);

      useRosterPrefsStore
        .getState()
        .pruneGroups(
          hostId,
          Array.isArray(groupList) ? groupList.map((g) => g.id) : undefined,
          Array.isArray(flowGroupList) ? flowGroupList.map((g) => g.id) : undefined,
        );

      const { platform } = resolveMobileDeviceIdentity();
      void registerHostSealedPush({
        hostId,
        platform,
        rpc,
        secrets: secretStorage,
        resolveNativeToken: resolveNativePushToken,
        nativeSealSync: nativePushSealBridge,
      })
        .then((res) => {
          if (activeHostRef.current?.hostId === hostId) setPushStatus(res);
        })
        .catch(() => {});

      const immediatePatch = buildWorkspaceMetaPatch({
        bots: botList ?? useRosterStore.getState().bots,
        botGroups: Array.isArray(groupList) ? groupList : useRosterStore.getState().botGroups,
        flowGroups: Array.isArray(flowGroupList) ? flowGroupList : useFlowStore.getState().flowGroups,
        sidebarPrefs: prefsRes ?? useRosterStore.getState().sidebarPrefs,
        groupChats: Array.isArray(groupChatList) ? groupChatList : useRosterStore.getState().groupChats,
        flows: overview ? overview.flows : useFlowStore.getState().flows,
        schedules: overview ? overview.schedules : useFlowStore.getState().schedules,
        effectiveAcl: useHostSessionStore.getState().effectiveAcl,
        hostCapabilities: useHostSessionStore.getState().hostCapabilities,
        hostSummary: summary ?? useHostSessionStore.getState().hostSummary,
        inboxSnapshot: useAttentionStore.getState().unifiedInboxByHost[hostId] ?? null,
        language: languageRef.current,
      });
      void workspaceCache
        .saveSkeleton(hostId, immediatePatch)
        .then((saved) => {
          if (saved) metaPersister.recordSaved(hostId, immediatePatch);
        })
        .catch(() => {});

      // Round 2: open initial BOT in a single composite RPC (`conversations.openBot`).
      if (botList?.[0]) {
        const firstBotId = botList[0].id;
        const opened = await chatCtrl.openBot(firstBotId).catch(() => ({
          sessions: [] as MobileConversationItem[],
          activeSessionId: undefined,
          activeRuns: undefined,
          page: undefined,
        }));
        if (activeHostRef.current?.hostId !== hostId) return;
        setConversationsByBot((prev) => ({ ...prev, [firstBotId]: opened.sessions }));
        if (opened.sessions.length > 0) {
          runPageCacheWrite(hostId, () =>
            workspaceCache.saveBotConversations(hostId, {
              [firstBotId]: toCacheableConversations(firstBotId, opened.sessions),
            }),
          );
        }
        if (opened.activeSessionId) {
          activeBotSessionRef.current.set(firstBotId, opened.activeSessionId);
        }
        if (opened.activeRuns?.length) {
          hydrateBotActiveRuns(firstBotId, opened.activeRuns, opened.activeSessionId, rpc);
        }
        if (opened.activeSessionId && opened.page) {
          const sid = opened.activeSessionId;
          const activeConv = opened.sessions.find((c) => c.id === sid);
          if (opened.page.etag) pageEtagBySessionRef.current.set(sid, opened.page.etag);
          nextBeforeSeqRef.current[sid] = opened.page.nextBeforeSeq;
          setHasMoreBySession((prev) => ({ ...prev, [sid]: opened.page!.hasMore }));
          setProjectedSessionMessages(sid, opened.page.messages);
          runPageCacheWrite(hostId, () =>
            workspaceCache.saveSessionSnapshot(hostId, {
              botId: firstBotId,
              sessionId: sid,
              title: activeConv?.title,
              lastSeq: opened.page!.messages.at(-1)?.seq ?? 0,
              updatedAt: Date.now(),
              messages: toCacheableMessages(opened.page!.messages),
            }),
          );
        }
      }
    },
    [clearRunTarget, hydrateBotActiveRuns, reconcileCaughtTerminalRun, removeQueuedRun, runPageCacheWrite],
  );

  const { rebuildMultiHostPool } = useMultiHostPool({
    testEntryEnabled,
    cacheStorage,
    secretStorage,
    nativePushSealBridge,
    workspaceCache,
    draftStore,
    metaPersister,
    hostManager,
    poolRef,
    connectionsByHostRef,
    attentionCtrlsByHostRef,
    credsByHostRef,
    activeHostRef,
    hostSwitchEpochRef,
    relayEnvRef,
    relayEnvHydratedRef,
    networkKindRef,
    lanHintsByHostRef,
    overlayHintsByHostRef,
    probingTimeoutHostsRef,
    lanUpgradeInFlightRef,
    overlayUpgradeInFlightRef,
    deferredPageWritesRef,
    syncCursorByHostRef,
    pendingAttentionIdsByHostRef,
    tryUpgradeLanRef,
    setRelayEnvState,
    setActiveHost,
    setBootReady,
    setAttentions,
    setEffectiveAcl,
    setHostCapabilities,
    clearActiveWorkspaceView,
    syncPoolView,
    hydrateOfflineSkeleton,
    hydrateOfflinePagesLazy,
    hydrateActiveHostFull,
    reconcileAttentionNotifications,
    appendSecurityEvent,
  });

  const hostLifecycleActions = useHostLifecycleActions({
    testEntryEnabled,
    cacheStorage,
    secretStorage,
    nativePushSealBridge,
    workspaceCache,
    draftStore,
    metaPersister,
    hostManager,
    poolRef,
    connectionsByHostRef,
    attentionCtrlsByHostRef,
    chatCtrlRef,
    flowCtrlRef,
    credsByHostRef,
    activeHostRef,
    hostSwitchEpochRef,
    relayEnvRef,
    relayEnvHydratedRef,
    pairingAbortRef,
    deferredPageWritesRef,
    syncCursorByHostRef,
    pendingAttentionIdsByHostRef,
    getActiveRpc,
    rebuildMultiHostPool,
    clearActiveWorkspaceView,
    syncPoolView,
    hydrateOfflineSkeleton,
    hydrateOfflinePagesLazy,
    reconcileAttentionNotifications,
    setRelayEnvState,
    setNonGmsKeepaliveModeState,
    setActiveHost,
    setPairingState,
    setHostSummary,
    setBots,
    setBotGroups,
    setFlowGroups,
    setSidebarPrefs,
    setGroupChats,
    setFlows,
    setSchedules,
    setAttentions,
  });
  const { switchHost, refreshWorkspace } = hostLifecycleActions;

  // Observe OS network transitions and AppState lifecycle (M08 + M15).
  useEffect(() => {
    let mounted = true;
    void Network.getNetworkStateAsync()
      .then((state) => {
        if (!mounted) return;
        const kind = mapNetworkState(state);
        networkKindRef.current = kind;
        void poolRef.current?.onNetworkChange(kind);
      })
      .catch(() => {});

    const netSub = Network.addNetworkStateListener((state) => {
      const kind = mapNetworkState(state);
      networkKindRef.current = kind;
      void poolRef.current?.onNetworkChange(kind);
      if (kind === 'wifi' && activeHostRef.current) {
        setTimeout(() => {
          if (activeHostRef.current) tryUpgradeLanRef.current?.(activeHostRef.current.hostId);
        }, 300);
      }
    });

    const appSub = AppState.addEventListener('change', (next) => {
      const mapped = mapAppState(next);
      if (mapped === 'active') {
        clearFormatCaches();
        foregroundCatchUpRef.current?.();
      } else {
        // Flush debounced workspace metadata and composer drafts immediately before OS suspends the app.
        void metaPersister.flushAll().catch(() => {});
        void draftStore.flushAll().catch(() => {});
      }
      void poolRef.current?.onAppStateChange(mapped);
      if (mapped === 'active' && networkKindRef.current === 'wifi' && activeHostRef.current) {
        setTimeout(() => {
          if (activeHostRef.current) tryUpgradeLanRef.current?.(activeHostRef.current.hostId);
        }, 300);
      }
    });

    return () => {
      mounted = false;
      netSub.remove();
      appSub.remove();
    };
  }, []);

  // Boot restore + deep-link multi-host switch listener (M08 + M14).
  useEffect(() => {
    const initialDeepLinkHost = consumePendingHostSwitchId() ?? undefined;
    void rebuildMultiHostPool(initialDeepLinkHost);
    const offHostLink = subscribePendingHostSwitch((targetHostId) => {
      void switchHost(targetHostId);
    });
    return () => {
      offHostLink();
      poolRef.current?.stopAll();
      for (const conn of connectionsByHostRef.current.values()) {
        conn.close(1000, 'unmount');
      }
      connectionsByHostRef.current.clear();
    };
  }, [rebuildMultiHostPool, switchHost]);

  // Register interactive L2 approval categories, push token rotation, and OS notification tap/actions (M14).
  useEffect(() => {
    void registerNotificationCategories(language);
  }, [language]);

  useEffect(() => {
    const { platform } = resolveMobileDeviceIdentity();
    const offToken = subscribeNativePushTokenChanges((token, apnsEnvironment) => {
      for (const [hostId, conn] of connectionsByHostRef.current.entries()) {
        void registerHostSealedPush({
          hostId,
          platform,
          rpc: conn.rpc,
          secrets: secretStorage,
          pushTokenOverride: token,
          apnsEnvironmentOverride: apnsEnvironment,
          nativeSealSync: nativePushSealBridge,
        })
          .then((res) => {
            if (activeHostRef.current?.hostId === hostId) setPushStatus(res);
          })
          .catch(() => {});
      }
    });

    const offResponse = startNotificationResponseListener((action) => {
      if (action.kind === 'open_deeplink') {
        const targetRoute = interceptIncomingDeepLink(action.deepLink);
        if (targetRoute) {
          try {
            if (isTabRouteHref(targetRoute)) {
              const navAction = resolveTabReturnAction(pathnameRef.current, router.canDismiss());
              if (navAction === 'dismissTo') {
                router.dismissTo(targetRoute as never);
              } else if (navAction === 'replace') {
                router.replace(targetRoute as never);
              } else {
                router.navigate(targetRoute as never);
              }
            } else {
              router.push(targetRoute as never);
            }
          } catch {
            // Router may not be mounted yet; pairIntentStore retains host switch.
          }
        }
        return;
      }

      void runBackgroundQuickApproval({
        hostId: action.hostId,
        attentionId: action.attentionId,
        decision: action.decision,
        requiresUnlock: action.requiresUnlock,
        requestId: action.requestId,
        language: languageRef.current,
        budgetMs: 12_000,
        getExistingRpc: (targetHostId) => connectionsByHostRef.current.get(targetHostId)?.rpc ?? null,
        connectEphemeralHost: async (targetHostId, timeoutMs) => {
          const cred =
            credsByHostRef.current.get(targetHostId) ??
            (await hostManager.listHosts().catch(() => [])).find((h) => h.hostId === targetHostId);
          if (!cred) return null;
          const effectiveCred: PairedHostCredential = {
            ...cred,
            relayUrl: resolveMobileEffectiveRelayUrl(cred.relayUrl, testEntryEnabled, relayEnvRef.current),
          };
          const session = await connectPairedHost({
            cred: effectiveCred,
            dynamicLanHints: lanHintsByHostRef.current.get(targetHostId),
            networkKind: networkKindRef.current,
            lanTimeoutMs: Math.min(timeoutMs, 1_400),
            handshakeTimeoutMs: timeoutMs,
            appVersion: '0.1.0',
            capabilities: MOBILE_REMOTE_CAPABILITIES,
          });
          return {
            rpc: session.rpc,
            close: (code, reason) => session.close(code, reason),
          };
        },
        notifyOutcome: (title, body) => presentLocalNotification(title, body),
      }).catch(() => {});
    });

    return () => {
      offToken();
      offResponse();
    };
  }, []);

  const loadBotConversation = useCallback(
    async (
      botId: string,
      requestedSessionId?: string,
      options?: { loadOlder?: boolean },
    ): Promise<string | undefined> => {
      const ctrl = chatCtrlRef.current;
      // Read via ref so `loadBotConversation` and `useRemoteActions()` stay referentially stable.
      if (!ctrl) return requestedSessionId ?? conversationsByBotRef.current[botId]?.[0]?.id;

      if (options?.loadOlder && requestedSessionId) {
        const cursor = nextBeforeSeqRef.current[requestedSessionId];
        if (cursor === undefined) return requestedSessionId;
        const page = await ctrl.loadPage(botId, requestedSessionId, cursor);
        nextBeforeSeqRef.current[requestedSessionId] = page.nextBeforeSeq;
        setHasMoreBySession((prev) => ({ ...prev, [requestedSessionId]: page.hasMore }));
        setMessagesBySession((prev) => ({
          ...prev,
          [requestedSessionId]: mergeOlderMessages(page.messages, prev[requestedSessionId] ?? []),
        }));
        return requestedSessionId;
      }

      const listSeq = (convListSeqByBotRef.current.get(botId) ?? 0) + 1;
      convListSeqByBotRef.current.set(botId, listSeq);
      const opened = await ctrl.openBot(botId, requestedSessionId);
      const convs = opened.sessions;
      // Only commit the latest list response for this BOT to prevent out-of-order overwrites.
      if (convListSeqByBotRef.current.get(botId) === listSeq) {
        setProjectedBotConversations(botId, convs);
      }
      const targetId = opened.activeSessionId;
      if (targetId) {
        activeBotSessionRef.current.set(botId, targetId);
      }
      if (opened.activeRuns?.length) {
        hydrateBotActiveRuns(botId, opened.activeRuns, targetId);
      }
      if (!targetId || !opened.page) return targetId;
      const target = convs.find((c) => c.id === targetId);
      const page = opened.page;
      if (page.etag) pageEtagBySessionRef.current.set(targetId, page.etag);
      nextBeforeSeqRef.current[targetId] = page.nextBeforeSeq;
      setHasMoreBySession((prev) => ({ ...prev, [targetId]: page.hasMore }));
      setProjectedSessionMessages(targetId, page.messages);
      if (opened.latestFailedRun !== undefined) {
        useRunStreamStore.getState().setSessionFailedRun(targetId, opened.latestFailedRun);
      }

      if (activeHostRef.current) {
        const currentHostId = activeHostRef.current.hostId;
        if (convs.length > 0) {
          runPageCacheWrite(currentHostId, () =>
            workspaceCache.saveBotConversations(currentHostId, {
              [botId]: toCacheableConversations(botId, convs),
            }),
          );
        }
        runPageCacheWrite(currentHostId, () =>
          workspaceCache.saveSessionSnapshot(currentHostId, {
            botId,
            sessionId: targetId,
            title: target?.title,
            lastSeq: page.messages.at(-1)?.seq ?? 0,
            updatedAt: Date.now(),
            messages: toCacheableMessages(page.messages),
          }),
        );
      }
      return targetId;
    },
    [hydrateBotActiveRuns, runPageCacheWrite, setProjectedBotConversations, setProjectedSessionMessages],
  );

  const botConversationActions = useBotConversationActions({
    getActiveRpc,
    chatCtrlRef,
    botsRef,
    conversationsByBotRef,
    nextBeforeSeqRef,
    registerRunTarget,
    removeQueuedRun,
    setProjectedSessionMessages,
    setBots,
    setConversationsByBot,
    setMessagesBySession,
    setHasMoreBySession,
    setQueuedBySession,
  });

  const flowAndScheduleActions = useFlowAndScheduleActions({
    getActiveRpc,
    flowCtrlRef,
    registerRunTarget,
    setFlows,
    setSchedules,
    setHostSummary,
  });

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
    [clearRunTarget, getActiveRpc],
  );

  useEffect(() => {
    foregroundCatchUpRef.current = () => {
      const hostId = activeHostRef.current?.hostId;
      const rpc = getActiveRpc();
      const chatCtrl = chatCtrlRef.current;
      const flowCtrl = flowCtrlRef.current;
      if (!hostId || !rpc || !chatCtrl) return;
      const trackedIds = Object.entries(useRunStreamStore.getState().activeRuns)
        .filter(([runId, stream]) => isRunStatusActive(stream.status) || runTargetRef.current.has(runId))
        .map(([runId]) => runId);
      if (trackedIds.length === 0) return;
      for (const runId of trackedIds) {
        void chatCtrl
          .catchUpRun(runId)
          .then((caught) => {
            if (!caught || activeHostRef.current?.hostId !== hostId) return;
            streamBatcherRef.current?.delete(runId);
            useRunStreamStore
              .getState()
              .updateActiveRuns((prev) =>
                shouldApplyRunSnapshot(prev[runId], caught) ? { ...prev, [runId]: caught } : prev,
              );
            if (isRunStatusActive(caught.status)) return;
            reconcileCaughtTerminalRun(hostId, rpc, chatCtrl, flowCtrl, runId, caught);
          })
          .catch(() => {});
      }
    };
    return () => {
      foregroundCatchUpRef.current = null;
    };
  }, [getActiveRpc, reconcileCaughtTerminalRun]);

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
    [clearRunTarget, registerRunTarget],
  );

  const handoffFlowToBot = useCallback(
    async (
      runId: string,
      botId: string,
      options?: {
        targetKind?: 'bot' | 'group';
        groupChatId?: string;
        sessionMode?: 'new' | 'latest';
        note?: string;
      },
    ): Promise<
      | {
          targetKind?: 'bot' | 'group';
          botId?: string;
          groupChatId?: string;
          sessionId?: string;
          groupSessionId?: string;
          roundId?: string;
          runId?: string;
          runIds?: string[];
          round?: { id?: string; activeRunIds?: string[]; targetBotIds?: string[] };
        }
      | undefined
    > => {
      if (!flowCtrlRef.current) return undefined;
      const res = await flowCtrlRef.current.handoffToBot(runId, botId, options);
      if (!res) return res;
      const rpc = getActiveRpc();
      if (res.targetKind === 'group' || options?.targetKind === 'group') {
        const groupChatId = res.groupChatId ?? options?.groupChatId ?? botId;
        const groupSessionId = res.sessionId ?? res.groupSessionId;
        const rawRunIds = Array.isArray(res.runIds)
          ? res.runIds
          : Array.isArray(res.round?.activeRunIds)
            ? res.round.activeRunIds
            : [];
        const runIds = rawRunIds.filter((rid): rid is string => typeof rid === 'string' && rid.length > 0);
        const roundId = res.roundId ?? res.round?.id;
        if (rpc && groupChatId && groupSessionId) {
          await registerGroupRunStreams(rpc, groupChatId, groupSessionId, runIds, roundId);
        }
        return res;
      }

      const targetBotId = res.botId ?? botId;
      const targetSessionId = res.sessionId;
      if (targetBotId && targetSessionId) {
        activeBotSessionRef.current.set(targetBotId, targetSessionId);
        if (res.runId) {
          hydrateBotActiveRuns(
            targetBotId,
            [
              {
                runId: res.runId,
                sessionId: targetSessionId,
                status: 'running',
                text: '',
                reasoningText: '',
                steps: [],
                lastSeq: 0,
              },
            ],
            targetSessionId,
            rpc,
          );
        }
        if (rpc) {
          void rpc.subscribe([`bot:${targetBotId}:sessions` as RemoteTopic]).catch(() => {});
        }
      }
      return res;
    },
    [getActiveRpc, hydrateBotActiveRuns, registerGroupRunStreams],
  );

  const filesAndBotLifecycleActions = useFilesAndBotLifecycleActions({
    getActiveRpc,
    activeHostRef,
    chatCtrlRef,
    setBots,
    setGroupChats,
  });

  useEffect(() => {
    setMobileAvatarFetcher(async (assetId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) return undefined;
      return rpc.invoke<RemoteAvatarBlob>('avatars.get', { assetId });
    });
    return () => {
      setMobileAvatarFetcher(null);
    };
  }, [getActiveRpc]);

  const resolveHostRpc = useCallback(
    (targetHostId?: string): { rpc: RemoteRpcClient; resolvedHostId: string } | null => {
      const resolvedHostId = targetHostId || activeHostRef.current?.hostId;
      if (!resolvedHostId) return null;
      const conn = connectionsByHostRef.current.get(resolvedHostId);
      if (conn?.rpc) return { rpc: conn.rpc, resolvedHostId };
      const activeRpc = getActiveRpc();
      if (activeRpc && resolvedHostId === activeHostRef.current?.hostId) {
        return { rpc: activeRpc, resolvedHostId };
      }
      return null;
    },
    [getActiveRpc],
  );

  const governanceAndInboxActions = useGovernanceAndInboxActions({
    getActiveRpc,
    resolveHostRpc,
    activeHostRef,
    setFlows,
  });

  const botMemoryAndFollowUpActions = useBotMemoryAndFollowUpActions({
    getActiveRpc,
    refreshWorkspace,
    loadBotConversation,
    registerRunTarget,
    setConversationsByBot,
    chatCtrlRef,
  });

  useRemoteStoreSync({
    cacheStorage,
    setNonGmsKeepaliveModeState,
    bootReady,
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
  });

  // Single debounced write-back trigger for ALL live workspace metadata mutations
  // (groups, group chats, sidebar pins/order, BOTs, Flows, schedules, ACL, capabilities, and Inbox).
  useLiveMetaPersistence({
    metaPersister,
    activeHostId: activeHost?.hostId,
    hydrationState,
    activeHostRef,
    hydrationStateRef,
    languageRef,
    bots,
    botGroups,
    flowGroups,
    sidebarPrefs,
    groupChats,
    flows,
    schedules,
    effectiveAcl,
    hostCapabilities,
    hostSummary,
    language,
  });

  const groupChatAndRosterActions = useGroupChatAndRosterActions({
    getActiveRpc,
    refreshWorkspace,
    loadBotConversation,
    sendBotMessage: botConversationActions.sendBotMessage,
    registerGroupRunStreams,
    clearRunTarget,
    runPageCacheWrite,
    setProjectedGroupSessions,
    setProjectedGroupMessages,
    workspaceCache,
    activeHostRef,
    chatCtrlRef,
    flowCtrlRef,
    attentionCtrlsByHostRef,
    groupSessionsByChatRef,
    activeGroupSessionRef,
    setSidebarPrefs,
    setBotGroups,
    setBots,
    setGroupChats,
    setFlowGroups,
    setFlows,
    setSchedules,
    setGroupSessionsByChat,
    setGroupMessagesBySession,
  });

  const capabilitiesAndOnboardingActions = useCapabilitiesAndOnboardingActions({
    getActiveRpc,
    refreshWorkspace,
    languageRef,
  });

  const actionsValue = useMemo<RemoteAppActionsValue>(
    () => ({
      setLanguage,
      loadBotConversation,
      reconcileTerminalRun,
      handoffFlowToBot,
      ...hostLifecycleActions,
      ...botConversationActions,
      ...flowAndScheduleActions,
      ...filesAndBotLifecycleActions,
      ...groupChatAndRosterActions,
      ...botMemoryAndFollowUpActions,
      ...governanceAndInboxActions,
      ...capabilitiesAndOnboardingActions,
    }),
    [
      setLanguage,
      loadBotConversation,
      reconcileTerminalRun,
      handoffFlowToBot,
      hostLifecycleActions,
      botConversationActions,
      flowAndScheduleActions,
      filesAndBotLifecycleActions,
      groupChatAndRosterActions,
      botMemoryAndFollowUpActions,
      governanceAndInboxActions,
      capabilitiesAndOnboardingActions,
    ],
  );

  return <RemoteActionsContext.Provider value={actionsValue}>{props.children}</RemoteActionsContext.Provider>;
}

export function useRemoteActions(): RemoteAppActionsValue {
  const ctx = useContext(RemoteActionsContext);
  if (!ctx) throw new Error('useRemoteActions must be called inside RemoteAppProvider');
  return ctx;
}
