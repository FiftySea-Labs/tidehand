import { join } from 'node:path';
import { createDesktopTray, type DesktopTray } from './tray';

export interface DeferredStartupTask {
  readonly label: string;
  readonly run: () => void;
}

export interface DeferredStartupHandle {
  cancel: () => void;
}

/**
 * Resolves candidate tray icon paths in priority order for the current platform.
 */
export function resolveDesktopTrayIconPaths(options: {
  platform: NodeJS.Platform;
  resourcesPath: string;
  mainDir: string;
  cwd: string;
}): string[] {
  const trayFile = options.platform === 'darwin' ? 'trayTemplate.png' : 'tray.png';
  return [
    join(options.resourcesPath, 'tray', trayFile),
    join(options.mainDir, '..', '..', 'build', 'icons', 'tray', trayFile),
    join(options.cwd, 'build', 'icons', 'tray', trayFile),
    join(options.resourcesPath, 'tidehand.png'),
    join(options.mainDir, '..', '..', 'public', 'tidehand.png'),
  ];
}

/**
 * Instantiates the OS tray controller with lock-aware callbacks for main-process startup.
 */
export function createManagedDesktopTray(options: {
  platform: NodeJS.Platform;
  resourcesPath: string;
  mainDir: string;
  cwd: string;
  isAppLocked: () => boolean;
  ensureAndFocusMainWindow: () => void;
  openPath: (path: string) => void;
  toggleSchedules: () => void;
  checkForUpdates: () => void;
  installUpdate?: () => void;
  quit: () => void;
}): DesktopTray {
  return createDesktopTray({
    iconPaths: resolveDesktopTrayIconPaths(options),
    onOpen: () => options.openPath('home'),
    onToggleSchedules: () => {
      if (options.isAppLocked()) {
        options.ensureAndFocusMainWindow();
        return;
      }
      options.toggleSchedules();
    },
    onCheckUpdates: () => {
      if (options.isAppLocked()) {
        options.ensureAndFocusMainWindow();
        return;
      }
      options.openPath('settings/updates');
      options.checkForUpdates();
    },
    onInstallUpdate: options.installUpdate
      ? () => {
          if (options.isAppLocked()) {
            options.ensureAndFocusMainWindow();
            return;
          }
          options.installUpdate?.();
        }
      : undefined,
    onQuit: options.quit,
  });
}

/**
 * Schedules non-window-blocking startup tasks on `setImmediate` with per-task error
 * isolation so a single failure never aborts remaining background subsystems, and
 * returns a `cancel()` handle that invokes `clearImmediate` during early shutdown.
 */
export function scheduleDeferredStartup(
  tasks: readonly DeferredStartupTask[],
  options: {
    isQuitting: () => boolean;
    onError: (label: string, error: unknown) => void;
  },
): DeferredStartupHandle {
  let handle: ReturnType<typeof setImmediate> | undefined = setImmediate(() => {
    handle = undefined;
    if (options.isQuitting()) return;
    for (const task of tasks) {
      if (options.isQuitting()) return;
      try {
        task.run();
      } catch (error) {
        options.onError(task.label, error);
      }
    }
  });

  return {
    cancel() {
      if (handle) {
        clearImmediate(handle);
        handle = undefined;
      }
    },
  };
}
