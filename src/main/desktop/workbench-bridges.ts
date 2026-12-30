import { randomUUID } from 'node:crypto';
import {
  app,
  BrowserWindow,
  globalShortcut,
  powerMonitor,
  safeStorage,
  systemPreferences,
  type WebContents,
} from 'electron';
import { translateForMain } from '@tidehand/i18n/main';
import type { AppLockState } from '../../shared/app-lock';
import type { HostResponse, Store } from '../../shared/host';
import type { OverlayActionableItem, OverlayActiveRunSummary } from '../../shared/overlay';
import { parseProjectWindowRoute } from '../../shared/project-window';
import type { DesktopBehavior, ShortcutOverrides } from '../../shared/settings-places';
import { STORE_TABLES } from '../../shared/store-tables';
import { createOverlayHostBridge } from '../core/overlay-status';
import {
  canEvaluateMacosSystemAuth,
  evaluateMacosSystemAuth,
} from '../platform/system-permissions/macos-native-bridge';
import { createDesktopPtyManager } from './agent-terminals';
import { createDesktopAppLock } from './app-lock';
import { GlobalShortcutManager } from './global-shortcuts';
import { OverlayWindowsController } from './overlay-windows';
import { detectPlatformCapabilities } from './platform-capabilities';
import { createScreenAskController } from './screen-ask';

const OVERLAY_RELEVANT_SCOPES = new Set([
  'runs',
  'runs:step',
  'schedules',
  'settings',
  'connections',
  'attention_requests',
]);
const OVERLAY_URGENT_SCOPES = new Set(['runs', 'settings', 'connections', 'attention_requests']);
const REMOTE_RUNTIME_STEP_EVENTS = new Set(['run.step', 'run.stepNote', 'run.dagSteps']);

export function sanitizeWindowRoute(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().replace(/^#\/?/, '').replace(/^\/+/, '');
  if (parseProjectWindowRoute(cleaned)) return cleaned;
  if (!cleaned || cleaned.length > 160 || cleaned.includes('..')) return undefined;
  return /^[a-zA-Z0-9/_.:-]+$/.test(cleaned) ? cleaned : undefined;
}

export interface DesktopWorkbenchBridgesDeps {
  getHost: () =>
    | {
        store: Store;
        invoke: (action: string, input?: Record<string, unknown>) => Promise<HostResponse>;
        getLanguage?: () => string;
        getBehavior: () => DesktopBehavior;
        getShortcuts?: () => ShortcutOverrides;
        getOverlayStatus?: (settledRunIds?: readonly string[]) => {
          activeRunCount: number;
          activeRunSummaries: OverlayActiveRunSummary[];
          actionableItems: OverlayActionableItem[];
        };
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
  userDataDir: string;
  getLanguage?: () => 'en' | 'zh-CN';
  onAppLockStateChange?: (state: AppLockState) => void;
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
  let isAppLockedRef: () => boolean = () => false;
  const ptyManager = createDesktopPtyManager({
    onPushEvent: (event) => {
      if (isAppLockedRef()) return;
      for (const win of deps.getWindows()) {
        const contents = win.isDestroyed() ? undefined : win.webContents;
        if (!contents || contents.isDestroyed() || contents.isLoadingMainFrame()) continue;
        contents.send('tidehand:pty-data', event);
      }
    },
  });

  let overlayControllerRef: OverlayWindowsController | undefined;
  const overlayHostBridge = createOverlayHostBridge({
    getHost: deps.getHost,
    getHostRouter: deps.getHostRouter,
    getRemoteClients: deps.getRemoteClients,
    onRemoteProjectionUpdated: () => overlayControllerRef?.syncStatus(),
  });

  const overlayController = new OverlayWindowsController({
    rendererFile: deps.rendererFile,
    devServerUrl: deps.devServerUrl,
    preloadPath: deps.preloadPath,
    readStatus: overlayHostBridge.readStatus,
    resolveLiveAttentionItem: overlayHostBridge.resolveLiveAttentionItem,
    invokeActiveHost: async (action, input) => {
      const router = deps.getHostRouter?.();
      if (router) return router.invoke(action, input);
      const host = deps.getHost();
      if (!host) return { ok: false, error: { code: 'STORAGE_UNAVAILABLE' } };
      return host.invoke(action, input);
    },
    invokeForHost: overlayHostBridge.invokeForHost,
    focusMainWindow: (route) => deps.focusMainRoute(route),
    hasFocusedPrimaryWindow: () => [...deps.getWindows()].some((w) => !w.isDestroyed() && w.isFocused()),
    getFocusedPrimaryWindowWebContentsId: () => {
      for (const w of deps.getWindows()) {
        if (!w.isDestroyed() && w.isFocused()) return w.webContents.id;
      }
      return undefined;
    },
    hasVisiblePrimaryWindow: () => [...deps.getWindows()].some((w) => !w.isDestroyed() && w.isVisible()),
    sanitizeRoute: deps.sanitizeRoute,
    isQuitting: deps.isQuitting,
  });
  overlayControllerRef = overlayController;

  const probeTouchIdAvailable = (): boolean => {
    if (process.platform !== 'darwin') return false;
    try {
      return systemPreferences.canPromptTouchID();
    } catch {
      return false;
    }
  };

  const applyWindowLockProtection = (win: BrowserWindow, locked: boolean) => {
    if (win.isDestroyed()) return;
    try {
      win.setContentProtection(locked);
    } catch {
      // Ignore platforms where setContentProtection is unsupported.
    }
    if (locked && !win.webContents.isDestroyed() && win.webContents.isDevToolsOpened()) {
      win.webContents.closeDevTools();
    }
  };

  const appLock = createDesktopAppLock({
    userDataDir: deps.userDataDir,
    powerMonitor,
    canPromptTouchID: probeTouchIdAvailable,
    promptTouchID: (reason) => systemPreferences.promptTouchID(reason),
    canEvaluateSystemAuth: canEvaluateMacosSystemAuth,
    evaluateSystemAuth: evaluateMacosSystemAuth,
    getUnlockReason: () => translateForMain(deps.getLanguage?.() ?? 'en')('main.appLock.unlockReason'),
    onLockStateChange: (state) => {
      overlayController.setLocked(state.locked);
      if (state.locked) {
        deps.getHost()?.closeBrowserDock?.();
      }
      for (const win of deps.getWindows()) {
        applyWindowLockProtection(win, state.locked);
      }
      deps.onAppLockStateChange?.(state);
    },
  });
  isAppLockedRef = () => appLock.isLocked();

  const screenAsk = createScreenAskController();

  async function triggerScreenAsk(): Promise<void> {
    if (appLock.isLocked()) {
      deps.focusMainRoute(undefined);
      return;
    }
    const result = await screenAsk.capture();
    if (appLock.isLocked()) {
      deps.focusMainRoute(undefined);
      return;
    }
    if (result.status === 'cancelled' || result.status === 'busy') {
      return;
    }
    if (result.status === 'captured') {
      overlayController.openMiniDockWithIntake({
        id: randomUUID(),
        kind: 'screen_ask',
        name: result.name,
        mimeType: result.mimeType,
        base64: result.base64,
        bytes: result.bytes,
        createdAt: Date.now(),
      });
      return;
    }
    overlayController.openMiniDockWithIntake({
      id: randomUUID(),
      kind: 'notice',
      noticeCode: result.status === 'unsupported' ? 'screen_ask_unsupported' : 'screen_ask_failed',
      createdAt: Date.now(),
    });
  }

  const globalShortcuts = new GlobalShortcutManager({
    globalShortcut,
    onTrigger: (id) => {
      if (id === 'screenAsk') {
        void triggerScreenAsk();
        return;
      }
      if (appLock.isLocked()) return;
      if (id === 'summonQuickDock') {
        overlayController.toggleMiniDock();
      } else if (id === 'toggleStatusIsland') {
        overlayController.toggleStatusIsland();
      }
    },
  });

  const OVERLAY_STEP_THROTTLE_MS = 200;
  let lastOverlaySyncAt = 0;
  let overlaySyncTimer: ReturnType<typeof setTimeout> | null = null;

  function flushOverlaySyncNow(): void {
    if (overlaySyncTimer !== null) {
      clearTimeout(overlaySyncTimer);
      overlaySyncTimer = null;
    }
    lastOverlaySyncAt = Date.now();
    overlayHostBridge.onSyncRequested();
    overlayController.syncStatus();
  }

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
    onPrimaryWindowClosed(webContentsId: number) {
      overlayController.clearMainWindowRoute(webContentsId);
      if (deps.getWindows().size > 0) return;
      const keepInBackground = deps.getHost()?.getBehavior().keepRunningInBackground ?? false;
      if (!keepInBackground) {
        overlayController.dispose();
        app.quit();
      }
    },
    onRemoteRuntimeEvent(eventType: string) {
      if (REMOTE_RUNTIME_STEP_EVENTS.has(eventType)) {
        this.syncOverlayForScopes({ scopes: ['runs:step'] });
      }
    },
    startOverlays() {
      const shortcuts = deps.getHost()?.getShortcuts?.() ?? {};
      globalShortcuts.reconcile(shortcuts);
      overlayController.start();
      overlayController.setLocked(appLock.isLocked());
      overlayController.syncStatus();
    },
    startAppLock() {
      appLock.start();
      overlayController.setLocked(appLock.isLocked());
    },
    isAppLocked(): boolean {
      return appLock.isLocked();
    },
    getAppLockState(): AppLockState {
      return appLock.getState();
    },
    canLockApp(): boolean {
      const state = appLock.getState();
      return state.hasPasscode || state.systemAuthAvailable || state.touchIdAvailable;
    },
    lockAppNow(): void {
      try {
        appLock.lockNow('menu');
      } catch {
        // Ignore when no unlock credential is configured yet.
      }
    },
    applyWindowLockState(win: BrowserWindow): void {
      applyWindowLockProtection(win, appLock.isLocked());
    },
    onPrimaryWindowBlur(): void {
      appLock.onWindowBlur(() => [...deps.getWindows()].some((w) => !w.isDestroyed() && w.isFocused()));
    },
    onPrimaryWindowFocus(): void {
      appLock.onWindowFocus();
    },
    onAppHiddenOrMinimized(): void {
      appLock.onAppHiddenOrMinimized();
    },
    onShortcutsChange(shortcuts: ShortcutOverrides) {
      globalShortcuts.reconcile(shortcuts);
    },
    openMiniDockWithAsk(prompt?: string, botId?: string) {
      if (appLock.isLocked()) {
        deps.focusMainRoute(undefined);
        return;
      }
      overlayController.openMiniDockWithIntake({
        id: randomUUID(),
        kind: 'ask_prefill',
        ...(prompt !== undefined ? { prompt } : {}),
        ...(botId ? { botId } : {}),
        createdAt: Date.now(),
      });
    },
    onStatusIslandChange(enabled: boolean) {
      overlayController.setStatusIslandEnabled(enabled);
    },
    syncOverlayStatus(options: { urgent?: boolean } = {}) {
      const nowMs = Date.now();
      const elapsed = nowMs - lastOverlaySyncAt;
      if (options.urgent || elapsed >= OVERLAY_STEP_THROTTLE_MS) {
        flushOverlaySyncNow();
        return;
      }
      if (overlaySyncTimer === null) {
        overlaySyncTimer = setTimeout(
          () => {
            overlaySyncTimer = null;
            flushOverlaySyncNow();
          },
          Math.max(0, OVERLAY_STEP_THROTTLE_MS - elapsed),
        );
        overlaySyncTimer.unref?.();
      }
    },
    syncOverlayForScopes(extra?: { hostContextChanged?: boolean; scopes?: string[] }) {
      const scopes = extra?.scopes;
      const relevant =
        Boolean(extra?.hostContextChanged) ||
        !scopes ||
        scopes.length === 0 ||
        scopes.some((s) => OVERLAY_RELEVANT_SCOPES.has(s));
      if (!relevant) return;
      const urgent =
        Boolean(extra?.hostContextChanged) ||
        !scopes ||
        scopes.length === 0 ||
        scopes.some((s) => OVERLAY_URGENT_SCOPES.has(s));
      this.syncOverlayStatus({ urgent });
    },
    isAuxiliaryWebContents(contents: WebContents): boolean {
      return overlayController.isAuxiliaryWebContents(contents);
    },
    broadcastToAuxiliaryWindows(payload: Record<string, unknown>) {
      overlayController.broadcastAppearanceOrLanguage(payload);
    },
    onBotDeleted(botId: string) {
      ptyManager.close({ botId });
    },
    onHostContextChanged() {
      const activeHostId = deps.getRemoteClients()?.activeHostId ?? 'local';
      if (activeHostId !== 'local') {
        deps.getHost()?.closeBrowserDock?.();
      }
      overlayHostBridge.onHostContextChanged();
      overlayController.syncStatus();
    },
    async tryInvokeAction(
      sender: Electron.WebContents,
      action: unknown,
      input: unknown,
    ): Promise<HostResponse | undefined> {
      if (action === 'window.openNew') {
        const route = input && typeof input === 'object' ? (input as { route?: unknown }).route : undefined;
        const safe = deps.sanitizeRoute(route);
        if (typeof route === 'string' && route.includes('?file=')) {
          const target = safe && parseProjectWindowRoute(safe);
          if (!target) return { ok: false, error: { code: 'INVALID_FIELD' } };
          if (target.hostId !== (deps.getRemoteClients()?.activeHostId ?? 'local')) {
            return { ok: false, error: { code: 'HOST_CHANGED' } };
          }
        }
        deps.openNewWindow(safe);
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
        const touchIdAvailable = probeTouchIdAvailable();
        const systemAuthAvailable = canEvaluateMacosSystemAuth() || touchIdAvailable;
        return {
          ok: true,
          value: {
            ...detectPlatformCapabilities({
              safeStorageAvailable: safeStorage.isEncryptionAvailable(),
              touchIdAvailable,
              systemAuthAvailable,
            }),
            primaryWindow: deps.getMainWindow()?.webContents === sender,
          },
        };
      }
      if (typeof action === 'string' && action.startsWith('appLock.')) {
        return appLock.handleIpcAction(action, input);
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
        return overlayController.handleIpcAction(action, input, sender.id);
      }
      if (typeof action !== 'string' || !action.startsWith('pty.')) return undefined;
      const activeHostId = deps.getRemoteClients()?.activeHostId ?? 'local';
      if (activeHostId !== 'local') {
        return { ok: false, error: { code: 'REMOTE_HOST_ACTION_LOCAL_ONLY', details: { action } } };
      }
      return ptyManager.handleIpcAction(action, input, resolveBotWorkspaceCwd);
    },
    getActiveTerminalCount(): number {
      return ptyManager.activeCount();
    },
    dispose() {
      if (overlaySyncTimer !== null) {
        clearTimeout(overlaySyncTimer);
        overlaySyncTimer = null;
      }
      appLock.dispose();
      globalShortcuts.dispose();
      overlayHostBridge.dispose();
      overlayController.dispose();
      ptyManager.closeAll();
    },
  };
}
