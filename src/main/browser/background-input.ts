import type { Page } from 'playwright-core';
import { withTimeout } from './driver/timeout';

const SCROLL_FRAME_WAIT_LIMIT_MS = 1_500;

/**
 * Standard key name normalization and US virtual key codes so web apps inspecting
 * `keyCode`/`which` recognize function keys, Insert, and modifiers cleanly.
 */
export const BROWSER_KEY_ALIASES: Record<string, { key: string; windowsVirtualKeyCode: number }> = {
  shift: { key: 'Shift', windowsVirtualKeyCode: 16 },
  control: { key: 'Control', windowsVirtualKeyCode: 17 },
  ctrl: { key: 'Control', windowsVirtualKeyCode: 17 },
  alt: { key: 'Alt', windowsVirtualKeyCode: 18 },
  meta: { key: 'Meta', windowsVirtualKeyCode: 91 },
  cmd: { key: 'Meta', windowsVirtualKeyCode: 91 },
  command: { key: 'Meta', windowsVirtualKeyCode: 91 },
  insert: { key: 'Insert', windowsVirtualKeyCode: 45 },
  enter: { key: 'Enter', windowsVirtualKeyCode: 13 },
  escape: { key: 'Escape', windowsVirtualKeyCode: 27 },
  esc: { key: 'Escape', windowsVirtualKeyCode: 27 },
  tab: { key: 'Tab', windowsVirtualKeyCode: 9 },
  backspace: { key: 'Backspace', windowsVirtualKeyCode: 8 },
  delete: { key: 'Delete', windowsVirtualKeyCode: 46 },
  ...Object.fromEntries(
    Array.from({ length: 24 }, (_, idx) => {
      const n = idx + 1;
      return [`f${n}`, { key: `F${n}`, windowsVirtualKeyCode: 111 + n }];
    }),
  ),
};

export function normalizeBrowserKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (!trimmed) return 'Enter';
  if (trimmed.includes('+')) {
    return trimmed
      .split('+')
      .map((part) => {
        const hit = BROWSER_KEY_ALIASES[part.trim().toLowerCase()];
        return hit ? hit.key : part.trim();
      })
      .join('+');
  }
  const hit = BROWSER_KEY_ALIASES[trimmed.toLowerCase()];
  return hit ? hit.key : trimmed;
}

export interface CdpFocusSessionLike {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  detach?: () => Promise<void> | void;
}

export type FocusEmulationSessionMap = WeakMap<object, Promise<CdpFocusSessionLike | null> | CdpFocusSessionLike>;

export interface IdleFocusTeardownWebContentsLike {
  isDestroyed: () => boolean;
  debugger?: {
    isAttached: () => boolean;
    attach: (protocolVersion?: string) => void;
    detach: () => void;
    sendCommand: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  };
}

/**
 * Enables Chromium CDP focus emulation on demand for input actions targeting
 * hidden/background tabs (`Emulation.setFocusEmulationEnabled`) without stealing
 * OS window focus. Keeps the live `CDPSession` cached in `focusSessions` (closing
 * a CDP session in Chromium runs `EmulationHandler::Disable()`, which would
 * immediately revoke focus emulation) and cleans it up on page `close` or explicit
 * teardown. Read-only inspection tools must never call this.
 */
export async function ensureBackgroundFocusEmulation(
  page: Page,
  focusSessions: FocusEmulationSessionMap,
  createCdp?: (page: Page) => Promise<CdpFocusSessionLike>,
): Promise<boolean> {
  const existing = focusSessions.get(page);
  if (existing) {
    const resolved = await Promise.resolve(existing).catch(() => null);
    return resolved !== null;
  }

  const factory =
    createCdp ??
    (async (target: Page) => {
      const ctx = target.context() as unknown as {
        newCDPSession?: (p: Page) => Promise<CdpFocusSessionLike>;
      };
      if (typeof ctx?.newCDPSession !== 'function') {
        throw new Error('CDP_SESSION_UNAVAILABLE');
      }
      return ctx.newCDPSession(target);
    });

  let pending: Promise<CdpFocusSessionLike | null> | undefined;
  pending = (async (): Promise<CdpFocusSessionLike | null> => {
    let cdp: CdpFocusSessionLike | undefined;
    try {
      cdp = await factory(page);
      await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
      if (pending && focusSessions.get(page) === pending) {
        focusSessions.set(page, cdp);
      }
      const closeable = page as unknown as { once?: (event: string, listener: () => void) => void };
      if (typeof closeable?.once === 'function') {
        closeable.once('close', () => {
          void releaseBackgroundFocusEmulation(page, focusSessions);
        });
      }
      return cdp;
    } catch {
      if (pending && focusSessions.get(page) === pending) {
        focusSessions.delete(page);
      }
      if (cdp && typeof cdp.detach === 'function') {
        try {
          await cdp.detach();
        } catch {
          // Best-effort cleanup of failed CDP session.
        }
      }
      // Non-Chromium or detached targets fall back gracefully without crashing the action.
      return null;
    }
  })();

  focusSessions.set(page, pending);
  const resolved = await pending;
  return resolved !== null;
}

/**
 * Releases and detaches a cached background focus-emulation `CDPSession` for `page`,
 * removing it from `focusSessions` so future interactions re-enable focus emulation cleanly.
 */
export async function releaseBackgroundFocusEmulation(
  page: object,
  focusSessions: FocusEmulationSessionMap,
): Promise<boolean> {
  const entry = focusSessions.get(page);
  if (!entry) return false;
  focusSessions.delete(page);
  const cdp = await Promise.resolve(entry).catch(() => null);
  if (!cdp) return false;
  try {
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false });
  } catch {
    // Target may already be closed or detached.
  }
  if (typeof cdp.detach === 'function') {
    try {
      await cdp.detach();
    } catch {
      // Best-effort session cleanup.
    }
  }
  return true;
}

/**
 * Disables CDP focus emulation on an idle Electron `WebContents` before enabling
 * background throttling so hidden tabs release artificial focus state cleanly.
 * Never attaches or detaches the debugger while active CDP sessions exist.
 */
export async function teardownIdleFocusEmulation(
  webContents: IdleFocusTeardownWebContentsLike | undefined,
  options?: { hasActiveSessions?: () => boolean },
): Promise<boolean> {
  if (!webContents || webContents.isDestroyed() || !webContents.debugger) return false;
  if (options?.hasActiveSessions?.()) return false;
  const dbg = webContents.debugger;
  const wasAttached = dbg.isAttached();
  let attachedTemporarily = false;
  try {
    if (!wasAttached) {
      dbg.attach('1.3');
      attachedTemporarily = true;
    }
    await dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false });
    return true;
  } catch {
    // Best-effort teardown; debugger may be unavailable on closed or restricted targets.
    return false;
  } finally {
    // Re-check active sessions after awaiting sendCommand so an incoming CDP session
    // that reused `dbg` is never torn down mid-flight.
    if (attachedTemporarily && !webContents.isDestroyed() && dbg.isAttached() && !options?.hasActiveSessions?.()) {
      try {
        dbg.detach();
      } catch {
        // Best-effort debugger detach after idle focus teardown.
      }
    }
  }
}

/**
 * Waits up to two animation frames (bounded by `limitMs`) after scrolling so
 * background tabs flush their compositor frame before reading scroll offsets.
 */
export async function waitTwoAnimationFrames(
  page: Page,
  limitMs = SCROLL_FRAME_WAIT_LIMIT_MS,
): Promise<{ scrollX: number; scrollY: number }> {
  return withTimeout(
    page.evaluate(
      (maxWait: number) =>
        new Promise<{ scrollX: number; scrollY: number }>((resolve) => {
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            resolve({ scrollX: window.scrollX || 0, scrollY: window.scrollY || 0 });
          };
          const timer = setTimeout(done, Math.max(50, maxWait));
          if (typeof requestAnimationFrame !== 'function') {
            clearTimeout(timer);
            done();
            return;
          }
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              clearTimeout(timer);
              done();
            });
          });
        }),
      limitMs,
    ),
    Math.max(2_000, limitMs + 1_000),
    'waitTwoAnimationFrames',
  );
}

/**
 * Translates raw Playwright/CDP timeout exceptions into actionable diagnostics
 * for the calling agent instead of masking the real root cause.
 */
export function describeBrowserActionError(action: string, error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const singleLine = raw.replace(/\s+/g, ' ').trim();
  if (/timed?\s*out/i.test(singleLine)) {
    if (/waiting for locator|waiting for selector|element is not visible/i.test(singleLine)) {
      return `Browser ${action} timed out because the target element did not become visible or actionable. Call browser_snapshot to refresh refs before retrying. (${singleLine.slice(0, 220)})`;
    }
    if (/intercepts pointer events/i.test(singleLine)) {
      return `Browser ${action} timed out because another overlay or modal intercepted pointer events. Dismiss the overlay or call browser_snapshot. (${singleLine.slice(0, 220)})`;
    }
    return `Browser ${action} timed out waiting for the tab to respond. Verify the active tab with browser_tabs (list) or browser_snapshot and retry once. (${singleLine.slice(0, 220)})`;
  }
  return singleLine.slice(0, 320) || `Browser ${action} failed`;
}

/**
 * Tears down idle CDP focus emulation and enables background throttling
 * when the Electron WebContents is still live, idle, and has no active sessions
 * both before and after tearing down focus emulation.
 */
export async function throttleIdleWebContents(
  webContents: IdleFocusTeardownWebContentsLike & { setBackgroundThrottling(allowed: boolean): void },
  isStillEligible: () => boolean,
  options?: { hasActiveSessions?: () => boolean },
): Promise<boolean> {
  if (!isStillEligible() || webContents.isDestroyed() || options?.hasActiveSessions?.()) return false;
  await teardownIdleFocusEmulation(webContents, options);
  if (!isStillEligible() || webContents.isDestroyed() || options?.hasActiveSessions?.()) return false;
  webContents.setBackgroundThrottling(true);
  return true;
}

/**
 * Probes an idle Electron live-view entry for unsent drafts, tears down CDP focus
 * emulation, and enables background throttling only if the entry remains idle,
 * hidden, and session-free both before and after each async boundary.
 */
export async function throttleIdleLiveViewEntry<
  T extends {
    tabId: string;
    lastUsedAt: number;
    throttled: boolean;
    hasUnsentDraft?: boolean;
    sessions: { size: number };
    view: {
      webContents: IdleFocusTeardownWebContentsLike & { setBackgroundThrottling(allowed: boolean): void };
    };
  },
>(
  entry: T,
  ctx: {
    idleThrottleMs: number;
    isEligible: () => boolean;
    probeUnsentDraft: (wc: T['view']['webContents']) => Promise<boolean>;
  },
): Promise<boolean> {
  const canThrottle = () =>
    ctx.isEligible() &&
    entry.sessions.size === 0 &&
    Date.now() - entry.lastUsedAt >= ctx.idleThrottleMs &&
    !entry.throttled &&
    !entry.view.webContents.isDestroyed();
  if (!canThrottle()) return false;
  entry.hasUnsentDraft = await ctx.probeUnsentDraft(entry.view.webContents);
  if (
    await throttleIdleWebContents(entry.view.webContents, canThrottle, {
      hasActiveSessions: () => entry.sessions.size > 0,
    })
  ) {
    entry.throttled = true;
    return true;
  }
  return false;
}
