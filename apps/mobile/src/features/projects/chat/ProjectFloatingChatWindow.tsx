import * as Haptics from 'expo-haptics';
import { type ReactNode, useCallback, useEffect, useMemo, useRef } from 'react';
import { StyleSheet, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, { runOnJS, useAnimatedStyle, useSharedValue, withSpring } from 'react-native-reanimated';
import { useKeyboardHeight } from '../../../components/KeyboardAwareBottomSheet';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../../theme/tokens';
import {
  clampFloatingChatSize,
  computeFloatingAnchorOrigin,
  resolveFloatingTopMinY,
  resolveFloatingWindowPosition,
  settleFloatingDragRect,
} from '../layout/projectPadLayoutGeometry';
import {
  PAD_FLOATING_DEFAULT_HEIGHT,
  PAD_FLOATING_DEFAULT_WIDTH,
  PAD_FLOATING_EDGE_SAFE_X,
  PAD_FLOATING_EDGE_SAFE_Y,
  PAD_FLOATING_MAX_HEIGHT,
  PAD_FLOATING_MAX_WIDTH,
  PAD_FLOATING_MIN_HEIGHT,
  PAD_FLOATING_MIN_WIDTH,
  PAD_FLOATING_TOP_SAFE_Y,
  type ProjectPadFloatingRect,
} from '../layout/projectPadLayoutTypes';

const SPRING_CONFIG = { damping: 24, stiffness: 260, mass: 0.9 };

export interface ProjectFloatingChatWindowProps {
  theme: MobileTheme;
  rect: ProjectPadFloatingRect;
  stageWidth: number;
  stageHeight: number;
  contextRailWidth?: number;
  header: ReactNode;
  children: ReactNode;
  onChangeRect: (next: ProjectPadFloatingRect) => void;
}

/**
 * UI-thread 120Hz draggable, 4-corner magnetic-snapping, and inner-corner-resizable
 * L3 floating assistant window for Pad reading sessions, with automatic upward
 * avoidance when the software keyboard is open.
 */
export function ProjectFloatingChatWindow(props: ProjectFloatingChatWindowProps) {
  const { theme, rect, stageWidth, stageHeight, contextRailWidth = 0 } = props;
  const c = theme.colors;
  const keyboardHeight = useKeyboardHeight();

  const isLeftAnchored = rect.anchor === 'bottom-left' || rect.anchor === 'top-left';
  const isBottomAnchored = rect.anchor === 'bottom-right' || rect.anchor === 'bottom-left';

  const resolved = useMemo(
    () =>
      resolveFloatingWindowPosition({
        rect,
        stageWidth,
        stageHeight,
        contextRailWidth,
        keyboardHeight,
      }),
    [contextRailWidth, keyboardHeight, rect, stageHeight, stageWidth],
  );

  const xSV = useSharedValue(resolved.x);
  const ySV = useSharedValue(resolved.y);
  const wSV = useSharedValue(resolved.width);
  const hSV = useSharedValue(resolved.height);

  // Pure UI-thread gesture start & stage bound SharedValues (zero React ref capture in worklets).
  const dragStartXSV = useSharedValue(resolved.x);
  const dragStartYSV = useSharedValue(resolved.y);
  const resizeStartXSV = useSharedValue(resolved.x);
  const resizeStartYSV = useSharedValue(resolved.y);
  const resizeStartWSV = useSharedValue(resolved.width);
  const resizeStartHSV = useSharedValue(resolved.height);

  const stageWSV = useSharedValue(stageWidth);
  const stageHSV = useSharedValue(stageHeight);
  const railWSV = useSharedValue(contextRailWidth);
  const kbHSV = useSharedValue(keyboardHeight);
  const leftAnchorSV = useSharedValue(isLeftAnchored ? 1 : 0);
  const bottomAnchorSV = useSharedValue(isBottomAnchored ? 1 : 0);

  useEffect(() => {
    stageWSV.value = stageWidth;
    stageHSV.value = stageHeight;
    railWSV.value = contextRailWidth;
    kbHSV.value = keyboardHeight;
    leftAnchorSV.value = isLeftAnchored ? 1 : 0;
    bottomAnchorSV.value = isBottomAnchored ? 1 : 0;
  }, [
    bottomAnchorSV,
    contextRailWidth,
    isBottomAnchored,
    isLeftAnchored,
    kbHSV,
    keyboardHeight,
    leftAnchorSV,
    railWSV,
    stageHSV,
    stageHeight,
    stageWSV,
    stageWidth,
  ]);

  const latestRef = useRef({
    rect,
    stageWidth,
    stageHeight,
    contextRailWidth,
    keyboardHeight,
    onChangeRect: props.onChangeRect,
  });
  latestRef.current = {
    rect,
    stageWidth,
    stageHeight,
    contextRailWidth,
    keyboardHeight,
    onChangeRect: props.onChangeRect,
  };

  useEffect(() => {
    if (theme.reduceMotion) {
      xSV.value = resolved.x;
      ySV.value = resolved.y;
      wSV.value = resolved.width;
      hSV.value = resolved.height;
    } else {
      xSV.value = withSpring(resolved.x, SPRING_CONFIG);
      ySV.value = withSpring(resolved.y, SPRING_CONFIG);
      wSV.value = resolved.width;
      hSV.value = resolved.height;
    }
  }, [hSV, resolved.height, resolved.width, resolved.x, resolved.y, theme.reduceMotion, wSV, xSV, ySV]);

  const commitDragEnd = useCallback(
    (finalX: number, finalY: number, vx: number, vy: number, winW: number, winH: number) => {
      const cur = latestRef.current;
      const kb = Math.max(0, Math.round(cur.keyboardHeight));
      const availH = kb > 0 ? Math.max(260, cur.stageHeight - kb - 12) : cur.stageHeight;
      const nextRect = settleFloatingDragRect({
        rawX: finalX,
        rawY: finalY,
        velocityX: vx,
        velocityY: vy,
        winWidth: Math.round(winW),
        winHeight: Math.round(winH),
        stageWidth: cur.stageWidth,
        stageHeight: availH,
        contextRailWidth: cur.contextRailWidth,
        keyboardOpen: kb > 0,
      });
      cur.onChangeRect(nextRect);
      if (nextRect.offsetX === 0 && nextRect.offsetY === 0) {
        void Haptics.selectionAsync().catch(() => {
          // Ignore haptics errors.
        });
      }
    },
    [],
  );

  const dragGesture = useMemo(
    () =>
      Gesture.Pan()
        .minDistance(5)
        .onStart(() => {
          'worklet';
          dragStartXSV.value = xSV.value;
          dragStartYSV.value = ySV.value;
        })
        .onUpdate((e) => {
          'worklet';
          const minX = PAD_FLOATING_EDGE_SAFE_X;
          const maxX = Math.max(minX, stageWSV.value - wSV.value - PAD_FLOATING_EDGE_SAFE_X - railWSV.value);
          const availH = kbHSV.value > 0 ? Math.max(260, stageHSV.value - kbHSV.value - 12) : stageHSV.value;
          const rawMaxY = Math.max(PAD_FLOATING_EDGE_SAFE_Y, availH - hSV.value - PAD_FLOATING_EDGE_SAFE_Y);
          const minY = kbHSV.value > 0 ? PAD_FLOATING_EDGE_SAFE_Y : Math.min(PAD_FLOATING_TOP_SAFE_Y, rawMaxY);
          const maxY = Math.max(minY, rawMaxY);
          xSV.value = Math.max(minX, Math.min(maxX, dragStartXSV.value + e.translationX));
          ySV.value = Math.max(minY, Math.min(maxY, dragStartYSV.value + e.translationY));
        })
        .onEnd((e) => {
          'worklet';
          runOnJS(commitDragEnd)(xSV.value, ySV.value, e.velocityX, e.velocityY, wSV.value, hSV.value);
        }),
    [commitDragEnd, dragStartXSV, dragStartYSV, hSV, kbHSV, railWSV, stageHSV, stageWSV, wSV, xSV, ySV],
  );

  const notifyResizeStart = useCallback(() => {
    void Haptics.selectionAsync().catch(() => {
      // Ignore haptics errors.
    });
  }, []);

  const commitResizeEnd = useCallback((finalX: number, finalY: number, finalW: number, finalH: number) => {
    const cur = latestRef.current;
    const kb = Math.max(0, Math.round(cur.keyboardHeight));
    const availH = kb > 0 ? Math.max(260, cur.stageHeight - kb - 12) : cur.stageHeight;
    const topMinY = kb > 0 ? PAD_FLOATING_EDGE_SAFE_Y : PAD_FLOATING_TOP_SAFE_Y;
    const clamped = clampFloatingChatSize(finalW, finalH, cur.stageWidth, availH, topMinY);
    const minY = resolveFloatingTopMinY(availH, clamped.height, kb > 0);
    const origin = computeFloatingAnchorOrigin({
      anchor: cur.rect.anchor,
      winWidth: clamped.width,
      winHeight: clamped.height,
      stageWidth: cur.stageWidth,
      stageHeight: availH,
      contextRailWidth: cur.contextRailWidth,
      minY,
    });
    cur.onChangeRect({
      anchor: cur.rect.anchor,
      offsetX: Math.round(finalX - origin.x),
      offsetY: Math.round(finalY - origin.y),
      width: clamped.width,
      height: clamped.height,
    });
  }, []);

  const resetSize = useCallback(() => {
    const cur = latestRef.current;
    const kb = Math.max(0, Math.round(cur.keyboardHeight));
    const availH = kb > 0 ? Math.max(260, cur.stageHeight - kb - 12) : cur.stageHeight;
    const def = clampFloatingChatSize(PAD_FLOATING_DEFAULT_WIDTH, PAD_FLOATING_DEFAULT_HEIGHT, cur.stageWidth, availH);
    cur.onChangeRect({
      anchor: cur.rect.anchor,
      offsetX: 0,
      offsetY: 0,
      width: def.width,
      height: def.height,
    });
    void Haptics.selectionAsync().catch(() => {
      // Ignore haptics errors.
    });
  }, []);

  const resizeGesture = useMemo(() => {
    const pan = Gesture.Pan()
      .minDistance(4)
      .onStart(() => {
        'worklet';
        resizeStartXSV.value = xSV.value;
        resizeStartYSV.value = ySV.value;
        resizeStartWSV.value = wSV.value;
        resizeStartHSV.value = hSV.value;
        runOnJS(notifyResizeStart)();
      })
      .onUpdate((e) => {
        'worklet';
        const leftSide = leftAnchorSV.value > 0;
        const bottomSide = bottomAnchorSV.value > 0;
        const stW = stageWSV.value;
        const availH = kbHSV.value > 0 ? Math.max(260, stageHSV.value - kbHSV.value - 12) : stageHSV.value;
        const rightAvoid = railWSV.value;

        // Horizontal bounds keeping the anchored outer edge stationary
        const maxWByStage = leftSide
          ? Math.max(280, stW - resizeStartXSV.value - PAD_FLOATING_EDGE_SAFE_X - rightAvoid)
          : Math.max(280, resizeStartXSV.value + resizeStartWSV.value - PAD_FLOATING_EDGE_SAFE_X);
        const maxW = Math.min(PAD_FLOATING_MAX_WIDTH, Math.floor(maxWByStage));
        const minW = Math.min(PAD_FLOATING_MIN_WIDTH, maxW);
        const rawW = leftSide ? resizeStartWSV.value + e.translationX : resizeStartWSV.value - e.translationX;
        const nextW = Math.round(Math.max(minW, Math.min(maxW, rawW)));
        const nextX = leftSide ? resizeStartXSV.value : resizeStartXSV.value + (resizeStartWSV.value - nextW);

        // Vertical bounds keeping the anchored outer edge stationary (top handle pulls upward when bottom-anchored)
        const topLimitY = kbHSV.value > 0 ? PAD_FLOATING_EDGE_SAFE_Y : PAD_FLOATING_TOP_SAFE_Y;
        const maxHByStage = bottomSide
          ? Math.max(300, resizeStartYSV.value + resizeStartHSV.value - topLimitY)
          : Math.max(300, availH - resizeStartYSV.value - PAD_FLOATING_EDGE_SAFE_Y);
        const maxH = Math.min(PAD_FLOATING_MAX_HEIGHT, Math.floor(maxHByStage));
        const minH = Math.min(PAD_FLOATING_MIN_HEIGHT, maxH);
        const rawH = bottomSide ? resizeStartHSV.value - e.translationY : resizeStartHSV.value + e.translationY;
        const nextH = Math.round(Math.max(minH, Math.min(maxH, rawH)));
        const nextY = bottomSide ? resizeStartYSV.value + (resizeStartHSV.value - nextH) : resizeStartYSV.value;

        wSV.value = nextW;
        hSV.value = nextH;
        xSV.value = nextX;
        ySV.value = nextY;
      })
      .onEnd(() => {
        'worklet';
        runOnJS(commitResizeEnd)(xSV.value, ySV.value, wSV.value, hSV.value);
      });

    const dblTap = Gesture.Tap()
      .numberOfTaps(2)
      .maxDuration(260)
      .onEnd((_, ok) => {
        'worklet';
        if (ok) runOnJS(resetSize)();
      });

    return Gesture.Race(dblTap, pan);
  }, [
    bottomAnchorSV,
    commitResizeEnd,
    hSV,
    kbHSV,
    leftAnchorSV,
    notifyResizeStart,
    railWSV,
    resetSize,
    resizeStartHSV,
    resizeStartWSV,
    resizeStartXSV,
    resizeStartYSV,
    stageHSV,
    stageWSV,
    wSV,
    xSV,
    ySV,
  ]);

  const windowAnimStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: xSV.value }, { translateY: ySV.value }],
    width: wSV.value,
    height: hSV.value,
  }));

  if (stageWidth <= 0 || stageHeight <= 0) return null;

  return (
    <Animated.View
      testID="projectChat.floatingWindow"
      style={[
        styles.windowCard,
        {
          backgroundColor: c.surfaceL3,
          borderColor: c.fieldBorder,
          shadowColor: MOBILE_OVERLAY_COLORS.shadow,
        },
        windowAnimStyle,
      ]}
    >
      <GestureDetector gesture={dragGesture}>
        <View collapsable={false}>
          <View style={[styles.grabberZone, { backgroundColor: c.surfaceL3 }]} testID="projectChat.floatingGrabber">
            <View style={[styles.grabberPill, { backgroundColor: c.fieldBorder }]} />
          </View>
          {props.header}
        </View>
      </GestureDetector>

      <View style={styles.body}>{props.children}</View>

      <GestureDetector gesture={resizeGesture}>
        <View
          testID="projectChat.floatingResizeHandle"
          style={[
            styles.resizeHit,
            isBottomAnchored ? styles.resizeTop : styles.resizeBottom,
            isLeftAnchored ? styles.resizeRight : styles.resizeLeft,
          ]}
        >
          <View
            style={[
              styles.resizeGlyph,
              isBottomAnchored
                ? isLeftAnchored
                  ? styles.resizeGlyphTopRight
                  : styles.resizeGlyphTopLeft
                : isLeftAnchored
                  ? styles.resizeGlyphBottomRight
                  : styles.resizeGlyphBottomLeft,
              { borderColor: c.muted },
            ]}
          />
        </View>
      </GestureDetector>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  windowCard: {
    position: 'absolute',
    left: 0,
    top: 0,
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
    zIndex: 42,
    shadowOffset: { width: 0, height: 12 },
    shadowOpacity: 0.16,
    shadowRadius: 28,
    elevation: 12,
  },
  grabberZone: {
    height: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  grabberPill: {
    width: 34,
    height: 4,
    borderRadius: 999,
  },
  body: {
    flex: 1,
    minHeight: 0,
  },
  resizeHit: {
    position: 'absolute',
    width: 28,
    height: 28,
    zIndex: 8,
    padding: 8,
  },
  resizeTop: {
    top: 0,
    justifyContent: 'flex-start',
  },
  resizeBottom: {
    bottom: 0,
    justifyContent: 'flex-end',
  },
  resizeLeft: {
    left: 0,
    alignItems: 'flex-start',
  },
  resizeRight: {
    right: 0,
    alignItems: 'flex-end',
  },
  resizeGlyph: {
    width: 9,
    height: 9,
    opacity: 0.55,
  },
  resizeGlyphTopLeft: {
    borderLeftWidth: 1.8,
    borderTopWidth: 1.8,
    borderTopLeftRadius: 3,
  },
  resizeGlyphTopRight: {
    borderRightWidth: 1.8,
    borderTopWidth: 1.8,
    borderTopRightRadius: 3,
  },
  resizeGlyphBottomLeft: {
    borderLeftWidth: 1.8,
    borderBottomWidth: 1.8,
    borderBottomLeftRadius: 3,
  },
  resizeGlyphBottomRight: {
    borderRightWidth: 1.8,
    borderBottomWidth: 1.8,
    borderBottomRightRadius: 3,
  },
});
