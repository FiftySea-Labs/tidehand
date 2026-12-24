import { randomUUID } from 'node:crypto';
import { app, BrowserWindow, screen, type WebContents } from 'electron';
import type { HostResponse } from '../../shared/host';
import type {
  MiniDockIntakePayload,
  OverlayActionableItem,
  OverlayActiveRunSummary,
  OverlayHitRect,
  OverlayKind,
  OverlayRecentCompletion,
  OverlayStateSnapshot,
} from '../../shared/overlay';
import { routesMatchForQuietSuppression } from '../../shared/overlay';
import { getDisplayNotchMetrics } from '../platform/system-permissions/macos-native-bridge';
import {
  CrashRebuildLimiter,
  ISLAND_EXPANDED_HEIGHT,
  ISLAND_EXPANDED_WIDTH,
  type QuickDecideGuardResult,
  StatusIslandVisibilityController,
  computeCollapsedIslandHitBounds,
  computeMiniDockBounds,
  computeStatusIslandBounds,
  resolveOverlayQuickDecideGuard,
} from './overlay-window-policy';
import { PointerForwardingGate } from './pointer-forwarding-gate';

export {
  CrashRebuildLimiter,
  ISLAND_COLLAPSED_HEIGHT,
  ISLAND_COLLAPSED_WIDTH,
  ISLAND_EXPANDED_HEIGHT,
  ISLAND_EXPANDED_WIDTH,
  type IslandVisibilityInput,
  MINI_DOCK_HEIGHT,
  MINI_DOCK_WIDTH,
  type QuickDecideGuardResult,
  StatusIslandVisibilityController,
  computeCollapsedIslandHitBounds,
  computeMiniDockBounds,
  computeStatusIslandBounds,
  resolveOverlayQuickDecideGuard,
} from './overlay-window-policy';

const ISLAND_COLLAPSE_SETTLE_MS = 240;
const ISLAND_COMPLETION_RECEIPT_MS = 3_500;
const ISLAND_COMPLETION_HOVER_LEAVE_MS = 1_500;
const ISLAND_COMPLETION_FADE_MS = 160;
const WINDOWS_TOPMOST_HEAL_INTERVAL_MS = 2_000;

export interface OverlayStatusSource {
  statusIslandEnabled: boolean;
  statusIslandQuietOnFocusedRoute?: boolean;
  activeHostId: string;
  activeHostName?: string;
  activeRunCount: number;
  activeRunSummaries: OverlayActiveRunSummary[];
  actionableItems: OverlayActionableItem[];
  settledRunsById?: ReadonlyMap<string, OverlayRecentCompletion>;
}

export interface OverlayWindowsControllerDeps {
  rendererFile: string;
  devServerUrl?: string;
  preloadPath: string;
  readStatus: (settledRunIds?: readonly string[]) => OverlayStatusSource;
  resolveLiveAttentionItem?: (approvalId: string, hostId: string) => Promise<OverlayActionableItem | null>;
  invokeActiveHost: (action: string, input: Record<string, unknown>) => Promise<HostResponse>;
  invokeForHost?: (hostId: string, action: string, input: Record<string, unknown>) => Promise<HostResponse>;
  focusMainWindow: (route?: string) => void;
  hasFocusedPrimaryWindow: () => boolean;
  getFocusedPrimaryWindowWebContentsId?: () => number | undefined;
  hasVisiblePrimaryWindow?: () => boolean;
  sanitizeRoute: (raw: unknown) => string | undefined;
  isQuitting: () => boolean;
  completionReceiptMs?: number;
  onLog?: (level: 'warn' | 'error', message: string, meta?: Record<string, unknown>) => void;
  /** Optional readiness predicate override for deterministic unit testing. */
  isAppReady?: () => boolean;
  /** Optional `screen` event emitter override for deterministic unit testing. */
  screenApi?: Pick<Electron.Screen, 'on' | 'removeListener'>;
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
  private collapseResizeTimer: ReturnType<typeof setTimeout> | null = null;
  private completionReceiptTimer: ReturnType<typeof setTimeout> | null = null;
  private completionFadeTimer: ReturnType<typeof setTimeout> | null = null;
  private displayChangeListener: (() => void) | null = null;
  private miniDockShownAt = 0;

  private islandPinned = false;
  private islandExpanded = false;
  private miniDockOpen = false;
  private miniDockIntakeSeq = 0;
  private pendingMiniDockIntake: MiniDockIntakePayload | null = null;
  private statusIslandEnabled = true;
  private appLocked = false;
  private readonly routesByWindowId = new Map<number, string>();
  private islandHitRect: OverlayHitRect | null = null;
  private lastTrackedHostId = 'local';
  private prevActiveRunIds: string[] = [];
  private recentCompletion: OverlayRecentCompletion | undefined;
  private receiptHovered = false;
  private lastPushedFingerprint: string | null = null;
  private disposed = false;

  private lastState: OverlayStateSnapshot;

  constructor(deps: OverlayWindowsControllerDeps) {
    this.deps = deps;
    const initial = this.readSnapshot();
    this.statusIslandEnabled = initial.statusIslandEnabled;
    this.lastTrackedHostId = initial.activeHostId;
    this.prevActiveRunIds = initial.activeRunSummaries.map((r) => r.runId);
    this.lastState = initial;
    this.islandVisibility = new StatusIslandVisibilityController({
      onVisibilityChange: (visible) => this.applyIslandWindowVisibility(visible),
    });
  }

  /**
   * Attaches Electron display-metrics listeners once the Electron app is ready.
   * Safe to call multiple times; never touches `screen` prior to `app.isReady()`.
   */
  start(): void {
    if (this.disposed) return;
    this.attachDisplayListeners();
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

  isIslandVisible(): boolean {
    return this.islandVisibility.isVisible();
  }

  hasPendingIdleHide(): boolean {
    return this.islandVisibility.hasPendingIdleHide();
  }

  setStatusIslandEnabled(enabled: boolean): void {
    this.statusIslandEnabled = enabled;
    if (!enabled) {
      this.islandPinned = false;
      this.islandExpanded = false;
      this.clearCompletionReceipt();
    }
    this.syncStatus();
  }

  /**
   * Hides and suppresses both Top Status Island and Quick Mini Dock while Desktop
   * App Lock is active so no run activity or dock input surfaces over the lock screen.
   */
  setLocked(locked: boolean): void {
    if (this.disposed) return;
    if (this.appLocked === locked) return;
    this.appLocked = locked;
    if (locked) {
      this.islandPinned = false;
      this.islandExpanded = false;
      this.pendingMiniDockIntake = null;
      this.clearCompletionReceipt();
      this.clearCollapseResizeTimer();
      this.islandGate?.setInteractive(false, false);
      this.islandVisibility.hideImmediately();
      this.hideMiniDock(false);
      return;
    }
    this.syncStatus();
  }

  reportMainRoute(rawRoute: unknown, senderId = 0): void {
    if (this.disposed) return;
    const sanitized = this.deps.sanitizeRoute(rawRoute);
    const prev = this.routesByWindowId.get(senderId);
    if (sanitized === prev) return;
    if (sanitized) {
      this.routesByWindowId.set(senderId, sanitized);
    } else {
      this.routesByWindowId.delete(senderId);
    }
    this.syncStatus();
  }

  clearMainWindowRoute(senderId: number): void {
    if (this.disposed) return;
    if (!this.routesByWindowId.delete(senderId)) return;
    this.syncStatus();
  }

  reportHitRect(kind: OverlayKind, rawRect: unknown): void {
    if (this.disposed || kind !== 'island') return;
    if (!rawRect || typeof rawRect !== 'object') {
      this.islandHitRect = null;
      return;
    }
    const r = rawRect as Record<string, unknown>;
    const x = typeof r.x === 'number' && Number.isFinite(r.x) ? Math.max(0, Math.round(r.x)) : 0;
    const y = typeof r.y === 'number' && Number.isFinite(r.y) ? Math.max(0, Math.round(r.y)) : 0;
    const width = typeof r.width === 'number' && Number.isFinite(r.width) ? Math.round(r.width) : 0;
    const height = typeof r.height === 'number' && Number.isFinite(r.height) ? Math.round(r.height) : 0;
    if (width < 40 || height < 18 || width > ISLAND_EXPANDED_WIDTH || height > ISLAND_EXPANDED_HEIGHT) {
      return;
    }
    this.islandHitRect = { x, y, width, height };
  }

  setReceiptHover(hovered: boolean): void {
    if (this.disposed) return;
    this.receiptHovered = hovered;
    if (!this.recentCompletion) return;
    if (hovered) {
      this.clearCompletionReceiptTimer();
      return;
    }
    this.armCompletionReceiptTimer(ISLAND_COMPLETION_HOVER_LEAVE_MS);
  }

  toggleStatusIsland(): void {
    if (this.disposed || this.appLocked) return;
    if (this.islandVisibility.isVisible() && this.islandPinned) {
      this.islandPinned = false;
      this.islandExpanded = false;
      this.clearCompletionReceipt();
      this.islandVisibility.hideImmediately();
    } else {
      this.islandPinned = true;
    }
    this.syncStatus();
  }

  toggleMiniDock(): void {
    if (this.disposed || this.appLocked) return;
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

  /**
   * Stages a single-use intake payload (Screen Ask PNG, prefill-only ask prompt, or notice)
   * and opens & focuses Quick Mini Dock without switching to the main window.
   */
  openMiniDockWithIntake(payload: MiniDockIntakePayload): void {
    if (this.disposed || this.appLocked) return;
    this.pendingMiniDockIntake = payload;
    this.miniDockIntakeSeq += 1;
    this.showMiniDock();
  }

  consumeMiniDockIntake(): MiniDockIntakePayload | null {
    const next = this.pendingMiniDockIntake;
    this.pendingMiniDockIntake = null;
    return next;
  }

  syncStatus(options: { immediateHideAfterReceipt?: boolean } = {}): void {
    if (this.disposed) return;
    if (this.appLocked) {
      this.islandVisibility.hideImmediately();
      if (this.miniDockOpen) this.hideMiniDock(false);
      return;
    }
    const next = this.readSnapshot();
    this.lastState = next;
    const hasActiveContent =
      this.islandPinned ||
      this.islandExpanded ||
      next.activeRunCount > 0 ||
      next.activeRunSummaries.length > 0 ||
      next.actionableCount > 0 ||
      Boolean(next.recentCompletion);

    if (hasActiveContent) {
      this.clearCompletionFadeTimer();
    }

    if (options.immediateHideAfterReceipt && !hasActiveContent) {
      this.pushStateToOverlays(this.lastState);
      if (this.islandWindow && !this.islandWindow.isDestroyed() && this.islandWindow.isVisible()) {
        this.clearCompletionFadeTimer();
        this.completionFadeTimer = setTimeout(() => {
          this.completionFadeTimer = null;
          if (!this.disposed) {
            this.islandVisibility.hideImmediately();
          }
        }, ISLAND_COMPLETION_FADE_MS);
        this.completionFadeTimer.unref?.();
      } else {
        this.islandVisibility.hideImmediately();
      }
      return;
    }

    this.islandVisibility.update({
      statusIslandEnabled: next.statusIslandEnabled,
      pinned: this.islandPinned,
      expanded: this.islandExpanded,
      activeRunCount: next.activeRunCount,
      actionableCount: next.actionableCount,
      quietSuppressed: next.quietSuppressed,
      hasRecentCompletion: Boolean(next.recentCompletion),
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
      if (interactive) {
        this.clearCollapseResizeTimer();
        this.resizeIslandWindow(true);
      } else {
        this.scheduleCollapsedResize();
      }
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
      this.clearCollapseResizeTimer();
      this.resizeIslandWindow(false);
      this.islandGate?.setInteractive(false, false);
    }
    if (this.recentCompletion) {
      this.clearCompletionReceipt();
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
      this.clearCompletionReceipt();
      this.clearCollapseResizeTimer();
      this.resizeIslandWindow(false);
      this.islandGate?.setInteractive(false, false);
      this.islandVisibility.hideImmediately();
    }
    this.syncStatus();
  }

  async stopRun(input: { runId?: unknown; hostId?: unknown }): Promise<HostResponse> {
    const runId = typeof input.runId === 'string' ? input.runId.trim() : '';
    if (!runId) {
      return { ok: false, error: { code: 'INVALID_INPUT' } };
    }
    const currentSnapshot = this.readSnapshot();
    const requestedHostId = typeof input.hostId === 'string' && input.hostId.trim() ? input.hostId.trim() : undefined;
    const targetHostId = requestedHostId ?? currentSnapshot.activeHostId;
    if (requestedHostId && requestedHostId !== currentSnapshot.activeHostId) {
      return { ok: false, error: { code: 'HOST_CONTEXT_CHANGED' } };
    }
    let res: HostResponse;
    if (this.deps.invokeForHost) {
      res = await this.deps.invokeForHost(targetHostId, 'runs.cancel', { runId });
    } else {
      if (this.deps.readStatus().activeHostId !== targetHostId) {
        return { ok: false, error: { code: 'HOST_CONTEXT_CHANGED' } };
      }
      res = await this.deps.invokeActiveHost('runs.cancel', { runId });
    }
    this.syncStatus();
    return res;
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

  async handleIpcAction(action: string, input: unknown, senderId = 0): Promise<HostResponse | undefined> {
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
    if (action === 'overlay.stopRun') {
      return this.stopRun({ runId: data.runId, hostId: data.hostId });
    }
    if (action === 'overlay.reportMainRoute') {
      this.reportMainRoute(data.route, senderId);
      return { ok: true, value: { ok: true } };
    }
    if (action === 'overlay.reportHitRect') {
      const kind: OverlayKind = data.kind === 'mini-dock' ? 'mini-dock' : 'island';
      this.reportHitRect(kind, data.rect);
      return { ok: true, value: { ok: true } };
    }
    if (action === 'overlay.setReceiptHover') {
      this.setReceiptHover(Boolean(data.hovered));
      return { ok: true, value: { ok: true } };
    }
    if (action === 'overlay.consumeMiniDockIntake') {
      return { ok: true, value: this.consumeMiniDockIntake() };
    }
    return undefined;
  }

  dispose(): void {
    this.disposed = true;
    this.detachDisplayListeners();
    this.clearCollapseResizeTimer();
    this.clearCompletionReceipt();
    this.clearCompletionFadeTimer();
    this.routesByWindowId.clear();
    this.lastPushedFingerprint = null;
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

  private clearCollapseResizeTimer(): void {
    if (this.collapseResizeTimer !== null) {
      clearTimeout(this.collapseResizeTimer);
      this.collapseResizeTimer = null;
    }
  }

  private scheduleCollapsedResize(): void {
    this.clearCollapseResizeTimer();
    this.collapseResizeTimer = setTimeout(() => {
      this.collapseResizeTimer = null;
      if (!this.disposed && !this.islandExpanded) {
        this.resizeIslandWindow(false);
      }
    }, ISLAND_COLLAPSE_SETTLE_MS);
    this.collapseResizeTimer.unref?.();
  }

  private clearCompletionReceiptTimer(): void {
    if (this.completionReceiptTimer !== null) {
      clearTimeout(this.completionReceiptTimer);
      this.completionReceiptTimer = null;
    }
  }

  private clearCompletionFadeTimer(): void {
    if (this.completionFadeTimer !== null) {
      clearTimeout(this.completionFadeTimer);
      this.completionFadeTimer = null;
    }
  }

  private clearCompletionReceipt(): void {
    this.clearCompletionReceiptTimer();
    this.recentCompletion = undefined;
    this.receiptHovered = false;
  }

  private armCompletionReceiptTimer(delayMs: number): void {
    this.clearCompletionReceiptTimer();
    this.completionReceiptTimer = setTimeout(() => {
      this.completionReceiptTimer = null;
      if (this.disposed || this.receiptHovered) return;
      this.recentCompletion = undefined;
      this.syncStatus({ immediateHideAfterReceipt: true });
    }, delayMs);
    this.completionReceiptTimer.unref?.();
  }

  private canUseScreen(): boolean {
    if (this.deps.isAppReady) return this.deps.isAppReady();
    return typeof app?.isReady === 'function' ? app.isReady() : true;
  }

  private getScreenApi(): Pick<Electron.Screen, 'on' | 'removeListener'> | undefined {
    if (this.deps.screenApi) return this.deps.screenApi;
    return screen;
  }

  private attachDisplayListeners(): void {
    if (this.disposed || this.displayChangeListener || !this.canUseScreen()) return;
    const screenApi = this.getScreenApi();
    if (!screenApi || typeof screenApi.on !== 'function') return;
    const onMetrics = () => {
      if (this.disposed) return;
      if (this.islandWindow && !this.islandWindow.isDestroyed() && this.islandWindow.isVisible()) {
        this.resizeIslandWindow(this.islandExpanded);
      }
    };
    this.displayChangeListener = onMetrics;
    screenApi.on('display-metrics-changed', onMetrics);
    screenApi.on('display-added', onMetrics);
    screenApi.on('display-removed', onMetrics);
  }

  private detachDisplayListeners(): void {
    if (!this.displayChangeListener) return;
    const listener = this.displayChangeListener;
    this.displayChangeListener = null;
    if (!this.canUseScreen()) return;
    const screenApi = this.getScreenApi();
    if (!screenApi || typeof screenApi.removeListener !== 'function') return;
    screenApi.removeListener('display-metrics-changed', listener);
    screenApi.removeListener('display-added', listener);
    screenApi.removeListener('display-removed', listener);
  }

  private resolveFocusedMainRoute(): string | undefined {
    if (this.deps.getFocusedPrimaryWindowWebContentsId) {
      const focusedId = this.deps.getFocusedPrimaryWindowWebContentsId();
      if (focusedId !== undefined) {
        return this.routesByWindowId.get(focusedId);
      }
      return undefined;
    }
    return this.routesByWindowId.get(0);
  }

  private isQuietSuppressedForSnapshot(
    src: OverlayStatusSource,
    recentCompletion: OverlayRecentCompletion | undefined,
  ): boolean {
    if (src.statusIslandQuietOnFocusedRoute === false) return false;
    if (this.islandPinned || this.islandExpanded) return false;
    if (src.actionableItems.length > 0) return false;
    if (!this.deps.hasFocusedPrimaryWindow()) return false;
    const focusedRoute = this.resolveFocusedMainRoute();
    if (!focusedRoute) return false;

    const effectiveActiveCount = Math.max(src.activeRunCount, src.activeRunSummaries.length);
    if (effectiveActiveCount === 1 && src.activeRunSummaries.length === 1) {
      return routesMatchForQuietSuppression(focusedRoute, src.activeRunSummaries[0]?.route);
    }
    if (effectiveActiveCount === 0 && recentCompletion) {
      return routesMatchForQuietSuppression(focusedRoute, recentCompletion.route);
    }
    return false;
  }

  private readSnapshot(): OverlayStateSnapshot {
    const src = this.deps.readStatus(this.prevActiveRunIds);
    this.statusIslandEnabled = src.statusIslandEnabled;
    const statusIslandQuietOnFocusedRoute = src.statusIslandQuietOnFocusedRoute !== false;
    const effectiveActiveCount = Math.max(src.activeRunCount, src.activeRunSummaries.length);
    const hasActiveRuns = effectiveActiveCount > 0;

    if (src.activeHostId !== this.lastTrackedHostId) {
      this.lastTrackedHostId = src.activeHostId;
      this.prevActiveRunIds = src.activeRunSummaries.map((r) => r.runId);
      this.clearCompletionReceipt();
    } else if (hasActiveRuns) {
      this.clearCompletionReceipt();
      this.prevActiveRunIds = src.activeRunSummaries.map((r) => r.runId);
    } else if (src.actionableItems.length > 0) {
      this.clearCompletionReceipt();
    } else if (this.prevActiveRunIds.length > 0) {
      // Transitioned from active runs -> idle: capture a brief 3.5s terminal receipt.
      const settledMap = src.settledRunsById;
      let receipt: OverlayRecentCompletion | undefined;
      if (settledMap) {
        for (const runId of this.prevActiveRunIds) {
          const found = settledMap.get(runId);
          if (found) {
            receipt = found;
            break;
          }
        }
      }
      this.prevActiveRunIds = [];
      if (receipt && src.statusIslandEnabled && !this.isQuietSuppressedForSnapshot(src, receipt)) {
        this.recentCompletion = receipt;
        this.armCompletionReceiptTimer(this.deps.completionReceiptMs ?? ISLAND_COMPLETION_RECEIPT_MS);
      } else {
        this.clearCompletionReceipt();
      }
    }

    const quietSuppressed = this.isQuietSuppressedForSnapshot(src, this.recentCompletion);
    if (quietSuppressed && this.recentCompletion) {
      this.clearCompletionReceipt();
    }

    return {
      statusIslandEnabled: src.statusIslandEnabled,
      statusIslandQuietOnFocusedRoute,
      quietSuppressed,
      islandPinned: this.islandPinned,
      islandExpanded: this.islandExpanded,
      miniDockOpen: this.miniDockOpen,
      ...(this.miniDockIntakeSeq > 0 ? { miniDockIntakeSeq: this.miniDockIntakeSeq } : {}),
      activeHostId: src.activeHostId,
      ...(src.activeHostName ? { activeHostName: src.activeHostName } : {}),
      activeRunCount: effectiveActiveCount,
      actionableCount: src.actionableItems.length,
      activeRunSummaries: src.activeRunSummaries,
      actionableItems: src.actionableItems,
      ...(this.recentCompletion ? { recentCompletion: this.recentCompletion } : {}),
      updatedAt: Date.now(),
    };
  }

  private pushStateToOverlays(state: OverlayStateSnapshot, force = false): void {
    const fingerprint = JSON.stringify({ ...state, updatedAt: 0 });
    if (!force && fingerprint === this.lastPushedFingerprint) {
      return;
    }
    this.lastPushedFingerprint = fingerprint;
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
    this.attachDisplayListeners();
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
      this.pushStateToOverlays(this.lastState, true);
    });
    win.webContents.on('render-process-gone', (_event, details) => {
      this.handleOverlayCrash('island', win, details.reason);
    });
    win.on('blur', () => {
      if (this.islandExpanded) {
        this.islandExpanded = false;
        this.scheduleCollapsedResize();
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
      getBounds: () => {
        if (win.isDestroyed()) return null;
        const winBounds = win.getBounds();
        if (!this.islandExpanded) {
          return computeCollapsedIslandHitBounds(winBounds, this.islandHitRect);
        }
        return winBounds;
      },
      captureOnHover: true,
      onHoverInsideChange: (inside) => {
        if (!inside && !this.islandExpanded && this.receiptHovered) {
          this.setReceiptHover(false);
        }
      },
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
    if (visible && !this.appLocked) {
      if (!screen || typeof screen.getPrimaryDisplay !== 'function') return;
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
      this.pushStateToOverlays(this.lastState, true);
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
    if (this.appLocked) return;
    if (!screen || typeof screen.getPrimaryDisplay !== 'function') return;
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
