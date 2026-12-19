import type { ReactNode } from 'react';
import Animated, { type SharedValue, useAnimatedProps } from 'react-native-reanimated';
import { G } from 'react-native-svg';
import type { MobileLanguage } from '../../../../i18n';
import type { VoyagePalette } from '../../../../theme/voyage';

export interface Scene {
  colors: VoyagePalette;
  language: MobileLanguage;
  motion: Motion;
}

export interface Motion {
  tide: SharedValue<number>;
  elapsed: SharedValue<number>;
  still: boolean;
}

// All transforms use the shared 400 × 370 illustration coordinate space.
export function pose(x = 0, y = 0, radians = 0, scale = 1, opacity = 1, vertical = scale) {
  'worklet';
  const c = Math.cos(radians),
    s = Math.sin(radians);
  return { matrix: [scale * c, scale * s, -vertical * s, vertical * c, x, y], opacity };
}
export function progress(time: number, start: number, duration: number) {
  'worklet';
  const v = Math.max(0, Math.min(1, (time - start) / duration));
  return v * v * (3 - 2 * v);
}

const AnimatedGroup = Animated.createAnimatedComponent(G);
type Movement = (tide: number, seconds: number) => ReturnType<typeof pose>;

function StillLayer({ move, children }: { move: Movement; children: ReactNode }) {
  const { matrix, opacity } = move(1, 4);
  return (
    <G transform={'matrix(' + matrix.join(' ') + ')'} opacity={opacity}>
      {children}
    </G>
  );
}

function OnceLayer({
  elapsed,
  move,
  deps,
  children,
}: {
  elapsed: SharedValue<number>;
  move: Movement;
  deps: readonly unknown[];
  children: ReactNode;
}) {
  const props = useAnimatedProps(() => move(0, elapsed.value), [elapsed, ...deps]);
  return <AnimatedGroup animatedProps={props}>{children}</AnimatedGroup>;
}

function LoopLayer({
  tide,
  elapsed,
  move,
  deps,
  children,
}: {
  tide: SharedValue<number>;
  elapsed: SharedValue<number>;
  move: Movement;
  deps: readonly unknown[];
  children: ReactNode;
}) {
  const props = useAnimatedProps(() => move(tide.value, elapsed.value), [tide, elapsed, ...deps]);
  return <AnimatedGroup animatedProps={props}>{children}</AnimatedGroup>;
}

export function Layer({
  motion,
  move,
  once = false,
  deps = [],
  children,
}: {
  motion: Motion;
  move: Movement;
  /** Set true for one-shot entrance or poke-only layers so they never subscribe to the 60/120fps `tide` clock. */
  once?: boolean;
  /** Primitive/SharedValue dependencies captured by `move` so UI-thread mappers survive parent re-renders. */
  deps?: readonly unknown[];
  children: ReactNode;
}) {
  if (motion.still) {
    return <StillLayer move={move}>{children}</StillLayer>;
  }
  if (once) {
    return (
      <OnceLayer elapsed={motion.elapsed} move={move} deps={deps}>
        {children}
      </OnceLayer>
    );
  }
  return (
    <LoopLayer tide={motion.tide} elapsed={motion.elapsed} move={move} deps={deps}>
      {children}
    </LoopLayer>
  );
}

export function seed(i: number) {
  const v = Math.sin(i * 36.89 + 13.1) * 43758.5453;
  return v - Math.floor(v);
}
