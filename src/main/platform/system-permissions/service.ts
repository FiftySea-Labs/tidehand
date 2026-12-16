import { accessSync, constants } from 'node:fs';
import { opendir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  SystemPermissionId,
  SystemPermissionItem,
  SystemPermissionSettingsArea,
  SystemPermissionsSnapshot,
  SystemPermissionStatus,
} from '../../../shared/system-permissions';
import { createLogger } from '../../diagnostics/logger';
import { createLocalNetworkProbe } from './local-network-probe';
import { loadMacosNativePermissionsAddon, type MacosNativePermissionsAddon } from './macos-native-bridge';
import { APPLE_APP_TARGETS } from './tcc-error-classifier';

const notificationsLog = createLogger('notifications');

export const MAC_SETTINGS_URLS: Record<SystemPermissionSettingsArea, string> = {
  notifications: 'x-apple.systempreferences:com.apple.Notifications-Settings.extension',
  localNetwork: 'x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?privacy-localnetwork',
  loginItems: 'x-apple.systempreferences:com.apple.LoginItems-Settings.extension',
  calendar: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Calendars',
  reminders: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Reminders',
  contacts: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Contacts',
  automation: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Automation',
  fullDiskAccess: 'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles',
  filesAndFolders: 'x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders',
  screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  microphone: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
};

export const WIN_SETTINGS_URLS: Partial<Record<SystemPermissionSettingsArea, string>> = {
  notifications: 'ms-settings:notifications',
  microphone: 'ms-settings:privacy-microphone',
};

export interface SystemPermissionsServiceDeps {
  platform?: NodeJS.Platform;
  nativeAddon?: MacosNativePermissionsAddon | null;
  probeMacPermissions?: () => { screenRecording: SystemPermissionStatus; accessibility: SystemPermissionStatus };
  probeMicPermission?: () => SystemPermissionStatus;
  requestMicPermission?: () => Promise<SystemPermissionStatus>;
  openExternalUrl?: (url: string) => Promise<void>;
  showItemInFolder?: (targetPath: string) => void;
  getAppBundlePath?: () => string | undefined;
  triggerWelcomeNotification?: () => boolean;
  getLoginItemStatus?: () => { supported: boolean; enabled: boolean; requiresApproval?: boolean } | undefined;
  getCapabilityFlags?: () => {
    computerUseEnabled?: boolean;
    appleAppsConnected?: boolean;
    notificationsEnabled?: boolean;
    remoteDirectEnabled?: boolean;
  };
  localNetworkProbe?: { probe: (options?: { fresh?: boolean }) => Promise<SystemPermissionStatus> };
  /** Maximum wait for native macOS notification-center status probe (defaults to 2500ms). */
  notificationStatusTimeoutMs?: number;
  /** Optional warning callback invoked if the native notification status probe times out. */
  onNotificationProbeTimeout?: (timeoutMs: number) => void;
  homeDir?: string;
  now?: () => number;
}

const DEFAULT_NOTIFICATION_STATUS_TIMEOUT_MS = 2_500;

async function readNotificationStatusBounded(
  addon: MacosNativePermissionsAddon,
  timeoutMs: number,
  onTimeout?: (timeoutMs: number) => void,
): Promise<SystemPermissionStatus> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Wrap inside `Promise.resolve().then(...)` so synchronous throws from the
    // native bridge are captured identically to asynchronous rejections.
    const task = Promise.resolve()
      .then(() => addon.getNotificationStatus())
      .catch(() => 'unsupported' as SystemPermissionStatus);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return await task;
    }
    const fallback = new Promise<SystemPermissionStatus>((resolve) => {
      timer = setTimeout(() => {
        notificationsLog.warn(
          `Native notification status probe timed out after ${timeoutMs}ms`,
          { timeoutMs },
          { errRef: 'notifications/STATUS_PROBE_TIMEOUT' },
        );
        onTimeout?.(timeoutMs);
        resolve('unsupported');
      }, timeoutMs);
      timer.unref?.();
    });
    return await Promise.race([task, fallback]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

type ProtectedFolderId = 'folderDesktop' | 'folderDocuments' | 'folderDownloads';

const PROTECTED_FOLDER_NAMES: Record<ProtectedFolderId, 'Desktop' | 'Documents' | 'Downloads'> = {
  folderDesktop: 'Desktop',
  folderDocuments: 'Documents',
  folderDownloads: 'Downloads',
};

function probeFullDiskAccessFallback(home: string): SystemPermissionStatus {
  const candidates = [
    join(home, 'Library', 'Application Support', 'com.apple.TCC', 'TCC.db'),
    '/Library/Application Support/com.apple.TCC/TCC.db',
    join(home, 'Library', 'Safari', 'CloudTabs.db'),
  ];
  let sawDenied = false;
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.R_OK);
      return 'granted';
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'EPERM' || code === 'EACCES') {
        sawDenied = true;
      }
    }
  }
  return sawDenied ? 'denied' : 'not-determined';
}

export function resolveMacAppBundlePath(execPath: string = process.execPath): string | undefined {
  const marker = '.app/';
  const idx = execPath.indexOf(marker);
  if (idx > 0) return execPath.slice(0, idx + 4);
  if (execPath.endsWith('.app')) return execPath;
  return undefined;
}

function combineDualPathStatus(
  primary: SystemPermissionStatus,
  automation?: SystemPermissionStatus,
): SystemPermissionStatus {
  if (primary === 'denied' || automation === 'denied') return 'denied';
  if (primary === 'granted' && (automation === 'granted' || !automation)) {
    return 'granted';
  }
  if (primary === 'granted' && automation === 'target-not-running') {
    // Keep Authorize actionable when the target app is closed so Automation consent can still be verified.
    return 'target-not-running';
  }
  if (primary === 'granted' && automation === 'not-determined') return 'not-determined';
  if (primary === 'unsupported' && automation && automation !== 'unsupported') return automation;
  return primary;
}

/**
 * Unified OS System Permissions service aggregating the compiled macOS ObjC++
 * Node-API v8 bridge, Electron `systemPreferences`, LAN gateway probes, and
 * on-demand protected folder checks with safe cross-platform fallbacks.
 */
export function createSystemPermissionsService(deps: SystemPermissionsServiceDeps = {}) {
  const platform = deps.platform ?? process.platform;
  const home = deps.homeDir ?? homedir();
  const now = deps.now ?? Date.now;
  const notificationStatusTimeoutMs = deps.notificationStatusTimeoutMs ?? DEFAULT_NOTIFICATION_STATUS_TIMEOUT_MS;
  const localNetProbe = deps.localNetworkProbe ?? createLocalNetworkProbe({ platform });

  // Protected folders trigger a TCC modal on the very first `opendir`, so we never
  // auto-probe them during snapshot refresh; we cache results once the user initiates a check.
  const folderStatusCache = new Map<ProtectedFolderId, SystemPermissionStatus>();
  // Track whether Screen Recording was missing at boot so we can hint restart after granting.
  let screenWasDeniedAtSessionStart = false;
  let screenInitialized = false;

  const getAddon = (): MacosNativePermissionsAddon | null => {
    if (deps.nativeAddon !== undefined) return deps.nativeAddon;
    return loadMacosNativePermissionsAddon();
  };

  async function probeProtectedFolder(id: ProtectedFolderId): Promise<SystemPermissionStatus> {
    if (platform !== 'darwin') return 'unsupported';
    const targetPath = join(home, PROTECTED_FOLDER_NAMES[id]);
    try {
      const dir = await opendir(targetPath, { bufferSize: 1 });
      try {
        await dir.read();
      } finally {
        await dir.close();
      }
      folderStatusCache.set(id, 'granted');
      return 'granted';
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      const status: SystemPermissionStatus = code === 'EPERM' || code === 'EACCES' ? 'denied' : 'not-checked';
      folderStatusCache.set(id, status);
      return status;
    }
  }

  function settingsUrlForArea(area: SystemPermissionSettingsArea): string | undefined {
    if (platform === 'darwin') return MAC_SETTINGS_URLS[area];
    if (platform === 'win32') return WIN_SETTINGS_URLS[area];
    return undefined;
  }

  async function openSettings(
    area: SystemPermissionSettingsArea,
  ): Promise<{ opened: boolean; area: SystemPermissionSettingsArea }> {
    const url = settingsUrlForArea(area);
    if (!url || !deps.openExternalUrl) {
      return { opened: false, area };
    }
    await deps.openExternalUrl(url);
    return { opened: true, area };
  }

  function revealAppInFinder(): { revealed: boolean; path?: string } {
    if (platform !== 'darwin' || !deps.showItemInFolder) return { revealed: false };
    const bundlePath = deps.getAppBundlePath?.() ?? resolveMacAppBundlePath();
    if (!bundlePath) return { revealed: false };
    deps.showItemInFolder(bundlePath);
    return { revealed: true, path: bundlePath };
  }

  async function getSnapshot(options?: { fresh?: boolean }): Promise<SystemPermissionsSnapshot> {
    const addon = getAddon();
    const caps = deps.getCapabilityFlags?.() ?? {};
    const normalizedPlatform: SystemPermissionsSnapshot['platform'] =
      platform === 'darwin' || platform === 'win32' || platform === 'linux' ? platform : 'other';

    if (platform !== 'darwin') {
      const items: SystemPermissionItem[] = [
        {
          id: 'notifications',
          group: 'essentials',
          status: 'not-determined',
          actionMode: 'settings_only',
          settingsArea: 'notifications',
        },
        {
          id: 'microphone',
          group: 'desktop_voice',
          status: deps.probeMicPermission?.() ?? 'not-determined',
          actionMode: 'settings_only',
          settingsArea: 'microphone',
        },
      ];
      return {
        platform: normalizedPlatform,
        nativeBridgeAvailable: false,
        checkedAt: now(),
        items,
        attentionCount: 0,
      };
    }

    const macBasic = deps.probeMacPermissions?.() ?? {
      screenRecording: 'not-determined' as SystemPermissionStatus,
      accessibility: 'denied' as SystemPermissionStatus,
    };

    const [notifStatus, localNetStatus] = await Promise.all([
      addon
        ? readNotificationStatusBounded(addon, notificationStatusTimeoutMs, deps.onNotificationProbeTimeout)
        : Promise.resolve('unsupported' as SystemPermissionStatus),
      localNetProbe.probe({ fresh: options?.fresh }),
    ]);

    const screenStatus: SystemPermissionStatus = addon ? addon.getScreenRecordingStatus() : macBasic.screenRecording;
    const accessStatus: SystemPermissionStatus = addon ? addon.getAccessibilityStatus() : macBasic.accessibility;
    if (!screenInitialized) {
      screenInitialized = true;
      screenWasDeniedAtSessionStart = screenStatus !== 'granted';
    }

    const micStatus: SystemPermissionStatus = deps.probeMicPermission?.() ?? 'not-determined';
    const fdaStatus: SystemPermissionStatus = addon
      ? addon.getFullDiskAccessStatus()
      : probeFullDiskAccessFallback(home);

    const loginItem = deps.getLoginItemStatus?.();
    const loginStatus: SystemPermissionStatus = loginItem
      ? loginItem.requiresApproval
        ? 'denied'
        : loginItem.enabled
          ? 'granted'
          : 'not-determined'
      : 'unsupported';

    const items: SystemPermissionItem[] = [
      // --- Essentials ---
      {
        id: 'notifications',
        group: 'essentials',
        status: notifStatus,
        actionMode: notifStatus === 'denied' ? 'settings_only' : 'prompt',
        settingsArea: 'notifications',
        attentionNeeded: Boolean(caps.notificationsEnabled && notifStatus === 'denied'),
      },
      {
        id: 'localNetwork',
        group: 'essentials',
        status: localNetStatus,
        actionMode: 'settings_only',
        settingsArea: 'localNetwork',
        attentionNeeded: Boolean(caps.remoteDirectEnabled && localNetStatus === 'denied'),
      },
      {
        id: 'loginItems',
        group: 'essentials',
        status: loginStatus,
        actionMode: 'settings_only',
        settingsArea: 'loginItems',
        attentionNeeded: Boolean(loginItem?.requiresApproval),
      },

      // --- Apple Apps & Schedule ---
      ...APPLE_APP_TARGETS.map((spec): SystemPermissionItem => {
        const aeStatus: SystemPermissionStatus = addon ? addon.getAutomationStatus(spec.bundleId) : 'not-checked';
        let status: SystemPermissionStatus = aeStatus;
        let automationStatus: SystemPermissionStatus | undefined;

        if (spec.permissionId === 'calendar' || spec.permissionId === 'reminders') {
          const ekStatus: SystemPermissionStatus = addon ? addon.getEventStoreStatus(spec.permissionId) : 'not-checked';
          status = combineDualPathStatus(ekStatus, aeStatus);
          automationStatus = aeStatus;
        } else if (spec.permissionId === 'contacts') {
          const cnStatus: SystemPermissionStatus = addon ? addon.getContactsStatus() : 'not-checked';
          status = combineDualPathStatus(cnStatus, aeStatus);
          automationStatus = aeStatus;
        }

        const isDenied = status === 'denied' || aeStatus === 'denied';
        return {
          id: spec.permissionId,
          group: 'apple_apps',
          status,
          actionMode: isDenied ? 'settings_only' : 'prompt',
          settingsArea: isDenied && aeStatus === 'denied' ? 'automation' : spec.settingsArea,
          targetBundleId: spec.bundleId,
          ...(automationStatus ? { automationStatus } : {}),
          attentionNeeded: Boolean(caps.appleAppsConnected && isDenied),
        };
      }),

      // --- Files & Disk ---
      {
        id: 'fullDiskAccess',
        group: 'files_disk',
        status: fdaStatus,
        actionMode: 'settings_only',
        settingsArea: 'fullDiskAccess',
        supportsRevealApp: true,
      },
      ...(['folderDesktop', 'folderDocuments', 'folderDownloads'] as const).map((folderId): SystemPermissionItem => {
        const cachedStatus = folderStatusCache.get(folderId) ?? 'not-checked';
        return {
          id: folderId,
          group: 'files_disk',
          status: cachedStatus,
          actionMode: cachedStatus === 'denied' ? 'settings_only' : 'prompt_on_demand',
          settingsArea: 'filesAndFolders',
        };
      }),

      // --- Desktop Control & Voice ---
      {
        id: 'screenRecording',
        group: 'desktop_voice',
        status: screenStatus,
        actionMode: 'settings_only',
        settingsArea: 'screen',
        supportsRevealApp: true,
        restartRequired: Boolean(screenStatus === 'granted' && screenWasDeniedAtSessionStart),
        attentionNeeded: Boolean(caps.computerUseEnabled && screenStatus !== 'granted'),
      },
      {
        id: 'accessibility',
        group: 'desktop_voice',
        status: accessStatus,
        actionMode: accessStatus === 'granted' ? 'settings_only' : 'prompt',
        settingsArea: 'accessibility',
        supportsRevealApp: true,
        attentionNeeded: Boolean(caps.computerUseEnabled && accessStatus !== 'granted'),
      },
      {
        id: 'microphone',
        group: 'desktop_voice',
        status: micStatus,
        actionMode: micStatus === 'denied' ? 'settings_only' : 'prompt',
        settingsArea: 'microphone',
      },
    ];

    const attentionCount = items.filter((item) => item.attentionNeeded).length;
    return {
      platform: normalizedPlatform,
      nativeBridgeAvailable: addon !== null,
      checkedAt: now(),
      items,
      attentionCount,
    };
  }

  async function requestPermission(id: SystemPermissionId): Promise<{
    id: SystemPermissionId;
    status: SystemPermissionStatus;
    openedSettings?: boolean;
  }> {
    const addon = getAddon();
    if (platform !== 'darwin') {
      const fallbackArea: SystemPermissionSettingsArea = id === 'microphone' ? 'microphone' : 'notifications';
      const opened = await openSettings(fallbackArea);
      return { id, status: 'not-determined', openedSettings: opened.opened };
    }

    if (id === 'notifications') {
      if (addon) {
        const current = await readNotificationStatusBounded(
          addon,
          notificationStatusTimeoutMs,
          deps.onNotificationProbeTimeout,
        );
        if (current === 'denied') {
          const opened = await openSettings('notifications');
          return { id, status: 'denied', openedSettings: opened.opened };
        }
        if (current !== 'unsupported') {
          const result = await addon.requestNotificationAccess().catch(() => 'unsupported' as SystemPermissionStatus);
          if (result !== 'unsupported') return { id, status: result };
        }
      }
      deps.triggerWelcomeNotification?.();
      const opened = await openSettings('notifications');
      return { id, status: 'not-determined', openedSettings: opened.opened };
    }

    if (id === 'microphone') {
      const current = deps.probeMicPermission?.() ?? 'not-determined';
      if (current === 'denied') {
        const opened = await openSettings('microphone');
        return { id, status: 'denied', openedSettings: opened.opened };
      }
      const next = (await deps.requestMicPermission?.()) ?? 'unsupported';
      return { id, status: next };
    }

    if (id === 'folderDesktop' || id === 'folderDocuments' || id === 'folderDownloads') {
      const status = await probeProtectedFolder(id);
      if (status === 'denied') {
        const opened = await openSettings('filesAndFolders');
        return { id, status, openedSettings: opened.opened };
      }
      return { id, status };
    }

    if (id === 'fullDiskAccess') {
      const opened = await openSettings('fullDiskAccess');
      const status = addon ? addon.getFullDiskAccessStatus() : probeFullDiskAccessFallback(home);
      return { id, status, openedSettings: opened.opened };
    }

    if (id === 'localNetwork') {
      const opened = await openSettings('localNetwork');
      const status = await localNetProbe.probe({ fresh: true });
      return { id, status, openedSettings: opened.opened };
    }

    if (id === 'loginItems') {
      const opened = await openSettings('loginItems');
      return { id, status: 'not-determined', openedSettings: opened.opened };
    }

    if (id === 'screenRecording') {
      if (addon) {
        addon.requestScreenRecordingAccess();
      }
      const opened = await openSettings('screen');
      const status = addon
        ? addon.getScreenRecordingStatus()
        : (deps.probeMacPermissions?.().screenRecording ?? 'denied');
      return { id, status, openedSettings: opened.opened };
    }

    if (id === 'accessibility') {
      if (addon) {
        const granted = addon.promptAccessibilityAccess();
        if (granted) return { id, status: 'granted' };
      }
      const opened = await openSettings('accessibility');
      const status = addon ? addon.getAccessibilityStatus() : (deps.probeMacPermissions?.().accessibility ?? 'denied');
      return { id, status, openedSettings: opened.opened };
    }

    // Apple Apps: unify EventKit/Contacts + Apple Events Automation transparently.
    const appleTarget = APPLE_APP_TARGETS.find((spec) => spec.permissionId === id);
    if (appleTarget) {
      if (!addon) {
        const opened = await openSettings(appleTarget.settingsArea);
        return { id, status: 'not-checked', openedSettings: opened.opened };
      }

      let primaryStatus: SystemPermissionStatus = 'granted';
      if (id === 'calendar' || id === 'reminders') {
        const cur = addon.getEventStoreStatus(id);
        if (cur === 'not-determined') {
          primaryStatus = await addon.requestEventStoreAccess(id);
        } else {
          primaryStatus = cur;
        }
      } else if (id === 'contacts') {
        const cur = addon.getContactsStatus();
        if (cur === 'not-determined') {
          primaryStatus = await addon.requestContactsAccess();
        } else {
          primaryStatus = cur;
        }
      }

      const aeStatus = await addon.requestAutomationAccess(appleTarget.bundleId);
      const combined =
        id === 'calendar' || id === 'reminders' || id === 'contacts'
          ? combineDualPathStatus(primaryStatus, aeStatus)
          : aeStatus;

      if (combined === 'denied') {
        const area: SystemPermissionSettingsArea = aeStatus === 'denied' ? 'automation' : appleTarget.settingsArea;
        const opened = await openSettings(area);
        return { id, status: 'denied', openedSettings: opened.opened };
      }
      return { id, status: combined };
    }

    return { id, status: 'unsupported' };
  }

  /**
   * Silent non-prompting probe used by the runtime pre-flight TCC guard before
   * invoking Apple Apps MCP tools or `osascript` shell commands.
   */
  function probeForPreflight(params: {
    permissionId: SystemPermissionId;
    targetBundleId?: string;
  }): SystemPermissionStatus {
    if (platform !== 'darwin') return 'unsupported';
    const addon = getAddon();
    if (params.permissionId === 'fullDiskAccess') {
      return addon ? addon.getFullDiskAccessStatus() : probeFullDiskAccessFallback(home);
    }
    if (
      params.permissionId === 'folderDesktop' ||
      params.permissionId === 'folderDocuments' ||
      params.permissionId === 'folderDownloads'
    ) {
      // Never trigger an unexpected folder modal during silent pre-flight.
      return folderStatusCache.get(params.permissionId) ?? 'not-checked';
    }
    if (!addon) return 'not-checked';

    const aeStatus = params.targetBundleId ? addon.getAutomationStatus(params.targetBundleId) : undefined;
    if (params.permissionId === 'calendar' || params.permissionId === 'reminders') {
      const ekStatus = addon.getEventStoreStatus(params.permissionId);
      if (ekStatus === 'denied' || aeStatus === 'denied') return 'denied';
      if (aeStatus === 'not-determined' || ekStatus === 'not-determined') return 'not-determined';
      if (aeStatus === 'granted' && ekStatus === 'granted') return 'granted';
      return aeStatus ?? ekStatus;
    }
    if (params.permissionId === 'contacts') {
      const cnStatus = addon.getContactsStatus();
      if (cnStatus === 'denied' || aeStatus === 'denied') return 'denied';
      if (aeStatus === 'not-determined' || cnStatus === 'not-determined') return 'not-determined';
      return aeStatus ?? cnStatus;
    }
    return aeStatus ?? 'not-checked';
  }

  function markFolderStatusObserved(id: ProtectedFolderId, status: SystemPermissionStatus): void {
    folderStatusCache.set(id, status);
  }

  return {
    getSnapshot,
    requestPermission,
    openSettings,
    revealAppInFinder,
    probeForPreflight,
    markFolderStatusObserved,
  };
}

export type SystemPermissionsService = ReturnType<typeof createSystemPermissionsService>;
