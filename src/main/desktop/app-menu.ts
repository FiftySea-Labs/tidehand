import { BrowserWindow, Menu, shell } from 'electron';
import { join } from 'node:path';
import { translateForMain } from '@tidehand/i18n/main';

export interface DesktopAppMenuDeps {
  language: 'en' | 'zh-CN';
  userDataDir: string;
  isAppLocked: () => boolean;
  canLockApp: () => boolean;
  lockAppNow: () => void;
  openPath: (path: string) => void;
  createWindow: () => void;
  getMainWindow: () => BrowserWindow | null;
  checkForUpdates: () => Promise<unknown> | void;
  openLogsDir: () => Promise<boolean> | undefined;
  exportDiagnostics: () => Promise<unknown> | undefined;
  onWarn: (message: string, meta?: Record<string, unknown>) => void;
  onError: (message: string, meta?: Record<string, unknown>) => void;
}

/**
 * Builds the native desktop application menu, gating DevTools and navigation
 * appropriately when Desktop Whole-App Lock is active and exposing the
 * `CmdOrCtrl+Alt+L` Lock TideHand shortcut.
 */
export function buildDesktopApplicationMenu(deps: DesktopAppMenuDeps): Menu {
  const t = translateForMain(deps.language);
  return Menu.buildFromTemplate([
    {
      label: t('main.menu.app'),
      submenu: [
        {
          label: t('main.menu.lockApp'),
          accelerator: 'CmdOrCtrl+Alt+L',
          click: () => {
            if (!deps.isAppLocked() && deps.canLockApp()) {
              deps.lockAppNow();
            }
          },
        },
        {
          label: t('main.menu.checkUpdates'),
          click: () => {
            if (deps.isAppLocked()) {
              void deps.checkForUpdates();
              return;
            }
            deps.openPath('settings/updates');
            void deps.checkForUpdates();
          },
        },
        { type: 'separator' },
        { label: t('main.menu.quit'), role: 'quit' },
      ],
    },
    {
      label: t('main.menu.edit'),
      submenu: [
        { label: t('main.menu.undo'), role: 'undo' },
        { label: t('main.menu.redo'), role: 'redo' },
        { type: 'separator' },
        { label: t('main.menu.cut'), role: 'cut' },
        { label: t('main.menu.copy'), role: 'copy' },
        { label: t('main.menu.paste'), role: 'paste' },
        { label: t('main.menu.selectAll'), role: 'selectAll' },
      ],
    },
    {
      label: t('main.menu.window'),
      submenu: [
        {
          label: t('main.menu.newWindow'),
          accelerator: 'CmdOrCtrl+Shift+N',
          click: () => {
            if (deps.isAppLocked()) return;
            deps.createWindow();
          },
        },
        { type: 'separator' },
        { label: t('main.menu.minimize'), role: 'minimize' },
        { label: t('main.menu.closeWindow'), role: 'close' },
      ],
    },
    {
      label: t('main.menu.help'),
      submenu: [
        {
          label: t('main.menu.checkUpdates'),
          click: () => {
            if (deps.isAppLocked()) {
              void deps.checkForUpdates();
              return;
            }
            deps.openPath('settings/updates');
            void deps.checkForUpdates();
          },
        },
        { type: 'separator' },
        {
          label: t('main.menu.openLogsFolder'),
          click: () => {
            if (deps.isAppLocked()) return;
            void (async () => {
              const opened = await deps.openLogsDir();
              const target = opened !== undefined ? opened : !(await shell.openPath(join(deps.userDataDir, 'logs')));
              if (!target) deps.onWarn('Could not open logs folder from menu');
            })();
          },
        },
        {
          label: t('main.menu.exportDiagnostics'),
          click: () => {
            if (deps.isAppLocked()) return;
            void deps.exportDiagnostics()?.catch((error) => {
              deps.onError('Menu diagnostic export failed', { error });
            });
          },
        },
        {
          label: t('main.menu.diagnosticsAndLogs'),
          click: () => deps.openPath('settings/diagnostics'),
        },
        { type: 'separator' },
        {
          label: t('main.menu.toggleDevTools'),
          accelerator: process.platform === 'darwin' ? 'Alt+Command+I' : 'Ctrl+Shift+I',
          click: () => {
            if (deps.isAppLocked()) return;
            const target = BrowserWindow.getFocusedWindow() ?? deps.getMainWindow();
            if (!target || target.isDestroyed()) return;
            target.webContents.toggleDevTools();
          },
        },
      ],
    },
  ]);
}
