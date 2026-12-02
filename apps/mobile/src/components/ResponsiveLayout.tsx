import React, { createContext, useContext, useMemo } from 'react';
import { useWindowDimensions, View, type StyleProp, type ViewStyle } from 'react-native';
import { computeAdaptiveLayout, type AdaptiveLayoutMetrics } from '../theme/adaptiveLayout';

const PaneWidthContext = createContext<number | null>(null);

/**
 * Provides an explicit container width for nested multi-pane layouts so descendant
 * screens measure their own column rather than the full OS window width.
 */
export function PaneWidthProvider(props: { width: number | null; children: React.ReactNode }) {
  return <PaneWidthContext.Provider value={props.width}>{props.children}</PaneWidthContext.Provider>;
}

/**
 * Returns the active pane width when inside a split container, falling back to
 * the current window width on single-pane layouts.
 */
export function usePaneWidth(): number {
  const { width } = useWindowDimensions();
  const paneWidth = useContext(PaneWidthContext);
  return paneWidth !== null && Number.isFinite(paneWidth) && paneWidth > 0 ? paneWidth : width;
}

export function useAdaptiveLayout(): AdaptiveLayoutMetrics {
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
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
