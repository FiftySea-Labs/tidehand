/**
 * Browser DOM helpers for TideHand Desktop dual-layer conversation navigation:
 * - Controlled heading extraction from rendered `.md-prose` blocks (with KaTeX MathML stripping)
 * - Reduced-motion detection honoring both app preference and OS media query
 * - Smooth/instant scroll helpers and overlay wheel forwarding
 */

import { normalizeHeadingLevels, type OutlineEntry, type RawHeadingInput } from '@tidehand/composer-kit';

const HEADING_SELECTOR = '.md-prose h1, .md-prose h2, .md-prose h3, .md-prose h4';
const EXCLUDED_ANCESTORS = 'blockquote, table, details';

export interface RenderedHeadingsResult {
  readonly elements: HTMLElement[];
  readonly outline: OutlineEntry[];
}

/**
 * Extracts clean readable heading text while skipping hidden KaTeX MathML annotations
 * so headings containing inline math never duplicate TeX source alongside rendered symbols.
 */
export function extractHeadingLabel(element: Element): string {
  const parts: string[] = [];
  const walk = (node: Node): void => {
    if (node.nodeType === 3) {
      if (node.nodeValue) parts.push(node.nodeValue);
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    // Skip invisible KaTeX MathML annotations while keeping visible KaTeX HTML text.
    if (el.classList?.contains('katex-mathml')) return;
    for (let child = el.firstChild; child; child = child.nextSibling) {
      walk(child);
    }
  };
  walk(element);
  return parts.join('').replace(/\s+/g, ' ').trim();
}

/**
 * Queries a rendered assistant reply article for its own H1-H4 prose headings,
 * excluding headings inside blockquotes, tables, folded details, code blocks, or rich cards.
 */
export function extractRenderedHeadings(article: Element): RenderedHeadingsResult {
  const candidates = Array.from(article.querySelectorAll<HTMLElement>(HEADING_SELECTOR));
  const elements: HTMLElement[] = [];
  const rawHeadings: RawHeadingInput[] = [];

  for (const heading of candidates) {
    if (heading.closest(EXCLUDED_ANCESTORS)) continue;
    const level = Number(heading.tagName.slice(1));
    if (level < 1 || level > 4) continue;
    const label = extractHeadingLabel(heading);
    if (!label) continue;
    elements.push(heading);
    rawHeadings.push({ level, text: label });
  }

  const outline = normalizeHeadingLevels(rawHeadings);
  return {
    elements: outline.length > 0 ? elements : [],
    outline,
  };
}

/**
 * Checks whether reduced motion is active via TideHand appearance settings or OS preference.
 */
export function prefersReducedMotion(): boolean {
  if (typeof document !== 'undefined' && document.documentElement.dataset.motion === 'reduce') {
    return true;
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }
  return false;
}

/**
 * Scrolls `scroller` vertically by `deltaY` pixels, respecting Reduce Motion.
 */
export function scrollContainerByDelta(scroller: HTMLElement, deltaY: number, forceInstant = false): void {
  const nextTop = Math.max(0, scroller.scrollTop + deltaY);
  scroller.scrollTo({
    top: nextTop,
    behavior: forceInstant || prefersReducedMotion() ? 'auto' : 'smooth',
  });
}

/**
 * Forwards wheel gestures over floating overlays back to the underlying chat scroller
 * along with a synthetic wheel event so bottom-pinning and optimistic locks disengage first.
 */
export function forwardOverlayWheel(scroller: HTMLElement | undefined, event: WheelEvent): void {
  if (!scroller) return;
  if (typeof WheelEvent === 'function') {
    scroller.dispatchEvent(new WheelEvent('wheel', { deltaX: event.deltaX, deltaY: event.deltaY }));
  }
  scroller.scrollBy({ left: event.deltaX, top: event.deltaY });
}

/**
 * Decides whether a follow-up click event on the pointer-captured tick button should be
 * suppressed after ending a rail scrub gesture.
 * - Normal pointerup after dragging (`moved && !cancelled`): suppress the synthetic click so
 *   the drag-start tick does not jump back to the original turn.
 * - Pointercancel (`cancelled === true`): browsers do not emit a follow-up click, so do not arm
 *   click suppression (which would otherwise swallow the user's next real click).
 */
export function shouldSuppressScrubClick(moved: boolean, cancelled: boolean): boolean {
  return moved && !cancelled;
}

/**
 * Clamps the vertical center of the turn-rail preview card inside the rail bounds so hovering
 * or scrubbing near the top/bottom edge never clips the card under the header or composer.
 */
export function clampPreviewCardTop(rawTopPx: number, railHeightPx: number, halfCardPx = 56): number {
  if (!Number.isFinite(railHeightPx) || railHeightPx <= 0) return Math.round(rawTopPx);
  if (railHeightPx <= halfCardPx * 2) return Math.round(railHeightPx / 2);
  const clamped = Math.max(halfCardPx, Math.min(railHeightPx - halfCardPx, rawTopPx));
  return Math.round(clamped);
}
