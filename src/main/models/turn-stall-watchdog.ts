import { createLogger } from '../diagnostics/logger';

export const DEFAULT_TURN_STALL_MS = 45 * 60_000;
export const TURN_STALL_SLICE_MS = 60_000;
export const TURN_STALL_SUSPEND_GAP_MS = 30_000;
const MAX_STALL_DIAGNOSTIC_TOOLS = 8;

const watchdogLog = createLogger('models:stall-watchdog', { stream: 'runtime' });

export interface TurnStallSnapshot {
  readonly turnStallMs: number;
  readonly lastEventType: string;
  readonly msSinceLastEvent: number | null;
  readonly activeTools: string[];
}

export interface TurnStallWatchdogOptions {
  readonly turnStallMs?: number;
  readonly sliceMs?: number;
  readonly suspendGapMs?: number;
  readonly now?: () => number;
  readonly isPaused?: () => boolean;
  readonly onStall: (snapshot: TurnStallSnapshot) => void;
}

/**
 * Parses `TIDEHAND_TURN_STALL_MS` if explicitly configured (`0` disables the watchdog).
 * Defaults to 45 minutes when unset or invalid.
 */
export function resolveConfiguredTurnStallMs(raw = process.env.TIDEHAND_TURN_STALL_MS): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_TURN_STALL_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_TURN_STALL_MS;
  return Math.floor(parsed);
}

/**
 * Product-level activity watchdog that detects completely silent/stalled turns without
 * killing healthy long-running multi-step work.
 *
 * Uses short timer slices (`60s`) with system-sleep drift detection (`elapsed > slice + 30s`)
 * so waking a laptop from sleep never falsely triggers a stall timeout, and pauses cleanly
 * while waiting on interactive user approvals or inputs.
 */
export class TurnStallWatchdog {
  readonly turnStallMs: number;
  private readonly sliceMs: number;
  private readonly suspendGapMs: number;
  private readonly now: () => number;
  private readonly isPaused?: () => boolean;
  private readonly onStall: (snapshot: TurnStallSnapshot) => void;

  private timer: NodeJS.Timeout | undefined;
  private remainingMs: number;
  private sliceStartedAt = 0;
  private holdCount = 0;
  private disposed = false;
  private tripped = false;
  private lastEventType = 'attempt_start';
  private lastActivityAt: number;
  private readonly activeTools = new Map<string, string>();

  constructor(options: TurnStallWatchdogOptions) {
    this.turnStallMs = options.turnStallMs ?? resolveConfiguredTurnStallMs();
    this.sliceMs = Math.max(1, options.sliceMs ?? TURN_STALL_SLICE_MS);
    this.suspendGapMs = Math.max(1, options.suspendGapMs ?? TURN_STALL_SUSPEND_GAP_MS);
    this.now = options.now ?? Date.now;
    this.isPaused = options.isPaused;
    this.onStall = options.onStall;
    this.remainingMs = this.turnStallMs;
    this.lastActivityAt = this.now();
  }

  /** Arms or refreshes the stall countdown back to the full `turnStallMs` budget. */
  arm(): void {
    if (this.disposed || this.tripped || this.turnStallMs <= 0) return;
    this.clearTimer();
    this.remainingMs = this.turnStallMs;
    if (this.holdCount > 0) return;
    this.armSlice();
  }

  /** Records real product activity (text/reasoning delta, tool start/end, compaction, retry) and refreshes the budget. */
  noteActivity(eventType: string): void {
    if (this.disposed || this.tripped) return;
    this.lastEventType = eventType;
    this.lastActivityAt = this.now();
    this.arm();
  }

  trackActiveTool(callId: string, toolName: string): void {
    if (!callId) return;
    this.activeTools.set(callId, toolName);
    this.noteActivity(`tool_start:${toolName}`);
  }

  untrackActiveTool(callId: string, toolName?: string): void {
    if (callId) this.activeTools.delete(callId);
    this.noteActivity(toolName ? `tool_end:${toolName}` : 'tool_end');
  }

  /**
   * Pauses the watchdog while waiting on human interaction (approval/input prompts).
   * Returns an idempotent release function that resumes and refreshes the watchdog.
   */
  hold(): () => void {
    if (this.disposed || this.tripped) return () => {};
    this.holdCount += 1;
    this.clearTimer();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.holdCount = Math.max(0, this.holdCount - 1);
      if (this.holdCount === 0 && !this.disposed && !this.tripped) {
        this.lastActivityAt = this.now();
        this.arm();
      }
    };
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.activeTools.clear();
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private armSlice(): void {
    if (this.disposed || this.tripped || this.holdCount > 0 || this.turnStallMs <= 0) return;
    const slice = Math.min(this.remainingMs, this.sliceMs);
    this.sliceStartedAt = this.now();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.disposed || this.tripped || this.holdCount > 0) return;
      if (this.isPaused?.()) {
        this.lastActivityAt = this.now();
        this.arm();
        return;
      }
      const elapsed = Math.max(0, this.now() - this.sliceStartedAt);
      if (elapsed > slice + this.suspendGapMs) {
        watchdogLog.info('Turn stall watchdog skipped suspended slice', {
          sliceMs: slice,
          elapsedMs: elapsed,
        });
        this.arm();
        return;
      }
      this.remainingMs -= elapsed;
      if (this.remainingMs > 0) {
        this.armSlice();
        return;
      }
      this.trip();
    }, slice);
    this.timer.unref?.();
  }

  private trip(): void {
    if (this.disposed || this.tripped || this.holdCount > 0) return;
    if (this.isPaused?.()) {
      this.lastActivityAt = this.now();
      this.arm();
      return;
    }
    this.tripped = true;
    this.clearTimer();
    const nowMs = this.now();
    const msSinceLastEvent = this.lastActivityAt > 0 ? Math.max(0, nowMs - this.lastActivityAt) : null;
    const activeToolNames = [...this.activeTools.values()].slice(0, MAX_STALL_DIAGNOSTIC_TOOLS);
    watchdogLog.warn('Turn stall watchdog tripped after extended inactivity', {
      turnStallMs: this.turnStallMs,
      lastEventType: this.lastEventType,
      msSinceLastEvent,
      ...(activeToolNames.length > 0 ? { activeTools: activeToolNames } : {}),
    });
    this.onStall({
      turnStallMs: this.turnStallMs,
      lastEventType: this.lastEventType,
      msSinceLastEvent,
      activeTools: activeToolNames,
    });
  }
}
