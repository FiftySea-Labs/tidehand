import { useCallback, useEffect, useRef } from 'react';
import { create } from 'zustand';
import {
  SETTINGS_OVERVIEW_CAPABILITY,
  type QuietHoursConfig,
  type RemoteSettingsOverviewSnapshot,
} from '@tidehand/remote-protocol';
import { useRemoteActions } from '../../context/RemoteAppContext';
import { useHostSessionStore } from '../../stores/remoteStores';
import type { MobileChannelSummary } from '../bots/controlAndInsightsStore';
import { isOwnerAcl } from '../security/aclPermissions';

export type MobilePushLevel = 'needs_me' | 'all' | 'off';

interface SettingsRemoteDataState {
  hostId: string | null;
  hostOverview: RemoteSettingsOverviewSnapshot | null;
  hostOverviewLoading: boolean;
  weixinChannels: MobileChannelSummary[];
  pushLevel: MobilePushLevel;
  quietHours: QuietHoursConfig | null;
  setHostId: (hostId: string | null) => void;
  setHostOverview: (snap: RemoteSettingsOverviewSnapshot | null) => void;
  setHostOverviewLoading: (loading: boolean) => void;
  setWeixinChannels: (rows: MobileChannelSummary[]) => void;
  setPushLevel: (level: MobilePushLevel) => void;
  setQuietHours: (qh: QuietHoursConfig | null) => void;
  resetForHost: (hostId: string | null) => void;
}

/**
 * Shared in-memory store for host-scoped settings data so top-level summary rows
 * and secondary settings screens (as well as iPad split panes) stay immediately in sync.
 */
export const useSettingsRemoteDataStore = create<SettingsRemoteDataState>((set) => ({
  hostId: null,
  hostOverview: null,
  hostOverviewLoading: false,
  weixinChannels: [],
  pushLevel: 'needs_me',
  quietHours: null,
  setHostId: (hostId) => set({ hostId }),
  setHostOverview: (hostOverview) => set({ hostOverview }),
  setHostOverviewLoading: (hostOverviewLoading) => set({ hostOverviewLoading }),
  setWeixinChannels: (weixinChannels) => set({ weixinChannels }),
  setPushLevel: (pushLevel) => set({ pushLevel }),
  setQuietHours: (quietHours) => set({ quietHours }),
  resetForHost: (hostId) =>
    set({
      hostId,
      hostOverview: null,
      hostOverviewLoading: false,
      weixinChannels: [],
      quietHours: null,
    }),
}));

/**
 * Synchronizes host-scoped settings metadata (push preferences, quiet hours,
 * WeChat channels, and owner health overview) whenever the active host or online state changes.
 */
export function useSyncHostSettingsRemoteData() {
  const activeHost = useHostSessionStore((s) => s.activeHost);
  const effectiveAcl = useHostSessionStore((s) => s.effectiveAcl);
  const hostCapabilities = useHostSessionStore((s) => s.hostCapabilities);
  const connectionState = useHostSessionStore((s) => s.connectionState);
  const { getPushPreferences, getQuietHours, getSettingsOverview, listChannels } = useRemoteActions();

  const isOnline = connectionState.kind === 'online';
  const ownerAccess = isOwnerAcl(effectiveAcl);
  const reqSeqRef = useRef(0);

  const refreshOverview = useCallback(() => {
    if (!isOnline || !ownerAccess || !hostCapabilities.has(SETTINGS_OVERVIEW_CAPABILITY)) return;
    const reqSeq = ++reqSeqRef.current;
    useSettingsRemoteDataStore.getState().setHostOverviewLoading(true);
    void getSettingsOverview(true)
      .then((snap) => {
        if (reqSeqRef.current === reqSeq && snap) {
          useSettingsRemoteDataStore.getState().setHostOverview(snap);
        }
      })
      .finally(() => {
        if (reqSeqRef.current === reqSeq) {
          useSettingsRemoteDataStore.getState().setHostOverviewLoading(false);
        }
      });
  }, [getSettingsOverview, hostCapabilities, isOnline, ownerAccess]);

  useEffect(() => {
    const hostId = activeHost?.hostId ?? null;
    const store = useSettingsRemoteDataStore.getState();
    if (store.hostId !== hostId) {
      store.resetForHost(hostId);
    }

    const reqSeq = ++reqSeqRef.current;
    if (!isOnline || !ownerAccess || !hostCapabilities.has('capabilities-manage-v1')) {
      store.setWeixinChannels([]);
    }
    if (!isOnline || !ownerAccess) {
      store.setHostOverviewLoading(false);
      return;
    }

    let active = true;
    void getPushPreferences().then((prefs) => {
      if (active && prefs) useSettingsRemoteDataStore.getState().setPushLevel(prefs.pushNotificationLevel);
    });
    if (hostCapabilities.has('proactive-v1')) {
      void getQuietHours().then((qh) => {
        if (active && qh) useSettingsRemoteDataStore.getState().setQuietHours(qh);
      });
    }
    if (hostCapabilities.has('capabilities-manage-v1')) {
      void listChannels()
        .then((rows) => {
          if (active) {
            useSettingsRemoteDataStore.getState().setWeixinChannels(rows.filter((ch) => ch.platform === 'weixin'));
          }
        })
        .catch(() => {
          if (active) useSettingsRemoteDataStore.getState().setWeixinChannels([]);
        });
    }
    if (hostCapabilities.has(SETTINGS_OVERVIEW_CAPABILITY)) {
      store.setHostOverviewLoading(true);
      void getSettingsOverview(true)
        .then((snap) => {
          if (active && reqSeqRef.current === reqSeq) {
            useSettingsRemoteDataStore.getState().setHostOverview(snap);
          }
        })
        .finally(() => {
          if (active && reqSeqRef.current === reqSeq) {
            useSettingsRemoteDataStore.getState().setHostOverviewLoading(false);
          }
        });
    } else {
      store.setHostOverviewLoading(false);
    }

    return () => {
      active = false;
    };
  }, [
    activeHost?.hostId,
    getPushPreferences,
    getQuietHours,
    getSettingsOverview,
    hostCapabilities,
    isOnline,
    listChannels,
    ownerAccess,
  ]);

  return { refreshOverview };
}
