/**
 * Lightweight global composer typing tracker used to keep IME input responsive
 * while heavy assistant streaming renders concurrently.
 */

const DEFAULT_TYPING_WINDOW_MS = 350;

let lastTypingAt = 0;
let listenerAttached = false;

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'TEXTAREA' || tag === 'INPUT';
}

export function markComposerTyping(now = typeof performance !== 'undefined' ? performance.now() : Date.now()): void {
  lastTypingAt = now;
}

export function isComposerTypingRecently(
  windowMs = DEFAULT_TYPING_WINDOW_MS,
  now = typeof performance !== 'undefined' ? performance.now() : Date.now(),
): boolean {
  if (lastTypingAt <= 0) return false;
  return now - lastTypingAt <= windowMs;
}

export function ensureTypingActivityListener(): void {
  if (listenerAttached || typeof document === 'undefined') return;
  listenerAttached = true;
  const onInput = (event: Event) => {
    if (isEditableTarget(event.target)) {
      markComposerTyping();
    }
  };
  document.addEventListener('input', onInput, { capture: true, passive: true });
}
