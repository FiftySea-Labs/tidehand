import type {
  BrowserDockBounds,
  BrowserDockHostMode,
  BrowserDockState,
  BrowserTabSummary,
  BrowserTakeoverState,
  ResolvedBrowserProfile,
} from './types';
import { normalizeDockNavigationUrl, scaleDomBoundsForWebContentsView } from './electron-dock-math';
import { isAllowedBrowserViewUrl } from './tab-guards';

export interface DockableLiveViewEntry {
  tabId: string;
  profileKey: string;
  hostMode: BrowserDockHostMode;
  view: Electron.WebContentsView;
}

export interface ElectronDockDeps<TEntry extends DockableLiveViewEntry> {
  getViews: () => Iterable<TEntry>;
  getViewById: (tabId: string) => TEntry | undefined;
  getProfileViews: (profileKey: string) => TEntry[];
  getActiveTabId: (profileKey: string) => string | undefined;
  setActiveTabId: (profileKey: string, tabId: string) => void;
  getProfile: (profileKey: string) => ResolvedBrowserProfile | undefined;
  setProfile: (profile: ResolvedBrowserProfile) => void;
  getTakeover: (profileKey: string) => BrowserTakeoverState | undefined;
  setTakeover: (profileKey: string, state: BrowserTakeoverState) => void;
  listTabs: (profileKey: string) => BrowserTabSummary[];
  configurePartition: (profile: ResolvedBrowserProfile) => Promise<void>;
  createTab: (profile: ResolvedBrowserProfile, url?: string, activate?: boolean) => TEntry;
  restoreDormantTab: (tabId: string, profile: ResolvedBrowserProfile) => boolean;
  closeTab: (tabId: string) => void;
  touch: (entry: TEntry) => void;
  removeFromAllHosts: (entry: TEntry) => void;
  parkEntry: (entry: TEntry) => void;
  getDetachedWindow: () => { window: Electron.BrowserWindow | null; profileKey: string | null };
  closeDetachedWindowKeepingTabs: () => void;
  openDetachedWindow: (
    profile: ResolvedBrowserProfile,
    options?: { url?: string; focus?: boolean; takeover?: BrowserTakeoverState },
  ) => Promise<void>;
  onStateChanged?: () => void;
}

/**
 * Coordinates the main-window embedded browser split dock (`'docked'` host mode)
 * and seamless view migration across `'parked'`, `'docked'`, and `'detached'` hosts
 * without reloading pages, dropping cookies, or breaking Playwright CDP sessions.
 */
export function createElectronDockController<TEntry extends DockableLiveViewEntry>(deps: ElectronDockDeps<TEntry>) {
  let dockHostWindow: Electron.BrowserWindow | null = null;
  let dockHostCleanup: (() => void) | null = null;
  let dockProfileKey: string | null = null;
  let dockAttached = false;
  let dockVisible = false;
  let dockBounds: BrowserDockBounds = { x: 0, y: 0, width: 0, height: 0 };

  function getActiveEntryForProfile(profileKey: string): TEntry | undefined {
    const activeTabId = deps.getActiveTabId(profileKey);
    const pViews = deps.getProfileViews(profileKey);
    const activeEntry = pViews.find((v) => v.tabId === activeTabId) ?? pViews[0];
    if (activeEntry) deps.setActiveTabId(profileKey, activeEntry.tabId);
    return activeEntry;
  }

  function restoreDockHostFocusIfNeeded(entry?: TEntry) {
    if (!entry || !dockHostWindow || dockHostWindow.isDestroyed()) return;
    const wc = entry.view.webContents;
    if (!wc.isDestroyed() && typeof wc.isFocused === 'function' && wc.isFocused()) {
      try {
        dockHostWindow.webContents.focus();
      } catch {
        // Best-effort focus restoration to host window.
      }
    }
  }

  function removeFromDockHost(entry: TEntry) {
    if (!dockHostWindow || dockHostWindow.isDestroyed()) return;
    try {
      dockHostWindow.contentView.removeChildView(entry.view);
    } catch {
      // Ignore if view was not attached to dock host.
    }
  }

  function syncDockLayout() {
    if (!dockAttached || !dockProfileKey || !dockHostWindow || dockHostWindow.isDestroyed()) return;
    const activeEntry = getActiveEntryForProfile(dockProfileKey);
    const zoom =
      typeof dockHostWindow.webContents.getZoomFactor === 'function' ? dockHostWindow.webContents.getZoomFactor() : 1;
    const scaled = scaleDomBoundsForWebContentsView(dockBounds, zoom);
    const canShow = dockVisible && scaled.width > 0 && scaled.height > 0;
    for (const entry of deps.getViews()) {
      if (entry === activeEntry) {
        if (entry.hostMode !== 'docked') {
          deps.removeFromAllHosts(entry);
          try {
            dockHostWindow.contentView.addChildView(entry.view);
          } catch {
            // Ignore duplicate addChildView errors.
          }
          entry.hostMode = 'docked';
        }
        if (!canShow) restoreDockHostFocusIfNeeded(entry);
        entry.view.setBounds(scaled);
        entry.view.setVisible(canShow);
        if (!entry.view.webContents.isDestroyed()) {
          entry.view.webContents.setAudioMuted(!canShow);
          if (typeof entry.view.webContents.invalidate === 'function') entry.view.webContents.invalidate();
        }
        if (canShow) deps.touch(entry);
      } else if (entry.hostMode === 'docked') {
        restoreDockHostFocusIfNeeded(entry);
        deps.parkEntry(entry);
      }
    }
  }

  function reParkDockedViews(notify = true) {
    let changed = dockAttached || dockVisible;
    for (const entry of deps.getViews()) {
      if (entry.hostMode === 'docked') {
        restoreDockHostFocusIfNeeded(entry);
        deps.parkEntry(entry);
        changed = true;
      }
    }
    dockAttached = false;
    dockVisible = false;
    if (changed && notify) deps.onStateChanged?.();
  }

  function getDockState(fallbackProfile?: ResolvedBrowserProfile): BrowserDockState {
    const detached = deps.getDetachedWindow();
    const detachedOpen = Boolean(detached.window && !detached.window.isDestroyed() && detached.profileKey);
    const key = dockProfileKey ?? detached.profileKey ?? fallbackProfile?.key ?? null;
    const profile = (key ? deps.getProfile(key) : undefined) ?? fallbackProfile;
    const tabs = key ? deps.listTabs(key) : [];
    const activeTab = tabs.find((t) => t.active) ?? tabs[0];
    const hostMode: BrowserDockHostMode = dockAttached ? 'docked' : detachedOpen ? 'detached' : 'parked';
    return {
      open: dockAttached,
      visible: dockAttached && dockVisible,
      hostMode,
      profileKey: key,
      profileName: profile?.name ?? 'Default',
      profileColor: profile?.color ?? 'coral',
      activeTabId: activeTab?.tabId ?? null,
      url: activeTab?.url ?? '',
      title: activeTab?.title ?? '',
      loading: activeTab?.loading ?? false,
      canGoBack: activeTab?.canGoBack ?? false,
      canGoForward: activeTab?.canGoForward ?? false,
      takeover: (key ? deps.getTakeover(key) : undefined) ?? { active: false },
      tabs,
      detachedWindowOpen: detachedOpen,
      available: Boolean(dockHostWindow && !dockHostWindow.isDestroyed()),
    };
  }

  function setDockHostWindow(win: Electron.BrowserWindow | null) {
    if (dockHostWindow === win) return;
    if (dockHostCleanup) {
      dockHostCleanup();
      dockHostCleanup = null;
    }
    if (dockHostWindow) {
      reParkDockedViews(false);
    }
    dockHostWindow = win && !win.isDestroyed() ? win : null;
    if (!dockHostWindow) {
      deps.onStateChanged?.();
      return;
    }
    const targetWin = dockHostWindow;
    const onNavigate = (_event: Electron.Event, _url: string, _isInPlace: boolean, isMainFrame: boolean) => {
      if (isMainFrame) reParkDockedViews(true);
    };
    const onGone = () => reParkDockedViews(true);
    const onClose = () => reParkDockedViews(true);
    const onClosed = () => {
      if (dockHostWindow === targetWin) {
        reParkDockedViews(false);
        dockHostWindow = null;
        dockHostCleanup = null;
        deps.onStateChanged?.();
      }
    };
    const onZoom = () => syncDockLayout();
    targetWin.webContents.on('did-start-navigation', onNavigate);
    targetWin.webContents.on('render-process-gone', onGone);
    targetWin.webContents.on('zoom-changed', onZoom);
    targetWin.on('close', onClose);
    targetWin.on('closed', onClosed);
    dockHostCleanup = () => {
      if (!targetWin.isDestroyed()) {
        if (!targetWin.webContents.isDestroyed()) {
          targetWin.webContents.removeListener('did-start-navigation', onNavigate);
          targetWin.webContents.removeListener('render-process-gone', onGone);
          targetWin.webContents.removeListener('zoom-changed', onZoom);
        }
        targetWin.removeListener('close', onClose);
        targetWin.removeListener('closed', onClosed);
      }
    };
  }

  async function attachDock(
    profile: ResolvedBrowserProfile,
    opts?: {
      bounds?: BrowserDockBounds;
      url?: string;
      visible?: boolean;
      takeover?: BrowserTakeoverState;
    },
  ): Promise<BrowserDockState> {
    deps.setProfile(profile);
    await deps.configurePartition(profile);
    if (opts?.takeover) deps.setTakeover(profile.key, opts.takeover);

    // If a standalone detached window is open, migrate its views out cleanly before docking.
    const detached = deps.getDetachedWindow();
    if (detached.window && !detached.window.isDestroyed()) {
      deps.closeDetachedWindowKeepingTabs();
    }

    if (deps.getProfileViews(profile.key).length === 0) {
      deps.createTab(profile, opts?.url ?? 'about:blank', true);
    } else if (opts?.url) {
      const normalized = normalizeDockNavigationUrl(opts.url);
      if (normalized && isAllowedBrowserViewUrl(normalized)) {
        const active = getActiveEntryForProfile(profile.key);
        if (active && !active.view.webContents.isDestroyed()) {
          void active.view.webContents.loadURL(normalized).catch(() => {
            // Ignore navigation interruptions during dock attach.
          });
        }
      }
    }

    dockProfileKey = profile.key;
    dockAttached = Boolean(dockHostWindow && !dockHostWindow.isDestroyed());
    dockVisible = dockAttached && opts?.visible !== false;
    if (opts?.bounds) dockBounds = opts.bounds;
    syncDockLayout();
    deps.onStateChanged?.();
    return getDockState(profile);
  }

  function updateDockBounds(bounds: BrowserDockBounds): BrowserDockState {
    dockBounds = bounds;
    syncDockLayout();
    return getDockState();
  }

  function setDockVisible(visible: boolean): BrowserDockState {
    dockVisible = Boolean(visible) && dockAttached;
    syncDockLayout();
    return getDockState();
  }

  async function detachDock(fallbackProfile?: ResolvedBrowserProfile): Promise<BrowserDockState> {
    const key = dockProfileKey ?? fallbackProfile?.key;
    const profile = (key ? deps.getProfile(key) : undefined) ?? fallbackProfile;
    reParkDockedViews(false);
    if (profile) {
      await deps.openDetachedWindow(profile, {
        focus: true,
        takeover: deps.getTakeover(profile.key),
      });
    }
    deps.onStateChanged?.();
    return getDockState(profile);
  }

  function closeDock(options?: { includeDetached?: boolean }): BrowserDockState {
    let detachedClosed = false;
    if (options?.includeDetached) {
      const detached = deps.getDetachedWindow();
      if (detached.window && !detached.window.isDestroyed()) {
        deps.closeDetachedWindowKeepingTabs();
        detachedClosed = true;
      }
    }
    reParkDockedViews(!detachedClosed);
    if (detachedClosed) deps.onStateChanged?.();
    return getDockState();
  }

  async function captureDockSnapshot(): Promise<string | null> {
    if (!dockAttached || !dockProfileKey) return null;
    const active = getActiveEntryForProfile(dockProfileKey);
    if (!active) return null;
    const wc = active.view.webContents;
    if (wc.isDestroyed() || typeof wc.capturePage !== 'function') return null;
    try {
      const image = await wc.capturePage();
      if (!image || (typeof image.isEmpty === 'function' && image.isEmpty())) return null;
      if (typeof image.toJPEG === 'function') {
        const buf = image.toJPEG(72);
        if (buf && buf.length > 0) return `data:image/jpeg;base64,${buf.toString('base64')}`;
      }
      if (typeof image.toDataURL === 'function') {
        const url = image.toDataURL();
        return url || null;
      }
      return null;
    } catch {
      return null;
    }
  }

  function dockNavigate(action: 'url' | 'back' | 'forward' | 'reload' | 'newTab', rawUrl?: string): BrowserDockState {
    if (!dockProfileKey) return getDockState();
    const profile = deps.getProfile(dockProfileKey);
    if (!profile) return getDockState();
    const active = getActiveEntryForProfile(dockProfileKey);
    if (action === 'back' && active && !active.view.webContents.isDestroyed() && active.view.webContents.canGoBack()) {
      active.view.webContents.goBack();
    } else if (
      action === 'forward' &&
      active &&
      !active.view.webContents.isDestroyed() &&
      active.view.webContents.canGoForward()
    ) {
      active.view.webContents.goForward();
    } else if (action === 'reload' && active && !active.view.webContents.isDestroyed()) {
      active.view.webContents.reload();
    } else if (action === 'newTab') {
      deps.createTab(profile, 'about:blank', true);
    } else if (action === 'url' && rawUrl) {
      const normalized = normalizeDockNavigationUrl(rawUrl);
      if (normalized && isAllowedBrowserViewUrl(normalized)) {
        if (active && !active.view.webContents.isDestroyed()) {
          void active.view.webContents.loadURL(normalized).catch(() => {
            // Ignore aborted user navigations.
          });
        } else {
          deps.createTab(profile, normalized, true);
        }
      }
    }
    syncDockLayout();
    deps.onStateChanged?.();
    return getDockState(profile);
  }

  function dockSelectTab(tabId: string): BrowserDockState {
    if (!dockProfileKey) return getDockState();
    const profile = deps.getProfile(dockProfileKey);
    if (!profile) return getDockState();
    const live = deps.getViewById(tabId);
    if (live && live.profileKey === dockProfileKey) {
      deps.setActiveTabId(dockProfileKey, tabId);
      syncDockLayout();
      deps.onStateChanged?.();
    } else if (deps.restoreDormantTab(tabId, profile)) {
      syncDockLayout();
      deps.onStateChanged?.();
    }
    return getDockState(profile);
  }

  function dockCloseTab(tabId: string): BrowserDockState {
    if (!dockProfileKey) return getDockState();
    const live = deps.getViewById(tabId);
    if (live && live.profileKey === dockProfileKey) {
      deps.closeTab(tabId);
      syncDockLayout();
    }
    return getDockState();
  }

  function dispose() {
    if (dockHostCleanup) {
      dockHostCleanup();
      dockHostCleanup = null;
    }
    reParkDockedViews(false);
    dockHostWindow = null;
    dockProfileKey = null;
  }

  return {
    getHostWindow: () => dockHostWindow,
    getProfileKey: () => dockProfileKey,
    isAttached: () => dockAttached,
    isVisible: () => dockAttached && dockVisible,
    isProfileWatched: (profileKey: string) =>
      Boolean(
        dockAttached && dockVisible && dockProfileKey === profileKey && dockHostWindow && !dockHostWindow.isDestroyed(),
      ),
    isActiveDockedEntry: (entry: TEntry) =>
      Boolean(
        dockAttached && dockProfileKey === entry.profileKey && deps.getActiveTabId(entry.profileKey) === entry.tabId,
      ),
    removeFromDockHost,
    restoreDockHostFocusIfNeeded,
    syncDockLayout,
    reParkDockedViews,
    setDockHostWindow,
    attachDock,
    updateDockBounds,
    setDockVisible,
    detachDock,
    closeDock,
    captureDockSnapshot,
    getDockState,
    dockNavigate,
    dockSelectTab,
    dockCloseTab,
    dispose,
  };
}
