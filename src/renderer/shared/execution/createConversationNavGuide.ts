/**
 * Scroller-centric SolidJS 2.0 controller for Desktop dual-layer conversation navigation:
 * - Layer 1: Intra-reply floating outline capsule (for completed, unfolded cross-screen assistant replies)
 * - Layer 2: Conversation turn rail (wide left outer gutter) & compact top-right turn index pill (narrow/split)
 *
 * Uses a single ResizeObserver, conditional passive scroll listener (0 scroll overhead when inactive),
 * WeakMap heading cache, O(log N) binary search, and optimistic jump locks to prevent mid-scroll flicker.
 */

import {
  type CapsulePlacement,
  computeCapsulePlacement,
  fillsReadingBand,
  findActiveSectionIndex,
  hasTurnRailRoom,
  type OutlineEntry,
  pickActiveTurnIndex,
  pickVisibleTurnRange,
  READING_LINE_SLACK_PX,
  READING_PILL_GAP_PX,
  READING_PILL_HEIGHT_PX,
  type ReadingBand,
  TURN_NAV_ACTIVE_FUDGE_PX,
  TURN_NAV_JUMP_TOP_OFFSET_PX,
  TURN_NAV_MIN_ENTRIES,
  TURN_NAV_RANGE_BOTTOM_EDGE_PX,
  type TurnNavEntry,
} from '@tidehand/composer-kit';
import { createEffect, createSignal, onCleanup, untrack } from 'solid-js';
import type { ChatScrollController } from './chat-scroll';
import {
  type ConversationNavAdapter,
  createDomConversationNavAdapter,
  type MountedReadingCandidate,
} from './conversation-nav-adapter';
import {
  extractRenderedHeadings,
  prefersReducedMotion,
  type RenderedHeadingsResult,
  scrollContainerByDelta,
} from './reading-outline-dom';

const SECTION_JUMP_LOCK_MS = 900;
const TURN_JUMP_LOCK_MS = 2_500;
const SCROLL_ACTIVITY_THROTTLE_MS = 300;
const CANDIDATE_OBSERVER_ROOT_MARGIN = '120px 0px';
const RAIL_TOP_INSET_PX = 48;
const RAIL_BOTTOM_INSET_PX = 16;
const JUMP_HEADING_OFFSET_PX = 16;
const JUMP_REPLY_TOP_OFFSET_PX = 12;
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);

export interface ActiveCapsuleState {
  readonly messageId: string;
  readonly placement: CapsulePlacement;
  readonly outline: readonly OutlineEntry[];
}

export interface TurnVisibleIdRange {
  readonly startId: string;
  readonly endId: string;
}

export interface ConversationNavGuideOptions {
  readonly sessionKey: () => string | undefined;
  readonly turns: () => readonly TurnNavEntry[];
  readonly hasOlder?: () => boolean;
  readonly onLoadOlder?: () => void;
  readonly scrollController?: Pick<ChatScrollController, 'unpinForNavigation'>;
  readonly findBarOpen?: () => boolean;
  readonly adapter?: ConversationNavAdapter;
  readonly refreshKey?: () => unknown;
}

export interface ConversationNavGuide {
  bindStage: (el: HTMLElement | undefined) => void;
  bindScroller: (el: HTMLElement | undefined) => void;
  activeCapsule: () => ActiveCapsuleState | null;
  activeSectionIndex: () => number;
  jumpToReplyStart: () => void;
  jumpToSection: (index: number) => void;
  turns: () => readonly TurnNavEntry[];
  railHasRoom: () => boolean;
  railAvailHeight: () => number;
  activeTurnId: () => string | null;
  visibleTurnRange: () => TurnVisibleIdRange | null;
  hasOlder: () => boolean;
  findBarOpen: () => boolean;
  jumpToTurn: (turnId: string) => void;
  loadOlder: () => void;
  scrollerEl: () => HTMLElement | undefined;
  stageLeft: () => number;
  scrollActivityTick: () => number;
}

function sameOutline(a: readonly OutlineEntry[], b: readonly OutlineEntry[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (left.level !== right.level || left.depth !== right.depth || left.text !== right.text) {
      return false;
    }
  }
  return true;
}

function sameCapsule(a: ActiveCapsuleState | null, b: ActiveCapsuleState | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.messageId === b.messageId &&
    a.placement.top === b.placement.top &&
    a.placement.left === b.placement.left &&
    a.placement.maxWidth === b.placement.maxWidth &&
    sameOutline(a.outline, b.outline)
  );
}

function sameTurnRange(a: TurnVisibleIdRange | null, b: TurnVisibleIdRange | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.startId === b.startId && a.endId === b.endId;
}

function isEditableTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select') !== null)
  );
}

export function createConversationNavGuide(options: ConversationNavGuideOptions): ConversationNavGuide {
  const adapter = options.adapter ?? createDomConversationNavAdapter();
  const [stageEl, setStageEl] = createSignal<HTMLElement | undefined>(undefined);
  const [scrollerEl, setScrollerEl] = createSignal<HTMLElement | undefined>(undefined);

  // Layer 1 reactive state (coarse placement/outline + fine active section index)
  const [activeCapsule, setActiveCapsule] = createSignal<ActiveCapsuleState | null>(null, { equals: sameCapsule });
  const [geometricSectionIndex, setGeometricSectionIndex] = createSignal(-1);
  const [pendingSection, setPendingSection] = createSignal<{ messageId: string; index: number } | null>(null);

  // Layer 2 reactive state
  const [railHasRoom, setRailHasRoom] = createSignal(false);
  const [railAvailHeight, setRailAvailHeight] = createSignal(0);
  const [geometricTurnId, setGeometricTurnId] = createSignal<string | null>(null);
  const [pendingTurnId, setPendingTurnId] = createSignal<string | null>(null);
  const [visibleTurnRange, setVisibleTurnRange] = createSignal<TurnVisibleIdRange | null>(null, {
    equals: sameTurnRange,
  });
  const [scrollActivityTick, setScrollActivityTick] = createSignal(0);

  let cachedStageLeft = 0;
  let activeArticleEl: HTMLElement | null = null;
  let lastKeptMessageId: string | null = null;
  let headingsCache = new WeakMap<HTMLElement, RenderedHeadingsResult>();
  let rafId = 0;
  let sectionLockTimer: ReturnType<typeof setTimeout> | undefined;
  let turnLockTimer: ReturnType<typeof setTimeout> | undefined;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let settleCleanup: (() => void) | undefined;
  let userScrollEpoch = 0;
  let lastScrollActivityAt = Number.NEGATIVE_INFINITY;

  // Cached scroll-invariant layout metrics to avoid per-frame forced synchronous layouts.
  let layoutDirty = true;
  let candidatesDirty = true;
  let cachedGeometry:
    | {
        stageRect: DOMRect;
        scrollerRect: DOMRect;
        contentWidth: number;
        findBarRect: ReadingBand | null;
        scrollHeight: number;
        clientHeight: number;
      }
    | undefined;
  const turnScrollOffsetCache = new Map<string, number>();

  // Viewport-scoped Layer 1 candidate tracking so scrolling never forces layout on off-screen
  // `content-visibility: auto` message articles.
  let candidateObserver: IntersectionObserver | undefined;
  let candidateObserverDelivered = false;
  const observedCandidates = new Map<HTMLElement, MountedReadingCandidate>();
  const intersectingCandidates = new Set<HTMLElement>();

  function resetCandidateObserverState() {
    candidateObserver?.disconnect();
    observedCandidates.clear();
    intersectingCandidates.clear();
    candidateObserverDelivered = false;
    candidatesDirty = true;
  }

  function syncObservedCandidates(scroller: HTMLElement) {
    candidatesDirty = false;
    if (!candidateObserver) return;
    const nextElements = new Set<HTMLElement>();
    if (adapter.getObservableReadingArticles) {
      const articles = adapter.getObservableReadingArticles(scroller);
      for (let i = 0; i < articles.length; i += 1) {
        const element = articles[i]!;
        const id = element.dataset.messageId ?? '';
        if (!id) continue;
        nextElements.add(element);
        if (!observedCandidates.has(element)) {
          observedCandidates.set(element, { id, element, alignElement: element });
          candidateObserver.observe(element);
        }
      }
    } else {
      const fresh = adapter.getMountedReadingCandidates(scroller);
      for (let i = 0; i < fresh.length; i += 1) {
        const candidate = fresh[i]!;
        nextElements.add(candidate.element);
        const prev = observedCandidates.get(candidate.element);
        observedCandidates.set(candidate.element, candidate);
        if (!prev) {
          candidateObserver.observe(candidate.element);
        }
      }
    }
    for (const element of observedCandidates.keys()) {
      if (!nextElements.has(element) || !element.isConnected) {
        candidateObserver.unobserve(element);
        observedCandidates.delete(element);
        intersectingCandidates.delete(element);
      }
    }
  }

  function resolveReadingCandidates(scroller: HTMLElement): readonly MountedReadingCandidate[] {
    if (candidateObserver && candidateObserverDelivered) {
      const visible: MountedReadingCandidate[] = [];
      for (const el of intersectingCandidates) {
        if (!el.isConnected) {
          intersectingCandidates.delete(el);
          observedCandidates.delete(el);
          continue;
        }
        if (el.classList.contains('is-streaming') || el.classList.contains('is-folded')) {
          continue;
        }
        const meta = observedCandidates.get(el);
        if (!meta) continue;
        const alignElement =
          adapter.getObservableReadingArticles !== undefined
            ? (el.querySelector<HTMLElement>('.message-bubble') ?? el)
            : meta.alignElement;
        visible.push({ id: meta.id, element: el, alignElement });
      }
      return visible;
    }
    return adapter.getMountedReadingCandidates(scroller);
  }

  function invalidateGeometry(invalidateHeadings: boolean, invalidateCandidates = false) {
    layoutDirty = true;
    turnScrollOffsetCache.clear();
    if (invalidateCandidates) {
      candidatesDirty = true;
    }
    if (invalidateHeadings) {
      headingsCache = new WeakMap();
    }
  }

  function clearSectionLock() {
    if (sectionLockTimer !== undefined) {
      clearTimeout(sectionLockTimer);
      sectionLockTimer = undefined;
    }
    setPendingSection(null);
  }

  function clearTurnLock() {
    if (turnLockTimer !== undefined) {
      clearTimeout(turnLockTimer);
      turnLockTimer = undefined;
    }
    setPendingTurnId(null);
  }

  function clearSettleTimer() {
    if (settleTimer !== undefined) {
      clearTimeout(settleTimer);
      settleTimer = undefined;
    }
    settleCleanup?.();
    settleCleanup = undefined;
  }

  function handleUserScrollIntent() {
    userScrollEpoch += 1;
    clearSectionLock();
    clearTurnLock();
    clearSettleTimer();
  }

  function getCachedHeadings(article: HTMLElement): RenderedHeadingsResult {
    const cached = headingsCache.get(article);
    if (cached?.elements.every((el) => el.isConnected)) {
      return cached;
    }
    const fresh = extractRenderedHeadings(article);
    headingsCache.set(article, fresh);
    return fresh;
  }

  function readLayoutGeometry(scroller: HTMLElement, stage: HTMLElement) {
    if (!layoutDirty && cachedGeometry) {
      return cachedGeometry;
    }
    const stageRect = stage.getBoundingClientRect();
    const scrollerRect = scroller.getBoundingClientRect();
    const contentWidth = adapter.getContentWidth?.(scroller) ?? Math.min(scrollerRect.width, 700);
    const findBarEl = scroller.querySelector<HTMLElement>('.chat-find-bar');
    const findBarRect = findBarEl
      ? (() => {
          const r = findBarEl.getBoundingClientRect();
          return r.height > 0
            ? {
                top: r.top - stageRect.top,
                bottom: r.bottom - stageRect.top,
                left: r.left - stageRect.left,
                right: r.right - stageRect.left,
              }
            : null;
        })()
      : null;
    const geometry = {
      stageRect,
      scrollerRect,
      contentWidth,
      findBarRect,
      scrollHeight: scroller.scrollHeight,
      clientHeight: scroller.clientHeight,
    };
    // Only cache when layout has resolved non-zero viewport dimensions.
    if (scrollerRect.width > 0 && scrollerRect.height > 0) {
      cachedGeometry = geometry;
      layoutDirty = false;
    } else {
      cachedGeometry = undefined;
    }
    return geometry;
  }

  function measureFrame() {
    rafId = 0;
    const scroller = untrack(scrollerEl);
    if (!scroller) return;
    const stage = untrack(stageEl) ?? scroller;
    if (candidatesDirty) {
      syncObservedCandidates(scroller);
    }
    const { stageRect, scrollerRect, contentWidth, findBarRect, scrollHeight, clientHeight } = readLayoutGeometry(
      scroller,
      stage,
    );
    cachedStageLeft = stageRect.left;

    const band: ReadingBand = {
      top: scrollerRect.top - stageRect.top,
      bottom: scrollerRect.bottom - stageRect.top,
      left: scrollerRect.left - stageRect.left,
      right: scrollerRect.right - stageRect.left,
    };
    const bandHeight = band.bottom - band.top;

    // --- Layer 1: Intra-reply floating outline capsule ---
    let nextCapsule: ActiveCapsuleState | null = null;
    let nextSection = -1;
    let nextArticle: HTMLElement | null = null;

    if (bandHeight > 0 && scrollHeight > clientHeight + READING_PILL_GAP_PX) {
      const candidates = resolveReadingCandidates(scroller);
      for (let i = 0; i < candidates.length; i += 1) {
        const candidate = candidates[i]!;
        const article = candidate.element;
        const rect = article.getBoundingClientRect();
        if (!fillsReadingBand(rect.height, band)) continue;

        const alignRect = candidate.alignElement.getBoundingClientRect();
        const relativeRect = {
          top: rect.top - stageRect.top,
          bottom: rect.bottom - stageRect.top,
          left: alignRect.left - stageRect.left,
          right: alignRect.right - stageRect.left,
          height: rect.height,
        };
        const placement = computeCapsulePlacement(relativeRect, band, findBarRect);
        if (!placement) continue;

        const messageId = candidate.id;
        if (!messageId) continue;
        const { elements, outline } = getCachedHeadings(article);
        const readingLineClientY = stageRect.top + placement.top + READING_PILL_HEIGHT_PX + READING_LINE_SLACK_PX;
        nextSection =
          outline.length > 0
            ? findActiveSectionIndex(elements.length, readingLineClientY, (idx) => {
                const heading = elements[idx];
                return heading ? heading.getBoundingClientRect().top : null;
              })
            : -1;
        nextCapsule = { messageId, placement, outline };
        nextArticle = article;
        break;
      }
    }

    activeArticleEl = nextArticle;
    const nextKeptId = nextCapsule?.messageId ?? null;
    if (nextKeptId !== lastKeptMessageId) {
      lastKeptMessageId = nextKeptId;
      adapter.keepMessageMounted?.(nextKeptId);
    }
    setActiveCapsule(nextCapsule);
    setGeometricSectionIndex(nextSection);

    const lockedSec = untrack(pendingSection);
    if (
      lockedSec &&
      (!nextCapsule || lockedSec.messageId !== nextCapsule.messageId || nextSection === lockedSec.index)
    ) {
      clearSectionLock();
    }

    // --- Layer 2: Conversation turn navigator ---
    const turnList = untrack(options.turns);
    const roomOk = hasTurnRailRoom(scrollerRect.width, contentWidth);
    const availHeight = Math.max(0, scrollerRect.height - RAIL_TOP_INSET_PX - RAIL_BOTTOM_INSET_PX);
    setRailHasRoom(roomOk);
    setRailAvailHeight(availHeight);

    if (turnList.length < TURN_NAV_MIN_ENTRIES) {
      setGeometricTurnId(null);
      setVisibleTurnRange(null);
      clearTurnLock();
      return;
    }

    const currentScrollTop = scroller.scrollTop;
    const canUseOffsetCache = !layoutDirty && cachedGeometry !== undefined;
    const topCache = new Map<number, number | null>();
    const getTurnTopAt = (idx: number): number | null => {
      const cached = topCache.get(idx);
      if (cached !== undefined) return cached;
      const entry = turnList[idx];
      if (!entry) return null;
      if (canUseOffsetCache) {
        const storedOffset = turnScrollOffsetCache.get(entry.id);
        if (storedOffset !== undefined) {
          const projectedTop = scrollerRect.top + storedOffset - currentScrollTop;
          topCache.set(idx, projectedTop);
          return projectedTop;
        }
      }
      const top = adapter.getAnchorTop(scroller, entry.id, entry.messageIndex);
      if (top !== null && Number.isFinite(top) && canUseOffsetCache) {
        turnScrollOffsetCache.set(entry.id, top - scrollerRect.top + currentScrollTop);
      }
      topCache.set(idx, top);
      return top;
    };

    const thresholdTop = scrollerRect.top + TURN_NAV_ACTIVE_FUDGE_PX;
    const activeIdx = pickActiveTurnIndex(turnList.length, thresholdTop, getTurnTopAt);
    const nextTurnId = activeIdx >= 0 ? (turnList[activeIdx]?.id ?? null) : null;
    setGeometricTurnId(nextTurnId);

    const range = pickVisibleTurnRange(
      turnList.length,
      thresholdTop,
      scrollerRect.bottom - TURN_NAV_RANGE_BOTTOM_EDGE_PX,
      getTurnTopAt,
    );
    const nextRange =
      range && turnList[range.startIndex] && turnList[range.endIndex]
        ? { startId: turnList[range.startIndex]!.id, endId: turnList[range.endIndex]!.id }
        : null;
    setVisibleTurnRange(nextRange);

    const lockedTurn = untrack(pendingTurnId);
    if (lockedTurn && lockedTurn === nextTurnId) {
      clearTurnLock();
    }
  }

  function scheduleMeasure(invalidateHeadings = false, invalidateCandidates = invalidateHeadings) {
    if (invalidateHeadings) {
      invalidateGeometry(true, invalidateCandidates);
    } else if (invalidateCandidates) {
      candidatesDirty = true;
    }
    if (rafId) return;
    rafId = requestAnimationFrame(measureFrame);
  }

  // Reset all ephemeral navigation state on session switch.
  createEffect(
    () => options.sessionKey(),
    () => {
      activeArticleEl = null;
      if (lastKeptMessageId !== null) {
        lastKeptMessageId = null;
        adapter.keepMessageMounted?.(null);
      }
      cachedGeometry = undefined;
      invalidateGeometry(true, true);
      clearSectionLock();
      clearTurnLock();
      clearSettleTimer();
      setActiveCapsule(null);
      setGeometricSectionIndex(-1);
      setGeometricTurnId(null);
      setVisibleTurnRange(null);
      lastScrollActivityAt = Number.NEGATIVE_INFINITY;
      setScrollActivityTick((n) => n + 1);
      scheduleMeasure(true, true);
    },
  );

  // Re-evaluate whenever turn list, find-bar state, stage element, or caller refresh key changes.
  createEffect(
    () => ({
      turnCount: options.turns().length,
      lastTurnId: options.turns().at(-1)?.id,
      findOpen: Boolean(options.findBarOpen?.()),
      stage: stageEl(),
      refresh: options.refreshKey?.(),
    }),
    () => {
      scheduleMeasure(true, true);
    },
  );

  // Attach single ResizeObserver, viewport candidate IntersectionObserver, and conditional scroll listener.
  createEffect(
    () => ({
      scroller: scrollerEl(),
      stage: stageEl(),
      turnCount: options.turns().length,
    }),
    ({ scroller, stage, turnCount }) => {
      if (!scroller) return;

      let scrollAttached = false;
      const onScroll = () => {
        const now = performance.now();
        if (now - lastScrollActivityAt >= SCROLL_ACTIVITY_THROTTLE_MS) {
          lastScrollActivityAt = now;
          setScrollActivityTick((n) => n + 1);
        }
        scheduleMeasure(false, false);
      };
      const onKeyDown = (event: KeyboardEvent) => {
        if (SCROLL_KEYS.has(event.key) && !isEditableTarget(event.target)) {
          handleUserScrollIntent();
        }
      };

      const syncScrollAttachment = () => {
        const needsScroll =
          turnCount >= TURN_NAV_MIN_ENTRIES || scroller.scrollHeight > scroller.clientHeight + READING_PILL_GAP_PX;
        if (needsScroll && !scrollAttached) {
          scroller.addEventListener('scroll', onScroll, { passive: true });
          scrollAttached = true;
        } else if (!needsScroll && scrollAttached) {
          scroller.removeEventListener('scroll', onScroll);
          scrollAttached = false;
        }
      };

      if (typeof IntersectionObserver !== 'undefined' && adapter.useViewportCandidateObserver !== false) {
        candidateObserver = new IntersectionObserver(
          (entries) => {
            candidateObserverDelivered = true;
            let changed = false;
            for (let i = 0; i < entries.length; i += 1) {
              const entry = entries[i]!;
              const target = entry.target as HTMLElement;
              if (entry.isIntersecting) {
                if (!intersectingCandidates.has(target)) {
                  intersectingCandidates.add(target);
                  changed = true;
                }
              } else if (intersectingCandidates.delete(target)) {
                changed = true;
              }
            }
            if (changed) {
              scheduleMeasure(false, false);
            }
          },
          { root: scroller, rootMargin: CANDIDATE_OBSERVER_ROOT_MARGIN },
        );
        candidatesDirty = true;
      }

      scroller.addEventListener('wheel', handleUserScrollIntent, { passive: true });
      scroller.addEventListener('pointerdown', handleUserScrollIntent, { passive: true });
      scroller.addEventListener('touchstart', handleUserScrollIntent, { passive: true });
      scroller.addEventListener('keydown', onKeyDown);

      const onWindowResize = () => {
        syncScrollAttachment();
        scheduleMeasure(true, true);
      };
      window.addEventListener('resize', onWindowResize);

      const observedContent = adapter.getObservedContentElement?.(scroller) ?? null;
      const ro =
        typeof ResizeObserver !== 'undefined'
          ? new ResizeObserver((entries) => {
              syncScrollAttachment();
              const viewportResized = entries.some((entry) => entry.target === scroller || entry.target === stage);
              if (viewportResized) {
                scheduleMeasure(true, true);
                return;
              }
              // Content-only height growth (e.g. `content-visibility: auto` settling during scroll):
              // invalidate cached turn offsets & scrollHeight without wiping heading caches or re-querying all articles.
              turnScrollOffsetCache.clear();
              if (cachedGeometry) {
                cachedGeometry.scrollHeight = scroller.scrollHeight;
              } else {
                layoutDirty = true;
              }
              scheduleMeasure(false, false);
            })
          : undefined;
      ro?.observe(scroller);
      if (observedContent && observedContent !== scroller) ro?.observe(observedContent);
      if (stage && stage !== scroller && stage !== observedContent) ro?.observe(stage);

      // Watch shallow childList changes on the transcript/virtual-list host so virtualized rows
      // mounting into view are registered with `candidateObserver` without subtree attribute noise.
      let childObserver: MutationObserver | undefined;
      let observedVirtualRoot: Element | null = null;
      const syncChildObserverTargets = () => {
        if (!childObserver || !observedContent) return;
        const virtualRoot = observedContent.querySelector('.transcript-virtual-list');
        if (virtualRoot && virtualRoot !== observedVirtualRoot) {
          observedVirtualRoot = virtualRoot;
          childObserver.observe(virtualRoot, { childList: true });
        }
      };
      if (candidateObserver && observedContent && typeof MutationObserver !== 'undefined') {
        childObserver = new MutationObserver(() => {
          syncChildObserverTargets();
          turnScrollOffsetCache.clear();
          candidatesDirty = true;
          scheduleMeasure(false, true);
        });
        childObserver.observe(observedContent, { childList: true });
        syncChildObserverTargets();
      }

      syncScrollAttachment();
      scheduleMeasure(true, true);

      return () => {
        if (scrollAttached) scroller.removeEventListener('scroll', onScroll);
        scroller.removeEventListener('wheel', handleUserScrollIntent);
        scroller.removeEventListener('pointerdown', handleUserScrollIntent);
        scroller.removeEventListener('touchstart', handleUserScrollIntent);
        scroller.removeEventListener('keydown', onKeyDown);
        window.removeEventListener('resize', onWindowResize);
        ro?.disconnect();
        childObserver?.disconnect();
        resetCandidateObserverState();
        candidateObserver = undefined;
      };
    },
  );

  onCleanup(() => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (lastKeptMessageId !== null) {
      lastKeptMessageId = null;
      adapter.keepMessageMounted?.(null);
    }
    clearSectionLock();
    clearTurnLock();
    clearSettleTimer();
  });

  function verifyJumpAlignment(
    scroller: HTMLElement,
    resolveTargetTop: () => number | null,
    desiredTop: number,
    epoch: number,
  ) {
    clearSettleTimer();
    const adjustOnce = () => {
      clearSettleTimer();
      if (epoch !== userScrollEpoch) return;
      const actualTop = resolveTargetTop();
      if (actualTop === null) return;
      const drift = actualTop - desiredTop;
      if (Math.abs(drift) > 8) {
        scrollContainerByDelta(scroller, drift, true);
      }
    };
    if (prefersReducedMotion()) {
      settleTimer = setTimeout(adjustOnce, 60);
      return;
    }
    const onScrollEnd = () => adjustOnce();
    scroller.addEventListener('scrollend', onScrollEnd, { once: true });
    settleCleanup = () => scroller.removeEventListener('scrollend', onScrollEnd);
    settleTimer = setTimeout(adjustOnce, 750);
  }

  function jumpToReplyStart() {
    const scroller = untrack(scrollerEl);
    const article = activeArticleEl;
    if (!scroller || !article?.isConnected) return;
    options.scrollController?.unpinForNavigation();
    clearSectionLock();
    const epoch = userScrollEpoch;
    const scrollerTop = scroller.getBoundingClientRect().top;
    const desiredTop = scrollerTop + JUMP_REPLY_TOP_OFFSET_PX;
    scrollContainerByDelta(scroller, article.getBoundingClientRect().top - desiredTop);
    verifyJumpAlignment(
      scroller,
      () => (article.isConnected ? article.getBoundingClientRect().top : null),
      desiredTop,
      epoch,
    );
  }

  function jumpToSection(index: number) {
    const scroller = untrack(scrollerEl);
    const stage = untrack(stageEl) ?? scroller;
    const article = activeArticleEl;
    const capsule = untrack(activeCapsule);
    if (!scroller || !stage || !article?.isConnected || !capsule) return;

    const { elements } = getCachedHeadings(article);
    const heading = elements[index];
    if (!heading?.isConnected) return;

    options.scrollController?.unpinForNavigation();
    clearSectionLock();
    setPendingSection({ messageId: capsule.messageId, index });
    sectionLockTimer = setTimeout(() => {
      sectionLockTimer = undefined;
      setPendingSection(null);
    }, SECTION_JUMP_LOCK_MS);

    const epoch = userScrollEpoch;
    const desiredTop =
      stage.getBoundingClientRect().top + capsule.placement.top + READING_PILL_HEIGHT_PX + JUMP_HEADING_OFFSET_PX;
    scrollContainerByDelta(scroller, heading.getBoundingClientRect().top - desiredTop);
    verifyJumpAlignment(
      scroller,
      () => (heading.isConnected ? heading.getBoundingClientRect().top : null),
      desiredTop,
      epoch,
    );
  }

  function jumpToTurn(turnId: string) {
    const scroller = untrack(scrollerEl);
    if (!scroller) return;
    const turnEntry = untrack(options.turns).find((entry) => entry.id === turnId);
    const messageIndex = turnEntry?.messageIndex ?? -1;

    options.scrollController?.unpinForNavigation();
    clearSectionLock();
    clearTurnLock();
    setPendingTurnId(turnId);
    turnLockTimer = setTimeout(() => {
      turnLockTimer = undefined;
      setPendingTurnId(null);
    }, TURN_JUMP_LOCK_MS);

    const epoch = userScrollEpoch;
    const desiredTop = scroller.getBoundingClientRect().top + TURN_NAV_JUMP_TOP_OFFSET_PX;
    const handledByAdapter =
      adapter.scrollToMessageId?.(scroller, turnId, messageIndex, TURN_NAV_JUMP_TOP_OFFSET_PX) ?? false;

    if (!handledByAdapter) {
      const node = scroller.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(turnId)}"]`);
      if (!node) {
        clearTurnLock();
        return;
      }
      scrollContainerByDelta(scroller, node.getBoundingClientRect().top - desiredTop);
    }

    verifyJumpAlignment(scroller, () => adapter.getAnchorTop(scroller, turnId, messageIndex), desiredTop, epoch);
  }

  function loadOlder() {
    const scroller = untrack(scrollerEl);
    options.scrollController?.unpinForNavigation();
    if (scroller) {
      scroller.scrollTo({ top: 0, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    }
    options.onLoadOlder?.();
  }

  const activeSectionIndex = () => {
    const locked = pendingSection();
    const capsule = activeCapsule();
    if (locked && capsule && locked.messageId === capsule.messageId) {
      return locked.index;
    }
    return geometricSectionIndex();
  };

  const activeTurnId = () => pendingTurnId() ?? geometricTurnId();

  return {
    bindStage: (el) => setStageEl(el),
    bindScroller: (el) => setScrollerEl(el),
    activeCapsule,
    activeSectionIndex,
    jumpToReplyStart,
    jumpToSection,
    turns: options.turns,
    railHasRoom,
    railAvailHeight,
    activeTurnId,
    visibleTurnRange,
    hasOlder: () => Boolean(options.hasOlder?.()),
    findBarOpen: () => Boolean(options.findBarOpen?.()),
    jumpToTurn,
    loadOlder,
    scrollerEl,
    stageLeft: () => cachedStageLeft,
    scrollActivityTick,
  };
}
