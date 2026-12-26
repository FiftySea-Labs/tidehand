import {
  app,
  BrowserWindow,
  crashReporter,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  net,
  powerMonitor,
  protocol,
  safeStorage,
  screen,
  session,
  shell,
  systemPreferences,
} from 'electron';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LOCALE } from '@tidehand/i18n';
import { translateForMain } from '@tidehand/i18n/main';
import { parseSentryDsn } from '@tidehand/telemetry';
import { createAppearanceService, type AppearanceService } from './appearance';
import { computeLinuxLanguageEnv, sessionBrowserUserAgent } from './browser/identity';
import { createElectronAppIconController, type DesktopAppIconController } from './desktop/app-icon';
import { buildDesktopApplicationMenu } from './desktop/app-menu';
import { ARTIFACT_SCHEME, handleArtifactRequest } from './desktop/artifact-sandbox';
import { handlePreviewRequest, PREVIEW_SCHEME } from './desktop/preview-protocol';
import { createDeepLinkDispatcher } from './desktop/deep-link-dispatcher';
import {
  createManagedDesktopTray,
  type DeferredStartupHandle,
  scheduleDeferredStartup,
} from './desktop/deferred-startup';
import { createElectronUpdaterBackend } from './desktop/electron-updater-adapter';
import { installMainProcessFaultGuards } from './desktop/bootstrap-fatal';
import { disposeElectronMediaCodecs, registerElectronMediaCodecs } from './desktop/media-codecs';
import { armPosixExitWatchdog, runBoundedShutdown } from './desktop/exit-watchdog';
import { createDesktopHost } from './desktop/host';
import { createHostRouter, type HostRouter } from './desktop/host-router';
import { registerDesktopRendererEventBridges } from './desktop/network-bridge';
import { attachRendererCrashRecovery } from './desktop/renderer-crash-recovery';
import { mapRemoteTopicEventToRendererDispatch } from './desktop/remote-event-router';
import { resolveSystemProxyForUrl } from './remote/proxy-agent';
import { resolveMainBuildCommit } from './core/build-info';
import { registerStorageLayout, resolveDefaultDesktopUserAssetsRoot } from './policy/storage-layout';
import {
  createDesktopRemoteClientPool,
  createDesktopRemoteClientStorage,
  createFileEncryptedSecretVault,
  type DesktopRemoteClientPool,
} from './remote-client';
import { resolveDesktopAppIdentity } from './desktop/keychain-identity';
import { createLoginItemService } from './desktop/login-item';
import { handleMcpAppRequest, MCP_APP_SCHEME } from './desktop/mcp-sandbox';
import { handleViewerRequest, VIEWER_SCHEME } from './desktop/viewer-sandbox';
import { openStartupRecoveryWindow } from './desktop/recovery-window';
import { readSystemReducedMotion } from './desktop/reduced-motion';
import { installMainWindowSecurity } from './desktop/security';
import { beginStartAttempts, type StartAttemptsTracker } from './desktop/start-attempts';
import { trustSystemCertificates } from './desktop/system-certificates';
import type { DesktopTray } from './desktop/tray';
import {
  isMacAppBundleProperlySigned,
  isShipItInstallInProgress,
  reconcilePreviousUpdateInstall,
  writeUpdateHandover,
  writeUpdateInstallRecord,
} from './desktop/update-install-guard';
import type { UpdateSystemIdleState } from './desktop/update-readiness';
import { bindWakePowerMonitor, createDesktopWakeCoordinator, type WakeCoordinator } from './desktop/wake-coordinator';
import { createWindowBoundsStore, resolveWindowBounds } from './desktop/window-bounds';
import { createDesktopWorkbenchBridges, sanitizeWindowRoute } from './desktop/workbench-bridges';
import { createLogger } from './diagnostics/logger';
import { buildRemoteConnectHealthEvent, buildStartupHealthEvent } from './telemetry/health-signals';
import { createDomains } from './domains';
import { createElectronRuntimeFetch, type ElectronNetLike } from './platform/electron-net-fetch';
import { registerRuntimeFetch } from './platform/runtime-fetch';
import { createModels } from './models';
import { registerDefaultModelTransport, resetModelProxyCache } from './models/outbound-transport';
import { fetchRuntimeAsset } from './models/runtimes/electron-download';
import { isAllowedWhileAppLocked } from '../shared/app-lock';
import { HostError } from '../shared/host';
import type { SystemAppearanceState } from '../shared/appearance';

const mainLog = createLogger('lifecycle');
const processLog = createLogger('process');

// Trust OS root CA certificates before any outbound TLS connections (models, updates, relay).
const systemCaResult = trustSystemCertificates();
if (systemCaResult.applied) {
  mainLog.info('Loaded OS system CA certificates into Node TLS store', { addedCount: systemCaResult.addedCount });
}

// Inject Electron's proxy-aware net adapter into shared registry and model domain code
// without introducing an `electron` import into the headless server bundle.
// Manual-redirect calls use `net.request` so 3xx responses expose `status` + `Location`
// instead of rejecting with `Error: Redirect was cancelled`.
const electronRuntimeFetch = createElectronRuntimeFetch(net as unknown as ElectronNetLike);
registerRuntimeFetch(electronRuntimeFetch, { kind: 'electron-net' });
registerElectronMediaCodecs();
const modelTransport = registerDefaultModelTransport(
  electronRuntimeFetch,
  (url) => session.defaultSession.resolveProxy(url),
  { isResolverReady: () => app.isReady() },
);

const DEFAULT_WINDOW_SIZE = { width: 1440, height: 900 };
const MIN_WINDOW_SIZE = { width: 360, height: 540 };
const SHUTDOWN_TIMEOUT_MS = 8_000;

protocol.registerSchemesAsPrivileged([
  { scheme: MCP_APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: false } },
  { scheme: ARTIFACT_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: false } },
  { scheme: VIEWER_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
  {
    scheme: PREVIEW_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
]);

const RENDERER_DEV_SERVER_URL = process.env.TIDEHAND_RENDERER_DEV_URL?.trim() || undefined;

const appIdentity = resolveDesktopAppIdentity({
  isPackaged: app.isPackaged,
  argv: process.argv,
  env: process.env,
  defaultAppDataDir: app.getPath('appData'),
});
app.setName(appIdentity.appName);
if (appIdentity.userDataDir) app.setPath('userData', appIdentity.userDataDir);

declare const __TIDEHAND_SENTRY_DSN__: string | undefined;

// Start Crashpad minidump capture ONCE before app.whenReady().
// Electron's `crashReporter.start()` only takes effect on the first call, so
// official builds bind Sentry's minidump URL up front while keeping
// `uploadToServer: false` (0 outbound bytes) until explicit user opt-in.
try {
  const allowLoopbackDev = !app.isPackaged && process.env.TIDEHAND_TELEMETRY_DEV === '1';
  const rawDsn =
    allowLoopbackDev && process.env.TIDEHAND_SENTRY_DSN_DESKTOP
      ? process.env.TIDEHAND_SENTRY_DSN_DESKTOP
      : typeof __TIDEHAND_SENTRY_DSN__ === 'string'
        ? __TIDEHAND_SENTRY_DSN__
        : '';
  const initialDsn = parseSentryDsn(rawDsn, { allowLoopbackDev });
  crashReporter.start({
    submitURL: initialDsn?.minidumpUrl ?? '',
    uploadToServer: false,
    compress: true,
    ignoreSystemCrashHandler: false,
  });
} catch {
  // Non-fatal in headless or unsupported test environments.
}

const bootstrapLogsDir = join(app.getPath('userData'), 'logs');
armPosixExitWatchdog(bootstrapLogsDir);
installMainProcessFaultGuards({
  logsDir: bootstrapLogsDir,
  processLog,
  getHost: () => host,
  getStartAttempts: () => startAttempts,
  resolveErrorCode: (error) => (error instanceof HostError ? error.code : 'UNCAUGHT_EXCEPTION'),
  showErrorBox: (title, content) => dialog.showErrorBox(title, content),
  exit: (code) => app.exit(code),
  suppressDialog: process.env.TIDEHAND_NO_ERROR_DIALOG === '1',
});

let mainWindow: BrowserWindow | null = null;
const windows = new Set<BrowserWindow>();
let host: ReturnType<typeof createDesktopHost> | undefined;
let remoteClients: DesktopRemoteClientPool | undefined;
let hostRouter: HostRouter | undefined;
let appearance: AppearanceService | undefined;
let appIconController: DesktopAppIconController | undefined;
let tray: DesktopTray | undefined;
let wakeCoordinator: WakeCoordinator | undefined;
let startAttempts: StartAttemptsTracker | undefined;
let currentLanguage: 'en' | 'zh-CN' = 'en';
let quitting = false;
let quittingForUpdate = false;
let deferredStartup: DeferredStartupHandle | undefined;
let idleUpdateTimer: ReturnType<typeof setInterval> | undefined;
const rendererFile = join(__dirname, '..', 'renderer', 'index.html');
const boundsStore = createWindowBoundsStore(join(app.getPath('userData'), 'window-bounds-v1.json'));
const workbench = createDesktopWorkbenchBridges({
  getHost: () => host,
  getHostRouter: () => hostRouter,
  getRemoteClients: () => remoteClients,
  getWindows: () => windows,
  getMainWindow: () => mainWindow,
  openNewWindow: (initialRoute) => createWindow({ initialRoute }),
  focusMainRoute: (route) => (route ? openPath(route) : ensureAndFocusMainWindow()),
  sanitizeRoute: sanitizeWindowRoute,
  userDataDir: app.getPath('userData'),
  getLanguage: () => currentLanguage,
  onAppLockStateChange: (state) => {
    broadcastToWindows({ appLock: state });
    if (!state.locked) {
      deepLinkDispatcher.onUnlocked();
    }
  },
  rendererFile,
  devServerUrl: RENDERER_DEV_SERVER_URL,
  preloadPath: join(__dirname, 'preload.cjs'),
  isQuitting: () => quitting,
});

function readSystemAppearanceState(): SystemAppearanceState {
  return {
    dark: nativeTheme.shouldUseDarkColors,
    highContrast: nativeTheme.shouldUseHighContrastColors,
    reducedMotion: readSystemReducedMotion({
      getUserDefault: (key, type) => systemPreferences.getUserDefault(key, type),
    }),
  };
}

function windowUsesVibrancy(): boolean {
  return process.platform === 'darwin' && Boolean(appearance?.getPreference().sidebarVibrancy);
}

function syncNativeThemeAndWindow() {
  const pref = appearance?.getPreference();
  if (pref) {
    const nextSource = pref.mode === 'auto' ? 'system' : pref.mode;
    if (nativeTheme.themeSource !== nextSource) {
      nativeTheme.themeSource = nextSource;
    }
  }
  const vibrant = windowUsesVibrancy();
  const bg = vibrant ? '#00000000' : windowBackground();
  for (const win of windows) {
    if (win.isDestroyed()) continue;
    if (process.platform === 'darwin') {
      win.setVibrancy(vibrant ? 'sidebar' : null);
    }
    win.setBackgroundColor(bg);
  }
}

function broadcastToWindows(payload: Record<string, unknown>, target?: BrowserWindow | null) {
  let outbound = payload;
  if (workbench.isAppLocked()) {
    const allowed: Record<string, unknown> = {};
    if ('appLock' in payload) allowed.appLock = payload.appLock;
    if ('appearance' in payload) allowed.appearance = payload.appearance;
    if ('language' in payload) allowed.language = payload.language;
    if (Object.keys(allowed).length === 0) return;
    outbound = allowed;
  }
  const recipients = target ? [target] : [...windows];
  for (const win of recipients) {
    const contents = win.isDestroyed() ? undefined : win.webContents;
    if (!contents || contents.isDestroyed() || contents.isLoadingMainFrame()) continue;
    contents.send('tidehand:changed', outbound);
  }
  if (!target && ('appearance' in outbound || 'language' in outbound)) {
    workbench.broadcastToAuxiliaryWindows(outbound);
  }
}

let lastTraySyncAt = 0;
let traySyncTimer: ReturnType<typeof setTimeout> | undefined;
const TRAY_SYNC_MIN_INTERVAL_MS = 1_500;

function syncTrayStateNow() {
  if (!tray) return;
  lastTraySyncAt = Date.now();
  const keepInBackground = host?.getBehavior().keepRunningInBackground ?? true;
  tray.setVisible(keepInBackground);
  if (host) {
    const status = host.getTrayStatus();
    tray.updateStatus({
      language: currentLanguage,
      activeRunCount: status.activeRunCount,
      scheduleRunning: status.scheduleRunning,
      remoteConnectedCount: status.remoteConnectedCount,
      todayTokens: status.todayTokens,
      todayApiCostUsd: status.todayApiCostUsd,
      lowestQuotaRemainingPercent: status.lowestQuotaRemainingPercent,
    });
  } else {
    tray.updateStatus({ language: currentLanguage });
  }
}

function syncTrayState(immediate = true) {
  if (!tray) return;
  if (immediate) {
    if (traySyncTimer) {
      clearTimeout(traySyncTimer);
      traySyncTimer = undefined;
    }
    syncTrayStateNow();
    return;
  }
  const elapsed = Date.now() - lastTraySyncAt;
  if (elapsed >= TRAY_SYNC_MIN_INTERVAL_MS) {
    syncTrayStateNow();
    return;
  }
  if (!traySyncTimer) {
    traySyncTimer = setTimeout(() => {
      traySyncTimer = undefined;
      syncTrayStateNow();
    }, TRAY_SYNC_MIN_INTERVAL_MS - elapsed);
  }
}

const TRAY_RELEVANT_SCOPES = new Set(['runs', 'schedules', 'settings', 'connections', 'attention_requests']);

function notifyRenderer(extra?: { hostContextChanged?: boolean; scopes?: string[]; remoteOnly?: boolean }) {
  const scopes = extra?.scopes;
  const shouldSyncTray =
    extra?.hostContextChanged || !scopes || scopes.length === 0 || scopes.some((s) => TRAY_RELEVANT_SCOPES.has(s));
  if (shouldSyncTray && !extra?.remoteOnly) syncTrayState(false);
  workbench.syncOverlayForScopes(extra);
  const primary = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
  const appLocked = workbench.isAppLocked();
  if (appLocked) return;
  const navPayload = deepLinkDispatcher.peekRendererPayload();
  const hasNavPayload = deepLinkDispatcher.hasPendingRendererPayload();
  const sharedPayload = {
    ...(extra?.hostContextChanged ? { hostContextChanged: true } : {}),
    ...(scopes && scopes.length > 0 ? { scopes } : {}),
  };
  let deliveredNav = false;
  for (const win of windows) {
    const contents = win.isDestroyed() ? undefined : win.webContents;
    if (!contents || contents.isDestroyed() || contents.isLoadingMainFrame()) continue;
    const isPrimary = primary ? win === primary : true;
    const payload = isPrimary ? { ...navPayload, ...sharedPayload } : sharedPayload;
    contents.send('tidehand:changed', payload);
    if (isPrimary && !appLocked && hasNavPayload) deliveredNav = true;
  }
  // Forward sanitized scope/host-context updates to auxiliary overlays, strictly omitting navigate/pairUri.
  if (Object.keys(sharedPayload).length > 0 || !hasNavPayload) {
    workbench.broadcastToAuxiliaryWindows(sharedPayload);
  }
  if (deliveredNav) {
    deepLinkDispatcher.clearRendererPayload();
  }
}

function ensureAndFocusMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

const deepLinkDispatcher = createDeepLinkDispatcher({
  isAppReady: () => app.isReady(),
  isAppLocked: () => workbench.isAppLocked(),
  ensureAndFocusMainWindow,
  openMiniDockWithAsk: (prompt, botId) => workbench.openMiniDockWithAsk(prompt, botId),
  selectRemoteHost: (hostId) => remoteClients?.selectHost(hostId),
  hasRemoteHost: (hostId) =>
    Boolean(remoteClients?.getPublicState().hosts.some((item: { hostId: string }) => item.hostId === hostId)),
  notifyRenderer,
});

function openDeepLink(rawUrl: string) {
  deepLinkDispatcher.openDeepLink(rawUrl);
}

function openPath(path: string) {
  deepLinkDispatcher.openPath(path);
}

function allowedSender(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) {
  if (!event.senderFrame) return false;
  let matched = workbench.isAuxiliaryWebContents(event.sender) && event.senderFrame === event.sender.mainFrame;
  for (const win of windows) {
    if (matched) break;
    if (win.isDestroyed()) continue;
    const contents = win.webContents;
    if (event.sender === contents && event.senderFrame === contents.mainFrame) {
      matched = true;
      break;
    }
  }
  if (!matched) return false;
  try {
    const url = new URL(event.senderFrame.url);
    if (RENDERER_DEV_SERVER_URL) {
      const expected = new URL(RENDERER_DEV_SERVER_URL);
      return url.origin === expected.origin && [expected.pathname, '/index.html'].includes(url.pathname);
    }
    return url.protocol === 'file:' && fileURLToPath(url) === rendererFile;
  } catch {
    return false;
  }
}

function windowBackground() {
  if (appearance) {
    return appearance.getWindowBackgroundHex(nativeTheme.shouldUseDarkColors);
  }
  return nativeTheme.shouldUseDarkColors ? '#1c1b1a' : '#f5f3f0';
}

function setMenu(language: 'en' | 'zh-CN') {
  currentLanguage = language;
  Menu.setApplicationMenu(
    buildDesktopApplicationMenu({
      language,
      userDataDir: app.getPath('userData'),
      isAppLocked: () => workbench.isAppLocked(),
      canLockApp: () => workbench.canLockApp(),
      lockAppNow: () => workbench.lockAppNow(),
      openPath,
      createWindow: () => createWindow(),
      getMainWindow: () => mainWindow,
      checkForUpdates: () => {
        if (workbench.isAppLocked()) {
          ensureAndFocusMainWindow();
          return;
        }
        return host?.updates.checkForUpdates();
      },
      openLogsDir: () => host?.diagnostics.openLogsDir(),
      exportDiagnostics: () => host?.diagnostics.exportBundle({ mode: 'standard' }),
      onWarn: (message, meta) => mainLog.warn(message, meta),
      onError: (message, meta) => mainLog.error(message, meta),
    }),
  );
  syncTrayState();
}

function captureWindowBounds(win: BrowserWindow) {
  if (win.isDestroyed()) return;
  const normal = win.getNormalBounds();
  boundsStore.remember({
    x: normal.x,
    y: normal.y,
    width: normal.width,
    height: normal.height,
    isMaximized: win.isMaximized(),
  });
}

function createWindow(options: { initialRoute?: string } = {}) {
  const vibrant = windowUsesVibrancy();
  const displays = screen.getAllDisplays().map((d) => d.workArea);
  const primaryWorkArea = screen.getPrimaryDisplay().workArea;
  const resolved = resolveWindowBounds(
    boundsStore.get(),
    displays,
    primaryWorkArea,
    DEFAULT_WINDOW_SIZE,
    MIN_WINDOW_SIZE,
  );
  const isSecondary = windows.size > 0;
  let winX = resolved.x;
  let winY = resolved.y;
  if (isSecondary) {
    const anchor = BrowserWindow.getFocusedWindow() ?? mainWindow;
    if (anchor && !anchor.isDestroyed()) {
      const b = anchor.getNormalBounds();
      winX = b.x + 32;
      winY = b.y + 28;
    } else if (typeof winX === 'number' && typeof winY === 'number') {
      winX += 32;
      winY += 28;
    }
  }

  const window = new BrowserWindow({
    x: winX,
    y: winY,
    width: resolved.width,
    height: resolved.height,
    minWidth: MIN_WINDOW_SIZE.width,
    minHeight: MIN_WINDOW_SIZE.height,
    show: false,
    titleBarStyle: 'hidden',
    trafficLightPosition: { x: 14, y: 19 },
    ...(vibrant
      ? { vibrancy: 'sidebar' as const, backgroundColor: '#00000000' }
      : { backgroundColor: windowBackground() }),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: join(__dirname, 'preload.cjs'),
    },
  });

  windows.add(window);
  workbench.applyWindowLockState(window);
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = window;
    workbench.syncDockHostWindow(mainWindow);
  }
  appIconController?.applyToWindow(window);
  window.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:' || parsed.protocol === 'mailto:') {
        void shell.openExternal(parsed.href).catch(() => {});
      }
    } catch {
      // Ignore malformed URLs and keep popup creation denied.
    }
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  const onMainBoundsChange = () => {
    if (window === mainWindow) captureWindowBounds(window);
  };
  window
    .on('resize', onMainBoundsChange)
    .on('move', onMainBoundsChange)
    .on('maximize', onMainBoundsChange)
    .on('unmaximize', onMainBoundsChange);
  window.on('close', () => {
    if (window === mainWindow && !window.isDestroyed()) {
      const normal = window.getNormalBounds();
      boundsStore.flush({
        x: normal.x,
        y: normal.y,
        width: normal.width,
        height: normal.height,
        isMaximized: window.isMaximized(),
      });
    }
  });
  window.once('ready-to-show', () => {
    if (!isSecondary && resolved.isMaximized) window.maximize();
    window.show();
    host?.prepareModels();
  });
  const route = sanitizeWindowRoute(options.initialRoute);
  const loadWindowContent = (targetRoute?: string) => {
    const nextRoute = sanitizeWindowRoute(targetRoute);
    const loadPromise = RENDERER_DEV_SERVER_URL
      ? window.loadURL(nextRoute ? `${RENDERER_DEV_SERVER_URL}#${nextRoute}` : RENDERER_DEV_SERVER_URL)
      : window.loadFile(rendererFile, nextRoute ? { hash: nextRoute } : undefined);
    void loadPromise.catch((err) => {
      if (!quitting && !window.isDestroyed()) {
        processLog.warn('Renderer load failed', { error: err instanceof Error ? err.message : String(err) });
      }
    });
  };

  const windowWebContentsId = window.webContents.id;
  const releaseWindowWatchers = () => host?.releaseWatcherOwner?.(`renderer:${windowWebContentsId}`);
  window.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) releaseWindowWatchers();
  });
  window.webContents.on('did-finish-load', () => notifyRenderer());
  attachRendererCrashRecovery({
    window,
    initialRoute: route,
    sanitizeRoute: sanitizeWindowRoute,
    loadRoute: loadWindowContent,
    isQuitting: () => quitting,
    getLanguage: () => currentLanguage,
    onFatal: ({ reason, exitCode, errRef }) => {
      releaseWindowWatchers();
      processLog.fatal('Renderer process gone', { reason, exitCode }, { errRef: `renderer/${reason}` });
      if (reason !== 'clean-exit') {
        void host?.telemetry.captureException(new Error(`Renderer process gone: ${reason} (exitCode=${exitCode})`), {
          mechanism: 'electron.render_process_gone',
          handled: false,
          level: 'fatal',
          errRef,
        });
      }
    },
    onAutoReload: (info) => {
      processLog.warn('Attempting automatic renderer reload after crash', info);
    },
  });
  window.webContents.on('unresponsive', () => {
    processLog.warn('Window became unresponsive', undefined, { errRef: 'renderer/UNRESPONSIVE' });
  });
  window.webContents.once('destroyed', releaseWindowWatchers);
  const syncOverlayUrgent = () => workbench.syncOverlayStatus({ urgent: true });
  window.on('focus', () => {
    workbench.onPrimaryWindowFocus();
    syncOverlayUrgent();
  });
  window.on('blur', () => {
    workbench.onPrimaryWindowBlur();
    syncOverlayUrgent();
  });
  window.on('minimize', () => {
    if (![...windows].some((w) => !w.isDestroyed() && w !== window && w.isVisible() && !w.isMinimized())) {
      workbench.onAppHiddenOrMinimized();
    }
  });
  window.on('hide', () => {
    if (![...windows].some((w) => !w.isDestroyed() && w !== window && w.isVisible())) {
      workbench.onAppHiddenOrMinimized();
    }
  });
  window.on('closed', () => {
    releaseWindowWatchers();
    windows.delete(window);
    if (mainWindow === window) {
      mainWindow = windows.values().next().value ?? null;
      workbench.syncDockHostWindow(mainWindow);
    }
    workbench.onPrimaryWindowClosed(windowWebContentsId);
  });

  loadWindowContent(route);
  return window;
}

ipcMain.on('appearance:bootstrap', (event) => {
  event.returnValue =
    allowedSender(event) && appearance ? appearance.getBootstrapSnapshot(readSystemAppearanceState()) : undefined;
});

ipcMain.on('presentation:set', (event, language: unknown, theme: unknown) => {
  if (!allowedSender(event)) return;
  if (language === 'en' || language === 'zh-CN') {
    setMenu(language);
    host?.setLanguage(language);
  }
  if (!appearance && (theme === 'auto' || theme === 'light' || theme === 'dark')) {
    nativeTheme.themeSource = theme === 'auto' ? 'system' : theme;
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setBackgroundColor(windowBackground());
  }
});

ipcMain.handle('tidehand:invoke', async (event, action, input) => {
  if (!allowedSender(event)) return { ok: false, error: { code: 'IPC_DENIED' } };
  if (workbench.isAppLocked() && !isAllowedWhileAppLocked(action)) {
    return { ok: false, error: { code: 'APP_LOCKED' } };
  }
  const localRes = await workbench.tryInvokeAction(event.sender, action, input);
  if (localRes) return localRes;
  const effectiveInput =
    (action === 'workspace.watchStart' || action === 'projects.watchStart') &&
    input &&
    typeof input === 'object' &&
    !Array.isArray(input)
      ? { ...(input as Record<string, unknown>), _watchOwnerKey: `renderer:${event.sender.id}` }
      : input;
  if (hostRouter) return hostRouter.invoke(action, effectiveInput);
  if (!host) return { ok: false, error: { code: 'STORAGE_UNAVAILABLE' } };
  return host.invoke(action, effectiveInput);
});

registerDesktopRendererEventBridges({
  ipcMain,
  allowedSender,
  onLogs: (entries) => host?.diagnostics.logger.ingestRendererLogs(entries),
  onNetworkChange: (kind) => remoteClients?.onNetworkChange(kind),
  onOnlineResume: () => host?.onNetworkOnlineResume(),
});

async function startDesktopApp() {
  const startupStartedAt = Date.now();
  if (process.platform === 'linux') {
    const sanitizedLanguage = computeLinuxLanguageEnv(app.getPreferredSystemLanguages(), app.getLocale());
    if (sanitizedLanguage) {
      process.env.LANGUAGE = sanitizedLanguage;
    }
  }
  if (typeof app.userAgentFallback === 'string' && app.userAgentFallback) {
    app.userAgentFallback = sessionBrowserUserAgent(app.userAgentFallback);
  }
  const userDataDir = app.getPath('userData');
  const root = join(userDataDir, 'workspace');
  const userAssetsRoot = resolveDefaultDesktopUserAssetsRoot(userDataDir, {
    isPackaged: app.isPackaged,
    appName: app.getName(),
  });
  registerStorageLayout(root, { userAssetsRoot });
  const logsDir = join(userDataDir, 'logs');
  const appVersion = app.getVersion();
  const gitCommit = resolveMainBuildCommit({ isPackaged: app.isPackaged });
  const initialLang: 'en' | 'zh-CN' = DEFAULT_LOCALE;

  // Prevent reopening an old macOS bundle while Squirrel.Mac ShipIt is mid-swap.
  if (app.isPackaged && isShipItInstallInProgress({ userDataDir, currentVersion: appVersion })) {
    mainLog.warn('Squirrel ShipIt install is actively replacing the app bundle; exiting early to avoid corruption');
    app.quit();
    return;
  }

  const previousUpdateOutcome = reconcilePreviousUpdateInstall(userDataDir, appVersion);
  if (previousUpdateOutcome.failedVersion) {
    mainLog.warn('Previous update restart did not advance app version', {
      failedVersion: previousUpdateOutcome.failedVersion,
      failureCount: previousUpdateOutcome.failureCount,
    });
  }

  startAttempts = beginStartAttempts({ userDataDir, appVersion });

  if (startAttempts.loopDetected) {
    const summary = startAttempts.summary();
    const choice = await openStartupRecoveryWindow({
      root,
      logsDir,
      appVersion,
      gitCommit,
      language: initialLang,
      errorCode: summary.lastErrorCode ?? 'STARTUP_CRASH_LOOP',
      errorMessage: 'TideHand failed to start repeatedly.',
      consecutiveFailures: summary.consecutiveFailures,
    });
    if (choice === 'quit') {
      startAttempts.markQuitting();
      app.quit();
      return;
    }
    startAttempts.resetFailures();
  }

  installMainWindowSecurity(session.defaultSession, {
    devServerUrl: RENDERER_DEV_SERVER_URL,
    rendererFile,
  });

  if (
    process.platform === 'linux' ||
    ((process.platform === 'darwin' || process.platform === 'win32') && app.isPackaged)
  ) {
    if (!app.setAsDefaultProtocolClient('tidehand')) {
      mainLog.warn('Unable to register tidehand:// URL protocol handler');
    }
  }

  protocol.handle(MCP_APP_SCHEME, handleMcpAppRequest);
  protocol.handle(ARTIFACT_SCHEME, handleArtifactRequest);
  protocol.handle(VIEWER_SCHEME, (req) => handleViewerRequest(req));
  protocol.handle(PREVIEW_SCHEME, handlePreviewRequest);
  setMenu('en');

  appIconController = createElectronAppIconController((error, iconId) => {
    mainLog.warn('Failed to apply desktop app icon', { iconId, error });
  });

  appearance = createAppearanceService(root, userDataDir, {
    onApplied(snapshot) {
      syncNativeThemeAndWindow();
      appIconController?.apply(snapshot.preference.appIcon);
      broadcastToWindows({ appearance: snapshot });
    },
    async pickImportFile() {
      const t = translateForMain(currentLanguage);
      const result = await dialog.showOpenDialog({
        properties: ['openFile'],
        filters: [{ name: t('main.dialog.themeJsonFilter'), extensions: ['json'] }],
      });
      return result.canceled ? undefined : result.filePaths[0];
    },
    async pickExportFile(defaultFileName) {
      const t = translateForMain(currentLanguage);
      const result = await dialog.showSaveDialog({
        defaultPath: defaultFileName,
        filters: [{ name: t('main.dialog.themeJsonFilter'), extensions: ['json'] }],
      });
      return result.canceled ? undefined : result.filePath;
    },
    async openThemesDir(dirPath) {
      await shell.openPath(dirPath);
    },
  });
  syncNativeThemeAndWindow();
  appIconController.apply(appearance.getPreference().appIcon);

  const loginItem = createLoginItemService({
    isPackaged: app.isPackaged,
    appName: app.getName(),
    getElectronLoginItemStatus: () => {
      const info = app.getLoginItemSettings();
      const openAtLogin =
        process.platform === 'win32' ? Boolean(info.executableWillLaunchAtLogin) : Boolean(info.openAtLogin);
      const status = (info as { status?: string }).status;
      return {
        openAtLogin,
        requiresApproval: process.platform === 'darwin' && status === 'requires-approval',
      };
    },
    setElectronOpenAtLogin: (enabled) => {
      app.setLoginItemSettings({ openAtLogin: enabled });
    },
  });

  const updateBackend = app.isPackaged ? ((await createElectronUpdaterBackend()) ?? undefined) : undefined;
  const officialMirrorUrl = process.env.TIDEHAND_UPDATE_MIRROR_URL?.trim() || undefined;
  const policyBaseUrl = process.env.TIDEHAND_UPDATE_POLICY_BASE_URL?.trim() || officialMirrorUrl;

  while (!host) {
    try {
      host = createDesktopHost(
        root,
        {
          deferWatchers: true,
          appearance,
          getNotificationIconPath: () => appIconController?.getCurrentIconPath(),
          isAppLocked: () => workbench.isAppLocked(),
          getLanguage: () => currentLanguage,
          loginItem,
          updateBackend,
          updateHooks: {
            isMacApplicationsFolderOk: () =>
              process.platform !== 'darwin' || !app.isPackaged || app.isInApplicationsFolder(),
            isMacCodeSigned: () => process.platform !== 'darwin' || !app.isPackaged || isMacAppBundleProperlySigned(),
            getActiveTerminalCount: () => workbench.getActiveTerminalCount(),
            getSystemIdle: () => {
              try {
                const state = powerMonitor.getSystemIdleState(600) as UpdateSystemIdleState;
                const idleSeconds = powerMonitor.getSystemIdleTime();
                return { state, idleSeconds };
              } catch {
                return { state: 'unknown', idleSeconds: 0 };
              }
            },
            beforeInstall: async (targetVersion) => {
              // Perform bounded shutdown BEFORE calling quitAndInstall so before-quit never cancels ShipIt.
              startAttempts?.markQuitting();
              wakeCoordinator?.dispose();
              deferredStartup?.cancel();
              deferredStartup = undefined;
              if (idleUpdateTimer) {
                clearInterval(idleUpdateTimer);
                idleUpdateTimer = undefined;
              }
              tray?.destroy();
              workbench.dispose();
              appearance?.close();
              remoteClients?.stop();
              if (host) {
                await runBoundedShutdown(
                  async () => {
                    await Promise.allSettled([host!.shutdown(), appIconController?.flushPendingPersistence()]);
                  },
                  SHUTDOWN_TIMEOUT_MS,
                  () =>
                    mainLog.fatal('Host shutdown exceeded timeout before update install', {
                      timeoutMs: SHUTDOWN_TIMEOUT_MS,
                    }),
                );
              } else if (appIconController) {
                await runBoundedShutdown(
                  () => appIconController!.flushPendingPersistence(),
                  SHUTDOWN_TIMEOUT_MS,
                  () =>
                    mainLog.warn('App icon persistence exceeded timeout before update install', {
                      timeoutMs: SHUTDOWN_TIMEOUT_MS,
                    }),
                );
              }
              writeUpdateHandover(userDataDir, appVersion, targetVersion);
              writeUpdateInstallRecord(userDataDir, appVersion, targetVersion);
              quitting = true;
              quittingForUpdate = true;
            },
            previousFailedVersion: previousUpdateOutcome.failedVersion,
            succeededUpgrade: previousUpdateOutcome.succeededUpgrade,
            autoInstallSuppressed: previousUpdateOutcome.autoInstallSuppressed,
            officialMirrorUrl,
            policyBaseUrl,
          },
          isWindowFocused: () => [...windows].some((w) => !w.isDestroyed() && w.isFocused()),
          onBehaviorChange: (behavior) => {
            syncTrayState();
            broadcastToWindows({ behavior, scopes: ['settings'] });
          },
          onShortcutsChange: (shortcuts) => workbench.onShortcutsChange(shortcuts),
          onStatusIslandChange: (enabled) => workbench.onStatusIslandChange(enabled),
          onBotDeleted: (botId) => workbench.onBotDeleted(botId),
          onLanguageChange: (language) => {
            setMenu(language);
            syncTrayState();
            broadcastToWindows({ language });
          },
          onLocalRunEvent: (event) =>
            (!remoteClients?.activeHostId || remoteClients.activeHostId === 'local') &&
            broadcastToWindows({ runtime: { kind: 'local_run_event', ...event } }),
          onProjectFsChanged: (event) =>
            (!remoteClients?.activeHostId || remoteClients.activeHostId === 'local') &&
            broadcastToWindows({ runtime: { kind: 'project_fs_changed', ...event } }),
          diagnostics: {
            logDir: logsDir,
            crashDumpsDir: app.getPath('crashDumps'),
            appVersion,
            gitCommit,
            isPackaged: app.isPackaged,
          },
          telemetry: {
            fetchImpl: electronRuntimeFetch,
            onSyncCrashReporter: (payload) => {
              try {
                if (payload.uploadToServer && payload.minidumpUrl) {
                  if (payload.release) crashReporter.addExtraParameter('sentry[release]', payload.release);
                  if (payload.environment) crashReporter.addExtraParameter('sentry[environment]', payload.environment);
                  crashReporter.setUploadToServer(true);
                } else {
                  crashReporter.setUploadToServer(false);
                }
              } catch {
                // Non-fatal in headless or unsupported test environments.
              }
            },
          },
          remoteOptions: {
            resolveSystemProxy: (targetUrl) =>
              resolveSystemProxyForUrl(targetUrl, {
                resolveProxy: (url) => session.defaultSession.resolveProxy(url),
              }),
          },
          domains: createDomains,
          models: (store, secrets, trackProcess) =>
            createModels(store, secrets, {
              runtimeRoot: join(root, 'model-runtimes'),
              trackProcess,
              fetchAsset: fetchRuntimeAsset,
              onRuntimeChange(runtime) {
                broadcastToWindows({ runtime });
              },
            }),
        },
        notifyRenderer,
        openPath,
      );
      host.resume(true);
      // Sync application menu immediately to the persisted user language before creating tray/window.
      setMenu(host.getLanguage());
    } catch (error) {
      const errorCode = error instanceof HostError ? error.code : 'STARTUP_FAILED';
      const errorMessage = error instanceof Error ? error.message : String(error);
      mainLog.fatal('TideHand workspace failed to start', { error }, { errRef: `lifecycle/${errorCode}` });
      startAttempts.markFailed('error', errorCode);
      const choice = await openStartupRecoveryWindow({
        root,
        logsDir,
        appVersion,
        gitCommit,
        language: initialLang,
        errorCode,
        errorMessage,
        consecutiveFailures: startAttempts.summary().consecutiveFailures + 1,
      });
      if (choice === 'quit') {
        startAttempts.markQuitting();
        app.quit();
        return;
      }
      startAttempts.resetFailures();
    }
  }

  const remoteClientVault = createFileEncryptedSecretVault(userDataDir, {
    isAvailable: () => safeStorage.isAsyncEncryptionAvailable(),
    encrypt: (plaintext) => safeStorage.encryptStringAsync(plaintext),
    decrypt: (ciphertext) => safeStorage.decryptStringAsync(ciphertext),
  });
  const remoteClientStorage = createDesktopRemoteClientStorage({
    userDataDir,
    secrets: remoteClientVault,
  });
  const resolveElectronSystemProxy = (targetUrl: string) =>
    resolveSystemProxyForUrl(targetUrl, {
      resolveProxy: (url) => session.defaultSession.resolveProxy(url),
    });
  remoteClients = createDesktopRemoteClientPool({
    storage: remoteClientStorage,
    appVersion,
    getProxyMode: () => host?.getRelayProxyMode() ?? 'auto',
    resolveSystemProxy: resolveElectronSystemProxy,
    onChange: () => notifyRenderer({ scopes: ['remote_clients'] }),
    onActiveHostOnline: () => notifyRenderer({ hostContextChanged: true }),
    onRemoteTopicEvent: (hostId, event) => {
      if (remoteClients?.activeHostId !== hostId) return;
      const dispatch = mapRemoteTopicEventToRendererDispatch(hostId, event);
      if (dispatch.runtime) {
        broadcastToWindows({ runtime: dispatch.runtime });
        workbench.onRemoteRuntimeEvent(dispatch.runtime.type);
      }
      if (dispatch.scopes && dispatch.scopes.length > 0) {
        notifyRenderer({ scopes: dispatch.scopes, remoteOnly: true });
      }
    },
    onHostRevoked: () => notifyRenderer({ hostContextChanged: true }),
    onConnectOutcome: (info) => {
      host?.telemetry.recordEvent(buildRemoteConnectHealthEvent(info));
    },
  });
  hostRouter = createHostRouter({
    localInvoke: (action, input) => host!.invoke(action, input),
    remoteClients,
    pickOpenFile: async (kind) => {
      const choice = await dialog.showOpenDialog({
        properties: [kind === 'directory' ? 'openDirectory' : 'openFile'],
      });
      return choice.canceled ? undefined : choice.filePaths[0];
    },
    pickOpenFiles: async () => {
      const choice = await dialog.showOpenDialog({ properties: ['openFile', 'multiSelections'] });
      return choice.canceled ? [] : choice.filePaths;
    },
    pickSaveFile: async (defaultName) => {
      const choice = await dialog.showSaveDialog({ defaultPath: defaultName });
      return choice.canceled ? undefined : choice.filePath;
    },
    onContextChanged: () => {
      workbench.onHostContextChanged();
      notifyRenderer({ hostContextChanged: true });
    },
  });

  wakeCoordinator = createDesktopWakeCoordinator({
    getHost: () => host,
    getRemoteClients: () => remoteClients,
    resetModelProxyCache,
    syncTrayState,
    isOnline: () => net.isOnline(),
    getSystemIdleTimeSec: () => powerMonitor.getSystemIdleTime(),
    isScreenLocked: () => {
      try {
        return powerMonitor.getSystemIdleState(1) === 'locked';
      } catch {
        return false;
      }
    },
  });

  app.on('child-process-gone', (_event, details) => {
    const errRef = `child/${details.reason.toUpperCase().replace(/[^A-Z0-9_.-]+/g, '_')}`;
    processLog.error(
      'Electron child process gone',
      { type: details.type, reason: details.reason, exitCode: details.exitCode },
      { errRef: `child/${details.reason}` },
    );
    if (details.reason !== 'clean-exit' && details.reason !== 'killed') {
      void host?.telemetry.captureException(
        new Error(`Child process gone (${details.type}): ${details.reason} (exitCode=${details.exitCode})`),
        { mechanism: 'electron.child_process_gone', handled: false, level: 'error', errRef },
      );
    }
  });

  workbench.startAppLock();
  createWindow();
  startAttempts.markFinished();
  const desktopReadyMs = Date.now() - startupStartedAt;
  host.diagnostics.trace.record({ category: 'startup', name: 'desktop.ready', durationMs: desktopReadyMs, ok: true });
  host.telemetry.recordEvent(
    buildStartupHealthEvent({
      startKind: 'cold',
      readyMs: desktopReadyMs,
      rosetta: host.diagnostics.getState().rosettaTranslated,
    }),
  );

  // Defer non-window-blocking subsystems until after the main window has been created and begins loading.
  deferredStartup = scheduleDeferredStartup(
    [
      { label: 'workspace watchers', run: () => host?.startWatchers() },
      { label: 'remote clients', run: () => remoteClients?.start() },
      {
        label: 'desktop tray',
        run: () => {
          tray = createManagedDesktopTray({
            platform: process.platform,
            resourcesPath: process.resourcesPath,
            mainDir: __dirname,
            cwd: process.cwd(),
            isAppLocked: () => workbench.isAppLocked(),
            ensureAndFocusMainWindow,
            openPath,
            toggleSchedules: () => {
              if (!host) return;
              if (host.isAwake()) host.pause();
              else host.resume();
              syncTrayState();
            },
            checkForUpdates: () => void host?.updates.checkForUpdates(),
            quit: () => app.quit(),
          });
          syncTrayState();
        },
      },
      {
        label: 'desktop overlays',
        run: () => {
          workbench.startOverlays();
          deepLinkDispatcher.flushPendingMiniDockAsk();
        },
      },
      { label: 'background update polling', run: () => host?.updates.startBackgroundPolling() },
      {
        label: 'idle update timer',
        run: () => {
          idleUpdateTimer = setInterval(() => {
            void host?.updates.maybeInstallOnIdle().catch(() => {
              // Ignore idle update check failures; next interval retries.
            });
          }, 60_000);
          idleUpdateTimer.unref?.();
        },
      },
    ],
    {
      isQuitting: () => quitting,
      onError: (label, error) => mainLog.error(`Failed to start ${label} after window creation`, { error }),
    },
  );

  nativeTheme.on('updated', () => {
    syncNativeThemeAndWindow();
    if (appearance && appearance.getPreference().mode === 'auto') {
      broadcastToWindows({ appearance: appearance.getSnapshot() });
    }
  });
  if (wakeCoordinator) bindWakePowerMonitor(wakeCoordinator, powerMonitor);
  app.on('activate', () => {
    if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  });
  (app as unknown as NodeJS.EventEmitter).on('hide', () => workbench.onAppHiddenOrMinimized());
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('open-url', (event, url) => {
    event.preventDefault();
    openDeepLink(url);
  });
  app.on('second-instance', (_event, argv) => {
    const deepLinkArg = argv.find((arg) => arg.startsWith('tidehand://'));
    if (deepLinkArg) {
      openDeepLink(deepLinkArg);
      return;
    }
    if (app.isReady()) ensureAndFocusMainWindow();
  });
  void app.whenReady().then(() => startDesktopApp());
}

app.on('before-quit', (event) => {
  if (quittingForUpdate) return;
  deferredStartup?.cancel();
  deferredStartup = undefined;
  if (idleUpdateTimer) {
    clearInterval(idleUpdateTimer);
    idleUpdateTimer = undefined;
  }
  startAttempts?.markQuitting();
  wakeCoordinator?.dispose();
  disposeElectronMediaCodecs();
  tray?.destroy();
  workbench.dispose();
  appearance?.close();
  remoteClients?.stop();
  if (mainWindow && !mainWindow.isDestroyed()) {
    const normal = mainWindow.getNormalBounds();
    boundsStore.flush({
      x: normal.x,
      y: normal.y,
      width: normal.width,
      height: normal.height,
      isMaximized: mainWindow.isMaximized(),
    });
  } else {
    boundsStore.flush();
  }
  if (!host || quitting) return;
  event.preventDefault();
  quitting = true;
  host.diagnostics.markShutdownBegin('before-quit');
  void runBoundedShutdown(
    async () => {
      const results = await Promise.allSettled([
        host!.shutdown(),
        appIconController?.flushPendingPersistence(),
        modelTransport.close(),
      ]);
      if (results[0].status === 'rejected') throw results[0].reason;
    },
    SHUTDOWN_TIMEOUT_MS,
    () => {
      mainLog.fatal('Host shutdown exceeded timeout; forcing process exit', { timeoutMs: SHUTDOWN_TIMEOUT_MS });
      app.exit(1);
    },
  ).then((result) => {
    if (result.error) {
      mainLog.error('TideHand workspace failed to close cleanly', { error: result.error });
    }
    if (!result.timedOut) app.quit();
  });
});

app.on('window-all-closed', () => {
  if (!(host ? host.getBehavior().keepRunningInBackground : false)) app.quit();
});
