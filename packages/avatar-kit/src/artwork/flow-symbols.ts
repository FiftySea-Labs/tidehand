import type { AvatarPreset } from '../presets';
import type { studioPen } from './shapes';

type SymbolPen = ReturnType<typeof studioPen> & {
  a: string;
  b: string;
  strong: string;
  w: string;
  f: number;
  turn: number;
};

export const flowSymbols: Partial<Record<AvatarPreset['id'], (pen: SymbolPen) => void>> = {
  pause({ disk, rect, a, w, f }) {
    disk(50, 50, 34, a);
    for (const x of [34, 55]) rect(x, 32 - f * 3, 11, 36 + 6 * f, 4, w);
  },
  retry({ path, line, a, strong, f }) {
    path('M24 39A29 29 0 1 1 22 60', a, 9);
    path('M15 17L19 45L46 39Z', strong);
    line(48, 36, 48, 52, 6, strong);
    line(48, 52, 59 + f * 4, 58, 6, strong);
  },
  sliders({ line, disk, b, strong, a, f }) {
    for (const [i, x] of [36, 65, 48].entries()) {
      const y = 26 + 24 * i;
      line(18, y, 82, y, 7, b);
      disk(x + f * (i === 1 ? -10 : 10), y, 10, i === 1 ? strong : a);
    }
  },
  stack({ path, local, strong, a, b, f }) {
    for (const [i, col] of [strong, a, b].entries())
      local(50, 67 - i * (17 + 2 * f), 0, () => path('M-36 0L0 -17L36 0L0 17Z', col));
  },
  nightfall({ path, local, a, strong, f }) {
    path('M49 15C-1 18 10 96 62 82Q81 77 86 54C60 75 28 40 49 15', a);
    local(66, 30, f * 0.3, () => path('M0 -16L5 -5L16 0L5 5L0 16L-5 5L-16 0L-5 -5Z', strong));
  },
  location({ oval, path, disk, b, a, w, f }) {
    oval(50, 79, 25, 6, b);
    path(`M50 ${78 - f * 5}C-45 -5 145 -5 50 ${78 - f * 5}Z`, a);
    disk(50, 41, 12, w);
  },
  hourglass({ path, rect, line, a, b, strong, f }) {
    path('M25 20H75Q75 40 56 50Q75 60 75 80H25Q25 60 44 50Q25 40 25 20Z', b);
    for (const y of [15, 77]) rect(19, y, 62, 8, 4, strong);
    path('M35 32H65L50 49ZM32 77L50 63L68 77Z', a);
    line(50, 49, 50, 57 + 5 * f, 5, a);
  },
  tap({ disk, path, a, b, strong, f }) {
    disk(40, 37, 22 + f * 4, b);
    disk(40, 37, 13, strong);
    path('M34 62V37A7 7 0 0 1 48 37V49L73 54Q81 56 79 66L75 83H35L17 60Q18 51 25 55Z', a);
  },
  microphone({ rect, line, path, a, strong, w, f }) {
    rect(35, 13, 30, 47, 15, a);
    line(42, 31, 49 + f * 5, 31, 5, w);
    path('M24 45C24 78 76 78 76 45M50 71V83M37 83H63', strong, 7);
  },
  film({ rect, path, local, strong, w, a, f }) {
    rect(12, 23, 76, 54, 7, strong);
    rect(17, 35, 66, 30, 2, a);
    for (const y of [27, 68]) for (let i = 0; i < 5; i++) rect(18 + 14 * i + f * 3, y, 8, 5, 1, w);
    local(50, 50, 0, () => path('M-8 -11L12 0L-8 11Z', w));
  },
  waveform({ line, a, strong, f }) {
    for (const [i, h] of [8, 20, 12, 31, 16, 23, 6].entries()) {
      const x = 14 + 12 * i,
        r = h * (1 + f * (i % 2 ? -0.15 : 0.24));
      line(x, 50 - r, x, 50 + r, 7, i % 2 ? strong : a);
    }
  },
  table({ rect, line, a, b, w, strong, f }) {
    rect(14, 18, 72, 64, 8, a);
    rect(20, 36, 60, 40, 3, w);
    rect(42, 38, 35 + f * 3, 15, 2, b);
    line(39, 37, 39, 76, 5, strong);
    line(20, 56, 80, 56, 5, strong);
  },
  download({ rect, path, line, b, a, strong, f }) {
    rect(15, 58, 70, 23, 6, b);
    rect(22, 68, 56, 6, 3, strong);
    line(50, 17, 50, 54 + 5 * f, 10, a);
    path(`M30 ${37 + 5 * f}l20 20l20 -20`, a, 9);
  },
  print({ rect, disk, a, b, strong, w, f }) {
    rect(28, 14, 44, 26, 4, b);
    rect(13, 31, 74, 39, 8, a);
    disk(74, 43, 4, w);
    rect(23, 52, 54, 11, 4, strong);
    rect(29, 57, 42, 24 + 4 * f, 2, w);
    rect(36, 65, 28, 5, 2, strong);
  },
  broadcast({ rect, path, line, a, b, strong, f }) {
    line(31, 55, 38, 79, 13, strong);
    rect(12, 35, 40, 25, 8, b);
    path('M35 35L72 16V79L35 60Z', a);
    line(81, 38, 84 + 3 * f, 57, 6, strong);
  },
  share({ disk, path, a, strong, b, f }) {
    path('M72 25L26 50L72 75', b, 9);
    for (const y of [25, 75]) disk(72, y, 11 + f * 2, a);
    disk(26, 50, 12, strong);
  },
  code({ path, line, a, strong, f }) {
    path('M32 32L14 50L32 68M68 32L86 50L68 68', a, 9);
    line(57 + f * 3, 20, 43 - f * 3, 80, 8, strong);
  },
  branch({ disk, path, a, b, strong, w, f }) {
    path('M29 26V75M29 68C29 41 71 67 71 25', b, 8);
    for (const [x, y] of [
      [29, 25],
      [29, 75],
      [71, 25],
    ]) {
      disk(x, y, 12, x === 71 ? strong : a);
      disk(x, y, 5 + f, w);
    }
  },
  build({ path, disk, strong, a, w, f, local }) {
    local(49, 48, 0.12 * f, () => {
      path('M-9 3L-5 -4C-10 -23 4 -37 21 -31L8 -18L20 -6L33 -19C39 -1 20 10 6 9L-16 33C-26 42 -41 28 -30 17Z', a);
      disk(-21, 24, 7, strong);
      disk(-21, 24, 3, w);
    });
  },
  'test-lab'({ path, line, disk, a, strong, w, f }) {
    path('M40 20V40L18 74Q15 82 25 82H75Q85 82 82 74L60 40V20', strong, 6);
    line(33, 17, 67, 17, 8, strong);
    path(`M26 76L39 ${55 + f * 4}Q50 60 61 ${55 - f * 4}L74 76Z`, a);
    disk(46, 67, 4, w);
    disk(52, 45 - f * 6, 5, a);
  },
  bug({ line, disk, rect, a, strong, b, f }) {
    for (const k of [-1, 1]) {
      line(50, 32, 50 + k * 17, 15, 6, strong);
      for (const y of [40, 56, 72]) line(50, y, 50 + k * 33, y + f * 6 * k, 6, strong);
    }
    disk(50, 35, 16, strong);
    rect(27, 36, 46, 46, 18, a);
    line(50, 48, 50, 78, 5, b);
  },
  deploy({ path, disk, a, strong, b, w, f }) {
    path('M34 40Q16 45 16 72L34 64M66 40Q84 45 84 72L66 64', strong);
    path('M50 12Q24 29 34 65H66Q76 29 50 12', a);
    disk(50, 39, 9, w);
    path(`M40 70H60L50 ${85 + 4 * f}Z`, b);
  },
  plug({ line, path, rect, a, strong, f }) {
    for (const x of [37, 63]) line(x, 18, x, 41, 8, strong);
    path(`M50 59Q50 82 ${70 + f * 6} 81`, strong, 8);
    rect(24, 35, 52, 31, 13, a);
    rect(18, 32, 64, 10, 4, strong);
  },
  'package-tag'({ path, disk, line, a, w, strong, f }) {
    path('M17 17H50L86 53L53 86L17 50Z', a);
    disk(34, 34, 7, w);
    line(44, 62, 62 + f * 3, 44, 7, strong);
  },
  heartbeat({ path, a, strong, f }) {
    path('M50 84C-24 37 30 1 50 28C70 1 124 37 50 84Z', a);
    path(`M13 51H35L44 ${37 - 4 * f}L55 64L63 51H87`, strong, 6);
  },
  gauge({ path, local, line, disk, strong, a, b, f }) {
    path('M18 65A33 33 0 1 1 82 65', b, 10);
    path('M18 65A33 33 0 0 1 50 23', a, 10);
    local(50, 56, 0.7 + f * 0.65, () => line(0, 0, 0, -25, 7, strong));
    disk(50, 56, 9, strong);
    line(36, 79, 64, 79, 6, a);
  },
  shield({ path, a, w, f }) {
    path('M50 12L82 24Q85 69 50 87Q15 69 18 24Z', a);
    path(`M34 49L46 60L66 ${37 - f * 6}`, w, 8);
  },
  lock({ path, rect, line, disk, a, strong, w, f }) {
    path('M30 47V37C30 10 70 10 70 37V47', strong, 9);
    rect(18, 39, 64, 44, 9, a);
    disk(50, 56, 7, w);
    line(50, 56, 50, 70 + 3 * f, 6, w);
  },
  radar({ disk, line, local, a, b, w, strong, turn, f }) {
    disk(50, 50, 35, a);
    disk(50, 50, 28, w);
    disk(50, 50, 19, b);
    local(50, 50, turn + f * 0.3, () => line(0, 0, 21, -21, 6, strong));
    disk(50, 50, 6, strong);
    disk(31, 55, 5, a);
  },
  watch({ path, disk, a, strong, w, f }) {
    path('M10 50Q50 -7 90 50Q50 107 10 50Z', a);
    disk(50, 50, 21, w);
    disk(50 + f * 6, 50, 13, strong);
    disk(54 + f * 6, 45, 4, w);
  },
  logs({ rect, disk, a, b, strong, f }) {
    rect(16, 14, 68, 72, 8, b);
    for (let i = 0; i < 3; i++) {
      disk(30, 31 + 19 * i, 5, strong);
      rect(42, 27 + i * 19, i === 2 ? 19 + 6 * f : 29, 8, 4, a);
    }
  },
  alert({ path, line, disk, a, w, f }) {
    path('M44 17Q50 6 56 17L88 72Q93 82 81 82H19Q7 82 12 72Z', a);
    line(50, 36, 50, 54 + f * 3, 9, w);
    disk(50, 68, 5, w);
  },
};
