import type { VectorPen } from './vector';
import type { AvatarPose } from './pose';

export function drawFauna(ctx: VectorPen, p: AvatarPose, n: number) {
  const { state, age, hero, dark, still, ink, cream, size } = p;
  const sleep = state === 'offline',
    work = state === 'working',
    think = state === 'thinking';
  const ask = state === 'waiting',
    smile = state === 'done',
    worry = state === 'error';
  const tau = Math.PI * 2,
    sin = Math.sin,
    c = ctx;
  const t = still ? 0 : p.t,
    power = still ? 0 : Math.min(1.22, p.effort);
  const pulse = (d: number, cycles = 1) =>
    still || age >= d || age < 0 ? 0 : sin((Math.PI * age) / d) * sin((cycles * Math.PI * age) / d);
  const peek = ask ? pulse(0.63) : 0,
    cheer = smile ? pulse(0.74, 2) : 0,
    recoil = worry ? pulse(0.45) : 0;
  const rhythm = (t * tau) / (work ? 1.12 : think ? 3.12 : 5.3) + n * 0.82;
  const effort = power * (work ? 1 : think ? 0.69 : hero && state === 'idle' ? 0.13 : 0);
  const motion = (lag = 0) => effort * sin(rhythm + lag);
  const gesture = motion() + 0.91 * cheer + 0.82 * peek - 0.82 * recoil;
  const lookX = still ? (think ? 3 : 0) : p.dx,
    lookY = still ? (think ? -3 : work ? 2 : ask ? -1.7 : 0) : p.dy;
  const blink = still ? 0 : p.blink;
  const blush = '#ef977c';
  function fill(path: string, col: string | null, edge?: string | null, width = 2.8) {
    const d = path;
    if (col) {
      c.fillStyle = col;
      c.fill(d);
    }
    if (edge) {
      c.lineWidth = width;
      c.strokeStyle = edge;
      c.stroke(d);
    }
  }
  function line(path: string, col: string, w: number) {
    fill(path, null, col, w);
  }
  function oval(x: number, y: number, w: number, h: number, col: string, a = 0) {
    c.fillStyle = col;
    c.beginPath();
    c.ellipse(x, y, w, h, a);
    c.fill();
  }
  function pivot(x: number, y: number, a: number, draw: () => void, scaleX = 1, scaleY = 1) {
    c.save();
    c.translate(x, y);
    c.rotate(a);
    c.scale(scaleX, scaleY);
    c.translate(-x, -y);
    draw();
    c.restore();
  }
  function pair(x: number, draw: (sign: number) => void) {
    for (const side of [-1, 1]) pivot(x, 0, 0, () => draw(side), side, 1);
  }
  function eye(x: number, y: number, r = 1, col = ink, side = 1, travel = 0.63) {
    c.save();
    c.translate(x + lookX * travel, y + lookY * travel - 0.7 * peek + recoil);
    c.scale(r, r);
    if (smile) line('M-4.8 1.6 Q0 -6.8 4.8 1.6', col, 3.8);
    else if (sleep || blink > 0.83) line('M-4.4 0 Q0 4.3 4.4 0', col, 3.3);
    else if (work) {
      c.rotate(-0.13 * side);
      oval(0, 0, 5.45, 3.55 * (1 - 0.67 * blink), col);
    } else {
      const h = (ask ? 7.1 : think ? 5.8 + 0.7 * side : worry ? 4.1 : 5.75) * (1 - 0.87 * blink);
      oval(0, 0, 4.75, h, col);
      if (h > 3.7 && size > 28) oval(1.3, -0.36 * h, 1.45, 1.45, col === ink ? cream : ink);
      if (worry) {
        c.scale(side, 1);
        line('M-4 -8 Q0 -8 5 -5.8', col, 2.55);
      }
    }
    c.restore();
  }
  function eyes(x: number, y: number, gap: number, r = 1, col = ink, travel = 0.63) {
    for (const k of [-1, 1]) eye(x + k * gap, y, r, col, k, travel);
  }
  function mouth(x: number, y: number, r = 1, col = ink) {
    c.save();
    c.translate(x + 0.23 * lookX, y + 0.24 * lookY);
    c.scale(r, r);
    if (ask || think) oval(0, 0, ask ? 3.25 : 2.1, ask ? 3.9 : 2.4, col);
    else if (smile) fill('M-5.8 -2 Q0 -1 5.8 -2 Q5 5 0 5 Q-5 5 -5.8 -2Z', col);
    else if (!sleep) line(worry ? 'M-4 1 Q0 -4 4 1' : work ? 'M-4 0 Q0 1.5 4 0' : 'M-4.5 -1 Q0 3.5 4.5 -1', col, 2.85);
    c.restore();
  }
  function nose(x: number, y: number, r = 1, col = ink) {
    c.save();
    c.translate(x + 0.2 * lookX, y + 0.2 * lookY);
    c.scale(r, r);
    fill('M-5 -2.5 C-3 -5 3 -5 5 -2.5 C7 0 2 4 0 4 C-2 4 -7 0 -5 -2.5Z', col);
    c.restore();
  }
  function cheeks(x: number, y: number, gap: number, col = blush) {
    if (size <= 28 || sleep) return;
    for (const k of [-1, 1]) oval(x + k * gap, y, 4.8, 2.35, col, -k * 0.13);
  }
  c.save();

  switch (n) {
    case 0: {
      // A sharp chin and independently twitching, charcoal-tipped ears.
      const orange = dark ? '#ff9555' : '#e97437',
        tips = '#70403a';
      pair(50, (k) => {
        const flick = motion(1.3 * k) + cheer + peek - 0.92 * recoil;
        pivot(76, 38, 0.18 * flick + (sleep ? 0.3 : ask ? -0.11 : 0), () => {
          fill('M54 33 Q62 23 77 9 Q84 3 86 13 Q90 26 86 45Z', tips);
          fill('M54 34 Q61 25 69 17 Q79 21 87 26 L86 49Z', orange);
          fill('M66 34 Q73 26 79 22 Q82 33 80 41Z', '#ac4631');
        });
      });
      fill(
        'M5 57 Q13 55 20 41 C34 16 66 16 80 41 Q87 55 95 57 C90 70 70 78 57 86 Q50 91 43 86 C30 78 10 70 5 57Z',
        orange,
      );
      fill('M10 60 Q27 58 41 63 Q50 67 59 63 Q73 58 90 60 Q85 69 54 85 Q50 87 46 85 Q15 69 10 60Z', cream);
      eyes(50, 51, 15, 1.12);
      nose(50, 64, 1.25);
      mouth(50, 73, 0.83);
      break;
    }
    case 1: {
      // The tail rolls up beside the striped face.
      const coat = dark ? '#a6b9c5' : '#849aab',
        mask = '#354455';
      pivot(70, 72, 0.158 * gesture + (sleep ? 0.09 : 0), () => {
        const tail = 'M43 84 C71 74 76 65 71 51 C64 33 86 29 92 45 C104 75 76 96 43 84Z';
        fill(tail, coat);
        c.save();
        c.clip(tail);
        fill(
          'M64 48 Q77 40 96 45 L94 27 L63 28Z M66 55 Q81 51 99 56 L97 67 Q82 61 66 65Z M60 68 Q74 71 85 85 L73 89 Q69 78 52 74Z',
          mask,
        );
        c.restore();
      });
      oval(42, 69, 27, 21, coat);
      oval(39, 71, 16, 17, '#d7e2e5');
      pair(38, () => {
        oval(59, 26, 11.5, 13, coat, 0.39);
        oval(59, 26, 6.7, 7.3, mask, 0.39);
      });
      fill('M4 49 C5 29 21 20 38 20 C55 20 71 30 72 49 Q72 68 38 70 Q4 68 4 49Z', coat);
      fill('M6 48 Q15 28 32 38 L38 45 L44 38 Q61 28 70 48 Q70 66 38 68 Q6 66 6 48Z', cream);
      fill('M6 51 Q16 36 28 40 Q38 44 48 40 Q60 36 70 51 Q63 66 47 56 Q38 49 29 56 Q13 66 6 51Z', mask);
      eyes(38, 48, 14, 0.93, cream, 0.39);
      nose(38, 58, 0.9);
      pair(39, (k) => oval(57, 78 + 2.8 * k * gesture, 7.8, 9.1, mask, 0.47));
      break;
    }
    case 2: {
      // Forked antlers stay upright as the two leaf-shaped ears listen.
      const fur = dark ? '#e8aa65' : '#c98746',
        bone = dark ? '#d68c65' : '#804831';
      pair(50, (k) => {
        line('M61 37 Q73 23 70 9 M68 24 Q77 22 80 15', bone, 6.4);
        pivot(71, 42, 0.29 * (motion(0.83 * k) + peek + cheer - recoil) + (sleep ? 0.48 : 0), () => {
          fill('M67 39 Q78 27 95 31 Q95 51 70 53Z', fur);
          fill('M71 43 Q78 36 89 36 Q85 46 73 48Z', '#844533');
        });
      });
      fill('M21 49 C21 17 79 17 79 49 C79 65 70 88 50 91 C30 88 21 65 21 49Z', fur);
      fill('M28 69 Q35 66 41 57 Q50 47 59 57 Q65 66 72 69 C64 94 36 94 28 69Z', '#ffe6c0');
      pair(50, () => {
        oval(60, 39, 2.85, 3.8, '#fff0cd', -0.43);
      });
      oval(50, 34, 2.8, 3.9, '#fff0cd');
      eyes(50, 56, 14, 0.98);
      nose(50, 68, 1.09);
      mouth(50, 77, 0.91);
      break;
    }
    case 3: {
      // One ear stands up while the other folds back to the cheek.
      const coat = dark ? '#f3dbda' : '#e5bdbe',
        inner = '#d47778';
      pivot(36, 46, 0.13 * gesture - (sleep ? 0.36 : 0), () => {
        fill('M26 50 Q8 10 25 6 Q40 2 44 44Z', coat);
        oval(29, 26, 5.4, 15, inner, -0.27);
      });
      pivot(61, 38, 0.21 * (gesture + motion(1) * 0.44) + (sleep ? 0.36 : 0), () => {
        fill('M48 41 Q55 9 72 14 C86 16 91 39 83 45 Q70 51 68 27 L67 46Z', coat);
        fill('M64 27 Q71 19 74 28 Q76 38 84 38 Q82 46 76 44 Q70 42 68 29Z', inner);
      });
      fill('M13 64 Q15 33 48 33 Q80 33 84 64 Q85 87 48 88 Q11 87 13 64Z', coat);
      oval(48, 69, 24, 15, '#fff0e6');
      cheeks(48, 68, 24, '#d77473');
      eyes(48, 59, 14, 1.05);
      nose(48, 69, 0.8, '#81424d');
      mouth(48, 76, 0.75);
      pair(48, (k) => oval(66, 85 - k * gesture, 8.6, 6.3, coat, -0.22));
      break;
    }
    case 4: {
      // A curled plume and a nut clasped between the paws.
      const fur = dark ? '#efa36f' : '#cc7241',
        shade = '#95432e';
      pivot(63, 73, 0.083 * gesture, () => {
        fill(
          'M38 84 C64 86 73 71 60 56 C33 29 59 1 80 12 C101 22 98 48 80 45 Q67 42 75 29 C62 33 67 44 79 54 C101 76 70 97 38 84Z',
          fur,
        );
        fill('M53 31 C57 12 84 10 88 27 C75 15 63 25 62 39 Q59 42 53 31Z', '#ffd398');
        fill('M51 51 Q91 84 46 83 Q74 68 51 51Z', shade);
      });
      oval(39, 69, 25, 22, fur);
      fill('M12 41 Q9 32 14 20 Q24 24 28 34 L39 32 Q43 20 51 16 L52 40Z', shade);
      fill('M5 53 C5 39 17 29 33 29 C54 29 61 45 61 55 Q60 72 32 71 Q5 71 5 53Z', fur);
      fill('M8 54 Q16 47 25 56 Q32 61 41 55 Q51 48 58 54 Q60 68 32 68 Q8 68 8 54Z', '#ffdaa2');
      eyes(32, 48, 12, 0.93);
      nose(32, 56, 0.83);
      const lift = 3.4 * gesture + (think ? 3 : 0);
      c.save();
      c.translate(0, -lift);
      oval(34, 77, 10.3, 12, '#e49236');
      fill('M22 74 Q22 66 34 66 Q46 66 46 74 Q34 78 22 74Z', '#693f2e');
      line('M34 69 L37 64', '#693f2e', 3.6);
      oval(20, 76, 7.4, 6.7, shade, -0.36);
      oval(48, 76, 7.4, 6.7, shade, 0.36);
      c.restore();
      break;
    }
    case 5: {
      // Watchful facial discs, swivelling head and folded wings.
      const feather = dark ? '#69baae' : '#398780',
        deep = dark ? '#3a7f7a' : '#205b60';
      for (const k of [-1, 1]) oval(50 + 14 * k, 85, 9, 5.5, '#e99536');
      oval(50, 57, 35, 30, feather);
      pair(50, () =>
        pivot(77, 50, -0.36 * gesture + (sleep ? 0.13 : 0), () => {
          fill('M74 42 Q97 50 86 80 Q74 77 70 60Z', deep);
        }),
      );
      for (const x of [40, 50, 60]) line('M' + (x - 2.5) + ' 72 l2.5 3 l2.5 -3', cream, 2.8);
      pivot(50, 45, 0.125 * gesture + (think ? -0.07 : ask ? 0.12 : 0), () => {
        fill('M13 43 Q17 28 11 13 Q24 13 34 21 Q50 16 66 21 Q76 13 89 13 Q83 28 87 43 C92 77 8 77 13 43Z', deep);
        oval(34, 44, 18.7, 18.7, '#f6e2b0');
        oval(66, 44, 18.7, 18.7, '#f6e2b0');
        eyes(50, 44, 15, 1.54);
        fill('M43 56 Q50 50 57 56 L50 65Z', '#ef9530');
      });
      break;
    }
    case 6: {
      // A high-contrast panda greets with a single padded paw.
      const black = dark ? '#595b66' : '#373945',
        white = dark ? '#f9f6e9' : '#f4eddb';
      oval(48, 68, 29, 22, black);
      oval(47, 76, 18, 13, white);
      pair(47, () => oval(71, 23, 14, 14, black));
      fill('M9 50 C9 7 85 7 85 50 C85 81 9 81 9 50Z', white, black, 2.55);
      pair(47, () => oval(63, 47, 10.5, 13, black, -0.47));
      eyes(47, 46, 15, 1, cream, 0.47);
      nose(47, 56, 0.82);
      mouth(47, 63, 0.78);
      oval(23, 78, 8, 13, black, -0.79);
      pivot(69, 79, 0.22 * gesture - (ask ? 0.29 : 0), () => {
        fill('M61 75 L74 59 Q79 52 87 57 Q96 63 88 75 Q81 87 68 87Z', black);
        oval(81, 69, 5.1, 4, blush, 0.45);
        for (const k of [-1, 0, 1]) oval(82 + k * 4.2, 61.2 + k * 1.65 + Math.abs(k), 1.55, 2, blush, 0.3);
      });
      break;
    }
    case 7: {
      // Soft scalloped ears rock independently as the nose sniffs.
      const gray = dark ? '#ada9d5' : '#918db5';
      pair(50, (k) => {
        pivot(74, 43, 0.26 * (motion(k) + peek + cheer - recoil), () => {
          fill('M67 19 Q85 9 93 25 L90 26 Q98 31 95 42 L92 41 Q92 56 72 57Z', gray);
          oval(80, 35, 10.5, 12, '#e3bfd4', -0.3);
        });
      });
      fill('M17 59 C17 11 83 11 83 59 Q85 87 50 88 Q15 87 17 59Z', gray);
      fill('M24 68 Q33 61 50 63 Q67 61 76 68 Q75 85 50 85 Q25 85 24 68Z', '#e9e4ef');
      eyes(50, 55, 17, 1.02);
      oval(50, 59 - 1.7 * gesture, 8.8, 12.3 + gesture, ink);
      if (size > 28) oval(47, 54 - 1.7 * gesture, 2.5, 3.25, '#787486', 0.3);
      mouth(50, 76, 0.86);
      break;
    }
    case 8: {
      // A floating otter drums on the ridges of a shell.
      c.translate(2.5, 0);
      const fur = dark ? '#ce9165' : '#a46749',
        paw = dark ? '#966147' : '#744731';
      pivot(71, 49, 0.14 * gesture, () => {
        oval(80, 39, 8.8, 15.2, paw, 0.64);
        oval(67, 37, 7.7, 14, paw, 0.13);
      });
      fill('M16 48 C18 32 41 43 57 45 Q74 42 79 34 C104 61 67 92 36 89 Q9 86 16 48Z', fur);
      oval(53, 68, 26, 15, '#efba88', -0.36);
      pivot(34, 43, -0.21, () => {
        for (const k of [-1, 1]) oval(34 + 23 * k, 29, 7.9, 8.4, paw);
        oval(34, 44, 29, 26, fur);
        fill('M10 47 Q11 29 34 34 Q57 29 58 47 C58 68 10 68 10 47Z', '#ffe2bc');
        eyes(34, 44, 11, 0.89);
        nose(34, 50, 0.86);
        mouth(34, 56, 0.71);
      });
      pivot(59, 71, 0.19 * gesture, () => {
        fill('M50 73 C40 65 47 56 54 58 C56 52 65 52 67 58 C74 57 77 65 70 72 Q62 79 50 73Z', '#d75d50');
        line('M54 62 L58 70 M65 61 L63 69', '#ffb797', 3.2);
      });
      oval(43, 76 - 3.7 * gesture, 10, 7, paw, -0.42);
      oval(74, 66 + 2.8 * gesture, 8, 6.7, paw, 0.6);
      break;
    }
    case 9: {
      // Short wings fan outward, hinged beneath the shoulders.
      const blue = dark ? '#5377a4' : '#344b70',
        gold = '#f29a36';
      pair(50, (k) => {
        oval(65, 86, 11, 5.7, gold, 0.16);
        pivot(71, 46, -0.34 * gesture - (ask && k > 0 ? 0.86 : smile ? 0.58 : 0), () => {
          fill('M68 39 Q83 38 91 60 Q92 67 86 65 Q72 61 67 49Z', blue);
        });
      });
      fill('M16 64 C16 28 25 10 50 10 C75 10 84 28 84 64 C84 94 16 94 16 64Z', blue);
      fill('M24 63 Q24 55 29 49 C19 23 41 20 50 33 C59 20 81 23 71 49 Q76 55 76 63 C76 92 24 92 24 63Z', cream);
      eyes(50, 42, 12.6, 1.02);
      cheeks(50, 52, 17);
      fill('M41 53 Q50 45 59 53 Q50 63 41 53Z', gold);
      break;
    }
    case 10: {
      // Each arm follows its neighbour with a small phase delay.
      const skin = dark ? '#f58b9c' : '#db5976',
        deep = dark ? '#b84969' : '#a8335c';
      for (const k of [-1, 1]) {
        const bend = motion(k * 1.9) * 5 + gesture * 5;
        line('M50 51 Q' + (50 + k * 37) + ' ' + (90 + bend) + ' ' + (50 + k * 31) + ' ' + (79 + bend), deep, 12);
        line(
          'M' + (50 + k * 19) + ' 56 Q' + (50 + k * 33) + ' 79 ' + (50 + k * 40) + ' ' + (60 - 8 * gesture),
          skin,
          12.4,
        );
        line(
          'M' +
            (50 + k * 10) +
            ' 57 Q' +
            (50 + k * (8 + 4 * motion(k))) +
            ' 76 ' +
            (50 + k * (17 - 3 * gesture)) +
            ' ' +
            (82 - k * 4 * gesture),
          skin,
          15.2,
        );
      }
      fill('M15 54 Q15 13 50 13 Q85 13 85 54 C85 81 15 81 15 54Z', skin);
      line('M26 34 Q30 25 40 24', '#ffb8b8', 4.5);
      eyes(50, 46, 14.7, 1.07);
      cheeks(50, 55, 22, '#ffb4aa');
      oval(50, 57, 7.5, 7.1, '#ffb9a9');
      if (smile || worry) mouth(50, 57, 0.79);
      else oval(50, 57, ask ? 4.6 : 3.6, ask ? 5 : work ? 2.3 : 3.7, ink);
      break;
    }
    case 11: {
      // Two star points stretch while the lower rays stay planted.
      const body = dark ? '#ffb154' : '#ee9333',
        coral = '#c35c29';
      const a = 7 * gesture,
        b = 6 * motion(1.5) + 4 * cheer + 4 * peek;
      fill(
        'M42 14 Q50 1 58 14 L66 34 L86 ' +
          (34 - a) +
          ' C99 ' +
          (34 - a) +
          ' 98 ' +
          (44 - a) +
          ' 89 ' +
          (50 - a) +
          ' L72 62 L78 81 Q81 95 68 89 L50 78 L31 89 Q17 95 22 80 L28 62 L10 ' +
          (50 + b) +
          ' Q-5 ' +
          (35 + b) +
          ' 14 ' +
          (34 + b) +
          ' L34 34Z',
        body,
      );
      for (const [x, y, r] of [
        [50, 23, 3.9],
        [44, 30, 2.1],
        [56, 30, 2.1],
        [19, 43 + b, 3.1],
        [81, 43 - a, 3.1],
        [32, 77, 3.1],
        [68, 77, 3.1],
      ])
        oval(x, y, r, r, '#ffe8b6');
      eyes(50, 48, 12.2, 1.05);
      cheeks(50, 58, 18, coral);
      mouth(50, 59, 1.1);
      break;
    }
    case 12: {
      // The hind flippers kick up behind a resting seal.
      const coat = dark ? '#a5cfdd' : '#83adc4',
        flipper = dark ? '#79a6c3' : '#598aa8';
      pivot(77, 55, 0.24 * gesture, () => {
        fill('M74 62 Q60 43 74 32 Q83 30 82 46 Q88 35 96 39 Q98 54 80 62Z', flipper);
      });
      fill('M8 49 C10 15 49 12 60 36 Q69 56 89 49 C89 76 70 84 39 83 Q2 81 8 49Z', coat);
      fill('M14 60 Q36 48 52 60 Q67 68 76 63 C68 86 18 84 14 60Z', '#dae8e9');
      oval(35, 55, 16, 10, '#e7f1ee');
      for (const k of [-1, 1]) {
        line('M' + (35 + k * 13) + ' 55 l' + k * 15 + ' -3 M' + (35 + k * 14) + ' 59 l' + k * 13 + ' 3', ink, 2.2);
      }
      eyes(35, 42, 13, 0.99);
      nose(35, 52, 0.86);
      mouth(35, 59, 0.74);
      oval(55, 74, 8, 16, flipper, -0.92 + 0.19 * motion(0.5) + 0.15 * cheer);
      oval(22, 77, 7, 13, flipper, 0.93);
      break;
    }
    case 13: {
      // A little puffer expands its spines on the out-breath.
      const gold = dark ? '#fbd06a' : '#efb33a',
        amber = '#db7c26';
      pivot(75, 52, 0.28 * gesture, () => {
        fill('M70 52 Q92 27 95 40 Q99 55 94 64 Q92 76 70 52Z', amber);
      });
      const puff = 1 + 0.051 * gesture + (ask ? 0.04 : sleep ? -0.05 : 0);
      pivot(
        44,
        51,
        0,
        () => {
          for (const a of [-1.14, -0.54, 0.03, 0.59, 1.14, 2.56, 3.19, 3.8])
            pivot(44, 51, a, () => fill('M37 24 L42 11 Q44 7 46 11 L50 24Z', amber));
          oval(44, 51, 35.6, 34.9, gold);
          fill('M11 58 Q37 45 57 57 Q71 61 77 56 C71 93 19 94 11 58Z', '#ffecbe');
          for (const [x, y, r] of [
            [31, 30, 3],
            [43, 24, 3.6],
            [55, 30, 3.1],
          ])
            oval(x, y, r, r, amber);
        },
        puff,
        puff,
      );
      eyes(36, 45, 14, 1.06);
      oval(34, 58, 8, 6.8, amber);
      if (smile || worry) mouth(34, 58, 0.83);
      else oval(34, 58, 3.9, ask ? 4 : 2.8, ink);
      oval(66, 56, 11, 7.7, amber, -0.21 + gesture * 0.44);
      break;
    }
    case 14: {
      // The striped caudal fan sculls behind the dorsal fin.
      const orange = dark ? '#ff905c' : '#f5763e',
        rim = '#4f3d3c';
      pivot(69, 50, 0.29 * gesture + (sleep ? 0.21 : 0), () => {
        fill('M63 50 Q95 12 95 45 L95 58 Q94 85 63 50Z', rim);
        fill('M66 50 Q90 24 91 44 L91 59 Q89 75 66 50Z', orange);
        fill('M74 41 Q81 50 74 59 L81 62 Q87 49 81 38Z', cream);
      });
      fill('M22 30 Q36 7 56 14 Q65 17 59 32Z M37 68 Q44 93 62 83 L60 65Z', rim);
      fill('M28 29 Q40 14 54 18 Q58 19 55 29Z M43 70 Q49 82 58 80 L54 66Z', orange);
      const fish = 'M5 51 C5 23 46 6 76 43 L76 58 C50 91 5 81 5 51Z';
      fill(fish, orange);
      c.save();
      c.clip(fish);
      for (const [d, r] of [
        ['M42 20 Q31 49 43 81', 10],
        ['M59 22 Q54 52 60 76', 9],
      ] as const) {
        line(d, rim, r + 5.4);
        line(d, cream, r);
      }
      c.restore();
      eye(20, 45, 1.17, ink, -1, 0.48);
      mouth(17, 58, 0.91);
      pivot(44, 50, 0.35 * gesture, () => {
        fill('M43 49 Q58 45 61 61 Q47 66 43 49Z', '#da5232', rim, 2.4);
      });
      break;
    }
    case 15: {
      // A sea turtle takes alternating strokes with long paddle-shaped fins.
      const green = dark ? '#86d5a3' : '#62b881',
        deep = dark ? '#439c82' : '#2e826d',
        shell = dark ? '#2b8777' : '#236b5a';
      pivot(48, 36, -0.27 * gesture, () => {
        fill('M42 41 Q25 19 38 9 Q55 10 59 39Z', deep);
      });
      pivot(78, 53, -0.22 * gesture, () => {
        fill('M76 49 Q98 48 95 71 Q77 71 76 49Z', green);
      });
      fill('M26 55 C26 12 81 6 91 52 Q69 76 26 55Z', shell);
      fill('M34 43 L42 29 L56 34 L55 48 L39 53Z M46 26 Q58 19 70 26 L60 32Z M62 36 L74 29 L84 44 L72 50 L61 47Z', deep);
      fill('M22 53 Q55 65 89 52 Q74 79 27 67Z', '#f1d99c');
      oval(24, 47, 20, 19.3, green, -0.32);
      eye(20, 43, 1.12, ink, -1);
      mouth(14, 54, 0.83);
      oval(34, 51, 3.2, 2.4, deep, -0.25);
      pivot(46, 58, -0.39 * gesture + (ask ? -0.25 : 0), () => {
        fill('M40 59 C46 49 70 62 67 88 Q39 88 40 59Z', green);
        oval(52, 69, 4, 3, deep, 0.58);
        oval(59, 77, 2.8, 2.4, deep);
      });
      break;
    }
  }
  c.restore();
}
