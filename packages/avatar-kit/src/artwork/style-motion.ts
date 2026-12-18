import type { AvatarStyleId } from '../presets';
import { type AvatarPose, flowInteraction, pulseOnce, sin, TAU } from './pose';
import type { VectorPen } from './vector';

type Style = Exclude<AvatarStyleId, 'default'>;

// Timings in seconds. Each two-beat work cycle also drives the moving parts.
const timing = {
  editorial: { idle: 3.6, think: 2.9, cycle: 1.96 },
  origami: { idle: 3.4, think: 2.8, cycle: 1.6 },
  bauhaus: { idle: 3.8, think: 3, cycle: 2 },
  signal: { idle: 3.2, think: 2.6, cycle: 1.54 },
};

export function styleMotion(p: AvatarPose, style: Style, stillPhase = 0.35) {
  const { state, hero, still, t, age } = p;
  const period = timing[style];
  // A poke already has its own lift and rotation.
  const idle = !still && hero && state === 'idle' && p.pokeAge === undefined;
  const idleBreath = idle ? sin((TAU * t) / period.idle) : 0;
  const strength = hero ? 1 : 0.84;
  const sway = !still && state === 'thinking' ? sin((TAU * t) / period.think) * strength : 0;
  const phase = still ? stillPhase : (t / period.cycle) % 1;
  const beat = !still && state === 'working' ? sin(2 * TAU * phase) * strength : 0;
  const pop = state === 'done' && !p.greeting ? pulseOnce(still, age, 0.62) : 0;
  const peek = state === 'waiting' ? pulseOnce(still, age, 0.56) : 0;
  const shake = state === 'error' ? pulseOnce(still, age, 0.46, 3) : 0;
  return { idleBreath, sway, phase, beat, pop, peek, shake };
}

/** Apply motion inside the already painted badge. Leave its two frame layers fixed. */
export function beginFlowSymbol(c: VectorPen, p: AvatarPose, style: Style) {
  const motion = styleMotion(p, style, 0.38);
  const { idleBreath, sway, beat, pop, peek, shake } = motion;
  const interact = flowInteraction(p, idleBreath);
  const off = p.state === 'offline';
  const mechanical = style === 'signal' || style === 'bauhaus';
  const lift = idleBreath * (mechanical ? 2.6 : 3.4) + beat * 2.6 + pop * 4 + peek * 3.6;
  const tilt = mechanical ? 0 : idleBreath * 0.046 + sway * 0.085 + beat * 0.04;
  const scale =
    1 + idleBreath * 0.046 + beat * 0.046 + pop * 0.08 + peek * 0.045 + interact.scaleDelta * 1.45 - (off ? 0.04 : 0);
  c.save();
  c.translate(50 + shake * 4.6 + sway * (mechanical ? 4.2 : 3.2), 50 - lift + (off ? 2.2 : 0));
  c.rotate(tilt + (p.state === 'error' && style !== 'signal' ? -0.06 + shake * 0.07 : 0) + interact.rotateDelta * 1.6);
  c.scale(scale, scale);
  c.translate(-50, -50);
  return motion;
}
