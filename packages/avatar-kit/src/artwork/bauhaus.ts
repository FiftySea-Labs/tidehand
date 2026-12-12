import { type AvatarPose, cos, mix, sin, TAU } from './pose';
import { studioPen } from './shapes';
import type { VectorPen } from './vector';

const BAUHAUS_ACCENTS = [
  '#d85a42', // geo-mask (coral)
  '#3b6ec2', // geo-arch (cobalt)
  '#d85a42', // geo-totem (coral)
  '#2e855a', // geo-owl (sage)
  '#6c53b8', // geo-monolith (violet)
  '#c98324', // geo-crescent (amber)
  '#ba436f', // geo-knight (rose)
  '#1d7c87', // geo-cyclops (teal)
  '#6c53b8', // geo-orbit (violet)
  '#3b6ec2', // geo-prism (cobalt)
  '#2e855a', // geo-portal (sage)
  '#c98324', // geo-tower (amber)
  '#d85a42', // geo-balance (coral)
  '#1d7c87', // geo-arcade (teal)
  '#ba436f', // geo-pendulum (rose)
  '#3b6ec2', // geo-twin (cobalt)
] as const;

function pulseOnce(still: boolean, age: number, duration: number, cycles = 1) {
  if (still || age >= duration || age < 0) return 0;
  return sin((age / duration) * Math.PI * cycles) * sin((age / duration) * Math.PI);
}

function drawGeoPupil(c: VectorPen, x: number, y: number, r: number, p: AvatarPose, ink: string) {
  const { state: s, blink } = p;
  const { line, path } = studioPen(c);
  if (s === 'done') {
    path(`M${x - r} ${y + 1}Q${x} ${y - r * 1.1} ${x + r} ${y + 1}`, ink, Math.max(2.3, r * 0.72));
  } else if (s === 'error') {
    line(x - r * 0.85, y - r * 0.85, x + r * 0.85, y + r * 0.85, Math.max(2.2, r * 0.65), ink);
    line(x + r * 0.85, y - r * 0.85, x - r * 0.85, y + r * 0.85, Math.max(2.2, r * 0.65), ink);
  } else if (s === 'offline' || blink > 0.78) {
    line(x - r, y, x + r, y, Math.max(2.2, r * 0.65), ink);
  } else if (s === 'working') {
    c.fillStyle = ink;
    c.beginPath();
    c.roundRect(x - r, y - r * 0.45, r * 2, r * 0.9, r * 0.4);
    c.fill();
  } else {
    const ry = r * (1 - 0.82 * blink);
    c.fillStyle = ink;
    c.beginPath();
    c.ellipse(x, y, r, Math.max(0.6, ry));
    c.fill();
  }
}

export function drawBauhaus(c: VectorPen, p: AvatarPose, slot: number) {
  const { state: s, t, age, hero, still, dark, effort, dx, dy } = p;
  const { disk, rect, path, line } = studioPen(c);
  const ink = dark ? '#eae6df' : '#222120';
  const warm = dark ? '#383633' : '#f4efe6';
  const base0 = BAUHAUS_ACCENTS[slot] ?? p.color;
  const primary = dark ? mix(base0, '#ffffff', 0.22) : base0;
  const secondary = dark ? '#eab154' : '#c98324';
  const tertiary = dark ? '#52c0cc' : '#1d7c87';
  const red = dark ? '#eb7861' : '#d85a42';

  const think = s === 'thinking';
  const work = s === 'working';
  const wait = s === 'waiting';
  const done = s === 'done';
  const err = s === 'error';
  const off = s === 'offline';

  const idleBreath = hero && s === 'idle' && !still ? sin((t * TAU) / 4.2) : 0;
  const sway = think && !still ? sin((t * TAU) / 3.4) * effort : 0;
  const beat = work && !still ? sin((t * TAU) / 0.88) * effort : 0;
  const phase = still ? 0.35 : (t / 1.8) % 1;
  const pop = done ? pulseOnce(still, age, 0.62, 1) : 0;
  const peek = wait ? pulseOnce(still, age, 0.64, 1) : 0;
  const shake = err ? pulseOnce(still, age, 0.44, 3) : 0;

  c.save();
  c.translate(
    50 + shake * 2.8,
    50 - pop * (hero ? 4.2 : 2.6) - peek * (hero ? 2.6 : 1.6) - idleBreath * 1.0 + (off ? 2.5 : 0),
  );
  c.rotate((think ? sway * 0.06 : err ? -0.07 + shake * 0.05 : idleBreath * 0.018) * (hero ? 1 : 0.72));
  c.translate(-50, -50);

  const gx = dx * 0.42;
  const gy = dy * 0.38;

  switch (slot) {
    case 0: {
      // geo-mask: Bauhaus split-circle mask
      path('M50 14A36 36 0 0 0 50 86Z', primary);
      path('M50 14A36 36 0 0 1 86 50H50Z', warm);
      path('M50 50H86A36 36 0 0 1 50 86Z', ink);
      disk(35, 45, 7.2, warm);
      drawGeoPupil(c, 35 + gx * 0.6, 45 + gy * 0.6, 3.3, p, ink);
      if (off) line(57, 45, 72, 45, 2.8, ink);
      else path(`M57 45A7.5 7.5 0 0 1 72 45Z`, ink);
      path('M50 50V64H39Z', secondary);
      rect(54, 65 + (done ? -2 : 0), 16, 5, 2.5, warm);
      break;
    }
    case 1: {
      // geo-arch: cobalt architectural arch guardian with rising amber sun
      path('M22 86V44A28 28 0 0 1 78 44V86Z', primary);
      path('M33 86V55A17 17 0 0 1 67 55V86Z', ink);
      const sunY = off ? 42 : work ? 34 - Math.abs(beat) * 4 : wait ? 30 - peek * 3 : 34;
      disk(50, sunY, 10.5, secondary);
      drawGeoPupil(c, 42 + gx * 0.5, 56 + gy * 0.5, 3.8, p, warm);
      drawGeoPupil(c, 58 + gx * 0.5, 56 + gy * 0.5, 3.8, p, warm);
      rect(16, 81, 68, 7, 3.5, ink);
      break;
    }
    case 2: {
      // geo-totem: Clasp Tide interlocking 2x2 Bauhaus totem
      const shift = work ? beat * 2.4 : think ? sway * 2 : 0;
      rect(18 - shift * 0.4, 18, 32, 32, 16, primary);
      rect(50 + shift * 0.4, 50, 32, 32, 16, tertiary);
      rect(50, 18 - shift * 0.3, 32, 32, 4, ink);
      rect(18, 50 + shift * 0.3, 32, 32, 4, warm);
      disk(34, 34, 6, warm);
      disk(66, 34, 6, warm);
      drawGeoPupil(c, 66 + gx * 0.5, 34 + gy * 0.5, 2.8, p, ink);
      line(24, 66, 44, 66, 5, ink);
      disk(66, 66, 5, ink);
      break;
    }
    case 3: {
      // geo-owl: sage geometric Bauhaus owl
      path('M22 18L42 28L22 42Z', ink);
      path('M78 18L58 28L78 42Z', ink);
      path('M22 28H78V62A28 28 0 0 1 22 62Z', primary);
      disk(37, 45, 12.5, warm);
      disk(63, 45, 12.5, warm);
      drawGeoPupil(c, 38 + gx * 0.7, 45 + gy * 0.7, 5.0, p, ink);
      drawGeoPupil(c, 62 + gx * 0.7, 45 + gy * 0.7, 5.0, p, ink);
      path('M50 51L57 60L50 69L43 60Z', secondary);
      path('M35 74H65A18 18 0 0 1 35 74Z', ink);
      break;
    }
    case 4: {
      // geo-monolith: violet stepped monolith walker
      rect(22, 20, 56, 50, 12, primary);
      rect(32, 70, 14, 16 - (work ? Math.max(0, beat) * 4 : 0), 4, ink);
      rect(54, 70, 14, 16 - (work ? Math.max(0, -beat) * 4 : 0), 4, ink);
      rect(30, 32, 40, 18, 9, warm);
      drawGeoPupil(c, 42 + gx * 0.6, 41 + gy * 0.5, 4.0, p, ink);
      drawGeoPupil(c, 58 + gx * 0.6, 41 + gy * 0.5, 4.0, p, ink);
      rect(36, 57, 28, 5, 2.5, secondary);
      break;
    }
    case 5: {
      // geo-crescent: amber geometric crescent herald
      path('M60 16C33 16 16 32 16 50C16 68 33 84 60 84C42 78 36 65 36 50C36 35 42 22 60 16Z', primary);
      const orbY = off ? 58 : work ? 48 + beat * 5 : think ? 48 + sway * 4 : 48;
      disk(66, orbY, 13, ink);
      drawGeoPupil(c, 66 + gx * 0.5, orbY + gy * 0.5, 4.2, p, warm);
      rect(23, 46, 10, 8, 4, warm);
      break;
    }
    case 6: {
      // geo-knight: rose geometric chess knight
      path('M28 84H72V74H28Z', ink);
      path('M32 74L38 46L26 42L38 18H60C70 18 74 28 70 42L64 74Z', primary);
      path('M38 18L26 30L38 30Z', secondary);
      disk(52, 34, 8, warm);
      drawGeoPupil(c, 52 + gx * 0.5, 34 + gy * 0.5, 3.4, p, ink);
      rect(44, 54, 18, 6, 3, warm);
      break;
    }
    case 7: {
      // geo-cyclops: teal geometric cyclops observer
      path('M20 50A30 30 0 0 1 80 50V82H20Z', primary);
      rect(20, 64, 60, 18, 4, ink);
      disk(50, 44, 15, warm);
      drawGeoPupil(c, 50 + gx * 0.9, 44 + gy * 0.7, 6.2, p, ink);
      rect(34, 70, 32, 6, 3, secondary);
      break;
    }
    case 8: {
      // geo-orbit: violet dome with orbiting coral sun
      rect(18, 64, 64, 22, 4, ink);
      path('M24 64A26 26 0 0 1 76 64Z', primary);
      disk(44, 48, 11, warm);
      drawGeoPupil(c, 46 + gx * 0.6, 48 + gy * 0.6, 4.5, p, ink);
      const ang = off ? 0.5 : work ? phase * TAU : think ? -0.6 + sway * 0.7 : -0.7 + idleBreath * 0.1;
      disk(50 + 26 * cos(ang), 44 + 22 * sin(ang), 9.5, red);
      rect(28, 72, 24, 6, 3, warm);
      disk(68, 75, 3.5, red);
      break;
    }
    case 9: {
      // geo-prism: cobalt modernist triangle + overlapping half-disc
      path('M50 14L84 80H16Z', primary);
      const shift = work ? beat * 4.5 : think ? sway * 3.2 : 0;
      path('M50 38A21 21 0 0 1 50 80Z', ink);
      disk(46 + shift, 56, 11, secondary);
      disk(46 + shift * 0.6, 56, 4.5, warm);
      break;
    }
    case 10: {
      // geo-portal: sage revolving geometric portal
      rect(18, 18, 64, 64, 10, warm);
      path('M18 18H50V82H18Z', primary);
      const rot = off ? 0 : work ? phase * TAU : think ? sway * 0.8 : done ? pop * 1.2 : idleBreath * 0.1;
      c.save();
      c.translate(50, 50);
      c.rotate(rot);
      path('M0 -24A24 24 0 0 1 24 0H0Z', ink);
      path('M0 24A24 24 0 0 1 -24 0H0Z', secondary);
      disk(0, 0, 7, warm);
      c.restore();
      break;
    }
    case 11: {
      // geo-tower: amber stepped architectural tower
      const lift = work ? Math.abs(beat) * 3.5 : think ? sway * 2 : 0;
      rect(18, 68, 64, 16, 4, ink);
      rect(26, 48 - lift * 0.4, 48, 18, 4, primary);
      rect(36, 28 - lift * 0.8, 28, 18, 4, secondary);
      disk(50, 18 - lift, 7.5, red);
      rect(34, 54, 12, 6, 3, warm);
      rect(54, 54, 12, 6, 3, warm);
      break;
    }
    case 12: {
      // geo-balance: coral Bauhaus kinetic seesaw balance
      path('M50 56L66 84H34Z', ink);
      const tilt = off ? 0.18 : work ? beat * 0.22 : think ? sway * 0.16 : err ? -0.28 : done ? 0 : idleBreath * 0.04;
      c.save();
      c.translate(50, 54);
      c.rotate(tilt);
      rect(-34, -4, 68, 8, 4, primary);
      disk(-24, -15, 10, secondary);
      rect(14, -24, 18, 18, 3, tertiary);
      c.restore();
      break;
    }
    case 13: {
      // geo-arcade: teal double-arch colonnade
      path('M16 84V44A17 17 0 0 1 50 44V84Z', primary);
      path('M50 84V44A17 17 0 0 1 84 44V84Z', ink);
      const hop = work ? beat * 4 : think ? sway * 3 : 0;
      disk(33, 52 - hop, 8.5, warm);
      disk(67, 52 + hop, 8.5, secondary);
      rect(14, 18, 72, 9, 4.5, red);
      break;
    }
    case 14: {
      // geo-pendulum: rose geometric swinging pendulum
      rect(20, 16, 60, 10, 5, ink);
      const ang = off
        ? 0
        : work
          ? beat * 0.45
          : think
            ? sway * 0.3
            : wait
              ? -0.25 + peek * 0.3
              : err
                ? 0.4
                : idleBreath * 0.08;
      c.save();
      c.translate(50, 24);
      c.rotate(ang);
      line(0, 0, 0, 44, 4.5, ink);
      disk(0, 48, 14, primary);
      disk(0, 48, 5.5, warm);
      c.restore();
      break;
    }
    case 15: {
      // geo-twin: cobalt dual interlocking discs
      const sep = work ? beat * 4 : think ? sway * 3 : done ? 0 : 2;
      disk(38 - sep, 50, 22, primary);
      disk(62 + sep, 50, 22, ink);
      disk(38 - sep, 50, 8, warm);
      disk(62 + sep, 50, 8, secondary);
      break;
    }
  }

  c.restore();
}
