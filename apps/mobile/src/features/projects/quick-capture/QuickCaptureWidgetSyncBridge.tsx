import { useCallback, useEffect, useRef } from 'react';
import { type Href, useRouter } from 'expo-router';
import {
  addQuickCapturePendingIntentListener,
  consumePendingQuickCaptureIntentUrl,
} from '../../../../modules/tidehand-quick-capture';
import { useAppLockLocked } from '../../../components/AppLockGate';
import { subscribeEffectiveAppState } from '../../../context/remote-app/appForegroundState';
import { useHostSessionStore, useRosterStore } from '../../../stores/remoteStores';
import { interceptIncomingDeepLink } from '../../../transport/pairIntentStore';
import { getSharedMobilePrefsStorage } from '../../../transport/persistentStorage';
import { hostSupportsProjects } from '../projectClient';
import {
  bindQuickCaptureActiveHostIdGetter,
  bindQuickCapturePrefsStorage,
  clearQuickCaptureWidgetStateForHost,
  drainPendingQuickCaptureIntent,
  formatLocalCalendarDate,
  getQuickCaptureDefaultProjectId,
  hasQuickCaptureDoneToday,
  readAppLockEnabledPref,
  resolveQuickCaptureWidgetSyncAction,
  subscribeQuickCaptureWidgetPrefs,
  syncQuickCaptureWidgetSnapshotNow,
} from './widgetSnapshotSync';

/**
 * Headless root bridge that:
 * 1. Mirrors minimal non-sensitive Quick-Capture widget metadata (`defaultProjectId`,
 *    `defaultProjectName`, `appLockEnabled`, `todayCaptured`, `capturedDate`, `updatedAt`)
 *    into iOS App Group UserDefaults and Android SharedPreferences.
 * 2. Drains pending iOS Siri AppIntent deep links persisted natively on cold start,
 *    foreground resume, and warm-start module events while respecting `AppLockGate`.
 */
export function QuickCaptureWidgetSyncBridge() {
  const router = useRouter();
  const appLocked = useAppLockLocked();
  const appLockedRef = useRef(appLocked);
  appLockedRef.current = appLocked;
  const drainingIntentRef = useRef(false);

  const drainPendingIntent = useCallback(async () => {
    if (appLockedRef.current || drainingIntentRef.current) return;
    drainingIntentRef.current = true;
    try {
      await drainPendingQuickCaptureIntent({
        appLocked: appLockedRef.current,
        consumeUrl: () => consumePendingQuickCaptureIntentUrl(),
        interceptDeepLink: interceptIncomingDeepLink,
        navigate: (href) => {
          router.push(href as Href);
        },
      });
    } finally {
      drainingIntentRef.current = false;
    }
  }, [router]);

  // Re-check pending Siri AppIntent deep links as soon as biometric unlock completes.
  useEffect(() => {
    if (!appLocked) {
      void drainPendingIntent();
    }
  }, [appLocked, drainPendingIntent]);

  useEffect(() => {
    bindQuickCapturePrefsStorage(() => getSharedMobilePrefsStorage());
    bindQuickCaptureActiveHostIdGetter(() => useHostSessionStore.getState().activeHost?.hostId ?? null);
    let lastSerialized = '';

    const syncNow = () => {
      const host = useHostSessionStore.getState();
      const roster = useRosterStore.getState();

      const action = resolveQuickCaptureWidgetSyncAction({
        bootReady: host.bootReady,
        hasActiveHost: Boolean(host.activeHost),
        demoMode: host.demoMode,
        hydrationState: host.hydrationState,
        projectCount: roster.projects.length,
      });

      if (action === 'skip') return;

      if (action === 'clear') {
        if (lastSerialized !== 'CLEARED') {
          lastSerialized = 'CLEARED';
          void clearQuickCaptureWidgetStateForHost();
        }
        return;
      }

      const activeHost = host.activeHost!;
      const projects = hostSupportsProjects(host.hostCapabilities) || roster.projects.length > 0 ? roster.projects : [];
      const appLockEnabled = readAppLockEnabledPref();
      const nowMs = Date.now();
      const todayCaptured = hasQuickCaptureDoneToday(nowMs);
      const capturedDate = todayCaptured ? formatLocalCalendarDate(nowMs) : null;
      const preferredProjectId = getQuickCaptureDefaultProjectId();

      const dedupeKey = JSON.stringify({
        hostId: activeHost.hostId,
        aclVersion: host.effectiveAcl?.aclVersion ?? 0,
        isOwner: host.effectiveAcl?.isOwner ?? false,
        projectModes: host.effectiveAcl?.projectModes ?? null,
        preferredProjectId,
        appLockEnabled,
        todayCaptured,
        capturedDate,
        language: host.language,
        projects: projects.map(
          (p) => `${p.id}:${p.name}:${p.archived ? 1 : 0}:${p.privacyIsolated ? 1 : 0}:${p.remoteGrantMode ?? ''}`,
        ),
      });
      if (dedupeKey === lastSerialized) return;
      lastSerialized = dedupeKey;

      void syncQuickCaptureWidgetSnapshotNow({
        projects,
        effectiveAcl: host.effectiveAcl,
        preferredProjectId,
        appLockEnabled,
        todayCaptured,
        capturedDate,
        locale: host.language,
        nowMs,
      });
    };

    const unsubHost = useHostSessionStore.subscribe(syncNow);
    const unsubRoster = useRosterStore.subscribe(syncNow);
    const unsubPrefs = subscribeQuickCaptureWidgetPrefs(() => {
      lastSerialized = '';
      syncNow();
    });
    const unsubAppState = subscribeEffectiveAppState((next) => {
      if (next === 'active') {
        lastSerialized = '';
        syncNow();
        void drainPendingIntent();
      }
    });
    const pendingIntentSub = addQuickCapturePendingIntentListener(() => {
      void drainPendingIntent();
    });

    syncNow();
    void drainPendingIntent();

    return () => {
      unsubHost();
      unsubRoster();
      unsubPrefs();
      unsubAppState();
      pendingIntentSub.remove();
    };
  }, [drainPendingIntent]);

  return null;
}
