import type { CompanionArt } from './companion';

export const fantasy: CompanionArt = {
  mage({ path, oval, star, face, cream }) {
    oval(50, 62, 31, 27, '#413261');
    path('M18 51Q38 1 72 12L61 24L83 51Z', '#8059be');
    oval(50, 50, 43, 8, '#a37ae5');
    star(47, 33, 10, '#ffd15c');
    face(50, 68, 14, cream);
  },
  dragon({ path, oval, disk, face }) {
    path('M17 43L13 10L39 36M61 36L87 10L83 43', '#f9b63b');
    path('M23 61L4 40L24 42L50 12L76 42L96 40L77 61', '#378363');
    oval(50, 55, 36, 32, '#65b982');
    oval(50, 73, 24, 15, '#b9df8d');
    for (const x of [41, 59]) disk(x, 73, 3, '#447860');
    face(50, 45, 16);
  },
  unicorn({ path, oval, line, face }) {
    path('M18 44L10 15L40 32M60 32L90 15L82 44', '#ee8ba4');
    oval(50, 54, 35, 34, '#f7cadd');
    path('M15 53C12 25 40 13 65 27Q84 27 86 48Q67 45 51 36Q45 55 15 53', '#af87df');
    path('M38 34L54 9L61 34Z', '#ffb83c');
    line(46, 26, 56, 22, 3, '#ffebaa');
    face(50, 61, 16);
  },
  'slime-king'({ path, disk, face }) {
    path('M9 70Q20 32 50 32Q80 32 91 70Q97 89 50 86Q3 89 9 70', '#4cc8b1');
    path('M30 39L23 14L40 24L50 10L60 24L77 14L70 39Z', '#efae2c');
    disk(50, 28, 5, '#e05456');
    face(50, 61, 17);
  },
  sprite({ oval, disk, path, face, star, cream, sway }) {
    for (const k of [-1, 1]) {
      oval(50 + k * 25, 39, 12, 28, '#9bd5fc', k * (0.7 + sway * 0.18));
      oval(50 + k * 25, 65, 10, 17, '#7eb6ed', -k * 0.8);
    }
    disk(50, 54, 23, '#5264ae');
    path('M50 36Q43 22 50 16Q57 22 50 36', '#5264ae');
    star(50, 17, 9, '#f6ae46');
    face(50, 54, 11, cream);
  },
  mimic({ path, rect, face, cream }) {
    rect(11, 19, 78, 64, 13, '#984931');
    rect(11, 27, 78, 13, 4, '#efab34');
    rect(11, 62, 78, 13, 4, '#efab34');
    rect(10, 38, 80, 27, 4, '#422c40');
    path('M15 38H29L22 50ZM71 38H85L78 50ZM24 65H37L30 56ZM63 65H76L70 56Z', cream);
    rect(42, 62, 16, 17, 3, '#ffce60');
    face(50, 49, 13, cream);
  },
  fireling({ path, face, sway }) {
    path(`M22 31Q30 53 40 10Q69 23 69 46L${82 + 4 * sway} 30C124 111 -12 104 22 31`, '#ed5542');
    path('M50 35C44 50 23 51 27 72C34 94 70 95 74 70Q75 56 50 35', '#ffbc43');
    face(50, 65, 12);
  },
  golem({ path, rect, face, cream }) {
    path('M12 42L29 18L67 11L88 35L86 70L70 87H29L12 69Z', '#818395');
    path('M12 42L29 18L67 11L49 36Z', '#afb5bf');
    path('M67 11L63 24L77 28L79 40L88 35Z', '#71ab79');
    rect(18, 42, 64, 25, 6, '#3f475b');
    rect(39, 73, 22, 6, 3, '#53556b');
    face(50, 53, 16, cream);
  },
};
