import { createHash } from 'node:crypto';

export interface PluginBundleFile {
  readonly relPath: string;
  readonly content: string;
}

const VIEWER_3D_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>3D Mesh Viewer</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #f6f4ef;
    --fg: #1d1c1a;
    --muted: #6c6963;
    --line: rgba(29, 28, 26, 0.12);
    --mesh: #c96442;
    --wire: rgba(29, 28, 26, 0.28);
  }
  [data-theme="dark"] {
    --bg: #171615;
    --fg: #eceae4;
    --muted: #9b978e;
    --line: rgba(236, 234, 228, 0.14);
    --mesh: #e07a57;
    --wire: rgba(236, 234, 228, 0.3);
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden;
    background: var(--bg); color: var(--fg);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  }
  #stage { position: relative; width: 100%; height: 100%; }
  canvas { display: block; width: 100%; height: 100%; cursor: grab; touch-action: none; }
  canvas:active { cursor: grabbing; }
  #hud {
    position: absolute; left: 12px; bottom: 12px; display: flex; gap: 6px; flex-wrap: wrap;
    align-items: center; pointer-events: auto;
  }
  button {
    border: 1px solid var(--line); background: var(--bg); color: var(--fg);
    border-radius: 999px; padding: 4px 10px; font-size: 11.5px; cursor: pointer;
  }
  button.active { border-color: var(--mesh); }
  #status {
    position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
    font-size: 13px; color: var(--muted); pointer-events: none;
  }
</style>
</head>
<body>
<div id="stage">
  <canvas id="c"></canvas>
  <div id="status">Waiting for 3D mesh…</div>
  <div id="hud">
    <button type="button" data-view="iso" class="active">Iso</button>
    <button type="button" data-view="top">Top</button>
    <button type="button" data-view="front">Front</button>
    <button type="button" data-view="right">Right</button>
    <button type="button" id="wireBtn">Wireframe</button>
    <button type="button" id="resetBtn">Reset</button>
  </div>
</div>
<script src="./viewer.js"></script>
</body>
</html>
`;

const VIEWER_3D_JS = `(function () {
  'use strict';
  const canvas = document.getElementById('c');
  const ctx = canvas.getContext('2d');
  const statusEl = document.getElementById('status');
  const wireBtn = document.getElementById('wireBtn');
  const resetBtn = document.getElementById('resetBtn');
  const viewBtns = Array.from(document.querySelectorAll('button[data-view]'));

  let triangles = [];
  let bbox = { minX: 0, maxX: 0, minY: 0, maxY: 0, minZ: 0, maxZ: 0, cx: 0, cy: 0, cz: 0, radius: 1 };
  let yaw = 0.68;
  let pitch = 0.48;
  let zoom = 1.0;
  let panX = 0;
  let panY = 0;
  let wireframe = false;
  let dragging = false;
  let lastX = 0;
  let lastY = 0;

  function post(payload) {
    try { window.parent.postMessage(payload, '*'); } catch (_) {}
  }

  function parseBinaryStl(buf) {
    if (buf.byteLength < 84) return null;
    const view = new DataView(buf);
    const count = view.getUint32(80, true);
    if (count === 0 || 84 + count * 50 !== buf.byteLength) return null;
    const maxRenderTris = Math.min(count, 60000);
    const stride = count > maxRenderTris ? Math.ceil(count / maxRenderTris) : 1;
    const tris = [];
    for (let i = 0; i < count; i += stride) {
      const off = 84 + i * 50;
      const v1 = [view.getFloat32(off + 12, true), view.getFloat32(off + 16, true), view.getFloat32(off + 20, true)];
      const v2 = [view.getFloat32(off + 24, true), view.getFloat32(off + 28, true), view.getFloat32(off + 32, true)];
      const v3 = [view.getFloat32(off + 36, true), view.getFloat32(off + 40, true), view.getFloat32(off + 44, true)];
      tris.push([v1, v2, v3]);
    }
    return { tris, totalCount: count };
  }

  function parseAsciiStl(text) {
    const re = /vertex\\s+([-+0-9.eE]+)\\s+([-+0-9.eE]+)\\s+([-+0-9.eE]+)/g;
    const verts = [];
    let m;
    while ((m = re.exec(text)) !== null) {
      verts.push([Number(m[1]), Number(m[2]), Number(m[3])]);
    }
    const tris = [];
    for (let i = 0; i + 2 < verts.length; i += 3) {
      tris.push([verts[i], verts[i + 1], verts[i + 2]]);
    }
    return { tris, totalCount: tris.length };
  }

  function parseObj(text) {
    const verts = [];
    const tris = [];
    const lines = text.split(/\\r?\\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('v ')) {
        const p = trimmed.split(/\\s+/);
        if (p.length >= 4) verts.push([Number(p[1]), Number(p[2]), Number(p[3])]);
      } else if (trimmed.startsWith('f ')) {
        const parts = trimmed.split(/\\s+/).slice(1).map((tok) => {
          const idx = Number(tok.split('/')[0]);
          return idx < 0 ? verts.length + idx : idx - 1;
        });
        for (let i = 1; i + 1 < parts.length; i++) {
          const a = verts[parts[0]];
          const b = verts[parts[i]];
          const c = verts[parts[i + 1]];
          if (a && b && c) tris.push([a, b, c]);
        }
      }
    }
    return { tris, totalCount: tris.length };
  }

  function computeBounds(tris) {
    let minX = Infinity, maxX = -Infinity;
    let minY = Infinity, maxY = -Infinity;
    let minZ = Infinity, maxZ = -Infinity;
    for (const tri of tris) {
      for (const v of tri) {
        if (v[0] < minX) minX = v[0];
        if (v[0] > maxX) maxX = v[0];
        if (v[1] < minY) minY = v[1];
        if (v[1] > maxY) maxY = v[1];
        if (v[2] < minZ) minZ = v[2];
        if (v[2] > maxZ) maxZ = v[2];
      }
    }
    if (!Number.isFinite(minX)) {
      return { minX: 0, maxX: 0, minY: 0, maxY: 0, minZ: 0, maxZ: 0, cx: 0, cy: 0, cz: 0, radius: 1 };
    }
    const dx = maxX - minX;
    const dy = maxY - minY;
    const dz = maxZ - minZ;
    return {
      minX, maxX, minY, maxY, minZ, maxZ,
      cx: (minX + maxX) / 2,
      cy: (minY + maxY) / 2,
      cz: (minZ + maxZ) / 2,
      radius: Math.max(0.001, Math.hypot(dx, dy, dz) / 2),
    };
  }

  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, canvas.clientWidth);
    const h = Math.max(1, canvas.clientHeight);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    render();
  }

  function projectPoint(v, cosY, sinY, cosP, sinP, scale, halfW, halfH) {
    const x0 = v[0] - bbox.cx;
    const y0 = v[1] - bbox.cy;
    const z0 = v[2] - bbox.cz;
    // Rotate around Z (yaw) then X (pitch) for CAD Z-up ergonomics.
    const x1 = x0 * cosY - y0 * sinY;
    const y1 = x0 * sinY + y0 * cosY;
    const y2 = y1 * cosP - z0 * sinP;
    const z2 = y1 * sinP + z0 * cosP;
    return [halfW + panX + x1 * scale, halfH + panY - z2 * scale, y2];
  }

  function render() {
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    ctx.clearRect(0, 0, w, h);
    if (!triangles.length) return;
    const cosY = Math.cos(yaw), sinY = Math.sin(yaw);
    const cosP = Math.cos(pitch), sinP = Math.sin(pitch);
    const scale = (Math.min(w, h) * 0.38 * zoom) / bbox.radius;
    const halfW = w / 2;
    const halfH = h / 2;

    const styles = getComputedStyle(document.documentElement);
    const wireColor = styles.getPropertyValue('--wire').trim() || 'rgba(0,0,0,0.28)';
    const isDark = document.documentElement.dataset.theme === 'dark';

    const drawList = [];
    for (let i = 0; i < triangles.length; i++) {
      const tri = triangles[i];
      const p0 = projectPoint(tri[0], cosY, sinY, cosP, sinP, scale, halfW, halfH);
      const p1 = projectPoint(tri[1], cosY, sinY, cosP, sinP, scale, halfW, halfH);
      const p2 = projectPoint(tri[2], cosY, sinY, cosP, sinP, scale, halfW, halfH);
      const depth = (p0[2] + p1[2] + p2[2]) / 3;
      const ux = p1[0] - p0[0], uy = p1[1] - p0[1];
      const vx = p2[0] - p0[0], vy = p2[1] - p0[1];
      const crossZ = ux * vy - uy * vx;
      drawList.push({ p0, p1, p2, depth, crossZ });
    }
    drawList.sort((a, b) => a.depth - b.depth);

    for (let i = 0; i < drawList.length; i++) {
      const item = drawList[i];
      ctx.beginPath();
      ctx.moveTo(item.p0[0], item.p0[1]);
      ctx.lineTo(item.p1[0], item.p1[1]);
      ctx.lineTo(item.p2[0], item.p2[1]);
      ctx.closePath();
      if (!wireframe) {
        const shade = Math.max(0.35, Math.min(1, 0.58 + (item.crossZ > 0 ? 0.25 : -0.18)));
        const r = Math.round((isDark ? 224 : 201) * shade);
        const g = Math.round((isDark ? 122 : 100) * shade);
        const b = Math.round((isDark ? 87 : 66) * shade);
        ctx.fillStyle = 'rgb(' + r + ',' + g + ',' + b + ')';
        ctx.fill();
      }
      ctx.strokeStyle = wireColor;
      ctx.lineWidth = wireframe ? 0.85 : 0.4;
      ctx.stroke();
    }
  }

  async function loadMesh(fileUrl, fileName) {
    statusEl.textContent = 'Loading ' + (fileName || 'mesh') + '…';
    statusEl.style.display = 'flex';
    try {
      const resp = await fetch(fileUrl);
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const buf = await resp.arrayBuffer();
      const lower = String(fileName || '').toLowerCase();
      let parsed;
      if (lower.endsWith('.obj')) {
        parsed = parseObj(new TextDecoder().decode(buf));
      } else {
        parsed = parseBinaryStl(buf) || parseAsciiStl(new TextDecoder().decode(buf));
      }
      if (!parsed || !parsed.tris.length) {
        throw new Error('Unsupported or empty 3D mesh');
      }
      triangles = parsed.tris;
      bbox = computeBounds(triangles);
      statusEl.style.display = 'none';
      const dx = +(bbox.maxX - bbox.minX).toFixed(2);
      const dy = +(bbox.maxY - bbox.minY).toFixed(2);
      const dz = +(bbox.maxZ - bbox.minZ).toFixed(2);
      post({
        type: 'viewer/metrics',
        summary: dx + ' × ' + dy + ' × ' + dz + ' mm · ' + parsed.totalCount + ' tris',
        dimensionsMm: [dx, dy, dz],
        triangles: parsed.totalCount,
      });
      render();
    } catch (err) {
      statusEl.textContent = err instanceof Error ? err.message : 'Failed to parse 3D mesh';
    }
  }

  canvas.addEventListener('pointerdown', (e) => {
    dragging = true; lastX = e.clientX; lastY = e.clientY;
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    lastX = e.clientX; lastY = e.clientY;
    if (e.shiftKey) { panX += dx; panY += dy; }
    else { yaw += dx * 0.01; pitch = Math.max(-1.55, Math.min(1.55, pitch + dy * 0.01)); }
    render();
  });
  canvas.addEventListener('pointerup', () => { dragging = false; });
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    zoom = Math.max(0.25, Math.min(6, zoom * (e.deltaY > 0 ? 0.9 : 1.1)));
    render();
  }, { passive: false });

  viewBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      viewBtns.forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      const v = btn.dataset.view;
      if (v === 'top') { yaw = 0; pitch = 1.54; }
      else if (v === 'front') { yaw = 0; pitch = 0; }
      else if (v === 'right') { yaw = Math.PI / 2; pitch = 0; }
      else { yaw = 0.68; pitch = 0.48; }
      render();
    });
  });
  wireBtn.addEventListener('click', () => {
    wireframe = !wireframe;
    wireBtn.classList.toggle('active', wireframe);
    render();
  });
  resetBtn.addEventListener('click', () => {
    yaw = 0.68; pitch = 0.48; zoom = 1; panX = 0; panY = 0;
    render();
  });

  window.addEventListener('message', (event) => {
    if (event.source !== window.parent) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'viewer/theme-changed' && (msg.colorScheme === 'light' || msg.colorScheme === 'dark')) {
      document.documentElement.dataset.theme = msg.colorScheme;
      render();
    } else if (msg.type === 'viewer/init') {
      if (msg.colorScheme === 'light' || msg.colorScheme === 'dark') {
        document.documentElement.dataset.theme = msg.colorScheme;
      }
      if (typeof msg.fileUrl === 'string') {
        void loadMesh(msg.fileUrl, msg.fileName);
      }
    }
  });

  window.addEventListener('resize', resize);
  resize();
  post({ type: 'viewer/ready', capabilities: ['orbit', 'wireframe', 'orthographic', 'metrics'] });
})();
`;

export const VIEWER_3D_MESH_BUNDLE_FILES: readonly PluginBundleFile[] = Object.freeze([
  { relPath: 'index.html', content: VIEWER_3D_HTML },
  { relPath: 'viewer.js', content: VIEWER_3D_JS },
]);

export function computeBundleSha256(files: readonly PluginBundleFile[]): string {
  const hash = createHash('sha256');
  const sorted = [...files].sort((a, b) => a.relPath.localeCompare(b.relPath));
  for (const file of sorted) {
    hash.update(file.relPath);
    hash.update('\0');
    hash.update(file.content);
    hash.update('\0');
  }
  return hash.digest('hex');
}

export const VIEWER_3D_MESH_PACKAGE_SHA256 = computeBundleSha256(VIEWER_3D_MESH_BUNDLE_FILES);
export const VIEWER_3D_MESH_ESTIMATED_BYTES = VIEWER_3D_MESH_BUNDLE_FILES.reduce(
  (sum, file) => sum + Buffer.byteLength(file.content, 'utf8'),
  0,
);
