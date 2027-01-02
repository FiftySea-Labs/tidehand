import * as Haptics from 'expo-haptics';
import { type ReactNode, useCallback, useEffect, useMemo, useRef } from 'react';
import { StyleSheet, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, { runOnJS, useAnimatedStyle, useSharedValue, withSpring } from 'react-native-reanimated';
import { useKeyboardHeight } from '../../../components/KeyboardAwareBottomSheet';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../../theme/tokens';
import {
  clampFloatingChatSize,
  resolveFloatingWindowPosition,
  settleFloatingDragRect,
} from '../layout/projectPadLayoutGeometry';
import {
  PAD_FLOATING_DEFAULT_HEIGHT,
  PAD_FLOATING_DEFAULT_WIDTH,
  PAD_FLOATING_EDGE_SAFE_X,
  PAD_FLOATING_EDGE_SAFE_Y,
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
 * UI-thread 120Hz draggable, 4-corner magnetic-snapping, and corner-resizable
 * L3 floating assistant window for Pad reading sessions, with automatic upward
 * avoidance when the software keyboard is open.
 */
export function ProjectFloatingChatWindow(props: ProjectFloatingChatWindowProps) {
  const { theme, rect, stageWidth, stageHeight, contextRailWidth = 0 } = props;
  const c = theme.colors;
  const keyboardHeight = useKeyboardHeight();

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

  const dragStartRef = useRef({ x: resolved.x, y: resolved.y });
  const resizeStartRef = useRef({ x: resolved.x, w: resolved.width, h: resolved.height });
  const latestRef = useRef({
    rect,
    stageWidth,
    stageHeight,
    contextRailWidth,
    keyboardHeight,
    resolved,
    onChangeRect: props.onChangeRect,
  });
  latestRef.current = {
    rect,
    stageWidth,
    stageHeight,
    contextRailWidth,
    keyboardHeight,
    resolved,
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
  }, [resolved.height, resolved.width, resolved.x, resolved.y, theme.reduceMotion, hSV, wSV, xSV, ySV]);

  const beginDrag = useCallback(() => {
    dragStartRef.current = { x: xSV.value, y: ySV.value };
  }, [xSV, ySV]);

  const finishDrag = useCallback((dx: number, dy: number, vx: number, vy: number) => {
    const cur = latestRef.current;
    const kb = Math.max(0, Math.round(cur.keyboardHeight));
    const availH = kb > 0 ? Math.max(260, cur.stageHeight - kb - 12) : cur.stageHeight;
    const nextRect = settleFloatingDragRect({
      rawX: dragStartRef.current.x + dx,
      rawY: dragStartRef.current.y + dy,
      velocityX: vx,
      velocityY: vy,
      winWidth: cur.resolved.width,
      winHeight: cur.resolved.height,
      stageWidth: cur.stageWidth,
      stageHeight: availH,
      contextRailWidth: cur.contextRailWidth,
    });
    cur.onChangeRect(nextRect);
    if (nextRect.offsetX === 0 && nextRect.offsetY === 0) {
      void Haptics.selectionAsync().catch(() => {
        // Ignore haptics errors.
      });
    }
  }, []);

  const dragGesture = useMemo(
    () =>
      Gesture.Pan()
        .minDistance(5)
        .onStart(() => {
          'worklet';
          runOnJS(beginDrag)();
        })
        .onUpdate((e) => {
          'worklet';
          const minX = PAD_FLOATING_EDGE_SAFE_X;
          const maxX = Math.max(minX, stageWidth - wSV.value - PAD_FLOATING_EDGE_SAFE_X - contextRailWidth);
          const minY = PAD_FLOATING_EDGE_SAFE_Y;
          const availH = keyboardHeight > 0 ? Math.max(260, stageHeight - keyboardHeight - 12) : stageHeight;
          const maxY = Math.max(minY, availH - hSV.value - PAD_FLOATING_EDGE_SAFE_Y);
          xSV.value = Math.max(minX, Math.min(maxX, dragStartRef.current.x + e.translationX));
          ySV.value = Math.max(minY, Math.min(maxY, dragStartRef.current.y + e.translationY));
        })
        .onEnd((e) => {
          'worklet';
          runOnJS(finishDrag)(e.translationX, e.translationY, e.velocityX, e.velocityY);
        }),
    [beginDrag, contextRailWidth, finishDrag, hSV, keyboardHeight, stageHeight, stageWidth, wSV, xSV, ySV],
  );

  const isLeftAnchored = rect.anchor === 'bottom-left' || rect.anchor === 'top-left';

  const beginResize = useCallback(() => {
    resizeStartRef.current = { x: xSV.value, w: wSV.value, h: hSV.value };
    void Haptics.selectionAsync().catch(() => {
      // Ignore haptics errors.
    });
  }, [hSV, wSV, xSV]);

  const updateResize = useCallback(
    (dx: number, dy: number, commit: boolean) => {
      const cur = latestRef.current;
      const leftSide = cur.rect.anchor === 'bottom-left' || cur.rect.anchor === 'top-left';
      const rawW = leftSide ? resizeStartRef.current.w + dx : resizeStartRef.current.w - dx;
      const rawH = resizeStartRef.current.h + dy;
      const clamped = clampFloatingChatSize(rawW, rawH, cur.stageWidth, cur.stageHeight);
      const nextX = leftSide
        ? resizeStartRef.current.x
        : Math.max(PAD_FLOATING_EDGE_SAFE_X, resizeStartRef.current.x + (resizeStartRef.current.w - clamped.width));
      wSV.value = clamped.width;
      hSV.value = clamped.height;
      xSV.value = nextX;
      if (commit) {
        cur.onChangeRect({
          ...cur.rect,
          width: clamped.width,
          height: clamped.height,
        });
      }
    },
    [hSV, wSV, xSV],
  );

  const resetSize = useCallback(() => {
    const cur = latestRef.current;
    const def = clampFloatingChatSize(
      PAD_FLOATING_DEFAULT_WIDTH,
      PAD_FLOATING_DEFAULT_HEIGHT,
      cur.stageWidth,
      cur.stageHeight,
    );
    cur.onChangeRect({
      ...cur.rect,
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
        runOnJS(beginResize)();
      })
      .onUpdate((e) => {
        'worklet';
        runOnJS(updateResize)(e.translationX, e.translationY, false);
      })
      .onEnd((e) => {
        'worklet';
        runOnJS(updateResize)(e.translationX, e.translationY, true);
      });
    const dblTap = Gesture.Tap()
      .numberOfTaps(2)
      .maxDuration(260)
      .onEnd((_, ok) => {
        'worklet';
        if (ok) runOnJS(resetSize)();
      });
    return Gesture.Race(dblTap, pan);
  }, [beginResize, resetSize, updateResize]);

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
          style={[styles.resizeHit, isLeftAnchored ? styles.resizeRight : styles.resizeLeft]}
        >
          <View
            style={[
              styles.resizeGlyph,
              isLeftAnchored ? styles.resizeGlyphRight : styles.resizeGlyphLeft,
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
    bottom: 0,
    width: 28,
    height: 28,
    zIndex: 5,
    justifyContent: 'flex-end',
    padding: 6,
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
    width: 10,
    height: 10,
    opacity: 0.55,
  },
  resizeGlyphLeft: {
    borderLeftWidth: 1.8,
    borderBottomWidth: 1.8,
    borderBottomLeftRadius: 3,
  },
  resizeGlyphRight: {
    borderRightWidth: 1.8,
    borderBottomWidth: 1.8,
    borderBottomRightRadius: 3,
  },
});
