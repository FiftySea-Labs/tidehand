/**
 * Zero-egress Tier 2 HTML builder, auto-fit scaler, and LRU height cache for complex
 * display-math formulas rendered via bundled `katex.cgz` inside `SandboxedWebView`.
 */

import { MOBILE_PRESETS } from '../../theme/tokens';
import type { KatexWebViewRuntime } from './katexRuntimeAsset';
import { KATEX_MAX_EXPAND, KATEX_MAX_SIZE } from './mobileKatexNative';

export const KATEX_WEBVIEW_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src data:";

export const KATEX_BASE_EM = 1.08;
export const KATEX_MIN_FIT_SCALE = 0.76;
export const KATEX_MAX_FIT_SCALE = 1.0;
export const KATEX_MIN_BLOCK_HEIGHT = 48;
export const KATEX_MAX_BLOCK_HEIGHT = 420;
export const KATEX_HEIGHT_CACHE_LIMIT = 200;

export interface KatexWebViewThemeVars {
  background: string;
  text: string;
  muted: string;
  errorColor?: string;
}

export type KatexWebViewInboundMessage =
  | { type: 'katex-height'; stage: 'source' | 'katex'; height: number }
  | { type: 'katex-error'; message: string };

const SAFE_CSS_COLOR_RE = /^(transparent|#[0-9a-fA-F]{3,8}|(?:rgb|rgba|hsl|hsla)\([0-9,.%\s/]*\))$/;

function safeCssColor(value: string | undefined, fallback: string): string {
  const trimmed = value?.trim();
  return trimmed && SAFE_CSS_COLOR_RE.test(trimmed) ? trimmed : fallback;
}

export function escapeKatexHtmlText(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function escapeKatexInlineScript(script: string): string {
  return script.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--');
}

function serializeForScript(value: string): string {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

/**
 * Computes the `fitFormula()` auto-scale factor in `[0.76, 1.0]` so slightly wide
 * formulas scale down comfortably before engaging horizontal scroll.
 */
export function computeKatexFitScale(
  availableWidth: number,
  naturalWidth: number,
): { ratio: number; fontSizeEm: string } | null {
  if (!(availableWidth > 0) || !(naturalWidth > availableWidth)) {
    return null;
  }
  const ratio = Math.min(KATEX_MAX_FIT_SCALE, Math.max(KATEX_MIN_FIT_SCALE, availableWidth / naturalWidth));
  return {
    ratio,
    fontSizeEm: `${(KATEX_BASE_EM * ratio).toFixed(4)}em`,
  };
}

export function isKatexWebViewNavigationAllowed(url: string): boolean {
  const lower = (url || '').trim().toLowerCase();
  return lower === 'about:blank' || lower.startsWith('data:');
}

export function parseKatexWebViewMessage(raw: string): KatexWebViewInboundMessage | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    if (
      parsed.type === 'katex-height' &&
      (parsed.stage === 'source' || parsed.stage === 'katex') &&
      typeof parsed.height === 'number' &&
      Number.isFinite(parsed.height)
    ) {
      return {
        type: 'katex-height',
        stage: parsed.stage,
        height: Math.max(KATEX_MIN_BLOCK_HEIGHT, Math.min(KATEX_MAX_BLOCK_HEIGHT, Math.ceil(parsed.height))),
      };
    }
    if (parsed.type === 'katex-error' && typeof parsed.message === 'string') {
      return { type: 'katex-error', message: parsed.message };
    }
    return null;
  } catch {
    // Ignore malformed or non-JSON bridge payloads.
    return null;
  }
}

const heightCache = new Map<string, number>();

export function buildKatexHeightCacheKey(latex: string, fontSize: number): string {
  return `${Math.round(fontSize * 10)}:${latex.trim()}`;
}

export function getCachedKatexHeight(key: string): number | undefined {
  const hit = heightCache.get(key);
  if (hit !== undefined) {
    heightCache.delete(key);
    heightCache.set(key, hit);
  }
  return hit;
}

export function setCachedKatexHeight(key: string, height: number): void {
  const clamped = Math.max(KATEX_MIN_BLOCK_HEIGHT, Math.min(KATEX_MAX_BLOCK_HEIGHT, Math.ceil(height)));
  if (heightCache.has(key)) {
    heightCache.delete(key);
  } else if (heightCache.size >= KATEX_HEIGHT_CACHE_LIMIT) {
    const oldest = heightCache.keys().next();
    if (!oldest.done) {
      heightCache.delete(oldest.value);
    }
  }
  heightCache.set(key, clamped);
}

export function clearKatexHeightCacheForTest(): void {
  heightCache.clear();
}

/**
 * Builds a complete zero-egress HTML document hosting the bundled `katex.cgz` runtime,
 * `trust: false` security bounds, `fitFormula()` auto-scaling (`0.76-1.0`), horizontal
 * scroll overflow handling, and debounced height reporting.
 */
export function buildKatexWebViewHtml(params: {
  runtime: KatexWebViewRuntime;
  latex: string;
  themeVars: KatexWebViewThemeVars;
  fontSize?: number;
}): string {
  const fallbackTheme = MOBILE_PRESETS.stone.variants.light;
  const bg = safeCssColor(params.themeVars.background, fallbackTheme.quiet);
  const fg = safeCssColor(params.themeVars.text, fallbackTheme.text);
  const muted = safeCssColor(params.themeVars.muted, fallbackTheme.muted);
  const errorColor = safeCssColor(params.themeVars.errorColor, muted);
  const baseFontPx = Math.max(12, Math.min(24, Number.isFinite(params.fontSize) ? Number(params.fontSize) : 15));
  const trimmed = params.latex.trim();
  const safeRuntimeJs = escapeKatexInlineScript(params.runtime.js);
  const safeRuntimeCss = params.runtime.css.replace(/<\/style/gi, '<\\/style');
  const serializedLatex = serializeForScript(trimmed);

  const rendererScript = `
(function(){
  "use strict";
  var source = ${serializedLatex};
  var root = document.getElementById("root");
  var BASE_EM = ${KATEX_BASE_EM};
  var MIN_FIT_SCALE = ${KATEX_MIN_FIT_SCALE};
  var lastHeight = 0;
  var lastStage = "";

  function post(payload){
    try {
      if (window.ReactNativeWebView && typeof window.ReactNativeWebView.postMessage === "function") {
        window.ReactNativeWebView.postMessage(JSON.stringify(payload));
      }
    } catch (_e) {}
  }

  function measureFormulaWidth(displayEl, katexEl){
    var htmlEl = katexEl.querySelector ? katexEl.querySelector(".katex-html") : null;
    var hadOverflow = displayEl ? displayEl.classList.contains("katex-overflow") : false;
    if (displayEl && !hadOverflow) displayEl.classList.add("katex-overflow");
    var w = katexEl.scrollWidth || 0;
    if (htmlEl) {
      var rectW = htmlEl.getBoundingClientRect ? Math.ceil(htmlEl.getBoundingClientRect().width) : 0;
      w = Math.max(w, htmlEl.scrollWidth || 0, rectW);
    }
    if (displayEl && !hadOverflow) displayEl.classList.remove("katex-overflow");
    return w;
  }

  function fitFormula(){
    var displayEl = root.querySelector(".katex-display");
    var katexEl = displayEl ? displayEl.querySelector(".katex") : root.querySelector(".katex");
    if (!katexEl) return;
    if (displayEl) displayEl.classList.remove("katex-overflow");
    katexEl.style.fontSize = "";
    var cs = window.getComputedStyle ? window.getComputedStyle(root) : null;
    var padX = cs ? (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0) : 24;
    var available = (root.clientWidth || window.innerWidth || 320) - padX;
    var natural = measureFormulaWidth(displayEl, katexEl);
    if (available > 0 && natural > available) {
      var ratio = Math.min(1, Math.max(MIN_FIT_SCALE, available / natural));
      katexEl.style.fontSize = (BASE_EM * ratio).toFixed(4) + "em";
      if (displayEl && measureFormulaWidth(displayEl, katexEl) > available + 1) {
        displayEl.classList.add("katex-overflow");
      }
    }
  }

  function reportHeight(stage){
    var rectH = root.getBoundingClientRect ? root.getBoundingClientRect().height : 0;
    var height = Math.ceil(Math.max(rectH, root.scrollHeight || 0));
    if (stage === lastStage && Math.abs(height - lastHeight) < 3) return;
    lastHeight = height;
    lastStage = stage;
    post({ type: "katex-height", stage: stage, height: height });
  }

  function syncLayoutAndReport(){
    fitFormula();
    reportHeight("katex");
  }

  reportHeight("source");
  if (!source) return;
  if (!window.katex || typeof window.katex.render !== "function") {
    post({ type: "katex-error", message: "KATEX_RUNTIME_MISSING" });
    return;
  }
  try {
    window.katex.render(source, root, {
      displayMode: true,
      throwOnError: true,
      trust: false,
      strict: "ignore",
      maxExpand: ${KATEX_MAX_EXPAND},
      maxSize: ${KATEX_MAX_SIZE},
      errorColor: ${serializeForScript(errorColor)}
    });
    syncLayoutAndReport();
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(syncLayoutAndReport);
    }
    window.addEventListener("resize", syncLayoutAndReport);
  } catch (err) {
    post({ type: "katex-error", message: (err && err.message) ? String(err.message) : "KATEX_RENDER_ERROR" });
  }
})();
`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no" />
<meta http-equiv="Content-Security-Policy" content="${KATEX_WEBVIEW_CSP}" />
<style>
${safeRuntimeCss}
html,body{margin:0;padding:0;background:${bg};color:${fg};font-size:${baseFontPx}px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;}
#root{box-sizing:border-box;width:100%;padding:12px;overflow-x:auto;overflow-y:hidden;-webkit-overflow-scrolling:touch;text-align:center;}
#root .katex-display{margin:0;overflow:visible;}
#root .katex-display>.katex{font-size:${KATEX_BASE_EM}em;line-height:1.35;white-space:nowrap;}
#root .katex-display.katex-overflow{text-align:left;}
#root .katex-display.katex-overflow>.katex{text-align:left;display:inline-block;min-width:100%;}
pre{margin:0;text-align:left;white-space:pre-wrap;word-break:break-word;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:${Math.max(12, baseFontPx - 2)}px;line-height:1.45;color:${muted};}
</style>
</head>
<body>
<div id="root"><pre>${escapeKatexHtmlText(trimmed)}</pre></div>
<script>${safeRuntimeJs}</script>
<script>${escapeKatexInlineScript(rendererScript)}</script>
</body>
</html>`;
}
