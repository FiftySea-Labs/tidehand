import { useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { createMobileStreamingRevealController, type MobileStreamingRevealState } from './streamingRevealModel';

export {
  colorWithZeroAlpha,
  computeMobileRevealWindow,
  createMobileStreamingRevealController,
  createMobileStreamRevealPool,
  resolveMobileInlineWordFadeEnabled,
  type MobileStreamingRevealState,
  type MobileStreamRevealSlot,
  type MobileStreamRevealWord,
} from './streamingRevealModel';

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
  const [state, setState] = useState<MobileStreamingRevealState>(() => ({
    text: sourceText,
    revealing: streaming,
    draining: false,
  }));

  const controllerRef = useRef<ReturnType<typeof createMobileStreamingRevealController> | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = createMobileStreamingRevealController({
      initialText: sourceText,
      initialStreaming: streaming,
      onChange: setState,
      isAppActive: () => !AppState.currentState || AppState.currentState === 'active',
    });
  }
  const prevStreamingRef = useRef(streaming);

  useEffect(() => {
    prevStreamingRef.current = streaming;
    controllerRef.current?.sync(sourceText, streaming, reduceMotion);
  }, [sourceText, streaming, reduceMotion]);

  // Flush immediately when app leaves foreground so returning never replays stale backlog.
  useEffect(() => {
    if (!streaming && !state.draining) return;
    const sub = AppState.addEventListener('change', (nextAppState) => {
      if (nextAppState !== 'active') {
        controllerRef.current?.handleAppBackground();
      }
    });
    return () => sub.remove();
  }, [streaming, state.draining]);

  useEffect(
    () => () => {
      controllerRef.current?.dispose();
    },
    [],
  );

  if (reduceMotion) {
    return { text: sourceText, revealing: streaming, draining: false };
  }
  if (!streaming && !prevStreamingRef.current && !state.draining && (state.text !== sourceText || state.revealing)) {
    return { text: sourceText, revealing: false, draining: false };
  }
  return state;
}
