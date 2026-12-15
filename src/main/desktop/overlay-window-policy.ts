import type { OverlayActionableItem, OverlayHitRect } from '../../shared/overlay';
import type { ScreenRect } from './pointer-forwarding-gate';

export const ISLAND_COLLAPSED_WIDTH = 284;
export const ISLAND_COLLAPSED_HEIGHT = 48;
export const ISLAND_EXPANDED_WIDTH = 368;
export const ISLAND_EXPANDED_HEIGHT = 408;

export const MINI_DOCK_WIDTH = 480;
export const MINI_DOCK_HEIGHT = 520;

const CRASH_REBUILD_MAX_COUNT = 3;
const CRASH_REBUILD_WINDOW_MS = 60_000;
const ISLAND_IDLE_HIDE_DELAY_MS = 3_000;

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
  quietSuppressed?: boolean;
  hasRecentCompletion?: boolean;
  immediateHideWhenIdle?: boolean;
}

/**
 * Deterministic visibility state machine for the Top Status Island:
 * - Visible immediately when enabled and active/actionable/pinned.
 * - Auto-hides 3s after returning idle (unless pinned or expanded).
 * - Hides immediately when disabled in Settings or after completion receipt expiry.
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
    if ((!input.statusIslandEnabled && !input.pinned) || (input.quietSuppressed && !input.pinned && !input.expanded)) {
      this.clearIdleTimer();
      this.setVisible(false);
      return this.visible;
    }

    const shouldStayShown =
      input.pinned ||
      input.expanded ||
      input.activeRunCount > 0 ||
      input.actionableCount > 0 ||
      Boolean(input.hasRecentCompletion);

    if (shouldStayShown) {
      this.clearIdleTimer();
      this.setVisible(true);
      return this.visible;
    }

    if (input.immediateHideWhenIdle) {
      this.clearIdleTimer();
      this.setVisible(false);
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
  const maxWidth = Math.max(220, workArea.width - 24);
  const width = Math.min(expanded ? ISLAND_EXPANDED_WIDTH : ISLAND_COLLAPSED_WIDTH, maxWidth);
  const height = expanded
    ? Math.min(ISLAND_EXPANDED_HEIGHT, Math.max(200, workArea.height - 24))
    : ISLAND_COLLAPSED_HEIGHT;
  const x = Math.round(workArea.x + (workArea.width - width) / 2);
  const y = Math.round(Math.max(workArea.y, displayBoundsY + notchTopInset) + 4);
  return { x, y, width, height };
}

/**
 * Computes screen-space hit bounds for the horizontally centered collapsed pill
 * using the live window width so delayed 368px -> 284px collapse resizing never
 * drifts the horizontal hit box.
 */
export function computeCollapsedIslandHitBounds(winBounds: ScreenRect, hit: OverlayHitRect | null): ScreenRect {
  if (!hit) return winBounds;
  const width = Math.min(hit.width, winBounds.width);
  const height = Math.min(hit.height, Math.max(18, winBounds.height - hit.y));
  const centeredX = winBounds.x + Math.max(0, Math.round((winBounds.width - width) / 2));
  return {
    x: centeredX,
    y: winBounds.y + hit.y,
    width,
    height,
  };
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
