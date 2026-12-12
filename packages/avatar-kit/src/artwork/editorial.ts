import { type AvatarPose, mix, sin, TAU } from './pose';
import { studioPen } from './shapes';
import type { VectorPen } from './vector';

const EDITORIAL_SPOTS_LIGHT = [
  '#3b6ec2', // ink-architect (cobalt)
  '#d85a42', // ink-editor (coral)
  '#2e855a', // ink-analyst (sage)
  '#c98324', // ink-curator (amber)
  '#1d7c87', // ink-operator (teal)
  '#6c53b8', // ink-scholar (violet)
  '#d85a42', // ink-artisan (coral)
  '#55514b', // ink-steward (ink)
  '#c98324', // ink-nib (amber)
  '#3b6ec2', // ink-compass (cobalt)
  '#d85a42', // ink-hourglass (coral)
  '#c98324', // ink-lamp (amber)
  '#1d7c87', // ink-crane (teal)
  '#2e855a', // ink-mug (sage)
  '#6c53b8', // ink-prism (violet)
  '#ba436f', // ink-seal (rose)
] as const;

interface EditorialPalette {
  ink: string;
  paper: string;
  soft: string;
  spot: string;
  sw: number;
  small: boolean;
}

function paletteFor(p: AvatarPose, slot: number): EditorialPalette {
  const baseSpot = EDITORIAL_SPOTS_LIGHT[slot] ?? p.color;
  const spot = p.dark ? mix(baseSpot, '#ffffff', 0.24) : baseSpot;
  return {
    ink: p.dark ? '#efece6' : '#232220',
    paper: p.dark ? '#262523' : '#faf8f4',
    soft: p.dark ? '#383633' : '#ece7df',
    spot,
    sw: p.size <= 24 ? 3.5 : 3.0,
    small: p.size <= 24,
  };
}

function pulseOnce(still: boolean, age: number, duration: number, cycles = 1) {
  if (still || age >= duration || age < 0) return 0;
  return sin((age / duration) * Math.PI * cycles) * sin((age / duration) * Math.PI);
}

function strokeAndFill(c: VectorPen, d: string, fill: string, stroke: string, sw: number) {
  if (fill !== 'none') {
    c.fillStyle = fill;
    c.fill(d);
  }
  if (stroke !== 'none' && sw > 0) {
    c.strokeStyle = stroke;
    c.lineWidth = sw;
    c.stroke(d);
  }
}

function roundRectBox(
  c: VectorPen,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  fill: string,
  stroke: string,
  sw: number,
) {
  c.beginPath();
  c.roundRect(x, y, w, h, r);
  if (fill !== 'none') {
    c.fillStyle = fill;
    c.fill();
  }
  if (stroke !== 'none' && sw > 0) {
    c.strokeStyle = stroke;
    c.lineWidth = sw;
    c.stroke();
  }
}

function circleShape(c: VectorPen, x: number, y: number, r: number, fill: string, stroke: string, sw: number) {
  c.beginPath();
  c.ellipse(x, y, r, r);
  if (fill !== 'none') {
    c.fillStyle = fill;
    c.fill();
  }
  if (stroke !== 'none' && sw > 0) {
    c.strokeStyle = stroke;
    c.lineWidth = sw;
    c.stroke();
  }
}

/** Draw expressive editorial ink eyes and mouth inside a portrait head. */
function drawPortraitFace(
  c: VectorPen,
  p: AvatarPose,
  pal: EditorialPalette,
  opts: {
    eyeY: number;
    eyeSpread: number;
    mouthY: number;
    glasses?: 'square' | 'round' | 'oval' | 'half';
  },
) {
  const { line, disk, path } = studioPen(c);
  const { state: s, dx, dy, blink, t, still, effort } = p;
  const { ink, paper, sw, small } = pal;
  const think = s === 'thinking';
  const work = s === 'working';
  const wait = s === 'waiting';
  const done = s === 'done';
  const err = s === 'error';
  const off = s === 'offline';

  const lookX = dx * 0.45;
  const lookY = dy * 0.4 + (off ? 2.2 : 0);
  const eyeY = opts.eyeY;
  const sp = opts.eyeSpread;

  c.save();
  c.translate(lookX * 0.45, lookY * 0.45);

  if (opts.glasses) {
    const gw = Math.max(2.3, sw * 0.86);
    if (opts.glasses === 'square') {
      roundRectBox(c, 50 - sp - 7.2, eyeY - 5.6, 14.4, 11.2, 3, paper, ink, gw);
      roundRectBox(c, 50 + sp - 7.2, eyeY - 5.6, 14.4, 11.2, 3, paper, ink, gw);
      line(50 - sp + 7.2, eyeY - 0.8, 50 + sp - 7.2, eyeY - 0.8, gw, ink);
    } else if (opts.glasses === 'round') {
      circleShape(c, 50 - sp, eyeY, 6.1, paper, ink, gw);
      circleShape(c, 50 + sp, eyeY, 6.1, paper, ink, gw);
      line(50 - sp + 6.1, eyeY, 50 + sp - 6.1, eyeY, gw, ink);
    } else if (opts.glasses === 'oval') {
      for (const k of [-1, 1]) {
        c.beginPath();
        c.ellipse(50 + k * sp, eyeY, 6.8, 5.2);
        c.fillStyle = paper;
        c.fill();
        c.strokeStyle = ink;
        c.lineWidth = gw;
        c.stroke();
      }
      line(50 - sp + 6.8, eyeY - 0.5, 50 + sp - 6.8, eyeY - 0.5, gw, ink);
    } else if (opts.glasses === 'half') {
      for (const k of [-1, 1]) {
        const cx = 50 + k * sp;
        path(`M${cx - 6.6} ${eyeY - 3.6}H${cx + 6.6}`, ink, gw + 0.4);
        path(
          `M${cx - 6.2} ${eyeY - 3.4}V${eyeY + 1.8}Q${cx} ${eyeY + 5.6} ${cx + 6.2} ${eyeY + 1.8}V${eyeY - 3.4}`,
          ink,
          gw * 0.78,
        );
      }
      line(50 - sp + 6.4, eyeY - 2.6, 50 + sp - 6.4, eyeY - 2.6, gw * 0.85, ink);
    }
  }

  const pxShift = lookX * 0.42;
  const pyShift = lookY * 0.36;
  for (const k of [-1, 1]) {
    const ex = 50 + k * sp + pxShift;
    const ey = eyeY + pyShift;
    if (done) {
      path(`M${ex - 3.4} ${ey + 1.1}Q${ex} ${ey - 3.5} ${ex + 3.4} ${ey + 1.1}`, ink, Math.max(2.3, sw * 0.84));
    } else if (err) {
      const r = 2.7;
      line(ex - r, ey - r, ex + r, ey + r, Math.max(2.2, sw * 0.8), ink);
      line(ex + r, ey - r, ex - r, ey + r, Math.max(2.2, sw * 0.8), ink);
    } else if (off || blink > 0.78) {
      path(`M${ex - 3.3} ${ey + 0.5}Q${ex} ${ey + 2.8} ${ex + 3.3} ${ey + 0.5}`, ink, Math.max(2.2, sw * 0.8));
    } else if (work) {
      line(ex - 2.9, ey + 0.4, ex + 2.9, ey + 0.4, Math.max(2.6, sw * 0.94), ink);
    } else {
      const r = wait ? 2.7 : 2.3;
      const ry = r * (1 - 0.82 * blink);
      c.fillStyle = ink;
      c.beginPath();
      c.ellipse(ex, ey, r, Math.max(0.6, ry));
      c.fill();
    }
    if (!small && !opts.glasses && (think || wait)) {
      const lift = think && k === 1 ? -1.4 : wait ? -1.1 : 0;
      path(`M${ex - 3.4} ${ey - 5.5 + lift}Q${ex} ${ey - 7.1 + lift} ${ex + 3.4} ${ey - 5.5 + lift}`, ink, 2.0);
    }
  }

  if (!small && opts.glasses && work) {
    const sheen = still ? 0 : sin((t * TAU) / 1.1) * 1.6 * effort;
    for (const k of [-1, 1]) {
      const gx = 50 + k * sp - 2.4 + sheen;
      line(gx, eyeY - 3.3, gx + 2.4, eyeY - 1.1, 1.4, pal.spot);
    }
  }

  const my = opts.mouthY + lookY * 0.25;
  const mx = 50 + lookX * 0.3;
  if (done) {
    path(`M${mx - 4.6} ${my - 0.5}Q${mx} ${my + 4.8} ${mx + 4.6} ${my - 0.5}`, ink, Math.max(2.3, sw * 0.82));
  } else if (err) {
    path(`M${mx - 4} ${my + 1.6}Q${mx} ${my - 2.2} ${mx + 4} ${my + 1.6}`, ink, Math.max(2.2, sw * 0.78));
  } else if (wait) {
    disk(mx, my + 0.4, 2.1, ink);
  } else if (think) {
    line(mx - 2.6, my + 0.6, mx + 2.8, my - 0.2, Math.max(2.1, sw * 0.75), ink);
  } else if (work) {
    line(mx - 3.4, my + 0.4, mx + 3.4, my + 0.4, Math.max(2.2, sw * 0.78), ink);
  } else if (!off) {
    path(`M${mx - 4.1} ${my - 0.3}Q${mx} ${my + 2.9} ${mx + 4.1} ${my - 0.3}`, ink, Math.max(2.2, sw * 0.78));
  }

  c.restore();
}

function drawEditorialPerson(c: VectorPen, p: AvatarPose, index: number) {
  const pal = paletteFor(p, index);
  const { ink, paper, spot, sw, small } = pal;
  const { state: s, t, age, hero, still, effort } = p;
  const { line, disk, path } = studioPen(c);

  const think = s === 'thinking';
  const work = s === 'working';
  const wait = s === 'waiting';
  const done = s === 'done';
  const err = s === 'error';
  const off = s === 'offline';

  // Gentle alive idle breath only when focused/hero; list rows stay calm at 0 fps.
  const idleBreath = hero && s === 'idle' && !still ? sin((t * TAU) / 4.2) : 0;
  const sway = think && !still ? sin((t * TAU) / 3.4) * effort : 0;
  const beat = work && !still ? sin((t * TAU) / 0.82) * effort : 0;
  const nod = done ? pulseOnce(still, age, 0.62, 2) : 0;
  const peek = wait ? pulseOnce(still, age, 0.64, 1) : 0;
  const shake = err ? pulseOnce(still, age, 0.44, 3) : 0;

  const drawShoulders = (fill: string) => {
    strokeAndFill(c, 'M24 88C25.5 74 36 69.5 50 69.5C64 69.5 74.5 74 76 88Z', fill, ink, sw);
  };

  c.save();
  c.translate(
    50 + shake * 2.8,
    86 - Math.abs(nod) * (hero ? 3.8 : 2.2) - peek * (hero ? 2.6 : 1.5) - idleBreath * 0.9 + (off ? 2.4 : 0),
  );
  c.rotate(
    (think
      ? -0.05 + 0.065 * sway
      : wait
        ? 0.055 - 0.095 * peek
        : done
          ? -0.04 * nod
          : err
            ? -0.055 + 0.05 * shake
            : work
              ? 0.026 * beat
              : idleBreath * 0.018) * (hero ? 1 : 0.72),
  );
  c.translate(-50, -86);

  switch (index) {
    case 0: {
      // ink-architect: cobalt collar + crisp side-part hair + square glasses
      drawShoulders(spot);
      strokeAndFill(c, 'M41.5 69.5L50 78.5L58.5 69.5Z', paper, ink, sw * 0.9);
      strokeAndFill(c, 'M28.5 47C24.5 47 24.5 55 29 55', paper, ink, sw * 0.92);
      strokeAndFill(c, 'M71.5 47C75.5 47 75.5 55 71 55', paper, ink, sw * 0.92);
      strokeAndFill(
        c,
        'M29 49C29 31 38 22 50 22C62 22 71 31 71 49C71 62 62 70 50 70C38 70 29 62 29 49Z',
        paper,
        ink,
        sw,
      );
      strokeAndFill(
        c,
        'M28 43C28 24 39 17 53 18C65 19 72 28 72 42C66 36 58 33 49 34C41 35 34 39 28 43Z',
        ink,
        'none',
        0,
      );
      drawPortraitFace(c, p, pal, { eyeY: 49.5, eyeSpread: 9.8, mouthY: 60.5, glasses: 'square' });
      break;
    }
    case 1: {
      // ink-editor: turtleneck + bob hair + coral beret + round glasses
      drawShoulders(paper);
      path('M41 70Q50 75 59 70', ink, sw * 0.85);
      strokeAndFill(c, 'M27 44C24 57 25 67 30 72L70 72C75 67 76 57 73 44Z', ink, 'none', 0);
      strokeAndFill(
        c,
        'M31 50C31 34 39 26 50 26C61 26 69 34 69 50C69 62 61 70 50 70C39 70 31 62 31 50Z',
        paper,
        ink,
        sw,
      );
      c.save();
      c.translate(50, 34);
      c.rotate(0.045 * sway + 0.035 * beat - 0.06 * peek - 0.05 * nod);
      c.translate(-50, -34);
      strokeAndFill(c, 'M25 36C27 21 41 15 57 17C69 19 75 26 73 35C61 30 39 30 25 36Z', spot, ink, sw);
      line(50, 17, 51.8, 12, sw * 0.92, ink);
      c.restore();
      drawPortraitFace(c, p, pal, { eyeY: 50, eyeSpread: 8.6, mouthY: 61, glasses: 'round' });
      break;
    }
    case 2: {
      // ink-analyst: crisp asymmetrical hair + browline glasses + sage neckerchief
      drawShoulders(paper);
      strokeAndFill(c, 'M37 70L50 83L63 70Q50 74 37 70Z', spot, ink, sw * 0.9);
      strokeAndFill(c, 'M28.5 47C25 47 25 54 29 54', paper, ink, sw * 0.88);
      strokeAndFill(c, 'M71.5 47C75 47 75 54 71 54', paper, ink, sw * 0.88);
      strokeAndFill(
        c,
        'M30 49C30 32 38.5 23 50 23C61.5 23 70 32 70 49C70 62 61.5 70 50 70C38.5 70 30 62 30 49Z',
        paper,
        ink,
        sw,
      );
      strokeAndFill(
        c,
        'M29 44C28.5 26 39 18 52 19C64 20 71 29 71 44C66 36 58 31 46 31C39 31 33 36 29 44Z',
        ink,
        'none',
        0,
      );
      drawPortraitFace(c, p, pal, { eyeY: 49.5, eyeSpread: 9.2, mouthY: 60.5, glasses: 'half' });
      break;
    }
    case 3: {
      // ink-curator: sculpted wavy hair + amber ribbed turtleneck + minimal earrings
      drawShoulders(spot);
      if (!small) {
        line(42, 74, 42, 85, 1.8, ink);
        line(50, 75, 50, 86, 1.8, ink);
        line(58, 74, 58, 85, 1.8, ink);
      }
      strokeAndFill(
        c,
        'M26 44C23 32 30 19 43 18C48 16 58 17 64 21C73 25 77 35 74 46C76 54 73 64 68 70L32 70C27 64 24 54 26 44Z',
        ink,
        'none',
        0,
      );
      strokeAndFill(
        c,
        'M32 50C32 35 39.5 26.5 50 26.5C60.5 26.5 68 35 68 50C68 62 60.5 70 50 70C39.5 70 32 62 32 50Z',
        paper,
        ink,
        sw,
      );
      strokeAndFill(
        c,
        'M32 41C37 33 48 30 58 33C63 35 66 37 68 40C67 29 59.5 24 50 24C39.5 24 32 30 32 41Z',
        ink,
        'none',
        0,
      );
      if (!small) {
        circleShape(c, 28, 56.5 + beat * 0.6, 2.3, spot, ink, 1.8);
        circleShape(c, 72, 56.5 - beat * 0.6, 2.3, spot, ink, 1.8);
      }
      drawPortraitFace(c, p, pal, { eyeY: 50, eyeSpread: 8.8, mouthY: 60.5 });
      break;
    }
    case 4: {
      // ink-operator: studio headphones (teal earcups) + boom mic
      path('M23 50C23 26 35 16 50 16C65 16 77 26 77 50', ink, sw * 1.15);
      drawShoulders(paper);
      strokeAndFill(
        c,
        'M31 50C31 33 39 24 50 24C61 24 69 33 69 50C69 63 61 71 50 71C39 71 31 63 31 50Z',
        paper,
        ink,
        sw,
      );
      strokeAndFill(c, 'M31 41C33 27 42 22 52 22C61 22 68 28 69 40C62 34 45 33 31 41Z', ink, 'none', 0);
      roundRectBox(c, 19, 42, 10, 19, 5, spot, ink, sw * 0.94);
      roundRectBox(c, 71, 42, 10, 19, 5, spot, ink, sw * 0.94);
      const micOffset = beat * 1.4 - peek * 1.2;
      path(`M25 59Q29 68 ${42 + micOffset} 66`, ink, sw * 0.78);
      disk(43 + micOffset, 66, 2.3, ink);
      drawPortraitFace(c, p, pal, { eyeY: 50, eyeSpread: 8.2, mouthY: 60 });
      break;
    }
    case 5: {
      // ink-scholar: softly curled hair + oval glasses + violet lapel
      drawShoulders(paper);
      strokeAndFill(c, 'M35 70L45 86H55L65 70L50 77Z', spot, ink, sw * 0.88);
      strokeAndFill(c, 'M28.5 48C25 48 25 55 29 55', paper, ink, sw * 0.88);
      strokeAndFill(c, 'M71.5 48C75 48 75 55 71 55', paper, ink, sw * 0.88);
      strokeAndFill(
        c,
        'M30 49C30 32 39 23 50 23C61 23 70 32 70 49C70 62 61 70 50 70C39 70 30 62 30 49Z',
        paper,
        ink,
        sw,
      );
      strokeAndFill(
        c,
        'M28 44C26 30 34 19 45 19C49 16 58 17 63 22C71 25 74 34 71 44C66 36 60 34 54 35C48 31 36 33 28 44Z',
        ink,
        'none',
        0,
      );
      drawPortraitFace(c, p, pal, { eyeY: 50, eyeSpread: 9.2, mouthY: 61, glasses: 'oval' });
      break;
    }
    case 6: {
      // ink-artisan: utility cap with coral visor + warm scarf
      drawShoulders(paper);
      roundRectBox(c, 33, 66.5, 34, 10.5, 5, spot, ink, sw * 0.92);
      strokeAndFill(c, 'M55 76L55 86L65 86L63 76Z', spot, ink, sw * 0.85);
      strokeAndFill(c, 'M29 49C29 49 25 49 25 54C25 58 29.5 58 29.5 58', paper, ink, sw * 0.86);
      strokeAndFill(c, 'M71 49C71 49 75 49 75 54C75 58 70.5 58 70.5 58', paper, ink, sw * 0.86);
      strokeAndFill(
        c,
        'M30 50C30 34 39 26 50 26C61 26 70 34 70 50C70 62 61 69 50 69C39 69 30 62 30 50Z',
        paper,
        ink,
        sw,
      );
      c.save();
      c.translate(50, 38);
      c.rotate(0.03 * sway - 0.05 * peek);
      c.translate(-50, -38);
      strokeAndFill(c, 'M28 38C29 22 39 16 50 16C61 16 71 22 72 38Z', ink, ink, sw * 0.85);
      strokeAndFill(c, 'M26 37Q50 32 76 37Q74 42 50 40Q30 42 26 37Z', spot, ink, sw * 0.85);
      if (!small) circleShape(c, 50, 27, 4.2, paper, ink, 2.0);
      c.restore();
      drawPortraitFace(c, p, pal, { eyeY: 51, eyeSpread: 8.6, mouthY: 60.5 });
      break;
    }
    case 7: {
      // ink-steward: neat parted hair + tailored jacket + ink-tone bow tie + round glasses
      drawShoulders(spot);
      strokeAndFill(c, 'M40 69.5L50 85L60 69.5Z', paper, ink, sw * 0.88);
      strokeAndFill(c, 'M43 72L50 76L43 80Z', ink, 'none', 0);
      strokeAndFill(c, 'M57 72L50 76L57 80Z', ink, 'none', 0);
      disk(50, 76, 2.3, spot);
      strokeAndFill(c, 'M28.5 47C25 47 25 54 29 54', paper, ink, sw * 0.86);
      strokeAndFill(c, 'M71.5 47C75 47 75 54 71 54', paper, ink, sw * 0.86);
      strokeAndFill(
        c,
        'M30 49C30 32 38.5 23 50 23C61.5 23 70 32 70 49C70 62 61.5 70 50 70C38.5 70 30 62 30 49Z',
        paper,
        ink,
        sw,
      );
      strokeAndFill(
        c,
        'M29 42C29 24 39 17 50 17C62 17 71 25 71 42C65 34 55 31 44 33C38 34 33 38 29 42Z',
        ink,
        'none',
        0,
      );
      if (!small) line(39, 25, 42, 31, 2.0, paper);
      drawPortraitFace(c, p, pal, { eyeY: 49.5, eyeSpread: 8.8, mouthY: 60.5, glasses: 'round' });
      break;
    }
  }

  c.restore();
}

function drawEditorialDesk(c: VectorPen, p: AvatarPose, index: number) {
  const pal = paletteFor(p, 8 + index);
  const { ink, paper, soft, spot, sw, small } = pal;
  const { state: s, t, age, hero, still, effort } = p;
  const { line, disk, path } = studioPen(c);

  const think = s === 'thinking';
  const work = s === 'working';
  const wait = s === 'waiting';
  const done = s === 'done';
  const err = s === 'error';
  const off = s === 'offline';

  // Gentle focused idle animation only on hero avatars; lists remain 0 fps when idle.
  const idleBreath = hero && s === 'idle' && !still ? sin((t * TAU) / 4.2) : 0;
  const sway = think && !still ? sin((t * TAU) / 3.2) * effort : 0;
  const beat = work && !still ? sin((t * TAU) / 0.88) * effort : 0;
  const phase = still ? 0.35 : (t / 1.8) % 1;
  const pop = done ? pulseOnce(still, age, 0.62, 1) : 0;
  const peek = wait ? pulseOnce(still, age, 0.64, 1) : 0;
  const shake = err ? pulseOnce(still, age, 0.44, 3) : 0;

  c.save();
  c.translate(50 + shake * 2.8, 50 - pop * (hero ? 4.4 : 2.8) - peek * (hero ? 2.8 : 1.8) - idleBreath * 1.1);
  c.scale(1 + pop * 0.045, 1 + pop * 0.045);
  c.translate(-50, -50);

  switch (index) {
    case 0: {
      // ink-nib: tilted fountain pen nib + amber collar + writing motion
      const wx = work ? beat * 4.6 : think ? sway * 2.6 : 0;
      const wy = work ? Math.abs(beat) * -2.4 : 0;
      c.save();
      c.translate(50 + wx, 52 + wy);
      c.rotate(
        off
          ? 0
          : -0.56 +
              (think
                ? sway * 0.16
                : work
                  ? beat * 0.13
                  : err
                    ? -0.22 + shake * 0.08
                    : wait
                      ? 0.14 - peek * 0.14
                      : idleBreath * 0.03),
      );
      c.translate(-50, -52);
      roundRectBox(c, 33, 68, 34, 13.5, 4, spot, ink, sw);
      strokeAndFill(c, 'M36 68L28 44L50 15L72 44L64 68Z', paper, ink, sw);
      line(50, 16, 50, 44, sw * 0.9, ink);
      disk(50, 48, 4.1, ink);
      if (!off && !err) {
        strokeAndFill(c, 'M50 7.5C52.2 10.6 53 12.6 50 13.6C47 12.6 47.8 10.6 50 7.5Z', spot, 'none', 0);
      }
      c.restore();
      if (work || done) {
        const dash = work ? 14 + phase * 20 : 28;
        path(`M22 84Q38 ${80 + (work ? beat * 2.2 : -2)} ${22 + dash} 84`, spot, sw * 0.85);
      } else if (err) {
        line(28, 84, 42, 84, sw * 0.8, spot);
        line(52, 84, 62, 84, sw * 0.8, ink);
      } else if (!small && !off) {
        const sp = wait ? 1.2 : 1;
        path(
          `M${77.5 - 3.5 * sp} 26H${77.5 + 3.5 * sp}M77.5 ${26 - 3.5 * sp}V${26 + 3.5 * sp}`,
          wait ? spot : ink,
          2.3,
        );
      }
      break;
    }
    case 1: {
      // ink-compass: circular ink compass with rotating cobalt needle
      circleShape(c, 50, 52, 34, paper, ink, sw);
      if (!small) circleShape(c, 50, 52, 27.5, 'none', soft, 1.8);
      circleShape(c, 50, 14, 5.5, paper, ink, sw * 0.88);
      line(50, 22, 50, 27, sw * 0.8, done ? spot : ink);
      line(50, 77, 50, 82, sw * 0.8, ink);
      line(20, 52, 25, 52, sw * 0.8, ink);
      line(75, 52, 80, 52, sw * 0.8, ink);
      const angle = off
        ? Math.PI / 2
        : work
          ? phase * TAU
          : think
            ? -0.55 + sway * 0.85
            : wait
              ? -0.22 + peek * 0.42
              : err
                ? 2.15 + shake * 0.25
                : done
                  ? 0
                  : -0.45 + idleBreath * 0.08;
      c.save();
      c.translate(50, 52);
      c.rotate(angle);
      strokeAndFill(c, 'M0 -22L6.5 0L0 22L-6.5 0Z', paper, ink, sw * 0.82);
      strokeAndFill(c, 'M0 -22L6.5 0L-6.5 0Z', spot, ink, sw * 0.82);
      disk(0, 0, 3.3, ink);
      c.restore();
      break;
    }
    case 2: {
      // ink-hourglass: editorial hourglass with coral sand flow
      c.save();
      c.translate(50, 50);
      c.rotate(think ? sway * 0.16 : err ? 0.26 + shake * 0.08 : wait ? -0.1 + peek * 0.16 : idleBreath * 0.025);
      c.translate(-50, -50);
      strokeAndFill(
        c,
        'M29 22H71C71 38 59 45 54.5 50C59 55 71 62 71 78H29C29 62 41 55 45.5 50C41 45 29 38 29 22Z',
        paper,
        ink,
        sw,
      );
      const drain = off ? 0.92 : work ? phase : think ? 0.45 + 0.14 * sway : done ? 0.94 : wait ? 0.25 : 0.42;
      const topY = 27 + drain * 15;
      const topHalf = Math.max(4, 15.5 * (1 - drain * 0.72));
      if (drain < 0.9) {
        strokeAndFill(c, `M${50 - topHalf} ${topY}H${50 + topHalf}L50 47Z`, spot, 'none', 0);
      }
      const botH = 6 + drain * 14;
      strokeAndFill(c, `M34 75L50 ${75 - botH}L66 75Z`, spot, 'none', 0);
      if (work && !off) {
        const dropY = 50 + ((phase * 3) % 1) * 16;
        line(50, 49, 50, 68, 2.0, spot);
        disk(50, dropY, 2.1, spot);
      }
      roundRectBox(c, 22, 14, 56, 8.5, 4, paper, ink, sw);
      roundRectBox(c, 22, 77.5, 56, 8.5, 4, paper, ink, sw);
      c.restore();
      break;
    }
    case 3: {
      // ink-lamp: architect desk lamp with amber shade & breathing beam
      c.save();
      c.translate(4, 0);
      strokeAndFill(c, 'M24 85H64C64 78.5 57 75 44 75C31 75 24 78.5 24 85Z', paper, ink, sw);
      const headTilt = off
        ? 0.34
        : think
          ? -0.2 + sway * 0.14
          : work
            ? 0.12 + beat * 0.08
            : wait
              ? -0.22 + peek * 0.16
              : err
                ? 0.26 + shake * 0.08
                : done
                  ? -0.14
                  : idleBreath * 0.04;
      path('M42 75L28 50L50 28', ink, sw * 1.05);
      circleShape(c, 28, 50, 4.2, paper, ink, sw * 0.86);
      c.save();
      c.translate(50, 28);
      c.rotate(headTilt);
      if (work || think || done || wait) {
        const rayLen = work ? 13 + Math.abs(beat) * 4.5 : done ? 16 : wait ? 13 + peek * 3 : 10;
        line(15, 22, 15 + rayLen * 0.55, 22 + rayLen, 2.2, spot);
        line(24, 16, 24 + rayLen * 0.9, 16 + rayLen * 0.72, 2.2, spot);
        line(6, 25, 6 + rayLen * 0.15, 25 + rayLen, 2.2, spot);
      }
      strokeAndFill(c, 'M-4 -4L10 -8L28 11L4 23Z', spot, ink, sw);
      circleShape(c, 0, 0, 4.2, paper, ink, sw * 0.86);
      c.restore();
      c.restore();
      break;
    }
    case 4: {
      // ink-crane: geometric folded paper crane with teal wing accent
      const flap = off
        ? -6
        : work
          ? beat * 8.5
          : think
            ? sway * 5.0
            : done
              ? 6 + pop * 7
              : wait
                ? 4 + peek * 6
                : err
                  ? -4
                  : idleBreath * 2.2;
      const bob = off ? 4 : work ? -beat * 2.4 : think ? sway * 2.2 : 0;
      c.save();
      c.translate(50, 54 + bob);
      c.rotate(err ? -0.18 + shake * 0.08 : 0);
      c.translate(-50, -54);
      strokeAndFill(c, `M48 48L24 ${26 - flap * 0.7}L60 44Z`, soft, ink, sw * 0.88);
      strokeAndFill(c, 'M60 54L84 26L68 62Z', spot, ink, sw * 0.92);
      strokeAndFill(c, 'M36 55L21 30L12 36L24 38L30 62Z', paper, ink, sw * 0.92);
      strokeAndFill(c, 'M30 62L52 44L69 62L48 76Z', paper, ink, sw);
      strokeAndFill(c, `M39 54L64 ${24 - flap}L58 60Z`, spot, ink, sw * 0.92);
      c.restore();
      break;
    }
    case 5: {
      // ink-mug: ceramic pour-over mug with sage sleeve & animated steam curls
      c.save();
      c.translate(46, 70);
      c.rotate(err ? -0.12 + shake * 0.07 : think ? sway * 0.04 : 0);
      c.translate(-46, -70);
      if (!off && !err) {
        const rise = work ? phase * 8 : think ? sway * 3.8 : idleBreath * 2.2;
        const amp = work ? 3.8 * beat : think ? 2.6 * sway : wait ? 2.2 + peek * 2 : 1.5;
        path(`M38 ${32 - rise * 0.4}Q${34 + amp} 24 39 ${16 - rise * 0.3}`, ink, sw * 0.82);
        path(`M53 ${30 - rise * 0.4}Q${57 - amp} 22 52 ${14 - rise * 0.3}`, spot, sw * 0.82);
      }
      if (done && !small) {
        path('M67 24H75M71 20V28', spot, 2.3);
      }
      strokeAndFill(c, 'M70 46H78C84 46 84 67 78 67H69', 'none', ink, sw * 1.05);
      strokeAndFill(c, 'M22 40H70V68C70 78 62 84 46 84C30 84 22 78 22 68Z', paper, ink, sw);
      strokeAndFill(c, 'M22 51H70V66H22Z', spot, ink, sw * 0.9);
      if (!small) disk(46, 58.5, 2.8, paper);
      line(18, 86, 74, 86, sw * 0.85, ink);
      c.restore();
      break;
    }
    case 6: {
      // ink-prism: equilateral prism with violet refracted facet & light rays
      const rayShift = off
        ? 0
        : work
          ? beat * 6.0
          : think
            ? sway * 4.4
            : wait
              ? 3.5 + peek * 4.0
              : err
                ? -6
                : done
                  ? 3
                  : idleBreath * 1.8;
      if (!off) line(10, 58, 34, 48 + rayShift * 0.25, sw * 0.86, ink);
      if (!off && !err) {
        line(64, 48, 89, 36 + rayShift, sw * 0.86, spot);
        line(67, 54, 90, 54 + rayShift * 0.45, sw * 0.82, ink);
        if (!small) line(69, 60, 88, 71 - rayShift * 0.4, sw * 0.78, spot);
      }
      if (err) {
        line(66, 52, 84, 62, sw * 0.82, spot);
      }
      strokeAndFill(c, 'M50 16L82 78H18Z', paper, ink, sw);
      strokeAndFill(c, 'M50 18L80 77H52Z', spot, 'none', 0);
      strokeAndFill(c, 'M50 16L82 78H18Z', 'none', ink, sw);
      if (!small) line(50, 18, 52, 77, sw * 0.72, ink);
      break;
    }
    case 7: {
      // ink-seal: desk stamp seal with rose vermilion ink pad & stamping motion
      const pressY = off
        ? 5.5
        : work
          ? Math.max(0, beat) * 6.8
          : done
            ? 2.5 - pop * 6
            : wait
              ? -3.5 - peek * 4.5
              : idleBreath * 1.1;
      const tilt = think ? sway * 0.16 : err ? -0.22 + shake * 0.08 : 0;
      line(18, 84, 82, 84, sw * 0.86, ink);
      if (work || done) {
        const markW = done ? 30 : 16 + Math.max(0, beat) * 14;
        line(50 - markW / 2, 84, 50 + markW / 2, 84, sw * 1.2, spot);
      }
      c.save();
      c.translate(50, 62 + pressY);
      c.rotate(tilt);
      c.translate(-50, -62);
      strokeAndFill(
        c,
        'M42 54C42 44 38 36 38 28C38 19 43 14 50 14C57 14 62 19 62 28C62 36 58 44 58 54Z',
        paper,
        ink,
        sw,
      );
      roundRectBox(c, 26, 53, 48, 15, 5, paper, ink, sw);
      roundRectBox(c, 30, 68, 40, 8.5, 3, spot, ink, sw * 0.9);
      c.restore();
      break;
    }
  }

  c.restore();
}

export function drawEditorial(c: VectorPen, p: AvatarPose, slot: number) {
  if (slot < 8) drawEditorialPerson(c, p, slot);
  else drawEditorialDesk(c, p, slot - 8);
}
