/**
 * Pure initial scroll-to-bottom state tracker, settle timer scheduler, list-reset
 * key tracker, and row height estimator for Mobile virtualized chat lists
 * (`EmbeddedBotChatView` and `EmbeddedGroupChatView` backed by `@legendapp/list`).
 *
 * Ensures that:
 * 1. Opening a chat or switching sessions jumps to the true bottom once data arrives
 *    and continues settling across variable-height measurement, async images, and
 *    cache-to-Relay tail updates, converging early once stably landed at the bottom.
 * 2. Switching between concrete sessions or entities resets `LegendList` cleanly
 *    without flashing when a fresh draft binds its first `undefined -> sessionId`.
 * 3. User drag, iPad trackpad/wheel upward scroll, explicit older-history loading,
 *    or navigation jumps yield immediately; returning near bottom cleanly re-enables
 *    tail-append following.
 */

export interface MobileInitialScrollMetrics {
  readonly offsetY: number;
  readonly contentHeight: number;
  readonly viewportHeight: number;
}

export type MobileInitialScrollAction = 'none' | 'initial' | 'tail-append';

export interface InitialBottomScrollTracker {
  /**
   * Notify the tracker of the current conversation key and message count.
   * Returns `true` when the list should jump to the bottom for initial hydration.
   */
  onMessagesChange(sessionKey: string | undefined, messageCount: number, nowMs?: number): boolean;
  /**
   * Notify the tracker of the current conversation key, displayed row count (including
   * any active streaming row), and tail signature (last row ID + tail chrome).
   * Distinguishes initial hydration from cache-to-Relay tail appends without triggering
   * on older-history prepends (where `tailKey` stays unchanged).
   */
  onTailUpdate(
    sessionKey: string | undefined,
    displayCount: number,
    tailKey: string | undefined,
    options?: { readonly isNearBottom?: boolean; readonly nowMs?: number },
  ): MobileInitialScrollAction;
  /**
   * Feed real scroll metrics from `LegendList.onScroll` so settle checkpoints can verify
   * whether the viewport truly landed at the bottom, converge early after height stability,
   * or yield immediately on upward wheel/trackpad scroll.
   */
  onScrollMetrics(metrics: MobileInitialScrollMetrics, nowMs?: number): void;
  /**
   * Notify the tracker when the list's measured content size changes.
   * Returns `true` if still inside an active settlement window and height grew or the
   * viewport still needs bottom correction. Never steals `pendingInitial` from `onTailUpdate`.
   */
  onContentSizeChange(messageCount: number, nowMs?: number, contentHeight?: number): boolean;
  /**
   * True when still inside an active settle window and real scroll metrics have not yet
   * confirmed landing within tolerance of the bottom edge.
   */
  needsCorrection(nowMs?: number): boolean;
  /** True while we are awaiting or settling the initial jump to the bottom. */
  isSettling(nowMs?: number): boolean;
  /** Cancel initial bottom settlement as soon as the user begins dragging the list. */
  onUserDrag(): void;
  /** Mark initial bottom settlement done when the user explicitly loads older messages. */
  onLoadOlder(): void;
}

export const DEFAULT_SETTLE_WINDOW_MS = 1800;
export const TAIL_APPEND_SETTLE_WINDOW_MS = 600;
export const INITIAL_SETTLE_LANDING_TOLERANCE_PX = 24;
export const INITIAL_SETTLE_STABLE_LAND_MS = 260;
export const MIN_INITIAL_SETTLE_CONVERGE_MS = 550;

export function createInitialBottomScrollTracker(
  settleWindowMs = DEFAULT_SETTLE_WINDOW_MS,
): InitialBottomScrollTracker {
  let activeKey: string | undefined;
  let pendingInitial = false;
  let settleStartedAtMs = 0;
  let settleUntilMs = 0;
  let initialInterrupted = false;
  let lastTailKey: string | undefined;
  let hasMeasuredScroll = false;
  let lastOffsetY = 0;
  let lastContentHeight = 0;
  let lastViewportHeight = 0;
  let lastDistanceFromBottom = Number.POSITIVE_INFINITY;
  let lastContentHeightChangeMs = 0;
  let landedStableSinceMs = 0;

  function resetForSession(nextKey: string | undefined): void {
    activeKey = nextKey;
    pendingInitial = Boolean(nextKey);
    settleStartedAtMs = 0;
    settleUntilMs = 0;
    initialInterrupted = false;
    lastTailKey = undefined;
    hasMeasuredScroll = false;
    lastOffsetY = 0;
    lastContentHeight = 0;
    lastViewportHeight = 0;
    lastDistanceFromBottom = Number.POSITIVE_INFINITY;
    lastContentHeightChangeMs = 0;
    landedStableSinceMs = 0;
  }

  function maybeConverge(nowMs: number): void {
    if (settleUntilMs <= 0 || !hasMeasuredScroll) return;
    if (lastDistanceFromBottom > INITIAL_SETTLE_LANDING_TOLERANCE_PX) return;
    if (landedStableSinceMs <= 0) {
      landedStableSinceMs = nowMs;
      return;
    }
    // Never close the settle window before the minimum layout-settle floor so heavy
    // multi-block messages (e.g. 15+ code fences on narrow phone screens) cannot be
    // prematurely converged by an early scroll event measured against estimated heights.
    const minConvergeAge = Math.min(MIN_INITIAL_SETTLE_CONVERGE_MS, settleWindowMs);
    if (nowMs < settleStartedAtMs + minConvergeAge) {
      return;
    }
    if (
      nowMs >= landedStableSinceMs + INITIAL_SETTLE_STABLE_LAND_MS &&
      nowMs >= lastContentHeightChangeMs + INITIAL_SETTLE_STABLE_LAND_MS
    ) {
      settleUntilMs = 0;
    }
  }

  return {
    onMessagesChange(sessionKey, messageCount, nowMs = Date.now()) {
      if (sessionKey !== activeKey) {
        resetForSession(sessionKey);
      }

      if (!activeKey || initialInterrupted || !pendingInitial) {
        return false;
      }

      if (messageCount > 0) {
        pendingInitial = false;
        settleStartedAtMs = nowMs;
        settleUntilMs = nowMs + settleWindowMs;
        lastContentHeightChangeMs = nowMs;
        landedStableSinceMs = 0;
        return true;
      }

      return false;
    },

    onTailUpdate(sessionKey, displayCount, tailKey, options) {
      const nowMs = options?.nowMs ?? Date.now();
      if (sessionKey !== activeKey) {
        resetForSession(sessionKey);
      }

      if (!activeKey || displayCount <= 0) {
        return 'none';
      }

      if (pendingInitial) {
        if (initialInterrupted) {
          return 'none';
        }
        pendingInitial = false;
        settleStartedAtMs = nowMs;
        settleUntilMs = nowMs + settleWindowMs;
        lastContentHeightChangeMs = nowMs;
        landedStableSinceMs = 0;
        lastTailKey = tailKey;
        return 'initial';
      }

      maybeConverge(nowMs);
      const prevTailKey = lastTailKey;
      lastTailKey = tailKey;
      if (!tailKey || tailKey === prevTailKey) {
        return 'none';
      }

      // Allow tail-append follow whenever still settling OR once the user is back near bottom
      // (even after an earlier drag within the same session).
      if ((!initialInterrupted && nowMs <= settleUntilMs) || options?.isNearBottom) {
        initialInterrupted = false;
        settleStartedAtMs = nowMs;
        settleUntilMs = Math.max(settleUntilMs, nowMs + TAIL_APPEND_SETTLE_WINDOW_MS);
        lastContentHeightChangeMs = nowMs;
        landedStableSinceMs = 0;
        return 'tail-append';
      }

      return 'none';
    },

    onScrollMetrics(metrics, nowMs = Date.now()) {
      if (
        !Number.isFinite(metrics.offsetY) ||
        !Number.isFinite(metrics.contentHeight) ||
        !Number.isFinite(metrics.viewportHeight) ||
        metrics.contentHeight <= 0 ||
        metrics.viewportHeight <= 0
      ) {
        return;
      }

      const clampedOffset = Math.max(0, metrics.offsetY);
      const contentStable = Math.abs(metrics.contentHeight - lastContentHeight) <= 2;

      // Detect iPad trackpad/mouse wheel upward scrolling (which fires `onScroll` without
      // `onScrollBeginDrag`) only after LegendList's own 500ms `initialScroll` clamp window
      // has passed and the viewport moves decisively away from the bottom.
      const nextMaxScrollable = Math.max(0, metrics.contentHeight - metrics.viewportHeight);
      const nextDistanceFromBottom = Math.max(0, nextMaxScrollable - clampedOffset);
      if (
        hasMeasuredScroll &&
        landedStableSinceMs > 0 &&
        nowMs >= settleStartedAtMs + MIN_INITIAL_SETTLE_CONVERGE_MS &&
        contentStable &&
        clampedOffset < lastOffsetY - 40 &&
        nextDistanceFromBottom > INITIAL_SETTLE_LANDING_TOLERANCE_PX * 3 &&
        nowMs <= settleUntilMs
      ) {
        initialInterrupted = true;
        pendingInitial = false;
        settleUntilMs = 0;
        landedStableSinceMs = 0;
      }

      if (metrics.contentHeight > lastContentHeight + 2) {
        lastContentHeightChangeMs = nowMs;
        landedStableSinceMs = 0;
      }

      lastOffsetY = clampedOffset;
      lastContentHeight = metrics.contentHeight;
      lastViewportHeight = metrics.viewportHeight;
      const maxScrollable = Math.max(0, lastContentHeight - lastViewportHeight);
      lastDistanceFromBottom = Math.max(0, maxScrollable - lastOffsetY);
      hasMeasuredScroll = true;

      if (lastDistanceFromBottom <= INITIAL_SETTLE_LANDING_TOLERANCE_PX) {
        if (landedStableSinceMs === 0) {
          landedStableSinceMs = nowMs;
        }
        maybeConverge(nowMs);
      } else {
        landedStableSinceMs = 0;
      }
    },

    onContentSizeChange(messageCount, nowMs = Date.now(), contentHeight) {
      const prevHeight = lastContentHeight;
      const hasHeight = typeof contentHeight === 'number' && Number.isFinite(contentHeight) && contentHeight > 0;
      const grew = hasHeight && contentHeight > prevHeight + 2;

      if (hasHeight) {
        lastContentHeight = contentHeight;
        if (lastViewportHeight > 0) {
          const maxScrollable = Math.max(0, contentHeight - lastViewportHeight);
          lastDistanceFromBottom = Math.max(0, maxScrollable - lastOffsetY);
          hasMeasuredScroll = true;
        }
        if (grew) {
          lastContentHeightChangeMs = nowMs;
          landedStableSinceMs = 0;
        }
      }

      if (!activeKey || initialInterrupted || messageCount <= 0) {
        return false;
      }

      if (pendingInitial) {
        // Jump immediately on early layout without consuming `pendingInitial`, so the
        // passive `onTailUpdate` effect still schedules the full `'initial'` checkpoint burst.
        lastContentHeightChangeMs = nowMs;
        return true;
      }

      maybeConverge(nowMs);
      if (nowMs > settleUntilMs) {
        return false;
      }

      if (hasHeight && !grew && hasMeasuredScroll && lastDistanceFromBottom <= INITIAL_SETTLE_LANDING_TOLERANCE_PX) {
        return false;
      }

      return true;
    },

    needsCorrection(nowMs = Date.now()) {
      maybeConverge(nowMs);
      if (!activeKey || initialInterrupted || pendingInitial || nowMs > settleUntilMs) {
        return false;
      }
      if (!hasMeasuredScroll) {
        return true;
      }
      return lastDistanceFromBottom > INITIAL_SETTLE_LANDING_TOLERANCE_PX;
    },

    isSettling(nowMs = Date.now()) {
      maybeConverge(nowMs);
      return !initialInterrupted && (pendingInitial || nowMs <= settleUntilMs);
    },

    onUserDrag() {
      initialInterrupted = true;
      pendingInitial = false;
      settleUntilMs = 0;
      landedStableSinceMs = 0;
    },

    onLoadOlder() {
      pendingInitial = false;
      settleUntilMs = 0;
      landedStableSinceMs = 0;
    },
  };
}

export const INITIAL_SETTLE_CHECKPOINTS_MS = [60, 180, 380, 750, 1250] as const;
export const TAIL_APPEND_CHECKPOINTS_MS = [80, 240, 500] as const;
const UNCONDITIONAL_SETTLE_PREFIX_MS = 180;

export interface MobileInitialSettleSchedulerEnv {
  readonly requestAnimationFrame: (cb: () => void) => number;
  readonly cancelAnimationFrame: (id: number) => void;
  readonly setTimeout: (cb: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  readonly clearTimeout: (id: ReturnType<typeof setTimeout>) => void;
  readonly now: () => number;
}

export interface MobileInitialSettleScheduler {
  schedule(mode: 'initial' | 'tail-append'): void;
  cancel(): void;
}

/**
 * Pure timer-bag scheduler for Mobile initial/tail bottom settlement.
 * Kept decoupled from `messages.length` effect cleanups so in-flight checkpoints survive
 * cache-to-Relay updates on the same session and only cancel on session switch, drag, or unmount.
 */
export function createMobileInitialSettleScheduler(params: {
  readonly tracker: InitialBottomScrollTracker;
  readonly scrollToEnd: (phase: 'initial' | 'verify') => void;
  readonly onMarkNearBottom: () => void;
  readonly env?: Partial<MobileInitialSettleSchedulerEnv>;
}): MobileInitialSettleScheduler {
  const raf = params.env?.requestAnimationFrame ?? ((cb) => requestAnimationFrame(cb));
  const cancelRaf = params.env?.cancelAnimationFrame ?? ((id) => cancelAnimationFrame(id));
  const setTimer = params.env?.setTimeout ?? ((cb, ms) => setTimeout(cb, ms));
  const clearTimer = params.env?.clearTimeout ?? ((id) => clearTimeout(id));
  const now = params.env?.now ?? (() => Date.now());

  let rafId: number | null = null;
  let timers: Array<ReturnType<typeof setTimeout>> = [];

  function cancel(): void {
    if (rafId !== null) {
      cancelRaf(rafId);
      rafId = null;
    }
    for (const tid of timers) {
      clearTimer(tid);
    }
    timers = [];
  }

  function schedule(mode: 'initial' | 'tail-append'): void {
    cancel();
    params.onMarkNearBottom();

    rafId = raf(() => {
      rafId = null;
      if (!params.tracker.isSettling(now())) return;
      params.scrollToEnd('initial');
    });

    const checkpoints = mode === 'initial' ? INITIAL_SETTLE_CHECKPOINTS_MS : TAIL_APPEND_CHECKPOINTS_MS;
    for (const delay of checkpoints) {
      const tid = setTimer(() => {
        const ts = now();
        if (!params.tracker.isSettling(ts)) return;
        if (delay <= UNCONDITIONAL_SETTLE_PREFIX_MS || params.tracker.needsCorrection(ts)) {
          params.scrollToEnd(delay <= 60 ? 'initial' : 'verify');
        }
      }, delay);
      timers.push(tid);
    }
  }

  return { schedule, cancel };
}

export interface MobileChatListResetKeyTracker {
  /**
   * Returns a stable React `key` for `<LegendList>`:
   * - Preserves the key when a draft conversation binds its first concrete session
   *   (`undefined -> sessionId`) so sending the first message never remounts the list.
   * - Advances the key when switching `entityId` or switching from one concrete
   *   `sessionId` to another, cleanly clearing stale scroll offset and size caches.
   */
  resolve(entityId: string | undefined, sessionId: string | undefined): string;
}

export function createMobileChatListResetKeyTracker(): MobileChatListResetKeyTracker {
  let initialized = false;
  let activeEntityId: string | undefined;
  let concreteSessionId: string | undefined;
  let generation = 0;

  return {
    resolve(entityId, sessionId) {
      const normalizedEntity = entityId ?? '';
      const normalizedSession = sessionId || undefined;
      if (!initialized) {
        initialized = true;
        activeEntityId = normalizedEntity;
        concreteSessionId = normalizedSession;
        return `${activeEntityId}:${generation}`;
      }

      if (normalizedEntity !== activeEntityId) {
        generation += 1;
        activeEntityId = normalizedEntity;
        concreteSessionId = normalizedSession;
        return `${activeEntityId}:${generation}`;
      }

      if (concreteSessionId === undefined) {
        // First concrete session binding on a fresh draft: keep list mounted.
        concreteSessionId = normalizedSession;
      } else if (normalizedSession !== concreteSessionId) {
        generation += 1;
        concreteSessionId = normalizedSession;
      }

      return `${activeEntityId}:${generation}`;
    },
  };
}

export interface MobileMessageHeightHint {
  readonly role?: string;
  readonly sender?: { readonly kind?: string };
  readonly kind?: string;
  readonly text?: string;
  readonly attachments?: readonly { readonly kind?: string; readonly mimeType?: string }[];
  readonly uiBlocks?: readonly unknown[];
  readonly streaming?: boolean;
}

/**
 * Deterministic per-message height estimator for `LegendList.getEstimatedItemSize`.
 * Avoids the large undershoot caused by a flat 96px estimate on long Markdown, code,
 * media, and A2UI assistant replies so `initialScrollIndex` and `scrollToEnd` land
 * close to the real bottom on frame 0.
 */
export function estimateMobileMessageHeight(item: MobileMessageHeightHint | undefined | null): number {
  if (!item) return 96;
  const isSystem = item.kind === 'compaction' || item.role === 'system' || item.sender?.kind === 'system';
  if (isSystem) return 48;

  const isUser = item.role === 'user' || item.sender?.kind === 'user';
  const text = item.text ?? '';
  const textLen = text.length;
  const attachments = item.attachments ?? [];
  const hasMediaAttachment = attachments.some(
    (att) => att.kind === 'image' || att.kind === 'video' || att.mimeType?.startsWith('image/'),
  );
  const attachmentHeight =
    attachments.length === 0
      ? 0
      : hasMediaAttachment
        ? 190 + Math.min(2, attachments.length - 1) * 90
        : attachments.length * 64;

  if (isUser) {
    return 76 + Math.min(260, Math.round(textLen / 5)) + attachmentHeight;
  }

  const uiBlockCount = item.uiBlocks?.length ?? 0;
  const fenceCount = Math.floor((text.match(/```/g)?.length ?? 0) / 2);
  const hasTable = text.includes('\n|');
  const richBoost = Math.min(1800, fenceCount * 110 + (hasTable ? 120 : 0));
  return 116 + Math.min(1600, Math.round(textLen / 2.2)) + richBoost + attachmentHeight + uiBlockCount * 220;
}

/**
 * Derives display row count (including any unpersisted live streaming row) and tail
 * activity signature for Mobile 1:1 BOT initial/tail bottom settlement.
 */
export function deriveMobileBotScrollTailState(params: {
  readonly messages: readonly { readonly id: string; readonly role: string; readonly runId?: string }[];
  readonly activeStreamRunId: string | undefined;
  readonly hasActiveStreamRow: boolean;
  readonly failedRunId: string | undefined;
  readonly isStreaming: boolean;
  readonly inlineAttentionIds: readonly string[];
}): { readonly displayCount: number; readonly tailActivityKey: string | undefined } {
  const { messages, activeStreamRunId, hasActiveStreamRow, failedRunId, isStreaming, inlineAttentionIds } = params;
  const hasUnpersistedLiveRow = Boolean(
    hasActiveStreamRow &&
      activeStreamRunId &&
      !messages.some((m) => m.runId === activeStreamRunId && m.role === 'assistant'),
  );
  const displayCount = messages.length + (hasUnpersistedLiveRow ? 1 : 0);
  const lastId = hasUnpersistedLiveRow
    ? `run:${activeStreamRunId}`
    : messages.length > 0
      ? messages[messages.length - 1]!.id
      : '';
  const failedPart = failedRunId && !isStreaming ? `err:${failedRunId}` : '';
  const attentionPart = inlineAttentionIds.length > 0 ? `att:${inlineAttentionIds.join(',')}` : '';
  const combined = [lastId, failedPart, attentionPart].filter(Boolean).join('|');
  return { displayCount, tailActivityKey: combined || undefined };
}

export interface MobileUnreadAnchorCoordinator {
  /**
   * Evaluates whether the active session should align to `initialAnchorIndex`:
   * - Fires once per `sessionKey` even when session metadata arrives after cached messages
   *   or when Relay delivers unread rows after an older cached page;
   * - Never fires after a user drag, Jump-to-Bottom tap, navigation jump, loadOlder, or user send.
   */
  evaluate(params: {
    readonly sessionKey: string | undefined;
    readonly displayCount: number;
    readonly initialAnchorIndex: number | undefined;
  }): { readonly action: 'anchor'; readonly index: number } | { readonly action: 'none' };
  /** Cancels pending unread anchoring for the active session on user interaction. */
  onInterrupt(): void;
  /** True when the active session has already settled unread anchoring or been interrupted. */
  isSettledOrInterrupted(): boolean;
}

export function createMobileUnreadAnchorCoordinator(): MobileUnreadAnchorCoordinator {
  let activeKey: string | undefined;
  let settledKey: string | undefined;
  let userInterrupted = false;

  return {
    evaluate({ sessionKey, displayCount, initialAnchorIndex }) {
      if (sessionKey !== activeKey) {
        activeKey = sessionKey;
        settledKey = undefined;
        userInterrupted = false;
      }
      if (
        !activeKey ||
        displayCount <= 0 ||
        initialAnchorIndex === undefined ||
        userInterrupted ||
        settledKey === activeKey
      ) {
        return { action: 'none' };
      }
      settledKey = activeKey;
      return { action: 'anchor', index: initialAnchorIndex };
    },

    onInterrupt() {
      userInterrupted = true;
    },

    isSettledOrInterrupted() {
      return userInterrupted || (activeKey !== undefined && settledKey === activeKey);
    },
  };
}
