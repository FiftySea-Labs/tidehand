import { gunzipSync, strFromU8 } from 'fflate';
import { decodeBase64ToBytes } from './pdfRuntimeAsset';

export interface KatexWebViewRuntime {
  js: string;
  css: string;
  version: string;
}

let cachedRuntime: KatexWebViewRuntime | null = null;
let inflightLoad: Promise<KatexWebViewRuntime> | null = null;

/**
 * Inflates a gzipped `{ js, css, version }` KaTeX WebView runtime bundle via `fflate.gunzipSync`.
 */
export function inflateKatexRuntimeBytes(gzipped: Uint8Array): KatexWebViewRuntime {
  const jsonText = strFromU8(gunzipSync(gzipped));
  const parsed = JSON.parse(jsonText) as Partial<KatexWebViewRuntime> | null;
  if (
    !parsed ||
    typeof parsed.js !== 'string' ||
    typeof parsed.css !== 'string' ||
    parsed.js.length === 0 ||
    parsed.css.length === 0
  ) {
    throw new Error('INVALID_KATEX_RUNTIME_PAYLOAD');
  }
  return {
    js: parsed.js,
    css: parsed.css,
    version: typeof parsed.version === 'string' ? parsed.version : 'unknown',
  };
}

export function getCachedKatexWebViewRuntime(): KatexWebViewRuntime | null {
  return cachedRuntime;
}

/**
 * Lazily loads and caches the bundled zero-egress KaTeX WebView runtime
 * (`assets/webview-runtimes/katex.cgz`) once per app session.
 *
 * Uses lazy `require` for Expo native modules and the static `.cgz` Metro asset so pure
 * Node unit tests can import `inflateKatexRuntimeBytes` without React Native bindings.
 */
export async function loadKatexWebViewRuntime(): Promise<KatexWebViewRuntime> {
  if (cachedRuntime) return cachedRuntime;
  if (inflightLoad) return inflightLoad;

  inflightLoad = (async () => {
    const { Asset } = require('expo-asset') as typeof import('expo-asset');
    const FileSystem = require('expo-file-system') as typeof import('expo-file-system');
    const katexRuntimeModule = require('../../../assets/webview-runtimes/katex.cgz') as number;

    const asset = Asset.fromModule(katexRuntimeModule);
    if (!asset.localUri) {
      await asset.downloadAsync();
    }
    const localUri = asset.localUri ?? asset.uri;
    if (!localUri) {
      throw new Error('KATEX_RUNTIME_ASSET_UNAVAILABLE');
    }
    const base64 = await FileSystem.readAsStringAsync(localUri, {
      encoding: FileSystem.EncodingType.Base64,
    });
    const inflated = inflateKatexRuntimeBytes(decodeBase64ToBytes(base64));
    cachedRuntime = inflated;
    return inflated;
  })().finally(() => {
    inflightLoad = null;
  });

  return inflightLoad;
}

/**
 * Releases the in-memory inflated KaTeX runtime bundle under OS memory pressure.
 * Next math formula render lazily re-inflates from the bundled `.cgz` asset.
 */
export function clearKatexRuntimeCache(): void {
  cachedRuntime = null;
}

/**
 * Test-only override for deterministic unit tests without Metro/Expo asset resolution.
 */
export function setKatexWebViewRuntimeForTest(override: KatexWebViewRuntime | null): void {
  cachedRuntime = override;
  inflightLoad = null;
}
