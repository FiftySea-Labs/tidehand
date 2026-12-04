import { Notification, shell } from 'electron';
import type { Store } from '../../shared/host';
import {
  ALLOWED_SHORTCUT_IDS,
  createCoreSettings,
  DEFAULT_DESKTOP_BEHAVIOR,
  DEFAULT_DESKTOP_NOTIFICATIONS,
  type CoreSettingsHooks,
  type DesktopBehavior,
  type DesktopLanguage,
  type DesktopNotificationPreferences,
  type NotificationPlatformAdapter,
  type ShortcutOverrides,
  type SidebarPin,
} from '../core/settings';

export {
  ALLOWED_SHORTCUT_IDS,
  DEFAULT_DESKTOP_BEHAVIOR,
  DEFAULT_DESKTOP_NOTIFICATIONS,
  type DesktopBehavior,
  type DesktopLanguage,
  type DesktopNotificationPreferences,
  type ShortcutOverrides,
  type SidebarPin,
};

export type DesktopSettingsHooks = Omit<CoreSettingsHooks, 'revealData' | 'openLoginItemsSettings' | 'notify'>;

export interface ElectronSettingsPlatformHooksOptions {
  /** Resolves the active desktop App Icon PNG path for non-macOS notifications. */
  getNotificationIconPath?: () => string | undefined;
}

export function createElectronSettingsPlatformHooks(
  hookOptions: ElectronSettingsPlatformHooksOptions = {},
): Pick<CoreSettingsHooks, 'revealData' | 'openLoginItemsSettings' | 'notify'> {
  const notify: NotificationPlatformAdapter = {
    isSupported: () => Notification.isSupported(),
    show: (options) => {
      // On macOS, `NotificationOptions.icon` renders as a right-side content thumbnail rather
      // than the left-side app badge, so only pass custom icon paths on Windows/Linux.
      const iconPath = process.platform !== 'darwin' ? hookOptions.getNotificationIconPath?.() : undefined;
      const notification = new Notification({
        title: options.title,
        body: options.body,
        silent: options.silent,
        ...(iconPath ? { icon: iconPath } : {}),
      });
      notification.once('show', options.onShow);
      notification.once('failed', options.onFailed);
      notification.once('close', options.onClose);
      notification.once('click', options.onClick);
      notification.show();
      return () => {
        notification.removeAllListeners();
        notification.close();
      };
    },
  };
  return {
    revealData: (targetPath) => {
      shell.showItemInFolder(targetPath);
    },
    openLoginItemsSettings: async () => {
      if (process.platform === 'darwin') {
        await shell.openExternal('x-apple.systempreferences:com.apple.LoginItems-Settings.extension');
      }
    },
    notify,
  };
}

export function createSettings(
  root: string,
  store: Store,
  isRunning: () => boolean,
  navigate: (path: string) => void,
  hooks: DesktopSettingsHooks = {},
) {
  return createCoreSettings(root, store, isRunning, navigate, {
    ...hooks,
    ...createElectronSettingsPlatformHooks(),
  });
}
