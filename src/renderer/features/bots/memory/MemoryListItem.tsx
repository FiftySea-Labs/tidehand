import { createEffect, createSignal, onCleanup, Show } from 'solid-js';
import { usePreferences } from '../../../i18n/preferences';
import { Icon } from '../../../ui/icons';
import { timestamp } from '../../../ui/live';
import type { Memory, MemoryTier } from '../live-types';
import { filterVisibleMemorySourceRefs, formatMemoryTimestamp, formatMemoryUntil } from './memory-format';

export type MemoryFilter = 'active' | 'essential' | 'searchable' | 'retired';

const BODY_CLICK_EXPAND_DELAY_MS = 180;

// Shared singleton ResizeObserver across all mounted memory rows to avoid per-item observer overhead.
let sharedMemoryResizeObserver: ResizeObserver | undefined;
let sharedMemoryResizeCtor: typeof ResizeObserver | undefined;
const memoryResizeCallbacks = new WeakMap<Element, () => void>();
const pendingMemoryMeasureTargets = new Set<Element>();
let memoryMeasureRafId: number | undefined;
let memoryObservedCount = 0;

function flushMemoryResizeMeasures(): void {
  memoryMeasureRafId = undefined;
  const targets = [...pendingMemoryMeasureTargets];
  pendingMemoryMeasureTargets.clear();
  for (let i = 0; i < targets.length; i += 1) {
    memoryResizeCallbacks.get(targets[i]!)?.();
  }
}

function observeMemoryOverflowElement(el: Element, callback: () => void): () => void {
  if (typeof ResizeObserver === 'undefined') return () => {};
  if (!sharedMemoryResizeObserver || sharedMemoryResizeCtor !== ResizeObserver) {
    sharedMemoryResizeObserver?.disconnect();
    sharedMemoryResizeCtor = ResizeObserver;
    memoryObservedCount = 0;
    sharedMemoryResizeObserver = new ResizeObserver((entries) => {
      for (let i = 0; i < entries.length; i += 1) {
        pendingMemoryMeasureTargets.add(entries[i]!.target);
      }
      if (memoryMeasureRafId !== undefined) return;
      if (typeof requestAnimationFrame === 'function') {
        memoryMeasureRafId = requestAnimationFrame(flushMemoryResizeMeasures);
      } else {
        flushMemoryResizeMeasures();
      }
    });
  }
  const activeObserver = sharedMemoryResizeObserver;
  memoryResizeCallbacks.set(el, callback);
  memoryObservedCount += 1;
  activeObserver.observe(el);
  return () => {
    memoryResizeCallbacks.delete(el);
    pendingMemoryMeasureTargets.delete(el);
    activeObserver.unobserve?.(el);
    memoryObservedCount = Math.max(0, memoryObservedCount - 1);
    if (memoryObservedCount === 0) {
      if (memoryMeasureRafId !== undefined && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(memoryMeasureRafId);
        memoryMeasureRafId = undefined;
      }
      pendingMemoryMeasureTargets.clear();
      if (sharedMemoryResizeObserver === activeObserver) {
        activeObserver.disconnect();
        sharedMemoryResizeObserver = undefined;
      }
    }
  };
}

function hasTextSelection(): boolean {
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return false;
  return Boolean(window.getSelection()?.toString().trim());
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('button, a, input, textarea, select'));
}

export function MemoryListItem(props: {
  memory: Memory;
  filter: MemoryFilter;
  today: string;
  lifecycleSupported: boolean;
  expanded: boolean;
  menuOpen: boolean;
  onToggleExpand: () => void;
  onTogglePin: () => void;
  onEdit: () => void;
  onRestore: () => void;
  onOpenMenu: (anchorEl: HTMLElement) => void;
  onContextMenu: (point: { x: number; y: number }) => void;
}) {
  const { t, language } = usePreferences();
  const [overflowing, setOverflowing] = createSignal(false);
  const [textEl, setTextEl] = createSignal<HTMLParagraphElement>();
  let clickExpandTimer: ReturnType<typeof setTimeout> | undefined;

  const clearClickExpandTimer = () => {
    if (clickExpandTimer !== undefined) {
      clearTimeout(clickExpandTimer);
      clickExpandTimer = undefined;
    }
  };

  onCleanup(clearClickExpandTimer);

  const tier = (): MemoryTier => (props.memory.tier === 'searchable' ? 'searchable' : 'essential');
  const isRetired = () => props.memory.status === 'retired';
  const isPaused = () => !isRetired() && !props.memory.enabled;
  const isExpired = () => Boolean(props.memory.until && props.today > props.memory.until);
  const showTierLabel = () => props.filter === 'active';
  const tierLabel = () => (tier() === 'essential' ? t('desktop.bots.alwaysOn2') : t('desktop.bots.onDemand2'));
  const visibleRefs = () => filterVisibleMemorySourceRefs(props.memory.sourceRefs);
  const showExpandToggle = () => overflowing() || props.expanded;

  const retiredReasonLabel = () => {
    const reason = props.memory.retiredReason;
    if (reason === 'expired') return t('desktop.bots.memoryRetiredReasonExpired');
    if (reason === 'merged') return t('desktop.bots.memoryRetiredReasonMerged');
    if (reason === 'contradicted') return t('desktop.bots.memoryRetiredReasonContradicted');
    return t('desktop.bots.memoryRetiredReasonObsolete');
  };

  const measureOverflow = (el?: HTMLParagraphElement) => {
    const target = el ?? textEl();
    if (!target || props.expanded) return;
    setOverflowing(target.scrollHeight > target.clientHeight + 1);
  };

  createEffect(
    () => [textEl(), props.memory.text, props.expanded] as const,
    ([el, , expanded]) => {
      if (!el || expanded) return;
      queueMicrotask(() => measureOverflow(el));
      const raf =
        typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => measureOverflow(el)) : undefined;
      return () => {
        if (raf !== undefined && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(raf);
        }
      };
    },
  );

  createEffect(
    () => textEl(),
    (el) => {
      if (!el) return;
      return observeMemoryOverflowElement(el, () => measureOverflow(el));
    },
  );

  const timeMs = () => props.memory.retiredAt ?? props.memory.updatedAt;
  const compactTime = () =>
    formatMemoryTimestamp(timeMs(), language(), {
      today: t('common.time.today'),
      yesterday: t('common.time.yesterday'),
    });
  const fullTime = () => timestamp(timeMs(), language());

  function handleBodyClick(event: MouseEvent) {
    if (isInteractiveTarget(event.target) || hasTextSelection()) return;
    if (event.detail > 1) {
      clearClickExpandTimer();
      return;
    }
    if (!showExpandToggle()) return;
    // Retired rows do not open the editor on double-click, so toggle immediately.
    if (isRetired()) {
      props.onToggleExpand();
      return;
    }
    clearClickExpandTimer();
    clickExpandTimer = setTimeout(() => {
      clickExpandTimer = undefined;
      if (!hasTextSelection()) props.onToggleExpand();
    }, BODY_CLICK_EXPAND_DELAY_MS);
  }

  function handleDoubleClick(event: MouseEvent) {
    clearClickExpandTimer();
    if (isRetired() || isInteractiveTarget(event.target)) return;
    props.onEdit();
  }

  function handleContextMenu(event: MouseEvent) {
    clearClickExpandTimer();
    event.preventDefault();
    props.onContextMenu({ x: event.clientX, y: event.clientY });
  }

  return (
    <li
      class={[
        'memory-item',
        {
          'is-menu-open': props.menuOpen,
          'is-paused': isPaused(),
          'is-retired': isRetired(),
        },
      ]}
      onDblClick={handleDoubleClick}
      onContextMenu={handleContextMenu}
    >
      <div class={['memory-row-body', { 'is-expandable': showExpandToggle() }]} onClick={handleBodyClick}>
        <p ref={setTextEl} class={['memory-row-text', { 'is-clamped': !props.expanded }]}>
          {props.memory.text}
        </p>
        <Show when={showExpandToggle()}>
          <button
            type="button"
            class="memory-expand-btn"
            aria-expanded={props.expanded ? 'true' : 'false'}
            onClick={(event) => {
              event.stopPropagation();
              clearClickExpandTimer();
              props.onToggleExpand();
            }}
          >
            {props.expanded ? t('desktop.bots.memoryCollapse') : t('desktop.bots.memoryExpand')}
          </button>
        </Show>
        <Show when={props.memory.retiredNote}>
          <small class="memory-row-note">{props.memory.retiredNote}</small>
        </Show>
        <Show when={visibleRefs().length > 0}>
          <small class="memory-row-refs">{visibleRefs().join(', ')}</small>
        </Show>
      </div>

      <div class="memory-row-footer">
        <div class="memory-row-meta">
          <Show
            when={!isRetired()}
            fallback={
              <span class="memory-meta-tier">
                <span class="memory-dot is-retired" aria-hidden="true" />
                <span>{retiredReasonLabel()}</span>
              </span>
            }
          >
            <span class="memory-meta-tier" title={!showTierLabel() ? tierLabel() : undefined}>
              <span
                class={['memory-dot', tier() === 'essential' ? 'is-essential' : 'is-searchable']}
                aria-hidden="true"
              />
              <Show when={showTierLabel()}>
                <span>{tierLabel()}</span>
              </Show>
            </span>
          </Show>

          <Show when={!isRetired() && props.memory.pinned && !isExpired()}>
            <Show when={showTierLabel()}>
              <span class="memory-meta-sep" aria-hidden="true">
                ·
              </span>
            </Show>
            <span
              class="memory-meta-pinned"
              title={t('desktop.bots.memoryPinned')}
              aria-label={t('desktop.bots.memoryPinned')}
            >
              <Icon name="pin" filled size="xs" />
            </span>
          </Show>

          <Show when={!isRetired() && isExpired() && props.memory.pinned}>
            <Show when={showTierLabel()}>
              <span class="memory-meta-sep" aria-hidden="true">
                ·
              </span>
            </Show>
            <span class="memory-meta-warning">{t('desktop.bots.memoryExpiredPinned')}</span>
          </Show>

          <Show when={!isRetired() && props.memory.until && (!isExpired() || !props.memory.pinned)}>
            <Show when={showTierLabel() || props.memory.pinned}>
              <span class="memory-meta-sep" aria-hidden="true">
                ·
              </span>
            </Show>
            <span class={['memory-meta-item', { 'is-warning': isExpired() }]}>
              {isExpired()
                ? t('desktop.bots.memoryExpiredTag')
                : t('desktop.bots.memoryUntilTag', { date: formatMemoryUntil(props.memory.until ?? '') })}
            </span>
          </Show>

          <Show when={!isRetired() && props.memory.visibility === 'shared'}>
            <Show when={showTierLabel() || props.memory.pinned || Boolean(props.memory.until)}>
              <span class="memory-meta-sep" aria-hidden="true">
                ·
              </span>
            </Show>
            <span class="memory-meta-item" data-testid="memory-shared-badge">
              {t('desktop.bots.memorySharedTag')}
            </span>
          </Show>

          <Show when={isPaused()}>
            <Show
              when={
                showTierLabel() ||
                props.memory.pinned ||
                Boolean(props.memory.until) ||
                props.memory.visibility === 'shared'
              }
            >
              <span class="memory-meta-sep" aria-hidden="true">
                ·
              </span>
            </Show>
            <span class="memory-meta-item">{t('desktop.base.paused')}</span>
          </Show>
        </div>

        <div class="memory-row-tail">
          <time class="memory-meta-time" title={fullTime()}>
            {compactTime()}
          </time>
          <div class="memory-row-actions">
            <Show
              when={!isRetired()}
              fallback={
                <button
                  type="button"
                  class="memory-action-btn"
                  title={t('desktop.bots.memoryRestore')}
                  aria-label={t('desktop.bots.memoryRestore')}
                  onClick={() => props.onRestore()}
                >
                  <Icon name="restore" size="sm" />
                </button>
              }
            >
              <Show when={props.lifecycleSupported}>
                <button
                  type="button"
                  class={['memory-action-btn', 'memory-pin-toggle', { 'is-pinned': Boolean(props.memory.pinned) }]}
                  title={props.memory.pinned ? t('desktop.bots.memoryUnpin') : t('desktop.bots.memoryPin')}
                  aria-label={props.memory.pinned ? t('desktop.bots.memoryUnpin') : t('desktop.bots.memoryPin')}
                  onClick={() => props.onTogglePin()}
                >
                  <Icon name="pin" filled={Boolean(props.memory.pinned)} size="sm" />
                </button>
              </Show>
              <button
                type="button"
                class="memory-action-btn"
                title={t('desktop.base.edit')}
                aria-label={t('desktop.base.edit')}
                onClick={() => props.onEdit()}
              >
                <Icon name="edit" size="sm" />
              </button>
            </Show>
            <button
              type="button"
              class="memory-action-btn memory-row-more-btn"
              aria-haspopup="menu"
              aria-expanded={props.menuOpen ? 'true' : 'false'}
              aria-label={t('common.action.moreActions')}
              title={t('common.action.moreActions')}
              onClick={(event) => props.onOpenMenu(event.currentTarget)}
            >
              <Icon name="more" size="sm" />
            </button>
          </div>
        </div>
      </div>
    </li>
  );
}
