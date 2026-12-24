import { sanitizeCssTokenValue, type PdfWebViewThemeVars } from './pdfWebViewHtml';

export const DEFAULT_PDF_CHUNKS_PER_TICK = 3;

export type PdfChunkTickScheduler = (cb: () => void) => () => void;

function defaultScheduleTick(cb: () => void): () => void {
  if (typeof requestAnimationFrame === 'function' && typeof cancelAnimationFrame === 'function') {
    const id = requestAnimationFrame(cb);
    return () => cancelAnimationFrame(id);
  }
  const timer = setTimeout(cb, 0);
  return () => clearTimeout(timer);
}

export interface PdfChunkTransferParams {
  transferId: number;
  chunks: readonly string[];
  chunksPerTick?: number;
  sendCommand: (cmd: Record<string, unknown>) => void;
  isCancelled?: () => boolean;
  onComplete?: () => void;
  scheduleTick?: PdfChunkTickScheduler;
}

export interface PdfChunkTransferHandle {
  cancel: () => void;
}

/**
 * Streams chunked PDF Base64 payloads into the WebView across animation frames
 * instead of blocking a single JS tick with dozens of synchronous `injectJavaScript` calls.
 * Cancels immediately if superseded by a newer transfer or component unmount.
 */
export function schedulePdfChunkTransfer(params: PdfChunkTransferParams): PdfChunkTransferHandle {
  const {
    transferId,
    chunks,
    chunksPerTick = DEFAULT_PDF_CHUNKS_PER_TICK,
    sendCommand,
    isCancelled,
    onComplete,
    scheduleTick = defaultScheduleTick,
  } = params;

  const batchSize = Math.max(1, Math.floor(chunksPerTick));
  let cancelled = false;
  let cancelPendingTick: (() => void) | null = null;
  let nextIndex = 0;

  const shouldStop = () => cancelled || Boolean(isCancelled?.());

  const cancel = () => {
    cancelled = true;
    if (cancelPendingTick) {
      const stop = cancelPendingTick;
      cancelPendingTick = null;
      stop();
    }
  };

  if (shouldStop()) {
    return { cancel };
  }

  sendCommand({ type: 'loadPdfStart', transferId, totalChunks: chunks.length });

  const pumpNextBatch = () => {
    cancelPendingTick = null;
    if (shouldStop()) return;

    const end = Math.min(chunks.length, nextIndex + batchSize);
    for (; nextIndex < end; nextIndex += 1) {
      if (shouldStop()) return;
      sendCommand({ type: 'loadPdfChunk', transferId, index: nextIndex, chunk: chunks[nextIndex] });
    }

    if (shouldStop()) return;

    if (nextIndex >= chunks.length) {
      sendCommand({ type: 'loadPdfCommit', transferId });
      onComplete?.();
      return;
    }

    cancelPendingTick = scheduleTick(pumpNextBatch);
  };

  if (chunks.length === 0) {
    sendCommand({ type: 'loadPdfCommit', transferId });
    onComplete?.();
    return { cancel };
  }

  cancelPendingTick = scheduleTick(pumpNextBatch);
  return { cancel };
}

/**
 * Builds the lightweight JS snippet injected into an already-running PDF WebView
 * to update CSS theme variables in place without tearing down PDF.js.
 */
export function buildPdfThemeUpdateScript(themeVars: PdfWebViewThemeVars): string {
  const payload = JSON.stringify({
    background: sanitizeCssTokenValue(themeVars.background),
    text: sanitizeCssTokenValue(themeVars.text),
    muted: sanitizeCssTokenValue(themeVars.muted),
    accent: sanitizeCssTokenValue(themeVars.accent),
  });
  return `window.__thSetTheme && window.__thSetTheme(${payload});true;`;
}
