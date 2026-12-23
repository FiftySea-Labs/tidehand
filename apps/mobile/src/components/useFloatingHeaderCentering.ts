import { useCallback, useMemo, useState } from 'react';
import type { LayoutChangeEvent } from 'react-native';
import {
  computeFloatingHeaderCenterShift,
  hasMeaningfulHeaderMetricDelta,
  type FloatingHeaderCenteringMetrics,
} from '../features/chat/floatingHeaderCentering';

const INITIAL_METRICS: FloatingHeaderCenteringMetrics = {
  headerWidth: 0,
  slotX: 0,
  slotWidth: 0,
  pillWidth: 0,
};

/**
 * Measures a floating chat header bar, its middle flex slot, and the title pill
 * to return a clamped `translateX` offset that aligns the pill with true screen/pane
 * center while preventing any overlap with asymmetric edge controls.
 */
export function useFloatingHeaderCentering() {
  const [metrics, setMetrics] = useState<FloatingHeaderCenteringMetrics>(INITIAL_METRICS);

  const onHeaderLayout = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = event.nativeEvent.layout.width;
    if (!Number.isFinite(nextWidth) || nextWidth <= 0) return;
    setMetrics((prev) =>
      hasMeaningfulHeaderMetricDelta(prev.headerWidth, nextWidth) ? { ...prev, headerWidth: nextWidth } : prev,
    );
  }, []);

  const onSlotLayout = useCallback((event: LayoutChangeEvent) => {
    const { x, width } = event.nativeEvent.layout;
    if (!Number.isFinite(x) || !Number.isFinite(width) || width <= 0) return;
    setMetrics((prev) =>
      hasMeaningfulHeaderMetricDelta(prev.slotX, x) || hasMeaningfulHeaderMetricDelta(prev.slotWidth, width)
        ? { ...prev, slotX: x, slotWidth: width }
        : prev,
    );
  }, []);

  const onPillLayout = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = event.nativeEvent.layout.width;
    if (!Number.isFinite(nextWidth) || nextWidth <= 0) return;
    setMetrics((prev) =>
      hasMeaningfulHeaderMetricDelta(prev.pillWidth, nextWidth) ? { ...prev, pillWidth: nextWidth } : prev,
    );
  }, []);

  const shiftX = useMemo(() => computeFloatingHeaderCenterShift(metrics), [metrics]);

  return {
    shiftX,
    onHeaderLayout,
    onSlotLayout,
    onPillLayout,
  };
}
