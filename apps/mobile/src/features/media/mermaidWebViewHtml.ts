/**
 * Zero-egress HTML host builder, raster dimension clamping, and bridge protocol for the
 * single lazily-mounted offscreen Mermaid `<SandboxedWebView>` worker on Mobile.
 */

import { MOBILE_PRESETS } from '../../theme/tokens';
import type { MermaidWebViewRuntime } from './mermaidRuntimeAsset';

export const MERMAID_WEBVIEW_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:";

export const MERMAID_MAX_SOURCE_BYTES = 32 * 1024; // 32 KiB
export const MERMAID_JOB_TIMEOUT_MS = 6_000;
export const MERMAID_IDLE_UNMOUNT_MS = 60_000;
export const MERMAID_RASTER_MAX_PIXELS = 4_000_000;
export const MERMAID_RASTER_MAX_EDGE = 4096;
export const MERMAID_TARGET_RASTER_SCALE = 2;
export const MERMAID_MAX_PNG_DATA_URL_LENGTH = 8 * 1024 * 1024;

export type MermaidThemeMode = 'light' | 'dark';

export interface MermaidRenderJobPayload {
  jobId: string;
  source: string;
  repairedSource: string;
  themeMode: MermaidThemeMode;
  backgroundColor: string;
}

export type MermaidHostInboundMessage =
  | { type: 'mermaid-ready' }
  | { type: 'mermaid-boot-error'; error: string }
  | {
      type: 'mermaid-result';
      jobId: string;
      ok: true;
      dataUrl: string;
      width: number;
      height: number;
      usedRepair: boolean;
    }
  | {
      type: 'mermaid-result';
      jobId: string;
      ok: false;
      error: string;
    };

const SAFE_CSS_COLOR_RE = /^(#[0-9a-fA-F]{3,8}|(?:rgb|rgba)\([0-9,.\s/]+\))$/;

const DEFAULT_LIGHT_BG = MOBILE_PRESETS.stone.variants.light.quiet;
const DEFAULT_DARK_BG = MOBILE_PRESETS.stone.variants.dark.quiet;
const DEFAULT_LIGHT_TEXT = MOBILE_PRESETS.stone.variants.light.text;
const DEFAULT_DARK_TEXT = MOBILE_PRESETS.stone.variants.dark.text;

export function sanitizeMermaidBgColor(value: string | undefined, themeMode: MermaidThemeMode): string {
  const trimmed = value?.trim();
  if (trimmed && SAFE_CSS_COLOR_RE.test(trimmed)) return trimmed;
  return themeMode === 'dark' ? DEFAULT_DARK_BG : DEFAULT_LIGHT_BG;
}

export function escapeMermaidInlineScript(script: string): string {
  return script.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--');
}

export function isMermaidWebViewNavigationAllowed(url: string): boolean {
  const lower = (url || '').trim().toLowerCase();
  return lower === 'about:blank' || lower.startsWith('data:') || lower.startsWith('blob:');
}

/**
 * Computes bounded integer PNG raster dimensions for an SVG bounding box, preserving aspect
 * ratio while enforcing both `MERMAID_RASTER_MAX_EDGE` (4096px) and `MERMAID_RASTER_MAX_PIXELS` (4M px).
 */
export function computeMermaidRasterDimensions(
  naturalWidth: number,
  naturalHeight: number,
  targetScale: number = MERMAID_TARGET_RASTER_SCALE,
): { width: number; height: number; scale: number } {
  const safeW = Number.isFinite(naturalWidth) && naturalWidth > 0 ? naturalWidth : 800;
  const safeH = Number.isFinite(naturalHeight) && naturalHeight > 0 ? naturalHeight : 600;
  let scale = Number.isFinite(targetScale) && targetScale > 0 ? targetScale : MERMAID_TARGET_RASTER_SCALE;

  const maxEdge = Math.max(safeW, safeH);
  if (maxEdge * scale > MERMAID_RASTER_MAX_EDGE) {
    scale = MERMAID_RASTER_MAX_EDGE / maxEdge;
  }
  const area = safeW * scale * (safeH * scale);
  if (area > MERMAID_RASTER_MAX_PIXELS) {
    scale *= Math.sqrt(MERMAID_RASTER_MAX_PIXELS / area);
  }
  const width = Math.max(1, Math.min(MERMAID_RASTER_MAX_EDGE, Math.round(safeW * scale)));
  const height = Math.max(1, Math.min(MERMAID_RASTER_MAX_EDGE, Math.round(safeH * scale)));
  return { width, height, scale };
}

/**
 * Parses and validates JSON bridge messages emitted by the offscreen Mermaid WebView host.
 */
export function parseMermaidHostMessage(raw: string): MermaidHostInboundMessage | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object') return null;

    if (parsed.type === 'mermaid-ready') {
      return { type: 'mermaid-ready' };
    }
    if (parsed.type === 'mermaid-boot-error' && typeof parsed.error === 'string') {
      return { type: 'mermaid-boot-error', error: parsed.error };
    }
    if (parsed.type === 'mermaid-result' && typeof parsed.jobId === 'string' && parsed.jobId.length > 0) {
      if (
        parsed.ok === true &&
        typeof parsed.dataUrl === 'string' &&
        parsed.dataUrl.startsWith('data:image/png;base64,iVBORw0KGgo') &&
        parsed.dataUrl.length <= MERMAID_MAX_PNG_DATA_URL_LENGTH &&
        typeof parsed.width === 'number' &&
        Number.isFinite(parsed.width) &&
        parsed.width > 0 &&
        parsed.width <= MERMAID_RASTER_MAX_EDGE &&
        typeof parsed.height === 'number' &&
        Number.isFinite(parsed.height) &&
        parsed.height > 0 &&
        parsed.height <= MERMAID_RASTER_MAX_EDGE
      ) {
        return {
          type: 'mermaid-result',
          jobId: parsed.jobId,
          ok: true,
          dataUrl: parsed.dataUrl,
          width: Math.round(parsed.width),
          height: Math.round(parsed.height),
          usedRepair: parsed.usedRepair === true,
        };
      }
      return {
        type: 'mermaid-result',
        jobId: parsed.jobId,
        ok: false,
        error: typeof parsed.error === 'string' && parsed.error ? parsed.error : 'MERMAID_RENDER_FAILED',
      };
    }
    return null;
  } catch {
    // Ignore non-JSON or unrecognized bridge messages.
    return null;
  }
}

/**
 * Builds the injected JavaScript snippet that submits a render job to the mounted offscreen
 * Mermaid WebView host.
 */
export function buildMermaidDispatchScript(job: MermaidRenderJobPayload): string {
  const serialized = JSON.stringify(job)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
  return `(function(){if(typeof window.__tidehandRenderMermaid==="function"){window.__tidehandRenderMermaid(${serialized});}else if(window.ReactNativeWebView){window.ReactNativeWebView.postMessage(JSON.stringify({type:"mermaid-result",jobId:${JSON.stringify(job.jobId)},ok:false,error:"HOST_NOT_READY"}));}})();true;`;
}

/**
 * Builds the complete self-contained zero-egress HTML document loaded ONCE into the single
 * offscreen `<SandboxedWebView>` worker. Processes jobs serially via `window.__tidehandRenderMermaid`,
 * enforcing `securityLevel: 'strict'`, `htmlLabels: false`, `suppressErrorRendering: true`,
 * automatic single-retry repair fallback, and high-DPI theme-filled PNG rasterization.
 */
export function buildMermaidOffscreenHostHtml(runtime: MermaidWebViewRuntime): string {
  const safeRuntimeJs = escapeMermaidInlineScript(runtime.js);

  const workerScript = `
(function(){
  "use strict";
  var MAX_PIXELS = ${MERMAID_RASTER_MAX_PIXELS};
  var MAX_EDGE = ${MERMAID_RASTER_MAX_EDGE};
  var TARGET_SCALE = ${MERMAID_TARGET_RASTER_SCALE};
  var renderSeq = 0;
  var stage = document.getElementById("stage");

  function post(payload){
    try {
      if (window.ReactNativeWebView && typeof window.ReactNativeWebView.postMessage === "function") {
        window.ReactNativeWebView.postMessage(JSON.stringify(payload));
      }
    } catch (_e) {}
  }

  function computeRasterDims(naturalW, naturalH){
    var safeW = (isFinite(naturalW) && naturalW > 0) ? naturalW : 800;
    var safeH = (isFinite(naturalH) && naturalH > 0) ? naturalH : 600;
    var scale = TARGET_SCALE;
    var maxSide = Math.max(safeW, safeH);
    if (maxSide * scale > MAX_EDGE) {
      scale = MAX_EDGE / maxSide;
    }
    var area = (safeW * scale) * (safeH * scale);
    if (area > MAX_PIXELS) {
      scale = scale * Math.sqrt(MAX_PIXELS / area);
    }
    return {
      width: Math.max(1, Math.min(MAX_EDGE, Math.round(safeW * scale))),
      height: Math.max(1, Math.min(MAX_EDGE, Math.round(safeH * scale)))
    };
  }

  function extractSvgMetrics(svgEl){
    var vb = svgEl.viewBox && svgEl.viewBox.baseVal;
    if (vb && vb.width > 0 && vb.height > 0) {
      return { width: vb.width, height: vb.height };
    }
    var attrW = parseFloat(svgEl.getAttribute("width") || "");
    var attrH = parseFloat(svgEl.getAttribute("height") || "");
    if (isFinite(attrW) && attrW > 0 && isFinite(attrH) && attrH > 0) {
      return { width: attrW, height: attrH };
    }
    var rect = svgEl.getBoundingClientRect ? svgEl.getBoundingClientRect() : null;
    if (rect && rect.width > 0 && rect.height > 0) {
      return { width: rect.width, height: rect.height };
    }
    return { width: 800, height: 600 };
  }

  function stripForeignObjects(svgRoot, themeMode){
    if (!svgRoot || typeof svgRoot.querySelectorAll !== "function") return;
    var nodes = svgRoot.querySelectorAll("foreignObject");
    if (!nodes || !nodes.length) return;
    var textColor = themeMode === "dark" ? ${JSON.stringify(DEFAULT_DARK_TEXT)} : ${JSON.stringify(DEFAULT_LIGHT_TEXT)};
    for (var i = nodes.length - 1; i >= 0; i -= 1) {
      var fo = nodes[i];
      var parent = fo && fo.parentNode;
      if (!parent) continue;
      if (typeof fo.querySelectorAll === "function") {
        var ignored = fo.querySelectorAll("style,script");
        if (ignored && ignored.length) {
          for (var j = ignored.length - 1; j >= 0; j -= 1) {
            var ign = ignored[j];
            if (ign && ign.parentNode) {
              ign.parentNode.removeChild(ign);
            }
          }
        }
      }
      var label = String(fo.textContent || "").replace(/\\s+/g, " ").trim();
      if (label && typeof document.createElementNS === "function") {
        var textEl = document.createElementNS("http://www.w3.org/2000/svg", "text");
        var x = parseFloat(fo.getAttribute && fo.getAttribute("x") || "0");
        var y = parseFloat(fo.getAttribute && fo.getAttribute("y") || "0");
        var w = parseFloat(fo.getAttribute && fo.getAttribute("width") || "0");
        var h = parseFloat(fo.getAttribute && fo.getAttribute("height") || "0");
        var cx = (isFinite(x) ? x : 0) + (isFinite(w) && w > 0 ? w / 2 : 0);
        var cy = (isFinite(y) ? y : 0) + (isFinite(h) && h > 0 ? h / 2 : 0);
        textEl.setAttribute("x", String(cx));
        textEl.setAttribute("y", String(cy));
        textEl.setAttribute("text-anchor", "middle");
        textEl.setAttribute("dominant-baseline", "central");
        textEl.setAttribute("font-size", "13");
        textEl.setAttribute("font-family", "-apple-system, BlinkMacSystemFont, sans-serif");
        textEl.setAttribute("fill", textColor);
        textEl.textContent = label;
        parent.replaceChild(textEl, fo);
      } else {
        parent.removeChild(fo);
      }
    }
  }

  function rasterizeSvgToPng(svgHtml, bgColor, themeMode){
    return new Promise(function(resolve, reject){
      stage.innerHTML = svgHtml;
      var svgEl = stage.querySelector("svg");
      if (!svgEl) {
        stage.innerHTML = "";
        reject(new Error("NO_SVG_ELEMENT"));
        return;
      }
      var metrics = extractSvgMetrics(svgEl);
      var dims = computeRasterDims(metrics.width, metrics.height);
      var cloned = svgEl.cloneNode(true);
      stripForeignObjects(cloned, themeMode);
      cloned.setAttribute("xmlns", "http://www.w3.org/2000/svg");
      cloned.setAttribute("width", String(Math.ceil(metrics.width)));
      cloned.setAttribute("height", String(Math.ceil(metrics.height)));
      if (!cloned.getAttribute("viewBox")) {
        cloned.setAttribute("viewBox", "0 0 " + metrics.width + " " + metrics.height);
      }
      var xml = new XMLSerializer().serializeToString(cloned);
      stage.innerHTML = "";

      var img = new Image();
      img.onload = function(){
        var canvas = document.createElement("canvas");
        try {
          canvas.width = dims.width;
          canvas.height = dims.height;
          var ctx = canvas.getContext("2d");
          if (!ctx) {
            reject(new Error("NO_2D_CONTEXT"));
            return;
          }
          ctx.fillStyle = bgColor || ${JSON.stringify(DEFAULT_LIGHT_BG)};
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          var dataUrl;
          try {
            dataUrl = canvas.toDataURL("image/png");
          } catch (toUrlErr) {
            var isSecurity = Boolean(
              toUrlErr &&
              (toUrlErr.name === "SecurityError" || /tainted|security/i.test(String(toUrlErr.message || "")))
            );
            reject(new Error(isSecurity ? "SVG_CANVAS_TAINTED" : ((toUrlErr && toUrlErr.message) ? String(toUrlErr.message) : "CANVAS_EXPORT_FAILED")));
            return;
          }
          resolve({ dataUrl: dataUrl, width: dims.width, height: dims.height });
        } catch (err) {
          reject(err);
        } finally {
          canvas.width = 1;
          canvas.height = 1;
        }
      };
      img.onerror = function(){
        reject(new Error("SVG_IMAGE_DECODE_FAILED"));
      };
      img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(xml);
    });
  }

  async function renderOnce(source){
    renderSeq += 1;
    var diagramId = "th-mmd-" + renderSeq;
    await window.mermaid.parse(source);
    var out = await window.mermaid.render(diagramId, source);
    if (!out || typeof out.svg !== "string" || !out.svg) {
      throw new Error("EMPTY_SVG_OUTPUT");
    }
    return out.svg;
  }

  window.__tidehandRenderMermaid = async function(job){
    if (!job || typeof job.jobId !== "string") return;
    var jobId = job.jobId;
    var source = typeof job.source === "string" ? job.source.trim() : "";
    var repairedSource = typeof job.repairedSource === "string" ? job.repairedSource.trim() : "";
    var themeMode = job.themeMode === "dark" ? "dark" : "light";
    var bgColor = typeof job.backgroundColor === "string" ? job.backgroundColor : (themeMode === "dark" ? ${JSON.stringify(DEFAULT_DARK_BG)} : ${JSON.stringify(DEFAULT_LIGHT_BG)});

    if (!source || !window.mermaid) {
      post({ type: "mermaid-result", jobId: jobId, ok: false, error: !window.mermaid ? "MERMAID_UNAVAILABLE" : "EMPTY_SOURCE" });
      return;
    }

    try {
      window.mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        htmlLabels: false,
        markdownAutoWrap: false,
        suppressErrorRendering: true,
        theme: themeMode === "dark" ? "dark" : "default",
        fontFamily: "-apple-system, BlinkMacSystemFont, sans-serif",
        flowchart: { useMaxWidth: false, htmlLabels: false },
        sequence: { useMaxWidth: false },
        class: { useMaxWidth: false, htmlLabels: false },
        state: { useMaxWidth: false, htmlLabels: false },
        er: { useMaxWidth: false, htmlLabels: false },
        gantt: { useMaxWidth: false, useWidth: 760 },
        journey: { useMaxWidth: false },
        pie: { useMaxWidth: false }
      });

      var svg = "";
      var usedRepair = false;
      try {
        svg = await renderOnce(source);
      } catch (firstErr) {
        if (repairedSource && repairedSource !== source) {
          svg = await renderOnce(repairedSource);
          usedRepair = true;
        } else {
          throw firstErr;
        }
      }

      var raster = await rasterizeSvgToPng(svg, bgColor, themeMode);
      post({
        type: "mermaid-result",
        jobId: jobId,
        ok: true,
        dataUrl: raster.dataUrl,
        width: raster.width,
        height: raster.height,
        usedRepair: usedRepair
      });
    } catch (err) {
      stage.innerHTML = "";
      post({
        type: "mermaid-result",
        jobId: jobId,
        ok: false,
        error: (err && err.message) ? String(err.message) : "MERMAID_RENDER_ERROR"
      });
    }
  };

  if (window.mermaid && typeof window.mermaid.render === "function") {
    post({ type: "mermaid-ready" });
  } else {
    post({ type: "mermaid-boot-error", error: "MERMAID_GLOBAL_MISSING" });
  }
})();
`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=760,initial-scale=1" />
<meta http-equiv="Content-Security-Policy" content="${MERMAID_WEBVIEW_CSP}" />
<style>
html,body{margin:0;padding:0;width:760px;background:transparent;overflow:hidden;}
#stage{position:absolute;left:0;top:0;width:760px;visibility:hidden;}
</style>
</head>
<body>
<div id="stage"></div>
<script>${safeRuntimeJs}</script>
<script>${escapeMermaidInlineScript(workerScript)}</script>
</body>
</html>`;
}
