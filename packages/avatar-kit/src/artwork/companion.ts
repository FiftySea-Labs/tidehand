import type { AvatarPreset } from '../presets';
import { type AvatarPose, pulseOnce, sin, TAU } from './pose';
import { studioPen } from './shapes';
import type { VectorPen } from './vector';

export type CompanionArt = Partial<Record<AvatarPreset['id'], (pen: ReturnType<typeof companionPen>) => void>>;

export function companionPen(c: VectorPen, p: AvatarPose) {
  const pen = studioPen(c);
  const { local, path, oval, disk } = pen;
  const { ink, cream, state, age, still } = p;
  const lift =
    state === 'done'
      ? pulseOnce(still, age, 0.65, 2)
      : state === 'waiting'
        ? pulseOnce(still, age, 0.5)
        : state === 'error'
          ? -pulseOnce(still, age, 0.4)
          : 0;
  const wave = state === 'working' ? sin((TAU * p.t) / 1.35) : state === 'thinking' ? 0.65 * sin((TAU * p.t) / 3.1) : 0;
  const sway = wave * p.effort + lift;
  c.translate(50, 55 - 2.4 * lift);
  c.rotate(0.052 * sway);
  c.translate(-50, -55);

  function face(x: number, y: number, gap = 14, color = ink) {
    const asleep = state === 'offline';
    const happy = state === 'done';
    const worried = state === 'error';
    const round = state === 'waiting' || state === 'thinking';
    const scale = Math.min(1, gap / 13);
    local(x + p.dx * 0.55, y + p.dy * 0.55, 0, () => {
      for (const side of [-1, 1]) {
        local(side * gap, 0, 0, () => {
          c.scale(scale, scale);
          if (asleep || p.blink > 0.84) path('M-4 0Q0 4 4 0', color, 3.6);
          else if (happy) path('M-5 1Q0 -7 5 1', color, 3.8);
          else {
            const height = (state === 'working' ? 3.4 : round ? 6.4 : 5.5) * (1 - p.blink * 0.82);
            oval(0, 0, 4.4, height, color);
            if (worried) pen.line(-4, -9 - side * 1.6, 4, -9 + side * 1.6, 2.8, color);
            if (p.size > 28 && height > 4) disk(1.3, -1.8, 1.35, color === cream ? ink : cream);
          }
        });
      }
      c.scale(scale, scale);
      if (round) oval(0, 5, 2.7, 3.3, color);
      else if (happy) path('M-5 3H5Q4 10 0 10Q-4 10 -5 3Z', color);
      else if (!asleep) path(worried ? 'M-4 7Q0 2 4 7' : 'M-4 4Q0 8 4 4', color, 2.8);
    });
  }
  function star(x: number, y: number, r: number, color: string) {
    local(x, y, 0, () => {
      c.scale(r / 10, r / 10);
      path('M0 -10Q2 -2 10 0Q2 2 0 10Q-2 2 -10 0Q-2 -2 0 -10Z', color);
    });
  }
  return { ...pen, face, star, ink, cream, sway };
}
