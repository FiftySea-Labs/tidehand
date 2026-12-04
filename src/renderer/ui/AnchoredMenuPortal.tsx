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
    align?: 'start' | 'end';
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

  function resolveAnchorRect(): { top: number; bottom: number; left: number; right: number } | undefined {
    if (props.anchorPoint) {
      return {
        top: props.anchorPoint.y,
        bottom: props.anchorPoint.y,
        left: props.anchorPoint.x,
        right: props.anchorPoint.x,
      };
    }
    const el = props.anchorEl;
    if (!el?.isConnected) return undefined;
    const rect = el.getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right };
  }

  function reposition() {
    const anchorRect = resolveAnchorRect();
    if (!anchorRect) return;
    const minWidth = props.minWidth ?? 196;
    const menuWidth = Math.max(minWidth, menuRef?.offsetWidth ?? minWidth);
    const menuHeight = menuRef?.scrollHeight || menuRef?.offsetHeight || 260;
    setPos(
      computeAnchoredMenuPosition({
        anchorRect,
        menuWidth,
        menuHeight,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        align: props.anchorPoint ? 'start' : (props.align ?? 'end'),
        maxHeight: props.maxHeight ?? 360,
      }),
    );
  }

  createEffect(
    () => [props.open, props.anchorEl, props.anchorPoint?.x, props.anchorPoint?.y] as const,
    ([isOpen]) => {
      if (!isOpen) return;
      reposition();
      const raf = requestAnimationFrame(() => reposition());

      const onPointerDown = (event: PointerEvent) => {
        const target = event.target as Node | null;
        if (!target) return;
        if (menuRef?.contains(target)) return;
        if (props.anchorEl?.contains(target)) return;
        props.onClose();
      };
      const onScroll = (event: Event) => {
        const target = event.target as Node | null;
        if (target && menuRef?.contains(target)) return;
        props.onClose();
      };
      const onResize = () => props.onClose();

      document.addEventListener('pointerdown', onPointerDown, true);
      window.addEventListener('scroll', onScroll, true);
      window.addEventListener('resize', onResize);
      return () => {
        cancelAnimationFrame(raf);
        document.removeEventListener('pointerdown', onPointerDown, true);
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
          role="menu"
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
