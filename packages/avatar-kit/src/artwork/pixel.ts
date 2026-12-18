import type { VectorPen } from './vector';
import { type AvatarPose, mix } from './pose';

export function drawPixel(c: VectorPen, p: AvatarPose, n: number) {
  const { state: s, still, t, ink, cream, age, hero, blink, dark } = p;
  const work = s === 'working',
    wait = s === 'waiting',
    think = s === 'thinking',
    off = s === 'offline',
    joy = s === 'done',
    fail = s === 'error';
  const beat = still ? 0 : work ? Math.floor(t * 4) % 2 : think ? Math.floor(t * 1.2) % 2 : age < 0.55 ? 1 : 0;
  const tilt = think ? (beat ? 1 : -1) : work ? beat : 0;
  const a = p.color,
    b = mix(a, ink, 0.32),
    h = mix(a, cream, 0.42),
    w = cream,
    d = dark ? '#46435a' : '#39394e',
    o = '#df7631',
    y = '#f6b739';
  c.save();
  c.translate(0, hero && joy && beat ? -4 : 0);
  c.scale(5, 5);
  const box = (x: number, y: number, width: number, height: number, paint = a) => {
    c.fillStyle = paint;
    c.fillRect(x, y, width, height);
  };
  const face = (x: number, y0: number, gap: number, color = ink) => {
    const y = y0 - (think ? 1 : 0);
    for (let i = 0; i < 2; i++) {
      const u = x + gap * i + tilt;
      if (joy) {
        box(u, y, 2, 1, color);
        box(u - 1, y + 1, 1, 1, color);
        box(u + 2, y + 1, 1, 1, color);
      } else if (fail) {
        box(u, y + i, 1, 2, color);
        box(u + 1, y + 1 - i, 1, 2, color);
      } else if (off || blink > 0.52 || work) box(u, y + 1, 2, 1, color);
      else box(u, y, 2, wait ? 4 : 3, color);
    }
  };
  switch (n) {
    case 0:
      box(1, 10 - beat, 2, 4 + beat, b);
      box(3, 12, 5, 4);
      box(6, 7, 7, 10);
      box(7, 4, 11, 7);
      box(8, 3, 9, 1);
      box(6, 5, 2, 4);
      box(4, 8, 2, 2, b);
      box(4, 11, 2, 1, b);
      box(6, 16, 2, 2 - beat, b);
      box(11, 16, 2, 1 + beat, b);
      box(9, 11, 4, 5, h);
      box(12, 12 + beat, 3, 1);
      box(12, 8, 6, 2, h);
      box(17, 7, 1, 1, b);
      box(14, 10, 4, 1, ink);
      box(14, 10, 1, 1, w);
      box(16, 10, 1, 1, w);
      box(10 + tilt, 5, 2, off || work ? 1 : 2, ink);
      if (joy) box(11, 6, 1, 1, w);
      if (fail) box(9, 4, 4, 1, b);
      if (wait) box(13, 1, 1, 2, a);
      break;
    case 1:
      box(3, 7, 14, 9);
      box(4, 5, 12, 3);
      box(6, 3, 8, 2);
      box(5, 4, 10, 1);
      for (let j = 0; j < 3; j++) box(3 + j * 5, 15, 4, 2 + ((j + beat) % 2));
      box(1, 10 - beat, 3, 3);
      box(16, 10 - (wait ? 4 : beat), 3, 3);
      box(5, 6, 2, 1, h);
      box(6, 5, 3, 1, h);
      box(4, 12, 2, 1, '#fc9bb3');
      box(14, 12, 2, 1, '#fc9bb3');
      face(6, 8, 6, w);
      box(9, 12, 2, joy ? 2 : 1, b);
      break;
    case 2:
      box(1, 10 - beat, 4, 3);
      box(2, 11, 14, 5);
      box(4, 16, 10, 1, b);
      box(7, 5, 9, 7);
      box(8, 3, 7, 2);
      box(6, 6, 2, 6);
      box(8, 2, 2, 1);
      box(14, 8, 5, 2, o);
      box(15, 10, 3, 1 + beat, o);
      box(11 + tilt, 5, 2, off || work ? 1 : 2, ink);
      if (joy) box(12, 6, 1, 1, w);
      if (fail) box(10, 4, 3, 1, b);
      if (wait) box(11, 1, 1, 2, a);
      box(4, 11 - beat, 6, 3, b);
      box(3, 10 - beat, 6, 3, h);
      box(5, 13 - beat, 4, 1, h);
      break;
    case 3:
      box(4, 5, 12, 9, d);
      box(6, 3, 8, 2, d);
      box(3, 6, 14, 6, d);
      box(5, 12, 10, 4, d);
      box(5, 16, 3, 2, d);
      box(12, 16, 3, 2, d);
      box(3, 5, 14, 2);
      box(1, 4 - beat, 3, 2);
      box(1, 7 + beat, 3, 1);
      box(5, 7, 10, 4, '#fac58f');
      box(13, 12, 4, 2, a);
      box(15, 10 - beat, 3, 3, a);
      box(4, 13, 5, 1, a);
      box(10, 5, 2, 2, w);
      face(7, 8, 5);
      break;
    case 4:
      box(4, 3, 12, 14, b);
      box(3, 3, 14, 3);
      box(5, 6, 10, 7);
      box(6, 6, 8, 6, d);
      box(3, 13, 14, 2, a);
      box(5, 12, 10, 1, h);
      box(6, 4, 8, 1, w);
      box(5, 15, 10, 3, a);
      box(8, 15, 4, 2, d);
      box(5 + beat, 11, 1, 2, ink);
      box(4 + beat, 10, 2, 2, '#ef776e');
      box(12, 12, 2, 1, y);
      face(7, 8, 4, w);
      break;
    case 5:
      for (let k = 0; k < 2; k++) {
        box(2 + k * 11, 6 - beat, 5, 6, '#7ebcd3');
        box(2 + k * 12, 5 - beat, 4, 4, '#bde4eb');
      }
      box(5, 7, 10, 8);
      box(4, 9, 12, 4);
      box(7, 15, 6, 2);
      box(6, 13, 8, 2, d);
      box(9, 17, 2, 1, d);
      box(6, 5, 8, 4);
      box(7, 4, 1, 2, d);
      box(12, 4, 1, 2, d);
      box(6, 3, 2, 1, d);
      box(12, 3, 2, 1, d);
      face(6, 8, 6);
      box(9, 11, 2, 1, d);
      break;
    case 6:
      box(9, 1, 6, 3);
      box(14, 2 + beat, 3, 2);
      box(9, 4, 3, 2, b);
      box(4, 6, 12, 9, '#7b829b');
      box(6, 5, 8, 2, '#abb2c5');
      box(3, 8, 14, 5, '#abb2c5');
      box(5, 9, 10, 4, d);
      box(4, 13, 12, 2, '#a5aec3');
      box(6, 15, 8, 3);
      box(7, 14, 6, 1, '#696f85');
      face(6, 9, 6, w);
      box(3, 14 - beat, 3, 3, y);
      box(14, 14, 3, 3, y);
      break;
    case 7:
      box(9, 2 - beat, 2, 5, d);
      box(8, 2 - beat, 1, 2, d);
      box(11, 2 - beat, 1, 2, d);
      box(5, 6, 10, 10);
      box(4, 8, 12, 6);
      box(7, 15, 6, 2, b);
      box(6, 5, 8, 3);
      box(5, 7, 10, 5, d);
      box(9, 12, 2, 4, b);
      box(5, 13, 2, 1, h);
      box(13, 13, 2, 1, h);
      for (let j = 0; j < 2; j++) {
        box(2 + j * 14, 7 + beat, 2, 2, b);
        box(2 + j * 14, 12 - beat, 2, 2, b);
        box(4 + j * 10, 15 + beat, 2, 2, b);
      }
      face(6, 8, 6, w);
      break;
    case 8:
      box(2, 11, 16, 6);
      box(4, 8 - beat, 12, 7 + beat);
      box(6, 6 - beat, 8, 2);
      box(7, 7 - beat, 3, 1, h);
      box(3, 16, 14, 1, b);
      face(6, 10, 6);
      break;
    case 9:
      for (const x of [1, 14]) {
        box(x, 6 - beat, 5, 7, b);
        box(x + 1, 5 - beat, 3, 9, b);
      }
      box(5, 7, 10, 9);
      box(5, 4, 3, 3);
      box(12, 4, 3, 3);
      face(6, 8, 6, w);
      box(8, 13, 1, 2, w);
      box(11, 13, 1, 2, w);
      break;
    case 10:
      box(2, 8, 16, 8);
      for (const x of [3, 11]) {
        box(x, 4 - beat, 6, 7);
        box(x + 1, 5 - beat, 4, 5, w);
      }
      face(5, 6 - beat, 8);
      box(5, 13, 10, 3, h);
      box(8, 12, 4, 1, ink);
      break;
    case 11:
      box(2, 5 - beat, 16, 11 + beat, b);
      box(3, 4 - beat, 14, 4);
      box(2, 8 - beat, 16, 4 + beat, d);
      face(6, 8 - beat, 6, w);
      box(2, 12, 16, 1, h);
      box(9, 12, 2, 3, y);
      box(2, 16, 16, 1, d);
      break;
  }
  c.restore();
}
