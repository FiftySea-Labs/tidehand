/** A compact vector display list. All coordinates use a 100-unit square artboard. */
export interface AvatarPath {
  readonly d: string;
  readonly transform: string;
}

export interface AvatarLayer extends AvatarPath {
  readonly fill: string;
  readonly stroke: string;
  readonly strokeWidth: number;
  readonly opacity: number;
  /** Clip coordinates are relative to the artboard, independent of the layer transform. */
  readonly clip?: AvatarPath;
}

type Matrix = readonly [number, number, number, number, number, number];
interface Brush {
  fillStyle: string;
  strokeStyle: string;
  lineWidth: number;
  globalAlpha: number;
  matrix: Matrix;
  clip?: AvatarPath;
}

function rounded(x: number) {
  return Math.round(x * 10000) / 10000;
}

const tau = Math.PI * 2;

/** Author paths using local coordinates, then emit flattened layers for both SVG renderers. */
export class VectorPen {
  readonly layers: AvatarLayer[] = [];
  private readonly stack: Brush[] = [];
  private matrix: Matrix = [1, 0, 0, 1, 0, 0];
  private clipPath?: AvatarPath;
  private path = '';
  fillStyle = 'none';
  strokeStyle = 'none';
  globalAlpha = 1;
  lineWidth = 1;

  save() {
    const { fillStyle, strokeStyle, globalAlpha, lineWidth, matrix } = this;
    this.stack.push({ fillStyle, strokeStyle, globalAlpha, lineWidth, matrix, clip: this.clipPath });
  }

  restore() {
    const state = this.stack.pop();
    if (!state) throw new Error('Unbalanced avatar transforms');
    this.fillStyle = state.fillStyle;
    this.strokeStyle = state.strokeStyle;
    this.globalAlpha = state.globalAlpha;
    this.lineWidth = state.lineWidth;
    this.matrix = state.matrix;
    this.clipPath = state.clip;
  }

  transform(a: number, b: number, c: number, d: number, e: number, f: number) {
    const [u, v, w, x, y, z] = this.matrix;
    this.matrix = [u * a + w * b, v * a + x * b, u * c + w * d, v * c + x * d, u * e + w * f + y, v * e + x * f + z];
  }
  translate(x: number, y: number) {
    this.transform(1, 0, 0, 1, x, y);
  }
  scale(x: number, y: number) {
    this.transform(x, 0, 0, y, 0, 0);
  }
  rotate(angle: number) {
    const s = Math.sin(angle),
      c = Math.cos(angle);
    this.transform(c, s, -s, c, 0, 0);
  }
  beginPath() {
    this.path = '';
  }
  closePath() {
    this.path += 'Z';
  }
  moveTo(x: number, y: number) {
    this.path += `M${rounded(x)} ${rounded(y)}`;
  }
  lineTo(x: number, y: number) {
    this.path += `L${rounded(x)} ${rounded(y)}`;
  }
  quadraticCurveTo(a: number, b: number, x: number, y: number) {
    this.path += `Q${rounded(a)} ${rounded(b)} ${rounded(x)} ${rounded(y)}`;
  }
  bezierCurveTo(a: number, b: number, c: number, d: number, x: number, y: number) {
    this.path += `C${[a, b, c, d, x, y].map(rounded).join(' ')}`;
  }
  roundRect(x: number, y: number, w: number, h: number, radius: number | [number, number, number, number]) {
    const corners = typeof radius === 'number' ? [radius, radius, radius, radius] : radius;
    const [a, b, c, d] = corners;
    const scale = Math.min(1, w / (a + b), h / (b + c), w / (c + d), h / (d + a));
    const [tl, tr, br, bl] = corners.map((v) => rounded(v * scale));
    const bend = (r: number, dx: number, dy: number) => (r ? `a${r} ${r} 0 0 1 ${dx} ${dy}` : '');
    this.moveTo(x + tl, y);
    this.path += `h${rounded(w - tl - tr)}${bend(tr, tr, tr)}v${rounded(h - tr - br)}${bend(br, -br, br)}h${rounded(br + bl - w)}${bend(bl, -bl, -bl)}v${rounded(tl + bl - h)}${bend(tl, tl, -tl)}Z`;
  }
  fillRect(x: number, y: number, w: number, h: number) {
    this.fill(`M${x} ${y}h${w}v${h}h${-w}Z`);
  }
  ellipse(x: number, y: number, rx: number, ry: number, angle = 0) {
    const dx = rx * Math.cos(angle),
      dy = rx * Math.sin(angle);
    const arc = `A${rounded(rx)} ${rounded(ry)} ${rounded((angle * 360) / tau)} 0 1 `;
    this.moveTo(x + dx, y + dy);
    this.path += `${arc}${rounded(x - dx)} ${rounded(y - dy)}${arc}${rounded(x + dx)} ${rounded(y + dy)}Z`;
  }
  arc(x: number, y: number, r: number, start: number, end: number) {
    if (end - start >= tau) return this.ellipse(x, y, r, r);
    this.moveTo(x + r * Math.cos(start), y + r * Math.sin(start));
    this.path += `A${rounded(r)} ${rounded(r)} 0 ${end - start > Math.PI ? 1 : 0} 1 ${rounded(x + r * Math.cos(end))} ${rounded(y + r * Math.sin(end))}`;
  }
  private snapshot(d: string): AvatarPath {
    return { d, transform: `matrix(${this.matrix.map(rounded).join(' ')})` };
  }
  clip(d = this.path) {
    this.clipPath = this.snapshot(d);
  }
  fill(d = this.path) {
    this.emit(d, this.fillStyle, 'none', 0);
  }
  stroke(d = this.path) {
    this.emit(d, 'none', this.strokeStyle, this.lineWidth);
  }
  private emit(d: string, fill: string, stroke: string, strokeWidth: number) {
    this.layers.push({
      ...this.snapshot(d),
      fill,
      stroke,
      strokeWidth,
      opacity: this.globalAlpha,
      clip: this.clipPath,
    });
  }
}
