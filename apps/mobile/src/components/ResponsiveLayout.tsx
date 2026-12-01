import React from 'react';
import { useWindowDimensions, View, type ViewStyle } from 'react-native';
import { computeAdaptiveLayout, type AdaptiveLayoutMetrics } from '../theme/adaptiveLayout';

export function useAdaptiveLayout(): AdaptiveLayoutMetrics {
  const { width } = useWindowDimensions();
  return computeAdaptiveLayout(width);
}

/**
 * Centers page content within a comfortable maximum reading width on iPad /
 * landscape tablets while staying full-bleed on phones (P2-3).
 */
export function AdaptiveContainer(props: { children: React.ReactNode; style?: ViewStyle }) {
  const layout = useAdaptiveLayout();
  return (
    <View
      style={[
        {
          width: '100%',
          maxWidth: layout.isWide ? layout.maxContentWidth : undefined,
          alignSelf: 'center',
        },
        props.style,
      ]}
    >
      {props.children}
    </View>
  );
}
