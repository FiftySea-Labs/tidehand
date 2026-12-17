/**
 * Decoupled list & document adapters for Desktop dual-layer conversation navigation.
 *
 * Separates `createConversationNavGuide` from DOM list structure so the same controller
 * and UI components work seamlessly across:
 * 1. Standard DOM chat transcripts (`createDomConversationNavAdapter`)
 * 2. Future virtualized lists such as `@tanstack/virtual-core` (`createVirtualConversationNavAdapter`)
 * 3. Single-document editorial canvases such as `RunDetailCanvas` (`createSingleDocumentNavAdapter`)
 */

import { scrollContainerByDelta } from './reading-outline-dom';

export interface MountedReadingCandidate {
  readonly id: string;
  /** Full block element used for height/top/bottom reading-band checks. */
  readonly element: HTMLElement;
  /** Horizontal alignment reference box (e.g. `.message-bubble` or report prose root). */
  readonly alignElement: HTMLElement;
}

export interface ConversationNavAdapter {
  /**
   * When false (e.g. single-document reading surfaces), skips viewport IntersectionObserver
   * candidate tracking and reads `getMountedReadingCandidates` directly. Defaults to true.
   */
  readonly useViewportCandidateObserver?: boolean;

  /** Returns mounted, non-streaming, unfolded candidates eligible for Layer 1 outline navigation. */
  getMountedReadingCandidates(scroller: HTMLElement): readonly MountedReadingCandidate[];

  /**
   * Optional broader article list (including transiently `.is-folded` or `.is-streaming` rows)
   * registered with the viewport `IntersectionObserver` so unfolding or settling immediately
   * restores Layer 1 navigation without waiting for a full list mutation.
   */
  getObservableReadingArticles?(scroller: HTMLElement): readonly HTMLElement[];

  /**
   * Returns viewport-relative `clientY` top for a turn anchor, or `null` if unavailable.
   * Virtualized adapters may project unmounted item offsets into viewport coordinates so
   * `O(log N)` binary search remains exact across long unmounted histories.
   */
  getAnchorTop(scroller: HTMLElement, messageId: string, messageIndex: number): number | null;

  /** Returns the primary content column width for left-gutter room checks (`>= 44px`). */
  getContentWidth?(scroller: HTMLElement): number | null;

  /** Optional inner content wrapper observed by `ResizeObserver` alongside the scroller. */
  getObservedContentElement?(scroller: HTMLElement): HTMLElement | null;

  /**
   * Optional custom scroll handler for jumping to a turn (e.g. delegating off-screen indices
   * to `virtualizer.scrollToIndex`). Returning `true` signals that the adapter handled scrolling.
   */
  scrollToMessageId?(
    scroller: HTMLElement,
    messageId: string,
    messageIndex: number,
    desiredTopOffsetPx: number,
  ): boolean;

  /**
   * Notifies a virtualized list which message ID (or `null` when idle) is actively being read
   * via Layer 1 so it can be pinned in `keptIndexes` and avoid unmounting mid-read.
   */
  keepMessageMounted?(messageId: string | null): void;
}

function escapeAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

function findDomMessageElement(scroller: HTMLElement, messageId: string): HTMLElement | null {
  return scroller.querySelector<HTMLElement>(`[data-message-id="${escapeAttrValue(messageId)}"]`);
}

function queryObservableDomArticles(scroller: HTMLElement): HTMLElement[] {
  return Array.from(scroller.querySelectorAll<HTMLElement>('article.message-bot[data-message-id]'));
}

function queryDomReadingCandidates(scroller: HTMLElement): MountedReadingCandidate[] {
  const articles = scroller.querySelectorAll<HTMLElement>(
    'article.message-bot[data-message-id]:not(.is-streaming):not(.is-folded)',
  );
  const candidates: MountedReadingCandidate[] = [];
  for (let i = 0; i < articles.length; i += 1) {
    const element = articles[i]!;
    const id = element.dataset.messageId ?? '';
    if (!id) continue;
    const alignElement = element.querySelector<HTMLElement>('.message-bubble') ?? element;
    candidates.push({ id, element, alignElement });
  }
  return candidates;
}

/** Default adapter for non-virtualized Desktop DOM chat transcripts. */
export function createDomConversationNavAdapter(): ConversationNavAdapter {
  return {
    getMountedReadingCandidates: queryDomReadingCandidates,
    getObservableReadingArticles: queryObservableDomArticles,
    getAnchorTop(scroller, messageId) {
      const node = findDomMessageElement(scroller, messageId);
      return node ? node.getBoundingClientRect().top : null;
    },
    getContentWidth(scroller) {
      const transcript = scroller.querySelector<HTMLElement>('.transcript');
      return transcript ? transcript.getBoundingClientRect().width : null;
    },
    getObservedContentElement(scroller) {
      return scroller.querySelector<HTMLElement>('.transcript');
    },
  };
}

export interface VirtualConversationBridge {
  /** Optional mapper translating a turn's message ID into its unified virtual-list index. */
  resolveIndex?(messageId: string, fallbackIndex: number): number;
  /** Returns virtual scroll-content top offset (px) for `index`, or `null` if unknown. */
  getItemStart(index: number): number | null;
  /** Scrolls the virtualizer to `index` aligned near the top of the scroller. */
  scrollToIndex(index: number, options: { align: 'start'; behavior: 'auto' | 'smooth' }): void;
  /** Optional callback to keep an actively read long reply mounted in `keptIndexes`. */
  onKeepMessageChange?: (messageId: string | null) => void;
}

/**
 * Virtual-list adapter compatible with `@tanstack/virtual-core` and similar windowing engines:
 * - Uses mounted DOM coordinates when an item is rendered for pixel-accurate alignment.
 * - Falls back to projected virtual offsets (`scrollerTop + itemStart - scrollTop`) when off-screen.
 * - Delegates off-screen turn jumps to `virtualizer.scrollToIndex` and pins the active Layer 1 reply.
 */
export function createVirtualConversationNavAdapter(bridge: VirtualConversationBridge): ConversationNavAdapter {
  return {
    getMountedReadingCandidates: queryDomReadingCandidates,
    getObservableReadingArticles: queryObservableDomArticles,
    getAnchorTop(scroller, messageId, messageIndex) {
      const mounted = findDomMessageElement(scroller, messageId);
      if (mounted) {
        return mounted.getBoundingClientRect().top;
      }
      const targetIndex = bridge.resolveIndex ? bridge.resolveIndex(messageId, messageIndex) : messageIndex;
      if (targetIndex < 0) return null;
      const itemStart = bridge.getItemStart(targetIndex);
      if (itemStart === null || !Number.isFinite(itemStart)) {
        return null;
      }
      return scroller.getBoundingClientRect().top + itemStart - scroller.scrollTop;
    },
    getContentWidth(scroller) {
      const transcript = scroller.querySelector<HTMLElement>('.transcript');
      return transcript ? transcript.getBoundingClientRect().width : null;
    },
    getObservedContentElement(scroller) {
      return scroller.querySelector<HTMLElement>('.transcript');
    },
    scrollToMessageId(scroller, messageId, messageIndex, desiredTopOffsetPx) {
      const mounted = findDomMessageElement(scroller, messageId);
      if (mounted) {
        const desiredTop = scroller.getBoundingClientRect().top + desiredTopOffsetPx;
        scrollContainerByDelta(scroller, mounted.getBoundingClientRect().top - desiredTop);
        return true;
      }
      const targetIndex = bridge.resolveIndex ? bridge.resolveIndex(messageId, messageIndex) : messageIndex;
      if (targetIndex < 0) return false;
      // Dynamic-height virtualizers (e.g. @tanstack/virtual-core) require instant ('auto') jumps
      // for unmounted items so row measurement settles cleanly before post-jump alignment checks.
      bridge.scrollToIndex(targetIndex, {
        align: 'start',
        behavior: 'auto',
      });
      return true;
    },
    keepMessageMounted(messageId) {
      bridge.onKeepMessageChange?.(messageId);
    },
  };
}

export interface SingleDocumentNavAdapterOptions {
  /** Returns the active document root element, or `null` while streaming/inactive. */
  readonly getElement: () => HTMLElement | null | undefined;
  /** Stable identifier for the currently displayed document (e.g. `run.id`). */
  readonly getDocumentId: () => string | undefined;
  /** Optional alignment box inside the document (defaults to `.md-prose` or document root). */
  readonly getAlignElement?: (docEl: HTMLElement) => HTMLElement | null | undefined;
}

/**
 * Adapter for single-document reading surfaces such as `RunDetailCanvas` (standalone Runs and
 * embedded Flow Runs). Reuses Layer 1 outline extraction, active-section binary search, and
 * optimistic jump locking with zero turn-rail overhead.
 */
export function createSingleDocumentNavAdapter(options: SingleDocumentNavAdapterOptions): ConversationNavAdapter {
  return {
    useViewportCandidateObserver: false,
    getMountedReadingCandidates() {
      const element = options.getElement();
      const id = options.getDocumentId();
      if (!element || !id || !element.isConnected) return [];
      const alignElement =
        options.getAlignElement?.(element) ?? element.querySelector<HTMLElement>('.md-prose') ?? element;
      return [{ id, element, alignElement }];
    },
    getAnchorTop() {
      return null;
    },
    getObservedContentElement(scroller) {
      return (scroller.firstElementChild as HTMLElement | null) ?? options.getElement() ?? null;
    },
  };
}
