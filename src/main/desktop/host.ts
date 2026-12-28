import { execFileSync } from 'node:child_process';
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  powerMonitor,
  powerSaveBlocker,
  screen,
  shell,
  systemPreferences,
} from 'electron';
import type { HostChangeDetail } from '../../shared/host';
import { createCoreHost, type CoreHostAdapters, type CoreHostPlatformHooks } from '../core/host';
import type { MacPermissionsSnapshot } from '../integrations/computer-use';
import { parseMacSecureInputFromIoreg } from '../integrations/cua-safety';
import { fetchRuntimeAsset } from '../models/runtimes/electron-download';
import { electronSecretBackend } from './secrets';
import { createElectronSettingsPlatformHooks } from './settings';

function probeMacPermissions(): MacPermissionsSnapshot {
  if (process.platform !== 'darwin') {
    return { screenRecording: 'unsupported', accessibility: 'unsupported' };
  }
  let screenRecording: MacPermissionsSnapshot['screenRecording'] = 'not-determined';
  try {
    const status = systemPreferences.getMediaAccessStatus('screen');
    if (status === 'granted') screenRecording = 'granted';
    else if (status === 'denied' || status === 'restricted') screenRecording = 'denied';
  } catch {
    // Keep not-determined on unsupported OS calls.
  }
  let accessibility: MacPermissionsSnapshot['accessibility'] = 'denied';
  try {
    accessibility = systemPreferences.isTrustedAccessibilityClient(false) ? 'granted' : 'denied';
  } catch {
    // Keep denied if Electron probe fails.
  }
  return { screenRecording, accessibility };
}

let cachedSecureInput = { checkedAt: 0, active: false };
const SECURE_INPUT_CACHE_MS = 500;
let screenLocked = false;
let screenLockMonitorBound = false;

function ensureScreenLockMonitor(): void {
  if (screenLockMonitorBound) return;
  screenLockMonitorBound = true;
  try {
    powerMonitor.on('lock-screen', () => {
      screenLocked = true;
    });
    powerMonitor.on('unlock-screen', () => {
      screenLocked = false;
    });
  } catch {
    // Ignore when powerMonitor is unavailable in non-GUI tests.
  }
}

function isMacSecureInputActive(): boolean {
  if (process.platform !== 'darwin') return false;
  const now = Date.now();
  if (now - cachedSecureInput.checkedAt < SECURE_INPUT_CACHE_MS) {
    return cachedSecureInput.active;
  }
  try {
    // `kCGSSessionSecureInputPID` lives in `IOConsoleUsers` on the IORegistry root (`-d 1`), not under `IOHIDSystem`.
    const out = execFileSync('/usr/sbin/ioreg', ['-l', '-w', '0', '-d', '1'], {
      encoding: 'utf8',
      timeout: 400,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const active = parseMacSecureInputFromIoreg(out);
    cachedSecureInput = { checkedAt: now, active };
    return active;
  } catch {
    cachedSecureInput = { checkedAt: now, active: false };
    return false;
  }
}

function createElectronPlatformHooks(
  options: {
    getNotificationIconPath?: () => string | undefined;
    isAppLocked?: () => boolean;
    getLanguage?: () => 'en' | 'zh-CN';
  } = {},
): CoreHostPlatformHooks {
  ensureScreenLockMonitor();

  return {
    secretBackend: electronSecretBackend,
    fetchRuntimeAsset,
    powerBlocker: powerSaveBlocker,
    settingsHooks: createElectronSettingsPlatformHooks({
      getNotificationIconPath: options.getNotificationIconPath,
      isAppLocked: options.isAppLocked,
      getLanguage: options.getLanguage,
    }),
    openExternalUrl: async (url) => {
      await shell.openExternal(url);
    },
    openPath: async (targetPath) => {
      const err = await shell.openPath(targetPath);
      return !err;
    },
    showItemInFolder: (targetPath) => {
      shell.showItemInFolder(targetPath);
    },
    previewFile: (targetPath, displayName) => {
      if (process.platform !== 'darwin') return false;
      const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
      if (!win || win.isDestroyed()) return false;
      win.previewFile(targetPath, displayName);
      return true;
    },
    trashItem: async (targetPath) => {
      await shell.trashItem(targetPath);
    },
    copyToClipboard: (text) => {
      clipboard.writeText(text);
      return true;
    },
    setBadgeCount: (count) => {
      try {
        app.setBadgeCount(Math.max(0, Math.floor(count)));
      } catch {
        // Ignore badge errors on platforms without badge support.
      }
    },
    showOpenDialog: async ({ kind, multiSelections, filters }) => {
      const properties: Array<'openFile' | 'openDirectory' | 'multiSelections'> = [
        kind === 'directory' ? 'openDirectory' : 'openFile',
        ...(multiSelections ? (['multiSelections'] as const) : []),
      ];
      const result = await dialog.showOpenDialog({
        properties,
        ...(filters ? { filters } : {}),
      });
      return result.canceled ? undefined : result.filePaths;
    },
    showSaveDialog: async ({ defaultPath, filters }) => {
      const result = await dialog.showSaveDialog({
        defaultPath,
        ...(filters ? { filters } : {}),
      });
      return result.canceled ? undefined : result.filePath;
    },
    probeMacPermissions,
    probeMicPermission: () => {
      if (process.platform !== 'darwin') return 'unsupported';
      try {
        const status = systemPreferences.getMediaAccessStatus('microphone');
        if (status === 'granted') return 'granted';
        if (status === 'denied' || status === 'restricted') return 'denied';
        return 'not-determined';
      } catch {
        return 'unsupported';
      }
    },
    requestMicPermission: async () => {
      if (process.platform !== 'darwin') return 'unsupported';
      try {
        const ok = await systemPreferences.askForMediaAccess('microphone');
        return ok ? 'granted' : 'denied';
      } catch {
        return 'denied';
      }
    },
    notifyMacAttention: () => {
      if (process.platform !== 'darwin') return;
      try {
        app.dock?.bounce('informational');
      } catch {
        // Ignore dock bounce errors in headless or unsupported test runs.
      }
    },
    computerSafety: {
      acquireDisplayWakeLock: () => powerSaveBlocker.start('prevent-display-sleep'),
      releaseDisplayWakeLock: (id) => {
        if (powerSaveBlocker.isStarted(id)) powerSaveBlocker.stop(id);
      },
      getCursorPoint: () => {
        try {
          return screen.getCursorScreenPoint();
        } catch {
          return undefined;
        }
      },
      isScreenLocked: () => {
        if (screenLocked) return true;
        try {
          return powerMonitor.getSystemIdleState(1) === 'locked';
        } catch {
          return false;
        }
      },
      isSecureInputEnabled: isMacSecureInputActive,
    },
  };
}

export type DesktopHostAdapters = Omit<CoreHostAdapters, 'platform'> & {
  platform?: Partial<CoreHostPlatformHooks>;
  getNotificationIconPath?: () => string | undefined;
  isAppLocked?: () => boolean;
  getLanguage?: () => 'en' | 'zh-CN';
};

export function createDesktopHost(
  root: string,
  adapters: DesktopHostAdapters,
  onChange: (detail?: HostChangeDetail) => void,
  navigate: (path: string) => void,
) {
  const { getNotificationIconPath, isAppLocked, getLanguage, ...coreAdapters } = adapters;
  const electronPlatform = createElectronPlatformHooks({ getNotificationIconPath, isAppLocked, getLanguage });
  return createCoreHost(
    root,
    {
      ...coreAdapters,
      autoSyncModelCatalog: true,
      platform: {
        ...electronPlatform,
        ...(adapters.platform ?? {}),
      },
    },
    onChange,
    navigate,
  );
}
