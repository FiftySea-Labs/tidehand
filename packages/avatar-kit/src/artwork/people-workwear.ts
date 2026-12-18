import type { companionPen } from './companion';
import type { PortraitId } from './people';

type Pen = ReturnType<typeof companionPen>;
const red = '#e64a39',
  yellow = '#ffbb32',
  navy = '#28314c',
  white = '#fffaf0',
  mint = '#50cfb2';

export function drawHeadgear(id: PortraitId, { path: P, disk: D, oval: O, rect: R, line: L, star, local }: Pen) {
  switch (id) {
    case 'person-engineer':
      P('M15 35Q16 10 50 10Q84 10 85 35Z', yellow);
      R(43, 7, 14, 27, 5, '#f19418');
      L(48, 11, 48, 25, 4, '#ffeb8f');
      R(9, 31, 82, 9, 4, '#ec8617');
      L(15, 33, 85, 33, 4, '#ffcd44');
      break;
    case 'person-chef':
      P('M23 38L19 28C1 24 13 4 32 13Q50 -2 68 13C87 4 99 24 81 28L77 38Z', '#fffcf2');
      P('M23 38L19 28C1 24 13 4 32 13Q50 -2 68 13C87 4 99 24 81 28L77 38Z', '#9daaca', 3);
      P('M23 31H77M38 23V30M62 23V30', '#c1cfe3', 4);
      break;
    case 'person-pilot':
      P('M21 36L9 22Q49 -3 91 22L79 36Z', '#324879');
      R(20, 28, 60, 6, 3, yellow);
      P('M19 34H81Q74 43 50 40Q26 43 19 34Z', navy);
      P('M32 17L50 20L68 17L61 23H39Z', yellow);
      D(50, 20, 5, '#ffdf85');
      break;
    case 'person-firefighter':
      P('M11 36L19 29Q24 10 50 10Q76 10 81 29L89 36Z', red);
      R(9, 32, 82, 8, 4, '#b42834');
      L(20, 31, 80, 31, 4, yellow);
      P('M39 15L50 10L61 15L60 27L50 35L40 27Z', yellow);
      star(50, 22, 7, white);
      break;
    case 'person-photographer':
      P('M16 33Q15 8 49 8Q80 8 84 33Z', '#da6730');
      R(13, 26, 74, 11, 5, '#f59b40');
      R(61, 28, 13, 7, 1, white);
      break;
    case 'person-nurse':
      R(26, 6, 48, 24, 8, '#a3c9db');
      R(28, 8, 44, 20, 6, white);
      P('M46 11L50 16L54 11Q66 11 50 25Q34 11 46 11Z', red);
      break;
    case 'person-painter':
      local(48, 20, -0.19, () => {
        R(-3, -14, 7, 9, 3, '#ac254a');
        O(0, 1, 39, 13, '#e73e58');
        R(-30, 7, 60, 7, 3, '#9f254d');
      });
      P('M66 61L72 56', '#18adbc', 4);
      break;
    case 'person-mechanic':
      L(18, 36, 82, 26, 8, navy);
      for (const [x, y] of [
        [35, 33],
        [63, 29],
      ]) {
        D(x, y, 13, '#49333c');
        D(x, y, 9, '#6adbda');
        L(x - 4, y, x, y - 4, 3, white);
      }
      break;
    case 'person-sailor':
      P('M21 36L11 17Q50 3 89 17L79 36Z', white);
      P('M21 36L11 17Q50 3 89 17L79 36Z', '#93acd0', 3);
      R(19, 29, 62, 8, 3, '#2e5288');
      P('M50 15V27M43 22Q50 32 57 22M46 18H54', '#295797', 3);
      break;
    case 'person-dj':
      P('M13 51C8 -4 92 -4 87 51', '#53429a', 7);
      P('M14 32Q24 8 50 10', '#a89bff', 3);
      for (const side of [-1, 1]) {
        R(42 + side * 36, 39, 16, 30, 7, navy);
        R(46 + side * 40, 44, 8, 19, 4, '#31dfdb');
      }
      break;
    case 'person-farmer':
      R(23, 9, 54, 29, 13, '#efad47');
      R(22, 23, 56, 9, 3, '#bc5933');
      O(50, 34, 45, 7, '#ffce67');
      L(16, 32, 84, 32, 3, '#fff199');
      break;
    case 'person-detective':
      P('M16 35L25 12Q30 7 50 11Q70 7 75 12L84 35Z', '#be8349');
      R(20, 24, 60, 9, 3, '#673a31');
      O(50, 35, 42, 5, '#e3a764');
      break;
    case 'person-courier':
      P('M17 35Q17 9 50 9Q83 9 83 35Z', red);
      R(16, 30, 78, 9, 5, '#a82b38');
      P('M38 21H61M56 16L62 21L56 26', white, 4);
      break;
    case 'person-diver':
      P('M78 60Q89 64 89 52V19', '#14a8c4', 7);
      R(84, 11, 10, 14, 3, '#ff7952');
      for (const x of [36, 64]) {
        R(x - 13, 40, 26, 23, 8, '#34c0c9');
        R(x - 10, 43, 20, 17, 6, '#c4ebe7');
      }
      L(48, 47, 52, 47, 5, '#2999a9');
      break;
    case 'person-director':
      local(46, 21, -0.19, () => {
        O(0, 0, 36, 13, navy);
        R(-28, 6, 56, 7, 3, '#444867');
        star(0, -2, 9, yellow);
      });
      break;
    case 'person-magician':
      P('M24 9Q50 5 76 9L72 36H28Z', navy);
      R(26, 24, 48, 9, 2, '#d75198');
      O(50, 35, 38, 5, '#4f386d');
      star(62, 24, 8, '#ffdf56');
      break;
  }
}

export function drawWorkwear(id: PortraitId, { path: P, disk: D, oval: O, rect: R, line: L, star, local, sway }: Pen) {
  switch (id) {
    case 'person-engineer':
    case 'person-firefighter':
      for (const side of [-1, 1]) {
        L(50 + side * 18, 77, 50 + side * 21, 91, 8, yellow);
        L(50 + side * 19, 82, 50 + side * 20, 87, 8, white);
      }
      break;
    case 'person-doctor':
      P('M36 76V82C36 95 55 95 55 82V78M64 76L68 85', '#107879', 4);
      D(68, 86, 7, navy);
      D(68, 86, 4, '#68d8d6');
      break;
    case 'person-chef':
    case 'person-magician':
      P('M36 77L50 83L64 77V93L50 87L36 93Z', red);
      D(50, 85, 5, '#ff8c62');
      if (id === 'person-magician') {
        L(72, 92, 85 + sway * 3, 66, 6, navy);
        star(85 + sway * 3, 65, 12, yellow);
        star(91, 50, 5, '#ef7950');
      }
      break;
    case 'person-astronaut':
      P('M21 72Q50 98 79 72', '#eaf8fc', 7);
      R(39, 83, 22, 11, 3, '#383862');
      D(45, 88, 3, red);
      L(52, 88, 57, 88, 3, mint);
      break;
    case 'person-florist':
      P('M76 94L78 66M76 88Q65 90 62 78Q73 78 76 88M77 85Q87 74 94 78Q93 88 77 85', '#29825b', 4);
      local(79, 65, 0.25 * sway, () => {
        for (const [x, y] of [
          [0, -8],
          [8, -2],
          [5, 7],
          [-5, 7],
          [-8, -2],
        ])
          D(x, y, 7, '#ed5083');
        D(0, 0, 6, '#ffe161');
      });
      break;
    case 'person-pilot':
      P('M35 76L50 95L65 76Q50 82 35 76', white);
      P('M46 80H54L52 85L54 93H46L48 85Z', '#df4259');
      for (const x of [28, 72]) L(x - 3, 81, x + 3, 81, 4, yellow);
      break;
    case 'person-coder':
      R(21, 72, 58, 22, 4, '#535672');
      L(20, 93, 80, 93, 4, '#292846');
      P('M44 79L38 83L44 87M56 79L62 83L56 87M52 78L48 88', mint, 3);
      break;
    case 'person-teacher':
      P('M14 72Q36 70 50 81Q64 70 86 72V91Q64 89 50 96Q36 89 14 91Z', '#d05940');
      P('M19 68Q38 68 50 79Q62 68 81 68V86Q64 85 50 92Q36 85 19 86Z', '#fff0c8');
      L(50, 80, 50, 91, 3, '#dc9869');
      break;
    case 'person-violinist':
      L(37, 90, 88, 60 + sway * 4, 5, navy);
      O(42, 84, 17, 10, '#b84926', -0.34);
      O(61, 78, 11, 9, '#dd6c26', -0.3);
      L(43, 84, 80, 65, 3, yellow);
      L(27 + sway * 7, 61, 71 + sway * 7, 94, 4, '#592942');
      L(28 + sway * 7, 58, 72 + sway * 7, 91, 2, '#ffe2af');
      break;
    case 'person-scientist':
      P('M38 81L50 94L62 81', '#23918c', 5);
      P('M73 60H84V73L94 89Q96 95 89 95H68Q62 95 64 89L73 73Z', '#64aebf');
      P('M74 79H83L90 91H68Z', '#4d2c9c');
      L(71, 61, 86, 61, 5, '#a6dcdf');
      D(82, 84, 2, white);
      D(85, 51 - sway * 4, 4, mint);
      break;
    case 'person-photographer':
      P('M28 74L45 87H55L72 74', navy, 5);
      R(32, 72, 36, 23, 5, navy);
      R(39, 68, 17, 7, 3, '#47435f');
      D(50, 83, 10, '#9aaec1');
      D(50, 83, 7, '#193954');
      D(52, 81, 3, mint);
      D(63, 77, 2, yellow);
      break;
    case 'person-nurse':
      P('M37 77L50 91L63 77', '#b6f5f4', 5);
      R(63, 81, 12, 10, 2, white);
      L(66, 84, 72, 84, 2, '#259aba');
      break;
    case 'person-painter':
      P('M23 86H77', white, 5);
      local(78, 75, 0.33 + sway * 0.15, () => {
        L(0, -2, 0, 19, 6, '#ac652b');
        R(-5, -8, 10, 12, 2, '#e9a539');
        P('M0 -5Q-13 -10 -2 -26Q-1 -19 5 -16Q11 -9 0 -5Z', '#28bac4');
      });
      break;
    case 'person-mechanic':
      local(80, 71, 0.3 + sway * 0.17, () => {
        L(0, 1, 0, 21, 8, '#677f9b');
        P('M-5 -13V-3H5V-13C19 -5 12 9 0 9C-12 9 -19 -5 -5 -13Z', '#9eb5c6');
      });
      break;
    case 'person-sailor':
      P('M27 78L50 92L73 78', white, 5);
      P('M42 82L50 91L58 82', red, 5);
      break;
    case 'person-dj':
      for (let i = 0; i < 5; i++) {
        const h = 4 + (i % 2) * 4 + Math.sin(sway * 3 + i) * 3;
        L(34 + 8 * i, 86 - h, 34 + 8 * i, 86 + h, 4, mint);
      }
      break;
    case 'person-farmer':
      for (const x of [35, 65]) {
        L(x, 78, x, 90, 8, navy);
        D(x, 84, 2.6, yellow);
      }
      R(30, 87, 40, 8, 2, '#365482');
      break;
    case 'person-detective':
      P('M19 72L47 95H31ZM81 72L53 95H69Z', '#ebbc76');
      L(77, 80, 89, 93, 7, '#72412f');
      D(74, 73, 15, '#4e3a43');
      D(74, 73, 11, '#a8dfea');
      P('M67 72Q68 67 74 66', white, 3);
      break;
    case 'person-courier':
      L(30, 77, 56, 94, 7, navy);
      R(55, 69, 34, 26, 3, '#bf7137');
      R(55, 69, 34, 8, 2, '#ecaa5f');
      R(68, 69, 8, 14, 1, '#ffdf92');
      break;
    case 'person-librarian':
      for (const [i, col] of ['#167b69', '#d95549', '#efa630'].entries()) {
        R(52 + (i % 2) * 5, 71 + i * 8, 36, 8, 3, col);
        L(62 + (i % 2) * 5, 75 + i * 8, 84 + (i % 2) * 5, 75 + i * 8, 4, white);
      }
      break;
    case 'person-diver':
      P('M50 67Q52 92 74 89Q94 87 87 66', navy, 6);
      D(50, 67, 10, navy);
      D(50, 67, 6, '#60969e');
      L(47, 67, 53, 67, 3, white);
      break;
    case 'person-director':
      R(51, 73, 39, 22, 2, navy);
      local(51, 74, -0.25 - 0.11 * sway, () => {
        R(0, -5, 40, 8, 2, '#393952');
        for (const x of [4, 16, 28]) L(x, 1, x + 5, -3, 4, white);
      });
      L(56, 81, 85, 81, 3, white);
      L(56, 88, 72, 88, 2, white);
      break;
  }
}
