/**
 * Pure initial scroll-to-bottom state tracker, list-reset key tracker, and row
 * height estimator for Mobile virtualized chat lists (`EmbeddedBotChatView` and
 * `EmbeddedGroupChatView` backed by `@legendapp/list`).
 *
 * Ensures that:
 * 1. Opening a chat or switching sessions jumps to the true bottom once data arrives
 *    and continues settling across variable-height measurement, async images, and
 *    cache-to-Relay tail updates, while verifying real scroll landing distance.
 * 2. Switching between concrete sessions or entities resets `LegendList` cleanly
 *    without flashing when a fresh draft binds its first `undefined -> sessionId`.
 * 3. User drag, explicit older-history loading, or navigation jumps yield immediately
 *    so the list never fights the reader.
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
   * whether the viewport truly landed at the bottom or undershot due to estimated sizes.
   */
  onScrollMetrics(metrics: MobileInitialScrollMetrics, nowMs?: number): void;
  /**
   * Notify the tracker when the list's measured content size grows.
   * Returns `true` if still inside an active settlement window and the user has not dragged.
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

export function createInitialBottomScrollTracker(
  settleWindowMs = DEFAULT_SETTLE_WINDOW_MS,
): InitialBottomScrollTracker {
  let activeKey: string | undefined;
  let pendingInitial = false;
  let settleUntilMs = 0;
  let userDragged = false;
  let lastTailKey: string | undefined;
  let hasMeasuredScroll = false;
  let lastOffsetY = 0;
  let lastContentHeight = 0;
  let lastViewportHeight = 0;
  let lastDistanceFromBottom = Number.POSITIVE_INFINITY;

  function resetForSession(nextKey: string | undefined): void {
    activeKey = nextKey;
    pendingInitial = Boolean(nextKey);
    settleUntilMs = 0;
    userDragged = false;
    lastTailKey = undefined;
    hasMeasuredScroll = false;
    lastOffsetY = 0;
    lastContentHeight = 0;
    lastViewportHeight = 0;
    lastDistanceFromBottom = Number.POSITIVE_INFINITY;
  }

  return {
    onMessagesChange(sessionKey, messageCount, nowMs = Date.now()) {
      if (sessionKey !== activeKey) {
        resetForSession(sessionKey);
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

    onTailUpdate(sessionKey, displayCount, tailKey, options) {
      const nowMs = options?.nowMs ?? Date.now();
      if (sessionKey !== activeKey) {
        resetForSession(sessionKey);
      }

      if (!activeKey || userDragged || displayCount <= 0) {
        return 'none';
      }

      if (pendingInitial) {
        pendingInitial = false;
        settleUntilMs = nowMs + settleWindowMs;
        lastTailKey = tailKey;
        return 'initial';
      }

      const prevTailKey = lastTailKey;
      lastTailKey = tailKey;
      if (!tailKey || tailKey === prevTailKey) {
        return 'none';
      }

      if (nowMs <= settleUntilMs || options?.isNearBottom) {
        settleUntilMs = Math.max(settleUntilMs, nowMs + TAIL_APPEND_SETTLE_WINDOW_MS);
        return 'tail-append';
      }

      return 'none';
    },

    onScrollMetrics(metrics, _nowMs = Date.now()) {
      if (
        !Number.isFinite(metrics.offsetY) ||
        !Number.isFinite(metrics.contentHeight) ||
        !Number.isFinite(metrics.viewportHeight) ||
        metrics.contentHeight <= 0 ||
        metrics.viewportHeight <= 0
      ) {
        return;
      }
      lastOffsetY = Math.max(0, metrics.offsetY);
      lastContentHeight = metrics.contentHeight;
      lastViewportHeight = metrics.viewportHeight;
      const maxScrollable = Math.max(0, lastContentHeight - lastViewportHeight);
      lastDistanceFromBottom = Math.max(0, maxScrollable - lastOffsetY);
      hasMeasuredScroll = true;
    },

    onContentSizeChange(messageCount, nowMs = Date.now(), contentHeight) {
      if (typeof contentHeight === 'number' && Number.isFinite(contentHeight) && contentHeight > 0) {
        lastContentHeight = contentHeight;
        if (lastViewportHeight > 0) {
          const maxScrollable = Math.max(0, contentHeight - lastViewportHeight);
          lastDistanceFromBottom = Math.max(0, maxScrollable - lastOffsetY);
          hasMeasuredScroll = true;
        }
      }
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

    needsCorrection(nowMs = Date.now()) {
      if (!activeKey || userDragged || pendingInitial || nowMs > settleUntilMs) {
        return false;
      }
      if (!hasMeasuredScroll) {
        return true;
      }
      return lastDistanceFromBottom > INITIAL_SETTLE_LANDING_TOLERANCE_PX;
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
  const hasRichBlock = text.includes('```') || text.includes('\n|');
  return (
    116 + Math.min(680, Math.round(textLen / 3.5)) + (hasRichBlock ? 120 : 0) + attachmentHeight + uiBlockCount * 220
  );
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
