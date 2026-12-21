#!/usr/bin/env node
/**
 * Builds the bundled zero-egress PDF.js WebView runtime (`assets/webview-runtimes/pdf.cgz`)
 * and CJK CMap archive (`assets/webview-runtimes/pdf-cmaps.cgz`) from the locally installed
 * `pdfjs-dist` package.
 *
 * - `pdf.cgz`: gzipped JSON `{ js: string, css: string }` inflated once per session by `pdfRuntimeAsset.ts`.
 * - `pdf-cmaps.cgz`: gzipped JSON `{ version: string, license: string, entries: Record<string, string> }`
 *   containing Base64-encoded `.bcmap` binaries served lazily on demand over the WebView bridge so
 *   non-embedded CJK PDFs render cleanly under strict zero-egress CSP without bloating Hermes startup.
 *
 * Pass `--check` to verify committed `.cgz` artifacts match the installed `pdfjs-dist` without modifying disk.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mobileRoot = path.resolve(__dirname, '..');
const pdfjsRoot = path.join(mobileRoot, 'node_modules', 'pdfjs-dist');
const legacyBuildDir = path.join(pdfjsRoot, 'legacy', 'build');
const cmapsDir = path.join(pdfjsRoot, 'cmaps');
const outFile = path.join(mobileRoot, 'assets', 'webview-runtimes', 'pdf.cgz');
const cmapsOutFile = path.join(mobileRoot, 'assets', 'webview-runtimes', 'pdf-cmaps.cgz');
const checkOnly = process.argv.includes('--check');

function readLegacyFile(fileName) {
  const fullPath = path.join(legacyBuildDir, fileName);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`Missing pdfjs-dist legacy artifact: ${fullPath}`);
  }
  return fs.readFileSync(fullPath, 'utf8');
}

function readPdfjsVersion() {
  const pkgPath = path.join(pdfjsRoot, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    throw new Error(`Missing pdfjs-dist package.json: ${pkgPath}`);
  }
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  return typeof pkg.version === 'string' ? pkg.version : 'unknown';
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

function buildRuntimePayload() {
  const workerRaw = readLegacyFile('pdf.worker.min.mjs');
  const pdfRaw = readLegacyFile('pdf.min.mjs');
  const workerIife = toClassicIife(workerRaw, 'pdf.worker.min.mjs');
  const pdfIife = toClassicIife(pdfRaw, 'pdf.min.mjs');
  return JSON.stringify({ js: `${workerIife}\n${pdfIife}`, css: VIEWER_CSS });
}

function buildCMapPayload() {
  if (!fs.existsSync(cmapsDir)) {
    throw new Error(`Missing pdfjs-dist cmaps directory: ${cmapsDir}`);
  }
  const licensePath = path.join(cmapsDir, 'LICENSE');
  const license = fs.existsSync(licensePath)
    ? fs.readFileSync(licensePath, 'utf8').trim()
    : 'Adobe CMap Resources (BSD-3-Clause, bundled from pdfjs-dist)';
  const files = fs
    .readdirSync(cmapsDir)
    .filter((name) => name.endsWith('.bcmap'))
    .sort((a, b) => a.localeCompare(b));
  if (files.length === 0) {
    throw new Error(`No .bcmap files found in ${cmapsDir}`);
  }
  const entries = {};
  for (const fileName of files) {
    entries[fileName] = fs.readFileSync(path.join(cmapsDir, fileName)).toString('base64');
  }
  return {
    count: files.length,
    payload: JSON.stringify({
      version: readPdfjsVersion(),
      license,
      entries,
    }),
  };
}

function writeOrCheckGzip(targetFile, jsonPayload, label) {
  const compressed = zlib.gzipSync(Buffer.from(jsonPayload, 'utf8'), { level: 9 });
  if (checkOnly) {
    if (!fs.existsSync(targetFile)) {
      throw new Error(`Missing bundled artifact: ${path.relative(mobileRoot, targetFile)}`);
    }
    const existingPayload = zlib.gunzipSync(fs.readFileSync(targetFile)).toString('utf8');
    if (existingPayload !== jsonPayload) {
      throw new Error(
        `Out-of-date artifact: ${path.relative(mobileRoot, targetFile)} (${label}). Run node apps/mobile/scripts/build-pdf-webview-runtime.mjs to regenerate.`,
      );
    }
    console.log(`Verified ${path.relative(mobileRoot, targetFile)} (${(compressed.byteLength / 1024).toFixed(1)} KiB)`);
    return;
  }
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  fs.writeFileSync(targetFile, compressed);
  console.log(
    `Built ${path.relative(mobileRoot, targetFile)} (${(compressed.byteLength / 1024).toFixed(1)} KiB gzipped from ${(jsonPayload.length / 1024).toFixed(1)} KiB; ${label})`,
  );
}

function build() {
  const runtimePayload = buildRuntimePayload();
  writeOrCheckGzip(outFile, runtimePayload, 'pdf.js runtime');

  const { count, payload: cmapPayload } = buildCMapPayload();
  writeOrCheckGzip(cmapsOutFile, cmapPayload, `${count} .bcmap files`);
}

build();
