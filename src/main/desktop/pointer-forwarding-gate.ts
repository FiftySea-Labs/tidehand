export interface ScreenPoint {
  x: number;
  y: number;
}

export interface ScreenRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PointerForwardingGateOptions {
  getCursorScreenPoint: () => ScreenPoint | null;
  getBounds: () => ScreenRect | null;
  setIgnoreMouseEvents: (ignore: boolean, options?: { forward?: boolean }) => void;
  setFocusable?: (focusable: boolean) => void;
  /**
   * When true, hovering directly inside `getBounds()` (`dist === 0`) temporarily
   * disables click-through (`setIgnoreMouseEvents(false)`) WITHOUT making the
   * window focusable so clicks register on a collapsed pill without stealing focus.
   */
  captureOnHover?: boolean;
  /** Called whenever the cursor enters or leaves `getBounds()` in non-interactive mode. */
  onHoverInsideChange?: (inside: boolean) => void;
  nearIntervalMs?: number;
  farIntervalMs?: number;
  proximityMarginPx?: number;
  nearThresholdPx?: number;
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (timer: ReturnType<typeof setTimeout>) => void;
}

export interface PointerForwardingGateState {
  running: boolean;
  interactive: boolean;
  forwarding: boolean;
  hoverCapturing: boolean;
  lastDelayMs: number;
}

/**
 * Computes Euclidean distance from a point to a rectangle (`0` when inside or on edge).
 */
export function distanceToRect(point: ScreenPoint, rect: ScreenRect): number {
  const dx = Math.max(rect.x - point.x, 0, point.x - (rect.x + rect.width));
  const dy = Math.max(rect.y - point.y, 0, point.y - (rect.y + rect.height));
  return Math.hypot(dx, dy);
}

/**
 * Adaptive click-through & mouse-forwarding controller for transparent overlay windows.
 *
 * - Idle state: calls `setIgnoreMouseEvents(true)` WITHOUT `{ forward: true }` so
 *   macOS incurs zero global mouse-event CPU wakeups while the cursor is elsewhere.
 * - Proximity state: adaptive cursor-distance polling (`50ms` near -> `250ms` far)
 *   enables `setIgnoreMouseEvents(true, { forward: true })` ONLY when the cursor enters
 *   the proximity margin of the overlay rect.
 * - Interactive state: calls `setIgnoreMouseEvents(false)` (and optional `setFocusable(true)`)
 *   and pauses polling until collapsed back to click-through mode.
 */
export class PointerForwardingGate {
  private readonly getCursorScreenPoint: () => ScreenPoint | null;
  private readonly getBounds: () => ScreenRect | null;
  private readonly setIgnoreMouseEvents: (ignore: boolean, options?: { forward?: boolean }) => void;
  private readonly setFocusable?: (focusable: boolean) => void;
  private readonly captureOnHover: boolean;
  private readonly onHoverInsideChange?: (inside: boolean) => void;
  private readonly nearIntervalMs: number;
  private readonly farIntervalMs: number;
  private readonly proximityMarginPx: number;
  private readonly nearThresholdPx: number;
  private readonly setTimeoutFn: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimeoutFn: (timer: ReturnType<typeof setTimeout>) => void;

  private running = false;
  private interactive = false;
  private forwarding = false;
  private hoverInside = false;
  private hoverCapturing = false;
  private lastDelayMs = 250;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private appliedMode: 'none' | 'ignore' | 'forward' | 'hover-capture' | 'interactive' = 'none';

  constructor(options: PointerForwardingGateOptions) {
    this.getCursorScreenPoint = options.getCursorScreenPoint;
    this.getBounds = options.getBounds;
    this.setIgnoreMouseEvents = options.setIgnoreMouseEvents;
    this.setFocusable = options.setFocusable;
    this.captureOnHover = options.captureOnHover ?? false;
    this.onHoverInsideChange = options.onHoverInsideChange;
    this.nearIntervalMs = options.nearIntervalMs ?? 50;
    this.farIntervalMs = options.farIntervalMs ?? 250;
    this.proximityMarginPx = options.proximityMarginPx ?? 12;
    this.nearThresholdPx = options.nearThresholdPx ?? 160;
    this.setTimeoutFn = options.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimeoutFn = options.clearTimeoutFn ?? ((t) => clearTimeout(t));
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    if (this.interactive) {
      this.applyInteractive(true);
      return;
    }
    this.applyClickThrough(false);
    this.pollOnce();
  }

  stop(): void {
    this.running = false;
    this.clearTimer();
    this.hoverCapturing = false;
    this.setHoverInside(false);
  }

  setInteractive(interactive: boolean, focusable = interactive): void {
    this.interactive = interactive;
    if (interactive) {
      this.clearTimer();
      this.forwarding = false;
      this.hoverCapturing = false;
      this.applyInteractive(focusable);
      return;
    }
    this.setFocusable?.(false);
    this.hoverCapturing = false;
    this.setHoverInside(false);
    this.applyClickThrough(false);
    if (this.running) {
      this.pollOnce();
    }
  }

  /**
   * Executes one distance evaluation pass and schedules the next adaptive timer.
   */
  pollOnce(): void {
    if (!this.running || this.interactive) return;
    this.clearTimer();

    const bounds = this.getBounds();
    const cursor = this.getCursorScreenPoint();
    if (!bounds || !cursor || bounds.width <= 0 || bounds.height <= 0) {
      this.setHoverInside(false);
      this.applyClickThrough(false);
      this.scheduleNext(this.farIntervalMs);
      return;
    }

    const dist = distanceToRect(cursor, bounds);
    if (dist === 0 && this.captureOnHover) {
      this.setHoverInside(true);
      this.applyHoverCapture();
      this.scheduleNext(this.nearIntervalMs);
      return;
    }

    this.setHoverInside(dist === 0);
    if (dist <= this.proximityMarginPx) {
      this.applyClickThrough(true);
      this.scheduleNext(this.nearIntervalMs);
      return;
    }

    this.applyClickThrough(false);
    if (dist <= this.nearThresholdPx) {
      this.scheduleNext(this.nearIntervalMs);
      return;
    }

    // Back off linearly from nearIntervalMs toward farIntervalMs as cursor moves away.
    const ratio = Math.min(1, (dist - this.nearThresholdPx) / Math.max(1, this.nearThresholdPx * 2));
    const nextDelay = Math.round(this.nearIntervalMs + (this.farIntervalMs - this.nearIntervalMs) * ratio);
    this.scheduleNext(Math.max(this.nearIntervalMs, Math.min(this.farIntervalMs, nextDelay)));
  }

  getState(): PointerForwardingGateState {
    return {
      running: this.running,
      interactive: this.interactive,
      forwarding: this.forwarding,
      hoverCapturing: this.hoverCapturing,
      lastDelayMs: this.lastDelayMs,
    };
  }

  dispose(): void {
    this.stop();
    this.interactive = false;
    this.forwarding = false;
    this.hoverCapturing = false;
    this.appliedMode = 'none';
  }

  private setHoverInside(next: boolean): void {
    if (this.hoverInside === next) return;
    this.hoverInside = next;
    this.onHoverInsideChange?.(next);
  }

  private applyClickThrough(forward: boolean): void {
    const nextMode = forward ? 'forward' : 'ignore';
    this.forwarding = forward;
    this.hoverCapturing = false;
    if (this.appliedMode === nextMode) return;
    this.appliedMode = nextMode;
    if (forward) {
      this.setIgnoreMouseEvents(true, { forward: true });
    } else {
      this.setIgnoreMouseEvents(true);
    }
  }

  private applyHoverCapture(): void {
    this.forwarding = false;
    this.hoverCapturing = true;
    if (this.appliedMode === 'hover-capture') return;
    this.appliedMode = 'hover-capture';
    this.setIgnoreMouseEvents(false);
  }

  private applyInteractive(focusable: boolean): void {
    this.setFocusable?.(focusable);
    if (this.appliedMode === 'interactive') return;
    this.appliedMode = 'interactive';
    this.setIgnoreMouseEvents(false);
  }

  private scheduleNext(delayMs: number): void {
    this.lastDelayMs = delayMs;
    if (!this.running || this.interactive) return;
    this.timer = this.setTimeoutFn(() => {
      this.timer = null;
      this.pollOnce();
    }, delayMs);
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      this.clearTimeoutFn(this.timer);
      this.timer = null;
    }
  }
}
