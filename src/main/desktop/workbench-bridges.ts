import { app, BrowserWindow, globalShortcut, safeStorage, type WebContents } from 'electron';
import type { HostResponse, Store } from '../../shared/host';
import type { OverlayActionableItem, OverlayActiveRunSummary } from '../../shared/overlay';
import type { DesktopBehavior, ShortcutOverrides } from '../../shared/settings-places';
import { STORE_TABLES } from '../../shared/store-tables';
import { createDesktopPtyManager } from './agent-terminals';
import { GlobalShortcutManager } from './global-shortcuts';
import { OverlayWindowsController, type OverlayStatusSource } from './overlay-windows';
import { detectPlatformCapabilities } from './platform-capabilities';

export interface DesktopWorkbenchBridgesDeps {
  getHost: () =>
    | {
        store: Store;
        invoke: (action: string, input?: Record<string, unknown>) => Promise<HostResponse>;
        getBehavior: () => DesktopBehavior;
        getShortcuts?: () => ShortcutOverrides;
        getTrayStatus: () => {
          activeRunCount: number;
          activeRunSummaries?: OverlayActiveRunSummary[];
          actionableItems?: OverlayActionableItem[];
        };
        setBrowserDockHostWindow?: (win: BrowserWindow | null) => void;
        closeBrowserDock?: () => void;
      }
    | undefined;
  getHostRouter?: () => { invoke: (action: string, input?: unknown) => Promise<HostResponse> } | undefined;
  getRemoteClients: () =>
    | {
        activeHostId: string;
        getPublicState?: () => { hosts: Array<{ hostId: string; name?: string }> };
      }
    | undefined;
  getWindows: () => Set<BrowserWindow>;
  getMainWindow: () => BrowserWindow | null;
  openNewWindow: (route?: string) => void;
  focusMainRoute: (route?: string) => void;
  sanitizeRoute: (raw: unknown) => string | undefined;
  rendererFile: string;
  devServerUrl?: string;
  preloadPath: string;
  isQuitting: () => boolean;
}

/**
 * Coordinates main-window Browser Dock host binding, window controls, global
 * shortcuts, Top Status Island / Mini Dock overlays, and interactive user PTY
 * IPC (`pty.*`, `shortcuts.*`, `overlay.*`) while keeping `src/main/index.ts` focused.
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

  function readOverlayStatus(): OverlayStatusSource {
    const host = deps.getHost();
    const activeHostId = deps.getRemoteClients()?.activeHostId ?? 'local';
    const remoteEntry =
      activeHostId !== 'local'
        ? deps
            .getRemoteClients()
            ?.getPublicState?.()
            .hosts.find((h) => h.hostId === activeHostId)
        : undefined;
    const statusIslandEnabled = host?.getBehavior().statusIslandEnabled !== false;
    if (!host) {
      return {
        statusIslandEnabled,
        activeHostId,
        ...(remoteEntry?.name ? { activeHostName: remoteEntry.name } : {}),
        activeRunCount: 0,
        activeRunSummaries: [],
        actionableItems: [],
      };
    }
    const trayStatus = host.getTrayStatus();
    return {
      statusIslandEnabled,
      activeHostId,
      ...(remoteEntry?.name ? { activeHostName: remoteEntry.name } : {}),
      activeRunCount: trayStatus.activeRunCount,
      activeRunSummaries: trayStatus.activeRunSummaries ?? [],
      actionableItems: trayStatus.actionableItems ?? [],
    };
  }

  const overlayController = new OverlayWindowsController({
    rendererFile: deps.rendererFile,
    devServerUrl: deps.devServerUrl,
    preloadPath: deps.preloadPath,
    readStatus: readOverlayStatus,
    invokeActiveHost: async (action, input) => {
      const router = deps.getHostRouter?.();
      if (router) return router.invoke(action, input);
      const host = deps.getHost();
      if (!host) return { ok: false, error: { code: 'STORAGE_UNAVAILABLE' } };
      return host.invoke(action, input);
    },
    focusMainWindow: (route) => deps.focusMainRoute(route),
    hasFocusedPrimaryWindow: () => [...deps.getWindows()].some((w) => !w.isDestroyed() && w.isFocused()),
    sanitizeRoute: deps.sanitizeRoute,
    isQuitting: deps.isQuitting,
  });

  const globalShortcuts = new GlobalShortcutManager({
    globalShortcut,
    onTrigger: (id) => {
      if (id === 'summonQuickDock') {
        overlayController.toggleMiniDock();
      } else if (id === 'toggleStatusIsland') {
        overlayController.toggleStatusIsland();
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
    onAllPrimaryWindowsClosed() {
      if (deps.getWindows().size > 0) return;
      const keepInBackground = deps.getHost()?.getBehavior().keepRunningInBackground ?? false;
      if (!keepInBackground) {
        overlayController.dispose();
        app.quit();
      }
    },
    startOverlays() {
      const shortcuts = deps.getHost()?.getShortcuts?.() ?? {};
      globalShortcuts.reconcile(shortcuts);
      overlayController.syncStatus();
    },
    onShortcutsChange(shortcuts: ShortcutOverrides) {
      globalShortcuts.reconcile(shortcuts);
    },
    onStatusIslandChange(enabled: boolean) {
      overlayController.setStatusIslandEnabled(enabled);
    },
    syncOverlayStatus() {
      overlayController.syncStatus();
    },
    isAuxiliaryWebContents(contents: WebContents): boolean {
      return overlayController.isAuxiliaryWebContents(contents);
    },
    broadcastToAuxiliaryWindows(payload: Record<string, unknown>) {
      overlayController.broadcastAppearanceOrLanguage(payload);
    },
    onHostContextChanged() {
      const activeHostId = deps.getRemoteClients()?.activeHostId ?? 'local';
      if (activeHostId !== 'local') {
        deps.getHost()?.closeBrowserDock?.();
      }
      overlayController.syncStatus();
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
      if (action === 'shortcuts.setRecording') {
        const active = Boolean(input && typeof input === 'object' && (input as { active?: unknown }).active);
        const status = globalShortcuts.setRecording(active, sender);
        return { ok: true, value: status };
      }
      if (action === 'shortcuts.getGlobalStatus') {
        return { ok: true, value: globalShortcuts.getStatus() };
      }
      if (typeof action === 'string' && action.startsWith('overlay.')) {
        return overlayController.handleIpcAction(action, input);
      }
      if (typeof action !== 'string' || !action.startsWith('pty.')) return undefined;
      const activeHostId = deps.getRemoteClients()?.activeHostId ?? 'local';
      if (activeHostId !== 'local') {
        return { ok: false, error: { code: 'REMOTE_HOST_ACTION_LOCAL_ONLY', details: { action } } };
      }
      return ptyManager.handleIpcAction(action, input, resolveBotWorkspaceCwd);
    },
    dispose() {
      globalShortcuts.dispose();
      overlayController.dispose();
      ptyManager.closeAll();
    },
  };
}
