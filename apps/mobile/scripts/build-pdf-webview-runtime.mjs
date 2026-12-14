#!/usr/bin/env node
/**
 * Builds the bundled zero-egress PDF.js WebView runtime (`assets/webview-runtimes/pdf.cgz`)
 * from the locally installed `pdfjs-dist` legacy build.
 *
 * The output is a gzipped JSON payload `{ js: string, css: string }` that Metro bundles as
 * a static `.cgz` asset and `pdfRuntimeAsset.ts` inflates once into memory via `fflate`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mobileRoot = path.resolve(__dirname, '..');
const legacyBuildDir = path.join(mobileRoot, 'node_modules', 'pdfjs-dist', 'legacy', 'build');
const outFile = path.join(mobileRoot, 'assets', 'webview-runtimes', 'pdf.cgz');

function readLegacyFile(fileName) {
  const fullPath = path.join(legacyBuildDir, fileName);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`Missing pdfjs-dist legacy artifact: ${fullPath}`);
  }
  return fs.readFileSync(fullPath, 'utf8');
}

/**
 * Converts a pdfjs-dist legacy ESM bundle (which already publishes `globalThis.pdfjsWorker`
 * or `globalThis.pdfjsLib`) into a classic-script-safe IIFE that works inside strict-CSP
 * inline `<script>` tags on both Android WebView and iOS WKWebView.
 */
function toClassicIife(esmSource, label) {
  const exportIdx = esmSource.lastIndexOf('export{');
  if (exportIdx === -1) {
    throw new Error(`Expected trailing ESM export block in ${label}`);
  }
  const stripped = esmSource.slice(0, exportIdx);
  const withoutImportMeta = stripped.replaceAll('import.meta.url', '""');
  const scriptSafe = withoutImportMeta.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--');
  return `(function(){"use strict";${scriptSafe}\n})();`;
}

const VIEWER_CSS = [
  '*{box-sizing:border-box;-webkit-tap-highlight-color:transparent;}',
  'html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:var(--bg);color:var(--fg);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;}',
  '#viewport{position:relative;width:100%;height:100%;overflow:auto;-webkit-overflow-scrolling:touch;touch-action:pan-x pan-y;}',
  '#pages{display:flex;flex-direction:column;align-items:center;gap:12px;padding:12px 10px 80px;transform-origin:0 0;}',
  '.pdf-page{position:relative;background:#fff;border-radius:6px;box-shadow:0 1px 4px rgba(0,0,0,0.16);overflow:hidden;flex:none;}',
  '.pdf-page canvas{display:block;width:100%;height:100%;}',
  '.pdf-page-num{position:absolute;right:8px;bottom:6px;padding:2px 6px;border-radius:999px;font-size:10px;line-height:14px;background:rgba(0,0,0,0.45);color:#fff;font-variant-numeric:tabular-nums;pointer-events:none;}',
  '.pdf-page.search-hit{outline:2px solid var(--accent);outline-offset:2px;}',
  '#empty-msg{padding:36px 20px;text-align:center;font-size:14px;color:var(--muted);}',
].join('\n');

function build() {
  const workerRaw = readLegacyFile('pdf.worker.min.mjs');
  const pdfRaw = readLegacyFile('pdf.min.mjs');

  const workerIife = toClassicIife(workerRaw, 'pdf.worker.min.mjs');
  const pdfIife = toClassicIife(pdfRaw, 'pdf.min.mjs');

  const js = `${workerIife}\n${pdfIife}`;
  const payload = JSON.stringify({ js, css: VIEWER_CSS });
  const compressed = zlib.gzipSync(Buffer.from(payload, 'utf8'), { level: 9 });

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, compressed);

  const kb = (compressed.byteLength / 1024).toFixed(1);
  console.log(
    `Built ${path.relative(mobileRoot, outFile)} (${kb} KiB gzipped from ${(payload.length / 1024).toFixed(1)} KiB)`,
  );
}

build();
