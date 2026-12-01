const ALLOWED_POPUP_DISPOSITIONS = new Set(['foreground-tab', 'background-tab', 'new-window']);

export interface PopupDecisionInput {
  disposition: string;
  url: string;
  currentTabCount: number;
  maxTabs: number;
  isUrlAllowed: (url: string) => boolean;
}

export type PopupDecision =
  | { allow: true }
  | { allow: false; reason: 'UNSUPPORTED_DISPOSITION' | 'URL_BLOCKED' | 'TAB_LIMIT_REACHED' };

/**
 * Evaluates whether a `window.open` request from an embedded browser tab should
 * be adopted into a native managed `WebContentsView` tab preserving `window.opener`.
 */
export function evaluatePopupRequest(input: PopupDecisionInput): PopupDecision {
  if (!ALLOWED_POPUP_DISPOSITIONS.has(input.disposition)) {
    return { allow: false, reason: 'UNSUPPORTED_DISPOSITION' };
  }
  if (!input.isUrlAllowed(input.url)) {
    return { allow: false, reason: 'URL_BLOCKED' };
  }
  if (input.currentTabCount >= input.maxTabs) {
    return { allow: false, reason: 'TAB_LIMIT_REACHED' };
  }
  return { allow: true };
}

/**
 * Selects which tab should become active after closing a tab.
 * Closing a popup returns focus to its live opener tab first; otherwise falls
 * back to the adjacent sibling tab.
 */
export function selectNextActiveTabAfterClose(
  closedTab: { tabId: string; openerTabId?: string },
  orderedTabIdsBeforeClose: readonly string[],
  liveTabIdsAfterClose: ReadonlySet<string>,
): string | undefined {
  if (closedTab.openerTabId && liveTabIdsAfterClose.has(closedTab.openerTabId)) {
    return closedTab.openerTabId;
  }
  const closedIndex = orderedTabIdsBeforeClose.indexOf(closedTab.tabId);
  if (closedIndex >= 0) {
    const after = orderedTabIdsBeforeClose.slice(closedIndex + 1).find((id) => liveTabIdsAfterClose.has(id));
    if (after) return after;
    const before = orderedTabIdsBeforeClose
      .slice(0, closedIndex)
      .reverse()
      .find((id) => liveTabIdsAfterClose.has(id));
    if (before) return before;
  }
  return [...liveTabIdsAfterClose].at(-1);
}
