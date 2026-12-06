import { parseExecutorInspectorRoutePath, type ExecutorInspectorSection } from '../../../shared/settings-places';

/**
 * Reads an `?inspector=<section>` query target from the current location hash
 * when it matches the given BOT or Flow, and strips the query suffix so future
 * reloads do not replay the highlight animation.
 */
export function consumeInspectorSectionFromHash(
  kind: 'bot' | 'flow',
  id: string,
): ExecutorInspectorSection | undefined {
  const rawHash = window.location.hash.replace(/^#\/?/, '');
  const parsed = parseExecutorInspectorRoutePath(rawHash);
  if (!parsed || parsed.kind !== kind || parsed.id !== id) return undefined;
  const cleanHash = `#/${kind === 'bot' ? 'bots' : 'flows'}/${id}`;
  try {
    window.history.replaceState(null, '', cleanHash);
  } catch {
    // Ignore history API restrictions in embedded test environments.
  }
  return parsed.section;
}

/**
 * Scrolls to and briefly highlights an inspector row tagged with
 * `data-inspector-target="<section>"`, retrying across frames while subpages mount.
 */
export function highlightInspectorTarget(section: ExecutorInspectorSection): () => void {
  const reduced =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let stopped = false;
  let attempts = 0;
  let rafId: number | undefined;
  let timerId: ReturnType<typeof setTimeout> | undefined;
  let highlighted: HTMLElement | null = null;

  const tryLocate = () => {
    if (stopped) return;
    const el = document.querySelector<HTMLElement>(`[data-inspector-target="${section}"]`);
    if (el && el.getClientRects().length > 0) {
      el.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'center' });
      el.dataset.settingHighlighted = 'true';
      highlighted = el;
      timerId = setTimeout(
        () => {
          if (highlighted?.dataset.settingHighlighted) {
            delete highlighted.dataset.settingHighlighted;
          }
        },
        reduced ? 1200 : 1600,
      );
      return;
    }
    attempts += 1;
    if (attempts < 20) {
      rafId = window.requestAnimationFrame(tryLocate);
    }
  };

  rafId = window.requestAnimationFrame(tryLocate);
  return () => {
    stopped = true;
    if (rafId !== undefined) window.cancelAnimationFrame(rafId);
    if (timerId !== undefined) clearTimeout(timerId);
    if (highlighted?.dataset.settingHighlighted) {
      delete highlighted.dataset.settingHighlighted;
    }
  };
}
