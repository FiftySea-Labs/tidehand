import { type AvatarPose, cos, mix, sin, TAU } from './pose';
import { studioPen } from './shapes';
import type { VectorPen } from './vector';

const SIGNAL_ACCENTS = [
  '#d85a42', // sig-core (coral)
  '#1d7c87', // sig-scope (teal)
  '#2e855a', // sig-radar (sage)
  '#d85a42', // sig-deck (coral)
  '#3b6ec2', // sig-lens (cobalt)
  '#c98324', // sig-relay (amber)
  '#6c53b8', // sig-cube (violet)
  '#55514b', // sig-dial (ink)
  '#c98324', // sig-tape (amber)
  '#1d7c87', // sig-wave (teal)
  '#2e855a', // sig-spectrum (sage)
  '#3b6ec2', // sig-gyro (cobalt)
  '#d85a42', // sig-metro (coral)
  '#ba436f', // sig-term (rose)
  '#6c53b8', // sig-sensor (violet)
  '#3b6ec2', // sig-chip (cobalt)
] as const;

function pulseOnce(still: boolean, age: number, duration: number, cycles = 1) {
  if (still || age >= duration || age < 0) return 0;
  return sin((age / duration) * Math.PI * cycles) * sin((age / duration) * Math.PI);
}

function chassis(c: VectorPen, x: number, y: number, w: number, h: number, r: number, fill: string, stroke: string) {
  c.beginPath();
  c.roundRect(x, y, w, h, r);
  c.fillStyle = fill;
  c.fill();
  c.strokeStyle = stroke;
  c.lineWidth = 2.4;
  c.stroke();
}

export function drawSignal(c: VectorPen, p: AvatarPose, slot: number) {
  const { state: s, t, age, hero, still, dark, effort, dx } = p;
  const { disk, rect, line, path } = studioPen(c);

  const base0 = SIGNAL_ACCENTS[slot] ?? p.color;
  const acc = dark ? mix(base0, '#ffffff', 0.25) : mix(base0, '#ffffff', 0.08);
  const bodyDark = dark ? '#323236' : '#2b2b2e';
  const rimDark = dark ? '#54545b' : '#1d1d20';
  const bodyLight = dark ? '#3a3936' : '#eae6df';
  const rimLight = dark ? '#595753' : '#cac4bc';
  const screen = '#16171a';
  const keyLight = '#eae6df';
  const knob = dark ? '#ddd9d1' : '#2c2b29';
  const warn = dark ? '#eab154' : '#d98a2b';
  const ok = dark ? '#58c48b' : '#329d67';
  const danger = dark ? '#eb6b5b' : '#d84b3a';

  const think = s === 'thinking';
  const work = s === 'working';
  const wait = s === 'waiting';
  const done = s === 'done';
  const err = s === 'error';
  const off = s === 'offline';

  const idleBreath = hero && s === 'idle' && !still ? sin((t * TAU) / 4.2) : 0;
  const sway = think && !still ? sin((t * TAU) / 3.0) * effort : 0;
  const beat = work && !still ? sin((t * TAU) / 0.84) * effort : 0;
  const phase = still ? 0.35 : (t / 1.6) % 1;
  const pop = done ? pulseOnce(still, age, 0.62, 1) : 0;
  const peek = wait ? pulseOnce(still, age, 0.64, 1) : 0;
  const shake = err ? pulseOnce(still, age, 0.44, 3) : 0;

  const statusLed = off ? '#5a5a60' : err ? danger : done ? ok : wait ? warn : acc;

  c.save();
  c.translate(
    50 + shake * 2.8,
    50 -
      pop * (hero ? 4.0 : 2.5) -
      peek * (hero ? 2.4 : 1.5) -
      idleBreath * 0.9 +
      (think ? sway * 1.4 : 0) +
      (off ? 2.2 : 0),
  );
  c.scale(1 + pop * 0.04, 1 + pop * 0.04 - (off ? 0.04 : 0));
  c.translate(-50, -50);

  switch (slot) {
    case 0: {
      // sig-core: matte dark hardware module with OLED LED eyes
      chassis(c, 12, 16, 76, 68, 16, bodyDark, rimDark);
      rect(22, 26, 56, 32, 7, screen);
      const sx = dx * 0.55;
      if (off) {
        line(32, 42, 42, 42, 2.5, '#585a62');
        line(58, 42, 68, 42, 2.5, '#585a62');
      } else if (err) {
        line(33, 37, 41, 45, 2.8, danger);
        line(41, 37, 33, 45, 2.8, danger);
        line(59, 37, 67, 45, 2.8, danger);
        line(67, 37, 59, 45, 2.8, danger);
      } else if (done) {
        path('M32 43L37 38L42 43', ok, 3.0);
        path('M58 43L63 38L68 43', ok, 3.0);
      } else {
        const h = work ? 5 + Math.abs(beat) * 5 : wait ? 14 : 12;
        const col = wait ? warn : keyLight;
        rect(33 + sx, 42 - h / 2, 7, h, 3.5, col);
        rect(60 + sx, 42 - h / 2, 7, h, 3.5, col);
      }
      disk(28, 71, 4.5, statusLed);
      disk(42, 71, 4, '#7a7976');
      rect(54, 67.5, 22, 7, 3.5, '#4c4b4e');
      const barW = off ? 4 : work ? 8 + phase * 14 : think ? 11 + sway * 5 : done ? 22 : 11 + idleBreath * 2;
      rect(54, 67.5, Math.max(4, barW), 7, 3.5, keyLight);
      break;
    }
    case 1: {
      // sig-scope: field oscilloscope with live waveform
      chassis(c, 12, 16, 76, 68, 16, bodyLight, rimLight);
      rect(20, 24, 60, 34, 7, screen);
      line(24, 41, 76, 41, 1.4, '#30363d');
      if (!off) {
        const amp = err ? 2 : work ? 11 : think ? 7 : wait ? 9 : done ? 6 : 5 + idleBreath * 2;
        const shift = work ? beat * 6 : think ? sway * 5 : 0;
        const col = err ? danger : done ? ok : wait ? warn : acc;
        path(
          `M24 41L33 41L${39 + shift * 0.3} ${41 - amp}L${47 + shift * 0.3} ${41 + amp}L${55 + shift * 0.3} ${41 - amp * 0.7}L63 ${41 + amp * 0.4}L76 41`,
          col,
          3.0,
        );
      }
      disk(31, 71, 6.5, knob);
      line(31, 71, 31 + 4 * cos(-0.8 + beat * 0.5), 71 + 4 * sin(-0.8 + beat * 0.5), 2.1, bodyLight);
      disk(50, 71, 6.5, knob);
      line(50, 71, 50 + 4 * cos(-1.5 + sway * 0.6), 71 + 4 * sin(-1.5 + sway * 0.6), 2.1, bodyLight);
      disk(70, 71, 3.5, statusLed);
      break;
    }
    case 2: {
      // sig-radar: circular precision radar bezel
      disk(50, 50, 39, bodyDark);
      disk(50, 50, 31, screen);
      c.beginPath();
      c.ellipse(50, 50, 21, 21);
      c.strokeStyle = '#2d4b3b';
      c.lineWidth = 1.6;
      c.stroke();
      c.beginPath();
      c.ellipse(50, 50, 11, 11);
      c.stroke();
      const ang = off
        ? 0
        : work
          ? phase * TAU
          : think
            ? -0.8 + sway * 1.1
            : done
              ? -Math.PI / 2
              : -0.6 + idleBreath * 0.15;
      if (!off) {
        const col = err ? danger : acc;
        line(50, 50, 50 + 27 * cos(ang), 50 + 27 * sin(ang), 2.6, col);
        disk(50 + 16 * cos(ang + 0.5), 50 + 16 * sin(ang + 0.5), 3.6, statusLed);
      }
      disk(50, 50, 3.6, acc);
      rect(48.5, 13, 3, 5, 1.5, '#8a8d93');
      rect(48.5, 82, 3, 5, 1.5, '#8a8d93');
      break;
    }
    case 3: {
      // sig-deck: pocket synthesizer tactile key grid
      chassis(c, 14, 14, 72, 72, 16, bodyLight, rimLight);
      disk(30, 30, 6.2, acc);
      disk(50, 30, 6.2, '#4a7dd1');
      disk(70, 30, 6.2, warn);
      const activeIdx = off
        ? -1
        : work
          ? Math.floor(phase * 6) % 6
          : think
            ? Math.floor((sway + 1) * 2.5) % 6
            : done
              ? 5
              : 0;
      for (let i = 0; i < 6; i++) {
        const x = 23 + (i % 3) * 20;
        const y = 45 + Math.floor(i / 3) * 19;
        const lit = i === activeIdx;
        rect(x, y, 14, 14, 4, lit ? statusLed : i % 2 === 0 ? knob : rimLight);
      }
      break;
    }
    case 4: {
      // sig-lens: optical camera lens with aperture iris
      chassis(c, 14, 14, 72, 72, 18, bodyDark, rimDark);
      disk(50, 50, 25, '#202226');
      disk(50, 50, 19, screen);
      const iris = off
        ? 6
        : work
          ? 10 + Math.abs(beat) * 4.5
          : think
            ? 11 + sway * 3
            : wait
              ? 14
              : 11 + idleBreath * 1.4;
      disk(50, 50, iris, err ? danger : acc);
      disk(50, 50, iris * 0.45, screen);
      if (!off) disk(50 + iris * 0.32, 50 - iris * 0.32, 2.5, keyLight);
      disk(74, 24, 3.5, statusLed);
      break;
    }
    case 5: {
      // sig-relay: dual-antenna hardware relay box
      line(34, 28, 34, 12, 3.2, knob);
      line(66, 28, 66, 12, 3.2, knob);
      disk(34, 12, 3.5, statusLed);
      disk(66, 12, 3.5, statusLed);
      chassis(c, 16, 28, 68, 56, 14, bodyLight, rimLight);
      rect(25, 38, 50, 16, 5, screen);
      for (let i = 0; i < 4; i++) {
        const lit =
          !off &&
          (work ? Math.floor(phase * 4) === i : think ? Math.floor((sway + 1) * 1.99) === i : done ? true : i < 2);
        disk(33 + i * 11.5, 46, 3.6, lit ? statusLed : '#35373d');
      }
      rect(26, 63, 48, 8, 4, knob);
      break;
    }
    case 6: {
      // sig-cube: precision compute monolith cube
      chassis(c, 16, 16, 68, 68, 16, bodyDark, rimDark);
      rect(28, 28, 44, 44, 10, screen);
      const rot = off ? 0 : work ? phase * TAU : think ? sway * 0.8 : idleBreath * 0.15;
      c.save();
      c.translate(50, 50);
      c.rotate(rot);
      rect(-12, -12, 24, 24, 5, err ? danger : acc);
      rect(-5, -5, 10, 10, 2.5, screen);
      c.restore();
      disk(24, 24, 2.5, statusLed);
      disk(76, 76, 2.5, statusLed);
      break;
    }
    case 7: {
      // sig-dial: minimalist industrial rotary dial
      disk(50, 50, 38, bodyLight);
      c.beginPath();
      c.ellipse(50, 50, 38, 38);
      c.strokeStyle = rimLight;
      c.lineWidth = 2.4;
      c.stroke();
      disk(50, 50, 24, bodyDark);
      const ang = off
        ? Math.PI
        : work
          ? phase * TAU
          : think
            ? -0.9 + sway * 1.1
            : done
              ? -Math.PI / 2
              : -1.0 + idleBreath * 0.12;
      line(50, 50, 50 + 16 * cos(ang), 50 + 16 * sin(ang), 3.6, statusLed);
      disk(50, 50, 4.5, keyLight);
      disk(50, 18, 3.2, statusLed);
      break;
    }
    case 8: {
      // sig-tape: compact reel-to-reel data cassette module
      chassis(c, 12, 22, 76, 56, 14, bodyDark, rimDark);
      rect(22, 32, 56, 26, 6, screen);
      const spin = off ? 0 : work ? phase * TAU : think ? sway * 1.4 : idleBreath * 0.2;
      for (const rx of [37, 63]) {
        c.save();
        c.translate(rx, 45);
        c.rotate(spin);
        disk(0, 0, 8.5, keyLight);
        disk(0, 0, 3.5, screen);
        line(-6, 0, 6, 0, 2.0, acc);
        c.restore();
      }
      rect(28, 65, 44, 6, 3, statusLed);
      break;
    }
    case 9: {
      // sig-wave: vertical audio / signal wave screen
      chassis(c, 14, 16, 72, 68, 16, bodyLight, rimLight);
      rect(22, 24, 56, 40, 8, screen);
      const heights = [10, 18, 26, 18, 10];
      for (let i = 0; i < 5; i++) {
        const mod = off
          ? 0.25
          : work
            ? 0.5 + 0.5 * Math.abs(sin(phase * TAU + i * 0.9))
            : think
              ? 0.65 + 0.25 * sin(sway * 2 + i)
              : 0.7 + idleBreath * 0.12;
        const h = Math.max(4, heights[i] * mod);
        rect(29 + i * 9.5, 44 - h / 2, 5.5, h, 2.75, err ? danger : done ? ok : acc);
      }
      disk(30, 74, 3.5, statusLed);
      rect(42, 71, 28, 6, 3, knob);
      break;
    }
    case 10: {
      // sig-spectrum: equalizer spectrum bar meter
      chassis(c, 14, 14, 72, 72, 16, bodyDark, rimDark);
      rect(22, 22, 56, 44, 7, screen);
      for (let i = 0; i < 4; i++) {
        const lvl = off
          ? 1
          : work
            ? 1 + Math.floor((0.5 + 0.5 * sin(phase * TAU + i * 1.3)) * 3.9)
            : think
              ? 2 + (i % 2)
              : done
                ? 4
                : 2;
        for (let r = 0; r < 4; r++) {
          const active = r < lvl;
          rect(27 + i * 12, 56 - r * 8.5, 9, 6, 2, active ? (r === 3 ? warn : statusLed) : '#2a2c32');
        }
      }
      rect(24, 72, 52, 5, 2.5, '#595960');
      break;
    }
    case 11: {
      // sig-gyro: precision digital gyroscope compass
      disk(50, 50, 38, bodyDark);
      disk(50, 50, 30, screen);
      const ang = off ? 0 : work ? phase * TAU : think ? sway * 1.1 : done ? 0 : idleBreath * 0.12;
      c.save();
      c.translate(50, 50);
      c.rotate(ang);
      c.beginPath();
      c.ellipse(0, 0, 22, 10);
      c.strokeStyle = acc;
      c.lineWidth = 2.6;
      c.stroke();
      c.beginPath();
      c.ellipse(0, 0, 10, 22);
      c.strokeStyle = keyLight;
      c.lineWidth = 2.2;
      c.stroke();
      disk(0, 0, 4.5, statusLed);
      c.restore();
      break;
    }
    case 12: {
      // sig-metro: minimalist precision metronome unit
      path('M28 84L38 18H62L72 84Z', bodyLight);
      path('M28 84L38 18H62L72 84Z', rimLight, 2.4);
      rect(44, 24, 12, 52, 4, screen);
      const swing = off ? 0 : work ? beat * 0.42 : think ? sway * 0.25 : err ? 0.35 : idleBreath * 0.08;
      c.save();
      c.translate(50, 74);
      c.rotate(swing);
      line(0, 0, 0, -48, 3.2, statusLed);
      rect(-6, -36, 12, 8, 3, bodyDark);
      c.restore();
      break;
    }
    case 13: {
      // sig-term: miniature command terminal unit
      chassis(c, 12, 18, 76, 64, 14, bodyDark, rimDark);
      rect(20, 26, 60, 38, 7, screen);
      path('M29 38L37 45L29 52', err ? danger : acc, 3.2);
      const blinkOn = off ? false : work ? Math.floor(phase * 4) % 2 === 0 : true;
      if (blinkOn) rect(43, 49, 14 + (work ? beat * 3 : 0), 4.5, 2, keyLight);
      disk(26, 72, 3.5, statusLed);
      disk(38, 72, 3.5, '#686870');
      break;
    }
    case 14: {
      // sig-sensor: twin ultrasonic sensor pod
      chassis(c, 12, 22, 76, 56, 18, bodyLight, rimLight);
      const pulse = off ? 0 : work ? Math.abs(beat) * 3 : think ? Math.abs(sway) * 2 : idleBreath * 1;
      for (const cx of [33, 67]) {
        disk(cx, 50, 15, bodyDark);
        disk(cx, 50, 10, screen);
        disk(cx, 50, 4.5 + pulse * 0.6, statusLed);
      }
      rect(47, 36, 6, 28, 3, knob);
      break;
    }
    case 15: {
      // sig-chip: silicon processor core with pins
      for (const pos of [30, 43, 57, 70]) {
        line(pos, 12, pos, 22, 3.0, knob);
        line(pos, 78, pos, 88, 3.0, knob);
        line(12, pos, 22, pos, 3.0, knob);
        line(78, pos, 88, pos, 3.0, knob);
      }
      chassis(c, 22, 22, 56, 56, 12, bodyDark, rimDark);
      rect(33, 33, 34, 34, 7, screen);
      const core = off ? 8 : work ? 13 + Math.abs(beat) * 4 : think ? 12 + sway * 2 : 12 + idleBreath * 1.2;
      rect(50 - core / 2, 50 - core / 2, core, core, 3.5, statusLed);
      break;
    }
  }

  c.restore();
}
