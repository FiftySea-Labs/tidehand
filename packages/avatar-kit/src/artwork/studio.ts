import type { CompanionArt } from './companion';

export const studio: CompanionArt = {
  palette({ path, disk, face }) {
    path('M45 11C-7 18 0 88 50 88Q74 87 67 72Q56 56 79 58C107 58 88 5 45 11', '#edbd79');
    for (const [i, col] of ['#e26249', '#438a66', '#498ecc', '#9452ac'].entries())
      disk(23 + i * 17, [40, 27, 25, 37][i], 7, col);
    face(43, 58);
  },
  paintbrush({ rect, path, face }) {
    rect(41, 53, 18, 39, 9, '#c8773b');
    path('M19 39L23 11L36 17L44 11L53 19L77 12L81 39Z', '#38a89f');
    rect(19, 35, 62, 30, 6, '#9dded6');
    face(50, 48);
  },
  crayon({ path, rect, face }) {
    path('M29 34L45 12Q50 7 55 12L71 34Z', '#ca423c');
    rect(29, 31, 42, 59, 6, '#ef6651');
    rect(29, 41, 42, 34, 2, '#ffb49c');
    face(50, 56, 11);
  },
  sketchbook({ rect, line, face }) {
    rect(18, 12, 66, 76, 8, '#416fc4');
    rect(28, 18, 50, 62, 4, '#c1def4');
    for (const y of [26, 42, 58, 74]) line(12, y, 27, y, 6, '#354c69');
    line(39, 28, 61, 28, 4, '#508ec9');
    face(53, 54, 13);
  },
  'paint-tube'({ path, rect, face }) {
    rect(36, 69, 28, 21, 4, '#565364');
    path('M18 17H82L74 62L64 76H36L26 62Z', '#ffbbcf');
    rect(15, 13, 70, 10, 3, '#d34473');
    rect(23, 31, 54, 31, 5, '#e76291');
    face(50, 45, 14);
  },
  easel({ line, rect, path, disk, face }) {
    for (const x of [21, 79]) line(50, 12, x, 88, 7, '#9e6036');
    rect(15, 24, 70, 48, 4, '#f9d697');
    disk(68, 35, 6, '#eb8553');
    path('M15 69L30 51L51 69L66 56L85 69Z', '#6db698');
    line(11, 72, 89, 72, 6, '#b6733d');
    face(50, 44, 13);
  },
  scissors({ disk, path, face, cream, sway }) {
    for (const k of [-1, 1]) {
      const x = 50 + k * 21;
      path(`M${x} 69L${50 - k * (28 + sway * 5)} 10Q${50 - k * 4} 14 ${50 + k * 5} 44Z`, '#8b9ab7');
      disk(x, 68, 18, '#8559c2');
      disk(x, 68, 9, '#e7dbff');
    }
    disk(50, 46, 15, '#654198');
    face(50, 45, 9, cream);
  },
  inkpot({ path, line, rect, face, cream }) {
    path('M50 44Q49 11 86 11Q83 43 50 44', '#5f9aca');
    line(47, 48, 75, 21, 4, '#36537f');
    rect(27, 38, 46, 13, 4, '#8374af');
    rect(14, 49, 72, 37, 10, '#43456a');
    face(50, 65, 15, cream);
  },
};
