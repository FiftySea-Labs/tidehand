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
