#!/usr/bin/env node
/**
 * Builds the bundled zero-egress Mermaid WebView runtime (`assets/webview-runtimes/mermaid.cgz`)
 * from the locally installed `mermaid/dist/mermaid.min.js` bundle.
 *
 * The output is a level-9 gzipped JSON payload `{ js: string, version: string }` with
 * `</script` (case-insensitive) and `<!--` escaped so it can be embedded safely inside
 * an inline `<script>` tag under strict zero-egress CSP in the single offscreen WebView.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mobileRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(mobileRoot, '../..');

function resolveMermaidDir() {
  const candidates = [path.join(repoRoot, 'node_modules', 'mermaid'), path.join(mobileRoot, 'node_modules', 'mermaid')];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'dist', 'mermaid.min.js'))) {
      return dir;
    }
  }
  throw new Error(`Could not locate installed mermaid package in: ${candidates.join(', ')}`);
}

function escapeInlineScript(js) {
  return js.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--');
}

function build() {
  const mermaidDir = resolveMermaidDir();
  const minJsPath = path.join(mermaidDir, 'dist', 'mermaid.min.js');
  const pkg = JSON.parse(fs.readFileSync(path.join(mermaidDir, 'package.json'), 'utf8'));
  const version = typeof pkg.version === 'string' ? pkg.version : 'unknown';

  const rawJs = fs.readFileSync(minJsPath, 'utf8');
  const js = escapeInlineScript(rawJs);

  const payload = JSON.stringify({ js, version });
  const compressed = zlib.gzipSync(Buffer.from(payload, 'utf8'), { level: 9 });
  const outFile = path.join(mobileRoot, 'assets', 'webview-runtimes', 'mermaid.cgz');
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, compressed);

  console.log(
    `Built ${path.relative(mobileRoot, outFile)} (${(compressed.byteLength / 1024).toFixed(1)} KiB gzipped from ${(payload.length / 1024).toFixed(1)} KiB, mermaid@${version})`,
  );
}

build();
