import { type AvatarPose, cos, flowInteraction, mix, pulseOnce, sin, TAU } from './pose';
import { studioPen } from './shapes';
import type { VectorPen } from './vector';

const FLOW_EDITORIAL_SPOTS = [
  '#3b6ec2',
  '#c98324',
  '#d85a42',
  '#2e855a',
  '#1d7c87',
  '#6c53b8',
  '#ba436f',
  '#d85a42',
] as const;
const FLOW_ORIGAMI_BASES = [
  '#3b6ec2',
  '#d85a42',
  '#2e855a',
  '#6c53b8',
  '#1d7c87',
  '#c98324',
  '#d85a42',
  '#3b6ec2',
] as const;
const FLOW_BAUHAUS_BASES = [
  '#3b6ec2',
  '#d85a42',
  '#2e855a',
  '#c98324',
  '#6c53b8',
  '#1d7c87',
  '#ba436f',
  '#d85a42',
] as const;
const FLOW_SIGNAL_BASES = [
  '#3b6ec2',
  '#1d7c87',
  '#c98324',
  '#2e855a',
  '#6c53b8',
  '#d85a42',
  '#ba436f',
  '#3b6ec2',
] as const;

function poly(c: VectorPen, pts: readonly (readonly [number, number])[], fill: string) {
  if (pts.length < 3) return;
  let d = `M${pts[0][0]} ${pts[0][1]}`;
  for (let i = 1; i < pts.length; i++) d += `L${pts[i][0]} ${pts[i][1]}`;
  d += 'Z';
  c.fillStyle = fill;
  c.fill(d);
}

function badgeFrame(c: VectorPen, size: number, rim: string, bg: string) {
  const { rect } = studioPen(c);
  const border = Math.max(1.6, 76 / size);
  rect(3, 3, 94, 94, 26, rim);
  rect(3 + border, 3 + border, 94 - 2 * border, 94 - 2 * border, 24.5, bg);
}

function drawFlowEditorial(c: VectorPen, p: AvatarPose, index: number) {
  const { state: s, t, age, hero, still, dark, size, effort } = p;
  const { line, disk, path } = studioPen(c);
  const ink = dark ? '#efece6' : '#232220';
  const paper = dark ? '#262523' : '#faf8f4';
  const rim = dark ? '#4a4844' : '#cfc9bf';
  const spot = dark ? mix(FLOW_EDITORIAL_SPOTS[index], '#ffffff', 0.24) : FLOW_EDITORIAL_SPOTS[index];
  const sw = size <= 24 ? 3.4 : 2.9;

  const think = s === 'thinking';
  const work = s === 'working';
  const wait = s === 'waiting';
  const done = s === 'done';
  const err = s === 'error';
  const off = s === 'offline';

  const idleBreath = hero && s === 'idle' && !still ? sin((t * TAU) / 4.2) : 0;
  const sway = think && !still ? sin((t * TAU) / 3.2) * effort : 0;
  const beat = work && !still ? sin((t * TAU) / 0.88) * effort : 0;
  const phase = still ? 0.38 : (t / 1.7) % 1;
  const pop = done ? pulseOnce(still, age, 0.62, 1) : 0;
  const peek = wait ? pulseOnce(still, age, 0.64, 1) : 0;
  const shake = err ? pulseOnce(still, age, 0.44, 3) : 0;

  badgeFrame(c, size, rim, paper);

  const interact = flowInteraction(p, idleBreath);
  c.save();
  c.translate(
    50 + shake * 2.5,
    50 - pop * 2.6 - peek * 1.8 - idleBreath * 0.8 + (think ? sway * 1.3 : 0) + (off ? 2.2 : 0),
  );
  c.rotate((err ? -0.06 + shake * 0.05 : 0) + interact.rotateDelta);
  c.scale(
    1 + pop * 0.05 - (off ? 0.04 : 0) + interact.scaleDelta,
    1 + pop * 0.05 - (off ? 0.04 : 0) + interact.scaleDelta,
  );
  c.translate(-50, -50);

  const strokeBox = (x: number, y: number, w: number, h: number, r: number, fill: string) => {
    c.beginPath();
    c.roundRect(x, y, w, h, r);
    if (fill !== 'none') {
      c.fillStyle = fill;
      c.fill();
    }
    c.strokeStyle = ink;
    c.lineWidth = sw;
    c.stroke();
  };

  switch (index) {
    case 0: {
      // f-ink-blueprint: connected blueprint nodes with moving ink pulse
      path('M28 32H54Q68 32 68 46V68', ink, sw);
      strokeBox(20, 24, 16, 16, 4, spot);
      strokeBox(60, 60, 16, 16, 4, paper);
      disk(68, 68, 3.2, ink);
      const u = off ? 0.15 : work ? phase : think ? 0.45 + 0.2 * sway : done ? 0.92 : 0.48 + idleBreath * 0.08;
      const px = u < 0.5 ? 36 + u * 2 * 30 : 68;
      const py = u < 0.5 ? 32 : 32 + (u - 0.5) * 2 * 28;
      disk(px, py, 4.4, spot);
      break;
    }
    case 1: {
      // f-ink-clock: editorial pocket watch scheduler
      c.beginPath();
      c.ellipse(50, 54, 26, 26);
      c.fillStyle = paper;
      c.fill();
      c.strokeStyle = ink;
      c.lineWidth = sw;
      c.stroke();
      strokeBox(43, 18, 14, 7, 3, spot);
      const ang = off
        ? Math.PI / 2
        : work
          ? phase * TAU
          : think
            ? -0.6 + sway * 0.9
            : done
              ? 0
              : -0.7 + idleBreath * 0.1;
      line(50, 54, 50 + 14 * sin(ang), 54 - 14 * cos(ang), sw, spot);
      line(50, 54, 59, 54, sw * 0.85, ink);
      disk(50, 54, 3.2, ink);
      break;
    }
    case 2: {
      // f-ink-envelope: ink dispatch letter with animated flap
      strokeBox(20, 30, 60, 42, 6, paper);
      const flap = off ? 4 : work ? beat * 5 : think ? sway * 3 : wait ? -5 - peek * 4 : done ? -4 : idleBreath * 1.5;
      c.fillStyle = spot;
      c.fill(`M22 32H78L50 ${53 + flap}Z`);
      path(`M22 32L50 ${53 + flap}L78 32`, ink, sw);
      break;
    }
    case 3: {
      // f-ink-funnel: editorial sieve funnel with falling droplet
      c.fillStyle = spot;
      c.fill('M22 24H78L56 54V74L44 79V54Z');
      path('M22 24H78L56 54V74L44 79V54Z', ink, sw);
      line(34, 34, 66, 34, sw * 0.85, paper);
      if (!off) {
        const dy = work ? 54 + phase * 22 : think ? 60 + sway * 5 : done ? 76 : 62 + idleBreath * 2;
        disk(50, dy, 3.6, ink);
      }
      break;
    }
    case 4: {
      // f-ink-notebook: editorial dossier logbook
      strokeBox(24, 20, 52, 60, 6, paper);
      c.fillStyle = spot;
      c.fill('M24 20H35V80H24Z');
      line(35, 21, 35, 79, sw, ink);
      const w1 = work ? 14 + phase * 14 : done ? 28 : 24 + idleBreath * 2;
      line(43, 36, 43 + Math.min(24, w1), 36, sw * 0.9, ink);
      line(43, 49, 64, 49, sw * 0.9, ink);
      line(43, 62, 58 + (think ? sway * 5 : 0), 62, sw * 0.9, spot);
      break;
    }
    case 5: {
      // f-ink-magnifier: editorial search & audit lens
      const ox = work ? beat * 4.5 : think ? sway * 4 : 0;
      const oy = work ? sin(phase * TAU * 2) * 2.5 : 0;
      c.save();
      c.translate(ox, oy);
      line(60, 60, 77, 77, sw * 1.35, spot);
      line(60, 60, 77, 77, sw * 0.65, ink);
      c.beginPath();
      c.ellipse(45, 45, 20, 20);
      c.fillStyle = paper;
      c.fill();
      c.strokeStyle = ink;
      c.lineWidth = sw;
      c.stroke();
      path('M37 39Q41 34 48 35', spot, sw * 0.85);
      c.restore();
      break;
    }
    case 6: {
      // f-ink-stamp: editorial approval stamp seal
      const py = off ? 4 : work ? Math.max(0, beat) * 6 : done ? -2 - pop * 4 : wait ? -4 - peek * 3 : idleBreath * 1.1;
      line(22, 77, 78, 77, sw, work || done ? spot : ink);
      c.save();
      c.translate(0, py);
      path('M44 51C44 43 40 37 40 31C40 24 44 20 50 20C56 20 60 24 60 31C60 37 56 43 56 51Z', ink, sw);
      strokeBox(29, 51, 42, 13, 4, paper);
      strokeBox(33, 64, 34, 7, 2.5, spot);
      c.restore();
      break;
    }
    case 7: {
      // f-ink-beacon: watchtower lighthouse monitor
      const ray = off ? 0 : work ? 10 + Math.abs(beat) * 6 : think ? 9 + sway * 3 : done ? 13 : 8 + idleBreath * 1.5;
      if (ray > 0) {
        line(36, 30, 36 - ray, 26, sw * 0.85, spot);
        line(64, 30, 64 + ray, 26, sw * 0.85, spot);
      }
      c.fillStyle = paper;
      c.fill('M38 78L42 36H58L62 78Z');
      c.fillStyle = spot;
      c.fill('M40 50H60L61 62H39Z');
      path('M38 78L42 36H58L62 78Z', ink, sw);
      strokeBox(40, 24, 20, 12, 4, spot);
      line(26, 78, 74, 78, sw, ink);
      break;
    }
  }

  c.restore();
}

function drawFlowOrigami(c: VectorPen, p: AvatarPose, index: number) {
  const { state: s, t, age, hero, still, dark, size, effort } = p;
  const base0 = FLOW_ORIGAMI_BASES[index];
  const main = dark ? mix(base0, '#ffffff', 0.24) : base0;
  const hi = mix(main, '#ffffff', 0.34);
  const shade = dark ? mix(main, '#121316', 0.32) : mix(main, '#1a1b1f', 0.25);
  const bg = dark ? mix(base0, '#141518', 0.8) : mix(base0, '#ffffff', 0.89);
  const rim = mix(bg, main, 0.24);
  const cream = dark ? '#eae6df' : '#ffffff';

  const think = s === 'thinking';
  const work = s === 'working';
  const wait = s === 'waiting';
  const done = s === 'done';
  const err = s === 'error';
  const off = s === 'offline';

  const idleBreath = hero && s === 'idle' && !still ? sin((t * TAU) / 4.2) : 0;
  const sway = think && !still ? sin((t * TAU) / 3.2) * effort : 0;
  const beat = work && !still ? sin((t * TAU) / 0.88) * effort : 0;
  const phase = still ? 0.38 : (t / 1.7) % 1;
  const pop = done ? pulseOnce(still, age, 0.62, 1) : 0;
  const peek = wait ? pulseOnce(still, age, 0.64, 1) : 0;
  const shake = err ? pulseOnce(still, age, 0.44, 3) : 0;

  badgeFrame(c, size, rim, bg);

  const interact = flowInteraction(p, idleBreath);
  c.save();
  c.translate(
    50 + shake * 2.6,
    50 - pop * 3.0 - peek * 2.0 - idleBreath * 1.0 + (think ? sway * 1.3 : 0) + (off ? 2.4 : 0),
  );
  c.rotate((err ? -0.07 + shake * 0.05 : 0) + interact.rotateDelta);
  c.scale(
    1 + pop * 0.05 - (off ? 0.04 : 0) + interact.scaleDelta,
    1 + pop * 0.05 - (off ? 0.04 : 0) + interact.scaleDelta,
  );
  c.translate(-50, -50);

  switch (index) {
    case 0: {
      // f-ori-plane: folded paper airplane dispatch
      const dx = work ? beat * 4.5 : think ? sway * 3 : 0;
      c.save();
      c.translate(dx, -dx * 0.4);
      poly(
        c,
        [
          [80, 24],
          [18, 48],
          [44, 55],
        ],
        cream,
      );
      poly(
        c,
        [
          [80, 24],
          [44, 55],
          [54, 76],
        ],
        main,
      );
      poly(
        c,
        [
          [80, 24],
          [54, 76],
          [76, 54],
        ],
        hi,
      );
      poly(
        c,
        [
          [44, 55],
          [54, 76],
          [44, 70],
        ],
        shade,
      );
      c.restore();
      break;
    }
    case 1: {
      // f-ori-pinwheel: origami loop pinwheel
      const rot = off ? 0.35 : work ? phase * TAU : think ? sway * 0.9 : done ? pop * 1.4 : idleBreath * 0.12;
      c.save();
      c.translate(50, 50);
      c.rotate(rot);
      for (let i = 0; i < 4; i++) {
        c.save();
        c.rotate((i * Math.PI) / 2);
        poly(
          c,
          [
            [0, 0],
            [0, -29],
            [20, -14],
          ],
          i % 2 === 0 ? hi : cream,
        );
        poly(
          c,
          [
            [0, 0],
            [20, -14],
            [11, 0],
          ],
          i % 2 === 0 ? main : shade,
        );
        c.restore();
      }
      c.restore();
      break;
    }
    case 2: {
      // f-ori-ribbon: folded chevron pipeline stream
      const shift = work ? beat * 4 : think ? sway * 3 : 0;
      poly(
        c,
        [
          [20 + shift * 0.5, 28],
          [46 + shift * 0.5, 28],
          [58 + shift * 0.5, 50],
          [46 + shift * 0.5, 72],
          [20 + shift * 0.5, 72],
          [32 + shift * 0.5, 50],
        ],
        main,
      );
      poly(
        c,
        [
          [32 + shift * 0.5, 50],
          [58 + shift * 0.5, 50],
          [46 + shift * 0.5, 72],
          [20 + shift * 0.5, 72],
        ],
        shade,
      );
      poly(
        c,
        [
          [48 + shift, 28],
          [68 + shift, 28],
          [80 + shift, 50],
          [68 + shift, 72],
          [48 + shift, 72],
          [60 + shift, 50],
        ],
        hi,
      );
      break;
    }
    case 3: {
      // f-ori-prism: faceted splitting prism router
      const spread = work ? beat * 4 : think ? sway * 3 : 0;
      poly(
        c,
        [
          [50, 20],
          [22, 74],
          [50, 74],
        ],
        hi,
      );
      poly(
        c,
        [
          [50, 20],
          [78, 74],
          [50, 74],
        ],
        main,
      );
      poly(
        c,
        [
          [50, 44],
          [78, 74],
          [50, 74],
        ],
        shade,
      );
      poly(
        c,
        [
          [70, 34 - spread],
          [84, 34 - spread],
          [77, 42 - spread],
        ],
        hi,
      );
      poly(
        c,
        [
          [70, 58 + spread],
          [84, 58 + spread],
          [77, 66 + spread],
        ],
        shade,
      );
      break;
    }
    case 4: {
      // f-ori-mountain: folded milestone peaks with flag
      const flag = work ? beat * 4 : 0;
      poly(
        c,
        [
          [34, 40],
          [16, 76],
          [34, 76],
        ],
        shade,
      );
      poly(
        c,
        [
          [34, 40],
          [52, 76],
          [34, 76],
        ],
        main,
      );
      poly(
        c,
        [
          [58, 28],
          [30, 76],
          [58, 76],
        ],
        hi,
      );
      poly(
        c,
        [
          [58, 28],
          [84, 76],
          [58, 76],
        ],
        main,
      );
      poly(
        c,
        [
          [58, 16],
          [74, 22 + flag * 0.3],
          [58, 28],
        ],
        shade,
      );
      break;
    }
    case 5: {
      // f-ori-diamond: faceted data refinement gem
      const sc = work ? 1 + Math.abs(beat) * 0.08 : 1;
      c.save();
      c.translate(50, 50);
      c.scale(sc, sc);
      c.translate(-50, -50);
      poly(
        c,
        [
          [32, 26],
          [68, 26],
          [50, 44],
        ],
        hi,
      );
      poly(
        c,
        [
          [32, 26],
          [20, 44],
          [50, 44],
        ],
        cream,
      );
      poly(
        c,
        [
          [68, 26],
          [80, 44],
          [50, 44],
        ],
        main,
      );
      poly(
        c,
        [
          [20, 44],
          [50, 44],
          [50, 78],
        ],
        main,
      );
      poly(
        c,
        [
          [80, 44],
          [50, 44],
          [50, 78],
        ],
        shade,
      );
      c.restore();
      break;
    }
    case 6: {
      // f-ori-box: isometric origami package cube
      const lift = work ? Math.abs(beat) * 4 : think ? sway * 2.5 : 0;
      poly(
        c,
        [
          [50, 20 - lift],
          [78, 34 - lift],
          [50, 48 - lift],
          [22, 34 - lift],
        ],
        hi,
      );
      poly(
        c,
        [
          [22, 36],
          [50, 50],
          [50, 78],
          [22, 64],
        ],
        main,
      );
      poly(
        c,
        [
          [78, 36],
          [50, 50],
          [50, 78],
          [78, 64],
        ],
        shade,
      );
      break;
    }
    case 7: {
      // f-ori-compass: folded 4-point navigation rose
      const rot = off ? 0.4 : work ? phase * TAU * 0.5 : think ? sway * 0.6 : done ? 0 : idleBreath * 0.1;
      c.save();
      c.translate(50, 50);
      c.rotate(rot);
      poly(
        c,
        [
          [0, -32],
          [10, 0],
          [0, 0],
        ],
        hi,
      );
      poly(
        c,
        [
          [0, -32],
          [-10, 0],
          [0, 0],
        ],
        main,
      );
      poly(
        c,
        [
          [0, 32],
          [10, 0],
          [0, 0],
        ],
        shade,
      );
      poly(
        c,
        [
          [0, 32],
          [-10, 0],
          [0, 0],
        ],
        cream,
      );
      poly(
        c,
        [
          [32, 0],
          [0, -10],
          [0, 10],
        ],
        main,
      );
      poly(
        c,
        [
          [-32, 0],
          [0, -10],
          [0, 10],
        ],
        shade,
      );
      c.restore();
      break;
    }
  }

  c.restore();
}

function drawFlowBauhaus(c: VectorPen, p: AvatarPose, index: number) {
  const { state: s, t, age, hero, still, dark, size, effort } = p;
  const { disk, rect, path, line } = studioPen(c);
  const ink = dark ? '#eae6df' : '#222120';
  const bg = dark ? '#242321' : '#f4efe6';
  const rim = dark ? '#3e3c38' : '#dcd5c9';
  const primary = dark ? mix(FLOW_BAUHAUS_BASES[index], '#ffffff', 0.24) : FLOW_BAUHAUS_BASES[index];
  const secondary = dark ? '#eab154' : '#c98324';

  const think = s === 'thinking';
  const work = s === 'working';
  const wait = s === 'waiting';
  const done = s === 'done';
  const err = s === 'error';
  const off = s === 'offline';

  const idleBreath = hero && s === 'idle' && !still ? sin((t * TAU) / 4.2) : 0;
  const sway = think && !still ? sin((t * TAU) / 3.2) * effort : 0;
  const beat = work && !still ? sin((t * TAU) / 0.88) * effort : 0;
  const phase = still ? 0.38 : (t / 1.7) % 1;
  const pop = done ? pulseOnce(still, age, 0.62, 1) : 0;
  const peek = wait ? pulseOnce(still, age, 0.64, 1) : 0;
  const shake = err ? pulseOnce(still, age, 0.44, 3) : 0;

  badgeFrame(c, size, rim, bg);

  const interact = flowInteraction(p, idleBreath);
  c.save();
  c.translate(
    50 + shake * 2.5,
    50 - pop * 2.6 - peek * 1.8 - idleBreath * 0.8 + (think ? sway * 1.3 : 0) + (off ? 2.2 : 0),
  );
  c.rotate((err ? -0.06 + shake * 0.05 : 0) + interact.rotateDelta);
  c.scale(
    1 + pop * 0.05 - (off ? 0.04 : 0) + interact.scaleDelta,
    1 + pop * 0.05 - (off ? 0.04 : 0) + interact.scaleDelta,
  );
  c.translate(-50, -50);

  switch (index) {
    case 0: {
      // f-geo-pipeline: stepped Bauhaus blocks pipeline
      const step = work ? Math.floor(phase * 3) : done ? 2 : 1;
      rect(20, 24, 24, 14, 3, step === 0 ? secondary : primary);
      rect(38, 43, 24, 14, 3, step === 1 ? secondary : ink);
      rect(56, 62, 24, 14, 3, step === 2 ? secondary : primary);
      break;
    }
    case 1: {
      // f-geo-fork: Bauhaus geometric split fork
      rect(20, 44, 26, 12, 6, ink);
      const shift = work ? beat * 4 : think ? sway * 3 : 0;
      disk(66, 30 - shift * 0.5, 11, primary);
      disk(66, 70 + shift * 0.5, 11, secondary);
      line(44, 50, 62, 32, 6, ink);
      line(44, 50, 62, 68, 6, ink);
      break;
    }
    case 2: {
      // f-geo-merge: converging twin circles into square sink
      const pull = work ? Math.abs(beat) * 4 : think ? Math.abs(sway) * 3 : 0;
      disk(30 + pull, 34, 11, primary);
      disk(30 + pull, 66, 11, secondary);
      rect(54, 36, 26, 28, 5, ink);
      disk(67, 50, 5.5, bg);
      break;
    }
    case 3: {
      // f-geo-cycle: bold dual-arc Bauhaus cycle
      const rot = off ? 0 : work ? phase * TAU : think ? sway * 0.9 : done ? pop * 1.2 : idleBreath * 0.12;
      c.save();
      c.translate(50, 50);
      c.rotate(rot);
      path('M-24 0A24 24 0 0 1 24 0H12A12 12 0 0 0 -12 0Z', primary);
      path('M24 0A24 24 0 0 1 -24 0H-12A12 12 0 0 0 12 0Z', ink);
      disk(0, 0, 6.5, secondary);
      c.restore();
      break;
    }
    case 4: {
      // f-geo-gate: Bauhaus arch gateway check
      path('M24 78V46A26 26 0 0 1 76 46V78Z', primary);
      path('M36 78V54A14 14 0 0 1 64 54V78Z', ink);
      const keyY = off ? 58 : work ? 48 + beat * 5 : done ? 44 : 50 + idleBreath * 1.5;
      disk(50, keyY, 7, secondary);
      break;
    }
    case 5: {
      // f-geo-grid: 2x2 Bauhaus batch matrix
      const active = off ? -1 : work ? Math.floor(phase * 4) % 4 : done ? 3 : 0;
      const cols = [primary, ink, secondary, primary];
      for (let i = 0; i < 4; i++) {
        const x = 22 + (i % 2) * 30;
        const y = 22 + Math.floor(i / 2) * 30;
        if (i === active) disk(x + 13, y + 13, 13, secondary);
        else rect(x, y, 26, 26, i % 3 === 0 ? 13 : 4, cols[i]);
      }
      break;
    }
    case 6: {
      // f-geo-balance: modernist rule balance
      const tilt = off ? 0.2 : work ? beat * 0.25 : think ? sway * 0.18 : done ? 0 : idleBreath * 0.05;
      path('M50 56L64 78H36Z', ink);
      c.save();
      c.translate(50, 54);
      c.rotate(tilt);
      rect(-28, -4, 56, 8, 4, primary);
      disk(-20, -13, 8, secondary);
      rect(12, -20, 14, 14, 3, ink);
      c.restore();
      break;
    }
    case 7: {
      // f-geo-pulse: Bauhaus trigger concentric burst
      const r = off ? 12 : work ? 16 + Math.abs(beat) * 8 : think ? 17 + sway * 4 : done ? 22 : 16 + idleBreath * 2;
      disk(50, 50, r + 10, primary);
      disk(50, 50, r, bg);
      disk(50, 50, 9.5, ink);
      disk(74, 26, 5.5, secondary);
      break;
    }
  }

  c.restore();
}

function drawFlowSignal(c: VectorPen, p: AvatarPose, index: number) {
  const { state: s, t, age, hero, still, dark, size, effort } = p;
  const { disk, rect, line, path } = studioPen(c);
  const body = dark ? '#2d2e33' : '#26272b';
  const rim = dark ? '#4d4e56' : '#191a1d';
  const screen = '#151619';
  const base0 = FLOW_SIGNAL_BASES[index];
  const acc = dark ? mix(base0, '#ffffff', 0.26) : mix(base0, '#ffffff', 0.14);
  const key = '#eae6df';
  const ok = '#58c48b';
  const danger = '#eb6b5b';
  const warn = '#eab154';

  const think = s === 'thinking';
  const work = s === 'working';
  const wait = s === 'waiting';
  const done = s === 'done';
  const err = s === 'error';
  const off = s === 'offline';

  const idleBreath = hero && s === 'idle' && !still ? sin((t * TAU) / 4.2) : 0;
  const sway = think && !still ? sin((t * TAU) / 3.0) * effort : 0;
  const beat = work && !still ? sin((t * TAU) / 0.84) * effort : 0;
  const phase = still ? 0.38 : (t / 1.6) % 1;
  const pop = done ? pulseOnce(still, age, 0.62, 1) : 0;
  const peek = wait ? pulseOnce(still, age, 0.64, 1) : 0;
  const shake = err ? pulseOnce(still, age, 0.44, 3) : 0;
  const led = off ? '#5a5a62' : err ? danger : done ? ok : wait ? warn : acc;

  badgeFrame(c, size, rim, body);

  const interact = flowInteraction(p, idleBreath);
  c.save();
  c.translate(
    50 + shake * 2.5,
    50 - pop * 2.6 - peek * 1.8 - idleBreath * 0.8 + (think ? sway * 1.3 : 0) + (off ? 2.2 : 0),
  );
  c.rotate(interact.rotateDelta);
  c.scale(
    1 + pop * 0.04 - (off ? 0.04 : 0) + interact.scaleDelta,
    1 + pop * 0.04 - (off ? 0.04 : 0) + interact.scaleDelta,
  );
  c.translate(-50, -50);

  switch (index) {
    case 0: {
      // f-sig-cron: digital crystal clock
      rect(18, 18, 64, 64, 14, screen);
      c.beginPath();
      c.ellipse(50, 50, 22, 22);
      c.strokeStyle = '#383a42';
      c.lineWidth = 2.6;
      c.stroke();
      const ang = off
        ? Math.PI / 2
        : work
          ? phase * TAU
          : think
            ? -0.5 + sway * 0.9
            : done
              ? 0
              : -0.6 + idleBreath * 0.1;
      line(50, 50, 50 + 14 * sin(ang), 50 - 14 * cos(ang), 3.2, led);
      disk(50, 50, 3.6, key);
      break;
    }
    case 1: {
      // f-sig-wave: live waveform capture screen
      rect(16, 22, 68, 42, 10, screen);
      const amp = off ? 1 : work ? 12 : think ? 7 : 6 + idleBreath * 2;
      const sh = work ? beat * 5 : think ? sway * 4 : 0;
      path(
        `M22 43L33 43L${40 + sh * 0.3} ${43 - amp}L${49 + sh * 0.3} ${43 + amp}L${58 + sh * 0.3} ${43 - amp * 0.6}L78 43`,
        led,
        3.0,
      );
      disk(26, 74, 3.6, led);
      rect(40, 71, 36, 6, 3, '#52535b');
      break;
    }
    case 2: {
      // f-sig-switch: 3-channel hardware DIP switch router
      rect(18, 18, 64, 64, 12, screen);
      for (let i = 0; i < 3; i++) {
        const y = 30 + i * 20;
        rect(26, y - 5, 48, 10, 5, '#2b2d34');
        const on = off ? false : work ? (Math.floor(phase * 3) + i) % 2 === 0 : i !== 1;
        disk(on ? 65 : 35, y, 5.5, on ? led : key);
      }
      break;
    }
    case 3: {
      // f-sig-meter: telemetry gauge meter
      rect(16, 20, 68, 46, 10, screen);
      c.beginPath();
      c.arc(50, 56, 22, Math.PI, TAU);
      c.strokeStyle = '#383b44';
      c.lineWidth = 4.5;
      c.stroke();
      const needle = off ? -0.9 : work ? -0.9 + phase * 1.8 : think ? sway * 0.7 : done ? 0.75 : 0.2 + idleBreath * 0.1;
      line(50, 56, 50 + 18 * sin(needle), 56 - 18 * cos(needle), 3.2, led);
      disk(50, 56, 4.2, key);
      rect(24, 73, 52, 5, 2.5, led);
      break;
    }
    case 4: {
      // f-sig-bus: 3-lane data bus with streaming packets
      rect(16, 20, 68, 60, 12, screen);
      for (let i = 0; i < 3; i++) {
        const y = 34 + i * 16;
        line(24, y, 76, y, 2.6, '#34363f');
        const px = off
          ? 30
          : work
            ? 28 + ((phase + i * 0.33) % 1) * 44
            : 42 + i * 10 + (think ? sway * 6 : idleBreath * 2);
        rect(px - 6, y - 4, 12, 8, 3, i === 1 ? key : led);
      }
      break;
    }
    case 5: {
      // f-sig-trigger: tactile hardware trigger pad
      rect(20, 20, 60, 60, 14, screen);
      const press = work ? Math.max(0, beat) * 3 : done ? 2 : 0;
      rect(29, 29 + press, 42, 42 - press, 10, led);
      disk(50, 50 + press * 0.5, 7, key);
      break;
    }
    case 6: {
      // f-sig-console: command pipeline terminal
      rect(16, 20, 68, 60, 12, screen);
      path('M28 40L38 49L28 58', led, 3.6);
      const w = off ? 8 : work ? 10 + phase * 16 : done ? 24 : 16 + idleBreath * 2;
      rect(44, 54, w, 5, 2.5, key);
      disk(70, 32, 3.5, led);
      break;
    }
    case 7: {
      // f-sig-sync: dual-core rotating sync rings
      rect(16, 16, 68, 68, 14, screen);
      const rot = off ? 0 : work ? phase * TAU : think ? sway * 0.9 : done ? pop * 1.4 : idleBreath * 0.12;
      c.save();
      c.translate(50, 50);
      c.rotate(rot);
      c.beginPath();
      c.arc(0, 0, 20, -2.5, 0.3);
      c.strokeStyle = led;
      c.lineWidth = 4.2;
      c.stroke();
      c.beginPath();
      c.arc(0, 0, 20, 0.7, 3.5);
      c.strokeStyle = key;
      c.lineWidth = 4.2;
      c.stroke();
      disk(0, 0, 5.5, led);
      c.restore();
      break;
    }
  }

  c.restore();
}

export function drawFlowStyle(
  c: VectorPen,
  p: AvatarPose,
  style: 'editorial' | 'origami' | 'bauhaus' | 'signal',
  index: number,
) {
  switch (style) {
    case 'editorial':
      drawFlowEditorial(c, p, index);
      break;
    case 'origami':
      drawFlowOrigami(c, p, index);
      break;
    case 'bauhaus':
      drawFlowBauhaus(c, p, index);
      break;
    case 'signal':
      drawFlowSignal(c, p, index);
      break;
  }
}
