import type { AvatarPreset } from '../presets';
import { flowSymbols } from './flow-symbols';
import { drawPerson } from './people';
import { type AvatarPose, flowInteraction, mix, TAU, sin, cos } from './pose';
import { studioPen } from './shapes';
import type { VectorPen } from './vector';

// Original badges use four eight-symbol rows. Additional symbols are keyed by stable preset ID.
const rowOffsets: Partial<Record<AvatarPreset['group'], number>> = {
  control: 0,
  triggers: 8,
  content: 16,
  delivery: 24,
};
const toneIndex = { coral: 4, cobalt: 0, sage: 2, amber: 3, violet: 1, teal: 6, rose: 7, ink: 5 };

export function drawFlow(c: VectorPen, p: AvatarPose, preset: AvatarPreset) {
  const portrait = preset.group === 'people';
  const symbol = flowSymbols[preset.id];
  const offset = rowOffsets[preset.group];
  const n = offset !== undefined && preset.index < 8 ? offset + preset.index : -1;
  if (!portrait && !symbol && n === -1) throw new RangeError('Missing Flow symbol ' + preset.id);
  const pen = studioPen(c);
  const { rect: R, disk: D, path: P, oval: O, line: L, local: T } = pen;
  const { state: s, dark, size, age, still, effort } = p;
  const accent = ['#2b73c2', '#7856c9', '#248779', '#d36c24', '#c74e4c', '#4b68b8', '#18869c', '#ac5181'];
  const order = [
    [0, 1, 2, 3, 4, 5, 6, 7],
    [5, 3, 4, 0, 7, 1, 2, 3],
    [6, 3, 5, 1, 2, 4, 0, 7],
    [1, 0, 2, 5, 3, 7, 6, 4],
  ];
  const base = accent[portrait || symbol ? toneIndex[preset.tone] : order[n >> 3][n % 8]];
  const a = dark ? mix(base, '#ffffff', 0.34) : base;
  const b = dark ? mix(base, '#ffffff', 0.05) : mix(base, '#ffffff', 0.48);
  const w = dark ? '#1e2230' : '#ffffff',
    strong = dark ? mix(a, '#ffffff', 0.65) : mix(a, '#14233b', 0.6);
  const bg = dark ? mix(base, '#141619', 0.77) : mix(base, '#ffffff', 0.875);
  const rim = mix(bg, a, 0.21);
  const work = s === 'working',
    think = s === 'thinking',
    wait = s === 'waiting',
    success = s === 'done',
    err = s === 'error';
  const t = still ? 0 : p.t,
    ph = still ? 0.44 : (t / 1.68) % 1,
    spin = ph * TAU;
  const idleBreath = p.hero && s === 'idle' && !still ? sin((t * TAU) / 4.6) : 0;
  const pulse = still || age > 0.58 ? 0 : sin((age / 0.58) * Math.PI) ** 2;
  const step = work ? ph : think ? 0.5 + 0.25 * sin(t * 1.9) : 0.5 + 0.06 * idleBreath;
  const f = still
    ? 0
    : work
      ? sin(spin) * effort
      : think
        ? sin(2.1 * t) * 0.44 * effort
        : wait
          ? pulse
          : err
            ? -pulse
            : 0.14 * idleBreath;
  const turn = work && !still ? spin : idleBreath * 0.08;
  const v = (work || think) && !still ? (work ? 1 : 0.4) * effort : 0;
  const A = (x: number, y: number, r: number, u: number, h: number, color: string, width = 6) => {
    c.beginPath();
    c.arc(x, y, r, u, h);
    c.strokeStyle = color;
    c.lineWidth = width;
    c.stroke();
  };
  const J = (x: number, y: number, r: number, col = a) => {
    R(x - r, y - r, r * 2, r * 2, r * 0.62, col);
    if (r >= 10) D(x, y, r * 0.36, w);
  };
  const arrow = (x: number, y: number, angle: number, col = a, z = 1) =>
    T(x, y, angle, () => {
      c.scale(z, z);
      P('M-9 -9L1 0L-9 9', col, 6.6);
    });
  const point = (x: number, y: number, r = 4) => {
    if (work || think) {
      D(x, y, r + 2.5, bg);
      D(x, y, r, strong);
    }
  };
  R(3, 3, 94, 94, 26, rim);
  R(
    3 + Math.max(1.4, 74 / size),
    3 + Math.max(1.4, 74 / size),
    94 - 2 * Math.max(1.4, 74 / size),
    94 - 2 * Math.max(1.4, 74 / size),
    25,
    bg,
  );
  const interact = flowInteraction(p, idleBreath);
  c.save();
  c.translate(50, 50 - idleBreath * 0.7);
  const scale =
    (size <= 32 ? 0.97 : 0.92) *
    (1 + (success ? 0.08 : err ? -0.05 : 0) * pulse + idleBreath * 0.016 + interact.scaleDelta);
  c.rotate((err ? -0.08 * pulse : idleBreath * 0.015) + interact.rotateDelta);
  c.scale(scale, scale);
  c.translate(-50, -50);
  switch (n) {
    case 0:
      P('M26 29H56Q73 29 73 46V71', b, 8);
      J(25, 29, 12);
      J(73, 71, 12, strong);
      T(56, 30, Math.PI / 4 + f * 0.15, () => R(-7, -7, 14, 14, 3, a));
      if (work || think) point(73, 43 + 14 * step);
      break;
    case 1:
      P('M25 50H32C50 50 43 26 62 26H75M32 50C50 50 43 74 62 74H75', b, 7);
      J(26, 50, 12, strong);
      D(72, 26, 11, a);
      D(72, 74, 11, a);
      point(54 + 16 * step, 74);
      break;
    case 2:
      P('M24 26C51 26 39 50 60 50H76M24 74C51 74 39 50 60 50', b, 7);
      D(26, 26, 10, a);
      D(26, 74, 10, a);
      J(72, 50, 12, strong);
      point(33 + 19 * step, 27 + 21 * step);
      break;
    case 3:
      T(50, 50, turn + f * 0.25, () => {
        A(0, 0, 26, -2.96, 1.38, a, 8);
        arrow(5, 26, Math.PI, strong);
        A(0, 0, 26, 1.92, 2.86, b, 8);
        D(0, 0, 7, strong);
      });
      break;
    case 4:
      R(17, 19, 66, 11, 5, strong);
      P('M20 35H80L57 59V74L43 81V59Z', a);
      L(36, 41, 63, 41, 5, b);
      point(50, 42 + 22 * step, 4.6);
      break;
    case 5:
      for (let i = 0; i < 3; i++) {
        const y = 28 + i * 22;
        R(18, y - 4, 64, 8, 4, b);
        J([30, 68, 44][i] + f * [9, -12, 7][i], y, 9, i === 1 ? strong : a);
      }
      break;
    case 6:
      T(50, 50, Math.PI / 4 + f * 0.1, () => R(-25, -25, 50, 50, 8, a));
      P('M39 49L48 58L62 42', w, 7);
      D(17, 50, 5.5, strong);
      D(83, 50, 5.5, strong);
      break;
    case 7:
      P('M19 26C57 26 43 74 77 74', b, 8);
      arrow(79, 74, 0, b);
      P('M19 74C57 74 43 26 77 26', a, 8);
      arrow(79, 26, 0, strong);
      point(23 + 52 * step, 74 - 48 * step);
      break;
    case 8:
      D(50, 55, 29, a);
      D(50, 55, 21, w);
      R(40, 15, 20, 8, 3, strong);
      R(46, 19, 8, 9, 3, strong);
      L(70, 34, 76, 27, 7, b);
      T(50, 55, turn + 0.74 + f * 0.18, () => L(0, 0, 0, -15, 5.5, strong));
      D(50, 55, 4.8, a);
      break;
    case 9:
      T(50, 20, f * 0.29, () => {
        D(0, 53, 9, strong);
        D(0, 3, 6.5, strong);
        P('M-28 48Q-31 44 -25 39Q-21 35 -21 25C-21 -2 21 -2 21 25Q21 36 26 40Q31 46 26 49H-26Z', a);
        P('M-12 24Q-11 16 -4 14', w, 4.5);
      });
      break;
    case 10:
      R(18, 24, 64, 57, 11, a);
      R(23, 39, 54, 36, 7, w);
      for (const x of [33, 67]) L(x, 19, x, 30, 7, strong);
      for (const x of [34, 50, 66]) for (const y of [49, 64]) R(x - 4.6, y - 4.6, 9.2, 9.2, 2.4, b);
      D(work ? 34 + 16 * Math.floor(step * 3) : 50, 49, 6.9, a);
      break;
    case 11:
      R(15, 28, 70, 49, 9, a);
      P('M16 67L47 44Q50 42 53 44L84 67Q84 77 75 77H24Q16 77 16 67', b);
      T(50, 29, 0, () => {
        c.scale(1, 1 - 0.36 * f);
        P('M-34 3Q-34 -2 -25 -2H25Q34 -2 34 3L4 26Q0 29 -4 26Z', a);
        P('M-30 7L0 29L30 7', w, 4.4);
      });
      break;
    case 12:
      T(50, 50, f * 0.072, () => {
        P('M1 -35H23L5 -7H26L-11 36L-4 6H-26Z', a);
        P('M-4 6H9L-11 36Z', strong);
      });
      L(20, 26, 25, 32 + 3 * f, 5, b);
      L(75, 66, 80, 73 - 2 * f, 5, b);
      break;
    case 13:
      T(50, 51, turn + f * 0.13, () => {
        for (let k = 0; k < 3; k++)
          T(0, 0, (k * TAU) / 3, () => {
            A(0, -21, 11, 0.18, 5.3, k === 0 ? strong : a, 6.5);
            L(3, -11, 11, 8, 6.5, k === 0 ? strong : a);
          });
      });
      break;
    case 14:
      D(50, 50, 8, strong);
      L(50, 51, 50, 79, 6, strong);
      for (const side of [0, Math.PI]) {
        for (const r of [19, 31]) A(50, 50, r + f * 2.5, side - 0.8, side + 0.8, r === 19 ? a : b, 6.4);
      }
      break;
    case 15:
      for (let j = 0; j < 5; j++)
        T(50, 58, (j * Math.PI) / 4 - Math.PI / 2, () => L(0, -30 + f * 2, 0, -38, 5.7, strong));
      A(50, 58 - f * 3, 20, Math.PI, TAU, a, 9);
      P('M30 58A20 20 0 0 1 70 58Z', a);
      R(14, 58, 72, 6.5, 3.2, strong);
      R(28 + f * 3, 71, 44, 6, 3, b);
      break;

    case 16:
      R(24, 15, 51, 70, 8, a);
      P('M56 15L75 34H61Q56 34 56 29Z', b);
      for (let k = 0; k < 3; k++) R(34, 41 + k * 12, 32 - k * 4 + (k === 2 ? f * 6 : 0), 5.6, 2.8, w);
      break;
    case 17:
      R(15, 24, 34, 22, 6, strong);
      R(15, 31, 70, 46, 8, a);
      T(50, 36 - f * 4, 0, () => R(-28, 0, 56, 27, 4, w));
      P('M15 45Q15 42 20 42H80Q85 42 85 46L81 74Q80 78 75 78H25Q20 78 19 73Z', b);
      R(36, 51, 28, 6, 3, strong);
      break;
    case 18:
      for (let j = 0; j < 4; j++) T(50, 50, j * Math.PI * 0.5, () => P('M-30 -15V-24Q-30 -30 -24 -30H-15', strong, 6));
      R(32, 33, 6, 34, 2, a);
      R(43, 37, 5, 26, 2, b);
      R(53, 33, 7, 34, 2, a);
      R(65, 33, 4, 33, 2, b);
      R(16, 47 + f * 16, 68, 6, 3, strong);
      break;
    case 19:
      T(47 + f * 5, 46 - 3 * f, f * 0.12, () => {
        L(14, 14, 32, 32, 11, strong);
        D(0, 0, 27, a);
        D(0, 0, 19, w);
        A(1, 1, 11, Math.PI, 4.56, b, 5);
      });
      break;
    case 20:
      R(32, 36, 52, 36, 13, b);
      P('M58 68L73 81V68Z', b);
      R(15, 21, 59, 39, 14, a);
      P('M26 56V69L44 56Z', a);
      for (let j = 0; j < 3; j++) D(31 + 13 * j, 41 - 3 * v * sin(spin - j * 1.5), 4, w);
      break;
    case 21:
      T(51 + 4 * f, 47 - 4 * f, 0.75 + 0.1 * f, () => {
        R(-10, -33, 20, 56, 5, a);
        R(-10, -34, 20, 12, 4, strong);
        P('M-10 19H10L0 38Z', b);
        P('M-5 29H5L0 38Z', strong);
        L(-4, -14, -4, 13, 3.5, w);
      });
      R(22, 78, 54, 5, 2.5, strong);
      break;
    case 22:
      R(16, 23, 17, 56, 4, a);
      R(35, 16, 17, 63, 4, strong);
      R(19, 33, 11, 5, 1, w);
      R(38, 63, 11, 5, 1, w);
      T(77, 76, -0.33 + f * 0.11, () => {
        R(-10, -51, 19, 52, 4, b);
        R(-7, -42, 13, 6, 1, strong);
      });
      break;
    case 23:
      R(15, 21, 70, 58, 10, a);
      R(21, 27, 58, 45, 6, w);
      D(61 + 5 * f, 39 - f * 3, 7, b);
      P('M21 65L36 43L54 62L64 52L79 66V72H21Z', strong);
      P('M21 65L36 43L59 72H21Z', b);
      break;
    case 24:
      for (let j = 0; j < 3; j++) {
        const h = 64 - j * 18 + (j === 2 ? -4 * f : 0);
        R(22, h - 4, 56, 14, 0, j === 2 ? a : strong);
        O(50, h + 9, 28, 9, j === 2 ? a : strong);
        O(50, h - 4, 28, 9, j === 2 ? b : bg);
        D(66, h + 9, 3, w);
      }
      break;
    case 25:
      R(16, 76, 68, 5, 2.5, strong);
      for (let j = 0; j < 3; j++) {
        const ht = [25, 38, 53][j] + 8 * v * sin(spin - 1.5 * j);
        R(20 + j * 22, 71 - ht, 16, ht, 4, [b, a, strong][j]);
      }
      break;
    case 26:
      T(50, 50, turn, () => {
        for (let j = 0; j < 2; j++)
          T(0, 0, Math.PI * j, () => {
            const col = j === 0 ? a : strong;
            P('M-27 -4C-23 -30 5 -34 22 -18', col, 7);
            P('M23 -32V-16H7', col, 6);
          });
      });
      D(50, 50, 6, b);
      break;
    case 27:
      R(14, 41, 72, 29, 14, a);
      D(46, 40, 20, a);
      D(63, 46, 14, a);
      T(50, 53 - f * 6, 0, () => {
        L(0, 11, 0, -12, 6.8, w);
        arrow(0, -13, -Math.PI / 2, w, 1.05);
      });
      R(34, 76, 32, 5, 2.5, strong);
      break;
    case 28:
      P('M18 33L50 16L82 33V68L50 85L18 68Z', a);
      P('M18 33L50 16L82 33L50 50Z', b);
      P('M50 50L82 33V68L50 85Z', strong);
      T(0, 0, 0, () => {
        c.translate(f * 2, -f * 2);
        P('M30 27L38 22L70 39V55L62 59V44Z', w);
      });
      break;
    case 29:
      R(13, 22, 74, 56, 11, strong);
      R(13, 22, 74, 14, 8, a);
      R(13, 30, 74, 6, 1, a);
      D(23, 29, 2.85, w);
      D(32, 29, 2.85, w);
      P('M29 47L40 56L29 65', w, 6);
      R(48, 61, 16 + f * 5, 5.6, 2.8, b);
      break;
    case 30:
      T(50 + 4 * f, 50 - 4 * f, f * 0.08, () => {
        P('M-36 -4L34 -31L12 34L-6 10Z', a);
        P('M-6 10L34 -31L-13 6L-15 29L-2 15Z', strong);
        P('M-36 -4L34 -31L-13 6Z', b);
      });
      break;
    case 31:
      L(26, 20, 26, 80, 6, strong);
      R(14, 77, 26, 6, 3, strong);
      P(
        'M29 24C49 ' +
          (9 + f * 7) +
          ' 55 ' +
          (42 - f * 6) +
          ' 81 22L81 54C54 ' +
          (73 - f * 6) +
          ' 48 ' +
          (41 + f * 7) +
          ' 29 56Z',
        a,
      );
      P('M43 38L50 45L63 32', w, 5.5);
      break;
    default:
      if (portrait) {
        // Reserve the bottom rail for the live progress indicator.
        c.translate(50, think || work ? 46 : 50);
        c.scale(0.88, 0.88);
        c.translate(-50, -50);
        drawPerson(c, p);
      } else symbol?.({ ...pen, a, b, strong, w, f, turn });
  }
  c.restore();
  if (think) for (let j = 0; j < 3; j++) D(41 + 9 * j, 89, 2.8 + (still ? 0 : 0.8 * cos(t * 4 - j * 1.6)), strong);
  if (work) {
    R(30, 86, 40, 5, 2.5, b);
    R(still ? 42 : 42 + 11 * cos(spin), 86, 16, 5, 2.5, strong);
  }
}
