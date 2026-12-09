import { useCallback, useEffect } from 'react';
import { create } from 'zustand';
import {
  SETTINGS_OVERVIEW_CAPABILITY,
  type QuietHoursConfig,
  type RemoteSettingsOverviewSnapshot,
} from '@tidehand/remote-protocol';
import { useRemoteActions } from '../../context/RemoteAppContext';
import { useHostSessionStore } from '../../stores/remoteStores';
import { partitionImChannels, type MobileChannelSummary } from '../bots/controlAndInsightsStore';
import { DEMO_HOST_ID } from '../demo/demoFixtures';
import { isOwnerAcl } from '../security/aclPermissions';

export type MobilePushLevel = 'needs_me' | 'all' | 'off';

interface SettingsRemoteDataState {
  hostId: string | null;
  hostOverview: RemoteSettingsOverviewSnapshot | null;
  hostOverviewLoading: boolean;
  channels: MobileChannelSummary[];
  weixinChannels: MobileChannelSummary[];
  pushLevel: MobilePushLevel;
  quietHours: QuietHoursConfig | null;
  setHostId: (hostId: string | null) => void;
  setHostOverview: (snap: RemoteSettingsOverviewSnapshot | null) => void;
  setHostOverviewLoading: (loading: boolean) => void;
  setChannels: (rows: MobileChannelSummary[]) => void;
  setWeixinChannels: (rows: MobileChannelSummary[]) => void;
  setPushLevel: (level: MobilePushLevel) => void;
  setQuietHours: (qh: QuietHoursConfig | null) => void;
  resetForHost: (hostId: string | null) => void;
}

// Module-level monotonic counters & sync deduplication keep concurrent hooks
// (e.g. SettingsTab + HostSectionContent in iPad split view) from issuing duplicate
// RPCs or letting stale background responses overwrite newer manual refreshes.
let globalSyncSeq = 0;
let globalOverviewSeq = 0;
let lastSyncedSignature: string | null = null;

/**
 * Shared in-memory store for host-scoped settings data so top-level summary rows
 * and secondary settings screens (as well as iPad split panes) stay immediately in sync.
 */
export const useSettingsRemoteDataStore = create<SettingsRemoteDataState>((set) => ({
  hostId: null,
  hostOverview: null,
  hostOverviewLoading: false,
  channels: [],
  weixinChannels: [],
  pushLevel: 'needs_me',
  quietHours: null,
  setHostId: (hostId) => set({ hostId }),
  setHostOverview: (hostOverview) => set({ hostOverview }),
  setHostOverviewLoading: (hostOverviewLoading) => set({ hostOverviewLoading }),
  setChannels: (channels) => {
    const partitioned = partitionImChannels(channels);
    set({
      channels: partitioned.all,
      weixinChannels: partitioned.weixin,
    });
  },
  setWeixinChannels: (weixinChannels) => set({ weixinChannels }),
  setPushLevel: (pushLevel) => set({ pushLevel }),
  setQuietHours: (quietHours) => set({ quietHours }),
  resetForHost: (hostId) => {
    globalSyncSeq += 1;
    globalOverviewSeq += 1;
    lastSyncedSignature = null;
    set({
      hostId,
      hostOverview: null,
      hostOverviewLoading: false,
      channels: [],
      weixinChannels: [],
      pushLevel: 'needs_me',
      quietHours: null,
    });
  },
}));

/**
 * Synchronizes host-scoped settings metadata (push preferences, quiet hours,
 * WeChat channels, and owner health overview) whenever the active host, online state,
 * or capability set changes, deduplicated across simultaneous component mounts.
 */
export function useSyncHostSettingsRemoteData() {
  const activeHost = useHostSessionStore((s) => s.activeHost);
  const demoMode = useHostSessionStore((s) => s.demoMode);
  const effectiveAcl = useHostSessionStore((s) => s.effectiveAcl);
  const hostCapabilities = useHostSessionStore((s) => s.hostCapabilities);
  const connectionState = useHostSessionStore((s) => s.connectionState);
  const { getPushPreferences, getQuietHours, getSettingsOverview, listChannels } = useRemoteActions();

  const isOnline = connectionState.kind === 'online';
  const ownerAccess = isOwnerAcl(effectiveAcl);
  const hasCapsManage = hostCapabilities.has('capabilities-manage-v1');
  const hasProactive = hostCapabilities.has('proactive-v1');
  const hasOverview = hostCapabilities.has(SETTINGS_OVERVIEW_CAPABILITY);

  const refreshOverview = useCallback(() => {
    if (!isOnline || !ownerAccess || !hasOverview) return;
    const overviewSeq = ++globalOverviewSeq;
    useSettingsRemoteDataStore.getState().setHostOverviewLoading(true);
    void getSettingsOverview(true)
      .then((snap) => {
        if (globalOverviewSeq === overviewSeq && snap) {
          useSettingsRemoteDataStore.getState().setHostOverview(snap);
        }
      })
      .finally(() => {
        if (globalOverviewSeq === overviewSeq) {
          useSettingsRemoteDataStore.getState().setHostOverviewLoading(false);
        }
      });
  }, [getSettingsOverview, hasOverview, isOnline, ownerAccess]);

  useEffect(() => {
    const hostId = activeHost?.hostId ?? (demoMode ? DEMO_HOST_ID : null);
    const store = useSettingsRemoteDataStore.getState();
    if (store.hostId !== hostId) {
      store.resetForHost(hostId);
    }

    if (!isOnline || !ownerAccess || !hasCapsManage) {
      store.setChannels([]);
    }
    if (!ownerAccess || !hasOverview) {
      globalOverviewSeq += 1;
      store.setHostOverview(null);
      store.setHostOverviewLoading(false);
    }
    if (!isOnline || !ownerAccess) {
      lastSyncedSignature = null;
      store.setHostOverviewLoading(false);
      return;
    }

    const signature = `${hostId ?? 'none'}:${isOnline ? 1 : 0}:${ownerAccess ? 1 : 0}:${hasCapsManage ? 1 : 0}:${hasProactive ? 1 : 0}:${hasOverview ? 1 : 0}`;
    if (lastSyncedSignature === signature) {
      return;
    }
    lastSyncedSignature = signature;

    const syncSeq = ++globalSyncSeq;
    void getPushPreferences().then((prefs) => {
      if (globalSyncSeq === syncSeq && prefs) {
        useSettingsRemoteDataStore.getState().setPushLevel(prefs.pushNotificationLevel);
      }
    });
    if (hasProactive) {
      void getQuietHours().then((qh) => {
        if (globalSyncSeq === syncSeq && qh) {
          useSettingsRemoteDataStore.getState().setQuietHours(qh);
        }
      });
    }
    if (hasCapsManage) {
      void listChannels()
        .then((rows) => {
          if (globalSyncSeq === syncSeq) {
            useSettingsRemoteDataStore.getState().setChannels(rows);
          }
        })
        .catch(() => {
          if (globalSyncSeq === syncSeq) {
            useSettingsRemoteDataStore.getState().setChannels([]);
          }
        });
    }
    if (hasOverview) {
      const overviewSeq = ++globalOverviewSeq;
      useSettingsRemoteDataStore.getState().setHostOverviewLoading(true);
      void getSettingsOverview(true)
        .then((snap) => {
          if (globalOverviewSeq === overviewSeq) {
            useSettingsRemoteDataStore.getState().setHostOverview(snap);
          }
        })
        .finally(() => {
          if (globalOverviewSeq === overviewSeq) {
            useSettingsRemoteDataStore.getState().setHostOverviewLoading(false);
          }
        });
    }
  }, [
    activeHost?.hostId,
    getPushPreferences,
    getQuietHours,
    getSettingsOverview,
    hasCapsManage,
    hasOverview,
    hasProactive,
    isOnline,
    listChannels,
    ownerAccess,
  ]);

  return { refreshOverview };
}
