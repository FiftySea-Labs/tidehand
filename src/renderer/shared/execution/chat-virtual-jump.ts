/**
 * Shared message-jump coordinator for virtualized and static desktop chat transcripts.
 *
 * Allows `BotFindBar`, `SpeechTtsBar`, and Library jumps to jump reliably to off-screen
 * messages that are currently unmounted by `@tanstack/virtual-core`:
 * 1. Pin the target message ID in `keptIndexes`;
 * 2. Call `virtualizer.scrollToIndex(idx, { align: 'center', behavior: 'auto' })`;
 * 3. Refine exact centering on the next animation frame via `scrollIntoView` and optional highlight.
 */

export interface ChatMessageJumpOptions {
  highlight?: boolean;
  behavior?: 'auto' | 'smooth';
}

export type ActiveChatJumpHandler = (messageId: string, options?: ChatMessageJumpOptions) => boolean;

const activeHandlers = new Set<ActiveChatJumpHandler>();

export function registerActiveChatJumpHandler(handler: ActiveChatJumpHandler): () => void {
  activeHandlers.add(handler);
  return () => {
    activeHandlers.delete(handler);
  };
}

export function tryActiveChatJump(messageId: string, options?: ChatMessageJumpOptions): boolean {
  for (const handler of activeHandlers) {
    if (handler(messageId, options)) return true;
  }
  return false;
}

function escapeAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

export function highlightMessageElement(node: Element): void {
  node.classList.remove('library-jump-highlight');
  node.classList.add('library-jump-highlight');
  setTimeout(() => node.classList.remove('library-jump-highlight'), 1700);
}

export function jumpToVirtualizedMessage(params: {
  scroller: HTMLElement | undefined | null;
  messageId: string;
  index: number;
  isVirtualized: boolean;
  pinMessageId: (id: string | undefined) => void;
  scrollToIndex: (
    index: number,
    options?: { align?: 'start' | 'center' | 'end' | 'auto'; behavior?: 'auto' | 'smooth' },
  ) => void;
  unpinForNavigation?: () => void;
  highlight?: boolean;
  behavior?: 'auto' | 'smooth';
}): boolean {
  const { scroller, messageId, index, isVirtualized, pinMessageId, scrollToIndex, unpinForNavigation } = params;
  if (!scroller || index < 0) return false;

  unpinForNavigation?.();

  if (!isVirtualized) {
    const existing = scroller.querySelector(`[data-message-id="${escapeAttrValue(messageId)}"]`);
    if (!existing) return false;
    existing.scrollIntoView({ behavior: params.behavior ?? 'smooth', block: 'center' });
    if (params.highlight) highlightMessageElement(existing);
    return true;
  }

  // Pin the target ID first so rangeExtractor keeps it mounted through the instant virtual jump.
  pinMessageId(messageId);
  scrollToIndex(index, { align: 'center', behavior: 'auto' });

  requestAnimationFrame(() => {
    const node = scroller.querySelector(`[data-message-id="${escapeAttrValue(messageId)}"]`);
    if (node) {
      node.scrollIntoView({ behavior: 'auto', block: 'center' });
      if (params.highlight) highlightMessageElement(node);
    }
  });
  return true;
}

/**
 * Aligns a message (and its optional preceding `[data-unread-anchor]` divider)
 * to the top edge of the desktop scroll container with breathing clearance below
 * the top scroll fade mask.
 */
export function alignVirtualizedMessageToTop(params: {
  scroller: HTMLElement | undefined | null;
  messageId: string;
  index: number;
  isVirtualized: boolean;
  pinMessageId?: (id: string | undefined) => void;
  scrollToIndex: (
    index: number,
    options?: { align?: 'start' | 'center' | 'end' | 'auto'; behavior?: 'auto' | 'smooth' },
  ) => void;
  adjustScrollTop?: (computeNextTop: (target: HTMLElement) => number) => void;
  topOffsetPx?: number;
}): boolean {
  const { scroller, messageId, index, isVirtualized, pinMessageId, scrollToIndex, adjustScrollTop } = params;
  const topOffsetPx = params.topOffsetPx ?? 16;
  if (!scroller || index < 0) return false;

  const escaped = escapeAttrValue(messageId);
  const anchorNode =
    scroller.querySelector(`[data-unread-anchor="${escaped}"]`) ??
    scroller.querySelector(`[data-message-id="${escaped}"]`);

  if (anchorNode) {
    const targetRect = scroller.getBoundingClientRect();
    const nodeRect = anchorNode.getBoundingClientRect();
    const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const rawTop = scroller.scrollTop + (nodeRect.top - targetRect.top) - topOffsetPx;
    const nextTop = Math.min(maxTop, Math.max(0, Math.round(rawTop)));
    // Deadzone guard: avoid redundant scrollTop writes when already aligned within 1.5px,
    // breaking synchronous ResizeObserver -> virtualizer scroll feedback loops.
    if (Math.abs(nextTop - scroller.scrollTop) <= 1.5) {
      return true;
    }
    if (adjustScrollTop) {
      adjustScrollTop(() => nextTop);
    } else {
      scroller.scrollTop = nextTop;
    }
    return true;
  }

  if (!isVirtualized) return false;

  pinMessageId?.(messageId);
  scrollToIndex(index, { align: 'start', behavior: 'auto' });
  return true;
}
