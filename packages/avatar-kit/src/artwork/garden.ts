import type { VectorPen } from './vector';
import type { AvatarPose } from './pose';

export function drawGarden(ctx: VectorPen, p: AvatarPose, n: number) {
  const { ink, cream, hero, dark, state: s, still, t, age, blink } = p;
  const think = s === 'thinking',
    work = s === 'working',
    wait = s === 'waiting',
    joy = s === 'done',
    sad = s === 'error',
    off = s === 'offline';
  const tau = Math.PI * 2,
    sin = Math.sin,
    small = p.size <= 28;
  const entry = (d: number) => (!still && age >= 0 && age < d ? sin((Math.PI * age) / d) ** 2 : 0);
  const hello = wait ? entry(0.65) : 0,
    yay = joy ? entry(0.6) : 0,
    tuck = sad ? entry(0.43) : 0;
  const turn = hello + yay * 1.25 - tuck;
  const phase = (still ? 0 : (t * tau) / (think ? 3.3 : 1.24)) + n * 1.37;
  const pace = still ? 0 : (think ? 0.83 : work ? 1 : 0) * Math.min(1, p.effort);
  const beat = sin(phase) * pace,
    side = sin(phase - 1.25) * pace;
  const lift = beat + turn,
    tilt = side + 0.85 * turn + (think ? -0.26 : wait ? 0.22 : off ? -0.36 : 0);
  const mint = dark ? '#7CD6AD' : '#62C193',
    green = dark ? '#479B78' : '#328264';
  const red = dark ? '#FF826A' : '#EC6958',
    rose = '#FA9A85',
    gold = '#FFBE43',
    wheat = '#FFDC87',
    bread = '#DA8441',
    crust = '#AF592E';
  function path(d: string, fill: string | null, line?: string | null, width = 3) {
    const shape = d;
    if (fill) {
      ctx.fillStyle = fill;
      ctx.fill(shape);
    }
    if (line) {
      ctx.strokeStyle = line;
      ctx.lineWidth = width;
      ctx.stroke(shape);
    }
  }
  function oval(x: number, y: number, rx: number, ry: number, c: string, a = 0) {
    ctx.fillStyle = c;
    ctx.beginPath();
    ctx.ellipse(x, y, rx, ry, a);
    ctx.fill();
  }
  function box(x: number, y: number, w: number, h: number, r: number | [number, number, number, number], c: string) {
    ctx.fillStyle = c;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    ctx.fill();
  }
  function pose(x: number, y: number, a: number, fn: () => void, sx = 1, sy = 1) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(a);
    ctx.scale(sx, sy);
    fn();
    ctx.restore();
  }
  function leaf(x: number, y: number, a: number, w: number, h: number, c: string) {
    pose(x, y, a, () => path('M0 0C-11 -5 -11 -16 0 -25C11 -16 11 -5 0 0Z', c), w / 16.5, h / 25);
  }
  function petals(x: number, y: number, count: number, r: number, w: number, h: number, c: string, a = 0) {
    pose(x, y, a, () => {
      for (let i = 0; i < count; i++) {
        ctx.rotate(tau / count);
        oval(0, -r, w, h, c);
      }
    });
  }
  function face(x: number, y: number, scale = 1, cheek = rose) {
    pose(
      x + 0.84 * p.dx,
      y + 0.8 * p.dy + (off ? 2 : 0),
      0,
      () => {
        for (const k of [-1, 1]) {
          pose(12.3 * k, 0, 0, () => {
            if (!off && !small && cheek) oval(6 * k, 6.1, 4.55, 2.45, cheek);
            if (joy) path('M-5 1Q0 -7.8 5 1', null, ink, 4.05);
            else if (off || blink > 0.84) path('M-5 0Q0 3.4 5 0', null, ink, 3.45);
            else if (work) oval(0, 0, 5.1, 3.25, ink, -k * 0.18);
            else {
              const h = (wait ? 7.15 : think ? 5.95 + k * 0.95 : sad ? 4.3 : 5.65) * (1 - 0.8 * blink);
              oval(0, 0, 4.3, h, ink);
              if (h > 4 && !small) oval(1.2, -1.65, 1.38, 1.38, cream);
              if (sad) pose(0, -7.7, k * 0.36, () => path('M-3.9 0Q0 -1 3.9 0', null, ink, 2.75));
            }
          });
        }
        if (joy) path('M-5.2 5Q0 6 5.2 5Q5.2 12.1 0 12.1Q-5.2 12.1 -5.2 5Z', ink);
        else if (think || wait) oval(0, 6.6, wait ? 2.9 : 2.3, wait ? 3.6 : 2.45, ink);
        else if (!off) path(sad ? 'M-4 8Q0 3 4 8' : work ? 'M-3 7L3 7' : 'M-4 6Q0 11.3 4 6', null, ink, 2.65);
      },
      scale,
      scale,
    );
  }
  ctx.save();
  if (hero) {
    ctx.translate(50, 81);
    ctx.rotate((think ? -0.035 : wait ? 0.044 : 0) + 0.031 * beat - 0.072 * tuck + 0.061 * yay);
    ctx.scale(1 + 0.038 * tuck, 1 + 0.034 * hello + 0.042 * yay - 0.073 * tuck);
    ctx.translate(-50, -81);
  }
  switch (n) {
    case 0: {
      // Toadstool with a seesaw cap.
      for (const k of [-1, 1]) oval(50 + k * 14, 86, 9, 5.5, '#C78961', -0.2 * k);
      path('M30 41H70C69 57 81 65 76 77C71 92 29 92 24 77C19 65 31 57 30 41Z', '#FFE0AC', '#DC9D67', 3);
      pose(50, 46 - 3 * lift, 0.11 * tilt, () => {
        path('M-43 0C-41 -20 -24 -37 0 -37C25 -37 41 -18 43 0C44 11 31 8 19 7Q0 4 -21 7C-35 9 -44 10 -43 0Z', red);
        oval(-23, -11, 8, 6, cream, -0.68);
        oval(0, -24, 8.7, 6, cream);
        oval(21, -9, 8, 8, cream);
        if (!small) oval(-6, -4, 3.5, 3.3, '#FFBDA1');
      });
      face(50, 66, 0.93);
      break;
    }
    case 1: {
      // Four pairs of heart-shaped leaflets fan open around the face.
      path('M50 57Q52 79 32 90', null, green, 6.4);
      for (let j = 0; j < 4; j++) {
        pose(
          50,
          47,
          Math.PI * (0.25 + j * 0.5) + 0.095 * tilt,
          () => {
            path(
              'M0 6C-10 -2 -26 -17 -22 -33C-20 -43 -7 -46 0 -37C8 -46 20 -43 22 -33C26 -17 10 -2 0 6Z',
              j % 2 ? green : mint,
            );
            if (!small) path('M0 -13L0 -28', null, j % 2 ? mint : '#A8E4A5', 3.2);
          },
          1,
          0.971 + 0.047 * (j % 2 ? lift : -lift),
        );
      }
      oval(50, 47, 26, 21, '#B9E99C');
      face(50, 46, 0.88, '#EFA788');
      break;
    }
    case 2: {
      // Saguaro arms take turns reaching up.
      for (const k of [-1, 1]) {
        pose(
          50 + k * 20,
          61,
          -0.19 * tilt - 0.13 * k * turn,
          () => {
            path(k === 1 ? 'M-2 1Q17 1 17 -12V-21' : 'M-2 1Q16 1 16 -14V-31', null, green, 15);
            if (!small) oval(16, k === 1 ? -21 : -31, 3, 3, '#79CF99');
          },
          k,
          1,
        );
      }
      box(24, 14, 52, 76, [27, 27, 18, 18], mint);
      for (const k of [-1, 1]) {
        if (!small)
          path(
            k === 1 ? 'M61 23Q70 28 70 42M70 68Q70 79 64 82' : 'M39 23Q30 28 30 42M30 68Q30 79 36 82',
            null,
            green,
            2.8,
          );
        oval(50 + k * 9, 34, 2.2, 3, '#C7EBA7', 0.3 * k);
        oval(50 + k * 6, 74, 2.1, 3, '#C7EBA7', -0.35 * k);
      }
      petals(63, 18, 5, 6.7, 5.1, 5.7, red, 0.32 * lift);
      oval(63, 18, 4.8, 4.8, wheat);
      face(50, 52, 0.94);
      break;
    }
    case 3: {
      // A ceramic planter with independently turning fronds.
      for (const k of [-1, 1]) {
        leaf(50, 51, k * 1.28 + 0.11 * tilt, 23, 46, green);
        leaf(50, 51, k * 0.76 - 0.16 * lift, 25, 47, mint);
      }
      leaf(50, 48, 0.18 * tilt, 27, 43, '#8DCC66');
      path('M17 47H83L76 81Q74 90 64 90H36Q26 90 24 81Z', '#F19C71');
      box(13, 40, 74, 17, 7, '#CD6546');
      box(13, 39, 74, 14, 6, red);
      if (!small) box(20, 43, 16, 4, 2, '#FFAD8A');
      face(50, 69, 0.99, '#E37159');
      break;
    }
    case 4: {
      // A nodding bellflower hanging from its curved stem.
      path('M87 79C87 47 79 6 54 10Q43 12 44 30', null, green, 6.8);
      leaf(84, 65, 0.21 + 0.14 * lift, 16, 38, mint);
      leaf(85, 77, -0.77 - 0.12 * lift, 19, 39, green);
      pose(43, 27, 0.129 * tilt, () => {
        for (const k of [-1, 0, 1]) oval(k * 17, 53, 5.2, 6.6, gold);
        path(
          'M-27 18C-24 -10 24 -10 27 18C28 31 32 34 36 41C41 52 24 60 13 51Q0 65 -13 51C-24 60 -41 52 -36 41C-32 34 -28 31 -27 18Z',
          '#E4E2FF',
          '#9994D4',
          3.6,
        );
        path('M-15 -1Q0 -12 15 -1L12 5L4 3L0 9L-5 3L-13 6Z', green);
        face(0, 29, 0.93, '#F6A8AA');
      });
      break;
    }
    case 5: {
      // The corolla turns while the sunflower keeps looking forward.
      path('M50 55V91', null, green, 6);
      leaf(50, 91, -1.14 + 0.14 * lift, 17, 29, mint);
      leaf(50, 91, 1.05 + 0.18 * tilt, 20, 32, green);
      petals(50, 44, 9, 28, 11.4, 13.6, dark ? '#FFBC4E' : '#F7AB38', 0.165 * tilt);
      oval(50, 44, 28.2, 27.6, '#E68439');
      oval(50, 43, 25, 24, wheat);
      face(50, 43, 0.94);
      break;
    }
    case 6: {
      // A carrot leans into its sweep, with leaves trailing behind.
      pose(50, 56, 0.39, () => {
        for (const k of [-1, 0, 1]) {
          pose(
            0,
            -25,
            0.72 * k + 0.16 * tilt,
            () => {
              box(-7, -27, 14, 32, 7, k ? green : mint);
            },
            1,
            k ? 0.86 : 1,
          );
        }
        path('M-29 -8C-31 -41 31 -41 29 -8C28 10 11 42 0 42C-11 42 -28 10 -29 -8Z', '#FA9851');
        path('M-25 -15L-16 -15M16 16L20 16M-11 26L-3 26', null, '#D86D38', 3.4);
        if (!small) path('M-9 -24Q-4 -27 5 -26', null, '#FFD186', 3.6);
        face(0, -3, 0.91, '#EF765E');
      });
      break;
    }
    case 7: {
      // A snail unwinds its shell as its feelers stretch.
      pose(37, 49, 0.26 * tilt, () => {
        oval(0, 0, 32, 32, '#C38158');
        path(
          'M-1 30C-19 29 -30 12 -27 -5C-24 -23 -4 -30 11 -22C26 -13 25 6 14 13C2 21 -13 13 -12 2Q-10 -8 0 -6Q6 -5 5 1',
          null,
          '#FFD197',
          6.5,
        );
      });
      for (const k of [-1, 1]) {
        pose(
          66 + k * 10,
          39,
          0.36 * k + 0.19 * tilt,
          () => {
            path('M0 0V-18', null, green, 4.7);
            oval(0, -19, 5.6, 5.6, green);
          },
          1,
          1 + 0.15 * k * lift,
        );
      }
      path(
        'M12 73C21 72 39 77 40 57C40 39 51 31 67 31C85 31 94 43 93 59C92 80 81 87 56 87H32Q10 87 7 78Q6 74 12 73Z',
        mint,
      );
      if (!small) path('M25 80H44', null, green, 3.2);
      face(66, 54, 0.92);
      break;
    }
    case 8: {
      // The two ends of the pastry curl and uncurl.
      for (const k of [-1, 1]) {
        pose(
          50 + 26 * k,
          54,
          k * 0.15 * lift,
          () => {
            path('M1 -17C22 -13 25 16 3 29C-3 33 -6 30 -4 25Q2 12 -14 8Z', bread);
            path('M-6 3Q2 -11 13 -7Q23 5 13 17Q5 11 -3 14Z', '#F4A23C', crust, 2.7);
            if (!small) path('M5 0Q9 -1 13 3', null, wheat, 3.1);
            path('M-15 -34Q0 -36 10 -14Q14 -7 7 -6Q-6 -4 -9 12L-23 8Z', gold, crust, 2.6);
            path('M-2 -25Q3 -19 4 -15', null, '#FFE497', 3.7);
          },
          k,
          1,
        );
      }
      path('M22 33Q20 17 50 17Q80 17 78 33L72 60Q71 69 62 67Q50 64 38 67Q29 69 28 60Z', '#F9B355', crust, 3.2);
      path('M28 33Q30 22 50 22Q70 22 72 33Q50 30 28 33Z', wheat);
      face(50, 46, 0.95, '#EC8950');
      break;
    }
    case 9: {
      // A wobbly yolk sitting on an irregular fried egg.
      path(
        'M10 45C13 36 24 36 28 25C34 5 57 7 65 18C71 26 83 22 88 36C95 53 84 54 92 66C97 81 80 90 65 85C50 79 49 94 30 89C14 85 20 75 12 69C4 63 4 54 10 45Z',
        cream,
        '#E6B46F',
        4,
      );
      pose(
        50 + 1.8 * side,
        52 - 2 * lift,
        0.05 * tilt,
        () => {
          oval(0, 0, 27.5, 26, gold);
          oval(-10, -17, 7.1, 3.4, '#FFE591', -0.38);
          face(0, 1, 0.94, '#F38A49');
        },
        1 - 0.056 * lift,
        1 + 0.056 * lift,
      );
      break;
    }
    case 10: {
      // Butter slides along the crown of the toast.
      const slice = 'M17 49C-1 34 13 11 43 11H57C87 11 101 34 83 49V78Q83 89 72 89H28Q17 89 17 78Z';
      pose(50, 50, -0.07, () => {
        ctx.translate(-50, -50);
        path(slice, bread, crust, 3.5);
        path('M24 45C8 32 22 18 43 18H57C78 18 92 32 76 45V77Q76 82 71 82H29Q24 82 24 77Z', '#FFE1A9');
        pose(53 + 6 * tilt, 31 + 2 * lift, 0.29 + 0.15 * tilt, () => {
          box(-12, -7, 24, 17, 5, '#F1A73C');
          box(-12, -9, 24, 16, 5, '#FFCE48');
          if (!small) box(-9, -6, 13, 3.7, 2, '#FFEF94');
        });
        if (!small) for (const k of [-1, 1]) oval(50 + 18 * k, 74, 2.4, 2.4, '#EDAD61');
        face(50, 58, 1.03);
      });
      break;
    }
    case 11: {
      // Two curls of steam bend independently over a flat white.
      for (const k of [-1, 1]) {
        pose(
          44 + k * 10,
          24,
          0.29 * (k === 1 ? lift : tilt),
          () => {
            path('M0 0C-9 -6 5 -9 0 -16', null, dark ? '#E7C7A7' : '#B78C73', 4.7);
          },
          k,
          1 + 0.12 * k * lift,
        );
      }
      path('M73 42C100 32 99 70 70 71', null, green, 9);
      oval(45, 84, 38, 6.2, green);
      path('M9 34H81C81 64 76 86 45 86C14 86 9 64 9 34Z', mint);
      oval(45, 34, 36, 10.5, green);
      oval(45, 34, 31, 7.7, '#925435');
      path('M45 39C15 32 39 27 45 32C51 27 75 32 45 39Z', cream);
      face(45, 61, 1.04);
      break;
    }
    case 12: {
      // The cherry lags behind a soft custard wobble.
      oval(50, 81, 44, 8.6, '#DA8752');
      ctx.save();
      ctx.translate(50, 80);
      ctx.transform(1, 0, 0.086 * tilt, 1 + 0.04 * lift, 0, 0);
      ctx.translate(-50, -80);
      path('M22 35H78L87 73Q90 84 50 84Q10 84 13 73Z', '#FFDA79');
      path(
        'M21 35C21 22 79 22 79 35L81 46Q78 50 72 45Q68 43 67 48Q66 56 60 53Q56 51 56 46Q55 42 51 43Q30 47 19 44Z',
        '#B45B33',
      );
      oval(50, 33, 27.5, 6.6, '#DB8551');
      pose(51, 24, -0.19 * tilt, () => {
        path('M0 -3Q1 -14 11 -17', null, green, 3.3);
        oval(0, 0, 9.6, 9.4, red);
        oval(-3, -3, 2.7, 2.7, '#FFC5A0');
      });
      face(50, 64, 1, '#FD9961');
      ctx.restore();
      break;
    }
    case 13: {
      // A pickled plum rolls across the crown of a rice ball.
      path('M32 22Q50 -3 68 22L91 62Q103 88 73 88H27Q-3 88 9 62Z', cream, '#C7B69E', 3.8);
      for (const k of [-1, 1]) {
        oval(50 + 22 * k, 38, 2.4, 1.65, '#AA8C66', k * 0.94);
        if (!small) oval(50 + 32 * k, 68, 2.3, 1.65, '#AA8C66', -k * 0.87);
      }
      box(32, 66, 36, 24, [5, 5, 2, 2], '#345A50');
      if (!small) path('M38 72V83M44 72V83', null, '#5C8870', 2.8);
      pose(48 + 3 * side, 22 - 3 * lift, 0.26 * tilt, () => {
        leaf(0, 0, 0.96, 11, 19, green);
        oval(0, 0, 10, 9.3, red);
        oval(-3, -3, 2.6, 2.2, '#FFB592');
      });
      face(50, 48, 0.95);
      break;
    }
    case 14: {
      // The layers slide against one another under a spoonful of syrup.
      for (let i = 2; i >= 0; i--) {
        pose(50 + (i - 1) * 3.2 * tilt, [44, 61, 73][i], 0.033 * lift * (i - 1), () => {
          box(-41, -13, 82, i ? 30 : 37, 15, bread);
          box(-41, -16, 82, i ? 27 : 36, 13, wheat);
          if (!i) {
            oval(0, -11, 40, 12.5, '#EC9B43');
            path('M-34 -8Q-2 -14 21 -7Q39 -3 33 9Q29 15 25 9L24 2Q22 -4 13 -2L-23 -2Q-35 1 -34 -8Z', crust);
            for (const k of [-1, 1]) {
              oval(10 * k, -21, 8.7, 8.7, '#566093');
              oval(10 * k - 2, -24, 2.7, 2.5, '#95A3DC');
            }
            leaf(1, -22, 0.58 + 0.19 * lift, 10, 18, green);
          }
        });
      }
      face(50, 51, 0.98, '#F49965');
      break;
    }
    case 15: {
      // A preserve jar whose gingham cover twists on its lid.
      box(16, 23, 68, 68, 18, '#B83940');
      box(20, 27, 60, 60, 15, red);
      box(20, 43, 60, 34, 6, '#FFE4C2');
      if (!small) path('M29 81H43', null, '#FFB091', 3.4);
      pose(50, 25, 0.115 * tilt, () => {
        path('M-29 -2H29L40 10Q41 18 28 13Q21 10 14 14Q7 19 0 14Q-7 9 -14 14Q-21 19 -28 14Q-39 19 -40 10Z', '#FFBDB5');
        for (const k of [-2, -1, 0, 1, 2]) pose(13 * k, 5, -k * 0.16, () => box(-3.6, -7, 7.2, 14, 2, '#F7847B'));
        box(-34, -13, 68, 16, 7, '#AB3940');
        box(-33, -15, 66, 14, 6, red);
        if (!small) box(-25, -11, 21, 3.3, 2, '#FFBDB5');
      });
      face(50, 58, 1.01);
      break;
    }
  }
  ctx.restore();
}
