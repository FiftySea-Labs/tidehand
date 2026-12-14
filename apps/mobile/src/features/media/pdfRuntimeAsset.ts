import { gunzipSync, strFromU8 } from 'fflate';

export interface PdfWebViewRuntime {
  js: string;
  css: string;
}

let cachedRuntime: PdfWebViewRuntime | null = null;
let inflightLoad: Promise<PdfWebViewRuntime> | null = null;

/**
 * Decodes a standard Base64 string into raw bytes without relying on Node `Buffer`.
 */
export function decodeBase64ToBytes(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, '');
  if (!clean) return new Uint8Array(0);
  if (typeof atob === 'function') {
    const binary = atob(clean);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  }
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const lookup = new Int16Array(128).fill(-1);
  for (let i = 0; i < alphabet.length; i += 1) {
    lookup[alphabet.charCodeAt(i)] = i;
  }
  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const outLen = Math.max(0, Math.floor((clean.length * 3) / 4) - pad);
  const out = new Uint8Array(outLen);
  let outIdx = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const a = lookup[clean.charCodeAt(i) & 127] ?? 0;
    const b = lookup[clean.charCodeAt(i + 1) & 127] ?? 0;
    const c = lookup[clean.charCodeAt(i + 2) & 127] ?? 0;
    const d = lookup[clean.charCodeAt(i + 3) & 127] ?? 0;
    const triple = (a << 18) | (b << 12) | (c << 6) | d;
    if (outIdx < outLen) out[outIdx++] = (triple >> 16) & 255;
    if (outIdx < outLen) out[outIdx++] = (triple >> 8) & 255;
    if (outIdx < outLen) out[outIdx++] = triple & 255;
  }
  return out;
}

/**
 * Inflates a gzipped `{ js, css }` PDF.js runtime bundle via `fflate.gunzipSync`.
 */
export function inflatePdfRuntimeBytes(gzipped: Uint8Array): PdfWebViewRuntime {
  const jsonText = strFromU8(gunzipSync(gzipped));
  const parsed = JSON.parse(jsonText) as Partial<PdfWebViewRuntime> | null;
  if (!parsed || typeof parsed.js !== 'string' || typeof parsed.css !== 'string' || parsed.js.length === 0) {
    throw new Error('INVALID_PDF_RUNTIME_PAYLOAD');
  }
  return { js: parsed.js, css: parsed.css };
}

/**
 * Loads and caches the bundled zero-egress PDF.js WebView runtime (`assets/webview-runtimes/pdf.cgz`).
 * Decompresses once per app session into module memory so subsequent PDF opens are instantaneous.
 *
 * Uses lazy `require` for Expo native modules and the `.cgz` Metro asset so pure Node unit tests
 * can import `inflatePdfRuntimeBytes` without pulling in React Native bindings.
 */
export async function loadPdfWebViewRuntime(): Promise<PdfWebViewRuntime> {
  if (cachedRuntime) return cachedRuntime;
  if (inflightLoad) return inflightLoad;

  inflightLoad = (async () => {
    const { Asset } = require('expo-asset') as typeof import('expo-asset');
    const FileSystem = require('expo-file-system') as typeof import('expo-file-system');
    const pdfRuntimeModule = require('../../../assets/webview-runtimes/pdf.cgz') as number;

    const asset = Asset.fromModule(pdfRuntimeModule);
    if (!asset.localUri) {
      await asset.downloadAsync();
    }
    const localUri = asset.localUri ?? asset.uri;
    if (!localUri) {
      throw new Error('PDF_RUNTIME_ASSET_UNAVAILABLE');
    }
    const base64 = await FileSystem.readAsStringAsync(localUri, {
      encoding: FileSystem.EncodingType.Base64,
    });
    const inflated = inflatePdfRuntimeBytes(decodeBase64ToBytes(base64));
    cachedRuntime = inflated;
    return inflated;
  })().finally(() => {
    inflightLoad = null;
  });

  return inflightLoad;
}

/**
 * Test-only override for deterministic unit tests without Metro/Expo asset resolution.
 */
export function setPdfWebViewRuntimeForTest(override: PdfWebViewRuntime | null): void {
  cachedRuntime = override;
  inflightLoad = null;
}
