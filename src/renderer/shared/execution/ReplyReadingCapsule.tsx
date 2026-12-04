/**
 * Layer 1 Desktop UI: Intra-reply floating outline capsule and keyboard-accessible section popover.
 * Appears quietly at the top-left of a cross-screen completed assistant reply once its header scrolls out of view.
 */

import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import type { ActiveCapsuleState, ConversationNavGuide } from './createConversationNavGuide';
import { forwardOverlayWheel, prefersReducedMotion } from './reading-outline-dom';
import './conversation-nav.css';

const EXIT_LINGER_MS = 140;

function stepMenuFocus(menu: HTMLElement | undefined, event: KeyboardEvent, trigger?: HTMLElement): void {
  if (!menu) return;
  const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
  if (items.length === 0) return;

  const currentIdx = items.indexOf(document.activeElement as HTMLButtonElement);
  let nextIdx = -1;

  if (event.key === 'ArrowDown') {
    event.preventDefault();
    nextIdx = currentIdx < 0 ? 0 : (currentIdx + 1) % items.length;
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    nextIdx = currentIdx <= 0 ? items.length - 1 : currentIdx - 1;
  } else if (event.key === 'Home') {
    event.preventDefault();
    nextIdx = 0;
  } else if (event.key === 'End') {
    event.preventDefault();
    nextIdx = items.length - 1;
  } else if (event.key === 'Tab') {
    trigger?.focus();
    return;
  }

  if (nextIdx >= 0) {
    const target = items[nextIdx];
    target?.focus();
    target?.scrollIntoView({ block: 'nearest' });
  }
}

export function ReplyReadingCapsule(props: { guide: ConversationNavGuide; variant?: 'reply' | 'report' }) {
  const { t } = usePreferences();
  const [rendered, setRendered] = createSignal<ActiveCapsuleState | null>(null);
  const [leaving, setLeaving] = createSignal(false);
  const [menuOpen, setMenuOpen] = createSignal(false);

  const startLabel = () =>
    props.variant === 'report' ? t('common.reading.startOfReport') : t('common.reading.startOfReply');
  const backToStartLabel = () =>
    props.variant === 'report' ? t('common.reading.backToReportStart') : t('common.reading.backToStart');

  let triggerRef: HTMLButtonElement | undefined;
  let menuRef: HTMLDivElement | undefined;
  let lingerTimer: ReturnType<typeof setTimeout> | undefined;

  function clearLinger() {
    if (lingerTimer !== undefined) {
      clearTimeout(lingerTimer);
      lingerTimer = undefined;
    }
  }

  // Smooth exit linger so the capsule fades out calmly before unmounting (0ms under Reduce Motion).
  createEffect(
    () => props.guide.activeCapsule(),
    (next) => {
      clearLinger();
      if (next) {
        setLeaving(false);
        setRendered(next);
        return;
      }
      setMenuOpen(false);
      if (!rendered()) return;
      if (prefersReducedMotion()) {
        setLeaving(false);
        setRendered(null);
        return;
      }
      setLeaving(true);
      lingerTimer = setTimeout(() => {
        lingerTimer = undefined;
        setLeaving(false);
        setRendered(null);
      }, EXIT_LINGER_MS);
    },
  );

  onCleanup(clearLinger);

  // Close outline menu on outside pointerdown or Escape.
  createEffect(menuOpen, (open) => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (menuRef?.contains(target) || triggerRef?.contains(target)) return;
      setMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setMenuOpen(false);
        triggerRef?.focus();
      }
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    onCleanup(() => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    });
  });

  // Focus the active section item when opening the menu.
  createEffect(menuOpen, (open) => {
    if (!open) return;
    queueMicrotask(() => {
      const activeItem =
        menuRef?.querySelector<HTMLButtonElement>('[aria-current="true"]') ??
        menuRef?.querySelector<HTMLButtonElement>('[role="menuitem"]');
      activeItem?.focus();
      activeItem?.scrollIntoView({ block: 'nearest' });
    });
  });

  const handleCapsuleWheel = (event: WheelEvent) => {
    if (menuOpen() && menuRef?.contains(event.target as Node)) return;
    forwardOverlayWheel(props.guide.scrollerEl(), event);
  };

  return (
    <Show when={rendered()}>
      {(capsule) => {
        const outline = () => capsule().outline;
        const currentIndex = () => props.guide.activeSectionIndex();
        const currentLabel = () => outline()[currentIndex()]?.text ?? t('common.reading.outline');

        return (
          <div
            class={['reading-capsule-wrap', { 'is-leaving': leaving() }]}
            style={{
              top: `${capsule().placement.top}px`,
              left: `${capsule().placement.left}px`,
              'max-width': `${capsule().placement.maxWidth}px`,
            }}
            onWheel={handleCapsuleWheel}
          >
            <div class="reading-capsule" role="region" aria-label={t('common.reading.sectionsAria')}>
              <Show
                when={outline().length > 0}
                fallback={
                  <button
                    type="button"
                    class="reading-capsule-btn reading-capsule-start"
                    title={backToStartLabel()}
                    onClick={() => {
                      setMenuOpen(false);
                      props.guide.jumpToReplyStart();
                    }}
                  >
                    <Icon name="arrowUp" size="sm" />
                    <span class="reading-capsule-label">{startLabel()}</span>
                  </button>
                }
              >
                <button
                  type="button"
                  class="reading-capsule-btn reading-capsule-up"
                  aria-label={backToStartLabel()}
                  title={backToStartLabel()}
                  onClick={() => {
                    setMenuOpen(false);
                    props.guide.jumpToReplyStart();
                  }}
                >
                  <Icon name="arrowUp" size="sm" />
                </button>
                <span class="reading-capsule-sep" aria-hidden="true" />
                <button
                  ref={triggerRef}
                  type="button"
                  class={['reading-capsule-btn reading-capsule-section', { 'is-open': menuOpen() }]}
                  aria-haspopup="menu"
                  aria-expanded={menuOpen() ? 'true' : 'false'}
                  aria-label={t('common.reading.currentSectionAria', { section: currentLabel() })}
                  title={currentLabel()}
                  onClick={() => setMenuOpen((open) => !open)}
                  onKeyDown={(event) => {
                    if (event.key === 'ArrowDown' && !menuOpen()) {
                      event.preventDefault();
                      setMenuOpen(true);
                    }
                  }}
                >
                  <span class="reading-capsule-label">{currentLabel()}</span>
                  <span class={['reading-capsule-caret', { 'is-open': menuOpen() }]} aria-hidden="true">
                    <Icon name="down" size="xs" />
                  </span>
                </button>
              </Show>
            </div>

            <Show when={menuOpen() && !leaving() && outline().length > 0}>
              <div
                ref={menuRef}
                role="menu"
                class="reading-outline-menu"
                aria-label={t('common.reading.sectionsAria')}
                onKeyDown={(event) => stepMenuFocus(menuRef, event, triggerRef)}
              >
                <For each={outline()}>
                  {(entry) => {
                    const isCurrent = () => entry.index === currentIndex();
                    return (
                      <button
                        type="button"
                        role="menuitem"
                        class={['reading-outline-item', { 'is-current': isCurrent() }]}
                        data-depth={entry.depth}
                        aria-current={isCurrent() ? 'true' : undefined}
                        title={entry.text}
                        onClick={() => {
                          setMenuOpen(false);
                          props.guide.jumpToSection(entry.index);
                        }}
                      >
                        <span class="reading-outline-dot" aria-hidden="true" />
                        <span class="reading-outline-text">{entry.text}</span>
                      </button>
                    );
                  }}
                </For>
              </div>
            </Show>
          </div>
        );
      }}
    </Show>
  );
}
