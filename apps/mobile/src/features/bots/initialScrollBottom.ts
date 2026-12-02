/**
 * Pure initial scroll-to-bottom state tracker for Mobile virtualized chat lists
 * (`BotChatScreen` and `GroupChatScreen` backed by `@legendapp/list`).
 *
 * Ensures that opening a chat or switching sessions jumps to the latest message
 * once data arrives (and finishes settling as variable-height items measure),
 * while immediately yielding if the user drags the list or loads older history.
 */

export interface InitialBottomScrollTracker {
  /**
   * Notify the tracker of the current conversation key and message count.
   * Returns `true` when the list should jump to the bottom for initial hydration.
   */
  onMessagesChange(sessionKey: string | undefined, messageCount: number, nowMs?: number): boolean;
  /**
   * Notify the tracker when the list's measured content size grows.
   * Returns `true` if still inside the post-open settlement window and the user has not dragged.
   */
  onContentSizeChange(messageCount: number, nowMs?: number): boolean;
  /** True while we are awaiting or settling the initial jump to the bottom. */
  isSettling(nowMs?: number): boolean;
  /** Cancel initial bottom settlement as soon as the user begins dragging the list. */
  onUserDrag(): void;
  /** Mark initial bottom settlement done when the user explicitly loads older messages. */
  onLoadOlder(): void;
}

export const DEFAULT_SETTLE_WINDOW_MS = 450;

export function createInitialBottomScrollTracker(
  settleWindowMs = DEFAULT_SETTLE_WINDOW_MS,
): InitialBottomScrollTracker {
  let activeKey: string | undefined;
  let pendingInitial = false;
  let settleUntilMs = 0;
  let userDragged = false;

  return {
    onMessagesChange(sessionKey, messageCount, nowMs = Date.now()) {
      if (sessionKey !== activeKey) {
        activeKey = sessionKey;
        pendingInitial = Boolean(sessionKey);
        settleUntilMs = 0;
        userDragged = false;
      }

      if (!activeKey || userDragged || !pendingInitial) {
        return false;
      }

      if (messageCount > 0) {
        pendingInitial = false;
        settleUntilMs = nowMs + settleWindowMs;
        return true;
      }

      return false;
    },

    onContentSizeChange(messageCount, nowMs = Date.now()) {
      if (!activeKey || userDragged || messageCount <= 0) {
        return false;
      }
      if (pendingInitial) {
        pendingInitial = false;
        settleUntilMs = nowMs + settleWindowMs;
        return true;
      }
      return nowMs <= settleUntilMs;
    },

    isSettling(nowMs = Date.now()) {
      return !userDragged && (pendingInitial || nowMs <= settleUntilMs);
    },

    onUserDrag() {
      userDragged = true;
      pendingInitial = false;
      settleUntilMs = 0;
    },

    onLoadOlder() {
      pendingInitial = false;
      settleUntilMs = 0;
    },
  };
}
