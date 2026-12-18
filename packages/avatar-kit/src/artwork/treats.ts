import type { CompanionArt } from './companion';

export const treats: CompanionArt = {
  bagel({ disk, oval, face, cream }) {
    disk(50, 51, 40, '#bf7437');
    disk(50, 48, 38, '#efae57');
    oval(50, 41, 12, 10, '#9e5127');
    oval(50, 44, 10, 7, '#ffe7be');
    for (const x of [22, 33, 49, 66, 78]) oval(x, 20 + Math.abs(50 - x) * 0.55, 2, 4, cream, x);
    face(50, 61, 16);
  },
  'milk-carton'({ path, rect, face, cream }) {
    rect(32, 11, 40, 12, 3, '#5286cc');
    path('M32 20H72L84 37V88H16V37Z', '#8bbceb');
    path('M32 20H72L63 37H16Z', '#d7e9fc');
    path('M63 37H84V88H63Z', '#4779b7');
    path('M16 58Q27 48 40 58T63 58V80H16Z', cream);
    face(40, 65, 11);
  },
  avocado({ path, oval, face }) {
    path('M50 9C73 9 68 31 83 52C102 107 -2 107 17 52C32 31 27 9 50 9', '#3b8753');
    path('M50 15C67 15 65 35 77 54C92 97 8 97 23 54C35 35 33 15 50 15', '#c7e276');
    oval(50, 66, 15, 14, '#a65b36');
    oval(45, 61, 5, 3, '#da9355', -0.6);
    face(50, 39, 11);
  },
  'steamed-bun'({ path, oval, face }) {
    oval(50, 76, 38, 9, '#d2975e');
    path('M42 23L55 18L61 26C103 39 105 82 50 82C-5 82 -3 39 42 23', '#f9d7a6');
    path('M35 30L45 36L50 26L55 36L66 31', '#d28c54', 4);
    face(50, 56, 16);
    for (const x of [24, 76]) oval(x, 63, 5, 3, '#f3a287');
  },
  cupcake({ path, disk, rect, face }) {
    path('M16 49H84L75 87H25Z', '#d65273');
    path('M24 52H76L70 87H30Z', '#f495a6');
    rect(10, 36, 80, 20, 10, '#ffd1ce');
    rect(20, 24, 60, 17, 9, '#fcaaa9');
    disk(50, 18, 9, '#d53250');
    face(50, 68, 13);
  },
  popsicle({ rect, path, face }) {
    rect(43, 61, 14, 32, 6, '#cf9357');
    rect(21, 10, 58, 64, 18, '#2a9998');
    rect(21, 10, 52, 60, 18, '#73daca');
    path('M32 31Q32 20 43 20', '#dffff2', 5);
    face(49, 48);
  },
  cookie({ path, disk, face }) {
    path('M55 11Q51 26 66 28Q65 43 89 43C103 97 22 110 11 59Q5 13 55 11', '#e7a152');
    for (const [x, y] of [
      [28, 35],
      [45, 25],
      [27, 72],
      [57, 78],
      [76, 66],
    ])
      disk(x, y, 5, '#854128');
    face(49, 53, 16);
  },
  macaron({ rect, path, face }) {
    rect(10, 38, 80, 27, 12, '#9366c3');
    rect(14, 45, 72, 13, 6, '#ffded6');
    path('M10 44C9 6 91 6 90 44Z', '#c8a0ec');
    path('M11 60H89C88 91 12 91 11 60', '#b88be2');
    face(50, 32, 12);
  },
  shortcake({ path, line, disk, face }) {
    path('M14 41L58 24Q82 25 87 41V83H14Z', '#e7a150');
    line(17, 68, 84, 68, 8, '#ffeacc');
    path('M14 41L58 24Q82 25 87 41V49H14Z', '#fff0da');
    disk(57, 26, 13, '#ee4e4b');
    path('M49 12L58 15L67 10L61 20H52Z', '#4d9652');
    face(50, 57);
  },
  candy({ path, disk, face }) {
    path('M4 25L37 49L5 76L10 52ZM96 25L63 49L95 76L90 52Z', '#ef9568');
    disk(50, 50, 30, '#e45d91');
    path('M24 36Q47 26 75 35Q49 3 24 36M24 64Q54 74 76 64Q50 95 24 64', '#ffb7d1');
    face(50, 49, 13);
  },
  sundae({ path, rect, disk, face }) {
    disk(50, 29, 18, '#e78d93');
    disk(32, 43, 18, '#9ed4be');
    disk(68, 43, 18, '#ffda98');
    rect(43, 67, 14, 18, 5, '#ce703c');
    rect(28, 82, 44, 7, 4, '#cf8645');
    path('M10 46H90C87 87 13 87 10 46', '#ffb247');
    face(50, 58);
  },
  'bubble-tea'({ path, line, rect, disk, face }) {
    line(55, 39, 72, 12, 10, '#574159');
    path('M17 28H83L74 89H26Z', '#e9b477');
    rect(12, 23, 76, 12, 6, '#b66e42');
    for (const x of [34, 45, 56, 67]) disk(x, x % 2 ? 80 : 74, 5, '#654143');
    face(50, 50);
  },
};
