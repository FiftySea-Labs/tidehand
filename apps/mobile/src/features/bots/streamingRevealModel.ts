import { segmentRevealText, STREAM_REVEAL_DEFAULTS } from '@tidehand/composer-kit';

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
