import type { Page } from 'playwright-core';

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
}

/**
 * Enables Chromium CDP focus emulation on demand for input actions targeting
 * hidden/background tabs (`Emulation.setFocusEmulationEnabled`) without stealing
 * OS window focus. Read-only inspection tools must never call this.
 */
export async function ensureBackgroundFocusEmulation(
  page: Page,
  emulatedPages: WeakSet<object>,
  createCdp?: (page: Page) => Promise<CdpFocusSessionLike>,
): Promise<boolean> {
  if (emulatedPages.has(page)) return true;
  try {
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
    const cdp = await factory(page);
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    emulatedPages.add(page);
    return true;
  } catch {
    // Non-Chromium or detached targets fall back gracefully without crashing the action.
    return false;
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
  return page.evaluate(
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
  );
}

/**
 * Translates raw Playwright/CDP timeout exceptions into actionable diagnostics
 * for the calling agent instead of masking the real root cause.
 */
export function describeBrowserActionError(action: string, error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const singleLine = raw.replace(/\s+/g, ' ').trim();
  if (/timeout/i.test(singleLine)) {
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
