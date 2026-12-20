import type React from 'react';
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import {
  Platform,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
  type ScaledSize,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { computeAdaptiveLayout, type AdaptiveLayoutMetrics } from '../theme/adaptiveLayout';
import {
  hasMeaningfulViewportDelta,
  isPositiveViewportSize,
  resolveReliableViewportSize,
  type ViewportSize,
} from '../theme/reliableViewport';

const RootViewportContext = createContext<ViewportSize | null>(null);
const PaneWidthContext = createContext<number | null>(null);

/**
 * Measures the full-bleed root app container via `onLayout` and shares reliable
 * viewport bounds with all descendant layout hooks:
 * - On iOS, prefers positive root `onLayout` bounds so iPad layouts never drop to
 *   compact phone mode if `RCTDeviceInfo` emits `{ width: 0, height: 0 }` across
 *   lock/unlock or UIScene transitions, while accurately tracking Split View,
 *   Slide Over, Stage Manager, and rotation.
 * - On Android, prefers positive `useWindowDimensions()` so `adjustResize` soft
 *   keyboard shrinking never corrupts modal keyboard avoidance or composer height
 *   caps, falling back to `onLayout` / last valid size only if `windowDims <= 0`.
 */
export function RootViewportProvider(props: { children: React.ReactNode }) {
  const windowDims = useWindowDimensions();
  const preferMeasuredRoot = Platform.OS === 'ios';
  const [measuredRoot, setMeasuredRoot] = useState<ViewportSize | null>(null);
  const [lastValid, setLastValid] = useState<ViewportSize | null>(() =>
    isPositiveViewportSize(windowDims) ? { width: windowDims.width, height: windowDims.height } : null,
  );

  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    if (!isPositiveViewportSize({ width, height })) return;
    const next: ViewportSize = { width, height };
    setMeasuredRoot((prev) => (hasMeaningfulViewportDelta(prev, next) ? next : prev));
    if (Platform.OS === 'ios') {
      setLastValid((prev) => (hasMeaningfulViewportDelta(prev, next) ? next : prev));
    }
  }, []);

  useEffect(() => {
    if (!isPositiveViewportSize(windowDims)) return;
    const next: ViewportSize = { width: windowDims.width, height: windowDims.height };
    setLastValid((prev) => (hasMeaningfulViewportDelta(prev, next) ? next : prev));
  }, [windowDims.height, windowDims.width]);

  const nextViewport = resolveReliableViewportSize({
    measuredRoot,
    windowDims,
    lastValid,
    preferMeasuredRoot,
  });

  // Stabilize Context reference on primitive scalars so transient `{0, 0}` emissions
  // that resolve to the same dimensions never trigger redundant full-tree re-renders.
  const resolved = useMemo<ViewportSize>(
    () => ({ width: nextViewport.width, height: nextViewport.height }),
    [nextViewport.height, nextViewport.width],
  );

  return (
    <View style={{ flex: 1 }} onLayout={handleLayout}>
      <RootViewportContext.Provider value={resolved}>{props.children}</RootViewportContext.Provider>
    </View>
  );
}

/**
 * Returns true when mounted inside `RootViewportProvider`.
 */
export function useHasRootViewportProvider(): boolean {
  return useContext(RootViewportContext) !== null;
}

/**
 * Drop-in resilient alternative to `useWindowDimensions()` backed by
 * `RootViewportProvider` that never collapses to `{ width: 0, height: 0 }`
 * during iOS lock/unlock or UIScene transitions.
 */
export function useReliableWindowDimensions(): ScaledSize {
  const windowDims = useWindowDimensions();
  const rootViewport = useContext(RootViewportContext);
  const [standaloneLastValid, setStandaloneLastValid] = useState<ViewportSize | null>(() =>
    isPositiveViewportSize(windowDims) ? { width: windowDims.width, height: windowDims.height } : null,
  );

  useEffect(() => {
    if (rootViewport !== null) return;
    if (!isPositiveViewportSize(windowDims)) return;
    const next: ViewportSize = { width: windowDims.width, height: windowDims.height };
    setStandaloneLastValid((prev) => (hasMeaningfulViewportDelta(prev, next) ? next : prev));
  }, [rootViewport, windowDims.height, windowDims.width]);

  const resolved = resolveReliableViewportSize({
    measuredRoot: rootViewport,
    windowDims,
    lastValid: standaloneLastValid,
    preferMeasuredRoot: true,
  });

  return useMemo(
    () => ({
      width: resolved.width,
      height: resolved.height,
      scale: windowDims.scale,
      fontScale: windowDims.fontScale,
    }),
    [resolved.height, resolved.width, windowDims.fontScale, windowDims.scale],
  );
}

/**
 * Provides an explicit container width for nested multi-pane layouts so descendant
 * screens measure their own column rather than the full OS window width.
 */
export function PaneWidthProvider(props: { width: number | null; children: React.ReactNode }) {
  return <PaneWidthContext.Provider value={props.width}>{props.children}</PaneWidthContext.Provider>;
}

/**
 * Returns the active pane width when inside a split container, falling back to
 * the reliable root window width on single-pane layouts.
 */
export function usePaneWidth(): number {
  const { width } = useReliableWindowDimensions();
  const paneWidth = useContext(PaneWidthContext);
  return paneWidth !== null && Number.isFinite(paneWidth) && paneWidth > 0 ? paneWidth : width;
}

export function useAdaptiveLayout(): AdaptiveLayoutMetrics {
  const { width: windowWidth, height: windowHeight } = useReliableWindowDimensions();
  const paneWidth = useContext(PaneWidthContext);
  const effectiveWidth = paneWidth !== null && Number.isFinite(paneWidth) && paneWidth > 0 ? paneWidth : windowWidth;
  return useMemo(() => computeAdaptiveLayout(effectiveWidth, windowHeight), [effectiveWidth, windowHeight]);
}

/**
 * Centers page content within a comfortable maximum reading width on tablets
 * while staying full-bleed on compact screens.
 */
export function AdaptiveContainer(props: {
  children: React.ReactNode;
  maxWidth?: number;
  style?: StyleProp<ViewStyle>;
}) {
  const layout = useAdaptiveLayout();
  const resolvedMaxWidth = props.maxWidth ?? (layout.isWide ? layout.maxContentWidth : undefined);
  return (
    <View
      style={[
        {
          width: '100%',
          maxWidth: resolvedMaxWidth,
          alignSelf: 'center',
        },
        props.style,
      ]}
    >
      {props.children}
    </View>
  );
}
