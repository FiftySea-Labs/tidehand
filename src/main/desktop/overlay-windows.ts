import { randomUUID } from 'node:crypto';
import { app, BrowserWindow, screen, type WebContents } from 'electron';
import type { HostResponse } from '../../shared/host';
import type {
  OverlayActionableItem,
  OverlayActiveRunSummary,
  OverlayKind,
  OverlayStateSnapshot,
} from '../../shared/overlay';
import { getDisplayNotchMetrics } from '../platform/system-permissions/macos-native-bridge';
import { PointerForwardingGate, type ScreenRect } from './pointer-forwarding-gate';

export const ISLAND_COLLAPSED_WIDTH = 340;
export const ISLAND_COLLAPSED_HEIGHT = 48;
export const ISLAND_EXPANDED_WIDTH = 384;
export const ISLAND_EXPANDED_HEIGHT = 340;

export const MINI_DOCK_WIDTH = 480;
export const MINI_DOCK_HEIGHT = 520;

const CRASH_REBUILD_MAX_COUNT = 3;
const CRASH_REBUILD_WINDOW_MS = 60_000;
const ISLAND_IDLE_HIDE_DELAY_MS = 3_000;
const WINDOWS_TOPMOST_HEAL_INTERVAL_MS = 2_000;

/**
 * Rolling-window rate limiter for auxiliary overlay crash recovery:
 * allows at most `maxRebuilds` (default 3) rebuilds within `windowMs` (default 60s),
 * preventing infinite crash-flicker loops on broken GPU drivers.
 */
export class CrashRebuildLimiter {
  private readonly maxRebuilds: number;
  private readonly windowMs: number;
  private readonly timestamps: number[] = [];

  constructor(options: { maxRebuilds?: number; windowMs?: number } = {}) {
    this.maxRebuilds = options.maxRebuilds ?? CRASH_REBUILD_MAX_COUNT;
    this.windowMs = options.windowMs ?? CRASH_REBUILD_WINDOW_MS;
  }

  recordAndCanRebuild(nowMs = Date.now()): boolean {
    const cutoff = nowMs - this.windowMs;
    while (this.timestamps.length > 0 && this.timestamps[0]! <= cutoff) {
      this.timestamps.shift();
    }
    if (this.timestamps.length >= this.maxRebuilds) {
      return false;
    }
    this.timestamps.push(nowMs);
    return true;
  }

  recentCount(nowMs = Date.now()): number {
    const cutoff = nowMs - this.windowMs;
    return this.timestamps.filter((t) => t > cutoff).length;
  }

  reset(): void {
    this.timestamps.length = 0;
  }
}

export interface IslandVisibilityInput {
  statusIslandEnabled: boolean;
  pinned: boolean;
  expanded: boolean;
  activeRunCount: number;
  actionableCount: number;
}

/**
 * Deterministic visibility state machine for the Top Status Island:
 * - Visible immediately when enabled and active/actionable/pinned.
 * - Auto-hides 3s after returning idle (unless pinned or expanded).
 * - Hides immediately when disabled in Settings.
 */
export class StatusIslandVisibilityController {
  private readonly idleHideDelayMs: number;
  private readonly onVisibilityChange: (visible: boolean) => void;
  private readonly setTimeoutFn: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimeoutFn: (timer: ReturnType<typeof setTimeout>) => void;

  private visible = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: {
    idleHideDelayMs?: number;
    onVisibilityChange: (visible: boolean) => void;
    setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
    clearTimeoutFn?: (timer: ReturnType<typeof setTimeout>) => void;
  }) {
    this.idleHideDelayMs = options.idleHideDelayMs ?? ISLAND_IDLE_HIDE_DELAY_MS;
    this.onVisibilityChange = options.onVisibilityChange;
    this.setTimeoutFn = options.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimeoutFn = options.clearTimeoutFn ?? ((t) => clearTimeout(t));
  }

  isVisible(): boolean {
    return this.visible;
  }

  hasPendingIdleHide(): boolean {
    return this.idleTimer !== null;
  }

  update(input: IslandVisibilityInput): boolean {
    if (!input.statusIslandEnabled && !input.pinned) {
      this.clearIdleTimer();
      this.setVisible(false);
      return this.visible;
    }

    const shouldStayShown = input.pinned || input.expanded || input.activeRunCount > 0 || input.actionableCount > 0;

    if (shouldStayShown) {
      this.clearIdleTimer();
      this.setVisible(true);
      return this.visible;
    }

    if (this.visible && this.idleTimer === null) {
      this.idleTimer = this.setTimeoutFn(() => {
        this.idleTimer = null;
        this.setVisible(false);
      }, this.idleHideDelayMs);
    }
    return this.visible;
  }

  hideImmediately(): void {
    this.clearIdleTimer();
    this.setVisible(false);
  }

  dispose(): void {
    this.clearIdleTimer();
    this.visible = false;
  }

  private setVisible(next: boolean): void {
    if (this.visible === next) return;
    this.visible = next;
    this.onVisibilityChange(next);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      this.clearTimeoutFn(this.idleTimer);
      this.idleTimer = null;
    }
  }
}

export type QuickDecideGuardResult =
  | { allowed: true; item: OverlayActionableItem }
  | { allowed: false; code: 'NOT_FOUND' | 'HIGH_RISK_REQUIRES_MAIN_WINDOW'; route?: string };

/**
 * Enforces the safety boundary for inline Status Island decisions:
 * only low/medium-risk `attention_approval` items may be decided inline;
 * high-risk approvals, interactive inputs, handoffs, and switch offers MUST open the main window.
 */
export function resolveOverlayQuickDecideGuard(
  items: readonly OverlayActionableItem[],
  approvalId: string,
): QuickDecideGuardResult {
  const item = items.find((entry) => entry.approvalId === approvalId || entry.id === approvalId);
  if (!item) {
    return { allowed: false, code: 'NOT_FOUND' };
  }
  if (item.kind !== 'attention_approval' || item.riskLevel === 'high') {
    return { allowed: false, code: 'HIGH_RISK_REQUIRES_MAIN_WINDOW', route: item.route };
  }
  return { allowed: true, item };
}

export function computeStatusIslandBounds(
  workArea: ScreenRect,
  expanded: boolean,
  notchTopInset = 0,
  displayBoundsY = 0,
): ScreenRect {
  const width = expanded ? ISLAND_EXPANDED_WIDTH : ISLAND_COLLAPSED_WIDTH;
  const height = expanded ? ISLAND_EXPANDED_HEIGHT : ISLAND_COLLAPSED_HEIGHT;
  const x = Math.round(workArea.x + (workArea.width - width) / 2);
  const y = Math.round(Math.max(workArea.y, displayBoundsY + notchTopInset) + 4);
  return { x, y, width, height };
}

export function computeMiniDockBounds(
  workArea: ScreenRect,
  rememberedRelative?: { rx: number; ry: number },
): ScreenRect {
  const width = Math.min(MINI_DOCK_WIDTH, Math.max(320, workArea.width - 24));
  const height = Math.min(MINI_DOCK_HEIGHT, Math.max(360, workArea.height - 48));
  let x: number;
  let y: number;
  if (rememberedRelative) {
    x = Math.round(workArea.x + rememberedRelative.rx * Math.max(0, workArea.width - width));
    y = Math.round(workArea.y + rememberedRelative.ry * Math.max(0, workArea.height - height));
  } else {
    x = Math.round(workArea.x + (workArea.width - width) / 2);
    y = Math.round(workArea.y + Math.min(84, Math.max(24, Math.round(workArea.height * 0.12))));
  }
  const clampedX = Math.max(workArea.x + 8, Math.min(x, workArea.x + workArea.width - width - 8));
  const clampedY = Math.max(workArea.y + 8, Math.min(y, workArea.y + workArea.height - height - 8));
  return { x: clampedX, y: clampedY, width, height };
}

export interface OverlayStatusSource {
  statusIslandEnabled: boolean;
  activeHostId: string;
  activeHostName?: string;
  activeRunCount: number;
  activeRunSummaries: OverlayActiveRunSummary[];
  actionableItems: OverlayActionableItem[];
}

export interface OverlayWindowsControllerDeps {
  rendererFile: string;
  devServerUrl?: string;
  preloadPath: string;
  readStatus: () => OverlayStatusSource;
  resolveLiveAttentionItem?: (approvalId: string, hostId: string) => Promise<OverlayActionableItem | null>;
  invokeActiveHost: (action: string, input: Record<string, unknown>) => Promise<HostResponse>;
  invokeForHost?: (hostId: string, action: string, input: Record<string, unknown>) => Promise<HostResponse>;
  focusMainWindow: (route?: string) => void;
  hasFocusedPrimaryWindow: () => boolean;
  hasVisiblePrimaryWindow?: () => boolean;
  sanitizeRoute: (raw: unknown) => string | undefined;
  isQuitting: () => boolean;
  onLog?: (level: 'warn' | 'error', message: string, meta?: Record<string, unknown>) => void;
}

/**
 * Manages TideHand's two transparent frameless auxiliary overlay windows
 * (`#overlay/island` and `#overlay/mini-dock`) isolated from primary desktop windows.
 */
export class OverlayWindowsController {
  private readonly deps: OverlayWindowsControllerDeps;
  private readonly auxiliaryWindows = new Set<BrowserWindow>();
  private readonly islandLimiter = new CrashRebuildLimiter();
  private readonly miniDockLimiter = new CrashRebuildLimiter();
  private readonly islandVisibility: StatusIslandVisibilityController;
  private readonly miniDockRelativePosByDisplay = new Map<number, { rx: number; ry: number }>();

  private islandWindow: BrowserWindow | null = null;
  private miniDockWindow: BrowserWindow | null = null;
  private islandGate: PointerForwardingGate | null = null;
  private winTopmostHealTimer: ReturnType<typeof setInterval> | null = null;
  private miniDockShownAt = 0;

  private islandPinned = false;
  private islandExpanded = false;
  private miniDockOpen = false;
  private statusIslandEnabled = true;
  private disposed = false;

  private lastState: OverlayStateSnapshot;

  constructor(deps: OverlayWindowsControllerDeps) {
    this.deps = deps;
    const initial = this.readSnapshot();
    this.statusIslandEnabled = initial.statusIslandEnabled;
    this.lastState = initial;
    this.islandVisibility = new StatusIslandVisibilityController({
      onVisibilityChange: (visible) => this.applyIslandWindowVisibility(visible),
    });
  }

  /**
   * Returns the set of auxiliary overlay windows (kept strictly separate from primary windows).
   */
  getAuxiliaryWindows(): ReadonlySet<BrowserWindow> {
    return this.auxiliaryWindows;
  }

  /**
   * Returns true if the given WebContents belongs to one of the auxiliary overlay windows.
   */
  isAuxiliaryWebContents(contents: WebContents): boolean {
    for (const win of this.auxiliaryWindows) {
      if (!win.isDestroyed() && win.webContents === contents) {
        return true;
      }
    }
    return false;
  }

  /**
   * Broadcasts appearance, language, or sanitized change-scope updates to live auxiliary windows.
   * Strictly omits `navigate` and `pairUri` so auxiliary windows stay isolated from main navigation.
   */
  broadcastAppearanceOrLanguage(payload: Record<string, unknown>): void {
    const sanitized: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(payload)) {
      if (key === 'navigate' || key === 'pairUri') continue;
      sanitized[key] = value;
    }
    for (const win of this.auxiliaryWindows) {
      if (win.isDestroyed()) continue;
      const contents = win.webContents;
      if (!contents || contents.isDestroyed() || contents.isLoadingMainFrame()) continue;
      contents.send('tidehand:changed', sanitized);
    }
  }

  getState(): OverlayStateSnapshot {
    return this.lastState;
  }

  setStatusIslandEnabled(enabled: boolean): void {
    this.statusIslandEnabled = enabled;
    if (!enabled) {
      this.islandPinned = false;
      this.islandExpanded = false;
    }
    this.syncStatus();
  }

  toggleStatusIsland(): void {
    if (this.disposed) return;
    if (this.islandVisibility.isVisible() && this.islandPinned) {
      this.islandPinned = false;
      this.islandExpanded = false;
      this.islandVisibility.hideImmediately();
    } else {
      this.islandPinned = true;
    }
    this.syncStatus();
  }

  toggleMiniDock(): void {
    if (this.disposed) return;
    if (
      this.miniDockOpen &&
      this.miniDockWindow &&
      !this.miniDockWindow.isDestroyed() &&
      this.miniDockWindow.isVisible()
    ) {
      this.dismiss('mini-dock');
      return;
    }
    this.showMiniDock();
  }

  syncStatus(): void {
    if (this.disposed) return;
    const next = this.readSnapshot();
    this.lastState = next;
    this.islandVisibility.update({
      statusIslandEnabled: next.statusIslandEnabled,
      pinned: this.islandPinned,
      expanded: this.islandExpanded,
      activeRunCount: next.activeRunCount,
      actionableCount: next.actionableCount,
    });
    if (this.lastState.islandExpanded !== this.islandExpanded) {
      this.lastState = {
        ...this.lastState,
        islandExpanded: this.islandExpanded,
        updatedAt: Date.now(),
      };
    }
    this.pushStateToOverlays(this.lastState);
  }

  setInteractive(kind: OverlayKind, interactive: boolean, focusable = interactive): void {
    if (this.disposed) return;
    if (kind === 'island') {
      this.islandExpanded = interactive;
      this.resizeIslandWindow(interactive);
      this.islandGate?.setInteractive(interactive, focusable);
      if (interactive && focusable && this.islandWindow && !this.islandWindow.isDestroyed()) {
        this.islandWindow.focus();
      }
      this.syncStatus();
    }
  }

  focusMain(rawRoute?: unknown): void {
    const route = this.deps.sanitizeRoute(rawRoute);
    if (this.islandExpanded) {
      this.islandExpanded = false;
      this.resizeIslandWindow(false);
      this.islandGate?.setInteractive(false, false);
    }
    if (this.miniDockOpen) {
      this.hideMiniDock(false);
    }
    this.deps.focusMainWindow(route);
    this.syncStatus();
  }

  dismiss(kind: OverlayKind): void {
    if (kind === 'mini-dock') {
      this.hideMiniDock(true);
    } else {
      this.islandPinned = false;
      this.islandExpanded = false;
      this.resizeIslandWindow(false);
      this.islandGate?.setInteractive(false, false);
      this.islandVisibility.hideImmediately();
    }
    this.syncStatus();
  }

  async quickDecide(input: {
    approvalId?: unknown;
    expectedVersion?: unknown;
    decision?: unknown;
    hostId?: unknown;
  }): Promise<HostResponse> {
    const approvalId = typeof input.approvalId === 'string' ? input.approvalId.trim() : '';
    const decision = input.decision === 'allow' || input.decision === 'deny' ? input.decision : null;
    if (!approvalId || !decision) {
      return { ok: false, error: { code: 'INVALID_INPUT' } };
    }

    const currentSnapshot = this.readSnapshot();
    const requestedHostId = typeof input.hostId === 'string' && input.hostId.trim() ? input.hostId.trim() : undefined;
    const targetHostId = requestedHostId ?? currentSnapshot.activeHostId;
    if (requestedHostId && requestedHostId !== currentSnapshot.activeHostId) {
      return { ok: false, error: { code: 'HOST_CONTEXT_CHANGED' } };
    }

    let guard: QuickDecideGuardResult;
    if (this.deps.resolveLiveAttentionItem) {
      const liveItem = await this.deps.resolveLiveAttentionItem(approvalId, targetHostId);
      guard = resolveOverlayQuickDecideGuard(liveItem ? [liveItem] : [], approvalId);
    } else {
      this.lastState = currentSnapshot;
      guard = resolveOverlayQuickDecideGuard(currentSnapshot.actionableItems, approvalId);
    }

    if (!guard.allowed) {
      return {
        ok: false,
        error: {
          code: guard.code,
          ...(guard.route ? { details: { route: guard.route } } : {}),
        },
      };
    }

    const expectedVersion =
      typeof input.expectedVersion === 'number' ? input.expectedVersion : guard.item.expectedVersion;
    const respondPayload = {
      attentionId: guard.item.approvalId ?? approvalId,
      requestId: `overlay-${randomUUID()}`,
      decision,
      ...(typeof expectedVersion === 'number' ? { expectedVersion } : {}),
    };
    let res: HostResponse;
    if (this.deps.invokeForHost) {
      res = await this.deps.invokeForHost(targetHostId, 'attention.respond', respondPayload);
    } else {
      if (this.deps.readStatus().activeHostId !== targetHostId) {
        return { ok: false, error: { code: 'HOST_CONTEXT_CHANGED' } };
      }
      res = await this.deps.invokeActiveHost('attention.respond', respondPayload);
    }
    this.syncStatus();
    return res;
  }

  async handleIpcAction(action: string, input: unknown): Promise<HostResponse | undefined> {
    const data = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
    if (action === 'overlay.getState') {
      this.syncStatus();
      return { ok: true, value: this.getState() };
    }
    if (action === 'overlay.setInteractive') {
      const kind: OverlayKind = data.kind === 'mini-dock' ? 'mini-dock' : 'island';
      const interactive = Boolean(data.interactive);
      const focusable = typeof data.focusable === 'boolean' ? data.focusable : interactive;
      this.setInteractive(kind, interactive, focusable);
      return { ok: true, value: { kind, interactive, focusable } };
    }
    if (action === 'overlay.focusMain') {
      this.focusMain(data.route);
      return { ok: true, value: { ok: true } };
    }
    if (action === 'overlay.dismiss') {
      const kind: OverlayKind = data.kind === 'island' ? 'island' : 'mini-dock';
      this.dismiss(kind);
      return { ok: true, value: { ok: true } };
    }
    if (action === 'overlay.quickDecide') {
      return this.quickDecide({
        approvalId: data.approvalId,
        expectedVersion: data.expectedVersion,
        decision: data.decision,
        hostId: data.hostId,
      });
    }
    return undefined;
  }

  dispose(): void {
    this.disposed = true;
    this.islandVisibility.dispose();
    this.islandGate?.dispose();
    this.islandGate = null;
    this.stopWindowsTopmostHeal();
    for (const win of [...this.auxiliaryWindows]) {
      if (!win.isDestroyed()) {
        try {
          win.destroy();
        } catch {
          // Ignore destroy errors during app shutdown.
        }
      }
    }
    this.auxiliaryWindows.clear();
    this.islandWindow = null;
    this.miniDockWindow = null;
  }

  private readSnapshot(): OverlayStateSnapshot {
    const src = this.deps.readStatus();
    this.statusIslandEnabled = src.statusIslandEnabled;
    return {
      statusIslandEnabled: src.statusIslandEnabled,
      islandPinned: this.islandPinned,
      islandExpanded: this.islandExpanded,
      miniDockOpen: this.miniDockOpen,
      activeHostId: src.activeHostId,
      ...(src.activeHostName ? { activeHostName: src.activeHostName } : {}),
      activeRunCount: src.activeRunCount,
      actionableCount: src.actionableItems.length,
      activeRunSummaries: src.activeRunSummaries,
      actionableItems: src.actionableItems,
      updatedAt: Date.now(),
    };
  }

  private pushStateToOverlays(state: OverlayStateSnapshot): void {
    for (const win of this.auxiliaryWindows) {
      if (win.isDestroyed()) continue;
      const contents = win.webContents;
      if (!contents || contents.isDestroyed() || contents.isLoadingMainFrame()) continue;
      contents.send('tidehand:overlay-state', state);
    }
  }

  private loadOverlayRoute(win: BrowserWindow, kind: OverlayKind): void {
    const hash = kind === 'island' ? 'overlay/island' : 'overlay/mini-dock';
    const promise = this.deps.devServerUrl
      ? win.loadURL(`${this.deps.devServerUrl}#${hash}`)
      : win.loadFile(this.deps.rendererFile, { hash });
    void promise.catch((err) => {
      if (!this.deps.isQuitting() && !win.isDestroyed()) {
        this.deps.onLog?.('warn', `Overlay ${kind} failed to load`, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
  }

  private ensureIslandWindow(): BrowserWindow {
    if (this.islandWindow && !this.islandWindow.isDestroyed()) {
      return this.islandWindow;
    }
    const primary = screen.getPrimaryDisplay();
    const notch = getDisplayNotchMetrics();
    const bounds = computeStatusIslandBounds(primary.workArea, this.islandExpanded, notch.topInset, primary.bounds.y);
    const isMac = process.platform === 'darwin';

    const win = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      transparent: true,
      frame: false,
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false,
      show: false,
      backgroundColor: '#00000000',
      ...(isMac ? { type: 'panel' as const } : {}),
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        preload: this.deps.preloadPath,
      },
    });

    this.applyTopmostPolicy(win, 'island');
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    win.webContents.on('did-finish-load', () => {
      this.pushStateToOverlays(this.lastState);
    });
    win.webContents.on('render-process-gone', (_event, details) => {
      this.handleOverlayCrash('island', win, details.reason);
    });
    win.on('blur', () => {
      if (this.islandExpanded) {
        this.islandExpanded = false;
        this.resizeIslandWindow(false);
        this.islandGate?.setInteractive(false, false);
        this.syncStatus();
      } else if (this.islandGate?.getState().interactive) {
        this.islandGate.setInteractive(false, false);
      }
    });
    win.on('closed', () => {
      this.auxiliaryWindows.delete(win);
      if (this.islandWindow === win) {
        this.islandWindow = null;
        this.islandGate?.dispose();
        this.islandGate = null;
        this.stopWindowsTopmostHeal();
      }
    });

    this.islandWindow = win;
    this.auxiliaryWindows.add(win);

    this.islandGate?.dispose();
    this.islandGate = new PointerForwardingGate({
      getCursorScreenPoint: () => {
        try {
          return screen.getCursorScreenPoint();
        } catch {
          return null;
        }
      },
      getBounds: () => (win.isDestroyed() ? null : win.getBounds()),
      setIgnoreMouseEvents: (ignore, opts) => {
        if (!win.isDestroyed()) {
          win.setIgnoreMouseEvents(ignore, opts);
        }
      },
      setFocusable: (focusable) => {
        if (!win.isDestroyed() && typeof win.setFocusable === 'function') {
          win.setFocusable(focusable);
        }
      },
    });

    this.loadOverlayRoute(win, 'island');
    return win;
  }

  private resizeIslandWindow(expanded: boolean): void {
    const win = this.islandWindow;
    if (!win || win.isDestroyed()) return;
    const primary = screen.getPrimaryDisplay();
    const notch = getDisplayNotchMetrics();
    const bounds = computeStatusIslandBounds(primary.workArea, expanded, notch.topInset, primary.bounds.y);
    win.setBounds(bounds, false);
  }

  private getActiveDisplay(): Electron.Display {
    try {
      const cursor = screen.getCursorScreenPoint();
      return screen.getDisplayNearestPoint(cursor);
    } catch {
      return screen.getPrimaryDisplay();
    }
  }

  private applyIslandWindowVisibility(visible: boolean): void {
    if (this.disposed) return;
    if (visible) {
      const win = this.ensureIslandWindow();
      if (win.isDestroyed()) return;
      this.resizeIslandWindow(this.islandExpanded);
      this.applyTopmostPolicy(win, 'island');
      win.showInactive();
      this.islandGate?.start();
      this.startWindowsTopmostHeal();
      this.pushStateToOverlays(this.lastState);
      return;
    }

    const wasExpanded = this.islandExpanded;
    this.islandExpanded = false;
    this.islandGate?.setInteractive(false, false);
    this.islandGate?.stop();
    this.stopWindowsTopmostHeal();
    if (this.islandWindow && !this.islandWindow.isDestroyed()) {
      this.islandWindow.hide();
    }
    if (wasExpanded || this.lastState.islandExpanded) {
      this.lastState = {
        ...this.lastState,
        islandExpanded: false,
        updatedAt: Date.now(),
      };
      this.pushStateToOverlays(this.lastState);
    }
  }

  private ensureMiniDockWindow(): BrowserWindow {
    if (this.miniDockWindow && !this.miniDockWindow.isDestroyed()) {
      return this.miniDockWindow;
    }
    const display = this.getActiveDisplay();
    const remembered = this.miniDockRelativePosByDisplay.get(display.id);
    const bounds = computeMiniDockBounds(display.workArea, remembered);
    const isMac = process.platform === 'darwin';

    const win = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      transparent: true,
      frame: false,
      hasShadow: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      show: false,
      backgroundColor: '#00000000',
      ...(isMac ? { type: 'panel' as const } : {}),
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        preload: this.deps.preloadPath,
      },
    });

    this.applyTopmostPolicy(win, 'mini-dock');
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    win.webContents.on('did-finish-load', () => {
      this.pushStateToOverlays(this.lastState);
    });
    win.on('moved', () => {
      if (win.isDestroyed()) return;
      const b = win.getBounds();
      const targetDisplay = screen.getDisplayMatching(b);
      const availW = Math.max(1, targetDisplay.workArea.width - b.width);
      const availH = Math.max(1, targetDisplay.workArea.height - b.height);
      this.miniDockRelativePosByDisplay.set(targetDisplay.id, {
        rx: Math.max(0, Math.min(1, (b.x - targetDisplay.workArea.x) / availW)),
        ry: Math.max(0, Math.min(1, (b.y - targetDisplay.workArea.y) / availH)),
      });
    });
    win.on('blur', () => {
      // Ignore immediate transient blur right after showing.
      if (Date.now() - this.miniDockShownAt < 180) return;
      if (this.miniDockOpen) {
        this.hideMiniDock(false);
        this.syncStatus();
      }
    });
    win.webContents.on('render-process-gone', (_event, details) => {
      this.handleOverlayCrash('mini-dock', win, details.reason);
    });
    win.on('closed', () => {
      this.auxiliaryWindows.delete(win);
      if (this.miniDockWindow === win) {
        this.miniDockWindow = null;
        this.miniDockOpen = false;
      }
    });

    this.miniDockWindow = win;
    this.auxiliaryWindows.add(win);
    this.loadOverlayRoute(win, 'mini-dock');
    return win;
  }

  private showMiniDock(): void {
    const win = this.ensureMiniDockWindow();
    if (win.isDestroyed()) return;
    const display = this.getActiveDisplay();
    const bounds = computeMiniDockBounds(display.workArea, this.miniDockRelativePosByDisplay.get(display.id));
    win.setBounds(bounds, false);
    this.applyTopmostPolicy(win, 'mini-dock');
    this.miniDockOpen = true;
    this.miniDockShownAt = Date.now();
    win.show();
    win.focus();
    this.syncStatus();
  }

  private hideMiniDock(restorePreviousApp: boolean): void {
    this.miniDockOpen = false;
    if (this.miniDockWindow && !this.miniDockWindow.isDestroyed()) {
      this.miniDockWindow.hide();
    }
    const hasVisiblePrimary = this.deps.hasVisiblePrimaryWindow
      ? this.deps.hasVisiblePrimaryWindow()
      : this.deps.hasFocusedPrimaryWindow();
    const islandVisible = Boolean(
      this.islandVisibility.isVisible() &&
        this.islandWindow &&
        !this.islandWindow.isDestroyed() &&
        this.islandWindow.isVisible(),
    );
    if (restorePreviousApp && process.platform === 'darwin' && !hasVisiblePrimary && !islandVisible) {
      try {
        // Yield activation back to the previously active macOS app without hiding any visible TideHand windows.
        app.hide();
      } catch {
        // Ignore hide errors in non-GUI environments.
      }
    }
  }

  private applyTopmostPolicy(win: BrowserWindow, kind: OverlayKind): void {
    if (win.isDestroyed()) return;
    if (process.platform === 'darwin') {
      win.setAlwaysOnTop(true, kind === 'island' ? 'status' : 'floating');
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
      if (typeof win.setHiddenInMissionControl === 'function') {
        win.setHiddenInMissionControl(true);
      }
      return;
    }
    win.setAlwaysOnTop(true, 'pop-up-menu');
  }

  private startWindowsTopmostHeal(): void {
    if (process.platform !== 'win32' || this.winTopmostHealTimer) return;
    this.winTopmostHealTimer = setInterval(() => {
      const win = this.islandWindow;
      if (!win || win.isDestroyed() || !win.isVisible()) return;
      win.setAlwaysOnTop(true, 'pop-up-menu');
    }, WINDOWS_TOPMOST_HEAL_INTERVAL_MS);
    this.winTopmostHealTimer.unref?.();
  }

  private stopWindowsTopmostHeal(): void {
    if (this.winTopmostHealTimer) {
      clearInterval(this.winTopmostHealTimer);
      this.winTopmostHealTimer = null;
    }
  }

  private handleOverlayCrash(kind: OverlayKind, win: BrowserWindow, reason: string): void {
    if (this.disposed || this.deps.isQuitting()) return;
    this.deps.onLog?.('warn', `Overlay ${kind} renderer process gone`, { reason });
    this.auxiliaryWindows.delete(win);
    if (!win.isDestroyed()) {
      try {
        win.destroy();
      } catch {
        // Ignore destroy errors after renderer crash.
      }
    }
    if (kind === 'island') {
      this.islandWindow = null;
      this.islandExpanded = false;
      this.islandGate?.dispose();
      this.islandGate = null;
      if (!this.islandLimiter.recordAndCanRebuild()) {
        this.deps.onLog?.('error', 'Status island exceeded crash rebuild limit; staying closed');
        this.islandVisibility.hideImmediately();
        return;
      }
      if (this.islandVisibility.isVisible()) {
        this.applyIslandWindowVisibility(true);
      }
      return;
    }

    this.miniDockWindow = null;
    const wasOpen = this.miniDockOpen;
    this.miniDockOpen = false;
    if (!this.miniDockLimiter.recordAndCanRebuild()) {
      this.deps.onLog?.('error', 'Mini dock exceeded crash rebuild limit; staying closed');
      return;
    }
    if (wasOpen) {
      this.showMiniDock();
    }
  }
}
