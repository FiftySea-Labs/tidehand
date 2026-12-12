import { type AvatarPose, mix, sin, TAU } from './pose';
import { studioPen } from './shapes';
import type { VectorPen } from './vector';

const ORIGAMI_BASES = [
  '#d85a42', // ori-fox (coral)
  '#3b6ec2', // ori-whale (cobalt)
  '#2e855a', // ori-owl (sage)
  '#1d7c87', // ori-turtle (teal)
  '#d85a42', // ori-crane (coral)
  '#c98324', // ori-deer (amber)
  '#3b6ec2', // ori-penguin (cobalt)
  '#6c53b8', // ori-butterfly (violet)
  '#1d7c87', // ori-boat (teal)
  '#3b6ec2', // ori-plane (cobalt)
  '#d85a42', // ori-rocket (coral)
  '#2e855a', // ori-peak (sage)
  '#6c53b8', // ori-diamond (violet)
  '#c98324', // ori-pinwheel (amber)
  '#c98324', // ori-crown (amber)
  '#ba436f', // ori-star (rose)
] as const;

function pulseOnce(still: boolean, age: number, duration: number, cycles = 1) {
  if (still || age >= duration || age < 0) return 0;
  return sin((age / duration) * Math.PI * cycles) * sin((age / duration) * Math.PI);
}

function facet(c: VectorPen, d: string, fill: string) {
  c.fillStyle = fill;
  c.fill(d);
}

function drawOrigamiEye(c: VectorPen, x: number, y: number, p: AvatarPose, ink: string, size = 3.0) {
  const { state: s, blink } = p;
  const { line, path } = studioPen(c);
  if (s === 'done') {
    path(`M${x - size} ${y + 0.8}L${x} ${y - size * 0.8}L${x + size} ${y + 0.8}`, ink, 2.4);
  } else if (s === 'error') {
    line(x - size * 0.85, y - size * 0.85, x + size * 0.85, y + size * 0.85, 2.3, ink);
    line(x + size * 0.85, y - size * 0.85, x - size * 0.85, y + size * 0.85, 2.3, ink);
  } else if (s === 'offline' || blink > 0.78) {
    line(x - size, y + 0.5, x + size, y + 0.5, 2.2, ink);
  } else if (s === 'working') {
    line(x - size, y, x + size, y, 2.8, ink);
  } else {
    const r = s === 'waiting' ? size * 1.15 : size;
    c.fillStyle = ink;
    c.beginPath();
    c.ellipse(x, y, r, Math.max(0.6, r * (1 - 0.8 * blink)));
    c.fill();
  }
}

export function drawOrigami(c: VectorPen, p: AvatarPose, slot: number) {
  const { state: s, t, age, hero, still, dark, effort, dx, dy } = p;
  const base0 = ORIGAMI_BASES[slot] ?? p.color;
  const main = dark ? mix(base0, '#ffffff', 0.22) : base0;
  const hi = dark ? mix(main, '#ffffff', 0.34) : mix(main, '#ffffff', 0.32);
  const shade = dark ? mix(main, '#141416', 0.3) : mix(main, '#1e1b18', 0.24);
  const cream = dark ? '#eae6df' : '#faf7f2';
  const creamShade = dark ? '#cfc9bf' : '#e6e0d6';
  const ink = dark ? '#18181a' : '#232220';
  const accent = dark ? '#eab154' : '#c98324';

  const think = s === 'thinking';
  const work = s === 'working';
  const wait = s === 'waiting';
  const done = s === 'done';
  const err = s === 'error';
  const off = s === 'offline';

  const idleBreath = hero && s === 'idle' && !still ? sin((t * TAU) / 4.2) : 0;
  const sway = think && !still ? sin((t * TAU) / 3.2) * effort : 0;
  const beat = work && !still ? sin((t * TAU) / 0.86) * effort : 0;
  const phase = still ? 0.35 : (t / 1.7) % 1;
  const pop = done ? pulseOnce(still, age, 0.62, 1) : 0;
  const peek = wait ? pulseOnce(still, age, 0.64, 1) : 0;
  const shake = err ? pulseOnce(still, age, 0.44, 3) : 0;

  c.save();
  c.translate(
    50 + shake * 2.8,
    50 - pop * (hero ? 4.6 : 2.8) - peek * (hero ? 2.8 : 1.8) - idleBreath * 1.2 + (off ? 3 : 0),
  );
  c.rotate(
    (think ? sway * 0.09 : err ? -0.1 + shake * 0.06 : wait ? 0.06 - peek * 0.1 : idleBreath * 0.022) *
      (hero ? 1 : 0.72),
  );
  c.scale(1 + pop * 0.05, 1 + pop * 0.05 - (off ? 0.05 : 0));
  c.translate(-50, -50);

  const gx = dx * 0.35;
  const gy = dy * 0.35;

  switch (slot) {
    case 0: {
      // ori-fox: faceted geometric fox head
      const ear = work ? beat * 2.6 : think ? sway * 2.2 : wait ? -peek * 3 : 0;
      facet(c, `M18 ${16 - ear}L42 32L24 52Z`, shade);
      facet(c, `M18 ${16 - ear}L32 38L24 52Z`, main);
      facet(c, `M82 ${16 + ear}L58 32L76 52Z`, shade);
      facet(c, `M82 ${16 + ear}L68 38L76 52Z`, hi);
      facet(c, 'M42 32L58 32L50 58Z', hi);
      facet(c, 'M24 52L42 32L50 58Z', main);
      facet(c, 'M76 52L58 32L50 58Z', shade);
      facet(c, 'M24 52L50 58L50 84Z', cream);
      facet(c, 'M76 52L50 58L50 84Z', creamShade);
      facet(c, 'M44 76L56 76L50 84Z', ink);
      drawOrigamiEye(c, 37 + gx, 56 + gy, p, ink, 2.7);
      drawOrigamiEye(c, 63 + gx, 56 + gy, p, ink, 2.7);
      break;
    }
    case 1: {
      // ori-whale: cobalt origami whale with flapping tail & spout diamond
      const tail = work ? beat * 4.5 : think ? sway * 3.0 : done ? pop * 5 : 0;
      facet(c, `M72 56L90 ${34 - tail}L84 58Z`, shade);
      facet(c, `M72 56L92 ${48 - tail * 0.5}L80 68Z`, main);
      facet(c, 'M14 56L34 28L60 34L46 60Z', hi);
      facet(c, 'M34 28L60 34L74 58L46 60Z', main);
      facet(c, 'M14 56L46 60L32 76Z', cream);
      facet(c, 'M46 60L74 58L56 76L32 76Z', creamShade);
      facet(c, `M46 62L62 ${74 + tail * 0.3}L44 82Z`, shade);
      drawOrigamiEye(c, 29 + gx * 0.5, 52 + gy * 0.5, p, ink, 2.9);
      if (!off) {
        const drop = work ? Math.abs(beat) * 5 : done ? 5 : wait ? 4 : 0;
        facet(c, `M34 ${14 - drop}L39 ${21 - drop}L34 ${25 - drop}L29 ${21 - drop}Z`, hi);
      }
      break;
    }
    case 2: {
      // ori-owl: sage origami owl with faceted diamond eyes
      const tuft = work ? beat * 2.5 : wait ? -peek * 3 : 0;
      facet(c, `M22 ${18 - tuft}L42 28L24 42Z`, shade);
      facet(c, `M78 ${18 - tuft}L58 28L76 42Z`, shade);
      facet(c, 'M24 42L50 24L50 56Z', main);
      facet(c, 'M76 42L50 24L50 56Z', hi);
      facet(c, 'M24 42L50 56L30 84Z', shade);
      facet(c, 'M76 42L50 56L70 84Z', main);
      facet(c, 'M30 84L50 56L70 84Z', cream);
      facet(c, 'M30 42L39 35L46 43L38 50Z', cream);
      facet(c, 'M70 42L61 35L54 43L62 50Z', cream);
      drawOrigamiEye(c, 39 + gx * 0.6, 43 + gy * 0.6, p, ink, 3.1);
      drawOrigamiEye(c, 61 + gx * 0.6, 43 + gy * 0.6, p, ink, 3.1);
      facet(c, 'M50 46L56 54L50 62L44 54Z', accent);
      break;
    }
    case 3: {
      // ori-turtle: faceted teal sea turtle with paddling flippers
      const fin = work ? beat * 5 : think ? sway * 3 : 0;
      facet(c, `M32 36L14 ${24 - fin}L24 46Z`, shade);
      facet(c, `M68 36L86 ${24 + fin}L76 46Z`, shade);
      facet(c, `M34 68L18 ${78 + fin * 0.6}L30 78Z`, shade);
      facet(c, `M66 68L82 ${78 - fin * 0.6}L70 78Z`, shade);
      facet(c, `M42 26L50 ${12 - (wait ? 3 : 0)}L58 26Z`, hi);
      facet(c, 'M50 24L72 40L50 52Z', hi);
      facet(c, 'M50 24L28 40L50 52Z', main);
      facet(c, 'M28 40L50 52L34 72Z', shade);
      facet(c, 'M72 40L50 52L66 72Z', main);
      facet(c, 'M34 72L50 52L66 72Z', hi);
      drawOrigamiEye(c, 47 + gx * 0.3, 21, p, ink, 2.0);
      drawOrigamiEye(c, 53 + gx * 0.3, 21, p, ink, 2.0);
      break;
    }
    case 4: {
      // ori-crane: coral sculptural folded paper crane
      const flap = off
        ? -5
        : work
          ? beat * 9
          : think
            ? sway * 5
            : done
              ? 6 + pop * 6
              : wait
                ? 4 + peek * 5
                : idleBreath * 2.5;
      facet(c, `M48 48L22 ${24 - flap * 0.7}L60 44Z`, shade);
      facet(c, 'M60 54L86 26L68 64Z', main);
      facet(c, 'M36 55L24 28L13 35L26 38L30 62Z', creamShade);
      facet(c, 'M36 55L24 28L30 62Z', hi);
      facet(c, 'M30 62L52 44L69 62L48 78Z', main);
      facet(c, 'M30 62L48 78L52 44Z', shade);
      facet(c, `M39 54L65 ${22 - flap}L58 60Z`, hi);
      break;
    }
    case 5: {
      // ori-deer: amber folded stag with geometric antlers
      const nod = work ? beat * 2.5 : 0;
      facet(c, `M34 34L22 ${14 - nod}L32 24Z`, shade);
      facet(c, `M26 ${20 - nod}L16 ${24 - nod}L29 26Z`, shade);
      facet(c, `M66 34L78 ${14 + nod}L68 24Z`, shade);
      facet(c, `M74 ${20 + nod}L84 ${24 + nod}L71 26Z`, shade);
      facet(c, 'M28 36L16 40L32 46Z', hi);
      facet(c, 'M72 36L84 40L68 46Z', main);
      facet(c, 'M32 34L50 28L50 60Z', hi);
      facet(c, 'M68 34L50 28L50 60Z', main);
      facet(c, 'M32 34L50 60L38 74Z', main);
      facet(c, 'M68 34L50 60L62 74Z', shade);
      facet(c, 'M38 74L50 60L62 74L50 84Z', cream);
      facet(c, 'M46 78L54 78L50 84Z', ink);
      drawOrigamiEye(c, 41 + gx * 0.5, 52 + gy * 0.5, p, ink, 2.5);
      drawOrigamiEye(c, 59 + gx * 0.5, 52 + gy * 0.5, p, ink, 2.5);
      break;
    }
    case 6: {
      // ori-penguin: cobalt faceted penguin with waddling wings
      const waddle = work ? beat * 4.5 : think ? sway * 2.5 : 0;
      facet(c, `M26 44L14 ${62 - waddle}L28 66Z`, shade);
      facet(c, `M74 44L86 ${62 + waddle}L72 66Z`, shade);
      facet(c, 'M50 14L74 40L50 44Z', main);
      facet(c, 'M50 14L26 40L50 44Z', hi);
      facet(c, 'M26 40L50 44L28 80Z', main);
      facet(c, 'M74 40L50 44L72 80Z', shade);
      facet(c, 'M34 46L50 42L66 46L62 82L38 82Z', cream);
      facet(c, 'M50 42L66 46L62 82L50 82Z', creamShade);
      facet(c, 'M44 38L56 38L50 48Z', accent);
      facet(c, 'M34 82L44 82L39 88Z', accent);
      facet(c, 'M56 82L66 82L61 88Z', accent);
      drawOrigamiEye(c, 41 + gx * 0.4, 33 + gy * 0.4, p, ink, 2.4);
      drawOrigamiEye(c, 59 + gx * 0.4, 33 + gy * 0.4, p, ink, 2.4);
      break;
    }
    case 7: {
      // ori-butterfly: violet symmetrical folded butterfly with flapping wings
      const flap = off
        ? 0.65
        : work
          ? 1 - Math.abs(beat) * 0.34
          : think
            ? 1 - Math.abs(sway) * 0.18
            : 1 - Math.abs(idleBreath) * 0.08;
      c.save();
      c.translate(50, 50);
      c.scale(flap, 1);
      c.translate(-50, -50);
      facet(c, 'M50 46L14 20L18 52Z', hi);
      facet(c, 'M50 46L18 52L32 62Z', main);
      facet(c, 'M50 54L22 62L34 82Z', shade);
      facet(c, 'M50 46L86 20L82 52Z', main);
      facet(c, 'M50 46L82 52L68 62Z', shade);
      facet(c, 'M50 54L78 62L66 82Z', hi);
      c.restore();
      facet(c, 'M47 28L53 28L50 76Z', ink);
      facet(c, 'M46 28L41 18L48 25Z', ink);
      facet(c, 'M54 28L59 18L52 25Z', ink);
      break;
    }
    case 8: {
      // ori-boat: teal origami sailboat bobbing on waves
      const bob = work ? beat * 3.2 : think ? sway * 2.2 : 0;
      c.save();
      c.translate(0, bob);
      facet(c, 'M50 16L32 60L50 60Z', cream);
      facet(c, 'M50 16L68 60L50 60Z', hi);
      facet(c, 'M14 56L50 60L50 78L28 76Z', main);
      facet(c, 'M86 56L50 60L50 78L72 76Z', shade);
      c.restore();
      facet(c, 'M20 82L50 78L80 82L50 86Z', hi);
      break;
    }
    case 9: {
      // ori-plane: crisp cobalt paper airplane banking in flight
      const bank = work ? beat * 0.14 : think ? sway * 0.1 : err ? -0.25 : 0;
      const glide = work ? beat * 3.5 : 0;
      c.save();
      c.translate(50 + glide, 50 - glide * 0.5);
      c.rotate(bank);
      c.translate(-50, -50);
      facet(c, 'M86 22L14 48L44 56Z', cream);
      facet(c, 'M86 22L44 56L56 78Z', main);
      facet(c, 'M86 22L56 78L82 54Z', hi);
      facet(c, 'M44 56L56 78L44 72Z', shade);
      c.restore();
      break;
    }
    case 10: {
      // ori-rocket: folded coral spacecraft with flickering exhaust diamond
      const thrust = work ? Math.abs(beat) * 6 : think ? Math.abs(sway) * 3 : done ? 5 : 0;
      if (!off) {
        facet(c, `M42 74L58 74L50 ${88 + thrust}Z`, accent);
        facet(c, `M46 74L54 74L50 ${82 + thrust * 0.6}Z`, cream);
      }
      facet(c, 'M34 56L18 76L36 72Z', shade);
      facet(c, 'M66 56L82 76L64 72Z', shade);
      facet(c, 'M50 12L34 40L50 74Z', hi);
      facet(c, 'M50 12L66 40L50 74Z', main);
      facet(c, 'M34 40L36 74L50 74Z', main);
      facet(c, 'M66 40L64 74L50 74Z', shade);
      facet(c, 'M50 36L57 45L50 54L43 45Z', cream);
      break;
    }
    case 11: {
      // ori-peak: sage origami alpine twin peaks with rising sun diamond
      const sunY = off ? 52 : work ? 24 - Math.abs(beat) * 5 : think ? 26 + sway * 3 : done ? 20 : 28;
      facet(c, `M70 ${sunY - 9}L79 ${sunY}L70 ${sunY + 9}L61 ${sunY}Z`, accent);
      facet(c, 'M34 34L12 82L34 82Z', shade);
      facet(c, 'M34 34L54 82L34 82Z', main);
      facet(c, 'M56 22L24 82L56 82Z', hi);
      facet(c, 'M56 22L88 82L56 82Z', main);
      facet(c, 'M56 22L44 44L56 40Z', cream);
      facet(c, 'M56 22L68 44L56 40Z', creamShade);
      break;
    }
    case 12: {
      // ori-diamond: violet faceted gem with shimmer scale
      const pulse = work ? Math.abs(beat) * 0.08 : think ? sway * 0.04 : 0;
      c.save();
      c.translate(50, 50);
      c.scale(1 + pulse, 1 - pulse * 0.5);
      c.translate(-50, -50);
      facet(c, 'M30 22L70 22L50 42Z', hi);
      facet(c, 'M30 22L16 42L50 42Z', cream);
      facet(c, 'M70 22L84 42L50 42Z', main);
      facet(c, 'M16 42L50 42L50 82Z', main);
      facet(c, 'M84 42L50 42L50 82Z', shade);
      facet(c, 'M34 42L50 42L50 82Z', hi);
      c.restore();
      break;
    }
    case 13: {
      // ori-pinwheel: amber spinning folded pinwheel
      const spin = off
        ? 0.4
        : work
          ? phase * TAU
          : think
            ? sway * 0.9
            : done
              ? pop * 1.4
              : wait
                ? peek * 0.6
                : idleBreath * 0.1;
      c.save();
      c.translate(50, 50);
      c.rotate(spin);
      for (let i = 0; i < 4; i++) {
        c.save();
        c.rotate((i * Math.PI) / 2);
        facet(c, 'M0 0L0 -34L24 -18Z', i % 2 === 0 ? hi : cream);
        facet(c, 'M0 0L24 -18L14 0Z', i % 2 === 0 ? main : shade);
        c.restore();
      }
      facet(c, 'M0 -6L6 0L0 6L-6 0Z', ink);
      c.restore();
      break;
    }
    case 14: {
      // ori-crown: faceted amber origami crown
      const lift = work ? Math.abs(beat) * 3.5 : 0;
      facet(c, `M16 74L20 ${30 - lift}L40 54Z`, main);
      facet(c, `M84 74L80 ${30 - lift}L60 54Z`, shade);
      facet(c, `M28 74L50 ${20 - lift}L72 74Z`, hi);
      facet(c, 'M16 74L50 52L50 74Z', main);
      facet(c, 'M84 74L50 52L50 74Z', shade);
      facet(c, 'M16 74L84 74L80 82L20 82Z', shade);
      facet(c, 'M50 46L56 54L50 62L44 54Z', cream);
      break;
    }
    case 15: {
      // ori-star: rose faceted 4-point compass origami star
      const rot = off ? 0.35 : work ? phase * TAU * 0.5 : think ? sway * 0.45 : done ? pop * 0.5 : idleBreath * 0.08;
      c.save();
      c.translate(50, 50);
      c.rotate(rot);
      for (let i = 0; i < 4; i++) {
        c.save();
        c.rotate((i * Math.PI) / 2);
        facet(c, 'M0 0L0 -38L11 -11Z', hi);
        facet(c, 'M0 0L0 -38L-11 -11Z', i % 2 === 0 ? main : shade);
        c.restore();
      }
      facet(c, 'M0 -8L8 0L0 8L-8 0Z', cream);
      c.restore();
      break;
    }
  }

  c.restore();
}
