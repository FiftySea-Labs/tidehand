/**
 * Layer 2 Desktop UI: Cross-message conversation turn navigator.
 * - Wide viewport (outer left gutter >= 44px): quiet vertical tick rail with two-tier idle dim,
 *   sliding window + hysteresis, hover preview card, pointer scrubbing, and wheel forwarding.
 * - Narrow viewport / Split View (outer left gutter < 44px): compact top-right turn index pill
 *   opening a keyboard-accessible turn list popover (yields cleanly when Cmd+F find bar is open).
 */

import {
  pickTurnScrubEdgeDirection,
  planTurnRailWindow,
  planTurnTickEmphasis,
  stepTurnRailWindow,
  TURN_NAV_MIN_AVAIL_HEIGHT_PX,
  TURN_NAV_MIN_ENTRIES,
  type TurnNavEntry,
} from '@tidehand/composer-kit';
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import type { ConversationNavGuide } from './createConversationNavGuide';
import { clampPreviewCardTop, forwardOverlayWheel, shouldSuppressScrubClick } from './reading-outline-dom';
import { ReplyReadingCapsule } from './ReplyReadingCapsule';
import './conversation-nav.css';

const IDLE_DIM_MS = 2_000;
const WAKE_GUTTER_PX = 48;
const SCRUB_ADVANCE_INTERVAL_MS = 30;
const HOVER_OPEN_DELAY_MS = 150;
const HOVER_SKIP_WINDOW_MS = 700;
const PREVIEW_CARD_HALF_HEIGHT_PX = 56;

function formatShortTime(ts: number | undefined, language: string): string {
  if (!ts || !Number.isFinite(ts)) return '';
  try {
    return new Intl.DateTimeFormat(language || undefined, {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(ts));
  } catch {
    return '';
  }
}

interface PreviewPlacement {
  readonly entry: TurnNavEntry;
  readonly top: number;
}

export function TurnNavRail(props: { guide: ConversationNavGuide }) {
  const { t, language } = usePreferences();
  const [awake, setAwake] = createSignal(true);
  const [hoveredId, setHoveredId] = createSignal<string | null>(null);
  const [preview, setPreview] = createSignal<PreviewPlacement | null>(null);
  const [scrubId, setScrubId] = createSignal<string | null>(null);
  const [scrubBandStart, setScrubBandStart] = createSignal<number | null>(null);
  const [narrowMenuOpen, setNarrowMenuOpen] = createSignal(false);

  let railRef: HTMLElement | undefined;
  let narrowTriggerRef: HTMLButtonElement | undefined;
  let narrowMenuRef: HTMLDivElement | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let hoverDelayTimer: ReturnType<typeof setTimeout> | undefined;
  let lastPreviewClosedAt = 0;
  let hoveringRail = false;
  let anchorStart: number | null = null;
  let scrubBandRefValue: number | null = null;
  let suppressClick = false;
  let suppressClickResetTimer: ReturnType<typeof setTimeout> | undefined;
  let detachScrubListeners: (() => void) | undefined;
  let scrubState: {
    pointerId: number;
    startY: number;
    moved: boolean;
    lastJumpedIndex: number | null;
    button: HTMLButtonElement;
  } | null = null;
  const scrubAdvance = { dir: 0 as -1 | 0 | 1, raf: 0, lastStepAt: 0 };

  const entries = () => props.guide.turns();
  const hasEnoughTurns = () => entries().length >= TURN_NAV_MIN_ENTRIES;
  const showWideRail = () =>
    hasEnoughTurns() && props.guide.railHasRoom() && props.guide.railAvailHeight() >= TURN_NAV_MIN_AVAIL_HEIGHT_PX;
  const showNarrowPill = () => hasEnoughTurns() && !showWideRail() && !props.guide.findBarOpen();

  const activeTurnId = () => props.guide.activeTurnId();
  const activeIndex = createMemo(() => {
    const id = activeTurnId();
    if (!id) return null;
    const idx = entries().findIndex((entry) => entry.id === id);
    return idx >= 0 ? idx : null;
  });

  const windowPlan = createMemo(() => {
    const plan = planTurnRailWindow({
      entryCount: entries().length,
      availableHeightPx: props.guide.railAvailHeight(),
      activeIndex: activeIndex(),
      anchorStart,
      frozenStart: scrubBandStart(),
    });
    if (scrubBandStart() === null) {
      anchorStart = plan.startIndex;
    }
    return plan;
  });

  const shownEntries = createMemo(() => {
    const plan = windowPlan();
    return entries().slice(plan.startIndex, plan.startIndex + plan.slotCount);
  });

  const visibleIndices = createMemo(() => {
    const range = props.guide.visibleTurnRange();
    if (!range) return null;
    const list = entries();
    let start = -1;
    let end = -1;
    for (let i = 0; i < list.length; i += 1) {
      const id = list[i]!.id;
      if (id === range.startId) start = i;
      if (id === range.endId) {
        end = i;
        if (start >= 0) break;
      }
    }
    return start >= 0 && end >= start ? { start, end } : null;
  });

  function clearIdleTimer() {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  }

  function clearHoverDelay() {
    if (hoverDelayTimer !== undefined) {
      clearTimeout(hoverDelayTimer);
      hoverDelayTimer = undefined;
    }
  }

  function clearSuppressClickReset() {
    if (suppressClickResetTimer !== undefined) {
      clearTimeout(suppressClickResetTimer);
      suppressClickResetTimer = undefined;
    }
  }

  function wake() {
    setAwake(true);
    clearIdleTimer();
    const scheduleDim = () => {
      idleTimer = setTimeout(() => {
        idleTimer = undefined;
        if (hoveringRail || narrowMenuOpen() || scrubState) {
          scheduleDim();
          return;
        }
        setAwake(false);
      }, IDLE_DIM_MS);
    };
    scheduleDim();
  }

  function stopScrubAdvance() {
    scrubAdvance.dir = 0;
    if (scrubAdvance.raf) {
      cancelAnimationFrame(scrubAdvance.raf);
      scrubAdvance.raf = 0;
    }
  }

  function setScrubBand(next: number | null) {
    scrubBandRefValue = next;
    setScrubBandStart(next);
  }

  function openPreviewForButton(entry: TurnNavEntry, button: HTMLElement | null, immediate = false) {
    clearHoverDelay();
    const railRect = railRef?.getBoundingClientRect();
    const btnRect = button?.getBoundingClientRect();
    if (!railRect || !btnRect) return;
    const relativeTop = clampPreviewCardTop(
      btnRect.top - railRect.top + btnRect.height / 2,
      railRect.height,
      PREVIEW_CARD_HALF_HEIGHT_PX,
    );
    const showNow = () => {
      setPreview({ entry, top: relativeTop });
    };
    const withinSkipWindow = preview() !== null || Date.now() - lastPreviewClosedAt <= HOVER_SKIP_WINDOW_MS;
    if (immediate || withinSkipWindow) {
      showNow();
    } else {
      hoverDelayTimer = setTimeout(() => {
        hoverDelayTimer = undefined;
        showNow();
      }, HOVER_OPEN_DELAY_MS);
    }
  }

  function closePreview() {
    clearHoverDelay();
    if (preview() !== null) {
      lastPreviewClosedAt = Date.now();
    }
    setPreview(null);
    setHoveredId(null);
  }

  // Wake on scroll activity ticks from the shared controller.
  createEffect(
    () => props.guide.scrollActivityTick(),
    () => {
      wake();
    },
  );

  // Wake when pointer moves into the left gutter of the scroller without blocking text selection.
  createEffect(
    () => ({ scroller: props.guide.scrollerEl(), wide: showWideRail() }),
    ({ scroller, wide }) => {
      if (!scroller || !wide) return;
      const onMouseMove = (event: MouseEvent) => {
        if (event.clientX - props.guide.stageLeft() <= WAKE_GUTTER_PX) {
          wake();
        }
      };
      scroller.addEventListener('mousemove', onMouseMove, { passive: true });
      onCleanup(() => scroller.removeEventListener('mousemove', onMouseMove));
    },
  );

  // Close narrow turn popover when switching to wide mode or opening Cmd+F.
  createEffect(showNarrowPill, (visible) => {
    if (!visible) setNarrowMenuOpen(false);
  });

  // Dismiss narrow turn menu on outside pointerdown or Escape.
  createEffect(narrowMenuOpen, (open) => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (narrowMenuRef?.contains(target) || narrowTriggerRef?.contains(target)) return;
      setNarrowMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setNarrowMenuOpen(false);
        narrowTriggerRef?.focus();
      }
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    queueMicrotask(() => {
      const currentBtn =
        narrowMenuRef?.querySelector<HTMLButtonElement>('[aria-current="true"]') ??
        narrowMenuRef?.querySelector<HTMLButtonElement>('[role="menuitem"]');
      currentBtn?.focus();
      currentBtn?.scrollIntoView({ block: 'center' });
    });
    onCleanup(() => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    });
  });

  onCleanup(() => {
    clearIdleTimer();
    clearHoverDelay();
    clearSuppressClickReset();
    detachScrubListeners?.();
    stopScrubAdvance();
  });

  function findScrubHit(
    clientY: number,
  ): { index: number; top: number; bottom: number; button: HTMLButtonElement } | null {
    if (!railRef) return null;
    let nearest: { index: number; distance: number; button: HTMLButtonElement } | null = null;
    let top = Number.POSITIVE_INFINITY;
    let bottom = Number.NEGATIVE_INFINITY;
    const buttons = railRef.querySelectorAll<HTMLButtonElement>('[data-turn-nav-index]');
    for (const button of buttons) {
      const idx = Number(button.dataset.turnNavIndex);
      if (!Number.isInteger(idx)) continue;
      const rect = button.getBoundingClientRect();
      top = Math.min(top, rect.top);
      bottom = Math.max(bottom, rect.bottom);
      const dist = Math.abs(clientY - (rect.top + rect.height / 2));
      if (!nearest || dist < nearest.distance) {
        nearest = { index: idx, distance: dist, button };
      }
    }
    return nearest ? { index: nearest.index, top, bottom, button: nearest.button } : null;
  }

  function jumpToScrubIndex(index: number, button?: HTMLButtonElement | null) {
    const entry = entries()[index];
    if (!entry) return;
    setScrubId(entry.id);
    if (button) openPreviewForButton(entry, button, true);
    if (scrubState?.lastJumpedIndex === index) return;
    if (scrubState) scrubState.lastJumpedIndex = index;
    props.guide.jumpToTurn(entry.id);
  }

  function driveScrubAdvance(dir: -1 | 0 | 1) {
    scrubAdvance.dir = dir;
    if (dir === 0 || scrubBandRefValue === null) {
      stopScrubAdvance();
      return;
    }
    if (scrubAdvance.raf) return;
    const tick = (now: number) => {
      scrubAdvance.raf = 0;
      if (scrubAdvance.dir === 0 || scrubBandRefValue === null) return;
      if (now - scrubAdvance.lastStepAt >= SCRUB_ADVANCE_INTERVAL_MS) {
        scrubAdvance.lastStepAt = now;
        const plan = windowPlan();
        const stepped = stepTurnRailWindow({
          start: scrubBandRefValue,
          dir: scrubAdvance.dir,
          entryCount: entries().length,
          capacity: plan.capacity,
        });
        if (!stepped) {
          scrubAdvance.dir = 0;
          return;
        }
        setScrubBand(stepped.start);
        const edgeButton = railRef?.querySelector<HTMLButtonElement>(`[data-turn-nav-index="${stepped.targetIndex}"]`);
        jumpToScrubIndex(stepped.targetIndex, edgeButton);
      }
      scrubAdvance.raf = requestAnimationFrame(tick);
    };
    scrubAdvance.raf = requestAnimationFrame(tick);
  }

  function endScrub(cancelled: boolean) {
    if (!scrubState) return;
    detachScrubListeners?.();
    detachScrubListeners = undefined;
    if (scrubState.button.hasPointerCapture?.(scrubState.pointerId)) {
      scrubState.button.releasePointerCapture?.(scrubState.pointerId);
    }
    const shouldSuppress = shouldSuppressScrubClick(scrubState.moved, cancelled);
    clearSuppressClickReset();
    suppressClick = shouldSuppress;
    if (shouldSuppress) {
      // Clear on the next macrotask in case the platform does not emit a follow-up click.
      suppressClickResetTimer = setTimeout(() => {
        suppressClickResetTimer = undefined;
        suppressClick = false;
      }, 0);
    }
    scrubState = null;
    setScrubId(null);
    stopScrubAdvance();
    setScrubBand(null);
    if (!hoveringRail) closePreview();
  }

  function handleTickPointerDown(fullIndex: number, event: PointerEvent) {
    if (event.button !== 0) return;
    event.preventDefault();
    clearSuppressClickReset();
    suppressClick = false;
    const button = event.currentTarget as HTMLButtonElement;
    scrubState = {
      pointerId: event.pointerId,
      startY: event.clientY,
      moved: false,
      lastJumpedIndex: null,
      button,
    };
    const entry = entries()[fullIndex];
    if (entry) {
      setScrubId(entry.id);
      openPreviewForButton(entry, button, true);
    }
    stopScrubAdvance();
    setScrubBand(windowPlan().startIndex);
    wake();
    button.setPointerCapture?.(event.pointerId);

    const pointerId = event.pointerId;
    const onMove = (moveEvent: PointerEvent) => {
      if (!scrubState || moveEvent.pointerId !== pointerId) return;
      if (!scrubState.moved && Math.abs(moveEvent.clientY - scrubState.startY) < 3) return;
      scrubState.moved = true;
      const hit = findScrubHit(moveEvent.clientY);
      if (!hit) return;
      jumpToScrubIndex(hit.index, hit.button);
      const railRect = railRef?.getBoundingClientRect();
      const plan = windowPlan();
      driveScrubAdvance(
        pickTurnScrubEdgeDirection({
          clientX: moveEvent.clientX,
          clientY: moveEvent.clientY,
          railLeft: railRect?.left ?? moveEvent.clientX,
          railRight: railRect?.right ?? moveEvent.clientX,
          bandTop: hit.top,
          bandBottom: hit.bottom,
          startIndex: scrubBandRefValue ?? plan.startIndex,
          slotCount: plan.slotCount,
          entryCount: entries().length,
        }),
      );
    };
    const onUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== pointerId) return;
      endScrub(false);
    };
    const onCancel = (cancelEvent: PointerEvent) => {
      if (cancelEvent.pointerId !== pointerId) return;
      endScrub(true);
    };
    const detach = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
    };
    detachScrubListeners?.();
    detachScrubListeners = detach;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
  }

  function handleNarrowMenuKeyDown(event: KeyboardEvent) {
    if (!narrowMenuRef) return;
    const items = Array.from(narrowMenuRef.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    if (items.length === 0) return;
    const cur = items.indexOf(document.activeElement as HTMLButtonElement);
    let next = -1;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      next = cur < 0 ? 0 : (cur + 1) % items.length;
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      next = cur <= 0 ? items.length - 1 : cur - 1;
    } else if (event.key === 'Home') {
      event.preventDefault();
      next = 0;
    } else if (event.key === 'End') {
      event.preventDefault();
      next = items.length - 1;
    }
    if (next >= 0) {
      items[next]?.focus();
      items[next]?.scrollIntoView({ block: 'nearest' });
    }
  }

  const promptTextOf = (entry: TurnNavEntry) =>
    entry.promptPreview ||
    (entry.attachmentsOnly ? t('common.turnNav.attachmentOnly', { count: entry.attachmentsOnly }) : '');

  const currentTurnNumber = () => {
    const idx = activeIndex();
    return idx !== null ? idx + 1 : entries().length;
  };

  return (
    <>
      {/* Wide viewport: Left outer gutter tick rail */}
      <Show when={showWideRail()}>
        <nav
          ref={railRef}
          class={['turn-nav-rail', { 'is-idle': !awake() }]}
          aria-label={t('common.turnNav.aria')}
          onWheel={(event) => forwardOverlayWheel(props.guide.scrollerEl(), event)}
          onMouseEnter={() => {
            hoveringRail = true;
            wake();
          }}
          onMouseLeave={() => {
            hoveringRail = false;
            if (!scrubState) closePreview();
          }}
        >
          <Show when={windowPlan().hiddenBefore > 0 || props.guide.hasOlder()}>
            <button
              type="button"
              class="turn-nav-earlier-btn"
              style={{ height: `${windowPlan().pitchPx}px` }}
              title={
                windowPlan().hiddenBefore > 0
                  ? t('common.turnNav.earlierTurns', { count: windowPlan().hiddenBefore })
                  : t('common.turnNav.loadEarlier')
              }
              aria-label={
                windowPlan().hiddenBefore > 0
                  ? t('common.turnNav.earlierTurns', { count: windowPlan().hiddenBefore })
                  : t('common.turnNav.loadEarlier')
              }
              onClick={() => {
                if (props.guide.hasOlder()) {
                  props.guide.loadOlder();
                } else {
                  const first = entries()[0];
                  if (first) props.guide.jumpToTurn(first.id);
                }
              }}
            >
              <span aria-hidden="true">···</span>
            </button>
          </Show>

          <For each={shownEntries()}>
            {(entry, localIndex) => {
              const fullIdx = () => windowPlan().startIndex + localIndex();
              const isActive = () => entry.id === activeTurnId();
              const inView = () => {
                const range = visibleIndices();
                return range !== null && fullIdx() >= range.start && fullIdx() <= range.end;
              };
              const emphasis = () => {
                const interactId = scrubId() ?? hoveredId();
                if (!interactId) return 0;
                const interactIdx = entries().findIndex((item) => item.id === interactId);
                if (interactIdx < 0) return 0;
                return planTurnTickEmphasis(Math.abs(fullIdx() - interactIdx));
              };
              return (
                <button
                  type="button"
                  class={[
                    'turn-nav-tick-btn',
                    {
                      'is-active': isActive(),
                      'is-in-view': inView(),
                      'is-hovered': entry.id === (scrubId() ?? hoveredId()),
                    },
                  ]}
                  style={{
                    height: `${windowPlan().pitchPx}px`,
                    '--tick-emphasis': String(emphasis()),
                  }}
                  data-turn-nav-index={fullIdx()}
                  aria-label={t('common.turnNav.turnCount', { current: entry.turnNumber, total: entries().length })}
                  aria-current={isActive() ? 'location' : undefined}
                  onMouseEnter={(e) => {
                    setHoveredId(entry.id);
                    openPreviewForButton(entry, e.currentTarget);
                  }}
                  onFocus={(e) => {
                    setHoveredId(entry.id);
                    wake();
                    openPreviewForButton(entry, e.currentTarget, true);
                  }}
                  onBlur={() => {
                    if (!hoveringRail && !scrubState) closePreview();
                  }}
                  onPointerDown={(e) => handleTickPointerDown(fullIdx(), e)}
                  onClick={() => {
                    if (suppressClick) {
                      clearSuppressClickReset();
                      suppressClick = false;
                      return;
                    }
                    props.guide.jumpToTurn(entry.id);
                  }}
                >
                  <span class="turn-nav-tick-line" aria-hidden="true" />
                </button>
              );
            }}
          </For>

          <Show when={preview()}>
            {(card) => {
              const timeLabel = () => formatShortTime(card().entry.createdAt, language());
              return (
                <div class="turn-nav-preview-card" style={{ top: `${card().top}px` }} aria-hidden="true">
                  <div class="turn-nav-preview-head">
                    <span class="turn-nav-preview-meta">
                      #{card().entry.turnNumber}
                      {card().entry.senderLabel ? ` · ${card().entry.senderLabel}` : ` · ${t('common.turnNav.you')}`}
                    </span>
                    <Show when={timeLabel()}>{(time) => <span class="turn-nav-preview-time">{time()}</span>}</Show>
                  </div>
                  <div class="turn-nav-preview-prompt">{promptTextOf(card().entry)}</div>
                  <Show when={card().entry.answerExcerpt}>
                    {(excerpt) => <div class="turn-nav-preview-answer">{excerpt()}</div>}
                  </Show>
                </div>
              );
            }}
          </Show>
        </nav>
      </Show>

      {/* Narrow viewport / Split View fallback: compact top-right turn index pill */}
      <Show when={showNarrowPill()}>
        <div
          class={['turn-narrow-wrap', { 'is-idle': !awake() && !narrowMenuOpen() }]}
          onWheel={(event) => {
            if (narrowMenuOpen() && narrowMenuRef?.contains(event.target as Node)) return;
            forwardOverlayWheel(props.guide.scrollerEl(), event);
          }}
        >
          <button
            ref={narrowTriggerRef}
            type="button"
            class={['turn-narrow-pill', { 'is-open': narrowMenuOpen() }]}
            aria-haspopup="menu"
            aria-expanded={narrowMenuOpen() ? 'true' : 'false'}
            aria-label={t('common.turnNav.turnCount', { current: currentTurnNumber(), total: entries().length })}
            title={t('common.turnNav.turnsTitle')}
            onMouseEnter={() => wake()}
            onClick={() => {
              wake();
              setNarrowMenuOpen((open) => !open);
            }}
          >
            <Icon name="list" size="sm" />
            <span class="turn-narrow-count">
              {currentTurnNumber()}/{entries().length}
            </span>
          </button>

          <Show when={narrowMenuOpen()}>
            <div
              ref={narrowMenuRef}
              role="menu"
              class="turn-narrow-menu"
              aria-label={t('common.turnNav.turnsTitle')}
              onKeyDown={handleNarrowMenuKeyDown}
            >
              <Show when={props.guide.hasOlder()}>
                <button
                  type="button"
                  role="menuitem"
                  class="turn-narrow-load-older"
                  onClick={() => {
                    setNarrowMenuOpen(false);
                    props.guide.loadOlder();
                  }}
                >
                  <Icon name="history" size="sm" />
                  <span>{t('common.turnNav.loadEarlier')}</span>
                </button>
              </Show>
              <For each={entries()}>
                {(entry) => {
                  const isCurrent = () => entry.id === activeTurnId();
                  const timeLabel = () => formatShortTime(entry.createdAt, language());
                  return (
                    <button
                      type="button"
                      role="menuitem"
                      class={['turn-narrow-item', { 'is-current': isCurrent() }]}
                      aria-current={isCurrent() ? 'true' : undefined}
                      onClick={() => {
                        setNarrowMenuOpen(false);
                        props.guide.jumpToTurn(entry.id);
                      }}
                    >
                      <span class="turn-narrow-item-dot" aria-hidden="true" />
                      <div class="turn-narrow-item-copy">
                        <div class="turn-narrow-item-head">
                          <strong>{promptTextOf(entry)}</strong>
                          <span class="turn-narrow-item-num">
                            #{entry.turnNumber}
                            {timeLabel() ? ` · ${timeLabel()}` : ''}
                          </span>
                        </div>
                        <Show when={entry.answerExcerpt}>
                          {(excerpt) => <span class="turn-narrow-item-excerpt">{excerpt()}</span>}
                        </Show>
                      </div>
                    </button>
                  );
                }}
              </For>
            </div>
          </Show>
        </div>
      </Show>
    </>
  );
}

/**
 * Combined dual-layer conversation navigation overlay mounted inside `.entity-scroll-stage`.
 */
export function ConversationNavOverlay(props: { guide: ConversationNavGuide }) {
  return (
    <>
      <ReplyReadingCapsule guide={props.guide} />
      <TurnNavRail guide={props.guide} />
    </>
  );
}
