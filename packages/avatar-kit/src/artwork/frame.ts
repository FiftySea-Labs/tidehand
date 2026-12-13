import { avatarPreset } from '../presets';
import type { AvatarLiveState } from '../state';
import { drawBauhaus } from './bauhaus';
import { drawDevice } from './device';
import { drawEditorial } from './editorial';
import { drawFauna } from './fauna';
import { drawFlow } from './flow';
import { drawFlowStyle } from './flow-styles';
import { drawGarden } from './garden';
import { drawOrigami } from './origami';
import { drawPixel } from './pixel';
import { TAU, sin, cos, mix, type AvatarPose } from './pose';
import { drawTide } from './shore';
import { drawSignal } from './signal';
import { VectorPen, type AvatarLayer } from './vector';

const signature = ['#e35a42', '#4686d9', '#329b81', '#567cc5', '#419970', '#d75a4c', '#e46941', '#6485b2'];
const pixelColors = ['#48a271', '#8b69d0', '#f8bc3e', '#d75843', '#5999cd', '#efa82b', '#b6566c', '#479da2'];
// Keep moving stems, hands, and antennae inside the source artboard at full excursion.
const opticalFit: Record<string, number> = {
  fourleaf: 0.965,
  bellflower: 0.93,
  sunflower: 0.96,
  custard: 0.915,
  satellite: 0.9,
  saturn: 0.96,
};

export interface AvatarFrameOptions {
  state: AvatarLiveState;
  dark: boolean;
  size: number;
  hero?: boolean;
  still?: boolean;
  /** Elapsed animation time and age of the current transition, in seconds. */
  t?: number;
  age?: number;
  previous?: AvatarLiveState;
}

export function avatarFrame(id: string, options: AvatarFrameOptions): readonly AvatarLayer[] {
  const preset = avatarPreset(id);
  if (!preset) throw new RangeError('Unknown avatar ID ' + id);
  const { group, index } = preset;
  const { dark, size, hero = false, still = false, state } = options;
  const previous = still ? state : (options.previous ?? state);
  const age = still ? 100 : (options.age ?? 100);
  const t = still ? 0 : (options.t ?? 0);
  const effort = still ? 0 : hero ? 1 : 0.63;
  const think = state === 'thinking',
    work = state === 'working';
  let dx = 0,
    dy = 0;
  if (think) {
    dx = still ? 3 : 4.35 * Math.tanh(2.9 * cos((TAU * t) / 4.1)) * effort;
    dy = -3.1 + (still ? 0 : cos((TAU * t) / 2.05) * 0.95);
  } else if (work) {
    const f = (t / 1.2) % 1;
    dx = still ? 0 : 4.3 * effort * (f < 0.8 ? -1 + (2 * f) / 0.8 : cos((f - 0.8) * Math.PI * 5));
    dy = 2.7 + (still ? 0 : 0.85 * sin((t * TAU) / 0.6));
  } else if (state === 'waiting') dy = -1.7;
  const elapsed = t % (think ? 3.95 : 6.65);
  const blink =
    !still && (think || work || (hero && state === 'idle')) ? Math.max(0, 1 - Math.abs(elapsed - 2.88) / 0.112) : 0;
  let color = (group === 'pixel' ? pixelColors : signature)[index];
  if (dark) color = mix(color, '#ffffff', 0.19);
  const p: AvatarPose = {
    color,
    ink: '#24252a',
    cream: '#fffaf2',
    dark,
    hero,
    still,
    size,
    index,
    state,
    t,
    age,
    dx,
    dy,
    blink,
    effort,
    previous,
  };
  const c = new VectorPen();
  const k = opticalFit[id] ?? 1;
  if (k !== 1) {
    c.translate(50, 50);
    c.scale(k, k);
    c.translate(-50, -50);
  }
  switch (group) {
    case 'shore':
      drawTide(c, p, index);
      break;
    case 'woods':
    case 'ocean':
      drawFauna(c, p, index + (group === 'woods' ? 0 : 8));
      break;
    case 'garden':
    case 'breakfast':
      drawGarden(c, p, index + (group === 'garden' ? 0 : 8));
      break;
    case 'retro':
    case 'space':
      drawDevice(c, p, index + (group === 'retro' ? 0 : 8));
      break;
    case 'pixel':
      drawPixel(c, p, index);
      break;
    case 'editorial-people':
    case 'editorial-desk':
      drawEditorial(c, p, index + (group === 'editorial-people' ? 0 : 8));
      break;
    case 'origami-fauna':
    case 'origami-craft':
      drawOrigami(c, p, index + (group === 'origami-fauna' ? 0 : 8));
      break;
    case 'bauhaus-masks':
    case 'bauhaus-totems':
      drawBauhaus(c, p, index + (group === 'bauhaus-masks' ? 0 : 8));
      break;
    case 'signal-modules':
    case 'signal-meters':
      drawSignal(c, p, index + (group === 'signal-modules' ? 0 : 8));
      break;
    case 'control':
    case 'triggers':
    case 'content':
    case 'delivery':
      drawFlow(c, p, index + { control: 0, triggers: 8, content: 16, delivery: 24 }[group]);
      break;
    case 'flow-editorial':
      drawFlowStyle(c, p, 'editorial', index);
      break;
    case 'flow-origami':
      drawFlowStyle(c, p, 'origami', index);
      break;
    case 'flow-bauhaus':
      drawFlowStyle(c, p, 'bauhaus', index);
      break;
    case 'flow-signal':
      drawFlowStyle(c, p, 'signal', index);
      break;
  }
  return c.layers;
}
