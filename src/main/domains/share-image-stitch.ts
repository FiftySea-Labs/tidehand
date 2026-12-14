/**
 * Pure tiling, BGRA bitmap stitching, and blank-frame validation helpers for
 * Desktop main-process conversation long-image PNG rendering.
 */

export const SHARE_OFFLINE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; object-src 'none'; base-uri 'none'; form-action 'none';";

export const DEFAULT_SHARE_TILE_LOGICAL_HEIGHT = 1200;

export interface ShareCaptureTile {
  y: number;
  height: number;
}

export interface BgraTile {
  bitmap: Buffer;
  width: number;
  height: number;
}

/**
 * Splits a logical stage height into contiguous vertical capture bands so tall
 * transcripts never exceed GPU texture or framebuffer limits during snapshot capture.
 */
export function planShareCaptureTiles(
  logicalHeight: number,
  maxTileHeight = DEFAULT_SHARE_TILE_LOGICAL_HEIGHT,
): ShareCaptureTile[] {
  const safeHeight = Math.max(1, Math.ceil(logicalHeight));
  const band = Math.max(120, Math.floor(maxTileHeight));
  const tiles: ShareCaptureTile[] = [];
  let y = 0;
  while (y < safeHeight) {
    const h = Math.min(band, safeHeight - y);
    tiles.push({ y, height: h });
    y += h;
  }
  return tiles;
}

/**
 * Vertically stitches one or more contiguous BGRA (4 bytes/pixel) Electron
 * `NativeImage.toBitmap()` slices into a single BGRA buffer of `(outWidth, outHeight)`.
 */
export function stitchBgraTiles(tiles: readonly BgraTile[]): {
  bitmap: Buffer;
  width: number;
  height: number;
} {
  const nonEmpty = tiles.filter((t) => t.width > 0 && t.height > 0 && t.bitmap.length >= t.width * t.height * 4);
  if (nonEmpty.length === 0) {
    throw new Error('SHARE_EMPTY_CAPTURE');
  }
  const width = nonEmpty[0]!.width;
  const totalHeight = nonEmpty.reduce((sum, t) => sum + t.height, 0);
  const out = Buffer.alloc(width * totalHeight * 4);
  const targetRowBytes = width * 4;

  let destRow = 0;
  for (const tile of nonEmpty) {
    const srcRowBytes = tile.width * 4;
    const copyBytes = Math.min(targetRowBytes, srcRowBytes);
    for (let row = 0; row < tile.height; row += 1) {
      const srcOffset = row * srcRowBytes;
      const dstOffset = (destRow + row) * targetRowBytes;
      tile.bitmap.copy(out, dstOffset, srcOffset, srcOffset + copyBytes);
    }
    destRow += tile.height;
  }

  return { bitmap: out, width, height: totalHeight };
}

/**
 * Samples a grid across a BGRA bitmap to detect blank/solid-fill capture failures
 * (for example, when a hidden renderer flushes before paint completes).
 */
export function hasVisibleBgraVariation(bitmap: Buffer, width: number, height: number): boolean {
  if (width <= 0 || height <= 0 || bitmap.length < width * height * 4) return false;
  const cols = Math.min(width, 24);
  const rows = Math.min(height, 24);
  let refR = -1;
  let refG = -1;
  let refB = -1;
  let refA = -1;

  for (let r = 0; r < rows; r += 1) {
    const py = Math.min(height - 1, Math.floor(((r + 0.5) * height) / rows));
    for (let c = 0; c < cols; c += 1) {
      const px = Math.min(width - 1, Math.floor(((c + 0.5) * width) / cols));
      const idx = (py * width + px) * 4;
      const b = bitmap[idx]!;
      const g = bitmap[idx + 1]!;
      const red = bitmap[idx + 2]!;
      const a = bitmap[idx + 3]!;
      if (refA < 0) {
        refR = red;
        refG = g;
        refB = b;
        refA = a;
      } else if (
        Math.abs(red - refR) > 3 ||
        Math.abs(g - refG) > 3 ||
        Math.abs(b - refB) > 3 ||
        Math.abs(a - refA) > 3
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Isolated-world script that defensively scrubs any non-data images, awaits embedded
 * image decoding and font readiness across two animation frames, and measures the
 * `#th-share-stage` root dimensions.
 */
export const SHARE_STAGE_MEASURE_SCRIPT = `(async function () {
  var stage = document.getElementById('th-share-stage') || document.body;
  if (!stage) throw new Error('stage-not-found');
  var imgs = Array.prototype.slice.call(stage.querySelectorAll('img'));
  for (var i = 0; i < imgs.length; i += 1) {
    var src = imgs[i].getAttribute('src') || '';
    if (src.indexOf('data:') !== 0) {
      imgs[i].replaceWith(document.createTextNode(imgs[i].getAttribute('alt') || ''));
    }
  }
  var docImgs = Array.prototype.slice.call(document.images || []);
  await Promise.all(docImgs.map(function (img) {
    var ready = img.complete
      ? Promise.resolve()
      : new Promise(function (resolve) {
          var done = function () { resolve(); };
          img.addEventListener('load', done, { once: true });
          img.addEventListener('error', done, { once: true });
          setTimeout(done, 2500);
        });
    return ready.then(function () {
      return img.decode ? img.decode().catch(function () {}) : undefined;
    });
  }));
  if (document.fonts && document.fonts.ready) {
    await Promise.race([
      Promise.resolve(document.fonts.ready).catch(function () {}),
      new Promise(function (r) { setTimeout(r, 2000); })
    ]);
  }
  await new Promise(function (r) {
    requestAnimationFrame(function () {
      requestAnimationFrame(function () { setTimeout(r, 30); });
    });
  });
  var rect = stage.getBoundingClientRect();
  return {
    width: Math.max(stage.scrollWidth || 0, Math.ceil(rect.width || 0), 320),
    height: Math.max(stage.scrollHeight || 0, Math.ceil(rect.height || 0), 120),
    background: stage.getAttribute('data-bg') || '#ffffff'
  };
})()`;
