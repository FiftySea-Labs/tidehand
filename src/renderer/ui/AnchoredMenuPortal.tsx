import { Portal } from '@solidjs/web';
import { createEffect, createSignal, Show, type ParentProps } from 'solid-js';
import {
  computeAnchoredMenuPosition,
  isRectIntersectingBounds,
  resolveAnchoredPortalResizeAction,
  resolveAnchoredPortalScrollAction,
  type MenuPosition,
} from './anchored-menu-position';
import { createPresence } from './motion/createPresence';

const VIEWPORT_MARGIN = 8;

export type AnchorPoint = { x: number; y: number };

export { computeAnchoredMenuPosition };

/**
 * Top-level Portal menu anchored to a trigger element or pointer position.
 * Escapes overflow-clipping ancestors (such as scrollable popovers), clamps to
 * viewport edges with automatic upward flip, and provides bounded internal scroll.
 */
export function AnchoredMenuPortal(
  props: ParentProps<{
    open: boolean;
    anchorEl?: HTMLElement | null;
    anchorPoint?: AnchorPoint;
    class?: string;
    role?: 'menu' | 'dialog';
    ariaLabel?: string;
    align?: 'start' | 'end';
    side?: 'bottom' | 'right';
    preferPlacement?: 'up' | 'down';
    minWidth?: number;
    maxHeight?: number;
    onClose: () => void;
  }>,
) {
  let menuRef: HTMLDivElement | undefined;
  const presence = createPresence(() => props.open, { exitMs: 140, element: () => menuRef });
  const [pos, setPos] = createSignal<MenuPosition>({
    top: VIEWPORT_MARGIN,
    left: VIEWPORT_MARGIN,
    maxHeight: props.maxHeight ?? 360,
    openUpward: false,
  });

  function resolveAnchorRect(
    anchorEl: HTMLElement | null | undefined,
    anchorPoint: AnchorPoint | undefined,
  ): { top: number; bottom: number; left: number; right: number } | undefined {
    if (anchorPoint) {
      return {
        top: anchorPoint.y,
        bottom: anchorPoint.y,
        left: anchorPoint.x,
        right: anchorPoint.x,
      };
    }
    if (!anchorEl?.isConnected) return undefined;
    const rect = anchorEl.getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right };
  }

  function reposition(
    anchorEl: HTMLElement | null | undefined,
    anchorPoint: AnchorPoint | undefined,
    align: 'start' | 'end' | undefined,
    side: 'bottom' | 'right' | undefined,
    preferPlacement: 'up' | 'down' | undefined,
    minWidthOpt: number | undefined,
    maxHeightOpt: number | undefined,
  ) {
    const anchorRect = resolveAnchorRect(anchorEl, anchorPoint);
    if (!anchorRect) return;
    const minWidth = minWidthOpt ?? 196;
    const menuWidth = Math.max(minWidth, menuRef?.offsetWidth ?? minWidth);
    const menuHeight = menuRef?.scrollHeight || menuRef?.offsetHeight || 260;
    setPos(
      computeAnchoredMenuPosition({
        anchorRect,
        menuWidth,
        menuHeight,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        align: anchorPoint ? 'start' : (align ?? 'end'),
        side: anchorPoint ? 'bottom' : side,
        preferPlacement: anchorPoint ? 'down' : preferPlacement,
        maxHeight: maxHeightOpt ?? 360,
      }),
    );
  }

  createEffect(
    () =>
      [
        props.open,
        props.anchorEl,
        props.anchorPoint ? { x: props.anchorPoint.x, y: props.anchorPoint.y } : undefined,
        props.align,
        props.side,
        props.preferPlacement,
        props.minWidth,
        props.maxHeight,
      ] as const,
    ([isOpen, anchorEl, anchorPoint, align, side, preferPlacement, minWidth, maxHeight]) => {
      if (!isOpen) return;
      if (!anchorPoint && !anchorEl?.isConnected) {
        props.onClose();
        return;
      }
      reposition(anchorEl, anchorPoint, align, side, preferPlacement, minWidth, maxHeight);
      const raf = requestAnimationFrame(() =>
        reposition(anchorEl, anchorPoint, align, side, preferPlacement, minWidth, maxHeight),
      );

      const onPointerDown = (event: PointerEvent) => {
        const target = event.target as Node | null;
        if (!target) return;
        if (menuRef?.contains(target)) return;
        if (anchorEl?.contains(target)) return;
        props.onClose();
      };
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        props.onClose();
        anchorEl?.focus({ preventScroll: true });
      };
      const isAnchorElementVisible = (el: HTMLElement | null | undefined, scrollContainer?: Element): boolean => {
        if (!el?.isConnected) return false;
        if (el.closest('[inert]')) return false;
        if (typeof getComputedStyle === 'function' && getComputedStyle(el).visibility === 'hidden') {
          return false;
        }
        const anchorRect = el.getBoundingClientRect();
        const viewportBounds = {
          top: 0,
          left: 0,
          right: window.innerWidth,
          bottom: window.innerHeight,
        };
        if (!isRectIntersectingBounds(anchorRect, viewportBounds)) return false;
        if (scrollContainer) {
          const containerRect = scrollContainer.getBoundingClientRect();
          if (!isRectIntersectingBounds(anchorRect, containerRect)) return false;
        }
        return true;
      };
      const onScroll = (event: Event) => {
        const target = event.target;
        const targetNode = target instanceof Node ? target : null;
        const isInsideMenu = Boolean(targetNode && menuRef?.contains(targetNode));
        const isRootScroll =
          target === event.currentTarget ||
          target === window ||
          target === document ||
          target === document.documentElement ||
          target === document.body;
        const hasAnchorEl = !anchorPoint && Boolean(anchorEl);
        const anchorInsideTarget = Boolean(hasAnchorEl && anchorEl && targetNode?.contains(anchorEl));
        let anchorPointInsideTarget: boolean | undefined;
        if (anchorPoint && !isRootScroll && target instanceof Element) {
          const rect = target.getBoundingClientRect();
          anchorPointInsideTarget =
            anchorPoint.x >= rect.left &&
            anchorPoint.x <= rect.right &&
            anchorPoint.y >= rect.top &&
            anchorPoint.y <= rect.bottom;
        }
        const action = resolveAnchoredPortalScrollAction({
          role: props.role,
          isInsideMenu,
          isRootScroll,
          hasAnchorEl,
          anchorInsideTarget,
          anchorPointInsideTarget,
        });
        if (action === 'ignore') return;
        if (action === 'reposition') {
          const container = !isRootScroll && target instanceof Element ? target : undefined;
          if (!isAnchorElementVisible(anchorEl, container)) {
            props.onClose();
            return;
          }
          reposition(anchorEl, anchorPoint, align, side, preferPlacement, minWidth, maxHeight);
          return;
        }
        props.onClose();
      };
      const onResize = () => {
        const action = resolveAnchoredPortalResizeAction({
          role: props.role,
          anchorConnected: Boolean(!anchorPoint && anchorEl?.isConnected),
        });
        if (action === 'reposition') {
          if (!isAnchorElementVisible(anchorEl)) {
            props.onClose();
            return;
          }
          reposition(anchorEl, anchorPoint, align, side, preferPlacement, minWidth, maxHeight);
          return;
        }
        props.onClose();
      };

      document.addEventListener('pointerdown', onPointerDown, true);
      document.addEventListener('keydown', onKeyDown, true);
      window.addEventListener('scroll', onScroll, true);
      window.addEventListener('resize', onResize);
      return () => {
        cancelAnimationFrame(raf);
        document.removeEventListener('pointerdown', onPointerDown, true);
        document.removeEventListener('keydown', onKeyDown, true);
        window.removeEventListener('scroll', onScroll, true);
        window.removeEventListener('resize', onResize);
      };
    },
  );

  return (
    <Show when={presence.mounted()}>
      <Portal mount={props.anchorEl?.closest('dialog') ?? document.body}>
        <div
          ref={menuRef}
          role={props.role ?? 'menu'}
          aria-label={props.ariaLabel}
          data-anchored-menu-portal="true"
          data-state={presence.state()}
          class={['action-popover', 'anchored-menu-portal', pos().openUpward ? 'is-upward' : '', props.class ?? '']
            .filter(Boolean)
            .join(' ')}
          style={{
            top: `${pos().top}px`,
            left: `${pos().left}px`,
            'min-width': `${props.minWidth ?? 196}px`,
            'max-height': `${pos().maxHeight}px`,
          }}
          onAnimationEnd={presence.onAnimationEnd}
          onTransitionEnd={presence.onTransitionEnd}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        >
          {props.children}
        </div>
      </Portal>
    </Show>
  );
}
