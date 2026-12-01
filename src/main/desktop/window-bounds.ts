import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface WindowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowSize {
  width: number;
  height: number;
}

export interface StoredWindowBounds extends WindowRect {
  isMaximized?: boolean;
}

export interface ResolvedWindowBounds extends WindowRect {
  isMaximized: boolean;
}

const BOUNDS_WRITE_DELAY_MS = 250;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function intersectionArea(a: WindowRect, b: WindowRect): number {
  const width = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const height = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return width * height;
}

/**
 * Resolves persisted window bounds against currently attached displays so windows
 * never restore off-screen after disconnecting an external monitor.
 */
export function resolveWindowBounds(
  stored: StoredWindowBounds | null,
  workAreas: readonly WindowRect[],
  fallbackWorkArea: WindowRect,
  defaultSize: WindowSize,
  minimumSize: WindowSize,
): ResolvedWindowBounds {
  const bestMatch = stored
    ? workAreas
        .map((workArea) => ({ workArea, overlap: intersectionArea(stored, workArea) }))
        .sort((left, right) => right.overlap - left.overlap)[0]
    : undefined;
  const restorePosition = Boolean(bestMatch && bestMatch.overlap > 0);
  const workArea = restorePosition && bestMatch ? bestMatch.workArea : fallbackWorkArea;

  const requestedWidth = stored ? stored.width : defaultSize.width;
  const requestedHeight = stored ? stored.height : defaultSize.height;
  const width = Math.min(Math.max(Math.round(requestedWidth), minimumSize.width), workArea.width);
  const height = Math.min(Math.max(Math.round(requestedHeight), minimumSize.height), workArea.height);
  const isMaximized = Boolean(stored?.isMaximized);

  if (!restorePosition || !stored) {
    return {
      x: Math.round(workArea.x + (workArea.width - width) / 2),
      y: Math.round(workArea.y + (workArea.height - height) / 2),
      width,
      height,
      isMaximized,
    };
  }

  return {
    x: Math.round(clamp(stored.x, workArea.x, workArea.x + workArea.width - width)),
    y: Math.round(clamp(stored.y, workArea.y, workArea.y + workArea.height - height)),
    width,
    height,
    isMaximized,
  };
}

/** Reads persisted window bounds synchronously at startup; returns null when missing/corrupt. */
export function readStoredWindowBounds(filePath: string): StoredWindowBounds | null {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    if (
      parsed.version !== 1 ||
      typeof parsed.x !== 'number' ||
      !Number.isFinite(parsed.x) ||
      typeof parsed.y !== 'number' ||
      !Number.isFinite(parsed.y) ||
      typeof parsed.width !== 'number' ||
      !Number.isFinite(parsed.width) ||
      parsed.width <= 0 ||
      typeof parsed.height !== 'number' ||
      !Number.isFinite(parsed.height) ||
      parsed.height <= 0
    ) {
      return null;
    }
    return {
      x: Math.round(parsed.x),
      y: Math.round(parsed.y),
      width: Math.round(parsed.width),
      height: Math.round(parsed.height),
      ...(typeof parsed.isMaximized === 'boolean' ? { isMaximized: parsed.isMaximized } : {}),
    };
  } catch {
    return null;
  }
}

/** Atomically writes window bounds to disk with 0600 permissions. */
export function writeStoredWindowBounds(filePath: string, bounds: StoredWindowBounds): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp`;
  writeFileSync(
    tmp,
    `${JSON.stringify({ version: 1, x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.round(bounds.width), height: Math.round(bounds.height), isMaximized: Boolean(bounds.isMaximized) })}\n`,
    { encoding: 'utf8', mode: 0o600 },
  );
  renameSync(tmp, filePath);
}

/** Debounced persistence coordinator for main window geometry. */
export function createWindowBoundsStore(filePath: string, debounceMs = BOUNDS_WRITE_DELAY_MS) {
  let latest: StoredWindowBounds | null = readStoredWindowBounds(filePath);
  let timer: ReturnType<typeof setTimeout> | undefined;

  function flushNow(): void {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (!latest) return;
    try {
      writeStoredWindowBounds(filePath, latest);
    } catch {
      // Never fail window lifecycle because of geometry persistence.
    }
  }

  return {
    get(): StoredWindowBounds | null {
      return latest;
    },
    remember(bounds: StoredWindowBounds): void {
      latest = { ...bounds };
      if (timer) clearTimeout(timer);
      timer = setTimeout(flushNow, debounceMs);
      timer.unref?.();
    },
    flush(bounds?: StoredWindowBounds): void {
      if (bounds) latest = { ...bounds };
      flushNow();
    },
  };
}
