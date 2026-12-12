import type { VectorPen } from './vector';

export function studioPen(c: VectorPen) {
  const oval = (x: number, y: number, rx: number, ry: number, col: string, angle = 0) => {
    c.fillStyle = col;
    c.beginPath();
    c.ellipse(x, y, rx, ry, angle);
    c.fill();
  };
  const disk = (x: number, y: number, r: number, col: string) => oval(x, y, r, r, col);
  const rect = (x: number, y: number, w: number, h: number, r: number, col: string) => {
    c.beginPath();
    c.roundRect(x, y, w, h, r);
    c.fillStyle = col;
    c.fill();
  };
  const path = (d: string, col: string, weight = 0) => {
    const a = d;
    if (weight) {
      c.lineWidth = weight;
      c.strokeStyle = col;
      c.stroke(a);
    } else {
      c.fillStyle = col;
      c.fill(a);
    }
  };
  const local = (x: number, y: number, angle: number, fn: () => void) => {
    c.save();
    c.translate(x, y);
    c.rotate(angle);
    fn();
    c.restore();
  };
  const line = (x: number, y: number, bx: number, by: number, w: number, col: string) => {
    c.beginPath();
    c.moveTo(x, y);
    c.lineTo(bx, by);
    c.strokeStyle = col;
    c.lineWidth = w;
    c.stroke();
  };
  return { oval, disk, rect, path, local, line };
}
