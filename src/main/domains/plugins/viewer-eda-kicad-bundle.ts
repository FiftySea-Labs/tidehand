import { computeBundleSha256, type PluginBundleFile } from './viewer-3d-mesh-bundle';

const VIEWER_EDA_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>KiCad & Gerber Viewer</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #f6f4ef;
    --fg: #1d1c1a;
    --muted: #6c6963;
    --line: rgba(29, 28, 26, 0.14);
    --edge: #d97706;
    --fcu: #c94736;
    --bcu: #2d6cdf;
    --pad: #2f855a;
    --wire: #2d6cdf;
  }
  [data-theme="dark"] {
    --bg: #171615;
    --fg: #eceae4;
    --muted: #9b978e;
    --line: rgba(236, 234, 228, 0.14);
    --edge: #f59e0b;
    --fcu: #f06a56;
    --bcu: #60a5fa;
    --pad: #4ade80;
    --wire: #60a5fa;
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
    align-items: center;
  }
  button {
    border: 1px solid var(--line); background: var(--bg); color: var(--fg);
    border-radius: 999px; padding: 4px 10px; font-size: 11.5px; cursor: pointer;
  }
  button.active { border-color: var(--fcu); font-weight: 600; }
  #status {
    position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
    font-size: 13px; color: var(--muted); pointer-events: none;
  }
</style>
</head>
<body>
<div id="stage">
  <canvas id="c"></canvas>
  <div id="status">Waiting for EDA file…</div>
  <div id="hud">
    <button type="button" data-layer="edge" class="active">Edge</button>
    <button type="button" data-layer="fcu" class="active">F.Cu</button>
    <button type="button" data-layer="bcu" class="active">B.Cu</button>
    <button type="button" data-layer="items" class="active">Pads / Symbols</button>
    <button type="button" id="fitBtn">Fit</button>
  </div>
</div>
<script src="./viewer.js"></script>
</body>
</html>
`;

const VIEWER_EDA_JS = `(function () {
  'use strict';
  const canvas = document.getElementById('c');
  const ctx = canvas.getContext('2d');
  const statusEl = document.getElementById('status');
  const fitBtn = document.getElementById('fitBtn');
  const layerBtns = Array.from(document.querySelectorAll('button[data-layer]'));

  const visible = { edge: true, fcu: true, bcu: true, items: true };
  let segments = []; // { x1, y1, x2, y2, layer }
  let markers = [];  // { x, y, label, kind }
  let bounds = { minX: 0, maxX: 100, minY: 0, maxY: 100 };
  let zoom = 1;
  let panX = 0;
  let panY = 0;
  let dragging = false;
  let lastX = 0;
  let lastY = 0;

  function post(payload) {
    try { window.parent.postMessage(payload, '*'); } catch (_) {}
  }

  function extractSexprBlocks(text, headToken) {
    const blocks = [];
    const marker = '(' + headToken;
    let pos = 0;
    while ((pos = text.indexOf(marker, pos)) !== -1) {
      const nextCh = text[pos + marker.length];
      if (nextCh && !/\\s/.test(nextCh)) { pos += marker.length; continue; }
      let depth = 0, inStr = false, esc = false, end = pos;
      for (let i = pos; i < text.length && i - pos < 16384; i++) {
        const ch = text[i];
        if (inStr) {
          if (esc) esc = false;
          else if (ch === '\\\\') esc = true;
          else if (ch === '"') inStr = false;
        } else if (ch === '"') {
          inStr = true;
        } else if (ch === '(') {
          depth++;
        } else if (ch === ')') {
          depth--;
          if (depth === 0) { end = i + 1; break; }
        }
      }
      if (end > pos) {
        blocks.push(text.slice(pos, end));
        pos = end;
      } else {
        pos += marker.length;
      }
    }
    return blocks;
  }

  function parseKicadPcb(text) {
    const segs = [];
    const pts = [];
    for (const blk of extractSexprBlocks(text, 'segment')) {
      const st = /\\(start\\s+([-+0-9.]+)\\s+([-+0-9.]+)\\)/.exec(blk);
      const en = /\\(end\\s+([-+0-9.]+)\\s+([-+0-9.]+)\\)/.exec(blk);
      const ly = /\\(layer\\s+"([^"]+)"\\)/.exec(blk);
      if (st && en) {
        segs.push({ x1: +st[1], y1: +st[2], x2: +en[1], y2: +en[2], layer: ly && ly[1].includes('B.Cu') ? 'bcu' : 'fcu' });
      }
    }
    for (const blk of extractSexprBlocks(text, 'gr_line')) {
      const ly = /\\(layer\\s+"([^"]+)"\\)/.exec(blk);
      if (!ly || !ly[1].includes('Edge.Cuts')) continue;
      const st = /\\(start\\s+([-+0-9.]+)\\s+([-+0-9.]+)\\)/.exec(blk);
      const en = /\\(end\\s+([-+0-9.]+)\\s+([-+0-9.]+)\\)/.exec(blk);
      if (st && en) segs.push({ x1: +st[1], y1: +st[2], x2: +en[1], y2: +en[2], layer: 'edge' });
    }
    for (const blk of extractSexprBlocks(text, 'gr_rect')) {
      const ly = /\\(layer\\s+"([^"]+)"\\)/.exec(blk);
      if (!ly || !ly[1].includes('Edge.Cuts')) continue;
      const st = /\\(start\\s+([-+0-9.]+)\\s+([-+0-9.]+)\\)/.exec(blk);
      const en = /\\(end\\s+([-+0-9.]+)\\s+([-+0-9.]+)\\)/.exec(blk);
      if (st && en) {
        const x1 = +st[1], y1 = +st[2], x2 = +en[1], y2 = +en[2];
        segs.push({ x1, y1, x2, y2: y1, layer: 'edge' });
        segs.push({ x1: x2, y1, x2, y2, layer: 'edge' });
        segs.push({ x1: x2, y1: y2, x2: x1, y2, layer: 'edge' });
        segs.push({ x1, y1: y2, x2: x1, y2: y1, layer: 'edge' });
      }
    }
    for (const blk of extractSexprBlocks(text, 'footprint')) {
      const nm = /^\\(footprint\\s+"([^"]+)"/.exec(blk);
      const at = /\\(at\\s+([-+0-9.]+)\\s+([-+0-9.]+)/.exec(blk);
      if (nm && at) pts.push({ x: +at[1], y: +at[2], label: nm[1].split(':').pop() || nm[1], kind: 'fp' });
    }
    for (const blk of extractSexprBlocks(text, 'via')) {
      const at = /\\(at\\s+([-+0-9.]+)\\s+([-+0-9.]+)/.exec(blk);
      if (at) pts.push({ x: +at[1], y: +at[2], label: '', kind: 'via' });
    }
    return { segs, pts, summaryPrefix: 'PCB' };
  }

  function parseKicadSch(text) {
    const segs = [];
    const pts = [];
    for (const blk of extractSexprBlocks(text, 'wire')) {
      const xy = /\\(xy\\s+([-+0-9.]+)\\s+([-+0-9.]+)\\)\\s+\\(xy\\s+([-+0-9.]+)\\s+([-+0-9.]+)\\)/.exec(blk);
      if (xy) segs.push({ x1: +xy[1], y1: +xy[2], x2: +xy[3], y2: +xy[4], layer: 'bcu' });
    }
    for (const blk of extractSexprBlocks(text, 'symbol')) {
      const id = /\\(lib_id\\s+"([^"]+)"\\)/.exec(blk);
      const at = /\\(at\\s+([-+0-9.]+)\\s+([-+0-9.]+)/.exec(blk);
      if (id && at) pts.push({ x: +at[1], y: +at[2], label: id[1].split(':').pop() || id[1], kind: 'sym' });
    }
    for (const head of ['global_label', 'label']) {
      for (const blk of extractSexprBlocks(text, head)) {
        const nm = new RegExp('^\\\\(' + head + '\\\\s+"([^"]+)"').exec(blk);
        const at = /\\(at\\s+([-+0-9.]+)\\s+([-+0-9.]+)/.exec(blk);
        if (nm && at) pts.push({ x: +at[1], y: +at[2], label: nm[1], kind: 'lbl' });
      }
    }
    return { segs, pts, summaryPrefix: 'Schematic' };
  }

  function parseGerber(text) {
    const segs = [];
    const pts = [];
    const fsMatch = /%FS[LT][AI]X(\\d)(\\d)Y(\\d)(\\d)\\*%/i.exec(text);
    const decX = fsMatch ? Number(fsMatch[2]) : 6;
    const decY = fsMatch ? Number(fsMatch[4]) : 6;
    const scaleX = Math.pow(10, decX);
    const scaleY = Math.pow(10, decY);
    const unitScale = /%MOIN\\*%/i.test(text) ? 25.4 : 1;
    let curX = 0, curY = 0;
    const cmdRe = /(?:X([-+]?\\d+))?(?:Y([-+]?\\d+))?D0([123])\\*/g;
    let m;
    while ((m = cmdRe.exec(text)) !== null) {
      const nextX = m[1] !== undefined ? (Number(m[1]) / scaleX) * unitScale : curX;
      const nextY = m[2] !== undefined ? -(Number(m[2]) / scaleY) * unitScale : curY;
      const d = m[3];
      if (d === '1') segs.push({ x1: curX, y1: curY, x2: nextX, y2: nextY, layer: 'fcu' });
      else if (d === '3') pts.push({ x: nextX, y: nextY, label: '', kind: 'via' });
      curX = nextX;
      curY = nextY;
    }
    return { segs, pts, summaryPrefix: 'Gerber' };
  }

  function computeBounds(segs, pts) {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const s of segs) {
      minX = Math.min(minX, s.x1, s.x2); maxX = Math.max(maxX, s.x1, s.x2);
      minY = Math.min(minY, s.y1, s.y2); maxY = Math.max(maxY, s.y1, s.y2);
    }
    for (const p of pts) {
      minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
      minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
    }
    if (!Number.isFinite(minX)) return { minX: 0, maxX: 100, minY: 0, maxY: 100 };
    return { minX, maxX, minY, maxY };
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

  function render() {
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    ctx.clearRect(0, 0, w, h);
    if (!segments.length && !markers.length) return;
    const bw = Math.max(1, bounds.maxX - bounds.minX);
    const bh = Math.max(1, bounds.maxY - bounds.minY);
    const baseScale = Math.min((w - 60) / bw, (h - 70) / bh);
    const scale = baseScale * zoom;
    const cx = (bounds.minX + bounds.maxX) / 2;
    const cy = (bounds.minY + bounds.maxY) / 2;
    const tx = (x) => w / 2 + panX + (x - cx) * scale;
    const ty = (y) => h / 2 + panY + (y - cy) * scale;

    const styles = getComputedStyle(document.documentElement);
    const colors = {
      edge: styles.getPropertyValue('--edge').trim() || '#d97706',
      fcu: styles.getPropertyValue('--fcu').trim() || '#c94736',
      bcu: styles.getPropertyValue('--bcu').trim() || '#2d6cdf',
      pad: styles.getPropertyValue('--pad').trim() || '#2f855a',
      fg: styles.getPropertyValue('--fg').trim() || '#1d1c1a',
    };

    for (const s of segments) {
      if (!visible[s.layer]) continue;
      ctx.beginPath();
      ctx.moveTo(tx(s.x1), ty(s.y1));
      ctx.lineTo(tx(s.x2), ty(s.y2));
      ctx.strokeStyle = colors[s.layer] || colors.fcu;
      ctx.lineWidth = s.layer === 'edge' ? 2 : 1.4;
      ctx.stroke();
    }

    if (visible.items) {
      ctx.font = '10px -apple-system, BlinkMacSystemFont, sans-serif';
      for (const p of markers) {
        const x = tx(p.x), y = ty(p.y);
        ctx.beginPath();
        ctx.arc(x, y, p.kind === 'via' ? 2.5 : 4, 0, Math.PI * 2);
        ctx.fillStyle = p.kind === 'lbl' ? colors.bcu : colors.pad;
        ctx.fill();
        if (p.label) {
          ctx.fillStyle = colors.fg;
          ctx.fillText(p.label, x + 6, y + 3);
        }
      }
    }
  }

  async function loadFile(fileUrl, fileName) {
    statusEl.textContent = 'Loading ' + (fileName || 'EDA file') + '…';
    statusEl.style.display = 'flex';
    try {
      const resp = await fetch(fileUrl);
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const text = await resp.text();
      const lower = String(fileName || '').toLowerCase();
      const parsed = lower.endsWith('.kicad_sch')
        ? parseKicadSch(text)
        : lower.endsWith('.gbr')
          ? parseGerber(text)
          : parseKicadPcb(text);
      segments = parsed.segs;
      markers = parsed.pts;
      bounds = computeBounds(segments, markers);
      statusEl.style.display = segments.length || markers.length ? 'none' : 'flex';
      if (!segments.length && !markers.length) {
        statusEl.textContent = 'No drawable primitives found in ' + fileName;
      }
      const dx = +(bounds.maxX - bounds.minX).toFixed(1);
      const dy = +(bounds.maxY - bounds.minY).toFixed(1);
      post({
        type: 'viewer/metrics',
        summary: parsed.summaryPrefix + ' · ' + dx + ' × ' + dy + ' mm · ' + segments.length + ' traces · ' + markers.length + ' items',
      });
      render();
    } catch (err) {
      statusEl.textContent = err instanceof Error ? err.message : 'Failed to parse EDA file';
    }
  }

  canvas.addEventListener('pointerdown', (e) => {
    dragging = true; lastX = e.clientX; lastY = e.clientY;
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    panX += e.clientX - lastX;
    panY += e.clientY - lastY;
    lastX = e.clientX; lastY = e.clientY;
    render();
  });
  canvas.addEventListener('pointerup', () => { dragging = false; });
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    zoom = Math.max(0.2, Math.min(12, zoom * (e.deltaY > 0 ? 0.88 : 1.12)));
    render();
  }, { passive: false });

  layerBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const layer = btn.dataset.layer;
      if (!layer) return;
      visible[layer] = !visible[layer];
      btn.classList.toggle('active', visible[layer]);
      render();
    });
  });
  fitBtn.addEventListener('click', () => { zoom = 1; panX = 0; panY = 0; render(); });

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
      if (typeof msg.fileUrl === 'string') void loadFile(msg.fileUrl, msg.fileName);
    }
  });

  window.addEventListener('resize', resize);
  resize();
  post({ type: 'viewer/ready', capabilities: ['pan', 'zoom', 'layers', 'metrics'] });
})();
`;

export const VIEWER_EDA_KICAD_BUNDLE_FILES: readonly PluginBundleFile[] = Object.freeze([
  { relPath: 'index.html', content: VIEWER_EDA_HTML },
  { relPath: 'viewer.js', content: VIEWER_EDA_JS },
]);

export const VIEWER_EDA_KICAD_PACKAGE_SHA256 = computeBundleSha256(VIEWER_EDA_KICAD_BUNDLE_FILES);
export const VIEWER_EDA_KICAD_ESTIMATED_BYTES = VIEWER_EDA_KICAD_BUNDLE_FILES.reduce(
  (sum, file) => sum + Buffer.byteLength(file.content, 'utf8'),
  0,
);
