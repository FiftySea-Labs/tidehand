import type { VectorPen } from './vector';
import type { AvatarPose } from './pose';

export function drawDevice(ctx: VectorPen, p: AvatarPose, n: number) {
  const { state, t, age, still, hero, dark, ink, cream } = p;
  const think = state === 'thinking',
    work = state === 'working';
  const wait = state === 'waiting',
    error = state === 'error';
  const done = state === 'done',
    off = state === 'offline';
  const { sin, cos, PI, max, min } = Math,
    tau = 2 * PI;
  const small = p.size < 36;
  const energy = still ? 0 : p.effort;
  const rate = (work ? 1 : think ? 0.43 : 0) * energy;
  const turn = t * rate * tau;
  const wave = rate ? sin((tau * t) / (work ? 1.22 : 3.64)) * energy : 0;
  const lag = rate ? sin((tau * t) / (work ? 1.22 : 3.64) - 0.85) * energy : 0;
  function spring(seconds: number, k = 1) {
    if (still || age >= seconds) return 0;
    const u = max(0, age / seconds);
    return sin(u * PI) * sin(k * u * PI);
  }
  const lift = done ? spring(0.62) : wait ? 0.76 * spring(0.44) : 0;
  const shake = error ? spring(0.46, 3.8) : 0;
  const motion = wave + lift + shake;
  const slate = '#28364b',
    navy = '#19273a',
    steel = '#546683';
  const bright = dark ? '#f8f0df' : '#fff5df';
  const warm = dark ? '#ff8264' : '#e96141';
  const orange = '#f38b3c',
    gold = '#ffc054',
    straw = '#ffe390';
  const cold = dark ? '#76a8f8' : '#5684dc';
  const jade = dark ? '#67ceaf' : '#39a288',
    jadeD = '#217769';
  const violet = dark ? '#b7a3fb' : '#9982e7';
  const metal = dark ? '#a1abc6' : '#56647d';
  const rim = dark ? '#8b9bbb' : slate;
  function box(x: number, y: number, w: number, h: number, r: number | [number, number, number, number], f: string) {
    ctx.fillStyle = f;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    ctx.fill();
  }
  function oval(x: number, y: number, w: number, h: number, f: string, a = 0) {
    ctx.fillStyle = f;
    ctx.beginPath();
    ctx.ellipse(x, y, w, h, a);
    ctx.fill();
  }
  function ball(x: number, y: number, r: number, f: string) {
    oval(x, y, r, r, f);
  }
  function path(d: string, f: string) {
    ctx.fillStyle = f;
    ctx.fill(d);
  }
  function line(d: string, w: number, f: string) {
    ctx.lineWidth = w;
    ctx.strokeStyle = f;
    ctx.stroke(d);
  }
  function bar(x: number, y: number, u: number, v: number, w: number, f: string) {
    ctx.strokeStyle = f;
    ctx.lineWidth = w;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(u, v);
    ctx.stroke();
  }
  function pivot(x: number, y: number, a: number, fn: () => void) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(a);
    ctx.translate(-x, -y);
    fn();
    ctx.restore();
  }
  function each(fn: (sign: number) => void) {
    fn(-1);
    fn(1);
  }
  function mirror(fn: (sign: number) => void) {
    each((s) => {
      ctx.save();
      ctx.translate(50, 0);
      ctx.scale(s, 1);
      ctx.translate(-50, 0);
      fn(s);
      ctx.restore();
    });
  }
  function face(x: number, y: number, gap = 10, h = 14, f = cream, style = 0) {
    const b = still ? 0 : p.blink;
    const away = min(1, gap / 11);
    const moveX = still ? (think ? 2.7 : 0) : p.dx;
    const moveY = still ? (think ? -3 : work ? 2 : wait ? -1.6 : 0) : p.dy;
    each((s) => {
      const r = min(5.4, gap * 0.45);
      const a = x + gap * s + away * (moveX * 0.69 + shake);
      const v = y + away * (moveY * 0.8 - lift * 1.45);
      const width = max(3.1, min(gap * 0.5, h * 0.34));
      if (done || off) {
        const sign = done ? 1 : -1;
        const depth = done ? h * (0.42 + 0.08 * lift) : h * 0.17;
        const k = v + sign * depth * 0.4;
        ctx.beginPath();
        ctx.moveTo(a - r, k);
        ctx.quadraticCurveTo(a, k - sign * depth * 1.55, a + r, k);
        ctx.strokeStyle = f;
        ctx.lineWidth = width;
        ctx.stroke();
      } else if (error) {
        bar(a - r, v - s * 2.2, a + r, v + s * 2.2, width * 1.1, f);
      } else {
        const tall = h * (wait ? 1.18 : work ? 0.55 : think ? 1 + s * 0.12 : 1);
        const high = max(width, tall * (1 - b) + b * width);
        const wide = min(gap * 1.08, h * (work ? 0.79 : wait ? 0.7 : style === 1 ? 0.74 : 0.61));
        pivot(a, v, work ? -0.22 * s : 0, () => {
          box(a - wide / 2, v - high / 2, wide, high, style === 2 ? 1.15 : min(wide, high) / 2, f);
        });
      }
    });
  }
  ctx.save();

  ctx.translate(shake * (hero ? 2.5 : 1), 0);
  pivot(50, 57, (hero ? 0.035 : 0.016) * (shake + lift), () => {
    switch (n) {
      case 0: {
        // A telescoping whip and sweeping analog tuner.
        pivot(72, 33, off ? -0.36 : 0.08 * motion, () => {
          bar(72, 33, 30, 9, 4, metal);
          ball(30, 9, 4, warm);
        });
        box(19, 25, 14, 11, 4, slate);
        box(64, 26, 14, 10, 4, slate);
        each((s) => box(50 + s * 25 - 7, 77, 14, 11, 4, rim));
        box(7, 30, 86, 54, 13, '#c1762b');
        box(7, 29, 86, 51, 13, gold);
        ball(35, 54, 21, '#f89936');
        ball(35, 54, 18.8, '#24373e');
        face(35, 54, 7.5, 12.4, straw);
        box(59, 39, 27, 10, 4, '#694434');
        box(70 + 8 * motion, 40, 4, 8, 1, bright);
        ball(72.5, 63, 10.5, '#e59933');
        ball(72.5, 62, 9.5, cream);
        pivot(72.5, 62, motion * 0.98, () => bar(72.5, 61, 72.5, 56, 3, slate));
        break;
      }
      case 1: {
        // A cassette with independent spindles behind the eyes.
        pivot(50, 50, -0.105 + 0.027 * motion, () => {
          box(8, 18, 84, 66, 9, '#ac423b');
          box(8, 16, 84, 65, 9, warm);
          box(14, 23, 72, 42, 7, bright);
          box(23, 28, 53, 4, 2, '#ed9b52');
          box(17, 35, 66, 26, 13, slate);
          box(43, 43, 14, 10, 3, '#8997a5');
          each((s) => {
            const x = 50 + s * 19;
            ball(x, 48, 10.6, cream);
            pivot(x, 48, turn * 0.62 + 0.47 * (lift + shake), () => {
              const count = small ? 2 : 4;
              for (let i = 0; i < count; i++) {
                const a = (tau * i) / count;
                ball(x + 9 * cos(a), 48 + 9 * sin(a), 1.9, '#f99669');
              }
            });
          });
          face(50, 48, 19, 11.5, ink, 1);
          path('M21 81L25 71Q26 69 29 69H71Q74 69 75 71L79 81Z', '#b64640');
          each((s) => ball(50 + s * 16, 75, 3.1, bright));
        });
        break;
      }
      case 2: {
        // The instant print rises from the top slot.
        const feed = 6 - 3 * wave - 6 * lift + 2 * shake;
        ctx.save();
        ctx.translate(0, feed);
        box(28, 5, 44, 41, 3, dark ? bright : '#c8d2d6');
        box(32, 9, 36, 21, 1, '#87c3ca');
        ball(58, 16, 4, straw);
        path('M32 26L42 17L52 24L59 20L68 27V32H32Z', jadeD);
        ctx.restore();
        box(12, 25, 17, 16, 5, warm);
        box(8, 30, 84, 56, 13, jadeD);
        box(8, 28, 84, 53, 12, jade);
        path('M8 47V40Q8 28 20 28H80Q92 28 92 40V47Z', dark ? bright : '#f0dcb7');
        box(69, 33, 15, 9, 3, slate);
        box(14, 34, 11, 6, 3, warm);
        ball(47, 57, 25, slate);
        ball(47, 57, 21.2, '#536d75');
        ball(47, 57, 18.7, navy);
        face(47, 57, 7.5, 12.6);
        if (!small) line('M32 47Q36 41 42 40', 2.8, '#9bd5d6');
        ball(82, 57, 5.3, straw);
        break;
      }
      case 3: {
        // A thumb pad follows the player's direction.
        pivot(50, 51, 0.125 - 0.036 * motion, () => {
          box(18, 8, 64, 85, [10, 10, 22, 10], '#6d56b8');
          box(18, 7, 64, 82, [10, 10, 22, 10], violet);
          box(24, 14, 52, 42, [6, 6, 12, 6], slate);
          box(28, 18, 44, 34, [4, 4, 9, 4], '#cce9ad');
          face(50, 35, 9, 14, '#264838', 2);
          pivot(36, 70, motion * 0.23, () => {
            box(25.5, 66.5, 21, 7, 1.8, navy);
            box(32.5, 59.5, 7, 21, 1.8, navy);
          });
          each((s) => {
            const x = 64 + s * 6.2,
              y = 68 - s * 3.2;
            ball(x, y, 6, '#69518f');
            ball(x, y - 1, 5.2 + s * 1.15 * wave, '#ff796a');
          });
          if (!small) each((s) => bar(44 + s * 5, 83, 49 + s * 5, 81, 3, '#65528e'));
        });
        break;
      }
      case 4: {
        // Brass horn on a bent neck; a warm walnut record cabinet.
        line('M67 59C92 54 80 31 64 30', 10, '#b35c2e');
        pivot(68, 33, motion * 0.125, () => {
          path('M68 27C46 24 43 4 33 9L15 41C13 51 47 42 64 37Q76 38 68 27Z', '#e99739');
          oval(31, 28, 25.6, 16.6, straw, -0.8);
          oval(31, 28, 21.5, 12.1, '#a44a29', -0.8);
          oval(35, 29, 11, 7, '#71372c', -0.8);
          if (!small) line('M56 26L62 29', 2.5, straw);
        });
        oval(44, 57, 26, 6.5, slate);
        oval(44, 55, 9, 3, gold);
        each((s) => box(50 + s * 21 - 6, 81, 12, 10, 3, '#784236'));
        box(16, 58, 68, 29, [4, 4, 9, 9], '#a3402f');
        box(13, 56, 74, 7, 3.5, orange);
        box(24, 63, 52, 21, 9, '#67312a');
        face(50, 73, 10, 11.5, straw);
        break;
      }
      case 5: {
        // The handset tips up and the finger wheel returns home.
        path('M9 72L21 42Q24 35 34 35H66Q76 35 79 42L91 72Q95 87 82 87H18Q5 87 9 72Z', jadeD);
        path('M9 71L20 42Q24 35 33 35H67Q76 35 80 42L91 71Q92 81 82 81H18Q8 81 9 71Z', jade);
        ctx.save();
        ctx.translate(0, -4.6 * lift);
        pivot(50, 27, -0.096 * motion, () => {
          path(
            'M8 30Q8 15 25 13Q50 8 75 13Q92 15 92 30L91 35Q90 40 83 40L73 38Q68 37 68 32V27Q50 23 32 27V32Q32 37 27 38L17 40Q10 41 9 35Z',
            jadeD,
          );
          path(
            'M8 28Q9 15 25 13Q50 8 75 13Q91 15 92 28L91 32Q90 36 84 36L74 34Q69 33 69 28V24Q50 20 31 24V28Q31 33 26 34L16 36Q10 36 9 32Z',
            jade,
          );
        });
        ctx.restore();
        ball(50, 58, 23, bright);
        ball(50, 58, 15, '#214542');
        for (let i = 0; i < 10; i++) {
          const a = (tau * i) / 10 + motion * 0.65;
          ball(50 + 18.8 * cos(a), 58 + 18.8 * sin(a), 2.5, jadeD);
        }
        face(50, 58, 6.4, 11, cream);
        break;
      }
      case 6: {
        // A sliding paper carriage and a stepping row of keys.
        ctx.save();
        ctx.translate(4.1 * motion, -3 * lift);
        box(8, 32, 84, 11, 5, slate);
        box(18, 24, 64, 23, 6, steel);
        box(23, 8, 54, 44, 4, dark ? '#cca581' : '#dcab76');
        box(26, 11, 48, 40, 2, cream);
        face(50, 27, 10.7, 14, navy);
        ctx.restore();
        path('M14 46Q16 40 23 40H77Q84 40 86 46L94 73Q96 88 84 88H16Q4 88 6 73Z', '#36558a');
        path('M14 46Q16 40 23 40H77Q84 40 86 46L94 73Q95 82 84 82H16Q5 82 6 73Z', cold);
        box(20, 47, 60, 6, 3, navy);
        box(42 + motion * 14, 46, 16, 7, 3.5, warm);
        for (let r = 0; r < 2; r++)
          for (let j = 0; j < 6 - r; j++) {
            const x = 20 + 12 * j + 6 * r,
              y = 61 + 10 * r;
            const dip = rate ? max(0, sin(turn * 2.4 - j * 1.3 - r)) * energy : 0;
            box(x - 4.4, y - 3 + 2 * dip, 8.8, 6, 2.4, cream);
          }
        if (!small) box(31, 78, 38, 3.6, 1.8, navy);
        break;
      }
      case 7: {
        // The toast and lever travel in opposite directions.
        const pop = off ? 14 : wait ? -3 : 4.6 * wave - 8 * lift + shake * 3;
        box(11, 42, 74, 30, 14, '#b13c32');
        box(19, 42, 58, 16, 6, '#75362e');
        ctx.save();
        ctx.translate(0, pop);
        path('M23 59V36C11 26 20 12 34 12H60C76 12 83 27 71 36V59Z', '#cc702a');
        path('M28 58V33C18 26 25 17 35 17H59C69 17 76 26 66 33V58Z', '#ffe1a1');
        face(47, 32, 9.5, 12.7, '#583224');
        ctx.restore();
        each((s) => box(47 + s * 24 - 6, 81, 12, 10, 3, slate));
        box(9, 48, 77, 39, 12, '#b64335');
        box(9, 47, 77, 35, 12, warm);
        box(82, 57 - pop * 0.66, 14, 9, 4, slate);
        ball(68, 64, 10, '#c14132');
        ball(68, 63, 8.4, bright);
        pivot(68, 63, motion * 0.92, () => bar(68, 62, 68, 58, 2.8, slate));
        for (let i = 0; i < 3; i++) box(21, 56 + 6 * i, 17, 3, 1.5, '#9e3d32');
        break;
      }
      case 8: {
        // A spacewalk with a hinged glove and reflective visor.
        box(18, 41, 64, 36, 8, '#8096bc');
        each((s) => {
          pivot(50 + s * 10, 69, -s * 0.24, () => {
            box(50 + s * 11 - 9, 66, 18, 26, 8, '#aebfd5');
            box(50 + s * 11 - 9, 66, 18, 21, 7, cream);
          });
        });
        pivot(29, 56, -0.2 + 0.1 * wave, () => bar(29, 56, 19, 73, 14, '#d7dfed'));
        pivot(70, 58, off ? 1.9 : 0.25 * motion - 0.38 * lift, () => {
          bar(70, 58, 86, 47, 15, '#acbfd4');
          bar(70, 57, 86, 46, 13, bright);
          bar(80, 47, 85, 53, 5, orange);
          ball(87, 44, 7, cream);
        });
        box(29, 48, 42, 34, 12, bright);
        box(39, 65, 22, 12, 4, steel);
        box(42, 68, 8, 6, 2, '#81d6e3');
        ball(55, 71, 3, orange);
        pivot(49, 44, 0.08 * lag, () => {
          box(11, 29, 74, 18, 8, cold);
          oval(48, 35, 32, 29, '#bccce1');
          oval(48, 34, 31, 27, cream);
          box(22, 17, 52, 38, 17, slate);
          box(25, 20, 46, 32, 15, navy);
          line('M29 31Q31 25 37 24', 3.4, '#718aa7');
          face(48, 36, 10, 14, straw);
        });
        break;
      }
      case 9: {
        // A flying saucer with an independently rotating light belt.
        pivot(50, 53, -0.117 + 0.07 * motion, () => {
          oval(50, 67, 28, 16, '#36778d');
          path('M21 56Q21 17 50 17Q79 17 79 56Z', '#448896');
          path('M25 56Q25 21 50 21Q75 21 75 56Z', '#9ae0db');
          line('M32 37Q34 30 41 28', 4, cream);
          face(50, 41, 10, 13, navy);
          oval(50, 62, 45, 13, slate);
          path('M5 61Q6 53 23 49Q50 55 77 49Q94 53 95 61C95 76 5 76 5 61Z', jade);
          for (let i = 0; i < 10; i++) {
            const a = (i * tau) / 10 + turn * 0.38 + 0.4 * (lift + shake);
            if (cos(a) > 0) oval(50 + 39 * sin(a), 57 + 7 * cos(a), 4.6 * cos(a), 3.7, i % 2 ? straw : cream);
          }
        });
        break;
      }
      case 10: {
        // The engine plume telescopes along the thrust axis.
        pivot(50, 50, 0.52 + 0.047 * motion, () => {
          if (!off) {
            ctx.save();
            ctx.translate(50, 73);
            ctx.scale(1, (work ? 1.08 : 0.84) + 0.18 * motion);
            path('M-12 0Q-11 15 0 23Q11 15 12 0Z', orange);
            path('M-6 0Q-6 11 0 15Q6 11 6 0Z', straw);
            ctx.restore();
          }
          box(34, 66, 32, 12, 5, steel);
          mirror(() => path('M65 41Q88 52 81 78Q80 81 77 78L63 66Z', warm));
          path('M50 4C24 18 24 50 31 68Q50 75 69 68C76 50 76 18 50 4Z', '#d3dce9');
          path('M50 4C28 18 25 46 32 64Q47 69 65 64C73 42 70 20 50 4Z', cream);
          path('M32 25Q38 10 48 4Q50 3 52 4Q63 12 68 25Q50 20 32 25Z', warm);
          ball(50, 44, 18.8, '#6398c5');
          ball(50, 44, 15.9, navy);
          face(50, 44, 6.8, 11.5);
        });
        break;
      }
      case 11: {
        // Hinged photovoltaic wings and a tracking antenna dish.
        pivot(50, 50, -0.32, () => {
          bar(17, 54, 83, 54, 8, metal);
          mirror((s) =>
            pivot(68, 54, 0.12 * s * wave - 0.2 * lift, () => {
              box(73, 32, 21, 44, 4, rim);
              box(75, 34, 17, 40, 2, '#4e80cd');
              bar(83.5, 35, 83.5, 73, 2.2, '#a9d3f9');
              each((d) => bar(76, 54 + d * 6, 91, 54 + d * 6, 2.2, '#a9d3f9'));
            }),
          );
          pivot(50, 39, 0.31 * motion, () => {
            bar(50, 25, 50, 41, 7, metal);
            bar(50, 14, 50, 30, 3.8, metal);
            ball(50, 13, 4, warm);
            path('M33 22H67C66 41 34 41 33 22Z', dark ? bright : '#92aac9');
          });
          box(33, 62, 34, 16, 5, orange);
          box(28, 35, 44, 38, 9, gold);
          box(33, 41, 34, 24, 7, '#563d33');
          face(50, 53, 7.8, 12, bright);
          box(43, 78, 14, 5, 2.5, rim);
        });
        break;
      }
      case 12: {
        // A refractor pivots on a steady tripod.
        bar(46, 56, 26, 87, 8, metal);
        bar(46, 56, 66, 87, 8, metal);
        bar(46, 62, 46, 85, 6, rim);
        pivot(46, 54, -0.31 + 0.106 * motion, () => {
          ctx.save();
          ctx.translate(0, 7);
          box(9, 29, 28, 17, 4, steel);
          box(8, 25, 10, 25, 4, rim);
          box(24, 21, 44, 34, 8, cold);
          box(27, 21, 6, 34, 2, '#92c4fd');
          path('M36 19L71 10V65L36 56Z', cold);
          oval(72, 37.5, 23, 28, metal);
          oval(74, 37.5, 21, 26, bright);
          oval(75, 37.5, 17.8, 22.5, '#233958');
          line('M64 29Q66 23 72 22', 3.2, '#8bc8ef');
          face(75, 38, 7.2, 13, cream);
          ctx.restore();
        });
        ball(46, 57, 9.5, '#284068');
        ball(46, 57, 5.9, gold);
        break;
      }
      case 13: {
        // A small moon travels in front of and behind the equator.
        const a = turn * 0.21 - 2.34 + 0.24 * (lift + shake);
        const moon = () => ball(50 + 45 * cos(a), 50 + 14 * sin(a), 4.6, warm);
        pivot(50, 50, -0.34 + 0.039 * lag, () => {
          oval(50, 50, 47, 15, '#c4673d');
          oval(50, 50, 40, 9, slate);
          if (sin(a) < 0) moon();
          ball(50, 50, 33, '#eb883b');
          ctx.save();
          ctx.beginPath();
          ctx.arc(50, 50, 33, 0, tau);
          ctx.clip();
          box(14, 13, 72, 42, 4, gold);
          box(15, 23, 70, 5, 2, straw);
          box(14, 69, 74, 6, 3, gold);
          ctx.restore();
          face(50, 42, 11, 14, '#562e28', 1);
          path('M3 50C3 71 97 71 97 50L89 50C89 61 11 61 11 50Z', dark ? straw : '#935034');
          if (sin(a) >= 0) moon();
        });
        break;
      }
      case 14: {
        // Two flame ribbons curl behind a faceted comet core.
        const f = motion * 5;
        path('M12 55Q20 31 60 ' + (16 + f) + 'L57 26Q79 11 94 7Q91 27 77 47L87 43Q78 72 51 83Z', warm);
        path('M25 47Q38 36 50 31L45 41Q65 ' + (29 + f) + ' 82 20Q76 40 58 55L73 50L51 73Z', gold);
        pivot(39, 60, 0.21 + 0.091 * lag, () => {
          path(
            'M9 50L21 34Q25 30 32 30L51 33Q58 34 62 41L70 58Q72 64 68 70L55 86Q52 90 45 90L26 88Q19 87 16 81L8 62Q6 56 9 50Z',
            dark ? '#9f8fd7' : '#7160a4',
          );
          oval(28, 43, 7, 4.4, '#504674', -0.33);
          ball(57, 74, 4.6, '#504674');
          ball(21, 72, 3.5, '#544777');
          face(39, 60, 11, 14, cream);
        });
        break;
      }
      case 15: {
        // Lunar rover with a binocular mast and three rolling wheels.
        bar(76, 55, 82, 22, 4, metal);
        ball(82, 21, 5, warm);
        bar(50, 61, 50, 31, 12, steel);
        pivot(50, 44, wave * 0.13 + lift * 0.16 + shake * 0.11, () => {
          box(18, 13, 64, 34, 12, metal);
          each((s) => {
            ball(50 + s * 16.5, 30, 17.5, gold);
            ball(50 + s * 16.5, 30, 13.6, navy);
          });
          face(50, 30, 16.5, 13, '#b5edee');
        });
        box(10, 53, 80, 22, 9, '#d88935');
        box(10, 51, 80, 17, 7, gold);
        box(32, 55, 36, 9, 4, '#694034');
        for (let i = 0; i < 3; i++) {
          const x = 21 + i * 29,
            y = i === 1 ? 79 : 76;
          ball(x, y, 13, rim);
          ball(x, y, 9.4, slate);
          ball(x, y, 5.5, bright);
          pivot(x, y, turn * 0.58 + 0.5 * (lift + shake), () => box(x - 2, y - 5, 4, 7, 2, steel));
        }
        break;
      }
    }
  });
  ctx.restore();
}
