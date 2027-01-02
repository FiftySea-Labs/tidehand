import * as Haptics from 'expo-haptics';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
 * strict horizontal axis locking (`activeOffsetX` / `failOffsetY`), zero-jank
 * UI-thread preview guide line during drag (committing React layout + MMKV once on
 * release), double-tap reset to `defaultValue`, optional snap-to-collapse, and
 * VoiceOver `adjustable` actions.
 */
export function ProjectPaneResizer(props: ProjectPaneResizerProps) {
  const { theme } = props;
  const c = theme.colors;
  const [hovered, setHovered] = useState(false);

  const activeSV = useSharedValue(0);
  const previewDeltaSV = useSharedValue(0);
  const baseValSV = useSharedValue(props.value);
  const minSV = useSharedValue(Math.min(props.min, props.max));
  const maxSV = useSharedValue(Math.max(props.min, props.max));
  const isLeftSV = useSharedValue(props.side === 'left' ? 1 : 0);
  const snapCollapseSV = useSharedValue(
    props.side === 'left' && typeof props.snapCollapseThreshold === 'number' ? props.snapCollapseThreshold : -1,
  );

  useEffect(() => {
    baseValSV.value = props.value;
    minSV.value = Math.min(props.min, props.max);
    maxSV.value = Math.max(props.min, props.max);
    isLeftSV.value = props.side === 'left' ? 1 : 0;
    snapCollapseSV.value =
      props.side === 'left' && typeof props.snapCollapseThreshold === 'number' ? props.snapCollapseThreshold : -1;
  }, [
    baseValSV,
    isLeftSV,
    maxSV,
    minSV,
    props.max,
    props.min,
    props.side,
    props.snapCollapseThreshold,
    props.value,
    snapCollapseSV,
  ]);

  const latestRef = useRef(props);
  latestRef.current = props;

  const clampValue = useCallback((raw: number) => {
    const p = latestRef.current;
    const lo = Math.min(p.min, p.max);
    const hi = Math.max(p.min, p.max);
    return Math.round(Math.max(lo, Math.min(hi, raw)));
  }, []);

  const notifyDragStart = useCallback(() => {
    void Haptics.selectionAsync().catch(() => {
      // Haptics unavailable on simulator or unsupported device.
    });
  }, []);

  const commitDragEnd = useCallback(
    (dx: number) => {
      const p = latestRef.current;
      const rawNext = p.side === 'left' ? p.value + dx : p.value - dx;
      if (
        p.side === 'left' &&
        typeof p.snapCollapseThreshold === 'number' &&
        rawNext < p.snapCollapseThreshold &&
        p.onSnapCollapse
      ) {
        p.onSnapCollapse();
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {
          // Ignore haptics errors.
        });
        return;
      }
      const finalWidth = clampValue(rawNext);
      if (finalWidth !== p.value) {
        p.onResize(finalWidth);
      }
      p.onResizeEnd?.(finalWidth);
    },
    [clampValue],
  );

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
        previewDeltaSV.value = 0;
        runOnJS(notifyDragStart)();
      })
      .onUpdate((e) => {
        'worklet';
        const base = baseValSV.value;
        const raw = isLeftSV.value > 0 ? base + e.translationX : base - e.translationX;
        if (snapCollapseSV.value > 0 && raw < snapCollapseSV.value) {
          previewDeltaSV.value = snapCollapseSV.value - base;
          return;
        }
        const clamped = Math.max(minSV.value, Math.min(maxSV.value, raw));
        previewDeltaSV.value = isLeftSV.value > 0 ? clamped - base : base - clamped;
      })
      .onEnd((e) => {
        'worklet';
        activeSV.value = 0;
        previewDeltaSV.value = 0;
        runOnJS(commitDragEnd)(e.translationX);
      })
      .onFinalize(() => {
        'worklet';
        activeSV.value = 0;
        previewDeltaSV.value = 0;
      });

    const doubleTap = Gesture.Tap()
      .numberOfTaps(2)
      .maxDuration(260)
      .onEnd((_, success) => {
        'worklet';
        if (success) runOnJS(handleDoubleTap)();
      });

    return Gesture.Race(doubleTap, pan);
  }, [
    activeSV,
    baseValSV,
    commitDragEnd,
    handleDoubleTap,
    isLeftSV,
    maxSV,
    minSV,
    notifyDragStart,
    previewDeltaSV,
    snapCollapseSV,
  ]);

  const guideAnimStyle = useAnimatedStyle(() => ({
    opacity: activeSV.value > 0 ? 1 : 0,
    transform: [{ translateX: previewDeltaSV.value }],
  }));

  const pillAnimStyle = useAnimatedStyle(() => ({
    opacity: activeSV.value > 0 ? 1 : 0,
    transform: [{ translateX: previewDeltaSV.value }, { scaleY: activeSV.value > 0 ? 1 : 0.8 }],
  }));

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
              backgroundColor: hovered ? c.accent : c.border,
              width: hovered ? 2 : StyleSheet.hairlineWidth,
            },
          ]}
        />
        <Animated.View
          pointerEvents="none"
          style={[
            styles.previewGuide,
            {
              backgroundColor: c.accent,
            },
            guideAnimStyle,
          ]}
        />
        <Animated.View
          pointerEvents="none"
          style={[
            styles.handlePill,
            {
              backgroundColor: c.accent,
            },
            pillAnimStyle,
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
    zIndex: 25,
  },
  hairline: {
    position: 'absolute',
    top: 0,
    bottom: 0,
  },
  previewGuide: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    width: 2,
  },
  handlePill: {
    width: 4,
    height: 36,
    borderRadius: 999,
  },
});
