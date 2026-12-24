/**
 * Zero-egress HTML builder and message protocol for the cross-platform PDF.js WebView viewer.
 */

import { MOBILE_PDF_HIGHLIGHT_TOKENS } from '../../theme/tokens';
import type { PdfWebViewRuntime } from './pdfRuntimeAsset';

export const PDF_WEBVIEW_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; worker-src blob:";

export const MAX_MOBILE_PDF_PREVIEW_BYTES = 30 * 1024 * 1024; // 30 MiB
export const PDF_BASE64_CHUNK_SIZE = 512 * 1024; // 512 KiB per WebView bridge chunk

/**
 * Splits a Base64-encoded PDF string into bounded chunks for incremental WebView transfer.
 */
export function splitPdfBase64Chunks(base64: string, chunkSize: number = PDF_BASE64_CHUNK_SIZE): string[] {
  const safeSize = Math.max(4, Math.floor(chunkSize));
  if (!base64) return [];
  const chunks: string[] = [];
  for (let offset = 0; offset < base64.length; offset += safeSize) {
    chunks.push(base64.slice(offset, offset + safeSize));
  }
  return chunks;
}

export interface PdfWebViewThemeVars {
  background: string;
  text: string;
  muted: string;
  accent: string;
}

export interface PdfWebViewHighlightRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PdfWebViewHighlightItem {
  id: string;
  page: number;
  color: 'amber' | 'coral' | 'sage' | 'sky' | 'lavender';
  rects: PdfWebViewHighlightRect[];
}

export type PdfWebViewInboundMessage =
  | { type: 'ready' }
  | { type: 'status'; page: number; pages: number; zoom: number }
  | { type: 'password'; reason: 'needed' | 'incorrect' }
  | { type: 'searchResult'; query: string; matches: number; activeMatchIndex: number }
  | { type: 'selection'; text: string; page: number; rects?: PdfWebViewHighlightRect[] }
  | { type: 'highlightTap'; id: string; page: number }
  | { type: 'cmapRequest'; reqId: number; filename: string }
  | { type: 'error'; message: string };

const SAFE_CMAP_REQUEST_FILENAME_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,79}\.bcmap$/;

export function escapePdfHtmlText(input: string): string {
  return input
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function sanitizeCssTokenValue(value: string): string {
  const head = value.split(/[;<>"{}\r\n]/, 1)[0] ?? '';
  return head.trim();
}

export function escapeInlineScriptContent(script: string): string {
  return script.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--');
}

/**
 * Checks whether a WebView navigation request is permitted inside the zero-egress PDF sandbox.
 */
export function isPdfWebViewNavigationAllowed(url: string): boolean {
  const lower = (url || '').trim().toLowerCase();
  return lower === 'about:blank' || lower.startsWith('data:') || lower.startsWith('blob:');
}

/**
 * Parses JSON bridge messages sent from the PDF WebView back to React Native.
 */
export function parsePdfWebViewMessage(raw: string): PdfWebViewInboundMessage | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.type === 'ready') return { type: 'ready' };
    if (
      parsed.type === 'status' &&
      typeof parsed.page === 'number' &&
      Number.isFinite(parsed.page) &&
      typeof parsed.pages === 'number' &&
      Number.isFinite(parsed.pages) &&
      typeof parsed.zoom === 'number' &&
      Number.isFinite(parsed.zoom)
    ) {
      return {
        type: 'status',
        page: Math.max(1, Math.floor(parsed.page)),
        pages: Math.max(0, Math.floor(parsed.pages)),
        zoom: Math.max(0.5, parsed.zoom),
      };
    }
    if (parsed.type === 'password' && (parsed.reason === 'needed' || parsed.reason === 'incorrect')) {
      return { type: 'password', reason: parsed.reason };
    }
    if (
      parsed.type === 'searchResult' &&
      typeof parsed.query === 'string' &&
      typeof parsed.matches === 'number' &&
      Number.isFinite(parsed.matches) &&
      typeof parsed.activeMatchIndex === 'number' &&
      Number.isFinite(parsed.activeMatchIndex)
    ) {
      return {
        type: 'searchResult',
        query: parsed.query,
        matches: Math.max(0, Math.floor(parsed.matches)),
        activeMatchIndex: Math.floor(parsed.activeMatchIndex),
      };
    }
    if (
      parsed.type === 'selection' &&
      typeof parsed.text === 'string' &&
      typeof parsed.page === 'number' &&
      Number.isFinite(parsed.page)
    ) {
      const rawRects = Array.isArray(parsed.rects) ? parsed.rects : undefined;
      const rects: PdfWebViewHighlightRect[] = [];
      if (rawRects) {
        for (const item of rawRects.slice(0, 64)) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
          const r = item as Record<string, unknown>;
          const x = Number(r.x);
          const y = Number(r.y);
          const w = Number(r.w);
          const h = Number(r.h);
          if ([x, y, w, h].every((n) => Number.isFinite(n)) && w > 0 && h > 0 && x >= 0 && y >= 0 && x <= 1 && y <= 1) {
            rects.push({ x, y, w: Math.min(w, 1 - x), h: Math.min(h, 1 - y) });
          }
        }
      }
      return {
        type: 'selection',
        text: parsed.text.slice(0, 1200),
        page: Math.max(0, Math.floor(parsed.page)),
        ...(rects.length > 0 ? { rects } : {}),
      };
    }
    if (
      parsed.type === 'highlightTap' &&
      typeof parsed.id === 'string' &&
      parsed.id.trim().length > 0 &&
      typeof parsed.page === 'number' &&
      Number.isFinite(parsed.page)
    ) {
      return {
        type: 'highlightTap',
        id: parsed.id.trim().slice(0, 120),
        page: Math.max(1, Math.floor(parsed.page)),
      };
    }
    if (
      parsed.type === 'cmapRequest' &&
      typeof parsed.reqId === 'number' &&
      Number.isInteger(parsed.reqId) &&
      parsed.reqId > 0 &&
      typeof parsed.filename === 'string' &&
      !parsed.filename.includes('..') &&
      SAFE_CMAP_REQUEST_FILENAME_RE.test(parsed.filename)
    ) {
      return {
        type: 'cmapRequest',
        reqId: parsed.reqId,
        filename: parsed.filename,
      };
    }
    if (parsed.type === 'error' && typeof parsed.message === 'string') {
      return { type: 'error', message: parsed.message };
    }
    return null;
  } catch {
    // Ignore non-JSON or unrecognized WebView messages.
    return null;
  }
}

/**
 * Builds the complete self-contained zero-egress HTML document hosting the bundled
 * PDF.js runtime, IntersectionObserver lazy page rendering, pinch/double-tap zoom,
 * page navigation, search, and encrypted PDF password support.
 */
export function buildPdfWebViewHtml(params: {
  runtime: PdfWebViewRuntime;
  title: string;
  themeVars: PdfWebViewThemeVars;
}): string {
  const safeTitle = escapePdfHtmlText(params.title || 'PDF');
  const bg = sanitizeCssTokenValue(params.themeVars.background);
  const fg = sanitizeCssTokenValue(params.themeVars.text);
  const muted = sanitizeCssTokenValue(params.themeVars.muted);
  const accent = sanitizeCssTokenValue(params.themeVars.accent);
  const safeRuntimeJs = escapeInlineScriptContent(params.runtime.js);

  const viewerAppScript = `
(function(){
  "use strict";
  // Lightweight polyfills for older Android WebView engines.
  if (typeof Promise !== "undefined" && typeof Promise.withResolvers !== "function") {
    Promise.withResolvers = function(){
      var resolve, reject;
      var promise = new Promise(function(res, rej){ resolve = res; reject = rej; });
      return { promise: promise, resolve: resolve, reject: reject };
    };
  }
  if (typeof URL !== "undefined" && typeof URL.parse !== "function") {
    URL.parse = function(u, base){
      try { return base ? new URL(u, base) : new URL(u); } catch(e) { return null; }
    };
  }

  function post(payload){
    try {
      if (window.ReactNativeWebView && typeof window.ReactNativeWebView.postMessage === "function") {
        window.ReactNativeWebView.postMessage(JSON.stringify(payload));
      }
    } catch(e) {}
  }

  var viewportEl = document.getElementById("viewport");
  var pagesEl = document.getElementById("pages");
  var pdfDoc = null;
  var loadingTask = null;
  var rawPdfBytes = null;
  var incomingTransferId = null;
  var incomingChunks = [];
  var nextCMapReqId = 1;
  var pendingCMapRequests = {};
  var cmapCache = {};
  var safeCMapNameRe = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,79}\\.bcmap$/;

  function TideHandBinaryDataFactory() {}
  TideHandBinaryDataFactory.prototype.fetch = function(req) {
    var kind = req && req.kind;
    var filename = req && req.filename;
    if (kind !== "cMapUrl" || typeof filename !== "string" || filename.indexOf("..") !== -1 || !safeCMapNameRe.test(filename)) {
      return Promise.reject(new Error("Unsupported binary asset request"));
    }
    if (cmapCache[filename]) {
      return Promise.resolve(cmapCache[filename].slice(0));
    }
    return new Promise(function(resolve, reject) {
      var reqId = nextCMapReqId++;
      var timer = setTimeout(function() {
        if (pendingCMapRequests[reqId]) {
          delete pendingCMapRequests[reqId];
          reject(new Error("CMap load timeout: " + filename));
        }
      }, 10000);
      pendingCMapRequests[reqId] = {
        timer: timer,
        resolve: function(bytes) {
          cmapCache[filename] = bytes;
          resolve(bytes.slice(0));
        },
        reject: reject
      };
      post({ type: "cmapRequest", reqId: reqId, filename: filename });
    });
  };
  var totalPages = 0;
  var currentPage = 1;
  var zoomScale = 1;
  var basePageWidths = {};
  var basePageHeights = {};
  var pageSlots = {};
  var renderTasks = {};
  var textLayerTasks = {};
  var renderEpochs = {};
  var renderedZoom = {};
  var textCache = {};
  var pageHighlights = {};
  var searchHits = [];
  var activeHitIdx = -1;
  var currentSearchQuery = "";
  var observer = null;
  var lastViewportW = 0;
  var resizeTimer = 0;
  var selTimer = 0;
  var lastSelKey = "";
  var programmaticScrollUntil = 0;
  var pendingGoToPage = 0;
  var isViewerVisible = true;
  var wasViewportCollapsed = false;
  var cjkSpaceRe = /([\\u3000-\\u303f\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff\\uff00-\\uffef])[ \\t]+([\\u3000-\\u303f\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff\\uff00-\\uffef])/g;

  function normalizeSelection(raw){
    var s = String(raw || "").replace(/\\s+/g, " ").trim();
    if (!s) return "";
    return s.replace(cjkSpaceRe, "$1$2").replace(cjkSpaceRe, "$1$2");
  }

  function getAvailWidth(){
    return Math.max(220, (viewportEl.clientWidth || window.innerWidth || 360) - 8);
  }

  function applyFindHighlightToSlot(slot){
    if (!slot || typeof slot.querySelectorAll !== "function") return;
    var q = normalizeSelection(currentSearchQuery || "").toLowerCase();
    var spans = slot.querySelectorAll(".pdf-text-layer span");
    for (var i = 0; i < spans.length; i++) {
      spans[i].classList.remove("is-find-match");
    }
    if (!q || spans.length === 0) return;
    var matchedDirect = false;
    for (var j = 0; j < spans.length; j++) {
      var text = normalizeSelection(spans[j].textContent || "").toLowerCase();
      if (text && text.indexOf(q) !== -1) {
        spans[j].classList.add("is-find-match");
        matchedDirect = true;
      }
    }
    if (matchedDirect) return;
    var segments = [];
    var combined = "";
    for (var k = 0; k < spans.length; k++) {
      var raw = (spans[k].textContent || "").trim();
      if (!raw) continue;
      var start = combined.length;
      combined += raw.toLowerCase();
      segments.push({ span: spans[k], start: start, end: combined.length });
    }
    var needle = q.replace(/\\s+/g, "");
    if (!needle) return;
    var idx = combined.indexOf(needle);
    while (idx >= 0) {
      var end = idx + needle.length;
      for (var m = 0; m < segments.length; m++) {
        if (segments[m].end > idx && segments[m].start < end) {
          segments[m].span.classList.add("is-find-match");
        }
      }
      idx = combined.indexOf(needle, end);
    }
  }

  function emitStatus(){
    post({ type: "status", page: currentPage, pages: totalPages, zoom: Math.round(zoomScale * 100) / 100 });
  }

  function base64ToUint8(b64){
    var binary = atob(b64);
    var len = binary.length;
    var bytes = new Uint8Array(len);
    for (var i = 0; i < len; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  var VALID_HL_COLORS = { amber: 1, coral: 1, sage: 1, sky: 1, lavender: 1 };
  function isFiniteRect(r){ return Boolean(r && Number.isFinite(r.x) && Number.isFinite(r.y) && Number.isFinite(r.w) && Number.isFinite(r.h) && r.w > 0 && r.h > 0 && r.x >= 0 && r.y >= 0 && r.x <= 1 && r.y <= 1); }
  function renderHighlightsForSlot(slot, pageNum){
    if (!slot) return;
    var oldLayers = slot.querySelectorAll(".pdf-highlight-layer");
    for (var i = 0; i < oldLayers.length; i++) oldLayers[i].remove();
    var items = pageHighlights[pageNum];
    if (!items || items.length === 0) return;
    var layer = document.createElement("div");
    layer.className = "pdf-highlight-layer";
    for (var j = 0; j < items.length; j++) {
      var hl = items[j];
      if (!hl || !Array.isArray(hl.rects)) continue;
      var colorKey = VALID_HL_COLORS[hl.color] ? hl.color : "amber";
      for (var k = 0; k < hl.rects.length; k++) {
        var r = hl.rects[k];
        if (!isFiniteRect(r)) continue;
        var box = document.createElement("div");
        box.className = "pdf-hl-rect is-color-" + colorKey;
        box.style.cssText = "left:" + (r.x * 100) + "%;top:" + (r.y * 100) + "%;width:" + (r.w * 100) + "%;height:" + (r.h * 100) + "%";
        layer.appendChild(box);
      }
    }
    slot.appendChild(layer);
  }
  function bindSlotHighlightTap(slot, pg){
    if (!slot || typeof slot.addEventListener !== "function") return;
    slot.addEventListener("click", function(ev){
      var sel = typeof window.getSelection === "function" ? window.getSelection() : null;
      if (sel && sel.isCollapsed === false) return;
      var items = pageHighlights[pg];
      if (!items || !items.length) return;
      var box = typeof slot.getBoundingClientRect === "function" ? slot.getBoundingClientRect() : null;
      if (!box || box.width <= 1 || box.height <= 1) return;
      var nx = (ev.clientX - box.left) / box.width, ny = (ev.clientY - box.top) / box.height;
      var padX = Math.max(0.008, 6 / box.width), padY = Math.max(0.012, 10 / box.height);
      var bestId = null, bestDist = Infinity;
      for (var i = items.length - 1; i >= 0; i--) {
        var hl = items[i];
        if (!hl || !Array.isArray(hl.rects)) continue;
        for (var k = 0; k < hl.rects.length; k++) {
          var r = hl.rects[k];
          if (!isFiniteRect(r)) continue;
          if (nx >= r.x && nx <= r.x + r.w && ny >= r.y && ny <= r.y + r.h) { post({ type: "highlightTap", id: String(hl.id), page: pg }); return; }
          if (nx >= r.x - padX && nx <= r.x + r.w + padX && ny >= r.y - padY && ny <= r.y + r.h + padY) {
            var cx = r.x + r.w * 0.5, cy = r.y + r.h * 0.5;
            var dist = Math.hypot(nx - cx, ny - cy);
            if (dist < bestDist) { bestDist = dist; bestId = String(hl.id); }
          }
        }
      }
      if (bestId) { post({ type: "highlightTap", id: bestId, page: pg }); }
    });
  }
  function applyAllHighlights(){ for (var p = 1; p <= totalPages; p++) { if (pageSlots[p]) renderHighlightsForSlot(pageSlots[p], p); } }

  function removeSlotNodes(slot){
    if (!slot) return;
    var canvases = slot.querySelectorAll("canvas");
    for (var i = 0; i < canvases.length; i++) {
      canvases[i].width = 1;
      canvases[i].height = 1;
      canvases[i].remove();
    }
    var layers = slot.querySelectorAll(".pdf-text-layer");
    for (var j = 0; j < layers.length; j++) {
      layers[j].remove();
    }
  }

  function clearPageCanvas(pageNum){
    renderEpochs[pageNum] = (renderEpochs[pageNum] || 0) + 1;
    var task = renderTasks[pageNum];
    if (task && typeof task.cancel === "function") {
      try { task.cancel(); } catch(e) {}
    }
    delete renderTasks[pageNum];
    var tlTask = textLayerTasks[pageNum];
    if (tlTask && typeof tlTask.cancel === "function") {
      try { tlTask.cancel(); } catch(e) {}
    }
    delete textLayerTasks[pageNum];
    delete renderedZoom[pageNum];
    removeSlotNodes(pageSlots[pageNum]);
  }

  function updateSlotDimensions(){
    var availW = getAvailWidth();
    for (var p = 1; p <= totalPages; p++) {
      var slot = pageSlots[p];
      if (!slot) continue;
      var bw = basePageWidths[p] || 612;
      var bh = basePageHeights[p] || 792;
      var fitScale = availW / bw;
      var cssW = Math.max(120, Math.floor(bw * fitScale * zoomScale));
      var cssH = Math.max(160, Math.floor(bh * fitScale * zoomScale));
      slot.style.width = cssW + "px";
      slot.style.height = cssH + "px";
    }
  }

  function renderPage(pageNum){
    if (!pdfDoc) return;
    var slot = pageSlots[pageNum];
    if (!slot) return;
    var availW = getAvailWidth();
    var targetScaleKey = Math.round(availW) + ":" + Math.round(zoomScale * 100);
    if (renderedZoom[pageNum] === targetScaleKey && slot.querySelector("canvas")) return;

    clearPageCanvas(pageNum);
    var myEpoch = renderEpochs[pageNum];
    pdfDoc.getPage(pageNum).then(function(page){
      if (!pdfDoc || !pageSlots[pageNum] || renderEpochs[pageNum] !== myEpoch) return;
      var curAvailW = getAvailWidth();
      var baseVp = page.getViewport({ scale: 1 });
      basePageWidths[pageNum] = baseVp.width;
      basePageHeights[pageNum] = baseVp.height;
      var fitScale = curAvailW / baseVp.width;
      var cssScale = fitScale * zoomScale;
      var cssW = Math.max(120, Math.floor(baseVp.width * cssScale));
      var cssH = Math.max(160, Math.floor(baseVp.height * cssScale));
      slot.style.width = cssW + "px";
      slot.style.height = cssH + "px";

      var dpr = Math.min(window.devicePixelRatio || 1, 2.5);
      // Cap canvas pixel area below ~12M px to stay well under Android WebView memory limits.
      var maxPixels = 12000000;
      var renderDpr = dpr;
      if (cssW * renderDpr * cssH * renderDpr > maxPixels) {
        renderDpr = Math.max(1, Math.sqrt(maxPixels / Math.max(1, cssW * cssH)));
      }
      var vp = page.getViewport({ scale: cssScale * renderDpr });
      var canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.floor(vp.width));
      canvas.height = Math.max(1, Math.floor(vp.height));
      canvas.style.width = cssW + "px";
      canvas.style.height = cssH + "px";
      var ctx = canvas.getContext("2d", { alpha: false });
      if (!ctx) return;

      removeSlotNodes(slot);
      slot.insertBefore(canvas, slot.firstChild);
      var task = page.render({ canvasContext: ctx, viewport: vp });
      renderTasks[pageNum] = task;
      task.promise.then(function(){
        if (renderTasks[pageNum] !== task || renderEpochs[pageNum] !== myEpoch) return;
        delete renderTasks[pageNum];
        renderedZoom[pageNum] = Math.round(curAvailW) + ":" + Math.round(zoomScale * 100);
        if (!window.pdfjsLib || typeof window.pdfjsLib.TextLayer !== "function") return;
        var textVp = page.getViewport({ scale: cssScale });
        var textLayer = document.createElement("div");
        textLayer.className = "pdf-text-layer";
        var scaleStr = String(textVp.scale);
        textLayer.style.setProperty("--scale-factor", scaleStr);
        textLayer.style.setProperty("--total-scale-factor", scaleStr);
        textLayer.style.setProperty("--scale-round-x", "1px");
        textLayer.style.setProperty("--scale-round-y", "1px");
        slot.insertBefore(textLayer, canvas.nextSibling);
        return page.getTextContent().then(function(tc){
          if (!pdfDoc || !textLayer.parentNode || renderEpochs[pageNum] !== myEpoch) return;
          var tl = new window.pdfjsLib.TextLayer({
            textContentSource: tc,
            container: textLayer,
            viewport: textVp
          });
          textLayerTasks[pageNum] = tl;
          return tl.render().then(function(){
            if (textLayerTasks[pageNum] === tl) delete textLayerTasks[pageNum];
            if (!textLayer.parentNode || renderEpochs[pageNum] !== myEpoch) return;
            var endEl = document.createElement("div");
            endEl.className = "endOfContent";
            textLayer.appendChild(endEl);
            applyFindHighlightToSlot(slot);
          });
        }).catch(function(){});
      }).catch(function(err){
        if (err && err.name === "RenderingCancelledException") return;
      });
    }).catch(function(){});
  }

  function rerenderVisiblePages(){
    var anchorPage = currentPage;
    var anchorSlot = pageSlots[anchorPage];
    var anchorRatio = 0;
    if (anchorSlot && anchorSlot.offsetHeight > 0 && typeof viewportEl.scrollTop === "number") {
      anchorRatio = Math.max(0, Math.min(1, (viewportEl.scrollTop - (anchorSlot.offsetTop || 0)) / anchorSlot.offsetHeight));
    }
    updateSlotDimensions();
    if (anchorSlot && typeof viewportEl.scrollTop === "number" && totalPages > 0) {
      var nextAnchorTop = typeof anchorSlot.offsetTop === "number" ? anchorSlot.offsetTop : 0;
      var nextAnchorH = anchorSlot.offsetHeight || parseFloat(anchorSlot.style.height) || 0;
      programmaticScrollUntil = Date.now() + 360;
      viewportEl.scrollTop = Math.max(0, nextAnchorTop + Math.round(anchorRatio * nextAnchorH) - 6);
    }
    var rectTop = viewportEl.scrollTop - 420;
    var rectBottom = viewportEl.scrollTop + viewportEl.clientHeight + 420;
    for (var p = 1; p <= totalPages; p++) {
      var slot = pageSlots[p];
      if (!slot) continue;
      var top = slot.offsetTop;
      var bottom = top + slot.offsetHeight;
      if (bottom >= rectTop && top <= rectBottom) {
        renderPage(p);
      } else {
        clearPageCanvas(p);
      }
    }
  }

  function updateCurrentPageFromScroll(){
    if (totalPages <= 0) return;
    if (Date.now() < programmaticScrollUntil) return;
    var mid = viewportEl.scrollTop + viewportEl.clientHeight * 0.35;
    var best = currentPage;
    for (var p = 1; p <= totalPages; p++) {
      var slot = pageSlots[p];
      if (!slot) continue;
      if (slot.offsetTop <= mid && slot.offsetTop + slot.offsetHeight >= mid) {
        best = p;
        break;
      }
    }
    if (best !== currentPage) {
      currentPage = best;
      emitStatus();
    }
  }

  var scrollRaf = 0;
  viewportEl.addEventListener("scroll", function(){
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(function(){
      scrollRaf = 0;
      updateCurrentPageFromScroll();
    });
  }, { passive: true });

  // Pinch zoom (1x-5x) + double-tap zoom (1x<->2.5x) with drag/distance guards and crisp canvas re-render on release.
  var pinchStartDist = 0;
  var pinchStartZoom = 1;
  var lastTapAt = 0;
  var lastTapX = 0;
  var lastTapY = 0;
  var touchStartX = 0;
  var touchStartY = 0;
  var touchMovedBeyondTap = false;
  viewportEl.addEventListener("touchstart", function(e){
    if (e.touches.length === 2) {
      lastTapAt = 0;
      touchMovedBeyondTap = true;
      var dx = e.touches[0].clientX - e.touches[1].clientX;
      var dy = e.touches[0].clientY - e.touches[1].clientY;
      pinchStartDist = Math.hypot(dx, dy) || 1;
      pinchStartZoom = zoomScale;
    } else if (e.touches.length === 1) {
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
      touchMovedBeyondTap = false;
    }
  }, { passive: true });

  viewportEl.addEventListener("touchmove", function(e){
    if (e.touches.length === 2 && pinchStartDist > 0) {
      var dx = e.touches[0].clientX - e.touches[1].clientX;
      var dy = e.touches[0].clientY - e.touches[1].clientY;
      var dist = Math.hypot(dx, dy) || 1;
      var nextZoom = Math.max(1, Math.min(5, pinchStartZoom * (dist / pinchStartDist)));
      var ratio = nextZoom / zoomScale;
      pagesEl.style.transform = "scale(" + ratio.toFixed(3) + ")";
    } else if (e.touches.length === 1 && !touchMovedBeyondTap) {
      var moveDx = e.touches[0].clientX - touchStartX;
      var moveDy = e.touches[0].clientY - touchStartY;
      // Cancel double-tap detection whenever the user drags/scrolls beyond 12px.
      if (Math.hypot(moveDx, moveDy) > 12) {
        touchMovedBeyondTap = true;
        lastTapAt = 0;
      }
    }
  }, { passive: true });

  viewportEl.addEventListener("touchend", function(e){
    if (pinchStartDist > 0 && e.touches.length < 2) {
      var match = /scale\\(([^)]+)\\)/.exec(pagesEl.style.transform || "");
      if (match) {
        var factor = parseFloat(match[1]);
        if (isFinite(factor) && factor > 0) {
          zoomScale = Math.max(1, Math.min(5, zoomScale * factor));
        }
      }
      pagesEl.style.transform = "";
      pinchStartDist = 0;
      lastTapAt = 0;
      touchMovedBeyondTap = true;
      rerenderVisiblePages();
      emitStatus();
      return;
    }
    if (e.touches.length === 0 && !touchMovedBeyondTap && e.changedTouches && e.changedTouches.length === 1) {
      var endTouch = e.changedTouches[0];
      var now = Date.now();
      var tapDist = Math.hypot(endTouch.clientX - lastTapX, endTouch.clientY - lastTapY);
      // Only toggle zoom when the second tap stays within 280ms and 36px of the first tap.
      if (lastTapAt > 0 && (now - lastTapAt) < 280 && tapDist <= 36) {
        lastTapAt = 0;
        zoomScale = zoomScale > 1.1 ? 1 : 2.5;
        rerenderVisiblePages();
        emitStatus();
      } else {
        lastTapAt = now;
        lastTapX = endTouch.clientX;
        lastTapY = endTouch.clientY;
      }
    }
  }, { passive: true });

  viewportEl.addEventListener("touchcancel", function(){
    touchMovedBeyondTap = true;
    lastTapAt = 0;
  }, { passive: true });

  function rejectPendingCMapRequests(){
    for (var reqKey in pendingCMapRequests) {
      var pending = pendingCMapRequests[reqKey];
      delete pendingCMapRequests[reqKey];
      if (pending && pending.timer) clearTimeout(pending.timer);
      if (pending && typeof pending.reject === "function") {
        try { pending.reject(new Error("PDF document reset")); } catch(e) {}
      }
    }
  }

  function resetDocument(){
    rejectPendingCMapRequests();
    if (observer) { observer.disconnect(); observer = null; }
    if (resizeTimer) { clearTimeout(resizeTimer); resizeTimer = 0; }
    if (selTimer) { clearTimeout(selTimer); selTimer = 0; }
    for (var p in pageSlots) { clearPageCanvas(Number(p)); }
    if (loadingTask && typeof loadingTask.destroy === "function") { try { loadingTask.destroy(); } catch(e) {} }
    loadingTask = null; pdfDoc = null; pageSlots = {}; basePageWidths = {}; basePageHeights = {};
    renderTasks = {}; textLayerTasks = {}; renderEpochs = {}; renderedZoom = {}; textCache = {}; pageHighlights = {};
    searchHits = []; activeHitIdx = -1; currentSearchQuery = ""; lastSelKey = "";
    pendingGoToPage = 0; programmaticScrollUntil = 0; wasViewportCollapsed = false; totalPages = 0; currentPage = 1; zoomScale = 1;
    pagesEl.innerHTML = "";
  }

  function openPdfWithBytes(bytes, password){
    resetDocument();
    if (!window.pdfjsLib || typeof window.pdfjsLib.getDocument !== "function") {
      post({ type: "error", message: "PDF runtime unavailable" });
      return;
    }
    // Force PDF.js to use the already-inlined globalThis.pdfjsWorker loopback immediately;
    // on iOS WKWebView (about:blank), new Worker("about:blank") hangs silently instead of
    // falling back to the fake worker.
    try {
      if (window.pdfjsWorker && typeof window.Worker !== "undefined") {
        window.Worker = undefined;
      }
    } catch(e) {}
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = "about:blank";
    var opts = {
      data: bytes.slice(0),
      useWorkerFetch: false,
      isEvalSupported: false,
      useWasm: false,
      enableXfa: false,
      useSystemFonts: true,
      cMapPacked: true,
      BinaryDataFactory: TideHandBinaryDataFactory,
      canvasMaxAreaInBytes: 16000000
    };
    if (typeof password === "string" && password.length > 0) {
      opts.password = password;
    }
    loadingTask = window.pdfjsLib.getDocument(opts);
    loadingTask.promise.then(function(doc){
      // Release retained raw bytes once PDF.js has opened the document (only needed while awaiting password).
      rawPdfBytes = null;
      pdfDoc = doc;
      totalPages = doc.numPages || 0;
      currentPage = 1;
      if (totalPages === 0) {
        pagesEl.innerHTML = '<div id="empty-msg">Empty PDF</div>';
        emitStatus();
        return;
      }
      var availW = getAvailWidth();
      var initW = viewportEl.clientWidth || 0;
      var initH = viewportEl.clientHeight || 0;
      lastViewportW = initW;
      wasViewportCollapsed = initW <= 0 || initH <= 0;
      return doc.getPage(1).then(function(firstPage){
        var vp1 = firstPage.getViewport({ scale: 1 });
        var defaultW = vp1.width || 612;
        var defaultH = vp1.height || 792;
        var fitScale = availW / defaultW;
        var estW = Math.max(120, Math.floor(defaultW * fitScale));
        var estH = Math.max(160, Math.floor(defaultH * fitScale));

        observer = new IntersectionObserver(function(entries){
          if ((viewportEl.clientWidth || 0) <= 0 || (viewportEl.clientHeight || 0) <= 0) {
            wasViewportCollapsed = true;
            return;
          }
          for (var i = 0; i < entries.length; i++) {
            var entry = entries[i];
            var pNum = Number(entry.target.getAttribute("data-page"));
            if (!pNum) continue;
            if (entry.isIntersecting) {
              renderPage(pNum);
            } else {
              clearPageCanvas(pNum);
            }
          }
        }, { root: viewportEl, rootMargin: "400px 0px" });

        var frag = document.createDocumentFragment();
        for (var p = 1; p <= totalPages; p++) {
          basePageWidths[p] = defaultW;
          basePageHeights[p] = defaultH;
          var slot = document.createElement("div");
          slot.className = "pdf-page";
          slot.setAttribute("data-page", String(p));
          slot.style.width = estW + "px";
          slot.style.height = estH + "px";
          var badge = document.createElement("div");
          badge.className = "pdf-page-num";
          badge.textContent = String(p);
          slot.appendChild(badge);
          bindSlotHighlightTap(slot, p);
          pageSlots[p] = slot;
          frag.appendChild(slot);
        }
        pagesEl.appendChild(frag);
        applyAllHighlights();
        for (var p2 = 1; p2 <= totalPages; p2++) {
          observer.observe(pageSlots[p2]);
        }
        renderPage(1);
        emitStatus();
      });
    }).catch(function(err){
      var name = err && err.name ? String(err.name) : "";
      var code = err && typeof err.code === "number" ? err.code : 0;
      if (name === "PasswordException" || code === 1 || code === 2) {
        post({ type: "password", reason: code === 2 ? "incorrect" : "needed" });
        return;
      }
      rawPdfBytes = null;
      post({ type: "error", message: (err && err.message) ? String(err.message) : "Failed to render PDF" });
    });
  }

  function highlightHits(){
    for (var p = 1; p <= totalPages; p++) {
      var slot = pageSlots[p];
      if (slot) {
        slot.classList.remove("search-hit");
        applyFindHighlightToSlot(slot);
      }
    }
    if (activeHitIdx >= 0 && activeHitIdx < searchHits.length) {
      var pageNum = searchHits[activeHitIdx];
      var hitSlot = pageSlots[pageNum];
      if (hitSlot) {
        hitSlot.classList.add("search-hit");
        programmaticScrollUntil = Date.now() + 360;
        if (typeof viewportEl.scrollTop === "number" && typeof hitSlot.offsetTop === "number") {
          var centered = hitSlot.offsetTop - Math.max(0, Math.floor(((viewportEl.clientHeight || 0) - (hitSlot.offsetHeight || 0)) / 3));
          viewportEl.scrollTop = Math.max(0, centered);
        } else if (typeof hitSlot.scrollIntoView === "function") {
          hitSlot.scrollIntoView({ behavior: "auto", block: "center" });
        }
        currentPage = pageNum;
        renderPage(pageNum);
        emitStatus();
      }
    }
  }

  function runSearch(query){
    var trimmed = (query || "").trim();
    currentSearchQuery = trimmed;
    searchHits = [];
    activeHitIdx = -1;
    if (!trimmed || !pdfDoc) {
      highlightHits();
      post({ type: "searchResult", query: trimmed, matches: 0, activeMatchIndex: -1 });
      return;
    }
    var needle = normalizeSelection(trimmed).toLowerCase();
    var chain = Promise.resolve();
    for (var p = 1; p <= totalPages; p++) {
      (function(pageNum){
        chain = chain.then(function(){
          if (currentSearchQuery !== trimmed || !pdfDoc) return;
          if (typeof textCache[pageNum] === "string") {
            if (textCache[pageNum].indexOf(needle) !== -1) searchHits.push(pageNum);
            return;
          }
          return pdfDoc.getPage(pageNum).then(function(page){
            return page.getTextContent();
          }).then(function(tc){
            var combined = normalizeSelection((tc.items || []).map(function(it){ return it.str || ""; }).join(" ")).toLowerCase();
            textCache[pageNum] = combined;
            if (combined.indexOf(needle) !== -1) searchHits.push(pageNum);
          }).catch(function(){});
        });
      })(p);
    }
    chain.then(function(){
      if (currentSearchQuery !== trimmed) return;
      activeHitIdx = searchHits.length > 0 ? 0 : -1;
      highlightHits();
      post({ type: "searchResult", query: trimmed, matches: searchHits.length, activeMatchIndex: activeHitIdx });
    });
  }

  function jumpToPageNow(pageNum){
    if (totalPages <= 0) return;
    var target = Math.max(1, Math.min(totalPages, Math.floor(pageNum)));
    var slot = pageSlots[target];
    if (!slot) return;
    if (!isViewerVisible || (viewportEl.clientWidth || 0) <= 0 || (viewportEl.clientHeight || 0) <= 0 || (slot.offsetHeight || 0) <= 0) {
      pendingGoToPage = target;
      return;
    }
    pendingGoToPage = 0;
    programmaticScrollUntil = Date.now() + 360;
    var nextTop = Math.max(0, (typeof slot.offsetTop === "number" ? slot.offsetTop : 0) - 6);
    if (typeof viewportEl.scrollTop === "number") {
      viewportEl.scrollTop = nextTop;
    } else if (typeof slot.scrollIntoView === "function") {
      slot.scrollIntoView({ behavior: "auto", block: "start" });
    }
    currentPage = target;
    renderPage(target);
    emitStatus();
  }

  function scheduleViewportReflow(){
    if (totalPages <= 0) return;
    var w = viewportEl.clientWidth || 0;
    var h = viewportEl.clientHeight || 0;
    if (w <= 0 || h <= 0) {
      wasViewportCollapsed = true;
      return;
    }
    if (!isViewerVisible) return;
    var expandedFromCollapsed = wasViewportCollapsed;
    wasViewportCollapsed = false;
    var widthChanged = Math.abs(w - lastViewportW) > 2;
    if (!widthChanged && !expandedFromCollapsed) {
      if (pendingGoToPage > 0) {
        var queued = pendingGoToPage;
        pendingGoToPage = 0;
        requestAnimationFrame(function(){ jumpToPageNow(queued); });
      }
      return;
    }
    lastViewportW = w;
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function(){
      resizeTimer = 0;
      if (!isViewerVisible) return;
      rerenderVisiblePages();
      if (pendingGoToPage > 0) {
        var queuedAfter = pendingGoToPage;
        pendingGoToPage = 0;
        jumpToPageNow(queuedAfter);
      }
    }, 90);
  }

  if (typeof ResizeObserver === "function" && viewportEl) {
    try {
      var ro = new ResizeObserver(scheduleViewportReflow);
      ro.observe(viewportEl);
    } catch(e) {}
  }

  function emitSelectionNow(){
    if (typeof window.getSelection !== "function") return;
    var sel = window.getSelection();
    if (!sel || sel.isCollapsed) {
      if (lastSelKey !== "") {
        lastSelKey = "";
        post({ type: "selection", text: "", page: 0 });
      }
      return;
    }
    var quote = normalizeSelection(sel.toString());
    if (quote.length < 2) {
      if (lastSelKey !== "") {
        lastSelKey = "";
        post({ type: "selection", text: "", page: 0 });
      }
      return;
    }
    var node = sel.anchorNode;
    var el = node && node.nodeType === 1 ? node : (node ? node.parentElement : null);
    var pageSlot = el && typeof el.closest === "function" ? el.closest(".pdf-page[data-page]") : null;
    var pageNum = pageSlot ? (parseInt(pageSlot.getAttribute("data-page") || "1", 10) || currentPage) : currentPage;
    var rects = [];
    try {
      if (pageSlot && sel.rangeCount > 0) {
        var pb = pageSlot.getBoundingClientRect();
        if (pb.width > 1 && pb.height > 1) {
          var rl = sel.getRangeAt(0).getClientRects(), norm = [];
          for (var i = 0; i < rl.length; i++) {
            var rr = rl[i];
            if (!rr || rr.width < 1 || rr.height < 1) continue;
            var cy = rr.top + rr.height / 2, cx = rr.left + rr.width / 2;
            if (cy < pb.top - 2 || cy > pb.bottom + 2 || cx < pb.left - 2 || cx > pb.right + 2) continue;
            var l = Math.max(pb.left, rr.left), r2 = Math.min(pb.right, rr.right), t = Math.max(pb.top, rr.top), b = Math.min(pb.bottom, rr.bottom);
            if (r2 <= l || b <= t) continue;
            var nx = Math.round(((l - pb.left) / pb.width) * 10000) / 10000, ny = Math.round(((t - pb.top) / pb.height) * 10000) / 10000;
            var nw = Math.round(((r2 - l) / pb.width) * 10000) / 10000, nh = Math.round(((b - t) / pb.height) * 10000) / 10000;
            if (nw > 0 && nh > 0) norm.push({ x: nx, y: ny, w: nw, h: nh });
          }
          norm.sort(function(a, b2){ return Math.abs(a.y - b2.y) <= 0.004 ? a.x - b2.x : a.y - b2.y; });
          for (var j = 0; j < norm.length && rects.length < 64; j++) {
            var cur = norm[j], prev = rects[rects.length - 1];
            if (prev && Math.abs(prev.y - cur.y) <= 0.004 && Math.abs(prev.h - cur.h) <= 0.008 && cur.x <= prev.x + prev.w + 0.008) {
              var nr = Math.max(prev.x + prev.w, cur.x + cur.w), nb = Math.max(prev.y + prev.h, cur.y + cur.h);
              prev.x = Math.min(prev.x, cur.x); prev.y = Math.min(prev.y, cur.y);
              prev.w = Math.round((nr - prev.x) * 10000) / 10000; prev.h = Math.round((nb - prev.y) * 10000) / 10000;
            } else { rects.push(cur); }
          }
        }
      }
    } catch(e) {}
    var clipped = quote.slice(0, 1200);
    var nextKey = pageNum + ":" + clipped + ":" + rects.length;
    if (nextKey !== lastSelKey) {
      lastSelKey = nextKey;
      post({ type: "selection", text: clipped, page: pageNum, rects: rects });
    }
  }

  if (typeof document.addEventListener === "function") {
    document.addEventListener("selectionchange", function(){
      if (selTimer) clearTimeout(selTimer);
      selTimer = setTimeout(function(){
        selTimer = 0;
        emitSelectionNow();
      }, 120);
    });
  }

  if (typeof window.addEventListener === "function") {
    window.addEventListener("resize", scheduleViewportReflow);
    window.addEventListener("error", function(ev){
      var msg = (ev && ev.message) ? String(ev.message) : "PDF viewer runtime error";
      post({ type: "error", message: msg });
    });
    window.addEventListener("unhandledrejection", function(ev){
      var reason = ev && ev.reason;
      var msg = (reason && reason.message) ? String(reason.message) : String(reason || "PDF viewer promise error");
      post({ type: "error", message: msg });
    });
  }

  function applyThemeVars(vars){
    var s = vars && typeof vars === "object" && document.documentElement && document.documentElement.style;
    if (!s || typeof s.setProperty !== "function") return;
    if (typeof vars.background === "string" && vars.background) s.setProperty("--bg", vars.background);
    if (typeof vars.text === "string" && vars.text) s.setProperty("--fg", vars.text);
    if (typeof vars.muted === "string" && vars.muted) s.setProperty("--muted", vars.muted);
    if (typeof vars.accent === "string" && vars.accent) s.setProperty("--accent", vars.accent);
  }
  window.__thSetTheme = applyThemeVars;
  window.__pdfViewerCmd = function(cmd){
    if (!cmd || typeof cmd !== "object") return;
    if (cmd.type === "setTheme") { applyThemeVars(cmd.themeVars); return; }
    if (cmd.type === "ping") {
      if (!pdfDoc && !loadingTask && incomingTransferId === null) {
        post({ type: "ready" });
      } else if (totalPages > 0) {
        emitStatus();
      }
      return;
    }
    if (cmd.type === "cmapResponse" && typeof cmd.reqId === "number") {
      var pendingCMap = pendingCMapRequests[cmd.reqId];
      if (pendingCMap) {
        delete pendingCMapRequests[cmd.reqId];
        if (pendingCMap.timer) clearTimeout(pendingCMap.timer);
        if (typeof cmd.base64 === "string" && cmd.base64.length > 0) {
          try {
            pendingCMap.resolve(base64ToUint8(cmd.base64));
          } catch(e) {
            pendingCMap.reject(new Error("Failed to decode CMap data"));
          }
        } else {
          pendingCMap.reject(new Error(typeof cmd.error === "string" ? cmd.error : "CMap not found"));
        }
      }
      return;
    }
    if (cmd.type === "loadPdfStart") {
      incomingTransferId = cmd.transferId;
      incomingChunks = [];
      rawPdfBytes = null;
      return;
    }
    if (cmd.type === "loadPdfChunk" && cmd.transferId === incomingTransferId && typeof cmd.chunk === "string") {
      var chunkIdx = typeof cmd.index === "number" ? cmd.index : incomingChunks.length;
      incomingChunks[chunkIdx] = cmd.chunk;
      return;
    }
    if (cmd.type === "loadPdfCommit" && cmd.transferId === incomingTransferId) {
      var joined = incomingChunks.join("");
      incomingChunks = [];
      incomingTransferId = null;
      try {
        rawPdfBytes = base64ToUint8(joined);
        joined = "";
        openPdfWithBytes(rawPdfBytes, cmd.password);
      } catch(e) {
        rawPdfBytes = null;
        post({ type: "error", message: "Failed to decode PDF bytes" });
      }
      return;
    }
    if (cmd.type === "loadPdf" && typeof cmd.base64 === "string") {
      try {
        rawPdfBytes = base64ToUint8(cmd.base64);
        openPdfWithBytes(rawPdfBytes, cmd.password);
      } catch(e) {
        rawPdfBytes = null;
        post({ type: "error", message: "Failed to decode PDF bytes" });
      }
      return;
    }
    if (cmd.type === "submitPassword" && typeof cmd.password === "string" && rawPdfBytes) {
      openPdfWithBytes(rawPdfBytes, cmd.password);
      return;
    }
    if (cmd.type === "setVisible") {
      var nextVisible = Boolean(cmd.visible);
      if (nextVisible === isViewerVisible) return;
      isViewerVisible = nextVisible;
      if (!isViewerVisible) {
        if (resizeTimer) {
          clearTimeout(resizeTimer);
          resizeTimer = 0;
        }
        return;
      }
      scheduleViewportReflow();
      return;
    }
    if (cmd.type === "goToPage" && typeof cmd.page === "number") {
      jumpToPageNow(cmd.page);
      return;
    }
    if (cmd.type === "clearSelection") {
      try {
        if (typeof window.getSelection === "function") window.getSelection().removeAllRanges();
      } catch(e) {}
      lastSelKey = "";
      post({ type: "selection", text: "", page: 0 });
      return;
    }
    if (cmd.type === "setHighlights") {
      pageHighlights = {};
      if (Array.isArray(cmd.highlights)) {
        for (var hi = 0; hi < cmd.highlights.length; hi++) {
          var item = cmd.highlights[hi];
          if (!item || typeof item.page !== "number") continue;
          var pg = Math.floor(item.page);
          if (!pageHighlights[pg]) pageHighlights[pg] = [];
          pageHighlights[pg].push(item);
        }
      }
      applyAllHighlights();
      return;
    }
    if (cmd.type === "search") {
      runSearch(cmd.query || "");
      return;
    }
    if (cmd.type === "stepSearch" && searchHits.length > 0) {
      var delta = cmd.delta >= 0 ? 1 : -1;
      activeHitIdx = (activeHitIdx + delta + searchHits.length) % searchHits.length;
      highlightHits();
      post({ type: "searchResult", query: currentSearchQuery, matches: searchHits.length, activeMatchIndex: activeHitIdx });
    }
  };

  post({ type: "ready" });
})();
`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no" />
<meta http-equiv="Content-Security-Policy" content="${PDF_WEBVIEW_CSP}" />
<title>${safeTitle}</title>
<style>
:root{--bg:${bg};--fg:${fg};--muted:${muted};--accent:${accent};}
${params.runtime.css}
#pages{padding:6px 4px 72px;}
.pdf-text-layer{color-scheme:only light;position:absolute;inset:0;overflow:clip;opacity:1;line-height:1;letter-spacing:normal;word-spacing:normal;-webkit-text-size-adjust:none;text-size-adjust:none;forced-color-adjust:none;transform-origin:0 0;caret-color:transparent;text-align:initial;-webkit-user-select:text;user-select:text;-webkit-touch-callout:default;z-index:2;--user-unit:1;--total-scale-factor:calc(var(--scale-factor,1) * var(--user-unit));--scale-round-x:1px;--scale-round-y:1px;--min-font-size:1;--text-scale-factor:calc(var(--total-scale-factor) * var(--min-font-size));--min-font-size-inv:calc(1 / var(--min-font-size));}
.pdf-text-layer[data-main-rotation="90"]{transform:rotate(90deg) translateY(-100%);}
.pdf-text-layer[data-main-rotation="180"]{transform:rotate(180deg) translate(-100%,-100%);}
.pdf-text-layer[data-main-rotation="270"]{transform:rotate(270deg) translateX(-100%);}
.pdf-text-layer span,.pdf-text-layer br{color:transparent;position:absolute;white-space:pre;cursor:text;transform-origin:0% 0%;-webkit-user-select:text;user-select:text;}
.pdf-text-layer > :not(.markedContent):not(.endOfContent),.pdf-text-layer .markedContent span:not(.markedContent){z-index:1;--font-height:0;font-size:calc(var(--text-scale-factor) * var(--font-height));--scale-x:1;--rotate:0deg;transform:rotate(var(--rotate)) scaleX(var(--scale-x)) scale(var(--min-font-size-inv));}
.pdf-text-layer .markedContent{display:contents;}
.pdf-text-layer span.is-find-match{background:color-mix(in srgb,var(--accent) 26%,transparent);border-radius:2px;}
.pdf-text-layer ::selection{background:color-mix(in srgb,var(--accent) 26%,transparent);color:transparent;}
.pdf-text-layer br::selection{background:transparent;color:transparent;}
.pdf-text-layer .endOfContent{display:block;position:absolute;inset:100% 0 0;z-index:0;cursor:default;-webkit-user-select:none;user-select:none;}
.pdf-highlight-layer{position:absolute;inset:0;z-index:1;pointer-events:none;mix-blend-mode:multiply;}
.pdf-hl-rect{position:absolute;border-radius:2px;pointer-events:none;background:${MOBILE_PDF_HIGHLIGHT_TOKENS.overlay.amber};}
.pdf-hl-rect.is-color-amber{background:${MOBILE_PDF_HIGHLIGHT_TOKENS.overlay.amber};}
.pdf-hl-rect.is-color-coral{background:${MOBILE_PDF_HIGHLIGHT_TOKENS.overlay.coral};}
.pdf-hl-rect.is-color-sage{background:${MOBILE_PDF_HIGHLIGHT_TOKENS.overlay.sage};}
.pdf-hl-rect.is-color-sky{background:${MOBILE_PDF_HIGHLIGHT_TOKENS.overlay.sky};}
.pdf-hl-rect.is-color-lavender{background:${MOBILE_PDF_HIGHLIGHT_TOKENS.overlay.lavender};}
</style>
</head>
<body>
<div id="viewport"><div id="pages"></div></div>
<script>${safeRuntimeJs}</script>
<script>${escapeInlineScriptContent(viewerAppScript)}</script>
</body>
</html>`;
}
