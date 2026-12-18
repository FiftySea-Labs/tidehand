import type { CompanionArt } from './companion';

export const weather: CompanionArt = {
  sunbeam({ local, line, disk, face, sway }) {
    for (let i = 0; i < 10; i++)
      local(50, 50, (i * Math.PI) / 5 + sway * 0.12, () => line(0, -35, 0, -41, 7, '#ed912b'));
    disk(50, 50, 28, '#ffca42');
    face(50, 49, 13);
  },
  raincloud({ line, disk, rect, face, sway }) {
    for (const x of [27, 50, 73]) line(x, 73, x - 4, 82 + sway * 3, 6, '#3685cd');
    disk(47, 38, 24, '#91c4ed');
    disk(70, 44, 17, '#91c4ed');
    rect(8, 31, 84, 34, 17, '#91c4ed');
    face(50, 46, 15);
  },
  snowman({ disk, rect, path, face }) {
    disk(50, 53, 36, '#8bbace');
    disk(50, 53, 32, '#e6f7ff');
    rect(27, 11, 46, 23, 8, '#488f9e');
    rect(19, 26, 62, 10, 5, '#23546e');
    path('M63 76L86 85', '#c4443a', 10);
    rect(21, 71, 58, 12, 6, '#eb6549');
    face(50, 52, 16);
  },
  thunder({ path, rect, disk, face, cream }) {
    path('M45 54L32 75H49L43 94L72 66H56L65 54Z', '#ecac27');
    disk(51, 37, 25, '#8971c3');
    rect(8, 29, 84, 32, 16, '#8971c3');
    face(50, 40, 16, cream);
  },
  raindrop({ path, oval, face, cream }) {
    path('M50 9C42 24 16 39 16 58C16 101 84 101 84 58C84 39 58 24 50 9', '#55a8ec');
    oval(34, 42, 4, 9, cream, 0.66);
    face(50, 60, 15);
  },
  rainbow({ path, disk, face }) {
    for (const [i, col] of ['#ed6859', '#ffbb45', '#5eb796', '#688adb'].entries()) {
      const r = 39 - i * 8;
      path(`M${50 - r} 61a${r} ${r} 0 0 1 ${r * 2} 0`, col, 9);
    }
    for (const x of [27, 73]) disk(x, 65, 19, '#d1e4fa');
    path('M27 73Q50 87 73 73L73 55Q50 43 27 55Z', '#d1e4fa');
    face(50, 65, 18);
  },
  breeze({ rect, face, sway }) {
    for (const [i, width] of [82, 71, 53, 34, 17].entries()) {
      rect(
        50 - width / 2 + Math.sin(i * 2 + sway) * 5,
        15 + i * 15,
        width,
        17,
        9,
        ['#58beba', '#96dfd7', '#7ad0cb', '#449fba', '#3a8498'][i],
      );
    }
    face(50, 40, 15);
  },
  crescent({ path, star, face, sway }) {
    path('M52 11C-9 8 -5 98 57 87Q83 84 91 56C59 76 29 40 52 11', '#ffc447');
    star(71, 30, 14 + 2 * sway, '#ec8440');
    star(88, 43, 6, '#edb42b');
    face(33, 55, 11);
  },
};
