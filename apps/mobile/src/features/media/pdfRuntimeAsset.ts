import { gunzipSync, strFromU8 } from 'fflate';

export interface PdfWebViewRuntime {
  js: string;
  css: string;
}

export interface PdfCMapBundle {
  version: string;
  license: string;
  entries: Record<string, string>;
}

const SAFE_CMAP_FILENAME_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,79}\.bcmap$/;

let cachedRuntime: PdfWebViewRuntime | null = null;
let inflightLoad: Promise<PdfWebViewRuntime> | null = null;
let cachedCMapBundle: PdfCMapBundle | null = null;
let inflightCMapLoad: Promise<PdfCMapBundle> | null = null;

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
 * Validates that a requested PDF.js CMap filename is a safe `.bcmap` basename.
 */
export function isSafePdfCMapFilename(filename: string): boolean {
  return typeof filename === 'string' && !filename.includes('..') && SAFE_CMAP_FILENAME_RE.test(filename);
}

/**
 * Inflates a gzipped `{ version, license, entries }` CMap archive via `fflate.gunzipSync`.
 */
export function inflatePdfCMapBytes(gzipped: Uint8Array): PdfCMapBundle {
  const jsonText = strFromU8(gunzipSync(gzipped));
  const parsed = JSON.parse(jsonText) as Partial<PdfCMapBundle> | null;
  if (!parsed || typeof parsed.entries !== 'object' || parsed.entries === null) {
    throw new Error('INVALID_PDF_CMAP_PAYLOAD');
  }
  const entries: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed.entries)) {
    if (isSafePdfCMapFilename(key) && typeof value === 'string' && value.length > 0) {
      entries[key] = value;
    }
  }
  if (Object.keys(entries).length === 0) {
    throw new Error('INVALID_PDF_CMAP_PAYLOAD');
  }
  return {
    version: typeof parsed.version === 'string' ? parsed.version : 'unknown',
    license: typeof parsed.license === 'string' ? parsed.license : '',
    entries,
  };
}

/**
 * Lazily loads and caches the bundled zero-egress PDF.js CMap archive
 * (`assets/webview-runtimes/pdf-cmaps.cgz`) on first non-embedded CJK font request.
 */
export async function loadPdfCMapBundle(): Promise<PdfCMapBundle> {
  if (cachedCMapBundle) return cachedCMapBundle;
  if (inflightCMapLoad) return inflightCMapLoad;

  inflightCMapLoad = (async () => {
    const { Asset } = require('expo-asset') as typeof import('expo-asset');
    const FileSystem = require('expo-file-system') as typeof import('expo-file-system');
    const cmapModule = require('../../../assets/webview-runtimes/pdf-cmaps.cgz') as number;

    const asset = Asset.fromModule(cmapModule);
    if (!asset.localUri) {
      await asset.downloadAsync();
    }
    const localUri = asset.localUri ?? asset.uri;
    if (!localUri) {
      throw new Error('PDF_CMAP_ASSET_UNAVAILABLE');
    }
    const base64 = await FileSystem.readAsStringAsync(localUri, {
      encoding: FileSystem.EncodingType.Base64,
    });
    const inflated = inflatePdfCMapBytes(decodeBase64ToBytes(base64));
    cachedCMapBundle = inflated;
    return inflated;
  })().finally(() => {
    inflightCMapLoad = null;
  });

  return inflightCMapLoad;
}

/**
 * Looks up a single Base64-encoded `.bcmap` binary by safe filename for on-demand WebView transfer.
 */
export async function loadPdfCMapBase64(filename: string): Promise<string | null> {
  if (!isSafePdfCMapFilename(filename)) return null;
  const bundle = await loadPdfCMapBundle();
  return Object.hasOwn(bundle.entries, filename) ? (bundle.entries[filename] ?? null) : null;
}

/**
 * Releases in-memory inflated PDF runtime and CMap caches under OS memory pressure.
 * Subsequent PDF opens lazily re-inflate from bundled `.cgz` assets.
 */
export function clearPdfRuntimeCaches(): void {
  cachedRuntime = null;
  cachedCMapBundle = null;
}

/**
 * Test-only override for deterministic unit tests without Metro/Expo asset resolution.
 */
export function setPdfWebViewRuntimeForTest(override: PdfWebViewRuntime | null): void {
  cachedRuntime = override;
  inflightLoad = null;
}

/**
 * Test-only override for deterministic CMap bridge tests.
 */
export function setPdfCMapBundleForTest(override: PdfCMapBundle | null): void {
  cachedCMapBundle = override;
  inflightCMapLoad = null;
}
