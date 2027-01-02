import { Portal } from '@solidjs/web';
import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  onCleanup,
  Show,
  untrack,
  useContext,
  type ParentProps,
} from 'solid-js';
import { computeRailTooltipPosition } from '../app/activity-rail-config';
import { createPresence } from './motion/createPresence';
import { isReducedMotion } from './motion/reduced-motion';

export const RAIL_TOOLTIP_OPEN_DELAY_MS = 180;
export const RAIL_TOOLTIP_LEAVE_GRACE_MS = 70;
export const RAIL_TOOLTIP_COOLDOWN_MS = 300;
const DEFAULT_TOOLTIP_HEIGHT_PX = 30;

export type RailTooltipDotTone = 'lan' | 'relay' | 'connecting' | 'disconnected';

export interface RailTooltipContent {
  label: string;
  meta?: string;
  shortcut?: string;
  dotTone?: RailTooltipDotTone;
}

export interface RailTooltipContextValue {
  tooltipId: string;
  activeKey: () => string | undefined;
  onTriggerPointerEnter: (
    key: string,
    el: HTMLElement,
    readContent: () => RailTooltipContent | undefined,
    event: PointerEvent,
  ) => void;
  onTriggerPointerLeave: (key: string) => void;
  onTriggerPointerDown: () => void;
  onTriggerFocus: (key: string, el: HTMLElement, readContent: () => RailTooltipContent | undefined) => void;
  onTriggerBlur: (key: string) => void;
  setOverlayOpen: (overlayKey: string, open: boolean) => void;
  pruneDisconnected: () => void;
  dismiss: (resetWarm?: boolean) => void;
}

interface ActiveTooltipEntry {
  key: string;
  el: HTMLElement;
  readContent: () => RailTooltipContent | undefined;
}

const RailTooltipContext = createContext<RailTooltipContextValue | null>(null);

// Shared document-level input modality tracking so programmatic focus restoration
// after closing a menu or popover never resurrects a tooltip when the pointer moved away.
let modalityRefCount = 0;
let lastInputWasKeyboard = false;

const KEYBOARD_NAV_KEYS = new Set(['Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End']);

function handleModalityPointerDown(): void {
  lastInputWasKeyboard = false;
}

function handleModalityKeyDown(event: KeyboardEvent): void {
  if (KEYBOARD_NAV_KEYS.has(event.key)) {
    lastInputWasKeyboard = true;
    return;
  }
  if (event.key === 'Escape' || event.key === 'Enter' || event.key === ' ') {
    lastInputWasKeyboard = false;
  }
}

function retainInputModalityTracker(): () => void {
  if (typeof document === 'undefined') return () => {};
  modalityRefCount += 1;
  if (modalityRefCount === 1) {
    document.addEventListener('pointerdown', handleModalityPointerDown, true);
    document.addEventListener('keydown', handleModalityKeyDown, true);
  }
  return () => {
    modalityRefCount = Math.max(0, modalityRefCount - 1);
    if (modalityRefCount === 0) {
      lastInputWasKeyboard = false;
      document.removeEventListener('pointerdown', handleModalityPointerDown, true);
      document.removeEventListener('keydown', handleModalityKeyDown, true);
    }
  };
}

export function useRailTooltip(): RailTooltipContextValue | null {
  return useContext(RailTooltipContext);
}

/**
 * Shared warm-group floating tooltip provider for the Desktop primary Activity Rail.
 *
 * - Opens after `180ms` on initial hover to avoid flicker during cursor pass-through.
 * - Switches with `0ms` delay and glides vertically across sibling rail triggers while warm
 *   (with a `300ms` grace window across inter-button gaps).
 * - Automatically dismisses on pointerdown, menu/popover open, drag start, scroll, Escape,
 *   window blur, and hidden document visibility; ignores programmatic post-menu focus restore.
 */
export function RailTooltipProvider(props: ParentProps<{ suppressed?: boolean }>) {
  const tooltipId = `rail-tooltip-${createUniqueId()}`;
  const openOverlays = new Set<string>();
  const [overlayCount, setOverlayCount] = createSignal(0);
  const isSuppressed = createMemo(() => Boolean(props.suppressed) || overlayCount() > 0);

  const [activeEntry, setActiveEntry] = createSignal<ActiveTooltipEntry>();
  const [lastSnapshot, setLastSnapshot] = createSignal<RailTooltipContent>();
  const [pos, setPos] = createSignal<{ x: number; y: number }>({ x: 0, y: 0 });
  const [isGliding, setIsGliding] = createSignal(false);

  let cardRef: HTMLDivElement | undefined;
  let openTimer: ReturnType<typeof setTimeout> | undefined;
  let leaveTimer: ReturnType<typeof setTimeout> | undefined;
  let cooldownTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingKey: string | undefined;
  let warm = false;

  const activeContent = createMemo(() => {
    if (isSuppressed()) return undefined;
    const entry = activeEntry();
    if (!entry?.el.isConnected) return undefined;
    const content = entry.readContent();
    return content?.label ? content : undefined;
  });

  const presence = createPresence(() => Boolean(activeContent()), {
    exitMs: 120,
    element: () => cardRef,
  });

  function clearOpenTimer(): void {
    if (openTimer !== undefined) {
      clearTimeout(openTimer);
      openTimer = undefined;
    }
    pendingKey = undefined;
  }

  function clearLeaveTimer(): void {
    if (leaveTimer !== undefined) {
      clearTimeout(leaveTimer);
      leaveTimer = undefined;
    }
  }

  function clearCooldownTimer(): void {
    if (cooldownTimer !== undefined) {
      clearTimeout(cooldownTimer);
      cooldownTimer = undefined;
    }
  }

  function measureAnchor(el: HTMLElement): void {
    if (!el.isConnected || typeof window === 'undefined') return;
    const rect = el.getBoundingClientRect();
    const railRect = el.closest('.activity-rail')?.getBoundingClientRect();
    const tooltipHeight = cardRef?.offsetHeight || DEFAULT_TOOLTIP_HEIGHT_PX;
    const basePos = computeRailTooltipPosition({
      anchorRight: rect.right,
      anchorTop: rect.top,
      anchorHeight: rect.height,
      tooltipHeight,
      viewportHeight: window.innerHeight,
    });
    const x = railRect ? Math.max(basePos.x, Math.round(railRect.right + 6)) : basePos.x;
    setPos({ x, y: basePos.y });
  }

  function activateEntry(entry: ActiveTooltipEntry): void {
    clearOpenTimer();
    clearLeaveTimer();
    clearCooldownTimer();
    if (isSuppressed() || !entry.el.isConnected) return;
    const content = entry.readContent();
    if (!content?.label) return;
    const alreadyOpen = untrack(presence.mounted);
    setIsGliding(alreadyOpen && !isReducedMotion());
    setLastSnapshot(content);
    measureAnchor(entry.el);
    setActiveEntry(entry);
    warm = true;
  }

  function dismiss(resetWarm = true): void {
    clearOpenTimer();
    clearLeaveTimer();
    clearCooldownTimer();
    setActiveEntry(undefined);
    if (resetWarm) {
      warm = false;
      setIsGliding(false);
    } else if (warm) {
      cooldownTimer = setTimeout(() => {
        cooldownTimer = undefined;
        warm = false;
        setIsGliding(false);
      }, RAIL_TOOLTIP_COOLDOWN_MS);
    }
  }

  // Clear stale DOM reference once the presence exit settles and Portal unmounts.
  createEffect(
    () => presence.mounted(),
    (isMounted) => {
      if (!isMounted) cardRef = undefined;
    },
  );

  // Keep snapshot and vertical alignment synchronized with reactive content updates.
  createEffect(
    () => [activeContent(), activeEntry()?.el] as const,
    ([content, el]) => {
      if (!content || !el) return;
      setLastSnapshot(content);
      measureAnchor(el);
      const raf =
        typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => measureAnchor(el)) : undefined;
      return () => {
        if (raf !== undefined) cancelAnimationFrame(raf);
      };
    },
  );

  // Immediately clear whenever suppressed (menus, popovers, drag-and-drop).
  createEffect(
    () => isSuppressed(),
    (suppressed) => {
      if (suppressed) dismiss(true);
    },
  );

  // Retain global input modality tracker and dismiss on window blur, visibility hide, Escape, or resize.
  const releaseModality = retainInputModalityTracker();
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    const onWindowBlur = () => dismiss(true);
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') dismiss(true);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') dismiss(true);
    };
    const onResize = () => {
      const entry = untrack(activeEntry);
      if (entry) measureAnchor(entry.el);
    };
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onResize);
    document.addEventListener('visibilitychange', onVisibilityChange);
    onCleanup(() => {
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onResize);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    });
  }

  onCleanup(() => {
    clearOpenTimer();
    clearLeaveTimer();
    clearCooldownTimer();
    cardRef = undefined;
    releaseModality();
  });

  const ctx: RailTooltipContextValue = {
    tooltipId,
    activeKey: () => (activeContent() ? activeEntry()?.key : undefined),
    onTriggerPointerEnter(key, el, readContent, event) {
      if (event.pointerType === 'touch' || isSuppressed()) return;
      clearOpenTimer();
      clearLeaveTimer();
      clearCooldownTimer();
      if (warm) {
        activateEntry({ key, el, readContent });
        return;
      }
      pendingKey = key;
      openTimer = setTimeout(() => {
        openTimer = undefined;
        pendingKey = undefined;
        activateEntry({ key, el, readContent });
      }, RAIL_TOOLTIP_OPEN_DELAY_MS);
    },
    onTriggerPointerLeave(key) {
      if (pendingKey === key) clearOpenTimer();
      if (untrack(activeEntry)?.key === key) {
        clearLeaveTimer();
        leaveTimer = setTimeout(() => {
          leaveTimer = undefined;
          if (untrack(activeEntry)?.key === key) {
            dismiss(false);
          }
        }, RAIL_TOOLTIP_LEAVE_GRACE_MS);
      }
    },
    onTriggerPointerDown() {
      dismiss(true);
    },
    onTriggerFocus(key, el, readContent) {
      if (isSuppressed() || !lastInputWasKeyboard) return;
      activateEntry({ key, el, readContent });
    },
    onTriggerBlur(key) {
      if (pendingKey === key) clearOpenTimer();
      if (untrack(activeEntry)?.key === key) {
        dismiss(true);
      }
    },
    setOverlayOpen(overlayKey, open) {
      if (open) openOverlays.add(overlayKey);
      else openOverlays.delete(overlayKey);
      setOverlayCount(openOverlays.size);
    },
    pruneDisconnected() {
      const entry = untrack(activeEntry);
      if (entry && !entry.el.isConnected) {
        dismiss(true);
      }
    },
    dismiss,
  };

  return (
    <RailTooltipContext value={ctx}>
      {props.children}
      <Show when={presence.mounted() && lastSnapshot()}>
        {(snap) => (
          <Portal>
            <div
              class="rail-tooltip-pos"
              data-gliding={isGliding() && !isReducedMotion() ? 'true' : undefined}
              style={{
                translate: `${pos().x}px ${pos().y}px`,
              }}
            >
              <div
                ref={(el) => {
                  cardRef = el;
                }}
                id={tooltipId}
                role="tooltip"
                class="rail-tooltip"
                data-testid="rail-tooltip"
                data-state={presence.state()}
                onAnimationEnd={presence.onAnimationEnd}
                onTransitionEnd={presence.onTransitionEnd}
              >
                <Show when={snap().dotTone}>
                  {(tone) => <span class={`rail-tooltip-dot is-${tone()}`} aria-hidden="true" />}
                </Show>
                <span class="rail-tooltip-label">{snap().label}</span>
                <Show when={snap().meta}>{(meta) => <span class="rail-tooltip-meta">· {meta()}</span>}</Show>
                <Show when={snap().shortcut}>{(shortcut) => <kbd class="rail-tooltip-kbd">{shortcut()}</kbd>}</Show>
              </div>
            </div>
          </Portal>
        )}
      </Show>
    </RailTooltipContext>
  );
}
