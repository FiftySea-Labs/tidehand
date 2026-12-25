import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Platform, Text, View, type TextStyle } from 'react-native';
import { resolveInlineAttachmentTranslateY } from '../../features/bots/inlineTextLayout';
import Animated, {
  cancelAnimation,
  interpolateColor,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated';
import {
  colorWithZeroAlpha,
  computeMobileRevealWindow,
  createMobileStreamRevealPool,
  type MobileStreamRevealSlot,
} from '../../features/bots/useStreamingReveal';
import { MOBILE_EASE_IN, MOBILE_EASE_OUT, MOBILE_MOTION } from '../../theme/motion';
import { useMobileTheme } from '../../theme/ThemeProvider';

const StreamRevealPoolContext = createContext<ReturnType<typeof createMobileStreamRevealPool> | null>(null);

/**
 * Always-mounted lazy reveal pool provider so `RichMessageContent` never toggles its
 * root element type between `<StreamRevealProvider>` and `<View>` across streaming settle,
 * length thresholds, or concurrent stream caps. Allocates zero timers/sets unless `add()` is called.
 */
export function StreamRevealProvider(props: { children: React.ReactNode }) {
  const poolRef = useRef<ReturnType<typeof createMobileStreamRevealPool> | null>(null);
  const [lazyPool] = useState(() => ({
    add(item: MobileStreamRevealSlot): () => void {
      if (!poolRef.current) {
        poolRef.current = createMobileStreamRevealPool(4, 16, 28);
      }
      return poolRef.current.add(item);
    },
    clear(): void {
      poolRef.current?.clear();
    },
  }));
  useEffect(() => () => poolRef.current?.clear(), []);
  return <StreamRevealPoolContext.Provider value={lazyPool}>{props.children}</StreamRevealPoolContext.Provider>;
}

/**
 * UI-thread GPU-composited opacity fade (`0 -> 1`) for newly appearing Markdown blocks
 * during live streaming. Locks its root element type on mount so historical blocks keep
 * zero wrapper overhead while live-added blocks never unmount/remount on streaming settle.
 */
export const StreamingBlockFade = React.memo(function StreamingBlockFade(props: {
  animate: boolean;
  translateY?: number;
  children: React.ReactNode;
}) {
  const { theme } = useMobileTheme();
  // Lock root element type on mount to preserve zero-remount settle semantics (never swap Animated.View <-> Fragment).
  const [useAnimatedWrapper] = useState(() => Boolean(props.animate && !theme.reduceMotion));
  const initialOffset = useAnimatedWrapper ? (props.translateY ?? 0) : 0;
  const opacity = useSharedValue(useAnimatedWrapper ? 0 : 1);
  const offset = useSharedValue(initialOffset);

  useEffect(() => {
    if (!useAnimatedWrapper) return;
    if (theme.reduceMotion) {
      cancelAnimation(opacity);
      cancelAnimation(offset);
      opacity.value = 1;
      offset.value = 0;
      return;
    }
    opacity.value = withTiming(1, {
      duration: MOBILE_MOTION.streamBlock,
      easing: MOBILE_EASE_OUT,
    });
    if (initialOffset !== 0) {
      offset.value = withTiming(0, {
        duration: MOBILE_MOTION.streamBlock,
        easing: MOBILE_EASE_OUT,
      });
    }
    return () => {
      cancelAnimation(opacity);
      cancelAnimation(offset);
    };
  }, [initialOffset, offset, opacity, theme.reduceMotion, useAnimatedWrapper]);

  const animatedStyle = useAnimatedStyle(() =>
    initialOffset !== 0
      ? { opacity: opacity.value, transform: [{ translateY: offset.value }] }
      : { opacity: opacity.value },
  );

  if (!useAnimatedWrapper) {
    return <>{props.children}</>;
  }
  return <Animated.View style={animatedStyle}>{props.children}</Animated.View>;
});

function FadingWordSpan(props: { text: string; color: string; style?: TextStyle; onDone: () => void }) {
  const progress = useSharedValue(0);
  const targetColor = props.color;
  const startColor = colorWithZeroAlpha(targetColor);

  useEffect(() => {
    progress.value = withTiming(1, { duration: MOBILE_MOTION.streamReveal, easing: MOBILE_EASE_OUT }, (finished) => {
      if (finished) runOnJS(props.onDone)();
    });
    return () => cancelAnimation(progress);
  }, [progress, props.onDone]);

  const animStyle = useAnimatedStyle(() => ({
    color: interpolateColor(progress.value, [0, 1], [startColor, targetColor]),
  }));

  return <Animated.Text style={[props.style, animStyle]}>{props.text}</Animated.Text>;
}

const RevealedWordSpan = React.memo(function RevealedWordSpan(props: {
  text: string;
  end: number;
  color: string;
  style?: TextStyle;
  enabled: boolean;
  onSettled: (end: number) => void;
}) {
  const pool = useContext(StreamRevealPoolContext);
  const [phase, setPhase] = useState<'waiting' | 'active' | 'done'>(props.enabled && pool ? 'waiting' : 'done');
  const doneCallbackRef = useRef<() => void>(() => {});
  const [handleDone] = useState(() => () => {
    doneCallbackRef.current();
    setPhase('done');
  });

  useEffect(() => {
    if (!props.enabled || !pool) {
      setPhase('done');
      return;
    }
    return pool.add({
      start: (done) => {
        doneCallbackRef.current = done;
        setPhase('active');
      },
      skip: () => setPhase('done'),
    });
  }, [pool, props.enabled]);

  useEffect(() => {
    if (phase === 'done') {
      props.onSettled(props.end);
    }
  }, [phase, props.end, props.onSettled]);

  if (phase === 'done') return <>{props.text}</>;
  if (phase === 'waiting') {
    return <Text style={[props.style, { color: 'transparent' }]}>{props.text}</Text>;
  }
  return <FadingWordSpan text={props.text} color={props.color} style={props.style} onDone={handleDone} />;
});

/**
 * Bounded iOS-only inline word-fade text run. Collapses settled words directly back
 * into plain `prefix` string so active `<Animated.Text>` nodes never accumulate.
 * On Android (or when disabled), renders raw string with zero nested Animated.Text overhead.
 */
export const StreamingTailText = React.memo(function StreamingTailText(props: {
  text: string;
  enabled: boolean;
  initialSettled?: boolean;
  color: string;
  style?: TextStyle;
}) {
  const [baseline, setBaseline] = useState(props.enabled && !props.initialSettled ? '' : props.text);
  const latestTextRef = useRef(props.text);

  useLayoutEffect(() => {
    latestTextRef.current = props.text;
  }, [props.text]);

  if ((!props.enabled && baseline !== props.text) || !props.text.startsWith(baseline)) {
    setBaseline(props.text);
  }

  const { prefix, words } = computeMobileRevealWindow(props.text, baseline, props.enabled);

  const handleSettled = useCallback((end: number) => {
    const current = latestTextRef.current;
    setBaseline((prev) => (current.startsWith(prev) && end > prev.length ? current.slice(0, end) : prev));
  }, []);

  if (!props.enabled || words.length === 0) {
    return <>{props.text}</>;
  }

  return (
    <>
      {prefix}
      {words.map((word) => (
        <RevealedWordSpan
          key={word.start}
          text={word.text}
          end={word.end}
          color={props.color}
          style={props.style}
          enabled={props.enabled}
          onSettled={handleSettled}
        />
      ))}
    </>
  );
});

/**
 * Calm 4.5px editorial breathing dot marking the live streaming frontier on Mobile.
 * Fades out smoothly over 140ms on settle instead of snapping away, and renders static
 * under Reduce Motion.
 */
export const StreamingTailDot = React.memo(function StreamingTailDot(props: {
  active: boolean;
  inline?: boolean;
  fontSize?: number;
  lineHeight?: number;
}) {
  const { theme } = useMobileTheme();
  const [visible, setVisible] = useState(props.active);
  const opacity = useSharedValue(props.active ? (theme.reduceMotion ? 0.65 : 0.4) : 0);

  useEffect(() => {
    if (props.active) {
      setVisible(true);
      if (theme.reduceMotion) {
        cancelAnimation(opacity);
        opacity.value = 0.65;
        return;
      }
      opacity.value = withRepeat(
        withSequence(
          withTiming(0.92, { duration: 650, easing: MOBILE_EASE_OUT }),
          withTiming(0.32, { duration: 650, easing: MOBILE_EASE_OUT }),
        ),
        -1,
        false,
      );
      return () => cancelAnimation(opacity);
    }

    if (!visible) return;
    if (theme.reduceMotion) {
      cancelAnimation(opacity);
      opacity.value = 0;
      setVisible(false);
      return;
    }
    cancelAnimation(opacity);
    opacity.value = withTiming(0, { duration: MOBILE_MOTION.exit, easing: MOBILE_EASE_IN }, (finished) => {
      if (finished) runOnJS(setVisible)(false);
    });
    return () => cancelAnimation(opacity);
  }, [opacity, props.active, theme.reduceMotion, visible]);

  const animStyle = useAnimatedStyle(() => ({
    opacity: opacity.value,
  }));

  if (!visible) return null;

  const dot = (
    <Animated.View
      pointerEvents="none"
      style={[
        {
          width: 4.5,
          height: 4.5,
          borderRadius: 2.25,
          backgroundColor: theme.colors.accent,
          marginLeft: props.inline ? 0 : 6,
        },
        animStyle,
      ]}
    />
  );

  if (props.inline) {
    const outerFontSize = props.fontSize ?? theme.typography.base + 1;
    const outerLineHeight = props.lineHeight ?? Math.max(24, Math.round(outerFontSize) + 10);
    const dotTranslateY = resolveInlineAttachmentTranslateY({
      platform: Platform.OS,
      fontSize: outerFontSize,
      lineHeight: outerLineHeight,
      boxHeight: 4.5,
    });
    return (
      <View
        collapsable={false}
        pointerEvents="none"
        style={{
          paddingLeft: 5,
          paddingRight: 1,
          justifyContent: 'center',
          alignItems: 'center',
          transform: [{ translateY: dotTranslateY }],
        }}
      >
        {dot}
      </View>
    );
  }
  return dot;
});
