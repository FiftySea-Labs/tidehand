export const OLDER_PAGES_RECLAIM_DELAY_MS = 1_500;
export const OLDER_PAGES_RECLAIM_MIN_MESSAGES = 150;
export const OLDER_PAGES_RECLAIM_VIRTUALIZED_MIN_MESSAGES = 400;

export interface OlderPagesReclaimState {
  olderCount: number;
  totalMessageCount: number;
  isPinnedAtBottom: boolean;
  isVirtualized?: boolean;
  hasActiveRun: boolean;
  loadingOlder: boolean;
  hasJumpOrSearchHighlight: boolean;
  hasReplyQuote?: boolean;
  shareSelectMode?: boolean;
  hasActiveTextSelection?: boolean;
}

/**
 * Returns true when the reader currently holds a non-collapsed text selection in the window.
 */
export function hasNonCollapsedWindowSelection(): boolean {
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return false;
  try {
    const sel = window.getSelection();
    return Boolean(sel && sel.isCollapsed === false);
  } catch {
    return false;
  }
}

/**
 * Returns true when an idle long conversation pinned at the bottom can safely
 * release prepended older history pages back to disk pagination without disrupting reading.
 */
export function canReclaimOlderPages(state: OlderPagesReclaimState): boolean {
  const minMessages = state.isVirtualized
    ? OLDER_PAGES_RECLAIM_VIRTUALIZED_MIN_MESSAGES
    : OLDER_PAGES_RECLAIM_MIN_MESSAGES;
  return (
    state.isPinnedAtBottom &&
    state.olderCount > 0 &&
    state.totalMessageCount > minMessages &&
    !state.hasActiveRun &&
    !state.loadingOlder &&
    !state.hasJumpOrSearchHighlight &&
    !state.hasReplyQuote &&
    !state.shareSelectMode &&
    !state.hasActiveTextSelection
  );
}

/**
 * Schedules a debounced reclaim of prepended `older()` pages after the reader
 * remains pinned at the bottom for `delayMs` (default 1.5s), immediately cancelling
 * if any eligibility condition changes.
 */
export function createOlderPagesReclaimController(options: {
  delayMs?: number;
  onReclaim: () => void;
  hasActiveSelection?: () => boolean;
}) {
  const delayMs = options.delayMs ?? OLDER_PAGES_RECLAIM_DELAY_MS;
  const checkSelection = options.hasActiveSelection ?? hasNonCollapsedWindowSelection;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function cancel() {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  }

  return {
    sync(state: OlderPagesReclaimState) {
      if (!canReclaimOlderPages(state)) {
        cancel();
        return;
      }
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (checkSelection()) return;
        options.onReclaim();
      }, delayMs);
    },
    cancel,
    dispose: cancel,
  };
}

/**
 * Releases prepended `older()` pages while preserving the reader's bottom scroll anchor
 * without a visual jump (`scrollTop` re-pinned through `adjustScrollTop` when provided
 * so the chat scroll controller's programmatic-scroll guard stays synchronized).
 */
export function reclaimOlderPagesWithoutJump(
  scroller: () => HTMLElement | undefined,
  release: () => void,
  adjustScrollTop?: (computeNextTop: (el: HTMLElement) => number) => void,
): void {
  const el = scroller();
  const distanceFromBottom = el ? Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight) : 0;
  release();
  if (!el) return;
  requestAnimationFrame(() => {
    if (adjustScrollTop) {
      adjustScrollTop((target) => Math.max(0, target.scrollHeight - target.clientHeight - distanceFromBottom));
    } else {
      el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - distanceFromBottom);
    }
  });
}

const UNCERTAIN_STEER_ERROR_RE =
  /^(?:TRANSPORT_(?:CLOSED|ABORTED|DISCONNECTED)|SESSION_CLOSED|RPC_TIMEOUT|TIMEOUT|REMOTE_RESULT_UNKNOWN|HOST_OFFLINE|REMOTE_(?:HOST_)?OFFLINE|RELAY_UNAVAILABLE|NETWORK_ERROR|SOCKET_CLOSED|CONNECTION_(?:CLOSED|LOST)|DISCONNECTED|RECONNECTING|NOT_CONNECTED|SERVICE_UNAVAILABLE|UNAVAILABLE|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH)$/;

export function isUncertainSteerErrorCode(code: unknown): boolean {
  return typeof code !== 'string' || !code.trim() || UNCERTAIN_STEER_ERROR_RE.test(code.trim().toUpperCase());
}

export function isUncertainSteerError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return isUncertainSteerErrorCode(code);
}

/**
 * Convenience wrapper combining debounced reclaim scheduling with jump-free scroll anchoring.
 */
export function createBotOlderPagesReclaim(
  scroller: () => HTMLElement | undefined,
  release: () => void,
  adjustScrollTop?: (computeNextTop: (el: HTMLElement) => number) => void,
) {
  return createOlderPagesReclaimController({
    onReclaim: () => reclaimOlderPagesWithoutJump(scroller, release, adjustScrollTop),
  });
}

/**
 * Observes a workspace host element's width (or its parent's width) via ResizeObserver
 * and returns a cleanup disposer.
 */
export function observeHostWidth(el: HTMLElement, onWidth: (width: number) => void): () => void {
  const target = el.parentElement ?? el;
  onWidth(target.clientWidth);
  if (typeof ResizeObserver === 'undefined') return () => {};
  const observer = new ResizeObserver((entries) => {
    onWidth(Math.round(entries[0]?.contentRect.width ?? target.clientWidth));
  });
  observer.observe(target);
  return () => observer.disconnect();
}
