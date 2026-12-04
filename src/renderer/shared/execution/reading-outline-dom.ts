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
    if (el.classList?.contains('katex-mathml') || el.getAttribute('aria-hidden') === 'true') {
      // Skip invisible MathML annotations; keep visible KaTeX HTML if aria-hidden is on katex-html.
      if (el.classList?.contains('katex-mathml')) return;
    }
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
