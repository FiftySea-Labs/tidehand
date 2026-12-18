import type { CompanionArt } from './companion';

export const nature: CompanionArt = {
  seashell({ path, line, oval, face }) {
    path('M35 85L28 70Q-3 52 13 35Q13 19 31 21Q43 5 57 16Q72 11 78 27Q97 30 92 49Q89 64 68 75L65 85Z', '#eb8394');
    for (const x of [21, 39, 59, 78]) line(x, x === 21 || x === 78 ? 36 : 26, 50, 75, 5, '#ffbdaf');
    oval(50, 61, 24, 21, '#fff0dc');
    face(50, 60, 11);
  },
  sailboat({ path, line, face, sway }) {
    line(50, 15, 50, 64, 5, '#455778');
    path('M47 16L47 54H12Z', '#80c3ef');
    path('M55 25Q79 36 84 54H55Z', '#f3b440');
    path('M52 12L75 18L52 24Z', '#e4614d');
    path('M8 58H92L76 82Q50 92 24 82Z', '#3876bd');
    line(17, 84 + sway, 32, 84 + sway, 5, '#64bad1');
    face(50, 70, 13, '#fffaf2');
  },
  sandcastle({ path, rect, line, face }) {
    line(50, 13, 50, 34, 4, '#835433');
    path('M52 12L74 18L52 25Z', '#e95a46');
    rect(31, 30, 38, 48, 4, '#d99346');
    rect(12, 53, 76, 31, 6, '#f4c575');
    for (const x of [11, 67]) path(`M${x} 37h6v7h5v-7h6v7h5v-7h6v19h-28Z`, '#e9ae56');
    face(50, 65);
  },
  lifebuoy({ disk, oval, local, rect, face, cream, sway }) {
    disk(50, 50, 42, '#e75a47');
    for (let i = 0; i < 4; i++) local(50, 50, (i * Math.PI) / 2 + sway * 0.13, () => rect(-8, -41, 16, 24, 3, cream));
    disk(50, 50, 25, '#903e38');
    oval(50, 53, 22, 21, '#ffce82');
    face(50, 52, 10);
  },
  'bear-cub'({ disk, oval, face }) {
    for (const x of [24, 76]) {
      disk(x, 29, 16, '#9d5e41');
      disk(x, 29, 9, '#edaa7e');
    }
    oval(50, 56, 40, 34, '#bf7b4e');
    oval(50, 65, 16, 14, '#ffe0ae');
    face(50, 55, 18);
  },
  hedgehog({ path, oval, face }) {
    path(
      'M7 70L14 59L5 48L16 42L11 28L27 29L31 13L45 21L56 9L63 22L78 17L78 32L93 36L84 48L95 60L82 67L83 79Q43 94 7 70Z',
      '#935d45',
    );
    oval(49, 59, 31, 25, '#ffda9f');
    face(49, 57, 15);
    oval(28, 70, 7, 5, '#cc8657');
    oval(70, 70, 7, 5, '#cc8657');
  },
  badger({ disk, path, oval, face, cream }) {
    for (const x of [24, 76]) disk(x, 29, 13, '#414457');
    oval(50, 54, 41, 34, '#cbd0d6');
    path('M12 56Q32 28 44 23L37 71Q22 80 12 56M88 56Q68 28 56 23L63 71Q78 80 88 56', '#424353');
    oval(50, 63, 24, 22, cream);
    face(50, 58, 12);
  },
  'red-panda'({ path, oval, face, cream }) {
    path('M14 48Q3 8 19 13L42 28H58L81 13Q97 8 86 48Z', '#8f4533');
    oval(50, 55, 41, 34, '#db673b');
    path('M9 52Q26 51 36 68Q50 54 64 68Q74 51 91 52Q85 89 50 89Q15 89 9 52', '#ffe2bf');
    for (const x of [31, 69]) oval(x, 40, 7, 4, cream);
    face(50, 54, 15);
  },
  jellyfish({ path, oval, face, cream, sway }) {
    for (const x of [24, 41, 58, 75]) path(`M${x} 55q-9 12 0 20l${sway * 5 + 1} 8`, '#ab8adc', 8);
    path('M10 56C10 0 90 0 90 56Q84 71 70 60Q60 72 50 60Q40 72 30 60Q15 70 10 56', '#c29af1');
    oval(33, 28, 8, 4, cream, -0.6);
    face(50, 44);
  },
  manta({ path, face, cream, sway }) {
    path(`M48 64Q58 86 ${72 + 6 * sway} 88`, '#277887', 5);
    path('M46 33Q29 23 5 17Q8 58 50 79Q92 58 95 17Q71 23 54 33Z', '#3799aa');
    path('M24 54Q50 62 76 54Q50 86 24 54', '#92d7cf');
    face(50, 45, 14, cream);
  },
  narwhal({ path, line, oval, face }) {
    path('M30 36L19 10L47 31Z', '#f4b84a');
    line(27, 27, 34, 23, 3, '#fff4ca');
    path('M67 58Q75 32 94 35L87 52L95 67Q75 74 67 58', '#5489cc');
    oval(44, 55, 37, 30, '#7db2e4');
    path('M13 69Q39 78 71 66Q54 98 13 69', '#c7e8f9');
    face(40, 53);
  },
  squid({ path, rect, face, sway }) {
    for (const x of [26, 39, 52, 65]) rect(x, 58, 10, 25 + (x % 2 ? 1 : -1) * sway * 4, 5, '#cd5776');
    path('M50 11Q70 19 88 54L76 55V69H24V55L12 54Q29 19 50 11Z', '#f58da1');
    face(50, 49);
  },
  tulip({ line, oval, path, face }) {
    line(50, 48, 50, 87, 6, '#418e62');
    oval(34, 76, 18, 8, '#64b779', 0.58);
    oval(66, 76, 18, 8, '#418e62', -0.58);
    path('M16 17L37 28L50 11L63 28L84 17Q90 67 50 67Q10 67 16 17', '#f0778d');
    face(50, 45);
  },
  acorn({ line, oval, path, rect, face }) {
    line(49, 27, 59, 13, 7, '#845033');
    oval(50, 56, 32, 32, '#e9a451');
    rect(12, 24, 76, 21, 10, '#925133');
    path('M21 35L29 29L38 35L47 29L56 35L65 29L74 35', '#c7824a', 4);
    face(50, 61);
  },
  ladybug({ disk, line, face, ink, cream }) {
    for (const x of [31, 69]) line(50, 35, x, 14, 5, '#505264');
    disk(50, 32, 21, '#454255');
    disk(50, 62, 30, '#ed574a');
    line(50, 33, 50, 88, 4, '#863a42');
    for (const x of [29, 71]) disk(x, 61, 6, ink);
    for (const x of [39, 61]) disk(x, 78, 5, ink);
    face(50, 26, 10, cream);
  },
  radish({ path, oval, face }) {
    for (const k of [-1, 0, 1]) oval(50 + 13 * k, 24, 8, 16, k ? '#479d66' : '#86be57', k * 0.9);
    path('M16 52C16 21 84 21 84 52Q84 75 45 92L48 80Q16 75 16 52', '#eb617c');
    path('M28 72Q52 77 75 71L45 92L48 80Z', '#fbdacf');
    face(50, 53);
  },
};
