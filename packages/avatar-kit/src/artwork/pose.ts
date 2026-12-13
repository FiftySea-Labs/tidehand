import { AVATAR_POKE_DURATION_SECONDS } from '../motion';
import type { AvatarLiveState } from '../state';
export interface AvatarPose {
  state: AvatarLiveState;
  previous: AvatarLiveState;
  dark: boolean;
  hero: boolean;
  still: boolean;
  size: number;
  index: number;
  t: number;
  age: number;
  dx: number;
  dy: number;
  blink: number;
  effort: number;
  color: string;
  ink: string;
  cream: string;
  /** True during an idle hover/poke greeting so non-semantic styles keep their theme accent. */
  greeting?: boolean;
  /** Elapsed time (seconds) of an active idle poke impulse, used by Flow inner-symbol motion. */
  pokeAge?: number;
}
export const TAU = Math.PI * 2,
  sin = Math.sin,
  cos = Math.cos;
export function mix(a: string, b: string, u: number) {
  return (
    '#' +
    [1, 3, 5]
      .map((i) =>
        Math.round(parseInt(a.slice(i, i + 2), 16) * (1 - u) + parseInt(b.slice(i, i + 2), 16) * u)
          .toString(16)
          .padStart(2, '0'),
      )
      .join('')
  );
}
export function pulseOnce(still: boolean, age: number, duration: number, cycles = 1) {
  if (still || age >= duration || age < 0) return 0;
  return sin((age / duration) * Math.PI * cycles) * sin((age / duration) * Math.PI);
}
/** Inner-symbol hover/poke impulse for Flow badges so the outer rounded-square frame stays steady. */
export function flowInteraction(p: AvatarPose, breath: number): { scaleDelta: number; rotateDelta: number } {
  if (p.still || p.state !== 'idle') return { scaleDelta: 0, rotateDelta: 0 };
  if (p.pokeAge !== undefined && p.pokeAge >= 0 && p.pokeAge < AVATAR_POKE_DURATION_SECONDS) {
    const u = p.pokeAge / AVATAR_POKE_DURATION_SECONDS;
    return {
      scaleDelta: sin(u * Math.PI) * 0.06,
      rotateDelta: sin(u * TAU) * 0.048,
    };
  }
  if (p.greeting) {
    return {
      scaleDelta: 0.03 + breath * 0.008,
      rotateDelta: 0,
    };
  }
  return { scaleDelta: 0, rotateDelta: 0 };
}
