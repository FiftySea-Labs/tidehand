export interface SidebarAnchorGuardState {
  scrollTop: number;
  dragging: boolean;
  searching: boolean;
}

/**
 * Returns true when visible-row scroll anchoring should preserve the reader's position
 * across sidebar reorders or folder expansions (skipped at the very top, while dragging,
 * or while filtering/searching).
 */
export function shouldAnchorSidebarScroll(state: SidebarAnchorGuardState): boolean {
  return state.scrollTop > 2 && !state.dragging && !state.searching;
}

/**
 * Computes the adjusted `scrollTop` that keeps an anchor row at its prior viewport offset.
 */
export function computeAnchoredScrollTop(
  currentScrollTop: number,
  previousOffsetTop: number,
  nextOffsetTop: number,
): number {
  return Math.max(0, currentScrollTop + (nextOffsetTop - previousOffsetTop));
}

interface CapturedSidebarAnchor {
  selector: string;
  offsetTop: number;
}

function escapeCssAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

function rowSelectorFor(el: HTMLElement): string | undefined {
  const rowKey = el.getAttribute('data-sidebar-row-key');
  if (rowKey) return `[data-sidebar-row-key="${escapeCssAttrValue(rowKey)}"]`;
  const groupId = el.getAttribute('data-group-id');
  if (groupId) return `[data-group-id="${escapeCssAttrValue(groupId)}"]`;
  const flowGroupId = el.getAttribute('data-flow-group-id');
  if (flowGroupId) return `[data-flow-group-id="${escapeCssAttrValue(flowGroupId)}"]`;
  const href = el.getAttribute('href');
  if (href) return `a[href="${escapeCssAttrValue(href)}"]`;
  return undefined;
}

/**
 * Stateful DOM anchor helper that captures the first visible sidebar row before a reorder
 * or folder expand/collapse and restores its relative viewport offset on the next frame.
 */
export function createSidebarScrollAnchor() {
  let pending: CapturedSidebarAnchor | undefined;
  let rafId: number | undefined;

  function capture(container: HTMLElement | undefined, opts: { dragging: boolean; searching: boolean }): void {
    if (!container) return;
    if (
      !shouldAnchorSidebarScroll({ scrollTop: container.scrollTop, dragging: opts.dragging, searching: opts.searching })
    ) {
      pending = undefined;
      return;
    }
    const containerTop = container.getBoundingClientRect().top;
    const candidates = container.querySelectorAll<HTMLElement>(
      '[data-sidebar-row-key], .sidebar-row a[href], .sidebar-folder-section[data-group-id], .sidebar-folder-section[data-flow-group-id]',
    );
    for (const el of candidates) {
      const rect = el.getBoundingClientRect();
      if (rect.height <= 0 || rect.bottom <= containerTop + 2) continue;
      const selector = rowSelectorFor(el);
      if (selector) {
        pending = { selector, offsetTop: rect.top - containerTop };
        return;
      }
    }
  }

  function restore(container: HTMLElement | undefined): void {
    if (!container || !pending) return;
    const snap = pending;
    pending = undefined;
    if (rafId !== undefined) cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(() => {
      rafId = undefined;
      const target = container.querySelector<HTMLElement>(snap.selector);
      if (!target) return;
      const containerTop = container.getBoundingClientRect().top;
      const nextOffsetTop = target.getBoundingClientRect().top - containerTop;
      const nextScrollTop = computeAnchoredScrollTop(container.scrollTop, snap.offsetTop, nextOffsetTop);
      if (Math.abs(nextScrollTop - container.scrollTop) > 1) {
        container.scrollTop = nextScrollTop;
      }
    });
  }

  function dispose(): void {
    pending = undefined;
    if (rafId !== undefined) {
      cancelAnimationFrame(rafId);
      rafId = undefined;
    }
  }

  return { capture, restore, dispose };
}
