/**
 * Zero-egress PDF page rasterizer for Vision Table Extraction (`docs_inspect_pdf({ renderPages })`).
 *
 * Strategy:
 * 1. Serve cached PNGs from host `dataRoot/projects/<projectId>/parsed/<sha256>/renders/p<N>.png`
 *    when available (never writes into the user's project directory);
 * 2. Primary (Desktop): serialize through TideHand's zero-egress offscreen Electron
 *    `BrowserWindow` (`loadElectronRuntime` + `runSerializedOffscreen`) loading locally
 *    bundled `pdfjs-dist` to rasterize requested pages at 150–180 DPI (longest edge <= 2048px);
 * 3. Fallback (Headless server): invoke local `pdftoppm -png -r <dpi> -f N -l N -singlefile`;
 * 4. Graceful degradation: if neither Electron nor `pdftoppm` is present, return a clear
 *    capability hint instructing the caller to fall back to per-page text extraction.
 */

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HostError } from '../../shared/host';
import { EphemeralSessionPool, type EphemeralSessionLike } from '../browser/ephemeral-session-pool';
import { loadElectronRuntime, runSerializedOffscreen } from './html-offscreen-renderer';
import { MAX_PDF_DEEP_READ_BYTES } from './pdf-extract';
import { projectPdfRenderCachePath } from './projects/pdf-sidecar';

const pdfRenderSessionPools = new WeakMap<object, EphemeralSessionPool<Electron.Session>>();

function getPdfRenderSessionPool(
  electronSession: typeof import('electron').session,
): EphemeralSessionPool<Electron.Session> {
  let pool = pdfRenderSessionPools.get(electronSession);
  if (!pool) {
    pool = new EphemeralSessionPool<Electron.Session>({ prefix: 'temp:th-pdf-render', maxIdle: 2 });
    pdfRenderSessionPools.set(electronSession, pool);
  }
  return pool;
}

export const MAX_PDF_RENDER_PAGES_PER_CALL = 4;
export const DEFAULT_PDF_RENDER_DPI = 180;
export const MIN_PDF_RENDER_DPI = 120;
export const MAX_PDF_RENDER_DPI = 200;
export const MAX_PDF_RENDER_EDGE_PX = 2048;
const PDF_RENDER_TIMEOUT_MS = 25_000;

export interface RenderedPdfPageImage {
  page: number;
  pngBuffer: Buffer;
  width: number;
  height: number;
  dpi: number;
  engine: 'cache' | 'electron-pdfjs' | 'pdftoppm';
  cachePath?: string;
}

export interface RenderPdfPagesOptions {
  dpi?: number;
  maxEdgePx?: number;
  timeoutMs?: number;
  dataRoot?: string;
  projectId?: string;
  signal?: AbortSignal;
  /** Testing seam: disable `pdftoppm` probe. */
  disablePdftoppm?: boolean;
  /** Testing seam: override Electron runtime loader. */
  loadElectronRuntime?: () => typeof import('electron') | null;
}

export interface RenderPdfPagesResult {
  sha256: string;
  pages: RenderedPdfPageImage[];
  unavailableReason?: string;
}

function readPngDimensions(buf: Buffer): { width: number; height: number } | null {
  // PNG signature: 89 50 4E 47 0D 0A 1A 0A, IHDR width at offset 16, height at offset 20.
  if (buf.length < 24) return null;
  if (
    buf[0] !== 0x89 ||
    buf[1] !== 0x50 ||
    buf[2] !== 0x4e ||
    buf[3] !== 0x47 ||
    buf[4] !== 0x0d ||
    buf[5] !== 0x0a ||
    buf[6] !== 0x1a ||
    buf[7] !== 0x0a
  ) {
    return null;
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

function writePngCacheAtomic(targetPath: string, pngBuffer: Buffer): void {
  try {
    mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
    const tmp = `${targetPath}.${randomUUID()}.tmp`;
    writeFileSync(tmp, pngBuffer, { mode: 0o600 });
    renameSync(tmp, targetPath);
  } catch {
    // Non-fatal cache write failure.
  }
}

function resolveLocalPdfjsBundlePaths(): {
  pkgDir: string;
  pdfMjsPath: string;
  workerMjsPath: string;
} | null {
  try {
    const anchor =
      typeof __filename === 'string' && __filename
        ? __filename
        : pathToFileURL(process.argv[1] || `${process.cwd()}/index.js`).href;
    const req = createRequire(anchor);
    const pdfMjsPath = req.resolve('pdfjs-dist/build/pdf.min.mjs');
    const workerMjsPath = req.resolve('pdfjs-dist/build/pdf.worker.min.mjs');
    const pkgDir = dirname(dirname(pdfMjsPath));
    return { pkgDir, pdfMjsPath, workerMjsPath };
  } catch {
    return null;
  }
}

async function renderPagesWithElectron(
  pdfBytes: Buffer,
  pagesToRender: readonly number[],
  options: {
    dpi: number;
    maxEdgePx: number;
    timeoutMs: number;
    signal?: AbortSignal;
    loadElectronRuntime?: () => typeof import('electron') | null;
  },
): Promise<Array<{ page: number; pngBuffer: Buffer; width: number; height: number }> | null> {
  const electron = (options.loadElectronRuntime ?? loadElectronRuntime)();
  if (!electron) return null;
  const pdfjsPaths = resolveLocalPdfjsBundlePaths();
  if (!pdfjsPaths) return null;

  return runSerializedOffscreen(async () => {
    if (options.signal?.aborted) throw new HostError('EXECUTION_CANCELLED');

    const tempDir = mkdtempSync(join(tmpdir(), 'th-pdf-render-'));
    const entryPath = join(tempDir, 'render.html');
    const pdfPath = join(tempDir, 'source.pdf');
    writeFileSync(pdfPath, pdfBytes, { mode: 0o600 });

    const pdfUrl = pathToFileURL(pdfPath).href;
    const pdfMjsUrl = pathToFileURL(pdfjsPaths.pdfMjsPath).href;
    const workerMjsUrl = pathToFileURL(pdfjsPaths.workerMjsPath).href;
    const cmapsDir = join(pdfjsPaths.pkgDir, 'cmaps');
    const fontsDir = join(pdfjsPaths.pkgDir, 'standard_fonts');
    const cMapUrl = existsSync(cmapsDir) ? `${pathToFileURL(cmapsDir).href.replace(/\/?$/, '/')}` : '';
    const standardFontDataUrl = existsSync(fontsDir) ? `${pathToFileURL(fontsDir).href.replace(/\/?$/, '/')}` : '';
    const allowedDirPrefix = pathToFileURL(tempDir).href.replace(/\/?$/, '/');
    const allowedPdfjsPrefix = pathToFileURL(pdfjsPaths.pkgDir).href.replace(/\/?$/, '/');

    const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' file: blob:; worker-src file: blob:; connect-src file: blob: data:; img-src data: blob:; style-src 'unsafe-inline';" />
</head>
<body>
<canvas id="c"></canvas>
<script type="module">
import * as pdfjsLib from ${JSON.stringify(pdfMjsUrl)};
pdfjsLib.GlobalWorkerOptions.workerSrc = ${JSON.stringify(workerMjsUrl)};
window.__renderPdfPages = async (pages, dpi, maxEdge) => {
  const resp = await fetch(${JSON.stringify(pdfUrl)});
  const data = new Uint8Array(await resp.arrayBuffer());
  const task = pdfjsLib.getDocument({
    data,
    isEvalSupported: false,
    useSystemFonts: true,
    verbosity: 0,
    ...( ${JSON.stringify(cMapUrl)} ? { cMapUrl: ${JSON.stringify(cMapUrl)}, cMapPacked: true } : {} ),
    ...( ${JSON.stringify(standardFontDataUrl)} ? { standardFontDataUrl: ${JSON.stringify(standardFontDataUrl)} } : {} ),
  });
  const doc = await task.promise;
  const results = [];
  const canvas = document.getElementById('c');
  const ctx = canvas.getContext('2d', { alpha: false });
  try {
    for (const p of pages) {
      if (p < 1 || p > doc.numPages) continue;
      const page = await doc.getPage(p);
      const baseVp = page.getViewport({ scale: 1 });
      const targetScale = dpi / 72;
      const longest = Math.max(baseVp.width, baseVp.height) * targetScale;
      const clampedScale = longest > maxEdge ? targetScale * (maxEdge / longest) : targetScale;
      const vp = page.getViewport({ scale: Math.max(0.25, clampedScale) });
      canvas.width = Math.max(1, Math.round(vp.width));
      canvas.height = Math.max(1, Math.round(vp.height));
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      page.cleanup?.();
      const dataUrl = canvas.toDataURL('image/png');
      results.push({ page: p, width: canvas.width, height: canvas.height, dataUrl });
    }
  } finally {
    await doc.cleanup?.();
    await task.destroy?.();
  }
  return results;
};
window.__pdfRendererReady = true;
</script>
</body>
</html>`;
    writeFileSync(entryPath, html, 'utf8');
    const entryFileUrl = pathToFileURL(entryPath).href;

    const sessionPool = getPdfRenderSessionPool(electron.session);
    const leased = sessionPool.acquire({
      fromPartition: (name, opts) => electron.session.fromPartition(name, opts) as unknown as EphemeralSessionLike,
    });
    const partition = leased.partition;
    const ses = leased.session;
    ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
    ses.setPermissionCheckHandler(() => false);
    ses.webRequest.onBeforeRequest((details, callback) => {
      const url = details.url;
      const allowed =
        url === entryFileUrl ||
        url.startsWith(allowedDirPrefix) ||
        url.startsWith(allowedPdfjsPrefix) ||
        url.startsWith('data:') ||
        url.startsWith('blob:') ||
        url.startsWith('about:');
      callback({ cancel: !allowed });
    });

    const win = new electron.BrowserWindow({
      width: 1024,
      height: 1280,
      show: false,
      skipTaskbar: true,
      paintWhenInitiallyHidden: true,
      webPreferences: {
        partition,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: false, // Required strictly for file:// ES module & worker loads locked to local pdfjsPkgDir/tempDir by onBeforeRequest above.
        allowRunningInsecureContent: false,
        navigateOnDragDrop: false,
        backgroundThrottling: false,
      },
    });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const renderPromise = (async () => {
        await win.loadURL(entryFileUrl);
        // Wait briefly for module script initialization.
        for (let i = 0; i < 60; i += 1) {
          const ready = (await win.webContents.executeJavaScript('Boolean(window.__pdfRendererReady)')) as boolean;
          if (ready) break;
          await new Promise((r) => setTimeout(r, 50));
        }
        const raw = (await win.webContents.executeJavaScript(
          `window.__renderPdfPages(${JSON.stringify([...pagesToRender])}, ${options.dpi}, ${options.maxEdgePx})`,
        )) as Array<{ page: number; width: number; height: number; dataUrl: string }>;
        return raw.map((item) => {
          const base64 = item.dataUrl.replace(/^data:image\/png;base64,/, '');
          return {
            page: item.page,
            width: item.width,
            height: item.height,
            pngBuffer: Buffer.from(base64, 'base64'),
          };
        });
      })();

      return await Promise.race([
        renderPromise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new HostError('TOOL_TIMEOUT', { message: `PDF render timed out after ${options.timeoutMs}ms.` }));
          }, options.timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      let wc: Electron.WebContents | undefined;
      try {
        if (!win.isDestroyed()) wc = win.webContents;
      } catch {
        // Ignore webContents access failures on already-destroyed windows.
      }
      try {
        ses.webRequest.onBeforeRequest(null);
      } catch {
        // Ignore cleanup errors.
      }
      try {
        if (!win.isDestroyed()) win.destroy();
      } catch {
        // Ignore cleanup errors.
      }
      try {
        void sessionPool
          .release(ses, {
            closingPages: wc ? [wc] : [],
            getAllWebContents:
              typeof electron.webContents?.getAllWebContents === 'function'
                ? () => electron.webContents.getAllWebContents()
                : undefined,
          })
          .catch(() => {});
      } catch {
        // Ignore cleanup errors.
      }
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors.
      }
    }
  });
}

function runPdftoppmSinglePage(
  filePath: string,
  page: number,
  dpi: number,
  maxEdgePx: number,
  timeoutMs: number,
): Promise<{ pngBuffer: Buffer; width: number; height: number } | null> {
  const bins = ['pdftoppm', '/opt/homebrew/bin/pdftoppm', '/usr/local/bin/pdftoppm'];
  const tempDir = mkdtempSync(join(tmpdir(), 'th-pdftoppm-'));
  const outPrefix = join(tempDir, `p${page}`);

  const attempt = (idx: number): Promise<{ pngBuffer: Buffer; width: number; height: number } | null> => {
    if (idx >= bins.length) return Promise.resolve(null);
    return new Promise((resolveAttempt) => {
      execFile(
        bins[idx]!,
        [
          '-png',
          '-r',
          String(dpi),
          '-scale-to',
          String(maxEdgePx),
          '-f',
          String(page),
          '-l',
          String(page),
          '-singlefile',
          filePath,
          outPrefix,
        ],
        { timeout: timeoutMs },
        (err) => {
          if (!err && existsSync(`${outPrefix}.png`)) {
            try {
              const pngBuffer = readFileSync(`${outPrefix}.png`);
              const dims = readPngDimensions(pngBuffer);
              if (dims) {
                resolveAttempt({ pngBuffer, width: dims.width, height: dims.height });
                return;
              }
            } catch {
              // Fall through.
            }
          }
          void attempt(idx + 1).then(resolveAttempt);
        },
      );
    });
  };

  return attempt(0).finally(() => {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  });
}

/**
 * Renders up to 4 requested 1-indexed PDF pages to bounded PNG buffers (`<= 2048px`
 * longest edge, 150–180 DPI), caching rendered PNGs strictly under host `dataRoot`.
 */
export async function renderPdfPagesToPng(
  filePath: string,
  pages: readonly number[],
  options: RenderPdfPagesOptions = {},
): Promise<RenderPdfPagesResult> {
  let info: ReturnType<typeof statSync>;
  try {
    info = statSync(filePath);
  } catch {
    throw new HostError('RESOURCE_UNREADABLE');
  }
  if (!info.isFile()) throw new HostError('RESOURCE_UNREADABLE');
  if (info.size > MAX_PDF_DEEP_READ_BYTES) {
    throw new HostError('FILE_TOO_LARGE', { maxBytes: MAX_PDF_DEEP_READ_BYTES });
  }
  const pdfBytes = readFileSync(filePath);
  if (!pdfBytes.subarray(0, 8).toString('latin1').startsWith('%PDF-')) {
    throw new HostError('INVALID_PDF_FILE');
  }
  const sha256 = createHash('sha256').update(pdfBytes).digest('hex');

  const uniquePages = [...new Set(pages.map((p) => Math.floor(p)).filter((p) => Number.isFinite(p) && p >= 1))].slice(
    0,
    MAX_PDF_RENDER_PAGES_PER_CALL,
  );
  if (uniquePages.length === 0) {
    return { sha256, pages: [] };
  }

  const dpi = Math.max(MIN_PDF_RENDER_DPI, Math.min(options.dpi ?? DEFAULT_PDF_RENDER_DPI, MAX_PDF_RENDER_DPI));
  const maxEdgePx = Math.max(512, Math.min(options.maxEdgePx ?? MAX_PDF_RENDER_EDGE_PX, MAX_PDF_RENDER_EDGE_PX));
  const timeoutMs = Math.max(2_000, Math.min(options.timeoutMs ?? PDF_RENDER_TIMEOUT_MS, 60_000));

  const resultsByPage = new Map<number, RenderedPdfPageImage>();
  const missingPages: number[] = [];

  for (const page of uniquePages) {
    const cachePath =
      options.dataRoot && options.projectId
        ? projectPdfRenderCachePath(options.dataRoot, options.projectId, sha256, page)
        : undefined;
    if (cachePath && existsSync(cachePath)) {
      try {
        const cachedBytes = readFileSync(cachePath);
        const dims = readPngDimensions(cachedBytes);
        if (dims) {
          resultsByPage.set(page, {
            page,
            pngBuffer: cachedBytes,
            width: dims.width,
            height: dims.height,
            dpi,
            engine: 'cache',
            cachePath,
          });
          continue;
        }
      } catch {
        // Re-render on unreadable cache entry.
      }
    }
    missingPages.push(page);
  }

  let unavailableReason: string | undefined;

  if (missingPages.length > 0) {
    let renderedElectron: Array<{ page: number; pngBuffer: Buffer; width: number; height: number }> | null = null;
    try {
      renderedElectron = await renderPagesWithElectron(pdfBytes, missingPages, {
        dpi,
        maxEdgePx,
        timeoutMs,
        signal: options.signal,
        loadElectronRuntime: options.loadElectronRuntime,
      });
    } catch (err) {
      if (err instanceof HostError && (err.code === 'EXECUTION_CANCELLED' || err.code === 'TOOL_TIMEOUT')) {
        throw err;
      }
      renderedElectron = null;
    }

    if (renderedElectron && renderedElectron.length > 0) {
      for (const item of renderedElectron) {
        const cachePath =
          options.dataRoot && options.projectId
            ? projectPdfRenderCachePath(options.dataRoot, options.projectId, sha256, item.page)
            : undefined;
        if (cachePath) writePngCacheAtomic(cachePath, item.pngBuffer);
        resultsByPage.set(item.page, {
          page: item.page,
          pngBuffer: item.pngBuffer,
          width: item.width,
          height: item.height,
          dpi,
          engine: 'electron-pdfjs',
          ...(cachePath ? { cachePath } : {}),
        });
      }
    } else if (!options.disablePdftoppm && process.env.TIDEHAND_DISABLE_PDFTOPPM !== '1') {
      let anyPdftoppm = false;
      for (const page of missingPages) {
        if (options.signal?.aborted) throw new HostError('EXECUTION_CANCELLED');
        const rendered = await runPdftoppmSinglePage(filePath, page, dpi, maxEdgePx, timeoutMs);
        if (rendered) {
          anyPdftoppm = true;
          const cachePath =
            options.dataRoot && options.projectId
              ? projectPdfRenderCachePath(options.dataRoot, options.projectId, sha256, page)
              : undefined;
          if (cachePath) writePngCacheAtomic(cachePath, rendered.pngBuffer);
          resultsByPage.set(page, {
            page,
            pngBuffer: rendered.pngBuffer,
            width: rendered.width,
            height: rendered.height,
            dpi,
            engine: 'pdftoppm',
            ...(cachePath ? { cachePath } : {}),
          });
        }
      }
      if (!anyPdftoppm) {
        unavailableReason =
          'PDF page image rasterization is unavailable on this host (requires TideHand Desktop or local `pdftoppm`). Fall back to per-page text extraction via `docs_inspect_pdf` without `renderPages`.';
      }
    } else {
      unavailableReason =
        'PDF page image rasterization is unavailable on this host (requires TideHand Desktop or local `pdftoppm`). Fall back to per-page text extraction via `docs_inspect_pdf` without `renderPages`.';
    }
  }

  const ordered = uniquePages
    .map((p) => resultsByPage.get(p))
    .filter((item): item is RenderedPdfPageImage => Boolean(item));

  return {
    sha256,
    pages: ordered,
    ...(unavailableReason ? { unavailableReason } : {}),
  };
}
