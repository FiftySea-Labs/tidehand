#!/usr/bin/env node
/**
 * Syncs the 12 core KaTeX `.ttf` fonts into `assets/fonts/katex/` (for Tier 1 pure-RN
 * MathML rendering) and builds the bundled zero-egress KaTeX WebView runtime
 * (`assets/webview-runtimes/katex.cgz`) for Tier 2 complex display-math escalation.
 *
 * The `.cgz` output is a level-9 gzipped JSON payload `{ js: string, css: string, version: string }`
 * with all `@font-face` WOFF2 files inlined as `data:font/woff2;base64,...` URIs so the
 * WebView runs 100% offline under strict zero-egress CSP (`font-src data:`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mobileRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(mobileRoot, '../..');

const CORE_TTF_FONTS = [
  'KaTeX_Main-Regular.ttf',
  'KaTeX_Main-Bold.ttf',
  'KaTeX_Main-Italic.ttf',
  'KaTeX_Main-BoldItalic.ttf',
  'KaTeX_Math-Italic.ttf',
  'KaTeX_Math-BoldItalic.ttf',
  'KaTeX_AMS-Regular.ttf',
  'KaTeX_Size1-Regular.ttf',
  'KaTeX_Size2-Regular.ttf',
  'KaTeX_Size3-Regular.ttf',
  'KaTeX_Size4-Regular.ttf',
  'KaTeX_Typewriter-Regular.ttf',
];

function resolveKatexDir() {
  const candidates = [path.join(mobileRoot, 'node_modules', 'katex'), path.join(repoRoot, 'node_modules', 'katex')];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'dist', 'katex.min.js'))) {
      return dir;
    }
  }
  throw new Error(`Could not locate installed katex package in: ${candidates.join(', ')}`);
}

/**
 * Rewrites `@font-face` `src:` lists in `katex.min.css` to inline each font's `.woff2`
 * file as a `data:font/woff2;base64,...` URI and drops redundant `.woff`/`.ttf` fallbacks
 * (both iOS WKWebView and Android WebView natively support WOFF2).
 */
function inlineKatexWoff2Fonts(css, fontsDir) {
  let inlinedCount = 0;
  const rewritten = css.replace(
    /src:url\(fonts\/([^)]+\.woff2)\)\s*format\("woff2"\)(?:,url\(fonts\/[^)]+\)\s*format\("[^"]+"\))*/g,
    (_full, fileName) => {
      const fontPath = path.join(fontsDir, fileName);
      if (!fs.existsSync(fontPath)) {
        throw new Error(`Missing KaTeX font file referenced by CSS: ${fontPath}`);
      }
      const base64 = fs.readFileSync(fontPath).toString('base64');
      inlinedCount += 1;
      return `src:url(data:font/woff2;base64,${base64}) format("woff2")`;
    },
  );

  if (inlinedCount === 0) {
    throw new Error('Failed to inline any KaTeX WOFF2 fonts from katex.min.css');
  }
  if (/url\(fonts\//i.test(rewritten) || /https?:\/\//i.test(rewritten)) {
    throw new Error('KaTeX CSS still contains external or relative font URLs after inlining');
  }
  return { css: rewritten, inlinedCount };
}

function escapeInlineScript(js) {
  return js.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--');
}

function build() {
  const katexDir = resolveKatexDir();
  const distDir = path.join(katexDir, 'dist');
  const fontsDir = path.join(distDir, 'fonts');
  const pkg = JSON.parse(fs.readFileSync(path.join(katexDir, 'package.json'), 'utf8'));
  const version = typeof pkg.version === 'string' ? pkg.version : 'unknown';

  // 1. Sync 12 core .ttf fonts for Tier 1 native RN rendering.
  const targetFontsDir = path.join(mobileRoot, 'assets', 'fonts', 'katex');
  fs.mkdirSync(targetFontsDir, { recursive: true });
  let totalTtfBytes = 0;
  for (const fontFile of CORE_TTF_FONTS) {
    const src = path.join(fontsDir, fontFile);
    if (!fs.existsSync(src)) {
      throw new Error(`Missing core KaTeX TTF font: ${src}`);
    }
    const dst = path.join(targetFontsDir, fontFile);
    fs.copyFileSync(src, dst);
    totalTtfBytes += fs.statSync(dst).size;
  }

  // 2. Build Tier 2 offline katex.cgz WebView runtime.
  const rawJs = fs.readFileSync(path.join(distDir, 'katex.min.js'), 'utf8');
  const rawCss = fs.readFileSync(path.join(distDir, 'katex.min.css'), 'utf8');
  const js = escapeInlineScript(rawJs);
  const { css, inlinedCount } = inlineKatexWoff2Fonts(rawCss, fontsDir);

  const payload = JSON.stringify({ js, css, version });
  const compressed = zlib.gzipSync(Buffer.from(payload, 'utf8'), { level: 9 });
  const outFile = path.join(mobileRoot, 'assets', 'webview-runtimes', 'katex.cgz');
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, compressed);

  console.log(
    `Synced ${CORE_TTF_FONTS.length} core KaTeX TTF fonts (${(totalTtfBytes / 1024).toFixed(1)} KiB) to ${path.relative(mobileRoot, targetFontsDir)}`,
  );
  console.log(
    `Built ${path.relative(mobileRoot, outFile)} (${(compressed.byteLength / 1024).toFixed(1)} KiB gzipped from ${(payload.length / 1024).toFixed(1)} KiB, katex@${version}, ${inlinedCount} WOFF2 faces inlined)`,
  );
}

build();
