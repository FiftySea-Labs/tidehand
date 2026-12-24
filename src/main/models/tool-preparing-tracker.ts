/**
 * Ephemeral progress tracker for slow streaming tool-call parameter generation
 * across Pi and Claude runtimes.
 *
 * Waits `TOOL_PREPARING_DELAY_MS` (1,000 ms) before surfacing a `tool_preparing`
 * signal so quick tool calls never flicker on the activity line, extracts an early
 * target filename from streaming JSON arguments when available, keeps stall
 * watchdogs fresh via throttled activity heartbeats, and clears immediately when
 * execution begins, aborts, steers, or settles — without persisting a premature step.
 */

export const TOOL_PREPARING_DELAY_MS = 1_000;
export const TOOL_PREPARING_ACTIVITY_THROTTLE_MS = 5_000;
export const MAX_PARTIAL_ARGS_CHARS = 4_096;

export interface ToolPreparingState {
  readonly active: boolean;
  readonly toolName?: string;
  readonly targetPath?: string;
}

export interface ToolPreparingTrackerOptions {
  readonly onEmit: (state: ToolPreparingState) => void;
  readonly onActivity?: (source: string) => void;
  readonly delayMs?: number;
  readonly activityThrottleMs?: number;
  readonly now?: () => number;
}

const TARGET_PATH_JSON_RE =
  /"(?:path|file_path|filePath|target_path|targetPath|filename|file|output_path|outputPath)"\s*:\s*"((?:[^"\\]|\\.)+)"/u;

/**
 * Extracts a concise, display-safe filename from partially streamed JSON tool
 * arguments once the target path string literal has closed.
 */
export function extractToolTargetPath(partialJson: string): string | undefined {
  if (!partialJson) return undefined;
  const match = TARGET_PATH_JSON_RE.exec(partialJson);
  if (!match?.[1]) return undefined;
  let raw = match[1];
  try {
    raw = JSON.parse(`"${raw}"`) as string;
  } catch {
    raw = raw.replace(/\\([\\/"])/gu, '$1');
  }
  const trimmed = raw.replace(/[\u0000-\u001f\u007f]/gu, '').trim();
  if (!trimmed) return undefined;
  const segments = trimmed.split(/[/\\]+/u).filter(Boolean);
  const leaf = segments[segments.length - 1] ?? trimmed;
  return leaf.length > 80 ? `${leaf.slice(0, 77)}...` : leaf;
}

/**
 * Strips host MCP / bridge prefixes (e.g. `mcp__tidehand__write_file`) so
 * preparing labels classify both native and bridged tools uniformly.
 */
export function normalizePreparingToolName(rawName: string | undefined): string | undefined {
  const trimmed = rawName?.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('mcp__tidehand__')) {
    return trimmed.slice('mcp__tidehand__'.length) || undefined;
  }
  return trimmed;
}

export class ToolPreparingTracker {
  private readonly onEmit: (state: ToolPreparingState) => void;
  private readonly onActivity?: (source: string) => void;
  private readonly delayMs: number;
  private readonly activityThrottleMs: number;
  private readonly now: () => number;

  private activeToolName: string | undefined;
  private argsBuffer = '';
  private targetPath: string | undefined;
  private emitted = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private lastActivityAt = 0;

  constructor(options: ToolPreparingTrackerOptions) {
    this.onEmit = options.onEmit;
    this.onActivity = options.onActivity;
    this.delayMs = options.delayMs ?? TOOL_PREPARING_DELAY_MS;
    this.activityThrottleMs = options.activityThrottleMs ?? TOOL_PREPARING_ACTIVITY_THROTTLE_MS;
    this.now = options.now ?? (() => Date.now());
  }

  start(rawToolName?: string): void {
    const toolName = normalizePreparingToolName(rawToolName);
    this.cancelTimer();
    this.argsBuffer = '';
    this.targetPath = undefined;
    if (!toolName) {
      if (this.emitted) {
        this.emitted = false;
        this.activeToolName = undefined;
        this.onEmit({ active: false });
      }
      return;
    }
    this.activeToolName = toolName;
    this.touchActivity('tool_preparing_start');
    if (this.emitted) {
      this.onEmit({ active: true, toolName });
      return;
    }
    if (this.delayMs <= 0) {
      this.emitActive();
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.emitActive();
    }, this.delayMs);
    this.timer.unref?.();
  }

  delta(chunk?: string): void {
    if (!this.activeToolName) return;
    this.touchActivity('tool_preparing_delta');
    if (!chunk || this.targetPath !== undefined) return;
    if (this.argsBuffer.length < MAX_PARTIAL_ARGS_CHARS) {
      this.argsBuffer += chunk.slice(0, MAX_PARTIAL_ARGS_CHARS - this.argsBuffer.length);
      const found = extractToolTargetPath(this.argsBuffer);
      if (found) {
        this.targetPath = found;
        if (this.emitted) {
          this.onEmit({
            active: true,
            toolName: this.activeToolName,
            targetPath: this.targetPath,
          });
        }
      }
    }
  }

  clear(): void {
    this.cancelTimer();
    const wasEmitted = this.emitted;
    this.emitted = false;
    this.activeToolName = undefined;
    this.argsBuffer = '';
    this.targetPath = undefined;
    if (wasEmitted) {
      this.onEmit({ active: false });
    }
  }

  dispose(): void {
    this.clear();
  }

  private emitActive(): void {
    if (!this.activeToolName) return;
    this.emitted = true;
    this.onEmit({
      active: true,
      toolName: this.activeToolName,
      ...(this.targetPath ? { targetPath: this.targetPath } : {}),
    });
  }

  private touchActivity(source: string): void {
    if (!this.onActivity) return;
    const nowMs = this.now();
    if (nowMs - this.lastActivityAt >= this.activityThrottleMs) {
      this.lastActivityAt = nowMs;
      this.onActivity(source);
    }
  }

  private cancelTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}

/** Creates a `ToolPreparingTracker` wired directly to runtime observation events and stall keep-alives. */
export function createRuntimeToolPreparingTracker(
  onEvent:
    | ((
        event:
          | {
              readonly kind: 'tool_preparing';
              readonly active: boolean;
              readonly toolName?: string;
              readonly targetPath?: string;
            }
          | { readonly kind: 'activity'; readonly source: string },
      ) => void)
    | undefined,
  touchActivity: () => void,
): ToolPreparingTracker {
  return new ToolPreparingTracker({
    onEmit: (state) => {
      onEvent?.({
        kind: 'tool_preparing',
        active: state.active,
        ...(state.toolName ? { toolName: state.toolName } : {}),
        ...(state.targetPath ? { targetPath: state.targetPath } : {}),
      });
    },
    onActivity: (source) => {
      touchActivity();
      onEvent?.({ kind: 'activity', source });
    },
  });
}
