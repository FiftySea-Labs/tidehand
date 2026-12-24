import {
  pruneStreamingTrail,
  STREAM_REVEAL_DEFAULTS,
  StreamingRevealBuffer,
  type StreamingRevealChunk,
} from '@tidehand/composer-kit';
import { createEffect, createSignal, onCleanup, untrack, type Accessor } from 'solid-js';
import { ensureTypingActivityListener, isComposerTypingRecently } from '../../ui/motion/typing-activity';

export interface DesktopStreamingRevealResult {
  text: Accessor<string>;
  trail: Accessor<StreamingRevealChunk[]>;
  revealing: Accessor<boolean>;
  draining: Accessor<boolean>;
}

const FADE_DURATION_MS = 220;
const FRAME_SLACK_MS = 2;
const MIN_PUBLISH_MS = 16;
const TYPING_PUBLISH_MS = 48;
const MAX_PUBLISH_MS = 120;
const COST_SMOOTHING = 0.3;
const FRAME_BUDGET_MS = 20;
const FIRST_TOKEN_PACE_MAX_CHARS = 240;
const EMPTY_TRAIL: StreamingRevealChunk[] = [];

type HiddenListener = () => void;
const hiddenListeners = new Set<HiddenListener>();
let sharedHiddenObserver: MutationObserver | undefined;
let sharedVisibilityAttached = false;

function notifyDocumentHidden(): void {
  if (!isDocumentHiddenNow()) return;
  for (const listener of [...hiddenListeners]) {
    try {
      listener();
    } catch {
      // Isolate subscriber failure
    }
  }
}

function subscribeDocumentHidden(listener: HiddenListener): () => void {
  if (typeof document === 'undefined') return () => {};
  hiddenListeners.add(listener);
  if (!sharedVisibilityAttached) {
    sharedVisibilityAttached = true;
    document.addEventListener('visibilitychange', notifyDocumentHidden);
    if (typeof MutationObserver === 'function' && document.documentElement) {
      sharedHiddenObserver = new MutationObserver(notifyDocumentHidden);
      sharedHiddenObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-app-hidden'],
      });
    }
  }
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    hiddenListeners.delete(listener);
    if (hiddenListeners.size === 0 && sharedVisibilityAttached) {
      sharedVisibilityAttached = false;
      document.removeEventListener('visibilitychange', notifyDocumentHidden);
      sharedHiddenObserver?.disconnect();
      sharedHiddenObserver = undefined;
    }
  };
}

function isReducedMotionActive(): boolean {
  if (typeof document !== 'undefined' && document.documentElement.dataset.motion === 'reduce') {
    return true;
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch {
      return false;
    }
  }
  return false;
}

function isDocumentHiddenNow(): boolean {
  if (typeof document === 'undefined') return false;
  return document.visibilityState === 'hidden' || document.documentElement.dataset.appHidden === 'true';
}

/**
 * SolidJS reactive smooth streaming reveal controller for Desktop Markdown content.
 * Smooths bursty local/remote token chunks into frame-paced output with a zero-latency
 * leading-edge beat, keeps historical messages instant, drains cleanly on settle (<=120ms),
 * and flushes immediately under Reduce Motion or hidden windows.
 */
export function createStreamingReveal(params: {
  text: Accessor<string>;
  streaming: Accessor<boolean>;
  fadeMs?: number;
  /** Opt-in raw-text reveal chunk trail tracking (disabled by default to avoid per-frame allocations & timers). */
  trackTrail?: boolean;
}): DesktopStreamingRevealResult {
  const fadeMs = params.fadeMs ?? FADE_DURATION_MS;
  const trackTrail = params.trackTrail === true;
  ensureTypingActivityListener();
  const initialText = untrack(() => params.text());
  const initialStreaming = untrack(() => params.streaming());

  const buffer = new StreamingRevealBuffer(initialText);
  let currentTrail: StreamingRevealChunk[] = EMPTY_TRAIL;
  let nextChunkId = 1;
  let currentPublishedText = initialText;
  let rafId: number | undefined;
  let pruneTimer: ReturnType<typeof setTimeout> | undefined;
  let hiddenUnsub: (() => void) | undefined;
  let drainUntil: number | null = null;
  let lastPublishAt = 0;
  let frameRequestedAt = 0;
  let frameDelayMs = 0;
  let wasStreaming = initialStreaming;

  // Fresh first-token mount: seed a leading reveal trail only when trail tracking is opted in.
  if (
    trackTrail &&
    initialStreaming &&
    initialText.length > 0 &&
    initialText.length <= FIRST_TOKEN_PACE_MAX_CHARS &&
    !isReducedMotionActive() &&
    !isDocumentHiddenNow()
  ) {
    const mountNow = performance.now();
    currentTrail = [{ id: nextChunkId++, length: initialText.length, revealedAt: mountNow }];
    lastPublishAt = mountNow;
  }

  const [revealedText, setRevealedText] = createSignal(currentPublishedText);
  const trailSignal = trackTrail ? createSignal<StreamingRevealChunk[]>(currentTrail) : undefined;
  const trail: Accessor<StreamingRevealChunk[]> = trailSignal ? trailSignal[0] : () => EMPTY_TRAIL;
  const [draining, setDraining] = createSignal(false);

  const commitText = (next: string) => {
    if (next === currentPublishedText) return;
    currentPublishedText = next;
    setRevealedText(next);
  };

  const commitTrail = (next: StreamingRevealChunk[]) => {
    if (!trailSignal) return;
    currentTrail = next;
    trailSignal[1](next);
  };

  const cancelFrame = () => {
    if (rafId !== undefined) {
      cancelAnimationFrame(rafId);
      rafId = undefined;
    }
  };

  const clearPruneTimer = () => {
    if (pruneTimer !== undefined) {
      clearTimeout(pruneTimer);
      pruneTimer = undefined;
    }
  };

  const releaseHiddenSubscription = () => {
    if (hiddenUnsub) {
      hiddenUnsub();
      hiddenUnsub = undefined;
    }
  };

  const onHiddenCheck = () => {
    if (isDocumentHiddenNow() && buffer.pending) {
      flushImmediately(untrack(params.text));
    }
  };

  const ensureHiddenSubscription = () => {
    if (!hiddenUnsub && typeof document !== 'undefined') {
      hiddenUnsub = subscribeDocumentHidden(onHiddenCheck);
    }
  };

  const scheduleTrailPrune = () => {
    if (!trackTrail) return;
    clearPruneTimer();
    if (currentTrail.length === 0) return;
    const now = performance.now();
    const oldest = currentTrail[0]!;
    const remaining = Math.max(16, fadeMs - (now - oldest.revealedAt) + 12);
    pruneTimer = setTimeout(() => {
      pruneTimer = undefined;
      const nowTick = performance.now();
      const next = pruneStreamingTrail(currentTrail, nowTick, fadeMs);
      commitTrail(next);
      if (next.length > 0) scheduleTrailPrune();
    }, remaining);
  };

  if (trackTrail && currentTrail.length > 0) {
    scheduleTrailPrune();
  }

  const flushImmediately = (source: string) => {
    cancelFrame();
    clearPruneTimer();
    releaseHiddenSubscription();
    drainUntil = null;
    buffer.reset(source);
    setDraining(false);
    if (trackTrail && currentTrail.length > 0) commitTrail(EMPTY_TRAIL);
    commitText(source);
  };

  const recordRevealDelta = (deltaLen: number, totalLen: number, now: number) => {
    if (!trackTrail || deltaLen <= 0) return;
    const allowWordTrail = totalLen <= STREAM_REVEAL_DEFAULTS.wordFadeDisableLength;
    if (allowWordTrail) {
      const pruned = pruneStreamingTrail(currentTrail, now, fadeMs);
      commitTrail([...pruned, { id: nextChunkId++, length: deltaLen, revealedAt: now }]);
      scheduleTrailPrune();
    } else if (currentTrail.length > 0) {
      commitTrail(EMPTY_TRAIL);
    }
  };

  const scheduleFrame = () => {
    if (rafId !== undefined) return;
    if (typeof requestAnimationFrame !== 'function' || isDocumentHiddenNow() || isReducedMotionActive()) {
      flushImmediately(untrack(params.text));
      return;
    }
    ensureHiddenSubscription();
    frameRequestedAt = performance.now();
    rafId = requestAnimationFrame(stepFrame);
  };

  const stepFrame = () => {
    rafId = undefined;
    const now = performance.now();
    const delay = now - frameRequestedAt;
    frameDelayMs += (delay - frameDelayMs) * COST_SMOOTHING;

    if (isReducedMotionActive() || isDocumentHiddenNow()) {
      flushImmediately(untrack(params.text));
      return;
    }

    const isDrainingNow = drainUntil !== null;
    const busyDelay = Math.max(0, frameDelayMs - FRAME_BUDGET_MS) * 3;
    const typingFloor = isComposerTypingRecently() ? TYPING_PUBLISH_MS : MIN_PUBLISH_MS;
    const minInterval = isDrainingNow ? 0 : Math.min(MAX_PUBLISH_MS, Math.max(typingFloor, busyDelay));
    if (lastPublishAt > 0 && now - lastPublishAt + FRAME_SLACK_MS < minInterval) {
      scheduleFrame();
      return;
    }

    const prevLen = buffer.shownLength;
    if (isDrainingNow) {
      const remainingMs = drainUntil! - now;
      if (remainingMs <= 16) {
        buffer.flush();
      } else {
        buffer.tick(now, remainingMs);
      }
    } else {
      buffer.tick(now);
    }

    const nextLen = buffer.shownLength;
    lastPublishAt = now;

    if (nextLen > prevLen) {
      recordRevealDelta(nextLen - prevLen, nextLen, now);
      commitText(buffer.text);
    }

    if (isDrainingNow && !buffer.pending) {
      drainUntil = null;
      setDraining(false);
    }

    if (buffer.pending) {
      scheduleFrame();
    } else {
      releaseHiddenSubscription();
    }
  };

  createEffect(
    () => ({ source: params.text(), streaming: params.streaming() }),
    ({ source, streaming }) => {
      const prevStreaming = wasStreaming;
      wasStreaming = streaming;

      if (isReducedMotionActive() || isDocumentHiddenNow() || typeof requestAnimationFrame !== 'function') {
        flushImmediately(source);
        return;
      }

      const now = performance.now();

      if (streaming) {
        drainUntil = null;
        setDraining(false);
        const currentShown = buffer.text;
        // If text was reset or replaced (e.g. pre-tool archive reset), snap cleanly.
        if (!source.startsWith(currentShown)) {
          flushImmediately(source);
          return;
        }
        // Large initial reconnect catch-up (>600 chars arriving while empty): snap existing prefix.
        if (currentShown.length === 0 && source.length > 600) {
          flushImmediately(source);
          return;
        }
        const wasIdle = !buffer.pending;
        buffer.update(source, now);
        if (buffer.pending) {
          if (wasIdle) {
            // Leading-edge beat: immediately reveal the first natural word/row on arrival
            // without stamping a future timestamp so 120Hz displays do not drop the next frame.
            const prevLen = buffer.shownLength;
            buffer.advanceLeadingBeat(now, 16);
            const nextLen = buffer.shownLength;
            lastPublishAt = now;
            if (nextLen > prevLen) {
              recordRevealDelta(nextLen - prevLen, nextLen, now);
              commitText(buffer.text);
            }
          }
          if (buffer.pending) {
            scheduleFrame();
          } else {
            releaseHiddenSubscription();
          }
        } else {
          releaseHiddenSubscription();
          commitText(source);
        }
        return;
      }

      // Transitioning from live streaming -> settled: crisp <=120ms end-drain if backlog remains.
      if (prevStreaming) {
        if (!source.startsWith(buffer.text)) {
          flushImmediately(source);
          return;
        }
        buffer.update(source, now);
        if (buffer.pending) {
          drainUntil = now + STREAM_REVEAL_DEFAULTS.endDrainMs;
          buffer.restartClock(now);
          setDraining(true);
          scheduleFrame();
          return;
        }
      }

      // Already draining a finished stream: keep draining until complete.
      if (drainUntil !== null && buffer.pending && source.startsWith(buffer.text)) {
        buffer.update(source, now);
        scheduleFrame();
        return;
      }

      flushImmediately(source);
    },
  );

  onCleanup(() => {
    cancelFrame();
    clearPruneTimer();
    releaseHiddenSubscription();
  });

  const revealing = () => params.streaming() || draining();

  return {
    text: revealedText,
    trail,
    revealing,
    draining,
  };
}
