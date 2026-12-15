import { useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { STREAM_REVEAL_DEFAULTS, StreamingRevealBuffer } from '@tidehand/composer-kit';

export {
  computeMobileRevealWindow,
  createMobileStreamRevealPool,
  resolveMobileInlineWordFadeEnabled,
  type MobileStreamRevealSlot,
  type MobileStreamRevealWord,
} from './streamingRevealModel';

const MOBILE_PACE_INTERVAL_MS = 33;
const FIRST_TOKEN_PACE_MAX_CHARS = 240;
const RECONNECT_SNAP_THRESHOLD = 600;

export interface MobileStreamingRevealState {
  text: string;
  revealing: boolean;
  draining: boolean;
}

/**
 * Leaf-scoped smooth streaming pacer for Mobile assistant rows.
 * Zero-cost passthrough for historical messages; paces live bursts at 30Hz (~33ms),
 * drains cleanly on settle (<=120ms), and flushes immediately on AppState background
 * or Reduce Motion.
 */
export function useStreamingReveal(
  sourceText: string,
  streaming: boolean,
  options?: { reduceMotion?: boolean },
): MobileStreamingRevealState {
  const reduceMotion = Boolean(options?.reduceMotion);
  const bufferRef = useRef<StreamingRevealBuffer | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const drainUntilRef = useRef<number | null>(null);
  const wasStreamingRef = useRef(streaming);

  const [state, setState] = useState<MobileStreamingRevealState>(() => ({
    text: sourceText,
    revealing: streaming,
    draining: false,
  }));

  useEffect(() => {
    const clearTimer = () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    const flushToSource = (nextStreaming: boolean) => {
      clearTimer();
      drainUntilRef.current = null;
      bufferRef.current?.reset(sourceText);
      setState((prev) =>
        prev.text === sourceText && prev.revealing === nextStreaming && !prev.draining
          ? prev
          : { text: sourceText, revealing: nextStreaming, draining: false },
      );
    };

    const prevStreaming = wasStreamingRef.current;
    wasStreamingRef.current = streaming;

    // Historical or reduced-motion rows: zero timer overhead, direct passthrough.
    if (reduceMotion || (!streaming && !prevStreaming && drainUntilRef.current === null)) {
      if (bufferRef.current) {
        bufferRef.current.reset(sourceText);
      }
      setState((prev) =>
        prev.text === sourceText && prev.revealing === streaming && !prev.draining
          ? prev
          : { text: sourceText, revealing: streaming, draining: false },
      );
      return;
    }

    if (AppState.currentState && AppState.currentState !== 'active') {
      flushToSource(streaming);
      return;
    }

    if (!bufferRef.current) {
      const initialShown =
        streaming && sourceText.length > 0 && sourceText.length <= FIRST_TOKEN_PACE_MAX_CHARS ? '' : sourceText;
      bufferRef.current = new StreamingRevealBuffer(initialShown);
    }
    const buf = bufferRef.current;
    const now = Date.now();

    const stepTick = () => {
      timerRef.current = null;
      const tickNow = Date.now();
      if (AppState.currentState && AppState.currentState !== 'active') {
        buf.flush();
        drainUntilRef.current = null;
        setState({ text: buf.text, revealing: false, draining: false });
        return;
      }
      const isDraining = drainUntilRef.current !== null;
      if (isDraining) {
        const remaining = drainUntilRef.current! - tickNow;
        if (remaining <= 16) buf.flush();
        else buf.tick(tickNow, remaining);
      } else {
        buf.tick(tickNow);
      }
      const stillPending = buf.pending;
      const doneDraining = isDraining && !stillPending;
      if (doneDraining) {
        drainUntilRef.current = null;
      }
      const nextText = buf.text;
      const nextDraining = isDraining && stillPending;
      const nextRevealing = streaming || nextDraining;
      setState((prev) =>
        prev.text === nextText && prev.revealing === nextRevealing && prev.draining === nextDraining
          ? prev
          : { text: nextText, revealing: nextRevealing, draining: nextDraining },
      );
      if (stillPending) {
        timerRef.current = setTimeout(stepTick, MOBILE_PACE_INTERVAL_MS);
      }
    };

    const scheduleTick = () => {
      if (timerRef.current === null) {
        timerRef.current = setTimeout(stepTick, MOBILE_PACE_INTERVAL_MS);
      }
    };

    if (streaming) {
      drainUntilRef.current = null;
      if (!sourceText.startsWith(buf.text) || (buf.shownLength === 0 && sourceText.length > RECONNECT_SNAP_THRESHOLD)) {
        flushToSource(true);
        return;
      }
      const wasIdle = !buf.pending;
      buf.update(sourceText, now);
      if (buf.pending) {
        if (wasIdle) {
          buf.tick(now + MOBILE_PACE_INTERVAL_MS);
          const nextText = buf.text;
          setState((prev) =>
            prev.text === nextText && prev.revealing && !prev.draining
              ? prev
              : { text: nextText, revealing: true, draining: false },
          );
        }
        if (buf.pending) scheduleTick();
      } else {
        setState((prev) =>
          prev.text === sourceText && prev.revealing && !prev.draining
            ? prev
            : { text: sourceText, revealing: true, draining: false },
        );
      }
      return;
    }

    // Streaming -> settled transition: crisp <=120ms end-drain if backlog remains.
    if (prevStreaming && sourceText.startsWith(buf.text)) {
      buf.update(sourceText, now);
      if (buf.pending) {
        drainUntilRef.current = now + STREAM_REVEAL_DEFAULTS.endDrainMs;
        buf.restartClock(now);
        setState({ text: buf.text, revealing: true, draining: true });
        scheduleTick();
        return;
      }
    }

    if (drainUntilRef.current !== null && buf.pending && sourceText.startsWith(buf.text)) {
      buf.update(sourceText, now);
      scheduleTick();
      return;
    }

    flushToSource(false);
  }, [sourceText, streaming, reduceMotion]);

  // Flush immediately when app leaves foreground so returning never replays stale backlog.
  useEffect(() => {
    if (!streaming && drainUntilRef.current === null) return;
    const sub = AppState.addEventListener('change', (nextAppState) => {
      if (nextAppState !== 'active' && bufferRef.current?.pending) {
        if (timerRef.current !== null) {
          clearTimeout(timerRef.current);
          timerRef.current = null;
        }
        drainUntilRef.current = null;
        bufferRef.current.flush();
        setState({ text: bufferRef.current.text, revealing: streaming, draining: false });
      }
    });
    return () => sub.remove();
  }, [streaming]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    },
    [],
  );

  if (reduceMotion || (!streaming && !state.draining && state.text !== sourceText)) {
    return { text: sourceText, revealing: streaming, draining: false };
  }
  return state;
}
