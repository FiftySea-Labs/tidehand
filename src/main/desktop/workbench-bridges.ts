import { BrowserWindow, safeStorage } from 'electron';
import type { HostResponse, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createDesktopPtyManager } from './agent-terminals';
import { detectPlatformCapabilities } from './platform-capabilities';

export interface DesktopWorkbenchBridgesDeps {
  getHost: () =>
    | {
        store: Store;
        setBrowserDockHostWindow?: (win: BrowserWindow | null) => void;
        closeBrowserDock?: () => void;
      }
    | undefined;
  getRemoteClients: () => { activeHostId: string } | undefined;
  getWindows: () => Set<BrowserWindow>;
  getMainWindow: () => BrowserWindow | null;
  openNewWindow: (route?: string) => void;
  sanitizeRoute: (raw: unknown) => string | undefined;
}

/**
 * Coordinates main-window Browser Dock host binding, window controls, and
 * interactive user PTY IPC (`pty.*` + `tidehand:pty-data`) while keeping
 * `src/main/index.ts` focused.
 */
export function createDesktopWorkbenchBridges(deps: DesktopWorkbenchBridgesDeps) {
  const ptyManager = createDesktopPtyManager({
    onPushEvent: (event) => {
      for (const win of deps.getWindows()) {
        const contents = win.isDestroyed() ? undefined : win.webContents;
        if (!contents || contents.isDestroyed() || contents.isLoadingMainFrame()) continue;
        contents.send('tidehand:pty-data', event);
      }
    },
  });

  function resolveBotWorkspaceCwd(botId: string): string | undefined {
    const store = deps.getHost()?.store;
    if (!store || !botId) return undefined;
    const bot = store.get(STORE_TABLES.bots, botId) as { id: string; workspacePath?: string } | undefined;
    return typeof bot?.workspacePath === 'string' && bot.workspacePath.trim() ? bot.workspacePath.trim() : undefined;
  }

  return {
    syncDockHostWindow(win: BrowserWindow | null) {
      deps.getHost()?.setBrowserDockHostWindow?.(win);
    },
    onHostContextChanged() {
      const activeHostId = deps.getRemoteClients()?.activeHostId ?? 'local';
      if (activeHostId !== 'local') {
        deps.getHost()?.closeBrowserDock?.();
      }
    },
    async tryInvokeAction(
      sender: Electron.WebContents,
      action: unknown,
      input: unknown,
    ): Promise<HostResponse | undefined> {
      if (action === 'window.openNew') {
        const route = input && typeof input === 'object' ? (input as { route?: unknown }).route : undefined;
        deps.openNewWindow(deps.sanitizeRoute(route));
        return { ok: true, value: { ok: true, windowCount: deps.getWindows().size } };
      }
      if (action === 'window.control') {
        const win = BrowserWindow.fromWebContents(sender) ?? deps.getMainWindow();
        if (!win || win.isDestroyed()) return { ok: false, error: { code: 'WINDOW_UNAVAILABLE' } };
        const op = input && typeof input === 'object' ? (input as { op?: unknown }).op : undefined;
        if (op === 'minimize') win.minimize();
        else if (op === 'toggleMaximize') {
          if (win.isMaximized()) win.unmaximize();
          else win.maximize();
        } else if (op === 'close') win.close();
        return { ok: true, value: { maximized: !win.isDestroyed() && win.isMaximized() } };
      }
      if (action === 'desktop.platformCapabilities') {
        return {
          ok: true,
          value: detectPlatformCapabilities({ safeStorageAvailable: safeStorage.isEncryptionAvailable() }),
        };
      }
      if (typeof action !== 'string' || !action.startsWith('pty.')) return undefined;
      const activeHostId = deps.getRemoteClients()?.activeHostId ?? 'local';
      if (activeHostId !== 'local') {
        return { ok: false, error: { code: 'REMOTE_HOST_ACTION_LOCAL_ONLY', details: { action } } };
      }
      return ptyManager.handleIpcAction(action, input, resolveBotWorkspaceCwd);
    },
    dispose() {
      ptyManager.closeAll();
    },
  };
}
