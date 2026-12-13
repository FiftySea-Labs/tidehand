import { createSignal, onCleanup } from 'solid-js';

/**
 * Pure predicate checking whether the current document is both visible and focused.
 */
export function isDocumentVisibleAndFocused(
  doc: Document | undefined = typeof document !== 'undefined' ? document : undefined,
): boolean {
  if (!doc) return true;
  if (doc.visibilityState === 'hidden') return false;
  if (typeof doc.hasFocus === 'function') return doc.hasFocus();
  return true;
}

/**
 * Tracks whether the renderer window is currently visible and focused.
 * Prevents backgrounded or minimized windows from silently clearing unread replies
 * before the user has actually viewed the conversation.
 */
export function useDocumentVisibleFocused(): () => boolean {
  const [active, setActive] = createSignal(isDocumentVisibleAndFocused());

  if (typeof document !== 'undefined' && typeof window !== 'undefined') {
    const sync = () => setActive(isDocumentVisibleAndFocused(document));
    // Chromium/Electron may still report document.hasFocus() === true synchronously inside `blur`.
    const handleBlur = () => setActive(false);
    document.addEventListener('visibilitychange', sync);
    window.addEventListener('focus', sync);
    window.addEventListener('blur', handleBlur);
    onCleanup(() => {
      document.removeEventListener('visibilitychange', sync);
      window.removeEventListener('focus', sync);
      window.removeEventListener('blur', handleBlur);
    });
  }

  return active;
}
