const MAX_MERMAID_PNG_CANVAS_EDGE = 8_192;
const MAX_MERMAID_PNG_CANVAS_PIXELS = 32_000_000;

/**
 * Removes orphan error containers left in `document.body` by Mermaid v10/v11
 * (which inserts `#d${renderId}`) after a failed `mermaid.render(renderId, ...)`.
 */
export function cleanupOrphanMermaidErrorNode(renderId: string): void {
  if (typeof document === 'undefined') return;
  try {
    document.getElementById(`d${renderId}`)?.remove();
    document.getElementById(`d-${renderId}`)?.remove();
    document.getElementById(renderId)?.remove();
  } catch {
    // Best-effort DOM cleanup for failed Mermaid render nodes.
  }
}

/**
 * Computes safe PNG rasterization dimensions and scale factor, clamping both edge
 * length (<= 8192 px) and total pixel area (<= 32M px) to avoid browser canvas OOM.
 */
export function computeClampedMermaidPngCanvas(
  width: number,
  height: number,
  pad = 24,
  desiredScale = 2,
): { canvasWidth: number; canvasHeight: number; scale: number } {
  const safeW = Number.isFinite(width) && width > 0 ? width : 800;
  const safeH = Number.isFinite(height) && height > 0 ? height : 480;
  const rawW = safeW + pad * 2;
  const rawH = safeH + pad * 2;
  const edgeBoundScale = Math.min(MAX_MERMAID_PNG_CANVAS_EDGE / rawW, MAX_MERMAID_PNG_CANVAS_EDGE / rawH);
  const pixelBoundScale = Math.sqrt(MAX_MERMAID_PNG_CANVAS_PIXELS / (rawW * rawH));
  const scale = Math.max(0.05, Math.min(desiredScale, edgeBoundScale, pixelBoundScale));
  const canvasWidth = Math.max(1, Math.min(MAX_MERMAID_PNG_CANVAS_EDGE, Math.floor(rawW * scale)));
  const canvasHeight = Math.max(1, Math.min(MAX_MERMAID_PNG_CANVAS_EDGE, Math.floor(rawH * scale)));
  return { canvasWidth, canvasHeight, scale };
}

export async function rasterizeMermaidSvgToPngBlob(svgMarkup: string, backgroundColor: string): Promise<Blob | null> {
  if (typeof document === 'undefined' || typeof Image === 'undefined') return null;
  const parser = new DOMParser();
  const doc = parser.parseFromString(svgMarkup, 'image/svg+xml');
  const svgEl = doc.documentElement;
  if (!svgEl || svgEl.tagName.toLowerCase() !== 'svg') return null;

  let width = Number.parseFloat(svgEl.getAttribute('width') ?? '');
  let height = Number.parseFloat(svgEl.getAttribute('height') ?? '');
  const viewBox = svgEl
    .getAttribute('viewBox')
    ?.trim()
    .split(/[\s,]+/)
    .map(Number);
  if ((!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) && viewBox?.length === 4) {
    width = viewBox[2] ?? 800;
    height = viewBox[3] ?? 480;
  }
  if (!Number.isFinite(width) || width <= 0) width = 800;
  if (!Number.isFinite(height) || height <= 0) height = 480;

  const pad = 24;
  const { canvasWidth, canvasHeight, scale } = computeClampedMermaidPngCanvas(width, height, pad, 2);
  const canvas = document.createElement('canvas');
  canvas.width = canvasWidth;
  canvas.height = canvasHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  const encoded = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgMarkup)}`;
  const img = await new Promise<HTMLImageElement>((resolveImg, rejectImg) => {
    const el = new Image();
    el.onload = () => resolveImg(el);
    el.onerror = () => rejectImg(new Error('SVG_RASTERIZE_FAILED'));
    el.src = encoded;
  });

  ctx.scale(scale, scale);
  ctx.fillStyle = backgroundColor;
  ctx.fillRect(0, 0, width + pad * 2, height + pad * 2);
  ctx.drawImage(img, pad, pad, width, height);

  return new Promise<Blob | null>((resolveBlob) => {
    canvas.toBlob((blob) => resolveBlob(blob), 'image/png');
  });
}
