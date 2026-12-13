const IDLE_INACTIVITY_MS = 60_000;
const ACTIVITY_THROTTLE_MS = 1_000;

type Listener = () => void;

const listeners = new Set<Listener>();
let paused = false;
let lastActivityAt = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let attached = false;

function syncDocumentIdlePaused() {
  if (typeof document === 'undefined') return;
  if (paused) document.documentElement.dataset.idlePaused = 'true';
  else delete document.documentElement.dataset.idlePaused;
}

function notify() {
  syncDocumentIdlePaused();
  for (const listener of listeners) listener();
}

function schedulePauseCheck() {
  if (timer !== undefined) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = undefined;
    if (!paused) {
      paused = true;
      notify();
    }
  }, IDLE_INACTIVITY_MS);
}

function onUserActivity() {
  const now = Date.now();
  if (!paused && now - lastActivityAt < ACTIVITY_THROTTLE_MS) return;
  lastActivityAt = now;
  const wasPaused = paused;
  paused = false;
  schedulePauseCheck();
  if (wasPaused) notify();
}

function attachWindowListeners() {
  if (attached || typeof window === 'undefined') return;
  attached = true;
  lastActivityAt = Date.now();
  paused = false;
  syncDocumentIdlePaused();
  window.addEventListener('pointerdown', onUserActivity, { passive: true });
  window.addEventListener('pointermove', onUserActivity, { passive: true });
  window.addEventListener('keydown', onUserActivity, { passive: true });
  window.addEventListener('wheel', onUserActivity, { passive: true });
  window.addEventListener('focus', onUserActivity, { passive: true });
  schedulePauseCheck();
}

function detachWindowListeners() {
  if (!attached || typeof window === 'undefined') return;
  attached = false;
  window.removeEventListener('pointerdown', onUserActivity);
  window.removeEventListener('pointermove', onUserActivity);
  window.removeEventListener('keydown', onUserActivity);
  window.removeEventListener('wheel', onUserActivity);
  window.removeEventListener('focus', onUserActivity);
  if (timer !== undefined) {
    clearTimeout(timer);
    timer = undefined;
  }
  paused = false;
  syncDocumentIdlePaused();
}

/** True when the desktop window has received no pointer or keyboard input for 60s. */
export function isIdleMotionPausedByInactivity(): boolean {
  return paused;
}

/**
 * Subscribe to inactivity pause transitions so idle BOT/Flow animations yield when
 * the window is left unattended and resume immediately on the next input.
 */
export function subscribeIdleMotionActivity(listener: Listener): () => void {
  listeners.add(listener);
  attachWindowListeners();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) detachWindowListeners();
  };
}
