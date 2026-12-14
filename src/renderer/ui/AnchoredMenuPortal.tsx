import { Portal } from '@solidjs/web';
import { createEffect, createSignal, Show, type ParentProps } from 'solid-js';
import { computeAnchoredMenuPosition, type MenuPosition } from './anchored-menu-position';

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
    preferPlacement?: 'up' | 'down';
    minWidth?: number;
    maxHeight?: number;
    onClose: () => void;
  }>,
) {
  let menuRef: HTMLDivElement | undefined;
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
        props.preferPlacement,
        props.minWidth,
        props.maxHeight,
      ] as const,
    ([isOpen, anchorEl, anchorPoint, align, preferPlacement, minWidth, maxHeight]) => {
      if (!isOpen) return;
      if (!anchorPoint && !anchorEl?.isConnected) {
        props.onClose();
        return;
      }
      reposition(anchorEl, anchorPoint, align, preferPlacement, minWidth, maxHeight);
      const raf = requestAnimationFrame(() =>
        reposition(anchorEl, anchorPoint, align, preferPlacement, minWidth, maxHeight),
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
      const onScroll = (event: Event) => {
        const target = event.target;
        if (target instanceof Node && menuRef?.contains(target)) return;
        props.onClose();
      };
      const onResize = () => props.onClose();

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
    <Show when={props.open}>
      <Portal mount={props.anchorEl?.closest('dialog') ?? document.body}>
        <div
          ref={menuRef}
          role={props.role ?? 'menu'}
          aria-label={props.ariaLabel}
          data-anchored-menu-portal="true"
          class={['action-popover', 'anchored-menu-portal', pos().openUpward ? 'is-upward' : '', props.class ?? '']
            .filter(Boolean)
            .join(' ')}
          style={{
            top: `${pos().top}px`,
            left: `${pos().left}px`,
            'min-width': `${props.minWidth ?? 196}px`,
            'max-height': `${pos().maxHeight}px`,
          }}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        >
          {props.children}
        </div>
      </Portal>
    </Show>
  );
}
