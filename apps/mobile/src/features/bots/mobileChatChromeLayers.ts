/**
 * Shared z-index and scrim height constants for mobile chat floating chrome.
 *
 * Invariant enforced across 1:1 BOT chat and Group chat:
 *   message stream (0) < top gradient scrim < floating glass header < composer dock < scroll-to-bottom button < contextual reading nav pill.
 */
export const MOBILE_CHAT_CHROME_Z = {
  topScrim: 8,
  floatingHeader: 12,
  composerDock: 14,
  scrollToBottom: 15,
  navPill: 18,
} as const;

/** Extra height below `topChromeHeight` so the top gradient scrim fades smoothly beneath floating controls. */
export const MOBILE_CHAT_TOP_SCRIM_EXTRA_HEIGHT = 18;

/** Computes the total height of the top fade scrim behind floating chat chrome. */
export function resolveMobileChatTopScrimHeight(topChromeHeight: number): number {
  return Math.max(0, topChromeHeight) + MOBILE_CHAT_TOP_SCRIM_EXTRA_HEIGHT;
}
