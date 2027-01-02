import * as Haptics from 'expo-haptics';
import { useCallback, useMemo, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, { runOnJS, useAnimatedStyle, useSharedValue } from 'react-native-reanimated';
import type { MobileTheme } from '../../../theme/tokens';

const HIT_BAND_WIDTH = 28;
const ACTIVE_OFFSET_X = 8;
const FAIL_OFFSET_Y = 10;
const ACCESSIBILITY_STEP = 24;

export interface ProjectPaneResizerProps {
  theme: MobileTheme;
  /** Current width (or primary-pane pixel width for ratio splits). */
  value: number;
  defaultValue: number;
  min: number;
  max: number;
  /** `'left'` grows when dragging right (`+dx`); `'right'` grows when dragging left (`-dx`). */
  side: 'left' | 'right';
  /** Optional collapse threshold when dragging `'left'` rail past `< snapCollapseThreshold`. */
  snapCollapseThreshold?: number;
  accessibilityLabel: string;
  testID?: string;
  onResize: (nextWidth: number) => void;
  onResizeEnd?: (finalWidth: number) => void;
  onSnapCollapse?: () => void;
  onReset?: () => void;
}

/**
 * UI-thread 120Hz draggable split divider with a 28pt invisible touch band,
 * strict horizontal axis locking (`activeOffsetX` / `failOffsetY`), double-tap
 * reset to `defaultValue`, optional snap-to-collapse, and VoiceOver `adjustable` actions.
 */
export function ProjectPaneResizer(props: ProjectPaneResizerProps) {
  const { theme } = props;
  const c = theme.colors;
  const [dragging, setDragging] = useState(false);
  const [hovered, setHovered] = useState(false);
  const activeSV = useSharedValue(0);

  const latestRef = useRef(props);
  latestRef.current = props;
  const startWidthRef = useRef(props.value);
  const lastReportedRef = useRef(props.value);
  const collapsedDuringDragRef = useRef(false);

  const clampValue = useCallback((raw: number) => {
    const p = latestRef.current;
    const lo = Math.min(p.min, p.max);
    const hi = Math.max(p.min, p.max);
    return Math.round(Math.max(lo, Math.min(hi, raw)));
  }, []);

  const handleDragStart = useCallback(() => {
    startWidthRef.current = latestRef.current.value;
    lastReportedRef.current = latestRef.current.value;
    collapsedDuringDragRef.current = false;
    setDragging(true);
    void Haptics.selectionAsync().catch(() => {
      // Haptics unavailable on simulator or unsupported device.
    });
  }, []);

  const handleDragMove = useCallback(
    (dx: number) => {
      if (collapsedDuringDragRef.current) return;
      const p = latestRef.current;
      const rawNext = p.side === 'left' ? startWidthRef.current + dx : startWidthRef.current - dx;
      if (
        p.side === 'left' &&
        typeof p.snapCollapseThreshold === 'number' &&
        rawNext < p.snapCollapseThreshold &&
        p.onSnapCollapse
      ) {
        collapsedDuringDragRef.current = true;
        p.onSnapCollapse();
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {
          // Ignore haptics errors.
        });
        return;
      }
      const next = clampValue(rawNext);
      if (next !== lastReportedRef.current) {
        lastReportedRef.current = next;
        p.onResize(next);
      }
    },
    [clampValue],
  );

  const handleDragEnd = useCallback(
    (dx: number) => {
      setDragging(false);
      if (collapsedDuringDragRef.current) {
        collapsedDuringDragRef.current = false;
        return;
      }
      const p = latestRef.current;
      const rawNext = p.side === 'left' ? startWidthRef.current + dx : startWidthRef.current - dx;
      const finalWidth = clampValue(rawNext);
      if (finalWidth !== lastReportedRef.current) {
        p.onResize(finalWidth);
      }
      p.onResizeEnd?.(finalWidth);
    },
    [clampValue],
  );

  const handleDragCancel = useCallback(() => {
    setDragging(false);
    collapsedDuringDragRef.current = false;
  }, []);

  const handleDoubleTap = useCallback(() => {
    const p = latestRef.current;
    if (p.onReset) {
      p.onReset();
    } else {
      const target = clampValue(p.defaultValue);
      p.onResize(target);
      p.onResizeEnd?.(target);
    }
    void Haptics.selectionAsync().catch(() => {
      // Ignore haptics errors.
    });
  }, [clampValue]);

  const composedGesture = useMemo(() => {
    const pan = Gesture.Pan()
      .activeOffsetX([-ACTIVE_OFFSET_X, ACTIVE_OFFSET_X])
      .failOffsetY([-FAIL_OFFSET_Y, FAIL_OFFSET_Y])
      .onStart(() => {
        'worklet';
        activeSV.value = 1;
        runOnJS(handleDragStart)();
      })
      .onUpdate((e) => {
        'worklet';
        runOnJS(handleDragMove)(e.translationX);
      })
      .onEnd((e) => {
        'worklet';
        activeSV.value = 0;
        runOnJS(handleDragEnd)(e.translationX);
      })
      .onFinalize((_, success) => {
        'worklet';
        activeSV.value = 0;
        if (!success) runOnJS(handleDragCancel)();
      });

    const doubleTap = Gesture.Tap()
      .numberOfTaps(2)
      .maxDuration(260)
      .onEnd((_, success) => {
        'worklet';
        if (success) runOnJS(handleDoubleTap)();
      });

    return Gesture.Race(doubleTap, pan);
  }, [activeSV, handleDoubleTap, handleDragCancel, handleDragEnd, handleDragMove, handleDragStart]);

  const pillAnimStyle = useAnimatedStyle(() => ({
    opacity: activeSV.value > 0 ? 1 : 0,
    transform: [{ scaleY: activeSV.value > 0 ? 1 : 0.8 }],
  }));

  const showHighlight = dragging || hovered;

  return (
    <GestureDetector gesture={composedGesture}>
      <View
        testID={props.testID}
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel={props.accessibilityLabel}
        accessibilityValue={{
          min: Math.min(props.min, props.max),
          max: Math.max(props.min, props.max),
          now: props.value,
          text: `${props.value} pt`,
        }}
        accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
        onAccessibilityAction={({ nativeEvent }) => {
          const dir = nativeEvent.actionName === 'increment' ? 1 : nativeEvent.actionName === 'decrement' ? -1 : 0;
          if (!dir) return;
          const next = clampValue(props.value + dir * ACCESSIBILITY_STEP);
          props.onResize(next);
          props.onResizeEnd?.(next);
        }}
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
        style={styles.hitBand}
      >
        <View
          pointerEvents="none"
          style={[
            styles.hairline,
            {
              backgroundColor: showHighlight ? c.accent : c.border,
              width: showHighlight ? 2 : StyleSheet.hairlineWidth,
            },
          ]}
        />
        <Animated.View
          pointerEvents="none"
          style={[
            styles.handlePill,
            {
              backgroundColor: c.accent,
            },
            hovered && !dragging ? { opacity: 0.72 } : pillAnimStyle,
          ]}
        />
      </View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  hitBand: {
    width: HIT_BAND_WIDTH,
    marginHorizontal: -(HIT_BAND_WIDTH / 2),
    alignSelf: 'stretch',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 30,
  },
  hairline: {
    height: '100%',
  },
  handlePill: {
    position: 'absolute',
    width: 5,
    height: 36,
    borderRadius: 999,
  },
});
