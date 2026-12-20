import { useCallback, useState } from 'react';
import type { LayoutChangeEvent } from 'react-native';
import { useReliableWindowDimensions } from './ResponsiveLayout';

// iPad windows and presented modals can resize before Dimensions emits an update.
// Measure the outer host, never the content that is being resized.
export function useMeasuredViewport() {
  const window = useReliableWindowDimensions();
  const [bounds, setBounds] = useState<{ width: number; height: number }>();
  const onLayout = useCallback(
    ({
      nativeEvent: {
        layout: { width, height },
      },
    }: LayoutChangeEvent) => {
      if (width > 0 && height > 0)
        setBounds((prev) => (prev?.width === width && prev.height === height ? prev : { width, height }));
    },
    [],
  );
  return { viewport: bounds ?? window, onLayout };
}
