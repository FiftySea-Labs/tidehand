import React, { useEffect, useState } from 'react';
import { AppState, StyleSheet, Text, View } from 'react-native';
import { Image as ExpoImage } from 'expo-image';
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedProps,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated';
import Svg, { Circle, Ellipse, G, Line, Path, Rect } from 'react-native-svg';

const AnimatedRect = Animated.createAnimatedComponent(Rect);
import {
  type AvatarEntityKind,
  type AvatarLiveState,
  type AvatarSvgPrimitive,
  type EntityAvatarConfig,
  entityInitial,
  FLOW_SYMBOLS,
  isAnimatedAvatarState,
  PIXEL_SHAPES,
  resolveBotAvatar,
  resolveFlowAvatar,
  TIDEKIN_SHAPES,
} from '@tidehand/avatar-kit';
import { useMobileAvatarImageUri } from '../features/media/avatarCache';
import { useMobileTheme } from '../theme/ThemeProvider';
import type { MobileTheme } from '../theme/tokens';

function renderPrimitive(item: AvatarSvgPrimitive, index: number, color: string, mode: 'filled' | 'stroked') {
  const itemFill = 'fill' in item ? item.fill : undefined;
  const itemStroke = 'stroke' in item ? item.stroke : undefined;
  const fill = itemFill === 'none' ? 'none' : itemFill === 'currentColor' || mode === 'filled' ? color : 'none';
  const stroke = itemStroke === 'currentColor' || mode === 'stroked' ? color : undefined;

  switch (item.tag) {
    case 'path':
      return (
        <Path
          key={index}
          d={item.d}
          fill={fill}
          stroke={stroke}
          strokeWidth={item.strokeWidth ?? (mode === 'stroked' ? 1.8 : undefined)}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      );
    case 'circle':
      return (
        <Circle
          key={index}
          cx={item.cx}
          cy={item.cy}
          r={item.r}
          fill={fill}
          stroke={stroke}
          strokeWidth={item.strokeWidth ?? (mode === 'stroked' ? 1.8 : undefined)}
        />
      );
    case 'rect':
      return (
        <Rect
          key={index}
          x={item.x}
          y={item.y}
          width={item.width}
          height={item.height}
          rx={item.rx}
          fill={fill}
          stroke={stroke}
          strokeWidth={item.strokeWidth ?? (mode === 'stroked' ? 1.8 : undefined)}
        />
      );
    case 'line':
      return (
        <Line
          key={index}
          x1={item.x1}
          y1={item.y1}
          x2={item.x2}
          y2={item.y2}
          stroke={color}
          strokeWidth={item.strokeWidth ?? 2.4}
          strokeLinecap="round"
        />
      );
    case 'ellipse':
      return (
        <Ellipse
          key={index}
          cx={item.cx}
          cy={item.cy}
          rx={item.rx}
          ry={item.ry}
          fill={fill}
          stroke={stroke}
          strokeWidth={item.strokeWidth ?? (mode === 'stroked' ? 1.8 : undefined)}
        />
      );
  }
}

function TidekinEyesSvg(props: { eyeY: number; color: string; state: AvatarLiveState }) {
  const { eyeY: y, color, state } = props;
  if (state === 'working') {
    return (
      <G>
        <Rect x={16} y={y - 1.1} width={4.6} height={2.8} rx={1.4} fill={color} />
        <Rect x={27.4} y={y - 1.1} width={4.6} height={2.8} rx={1.4} fill={color} />
      </G>
    );
  }
  if (state === 'done') {
    return (
      <G fill="none" stroke={color} strokeWidth={2.5} strokeLinecap="round">
        <Path d={`M15.8 ${y + 1.2} Q18.3 ${y - 2.6} 20.8 ${y + 1.2}`} />
        <Path d={`M27.2 ${y + 1.2} Q29.7 ${y - 2.6} 32.2 ${y + 1.2}`} />
      </G>
    );
  }
  if (state === 'error') {
    return (
      <G fill="none" stroke={color} strokeWidth={2.3} strokeLinecap="round">
        <Path d={`M16.2 ${y - 2} L20.4 ${y + 2.2} M20.4 ${y - 2} L16.2 ${y + 2.2}`} />
        <Path d={`M27.6 ${y - 2} L31.8 ${y + 2.2} M31.8 ${y - 2} L27.6 ${y + 2.2}`} />
      </G>
    );
  }
  if (state === 'offline') {
    return (
      <G fill="none" stroke={color} strokeWidth={2.3} strokeLinecap="round">
        <Path d={`M16 ${y + 0.5} H20.6 M27.4 ${y + 0.5} H32`} />
      </G>
    );
  }
  const dy = state === 'thinking' || state === 'waiting' ? -1.4 : 0;
  return (
    <G>
      <Rect x={16.4} y={y - 2.6 + dy} width={3.8} height={5.6} rx={1.9} fill={color} />
      <Rect x={27.8} y={y - 2.6 + dy} width={3.8} height={5.6} rx={1.9} fill={color} />
    </G>
  );
}

function PixelEyesSvg(props: { eyeY: number; color: string; state: AvatarLiveState }) {
  const { eyeY: y, color, state } = props;
  if (state === 'working') {
    return (
      <G fill={color}>
        <Rect x={4} y={y + 1} width={2} height={1.5} />
        <Rect x={10} y={y + 1} width={2} height={1.5} />
      </G>
    );
  }
  if (state === 'done') {
    return (
      <G fill={color}>
        <Rect x={4} y={y} width={2} height={1} />
        <Rect x={3} y={y + 1} width={1} height={1} />
        <Rect x={6} y={y + 1} width={1} height={1} />
        <Rect x={10} y={y} width={2} height={1} />
        <Rect x={9} y={y + 1} width={1} height={1} />
        <Rect x={12} y={y + 1} width={1} height={1} />
      </G>
    );
  }
  if (state === 'error') {
    return (
      <G fill={color}>
        <Rect x={4} y={y} width={1} height={1} />
        <Rect x={6} y={y} width={1} height={1} />
        <Rect x={5} y={y + 1} width={1} height={1} />
        <Rect x={4} y={y + 2} width={1} height={1} />
        <Rect x={6} y={y + 2} width={1} height={1} />
        <Rect x={10} y={y} width={1} height={1} />
        <Rect x={12} y={y} width={1} height={1} />
        <Rect x={11} y={y + 1} width={1} height={1} />
        <Rect x={10} y={y + 2} width={1} height={1} />
        <Rect x={12} y={y + 2} width={1} height={1} />
      </G>
    );
  }
  if (state === 'offline') {
    return (
      <G fill={color}>
        <Rect x={4} y={y + 1} width={2} height={1} />
        <Rect x={10} y={y + 1} width={2} height={1} />
      </G>
    );
  }
  return (
    <G fill={color}>
      <Rect x={4} y={y} width={2} height={3} />
      <Rect x={10} y={y} width={2} height={3} />
    </G>
  );
}

/**
 * UI-thread Reanimated overlay mounted ONLY on active (`working` / `thinking` / `waiting`)
 * rows when Reduce Motion is disabled so idle list rows incur zero animation cost.
 */
const AnimatedStatusRing = React.memo(function AnimatedStatusRing(props: {
  entity: AvatarEntityKind;
  size: number;
  state: 'working' | 'thinking' | 'waiting';
  theme: MobileTheme;
}) {
  const { entity, size, state, theme } = props;
  const ringSize = size + 6;
  const progress = useSharedValue(0);
  const [appActive, setAppActive] = useState(() => AppState.currentState === 'active');

  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState) => {
      setAppActive(nextState === 'active');
    });
    return () => sub.remove();
  }, []);

  useEffect(() => {
    if (!appActive) {
      cancelAnimation(progress);
      return;
    }
    progress.value = 0;
    if (state === 'working') {
      progress.value = withRepeat(withTiming(1, { duration: 1550, easing: Easing.linear }), -1, false);
    } else if (state === 'thinking') {
      progress.value = withRepeat(
        withSequence(
          withTiming(1, { duration: 1300, easing: Easing.inOut(Easing.ease) }),
          withTiming(0, { duration: 1300, easing: Easing.inOut(Easing.ease) }),
        ),
        -1,
        false,
      );
    } else {
      progress.value = withRepeat(
        withSequence(
          withTiming(1, { duration: 1400, easing: Easing.inOut(Easing.ease) }),
          withTiming(0, { duration: 1400, easing: Easing.inOut(Easing.ease) }),
        ),
        -1,
        false,
      );
    }
    return () => {
      cancelAnimation(progress);
    };
  }, [appActive, progress, state]);

  const animatedStyle = useAnimatedStyle(() => {
    if (state === 'working' && entity === 'bot') {
      return { transform: [{ rotate: `${progress.value * 360}deg` }] };
    }
    if (state === 'working' && entity === 'flow') {
      return { opacity: 1 };
    }
    return { opacity: 0.44 + 0.52 * progress.value };
  });

  const animatedFlowRectProps = useAnimatedProps(() => ({
    strokeDashoffset: state === 'working' && entity === 'flow' ? 154 * (1 - progress.value) : 0,
  }));

  const ringColor =
    state === 'working'
      ? theme.colors.action
      : state === 'thinking'
        ? theme.avatarRings.thinking
        : theme.avatarRings.waitingTrack;

  return (
    <Animated.View
      pointerEvents="none"
      style={[styles.ringWrap, { width: ringSize, height: ringSize, left: -3, top: -3 }, animatedStyle]}
    >
      <Svg width={ringSize} height={ringSize} viewBox="0 0 48 48">
        {entity === 'flow' ? (
          <AnimatedRect
            x={2}
            y={2}
            width={44}
            height={44}
            rx={13}
            fill="none"
            stroke={ringColor}
            strokeWidth={2}
            strokeDasharray={state === 'working' ? '42 112' : undefined}
            strokeLinecap="round"
            animatedProps={animatedFlowRectProps}
          />
        ) : (
          <Circle
            cx={24}
            cy={24}
            r={22}
            fill="none"
            stroke={ringColor}
            strokeWidth={2}
            strokeDasharray={state === 'working' ? '44 96' : undefined}
            strokeLinecap="round"
          />
        )}
      </Svg>
    </Animated.View>
  );
});

const StaticStatusRing = React.memo(function StaticStatusRing(props: {
  entity: AvatarEntityKind;
  size: number;
  state: AvatarLiveState;
  theme: MobileTheme;
}) {
  const { entity, size, state, theme } = props;
  if (state === 'idle' || state === 'done' || state === 'offline') return null;

  const ringSize = size + 6;
  const stroke =
    state === 'error'
      ? theme.avatarRings.errorTrack
      : state === 'waiting'
        ? theme.avatarRings.waitingTrack
        : state === 'working'
          ? theme.colors.action
          : theme.avatarRings.thinking;
  const dash = state === 'thinking' ? '5 6' : undefined;

  return (
    <View pointerEvents="none" style={[styles.ringWrap, { width: ringSize, height: ringSize, left: -3, top: -3 }]}>
      <Svg width={ringSize} height={ringSize} viewBox="0 0 48 48">
        {entity === 'flow' ? (
          <Rect
            x={2}
            y={2}
            width={44}
            height={44}
            rx={13}
            fill="none"
            stroke={stroke}
            strokeWidth={1.8}
            strokeDasharray={dash}
          />
        ) : (
          <Circle cx={24} cy={24} r={22} fill="none" stroke={stroke} strokeWidth={1.8} strokeDasharray={dash} />
        )}
      </Svg>
    </View>
  );
});

export const MobileEntityAvatar = React.memo(function MobileEntityAvatar(props: {
  entity: AvatarEntityKind;
  config: EntityAvatarConfig;
  name?: string;
  size?: number;
  state?: AvatarLiveState;
  cutoutColor?: string;
  hideEyes?: boolean;
}) {
  const { theme } = useMobileTheme();
  const size = props.size ?? 42;
  const state: AvatarLiveState = props.state ?? 'idle';
  const palette = theme.avatarTones[props.config.tone] ?? theme.avatarTones.coral;
  const radius = props.entity === 'flow' ? Math.round(size * 0.28) : size / 2;
  const hideEyes = props.hideEyes === true || size <= 24;
  const iconSize = props.entity === 'flow' ? Math.round(size * 0.56) : Math.round(size * 0.78);
  const badgeSize = Math.max(10, Math.round(size * 0.27));
  const cutoutColor = props.cutoutColor ?? theme.colors.surface;
  const imageUri = useMobileAvatarImageUri(props.config.kind === 'image' ? props.config.assetId : undefined);

  const badgeColor =
    state === 'waiting'
      ? theme.colors.warning
      : state === 'error'
        ? theme.colors.danger
        : state === 'done'
          ? theme.colors.success
          : null;

  const showAnimatedRing = isAnimatedAvatarState(state) && !theme.reduceMotion;

  return (
    <View style={[styles.root, { width: size, height: size }]}>
      {showAnimatedRing ? (
        <AnimatedStatusRing
          entity={props.entity}
          size={size}
          state={state as 'working' | 'thinking' | 'waiting'}
          theme={theme}
        />
      ) : (
        <StaticStatusRing entity={props.entity} size={size} state={state} theme={theme} />
      )}

      <View
        style={[
          styles.core,
          {
            width: size,
            height: size,
            borderRadius: radius,
            backgroundColor: palette.bg,
            borderWidth: props.entity === 'flow' ? StyleSheet.hairlineWidth : 0,
            borderColor: theme.colors.border,
            opacity: state === 'offline' ? 0.56 : 1,
          },
        ]}
      >
        {props.config.kind === 'tidekin' ? (
          (() => {
            const def = TIDEKIN_SHAPES[props.config.shape] ?? TIDEKIN_SHAPES.pebble;
            return (
              <Svg width={iconSize} height={iconSize} viewBox="0 0 48 48">
                {def.primitives.map((item, idx) => renderPrimitive(item, idx, palette.fg, 'filled'))}
                {!hideEyes ? <TidekinEyesSvg eyeY={def.eyeY} color={palette.eye} state={state} /> : null}
              </Svg>
            );
          })()
        ) : props.config.kind === 'pixel' ? (
          (() => {
            const def = PIXEL_SHAPES[props.config.shape] ?? PIXEL_SHAPES['px-cat'];
            return (
              <Svg width={iconSize} height={iconSize} viewBox="0 0 16 16">
                <Path d={def.bodyPath} fill={palette.fg} />
                {!hideEyes ? <PixelEyesSvg eyeY={def.eyeY} color={palette.eye} state={state} /> : null}
              </Svg>
            );
          })()
        ) : props.config.kind === 'symbol' ? (
          (() => {
            const def = FLOW_SYMBOLS[props.config.symbol] ?? FLOW_SYMBOLS.workflow;
            return (
              <Svg width={iconSize} height={iconSize} viewBox="0 0 24 24">
                {def.primitives.map((item, idx) => renderPrimitive(item, idx, palette.fg, 'stroked'))}
              </Svg>
            );
          })()
        ) : props.config.kind === 'emoji' ? (
          <Text style={{ fontSize: Math.round(size * 0.52), lineHeight: Math.round(size * 0.6) }}>
            {props.config.emoji}
          </Text>
        ) : props.config.kind === 'image' && imageUri ? (
          <ExpoImage
            source={{ uri: imageUri }}
            style={{ width: size, height: size }}
            contentFit="cover"
            cachePolicy="memory-disk"
          />
        ) : (
          <Text style={{ color: palette.fg, fontSize: Math.round(size * 0.44), fontWeight: '700' }}>
            {entityInitial(props.name)}
          </Text>
        )}
      </View>

      {badgeColor ? (
        <View
          style={[
            styles.badge,
            {
              width: badgeSize,
              height: badgeSize,
              borderRadius: badgeSize / 2,
              backgroundColor: badgeColor,
              borderColor: cutoutColor,
            },
          ]}
        />
      ) : null}
    </View>
  );
});

export function MobileBotAvatar(props: {
  bot: { id: string; name?: string; avatarColor?: string; avatar?: EntityAvatarConfig };
  size?: number;
  state?: AvatarLiveState;
  cutoutColor?: string;
}) {
  return (
    <MobileEntityAvatar
      entity="bot"
      config={resolveBotAvatar(props.bot)}
      name={props.bot.name}
      size={props.size}
      state={props.state}
      cutoutColor={props.cutoutColor}
    />
  );
}

export function MobileFlowAvatar(props: {
  flow: {
    id: string;
    name?: string;
    avatar?: EntityAvatarConfig;
    allowShell?: boolean;
    allowWebSearch?: boolean;
    executionMode?: string;
    edges?: readonly unknown[];
  };
  hasSchedule?: boolean;
  size?: number;
  state?: AvatarLiveState;
  cutoutColor?: string;
}) {
  return (
    <MobileEntityAvatar
      entity="flow"
      config={resolveFlowAvatar(props.flow, { hasSchedule: props.hasSchedule })}
      name={props.flow.name}
      size={props.size}
      state={props.state}
      cutoutColor={props.cutoutColor}
    />
  );
}

/**
 * 1–4 member miniature mosaic avatar for mobile Group Chats, rendering each member's
 * real Tidekin / Pixel / Emoji / Initial silhouette in its canonical semantic tone.
 */
export const MobileGroupAvatar = React.memo(function MobileGroupAvatar(props: {
  members: readonly { id: string; name: string; avatarColor?: string; avatar?: EntityAvatarConfig }[];
  fallbackId: string;
  fallbackName: string;
  size?: number;
  state?: AvatarLiveState;
  cutoutColor?: string;
}) {
  const { theme } = useMobileTheme();
  const size = props.size ?? 42;
  const state: AvatarLiveState = props.state ?? 'idle';
  const cutoutColor = props.cutoutColor ?? theme.colors.surface;
  const items =
    props.members.length > 0 ? props.members.slice(0, 4) : [{ id: props.fallbackId, name: props.fallbackName }];
  const cellSize = Math.floor((size - 6) / 2);
  const showAnimatedRing = isAnimatedAvatarState(state) && !theme.reduceMotion;
  const showStaticRing = !showAnimatedRing && state !== 'idle' && state !== 'done' && state !== 'offline';
  const badgeColor =
    state === 'waiting'
      ? theme.colors.warning
      : state === 'error'
        ? theme.colors.danger
        : state === 'done'
          ? theme.colors.success
          : null;
  const badgeSize = Math.max(10, Math.round(size * 0.27));

  return (
    <View style={[styles.root, { width: size, height: size }]}>
      {showAnimatedRing ? (
        <AnimatedStatusRing
          entity="flow"
          size={size}
          state={state as 'working' | 'thinking' | 'waiting'}
          theme={theme}
        />
      ) : showStaticRing ? (
        <StaticStatusRing entity="flow" size={size} state={state} theme={theme} />
      ) : null}

      <View
        style={[
          styles.groupGrid,
          {
            width: size,
            height: size,
            borderRadius: Math.round(size * 0.3),
            backgroundColor: theme.colors.quiet,
            borderColor: theme.colors.border,
            opacity: state === 'offline' ? 0.56 : 1,
          },
        ]}
      >
        {items.map((member) => {
          const config = resolveBotAvatar(member);
          const palette = theme.avatarTones[config.tone] ?? theme.avatarTones.coral;
          const svgSize = Math.max(11, Math.round(cellSize * 0.78));
          return (
            <View
              key={member.id}
              style={[
                styles.groupCell,
                {
                  width: cellSize,
                  height: cellSize,
                  backgroundColor: palette.bg,
                },
              ]}
            >
              {config.kind === 'tidekin' ? (
                <Svg width={svgSize} height={svgSize} viewBox="0 0 48 48">
                  {(TIDEKIN_SHAPES[config.shape] ?? TIDEKIN_SHAPES.pebble).primitives.map((item, idx) =>
                    renderPrimitive(item, idx, palette.fg, 'filled'),
                  )}
                </Svg>
              ) : config.kind === 'pixel' ? (
                <Svg width={svgSize} height={svgSize} viewBox="0 0 16 16">
                  <Path d={(PIXEL_SHAPES[config.shape] ?? PIXEL_SHAPES['px-cat']).bodyPath} fill={palette.fg} />
                </Svg>
              ) : config.kind === 'emoji' ? (
                <Text style={{ fontSize: 10 }}>{config.emoji}</Text>
              ) : (
                <Text style={{ color: palette.fg, fontSize: 10, fontWeight: '700' }}>
                  {entityInitial(member.name, 'B')}
                </Text>
              )}
            </View>
          );
        })}
      </View>

      {badgeColor ? (
        <View
          pointerEvents="none"
          style={[
            styles.badge,
            {
              width: badgeSize,
              height: badgeSize,
              borderRadius: badgeSize / 2,
              backgroundColor: badgeColor,
              borderColor: cutoutColor,
            },
          ]}
        />
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  root: {
    position: 'relative',
    alignItems: 'center',
    justifyContent: 'center',
  },
  ringWrap: {
    position: 'absolute',
  },
  core: {
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  badge: {
    position: 'absolute',
    right: -1,
    bottom: -1,
    borderWidth: 2,
  },
  groupGrid: {
    borderWidth: StyleSheet.hairlineWidth,
    padding: 2,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 2,
    alignContent: 'center',
    justifyContent: 'center',
  },
  groupCell: {
    borderRadius: 5,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
});
