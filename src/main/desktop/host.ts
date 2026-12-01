import { clipboard, dialog, powerSaveBlocker, screen, shell, systemPreferences } from 'electron';
import type { HostChangeDetail } from '../../shared/host';
import {
  createCoreHost,
  type CoreHostAdapters,
  type CoreHostPlatformHooks,
} from '../core/host';
import type { MacPermissionsSnapshot } from '../integrations/computer-use';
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

function createElectronPlatformHooks(): CoreHostPlatformHooks {
  return {
    secretBackend: electronSecretBackend,
    fetchRuntimeAsset,
    powerBlocker: powerSaveBlocker,
    settingsHooks: createElectronSettingsPlatformHooks(),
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
    copyToClipboard: (text) => {
      clipboard.writeText(text);
      return true;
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
    },
  };
}

export type DesktopHostAdapters = Omit<CoreHostAdapters, 'platform'> & {
  platform?: Partial<CoreHostPlatformHooks>;
};

export function createDesktopHost(
  root: string,
  adapters: DesktopHostAdapters,
  onChange: (detail?: HostChangeDetail) => void,
  navigate: (path: string) => void,
) {
  const electronPlatform = createElectronPlatformHooks();
  return createCoreHost(
    root,
    {
      ...adapters,
      platform: {
        ...electronPlatform,
        ...(adapters.platform ?? {}),
      },
    },
    onChange,
    navigate,
  );
}
