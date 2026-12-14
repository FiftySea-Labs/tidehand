export const OLDER_PAGES_RECLAIM_DELAY_MS = 1_500;
export const OLDER_PAGES_RECLAIM_MIN_MESSAGES = 150;

export interface OlderPagesReclaimState {
  olderCount: number;
  totalMessageCount: number;
  isPinnedAtBottom: boolean;
  hasActiveRun: boolean;
  loadingOlder: boolean;
  hasJumpOrSearchHighlight: boolean;
}

/**
 * Returns true when an idle long conversation pinned at the bottom can safely
 * release prepended older history pages back to disk pagination without disrupting reading.
 */
export function canReclaimOlderPages(state: OlderPagesReclaimState): boolean {
  return (
    state.isPinnedAtBottom &&
    state.olderCount > 0 &&
    state.totalMessageCount > OLDER_PAGES_RECLAIM_MIN_MESSAGES &&
    !state.hasActiveRun &&
    !state.loadingOlder &&
    !state.hasJumpOrSearchHighlight
  );
}

/**
 * Schedules a debounced reclaim of prepended `older()` pages after the reader
 * remains pinned at the bottom for `delayMs` (default 1.5s), immediately cancelling
 * if any eligibility condition changes.
 */
export function createOlderPagesReclaimController(options: { delayMs?: number; onReclaim: () => void }) {
  const delayMs = options.delayMs ?? OLDER_PAGES_RECLAIM_DELAY_MS;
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
        options.onReclaim();
      }, delayMs);
    },
    cancel,
    dispose: cancel,
  };
}

/**
 * Releases prepended `older()` pages while preserving the reader's bottom scroll anchor
 * without a visual jump (`scrollTop` re-pinned to `scrollHeight` on the next animation frame).
 */
export function reclaimOlderPagesWithoutJump(scroller: () => HTMLElement | undefined, release: () => void): void {
  const el = scroller();
  const distanceFromBottom = el ? Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight) : 0;
  release();
  if (!el) return;
  requestAnimationFrame(() => {
    el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - distanceFromBottom);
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
export function createBotOlderPagesReclaim(scroller: () => HTMLElement | undefined, release: () => void) {
  return createOlderPagesReclaimController({
    onReclaim: () => reclaimOlderPagesWithoutJump(scroller, release),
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
