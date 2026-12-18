import type { CompanionArt } from './companion';

export const gadgets: CompanionArt = {
  'crt-tv'({ line, rect, disk, face, cream, ink }) {
    for (const x of [32, 68]) {
      line(50, 32, x, 13, 5, '#637287');
      line(x, 76, x, 85, 7, ink);
    }
    rect(8, 27, 84, 54, 11, '#419f98');
    rect(15, 34, 54, 39, 9, '#25405a');
    disk(80, 43, 5, cream);
    line(79, 58, 79, 65, 5, '#265b63');
    face(42, 52, 13, cream);
  },
  floppy({ path, rect, face }) {
    path('M15 12H73L86 25V87H15Z', '#4b72b7');
    rect(29, 12, 38, 27, 3, '#adcee4');
    rect(52, 15, 9, 19, 2, '#364875');
    rect(24, 46, 52, 41, 4, '#f4ecda');
    face(50, 63, 13);
  },
  vinyl({ disk, path, face, sway, cream }) {
    disk(50, 50, 41, '#454459');
    path('M17 44Q22 23 43 17M57 83Q80 77 83 56', '#7b819d', 5);
    disk(50, 50, 23, '#e0584d');
    disk(50 + sway * 4, 36, 3, cream);
    face(50, 51, 11, cream);
  },
  'alarm-clock'({ oval, line, disk, face, cream, sway }) {
    for (const k of [-1, 1]) {
      oval(50 + k * 25, 24, 17, 11, '#e25947', k * 0.6 + sway * 0.2);
      line(50 + k * 17, 74, 50 + k * 23, 86, 8, '#934436');
    }
    disk(50, 53, 35, '#e46249');
    disk(50, 53, 27, cream);
    line(50, 32, 50, 38, 4, '#dc6e52');
    face(50, 54);
  },
  moonbug({ line, disk, oval, face }) {
    for (const x of [22, 78]) {
      line(50, 50, x, 19, 5, '#429664');
      disk(x, 19, 8, '#87bb66');
    }
    oval(50, 55, 40, 31, '#91cd74');
    oval(50, 38, 6, 4, '#dff699');
    face(50, 57, 19);
  },
  'lunar-lander'({ path, line, rect, face, cream }) {
    for (const x of [15, 85]) {
      line(50, 33, x, 81, 6, '#666785');
      line(x - 7, 83, x + 7, 83, 6, '#747c93');
    }
    path('M37 62H63L69 79H31Z', '#b46c37');
    path('M22 35L34 15H66L78 35V67H22Z', '#ecab3d');
    rect(27, 34, 46, 25, 7, '#374a63');
    face(50, 45, 11, cream);
  },
  meteorite({ path, disk, face, cream }) {
    path('M13 33L38 11L70 17L90 41L81 76L53 90L21 80L8 60Z', '#7c8299');
    path('M13 33L38 11L70 17L42 29L8 60Z', '#abb0c1');
    for (const [x, y, r] of [
      [59, 30, 8],
      [31, 68, 6],
      [68, 72, 4],
    ])
      disk(x, y, r, '#575d73');
    face(50, 51, 16, cream);
  },
  observatory({ disk, rect, line, path, face, cream }) {
    disk(50, 51, 34, '#a393d9');
    path('M45 17H55V53H45Z', '#61478f');
    line(50, 43, 78, 21, 15, '#5f4b91');
    line(72, 14, 84, 29, 7, '#9772e0');
    rect(14, 48, 72, 36, 6, '#7557b8');
    rect(9, 46, 82, 7, 3, '#beaff3');
    face(50, 66, 14, cream);
  },
};
