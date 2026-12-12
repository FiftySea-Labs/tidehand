import type { VectorPen } from './vector';
import { type AvatarPose, mix, TAU, sin, cos } from './pose';
import { studioPen } from './shapes';

function drawWave(c: VectorPen, p: AvatarPose) {
  const { state: s, t, age, hero, still, index, color, ink, cream, effort, blink } = p;
  const think = s === 'thinking',
    busy = s === 'working',
    wait = s === 'waiting',
    happy = s === 'done',
    sleep = s === 'offline',
    oops = s === 'error';
  const deep = mix(color, ink, 0.18),
    face = mix(cream, color, 0.075);
  const pulse = (len: number, n = 1) =>
    still || age >= len ? 0 : sin((age / len) * Math.PI * n) * sin((age / len) * Math.PI);
  const nod = happy ? pulse(0.64, 2) : 0,
    peek = wait ? pulse(0.68) : 0,
    hug = oops ? pulse(0.46) : 0;
  const beat = busy && !still ? sin((t * TAU) / 0.83) * effort : 0;
  const sway = think && !still ? sin((t * TAU) / 3.85) * effort : 0;
  const wrist = still ? 0 : think ? 0.75 * cos((t * TAU) / 2) : 0;
  function oval(x: number, y: number, rx: number, ry: number, tone: string, a = 0) {
    c.fillStyle = tone;
    c.beginPath();
    c.ellipse(x, y, rx, ry, a);
    c.fill();
  }
  function fill(d: string, tone: string) {
    c.fillStyle = tone;
    c.fill(d);
  }
  function arc(x: number, y: number, xm: number, ym: number, x2: number, y2: number, w: number, col: string) {
    c.beginPath();
    c.moveTo(x, y);
    c.quadraticCurveTo(xm, ym, x2, y2);
    c.lineWidth = w;
    c.strokeStyle = col;
    c.stroke();
  }
  c.save();
  for (const k of [-1, 1]) oval(50 + k * 17, 84, 10.5, 6.3, deep, -k * 0.22);
  c.translate(50, 78);
  c.rotate(
    (think
      ? -0.065 + 0.066 * sway
      : wait
        ? 0.09 - 0.11 * peek
        : happy
          ? -0.06 * nod
          : oops
            ? -0.063
            : busy
              ? 0.021 * beat
              : 0) * (hero ? 1 : 0.48),
  );
  c.scale(1 + 0.045 * nod, 1 - (hero ? 0.115 * nod + 0.047 * hug - 0.038 * peek : 0) - (sleep ? 0.09 : 0));
  c.translate(-50, -78);

  // A curling crest, two small fins or a pair of leaves distinguish the siblings.
  const bend = 3.5 * sway + 2.8 * beat - 5 * nod - 4 * peek;
  if (index === 0) {
    fill(
      'M11 60 C10 40 24 27 37 20 C48 13 ' +
        (64 + bend) +
        ' 6 ' +
        (76 + bend) +
        ' 13 C80 15 ' +
        (79 + bend) +
        ' 19 ' +
        (75 + bend) +
        ' 19 C64 19 61 25 68 28 C83 34 90 47 89 61 C88 79 72 88 50 88 C25 88 12 78 11 60Z',
      color,
    );
    if (p.size > 28) arc(28, 35, 35, 26, 46, 23, 3.9, mix(cream, color, 0.39));
  } else {
    if (index === 1) {
      for (const k of [-1, 1]) {
        c.save();
        c.translate(50 + 22 * k, 32);
        c.scale(k, 1);
        c.rotate(bend * 0.037);
        fill('M-12 1 Q-3 -12 12 -16 C17 -17 17 -10 15 -6 L12 15Z', color);
        c.restore();
      }
    } else {
      c.save();
      c.translate(50, 28);
      c.rotate(0.1 + bend * 0.04);
      fill('M0 1 C-4 -12 5 -21 20 -21 Q19 -4 0 -3Z', color);
      fill('M-2 -1 C-13 0 -18 -8 -18 -14 Q-2 -14 -2 -1Z', deep);
      c.restore();
    }
    fill('M10 59 C10 36 27 22 50 22 C74 22 90 38 90 60 C90 76 74 88 50 88 C27 88 10 77 10 59Z', color);
  }
  c.save();
  c.translate(p.dx * 0.42, p.dy * 0.48 + (sleep ? 4 : 0));
  fill('M19 60 C19 46 30 36 44 39 C55 42 60 36 67 39 C80 43 83 54 81 63 C78 75 64 79 50 79 C32 79 19 73 19 60Z', face);
  c.translate(p.dx * 0.66, p.dy * 0.68);
  for (const k of [-1, 1]) {
    const x = 50 + k * 13,
      y = 55 + (busy ? 1 : 0);
    if (p.size > 28 && !sleep) oval(50 + k * 21, 62, 4.6, 2.25, mix(face, color, 0.45));
    if (happy) arc(x - 5.1, y + 2, x, y - 7.6, x + 5.1, y + 2, 3.8, ink);
    else if (sleep || blink > 0.86) arc(x - 4.6, y + 1, x, y + 4.2, x + 4.6, y + 1, 3.3, ink);
    else if (busy) arc(x - 4.2, y + k * 0.72, x, y + 0.7, x + 4.2, y - k * 0.72, 5.8, ink);
    else {
      const h = (wait ? 7.6 : think ? 5.9 + k * 0.7 : oops ? 4.4 : 5.8) * (1 - 0.84 * blink);
      oval(x, y, 4.5, h, ink);
      if (p.size > 28 && h > 4) oval(x + 1.25, y - h * 0.36, 1.4, 1.4, cream);
      if (oops) arc(x - 4.8, y - 8 - k * 2, x, y - 6.4, x + 4.8, y - 8 + k * 2, 2.4, ink);
    }
  }
  if (wait || think) oval(50, 63, wait ? 2.9 : 2.1, wait ? 3.45 : 2.1, ink);
  else if (happy) fill('M44 61 Q50 62 56 61 Q55 69 50 69 Q45 69 44 61Z', ink);
  else if (!sleep) arc(46, 63, 50, oops ? 59 : busy ? 65 : 67, 54, 63, 2.6, ink);
  c.restore();
  // Paws are anchored to the body, with a separate pose for each task.
  for (const k of [-1, 1]) {
    const pose = (state: AvatarPose['state']) => {
      if (state === 'thinking' && k === 1) return [59 + p.dx * 0.5, 71 + wrist, -0.6, 6.9, 10];
      if (state === 'working') return [50 + k * 17, 77 + 4.4 * k * beat, -k * 0.3, 8, 7];
      if (state === 'waiting' && k === 1) return [85.6, 47 - 5 * peek, 0.39 + 1.35 * pulse(0.75, 4), 6.9, 10];
      if (state === 'done')
        return [50 + k * (34 + 4 * Math.abs(nod)), 60 - 13 * Math.abs(nod), k * (1.05 - 0.45 * nod), 6.9, 10];
      if (state === 'error') return [50 + k * (10 - hug), 74 + 1.4 * hug, -k * 0.7, 6.9, 10];
      if (state === 'offline') return [50 + k * 17, 78, k * 1.36, 6.9, 8];
      return [50 + k * 31, 72, 0.6 * k, 6.9, 10];
    };
    const prev = pose(p.previous),
      blend = still ? 1 : 1 - (1 - Math.min(1, age / 0.23)) ** 3;
    const [x, y, a, rx, ry] = pose(s).map((n, j) => prev[j] + blend * (n - prev[j]));
    oval(x, y, rx + 1.55, ry + 1.55, cream, a);
    oval(x, y, rx, ry, color, a);
  }
  c.restore();
}
function drawWhale(ctx: VectorPen, p: AvatarPose) {
  const { state, age, color, ink, cream, index, hero, still } = p;
  const active = state === 'working',
    ponder = state === 'thinking';
  const wait = state === 'waiting',
    joy = state === 'done';
  const sad = state === 'error',
    asleep = state === 'offline';
  const tau = 2 * Math.PI,
    t = still ? 0 : p.t;

  const phase = t * tau * (active ? 1.03 : 0.48) + index * 1.75;
  const beat = still || asleep ? 0 : active ? p.effort : ponder ? 0.37 * p.effort : hero && state === 'idle' ? 0.18 : 0;
  const pulse = (duration: number) => (still || age >= duration || age < 0 ? 0 : sin((Math.PI * age) / duration));
  const delight = joy ? pulse(0.72) : 0,
    curious = wait ? pulse(0.66) : 0,
    wince = sad ? pulse(0.38) : 0;
  const tint = mix;
  const fin = tint(color, ink, 0.34),
    gleam = tint(color, cream, 0.58);
  const belly = p.dark ? cream : tint(cream, color, 0.23);
  function shape(d: string, fill: string | null, stroke?: string | null, width = 1) {
    const path = d;
    if (fill) {
      ctx.fillStyle = fill;
      ctx.fill(path);
    }
    if (stroke) {
      ctx.lineWidth = width;
      ctx.strokeStyle = stroke;
      ctx.stroke(path);
    }
  }
  function oval(x: number, y: number, rx: number, ry: number, fill: string, rotation = 0) {
    ctx.beginPath();
    ctx.ellipse(x, y, rx, ry, rotation);
    ctx.fillStyle = fill;
    ctx.fill();
  }
  ctx.save();
  ctx.translate(42, 53);
  ctx.rotate((hero ? 0.055 * delight + 0.045 * curious - 0.032 * wince : 0) + (asleep ? -0.04 : 0));
  ctx.translate(-42, -53);

  // The peduncle bends into a pair of flukes, independently of the head.
  const swish = beat * sin(phase) + delight * sin(age * 10) * 0.95 + curious * 0.58 - wince * 0.6;
  const twist = -0.22 * swish + (asleep ? 0.17 : 0);
  const tx = 79 - 1.3 * swish,
    ty = 40 - 5.6 * swish + (asleep ? 6 : 0);
  ctx.save();
  ctx.translate(tx, ty);
  ctx.rotate(twist);
  shape('M-4 4 C-5 -5 -12 -6 -11 -19 C-5 -19 1 -15 2 -7 C7 -13 13 -13 17 -10 C16 -3 11 1 4 2 L1 5Z', color);
  ctx.restore();
  shape(
    'M6 55 C6 34 20 21 39 21 C53 21 60 29 66 39 Q72 49 ' +
      (tx - 4) +
      ' ' +
      (ty - 2) +
      ' L' +
      (tx + 4) +
      ' ' +
      ty +
      ' C82 63 65 81 39 81 C20 81 6 70 6 55Z',
    color,
  );
  if (index === 1) {
    shape('M40 23 Q46 16 54 16 Q52 23 59 35Z', color);
    oval(42, 40, 9, 4.1, cream, -0.42);
  } else if (index === 2) {
    oval(49, 33, 4.8, 3.2, gleam, 0.52);
    oval(57, 40, 3, 2.5, gleam, 0.58);
    if (p.size > 28) oval(48, 42, 2, 2, gleam);
  } else {
    shape('M17 38 Q21 32 28 30', null, gleam, 4.1);
  }
  // The exposed part of the pale underside follows the curved lower lip.
  shape('M9.1 62 C19 69 33 61 46 64 C57 66 65 65 71 62 C64 72 53 79 39 79 C23 79 13 71 9.1 62Z', belly);
  ctx.save();
  ctx.translate(42, 58);
  ctx.rotate(0.38 * beat * sin(phase - 1.1) - 0.72 * delight - 0.55 * curious + (asleep ? 0.28 : 0));
  shape('M0 -2 C6 -5 16 -1 21 11 C22 14 21 16 18 16 C8 16 -1 10 -2 4 Q-3 0 0 -2Z', fin);
  ctx.restore();

  // Keep the eye expressive even at list scale.
  const x = 24.5 + (still ? 0 : p.dx * 0.64);
  const y = 50.2 + (still ? 0 : p.dy * 0.65) - (wait ? 1.7 : 0);
  const blink = still ? 0 : p.blink;
  ctx.save();
  ctx.translate(x, y);
  if (joy) {
    shape('M-5 1.5 C-4 -5.3 3.5 -5.3 5 1.5', null, ink, 3.8);
  } else if (asleep || blink > 0.83) {
    shape('M-5 0 Q0 4 5 0', null, ink, 3.3);
  } else {
    const ry = (active ? 4.3 : wait ? 6.7 : 5.9) * (1 - blink * 0.88) * (1 - wince * 0.55);
    oval(0, 0, 5.4, ry, ink);
    if (ry > 3) oval(-1.6, -ry * 0.39, 1.9, 1.9, cream);
    if (sad) shape('M-6 -10 Q-2 -8 2 -11', null, ink, 2.7);
  }
  ctx.restore();
  if (sad) shape('M10 61 Q14 56 19 59', null, ink, 2.6);
  else if (wait) oval(14, 60, 2.6, 2.9, ink);
  else if (!asleep) shape(joy ? 'M9 57 Q16 65 22 57' : 'M10 59 Q14 63 18 59', null, ink, 2.65);

  // Blowhole spray splits into two jets and falls away as droplets.
  const cycle = (t / 2.15 + index * 0.26) % 1;
  const u = still ? 0.35 : joy ? age / 0.74 : active ? cycle * 1.65 : 2;
  if ((active || (joy && !still)) && u >= 0 && u < 1) {
    const lift = 1 - (1 - Math.min(1, u * 2.5)) ** 2;
    const fade = Math.min(1, u * 9, (1 - u) * 4);
    ctx.save();
    ctx.translate(37, 20);
    ctx.globalAlpha *= fade;
    const drop = Math.max(0, u - 0.42);
    const h = 14 * lift - 25 * drop * drop;
    for (const sign of [-1, 1]) {
      const sx = sign * (4 + 10 * u),
        sy = -h * (sign === 1 ? 0.74 : 1);
      if (u < 0.48) {
        const start = Math.max(0, (u - 0.22) / 0.26);
        shape(
          'M' +
            start * start * sx +
            ' ' +
            start * (2 - start) * sy +
            ' Q' +
            start * sx +
            ' ' +
            sy +
            ' ' +
            sx +
            ' ' +
            sy,
          null,
          color,
          3.4,
        );
      }
      oval(sx, sy, 2.65, 3.65, color, sign * (0.55 + u));
    }
    ctx.restore();
  } else if (ponder) {
    const lift = beat * cos(phase) * 3;
    oval(37, 13 - lift, 3.4, 3.4, color);
    oval(46, 7 + lift, 2.35, 2.35, color);
  }
  ctx.restore();
}
function drawRobot(ctx: VectorPen, p: AvatarPose) {
  const { state, color, cream, ink, index, hero, still } = p;
  const tiny = p.size < 36,
    tau = 2 * Math.PI;
  const thinking = state === 'thinking',
    working = state === 'working';
  const waiting = state === 'waiting',
    done = state === 'done';
  const error = state === 'error',
    off = state === 'offline';
  const t = still ? 0 : p.t,
    force = still ? 0 : p.effort;
  const wave = (period: number, phase = 0) => (still ? 0 : Math.sin((tau * t) / period + phase));
  const enter = (duration: number, cycles = 0.5) => {
    if (still || p.age >= duration) return 0;
    const a = Math.max(0, p.age / duration);
    return Math.sin(Math.PI * a) * Math.sin(tau * cycles * a);
  };
  const nod = done ? enter(0.56, 1) : waiting ? enter(0.37) : 0;
  const flinch = error ? enter(0.43, 1.6) : 0;
  const scan = working ? wave(1.38) * force : 0;
  const look = thinking ? wave(3.1) * force : 0;
  const blink = still ? 0 : p.blink;
  const dx = still ? (thinking ? 3 : 0) : p.dx;
  const dy = still ? (thinking ? -3 : 0) : p.dy;
  const trim = p.dark ? cream : ink;
  function block(x: number, y: number, w: number, h: number, r: number, fill: string) {
    ctx.fillStyle = fill;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    ctx.fill();
  }
  function stroke(x: number, y: number, bx: number, by: number, ex: number, ey: number, w: number, fill: string) {
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.quadraticCurveTo(bx, by, ex, ey);
    ctx.lineWidth = w;
    ctx.strokeStyle = fill;
    ctx.stroke();
  }
  function disc(x: number, y: number, r: number, fill: string) {
    ctx.fillStyle = fill;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, tau);
    ctx.fill();
  }
  ctx.save();

  // Two planted feet let the cabinet tilt without shifting the baseline.
  for (const side of [-1, 1]) {
    ctx.save();
    ctx.translate(50 + side * 16.5, 76);
    ctx.rotate(-side * 0.17);
    block(-6.7, -5, 13.4, 18, 6.6, color);
    ctx.fillStyle = ink;
    ctx.globalAlpha *= 0.22;
    block(-6.7, -5, 13.4, 18, 6.6, ink);
    ctx.restore();
  }
  ctx.save();
  ctx.translate(50, 73);
  ctx.rotate(
    (hero ? 1 : 0.44) *
      ((thinking ? -0.052 + 0.042 * look : 0) +
        (error ? -0.085 : 0) +
        (off ? 0.055 : 0) +
        0.065 * flinch +
        0.05 * nod +
        scan * 0.016),
  );
  ctx.scale(1, hero ? 1 + 0.081 * nod - (off ? 0.055 : 0) : 1);
  ctx.translate(-50, -73);

  // The aerial pivots independently, with a delayed spring at the tip.
  function aerial(x: number, angle: number, length: number, twin: boolean) {
    ctx.save();
    ctx.translate(x, 26);
    ctx.rotate(angle);
    const bend = thinking ? 2.9 * look : 2.3 * scan + 2 * flinch;
    stroke(0, 0, bend, -length * 0.46, 0, -length, tiny ? 4.5 : 3.7, trim);
    ctx.translate(0, -length);
    ctx.rotate(-0.5 * angle + 0.18 * scan);
    if (index === 2) {
      block(-8.6, -4.3, 17.2, 8.6, 4.3, color);
    } else {
      const r = (twin ? 4.5 : 5.7) + 0.65 * scan + 0.7 * nod;
      disc(0, 0, r, color);
      if (!tiny && !twin && !off) disc(-1.1, -1.2, 1.55, cream);
    }
    ctx.restore();
  }
  const swing = 0.25 * look + 0.18 * scan + 0.25 * nod + 0.34 * flinch;
  if (index === 1) {
    const spread = off ? 1.3 : error ? 0.94 : waiting ? 0.18 : 0.56;
    for (const sign of [-1, 1]) aerial(50 + sign * 8, sign * spread + swing, 17, true);
  } else {
    const sign = index === 0 ? 1 : -1;
    const angle = off ? 1.27 : error ? 0.95 : waiting ? 0.04 : done ? 0.21 : 0.47;
    aerial(50 + sign * 2, sign * angle + swing, 16, false);
  }

  // Separate ear pads move at the hinge, never across the display.
  for (const side of [-1, 1]) {
    ctx.save();
    ctx.translate(50 + side * 34, 51 - (waiting ? 3 : 0) + (off ? 5 : 0));
    ctx.scale(side, 1);
    ctx.rotate((off ? 0.32 : waiting ? -0.18 : 0) + side * 0.11 * scan - 0.29 * nod);
    block(-6, -8, 11, 16, 3, trim);
    block(2, -11, 8.7, 22, 4.3, color);
    ctx.restore();
  }
  block(15.5, 22, 69, 57, 19, color);
  // A soft CRT bezel with slightly bowed edges.
  ctx.save();
  ctx.translate(50 + dx * 0.29, 50.5 + dy * 0.24);
  ctx.beginPath();
  ctx.moveTo(-15, -19.4);
  ctx.bezierCurveTo(-6, -20.4, 6, -20.4, 15, -19.4);
  ctx.bezierCurveTo(25.5, -18.4, 27.2, -13, 27.2, 0);
  ctx.bezierCurveTo(27.2, 13, 25.5, 18.4, 15, 19.4);
  ctx.bezierCurveTo(6, 20.4, -6, 20.4, -15, 19.4);
  ctx.bezierCurveTo(-25.5, 18.4, -27.2, 13, -27.2, 0);
  ctx.bezierCurveTo(-27.2, -13, -25.5, -18.4, -15, -19.4);
  ctx.closePath();
  ctx.fillStyle = ink;
  ctx.fill();
  ctx.clip();
  for (const side of [-1, 1]) {
    ctx.save();
    ctx.translate(side * 10.6 + dx * 0.83, dy * 0.85 + (off ? 3 : 0));
    if (off) {
      stroke(-4.6, 0, 0, 1.9, 4.6, 0, 3.4, cream);
    } else if (done) {
      stroke(-5.2, 2.3, 0, -6.8 - 2 * nod, 5.2, 2.3, 4.5, cream);
    } else if (error) {
      stroke(-4.7, -side * 2, 0, -0.7, 4.7, side * 2, 4.8, cream);
    } else {
      const width = waiting ? 10.7 : working ? 10.9 : 8.8;
      const open = waiting ? 18.1 + 2 * nod : working ? 7.4 + side * scan : thinking ? 13 + side * 2.3 : 15.8;
      const height = open + (3.4 - open) * blink;
      if (working) ctx.rotate(-0.19 * side);
      block(-width / 2, -height / 2, width, height, Math.min(height, width) / 2, cream);
    }
    ctx.restore();
  }
  if (working) {
    const sweep = still ? 0 : Math.sin((t * tau) / 1.38) * 10 * force;
    block(sweep - 6.5, 10.7, 13, 3.5, 1.75, color);
  }
  ctx.restore();
  ctx.restore();
  ctx.restore();
}
export function drawTide(c: VectorPen, p: AvatarPose, n: number) {
  if (n === 0 || n === 3 || n === 4) return drawWave(c, { ...p, index: n === 0 ? 0 : n - 2 });
  if (n === 1) return drawWhale(c, { ...p, index: 1 });
  if (n === 2) return drawRobot(c, { ...p, index: 2 });
  const { oval, disk, rect, path, local, line } = studioPen(c);
  const { state: s, t, ink, cream, still, age, hero, dx, dy, blink, dark, effort } = p;
  const happy = s === 'done',
    focus = s === 'working',
    wonder = s === 'thinking',
    wait = s === 'waiting',
    oops = s === 'error',
    off = s === 'offline';
  const ping = !still && age < 0.68 ? sin((age / 0.68) * Math.PI) ** 2 : 0;
  const motion = still
    ? 0
    : effort *
      (focus ? sin(t * 4.7) : wonder ? 0.54 * sin(t * 1.93) : wait ? 0.9 * ping : happy ? ping : oops ? -ping : 0);
  const coral = dark ? '#ff876e' : '#e45c3f',
    deep = dark ? '#e46951' : '#b64230',
    navy = dark ? '#606e83' : '#354862',
    gold = '#efab3e',
    blue = '#50a6b9';
  function eye(x: number, y: number, k: number, col = ink) {
    local(x + dx * 0.7, y + dy * 0.55, 0, () => {
      if (happy) path('M-4 1Q0 -5 4 1', col, 3.5);
      else if (off || blink > 0.82) path('M-4 0Q0 3 4 0', col, 3);
      else if (oops) line(-3.8, -k * 1.7, 3.8, k * 1.7, 3.6, col);
      else oval(0, 0, focus ? 4.7 : 4.2, (1 - blink * 0.82) * (wait ? 7 : focus ? 3 : 5.4), col);
    });
  }
  if (n === 5) {
    const light = off ? '#95a0ac' : '#ffcc62';
    local(50, 85, (hero ? 1 : 0.3) * 0.04 * motion, () => {
      rect(-35, -5, 70, 12, 6, navy);
      path('M-17 -42 L17 -42 26 -5 -26 -5Z', coral);
      path('M-19 -35 L19 -35 23 -17 -23 -17Z', cream);
      rect(-19, -57, 38, 18, 4, navy);
      rect(-13, -56, 26, 16, 3, light);
      rect(-26, -44, 52, 6, 3, navy);
      rect(-5 + motion * 7, -56, 8, 13, 3, cream);
      path('M-24 -57Q-26 -60 -22 -62L-4 -73Q0 -75 4 -73L22 -62Q26 -60 24 -57Z', coral);
      disk(0, -75, 4.2, deep);
      if (!off)
        for (const k of [-1, 1]) {
          const u = 5.5 + 4 * motion * k + (wait ? 2 : 0);
          line(k * 26, -50, k * (26 + u), -50 - 2 * motion, 4.5, gold);
        }
      eye(-9, -26, -1);
      eye(9, -26, 1);
    });
    for (const k of [-1, 1]) path('M' + (50 + k * 37) + ' 84q' + -9 * k + ' 7 ' + -18 * k + ' 0', blue, 6);
    return;
  }
  if (n === 6) {
    const main = dark ? '#f48a65' : '#ed7045';
    for (const k of [-1, 1]) {
      local(50, 58, 0, () => {
        c.scale(k, 1);
        for (let j = 0; j < 3; j++)
          local(20 + j * 3, 10 - j * 6, 0.19 * motion * (-1) ** j, () => {
            path('M0 0Q15 1 13 13', deep, 5.5);
          });
        path('M25 5 Q39 6 36 -13', deep, 6);
        local(36, -20 - 3 * motion * k, (wait ? 0.22 : 0) + motion * k * 0.37, () => {
          path('M0 11C-15 10 -17 -8 -6 -14Q-4 -16 -4 -11L0 -5L5 -12Q7 -14 9 -10C16 1 9 10 0 11Z', main);
        });
      });
      line(50 + k * 12, 48, 50 + k * 12, 30 - 2 * motion, 9, main);
      disk(50 + k * 12, 31 - 2 * motion, 10, main);
      disk(50 + k * 12, 31 - 2 * motion, 7.8, cream);
      eye(50 + k * 12, 31 - 2 * motion, k);
    }
    oval(50, 60, 30, 20.5, main);
    oval(50, 72, 18, 6, '#ffd0a1');
    for (const k of [-1, 1]) oval(50 + k * 17, 54, 4.4, 2.5, '#ffbd9c');
    if (wait) disk(50, 55, 4.3, ink);
    else path(happy ? 'M43 51Q50 66 57 51' : oops ? 'M45 55Q50 49 55 55' : 'M44 52Q50 59 56 52', ink, 3.5);
    return;
  }
  const cloud = dark ? '#f0f1ed' : '#e2e8ed',
    wing = dark ? '#7e98b3' : '#7891ad';
  for (const k of [-1, 1]) oval(50 + k * 11, 84, 8, 4.6, gold, k * 0.13);
  local(50, 57, (wonder ? 0.08 : 0) + motion * 0.06, () => {
    oval(0, 2, 28, 28, cloud);
    for (const k of [-1, 1])
      local(20 * k, 0, k * (-0.54 + motion * 0.59 + (happy ? 0.82 : wait && k === 1 ? 0.94 : 0)), () => {
        c.scale(k, 1);
        path('M-3 4Q13 -11 24 -6C22 4 15 18 -3 15Z', wing);
        path('M18 -8L24 -6Q23 -1 19 5L13 0Z', navy);
      });
    oval(0, -14, 27, 25, cloud);
    path('M-25 -14Q-22 -34 -5 -35Q11 -29 21 -17Q23 7 0 8Q-21 4 -25 -14', cream);
    local(-2, -34, 0.13 * motion, () => {
      path('M-19 1Q-20 -14 -1 -14Q16 -15 16 1Z', navy);
      rect(-20, -4, 46, 7, 3.5, blue);
      rect(-6, -10, 10, 4, 2, cream);
    });
    eye(-11, -16, -1);
    eye(11, -16, 1);
    oval(dx * 0.42, -6 + dy * 0.5, 8.2, wait ? 6 : 4.2, gold);
    if (wait || happy) path('M-4 -5Q0 -2 4 -5', deep, 2.1);
  });
}
