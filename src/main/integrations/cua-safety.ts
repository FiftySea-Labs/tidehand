import { HostError } from '../../shared/host';
import type { CuaPermissionsState } from './cua-driver-runtime';

export interface ScreenPoint {
  x: number;
  y: number;
}

export interface CuaPermissionStep {
  id: 'screenRecording' | 'accessibility';
  granted: boolean;
  status: string;
  settingsUrl: string;
  labelEn: string;
  labelZh: string;
}

export interface CuaSafetyGuardOptions {
  /** Called when active automation count transitions 0 -> 1; returns an opaque handle id. */
  acquireDisplayWakeLock?: () => number | undefined;
  /** Called when active automation count transitions 1 -> 0. */
  releaseDisplayWakeLock?: (handleId: number) => void;
  /** Optional cursor position reader for detecting manual user pointer movement during automation. */
  getCursorPoint?: () => ScreenPoint | undefined;
  /** Pixel displacement threshold that triggers user-control yield (default 24px). */
  yieldThresholdPx?: number;
}

/**
 * Reference-counted CUA safety guard providing:
 * 1. Guaranteed display-sleep prevention during active desktop automation (zero leaked handles).
 * 2. User pointer interference detection — immediately yields control (`CUA_USER_YIELDED`)
 *    if the user manually moves the mouse while automation is in flight.
 */
export function createCuaSafetyGuard(options: CuaSafetyGuardOptions = {}) {
  const yieldThresholdPx = options.yieldThresholdPx ?? 24;
  let activeCount = 0;
  let wakeHandle: number | undefined;
  let lastAutomationCursor: ScreenPoint | undefined;

  function acquire() {
    activeCount++;
    if (activeCount === 1 && options.acquireDisplayWakeLock) {
      try {
        wakeHandle = options.acquireDisplayWakeLock();
      } catch {
        wakeHandle = undefined;
      }
    }
  }

  function release() {
    if (activeCount <= 0) return;
    activeCount--;
    if (activeCount === 0 && wakeHandle !== undefined) {
      const handle = wakeHandle;
      wakeHandle = undefined;
      try {
        options.releaseDisplayWakeLock?.(handle);
      } catch {
        // Ignore platform release failures.
      }
    }
  }

  function distance(a: ScreenPoint, b: ScreenPoint): number {
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  function assertNoUserInterference(): void {
    if (!lastAutomationCursor || !options.getCursorPoint) return;
    const current = options.getCursorPoint();
    if (!current) return;
    const delta = distance(lastAutomationCursor, current);
    if (delta > yieldThresholdPx) {
      lastAutomationCursor = undefined;
      throw new HostError('CUA_USER_YIELDED', {
        displacementPx: Math.round(delta),
        thresholdPx: yieldThresholdPx,
      });
    }
  }

  async function runGuarded<T>(mutating: boolean, action: () => Promise<T>): Promise<T> {
    if (!mutating) {
      return action();
    }
    assertNoUserInterference();
    acquire();
    try {
      const result = await action();
      if (options.getCursorPoint) {
        lastAutomationCursor = options.getCursorPoint();
      }
      return result;
    } finally {
      release();
    }
  }

  function resetPointerBaseline(): void {
    lastAutomationCursor = undefined;
  }

  return {
    runGuarded,
    resetPointerBaseline,
    getActiveCount: () => activeCount,
    hasWakeLock: () => wakeHandle !== undefined,
  };
}

export type CuaSafetyGuard = ReturnType<typeof createCuaSafetyGuard>;

/**
 * Builds step-by-step macOS TCC permission guidance with System Settings deep links
 * for Screen Recording and Accessibility.
 */
export function buildMacPermissionGuidance(snapshot: CuaPermissionsState): CuaPermissionStep[] {
  return [
    {
      id: 'screenRecording',
      granted: snapshot.screenRecording === 'granted',
      status: snapshot.screenRecording,
      settingsUrl: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
      labelEn: 'Screen Recording (capture desktop screenshots)',
      labelZh: '屏幕录制（用于截取桌面画面）',
    },
    {
      id: 'accessibility',
      granted: snapshot.accessibility === 'granted',
      status: snapshot.accessibility,
      settingsUrl: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
      labelEn: 'Accessibility (read UI tree & send click/keyboard input)',
      labelZh: '辅助功能（用于读取界面树与模拟键鼠操作）',
    },
  ];
}
