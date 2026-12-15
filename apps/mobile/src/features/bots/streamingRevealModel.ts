import { segmentRevealText, STREAM_REVEAL_DEFAULTS, StreamingRevealBuffer } from '@tidehand/composer-kit';
export { colorWithZeroAlpha } from '../../theme/tokens';

export interface MobileStreamingRevealState {
  text: string;
  revealing: boolean;
  draining: boolean;
}

const MOBILE_PACE_INTERVAL_MS = 33;
const FIRST_TOKEN_PACE_MAX_CHARS = 240;
const RECONNECT_SNAP_THRESHOLD = 600;

/**
 * Pure controller backing `useStreamingReveal`. Holds live `streaming` state internally
 * so scheduled drain ticks never read stale React render closures after settle.
 */
export function createMobileStreamingRevealController(options: {
  initialText: string;
  initialStreaming: boolean;
  onChange: (next: MobileStreamingRevealState) => void;
  now?: () => number;
  isAppActive?: () => boolean;
  schedule?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  cancel?: (id: ReturnType<typeof setTimeout>) => void;
}) {
  const nowFn = options.now ?? (() => Date.now());
  const isAppActive = options.isAppActive ?? (() => true);
  const scheduleFn = options.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  const cancelFn = options.cancel ?? ((id) => clearTimeout(id));

  let buffer: StreamingRevealBuffer | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let drainUntil: number | null = null;
  let currentStreaming = options.initialStreaming;
  let wasStreaming = options.initialStreaming;
  let currentSource = options.initialText;
  let state: MobileStreamingRevealState = {
    text: options.initialText,
    revealing: options.initialStreaming,
    draining: false,
  };

  const emit = (next: MobileStreamingRevealState) => {
    if (next.text === state.text && next.revealing === state.revealing && next.draining === state.draining) {
      return;
    }
    state = next;
    options.onChange(next);
  };

  const clearTimer = () => {
    if (timer !== null) {
      cancelFn(timer);
      timer = null;
    }
  };

  const flushToSource = (sourceText: string, nextStreaming: boolean) => {
    clearTimer();
    drainUntil = null;
    buffer?.reset(sourceText);
    emit({ text: sourceText, revealing: nextStreaming, draining: false });
  };

  const stepTick = () => {
    timer = null;
    if (!buffer) return;
    const tickNow = nowFn();
    if (!isAppActive()) {
      buffer.flush();
      drainUntil = null;
      emit({ text: buffer.text, revealing: currentStreaming, draining: false });
      return;
    }
    const isDraining = drainUntil !== null;
    if (isDraining) {
      const remaining = drainUntil! - tickNow;
      if (remaining <= 16) buffer.flush();
      else buffer.tick(tickNow, remaining);
    } else {
      buffer.tick(tickNow);
    }
    const stillPending = buffer.pending;
    if (isDraining && !stillPending) {
      drainUntil = null;
    }
    const nextDraining = isDraining && stillPending;
    const nextRevealing = currentStreaming || nextDraining;
    emit({ text: buffer.text, revealing: nextRevealing, draining: nextDraining });
    if (stillPending) {
      timer = scheduleFn(stepTick, MOBILE_PACE_INTERVAL_MS);
    }
  };

  const scheduleTick = () => {
    if (timer === null) {
      timer = scheduleFn(stepTick, MOBILE_PACE_INTERVAL_MS);
    }
  };

  return {
    getState(): MobileStreamingRevealState {
      return state;
    },
    isActive(): boolean {
      return currentStreaming || drainUntil !== null;
    },
    sync(sourceText: string, streaming: boolean, reduceMotion: boolean): void {
      const prevStreaming = wasStreaming;
      wasStreaming = streaming;
      currentStreaming = streaming;
      currentSource = sourceText;

      if (reduceMotion || (!streaming && !prevStreaming && drainUntil === null)) {
        clearTimer();
        buffer?.reset(sourceText);
        emit({ text: sourceText, revealing: streaming, draining: false });
        return;
      }

      if (!isAppActive()) {
        flushToSource(sourceText, streaming);
        return;
      }

      if (!buffer) {
        const initialShown =
          streaming && sourceText.length > 0 && sourceText.length <= FIRST_TOKEN_PACE_MAX_CHARS ? '' : sourceText;
        buffer = new StreamingRevealBuffer(initialShown);
      }
      const now = nowFn();

      if (streaming) {
        drainUntil = null;
        if (
          !sourceText.startsWith(buffer.text) ||
          (buffer.shownLength === 0 && sourceText.length > RECONNECT_SNAP_THRESHOLD)
        ) {
          flushToSource(sourceText, true);
          return;
        }
        const wasIdle = !buffer.pending;
        buffer.update(sourceText, now);
        if (buffer.pending) {
          if (wasIdle) {
            buffer.advanceLeadingBeat(now, MOBILE_PACE_INTERVAL_MS);
            emit({ text: buffer.text, revealing: true, draining: false });
          }
          if (buffer.pending) scheduleTick();
        } else {
          emit({ text: sourceText, revealing: true, draining: false });
        }
        return;
      }

      // Streaming -> settled transition: crisp <=120ms end-drain if backlog remains.
      if (prevStreaming && sourceText.startsWith(buffer.text)) {
        buffer.update(sourceText, now);
        if (buffer.pending) {
          drainUntil = now + STREAM_REVEAL_DEFAULTS.endDrainMs;
          buffer.restartClock(now);
          emit({ text: buffer.text, revealing: true, draining: true });
          scheduleTick();
          return;
        }
      }

      if (drainUntil !== null && buffer.pending && sourceText.startsWith(buffer.text)) {
        buffer.update(sourceText, now);
        scheduleTick();
        return;
      }

      flushToSource(sourceText, false);
    },
    handleAppBackground(): void {
      if (buffer?.pending) {
        clearTimer();
        drainUntil = null;
        buffer.flush();
        emit({ text: buffer.text, revealing: currentStreaming, draining: false });
      } else if (drainUntil !== null) {
        clearTimer();
        drainUntil = null;
        emit({ text: currentSource, revealing: currentStreaming, draining: false });
      }
    },
    dispose(): void {
      clearTimer();
    },
  };
}

export interface MobileStreamRevealSlot {
  start: (done: () => void) => void;
  skip: () => void;
}

export interface MobileStreamRevealWord {
  start: number;
  end: number;
  text: string;
}

/**
 * Pure platform gate for inline word-level fade animations on Mobile.
 * Enabled strictly on iOS with Reduce Motion off, below ultra-long thresholds,
 * and under concurrent multi-BOT group caps; Android stays on GPU-composited
 * block-level `Animated.View` fades to prevent Fabric nested-Text layout thrash.
 */
export function resolveMobileInlineWordFadeEnabled(params: {
  platformOS: string;
  reduceMotion: boolean;
  concurrentStreams?: number;
  textLength?: number;
}): boolean {
  if (params.platformOS !== 'ios') return false;
  if (params.reduceMotion) return false;
  if ((params.concurrentStreams ?? 1) >= 3) return false;
  if ((params.textLength ?? 0) > STREAM_REVEAL_DEFAULTS.wordFadeDisableLength) return false;
  return true;
}

/**
 * Bounded reveal concurrency pool for iOS inline tail words (`maxActive <= 16`)
 * so rapid bursts gracefully skip older fades instead of saturating the UI thread.
 */
export function createMobileStreamRevealPool(limit = 4, maxActive = 16, stepIntervalMs = 28) {
  const waiting = new Set<MobileStreamRevealSlot>();
  const active = new Set<MobileStreamRevealSlot>();
  let timer: ReturnType<typeof setTimeout> | null = null;

  const schedule = () => {
    if (timer !== null || waiting.size === 0) return;
    timer = setTimeout(() => {
      timer = null;
      const count = Math.min(maxActive, Math.max(1, Math.ceil(waiting.size / 4)));
      const room = count > 1 ? Math.min(maxActive, Math.max(limit, count * 4)) : limit;
      const overflow = Math.max(0, active.size + count - room);
      if (overflow > 0) {
        let skipped = 0;
        for (const oldest of active) {
          if (skipped >= overflow) break;
          active.delete(oldest);
          oldest.skip();
          skipped += 1;
        }
      }
      let started = 0;
      for (const item of waiting) {
        if (started >= count) break;
        waiting.delete(item);
        active.add(item);
        started += 1;
        item.start(() => {
          active.delete(item);
          schedule();
        });
      }
      schedule();
    }, stepIntervalMs);
  };

  return {
    add(item: MobileStreamRevealSlot): () => void {
      waiting.add(item);
      schedule();
      return () => {
        waiting.delete(item);
        active.delete(item);
        schedule();
      };
    },
    clear(): void {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      for (const item of [...waiting, ...active]) {
        item.skip();
      }
      waiting.clear();
      active.clear();
    },
  };
}

/**
 * Splits a live text run into a settled plain `prefix` and a capped list of newly
 * appended word/CJK segments for iOS inline opacity reveal.
 */
export function computeMobileRevealWindow(
  body: string,
  baseline: string,
  enabled: boolean,
  windowCap = 36,
): { prefix: string; words: MobileStreamRevealWord[] } {
  if (!enabled || !body || !body.startsWith(baseline) || body.length === baseline.length) {
    return { prefix: body, words: [] };
  }
  const suffix = body.slice(baseline.length);
  const parts = segmentRevealText(suffix);
  const words: MobileStreamRevealWord[] = [];
  let cursor = baseline.length;
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i]!;
    if (!seg) continue;
    words.push({ start: cursor, end: cursor + seg.length, text: seg });
    cursor += seg.length;
  }
  const bounded = words.length > windowCap ? words.slice(words.length - windowCap) : words;
  const prefixEnd = bounded[0]?.start ?? body.length;
  return {
    prefix: body.slice(0, prefixEnd),
    words: bounded,
  };
}
