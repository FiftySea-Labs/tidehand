import type { BrowserDockBounds } from '../../../shared/browser';

export interface RectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export function rectsIntersect(a: RectLike, b: RectLike): boolean {
  if (a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) return false;
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

export function domRectToDockBounds(rect: RectLike): BrowserDockBounds {
  return {
    x: Math.max(0, rect.left),
    y: Math.max(0, rect.top),
    width: Math.max(0, rect.width),
    height: Math.max(0, rect.height),
  };
}

const FULLSCREEN_OCCLUDER_SELECTORS = [
  'dialog[open]',
  '.unified-search-modal',
  '[data-modal-open="true"]',
  '[role="dialog"][aria-modal="true"]',
  '.inspector-scrim',
  '.nav-scrim',
];

const INTERSECTING_POPOVER_SELECTORS = [
  '[data-popover-open]',
  '.context-menu',
  '.sidebar-context-popover',
  '.inspector-policy-menu',
  '.bg-cmd-popover',
  '.session-popover-panel',
  '.entity-action-menu',
  '.th-toast-region',
  '.th-toast-pill',
  '.th-toast',
  '[role="menu"]',
  '[role="listbox"]',
];

function isVisibleElement(el: Element): boolean {
  const htmlEl = el as HTMLElement;
  if (htmlEl.hidden) return false;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const style = window.getComputedStyle(htmlEl);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
  }
  const rect = htmlEl.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

/**
 * Determines whether any open modal dialog, Command Palette, overlay scrim,
 * or intersecting popover/menu overlaps the native browser surface rect.
 */
export function detectBrowserOcclusion(
  doc: Document,
  surfaceRect: RectLike | null,
  ignoreRoot?: Element | null,
): boolean {
  for (const selector of FULLSCREEN_OCCLUDER_SELECTORS) {
    const nodes = doc.querySelectorAll(selector);
    for (const node of nodes) {
      if (ignoreRoot?.contains(node)) continue;
      if (isVisibleElement(node)) return true;
    }
  }

  if (!surfaceRect || surfaceRect.width <= 0 || surfaceRect.height <= 0) return false;

  // Check CSS Popover API (`:popover-open`) safely in environments where selector is supported.
  try {
    const nativePopovers = doc.querySelectorAll(':popover-open');
    for (const node of nativePopovers) {
      if (ignoreRoot?.contains(node)) continue;
      if (isVisibleElement(node) && rectsIntersect(node.getBoundingClientRect(), surfaceRect)) {
        return true;
      }
    }
  } catch {
    // Ignore unsupported `:popover-open` selector in jsdom or older engines.
  }

  for (const selector of INTERSECTING_POPOVER_SELECTORS) {
    const nodes = doc.querySelectorAll(selector);
    for (const node of nodes) {
      if (ignoreRoot?.contains(node)) continue;
      if (isVisibleElement(node) && rectsIntersect(node.getBoundingClientRect(), surfaceRect)) {
        return true;
      }
    }
  }

  return false;
}

export async function waitForElementAnimations(element: Element | null): Promise<void> {
  if (!element || typeof element.getAnimations !== 'function') return;
  try {
    const running = element.getAnimations();
    if (running.length === 0) return;
    await Promise.allSettled(running.map((anim) => anim.finished));
  } catch {
    // Ignore animation inspection errors in non-browser environments.
  }
}

export interface BrowserOcclusionGuardOptions {
  doc?: Document;
  getSurfaceElement: () => HTMLElement | null;
  getDockRootElement?: () => HTMLElement | null;
  captureSnapshot: () => Promise<string | null>;
  setNativeVisible: (visible: boolean) => Promise<void> | void;
  syncBounds: () => Promise<void> | void;
  onSnapshotChange: (dataUrl: string | null) => void;
  onOccludedChange?: (occluded: boolean) => void;
}

/**
 * Watches the DOM for modal dialogs, Command Palettes, overlay scrims, and
 * intersecting popovers so the native Electron `WebContentsView` is swapped
 * cleanly with a live captured JPEG snapshot and never covers modals or flashes white.
 */
const OCCLUDER_ATTRIBUTE_NAMES = new Set(['open', 'data-popover-open', 'data-modal-open', 'hidden']);
const OCCLUDER_NODE_SELECTOR = [
  'dialog',
  '.unified-search-modal',
  '[data-modal-open]',
  '[role="dialog"]',
  '.inspector-scrim',
  '.nav-scrim',
  '[data-popover-open]',
  '.context-menu',
  '.sidebar-context-popover',
  '.inspector-policy-menu',
  '.bg-cmd-popover',
  '.session-popover-panel',
  '.entity-action-menu',
  '.th-toast-region',
  '.th-toast-pill',
  '.th-toast',
  '[role="menu"]',
  '[role="listbox"]',
].join(', ');

function nodeContainsOccluder(node: Node): boolean {
  if (!(node instanceof Element)) return false;
  if (node.matches(OCCLUDER_NODE_SELECTOR)) return true;
  // Avoid descendant scans for leaf spans/text wrappers (e.g. streaming text chunks).
  return node.childElementCount > 0 && node.querySelector(OCCLUDER_NODE_SELECTOR) !== null;
}

function isPotentiallyOccludingMutation(records: readonly MutationRecord[], currentlyOccluded: boolean): boolean {
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i]!;
    const targetEl = record.target instanceof Element ? record.target : record.target.parentElement;
    if (!targetEl) return true;
    // Scrollable transcript mutations (streaming spans, hover classes, virtual rows) cannot occlude
    // the browser dock unless an occluding modal/popover/menu/listbox node or attribute is involved.
    const insideTranscript = targetEl.closest('.transcript, .entity-scroll') !== null;
    if (!insideTranscript) return true;
    if (record.type === 'attributes') {
      if (record.attributeName && OCCLUDER_ATTRIBUTE_NAMES.has(record.attributeName)) return true;
      if (record.attributeName === 'class' && targetEl.matches(OCCLUDER_NODE_SELECTOR)) return true;
      continue;
    }
    for (let j = 0; j < record.addedNodes.length; j += 1) {
      if (nodeContainsOccluder(record.addedNodes[j]!)) {
        return true;
      }
    }
    for (let j = 0; j < record.removedNodes.length; j += 1) {
      const removed = record.removedNodes[j]!;
      if (nodeContainsOccluder(removed)) {
        return true;
      }
      // When already occluded, re-evaluate if a subtree container is removed so native WebContentsView never stays stuck.
      if (currentlyOccluded && removed instanceof Element && removed.childElementCount > 0) {
        return true;
      }
    }
  }
  return false;
}

export function createBrowserOcclusionGuard(options: BrowserOcclusionGuardOptions) {
  const doc = options.doc ?? document;
  let occluded = false;
  let disposed = false;
  let transitionEpoch = 0;
  let cachedSnapshot: string | null = null;
  let scheduled = false;

  async function applyTransition(nextOccluded: boolean) {
    const epoch = ++transitionEpoch;
    occluded = nextOccluded;
    options.onOccludedChange?.(nextOccluded);

    if (nextOccluded) {
      let snap = cachedSnapshot;
      try {
        const fresh = await options.captureSnapshot();
        if (fresh) {
          snap = fresh;
          cachedSnapshot = fresh;
        }
      } catch {
        // Keep last cached snapshot if capture fails.
      }
      if (disposed || epoch !== transitionEpoch) return;
      options.onSnapshotChange(snap);
      await options.setNativeVisible(false);
      return;
    }

    const root = options.getDockRootElement?.() ?? options.getSurfaceElement();
    await waitForElementAnimations(root);
    if (disposed || epoch !== transitionEpoch) return;
    await options.syncBounds();
    if (disposed || epoch !== transitionEpoch) return;
    await options.setNativeVisible(true);
    if (disposed || epoch !== transitionEpoch) return;
    options.onSnapshotChange(null);
  }

  function evaluateNow() {
    if (disposed) return;
    const surface = options.getSurfaceElement();
    const surfaceRect = surface ? surface.getBoundingClientRect() : null;
    const next = detectBrowserOcclusion(doc, surfaceRect, options.getDockRootElement?.());
    if (next !== occluded) {
      void applyTransition(next);
    }
  }

  function scheduleEvaluate() {
    if (disposed || scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      evaluateNow();
    });
  }

  const observer =
    typeof MutationObserver !== 'undefined' && doc.body
      ? new MutationObserver((records) => {
          if (isPotentiallyOccludingMutation(records, occluded)) {
            scheduleEvaluate();
          }
        })
      : undefined;
  observer?.observe(doc.body, {
    childList: true,
    subtree: true,
    attributes: true,
    // Omit `style` so high-frequency inline transform/animation updates during scrolling never trigger full-doc scans.
    attributeFilter: ['open', 'data-popover-open', 'data-modal-open', 'class', 'hidden'],
  });

  const onToggle = () => scheduleEvaluate();
  const onResize = () => scheduleEvaluate();
  doc.addEventListener('toggle', onToggle, true);
  if (typeof window !== 'undefined') {
    window.addEventListener('resize', onResize);
  }

  evaluateNow();

  return {
    isOccluded: () => occluded,
    evaluateNow,
    dispose() {
      disposed = true;
      transitionEpoch += 1;
      scheduled = false;
      observer?.disconnect();
      doc.removeEventListener('toggle', onToggle, true);
      if (typeof window !== 'undefined') {
        window.removeEventListener('resize', onResize);
      }
    },
  };
}
