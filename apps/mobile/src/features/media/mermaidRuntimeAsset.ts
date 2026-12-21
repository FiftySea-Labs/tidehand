import { gunzipSync, strFromU8 } from 'fflate';
import { decodeBase64ToBytes } from './pdfRuntimeAsset';

export interface MermaidWebViewRuntime {
  js: string;
  version: string;
}

let cachedRuntime: MermaidWebViewRuntime | null = null;
let inflightLoad: Promise<MermaidWebViewRuntime> | null = null;

/**
 * Inflates a gzipped `{ js, version }` Mermaid WebView runtime bundle via `fflate.gunzipSync`.
 */
export function inflateMermaidRuntimeBytes(gzipped: Uint8Array): MermaidWebViewRuntime {
  const jsonText = strFromU8(gunzipSync(gzipped));
  const parsed = JSON.parse(jsonText) as Partial<MermaidWebViewRuntime> | null;
  if (!parsed || typeof parsed.js !== 'string' || parsed.js.length === 0) {
    throw new Error('INVALID_MERMAID_RUNTIME_PAYLOAD');
  }
  return {
    js: parsed.js,
    version: typeof parsed.version === 'string' ? parsed.version : 'unknown',
  };
}

export function getCachedMermaidWebViewRuntime(): MermaidWebViewRuntime | null {
  return cachedRuntime;
}

/**
 * Lazily loads and caches the bundled zero-egress Mermaid WebView runtime
 * (`assets/webview-runtimes/mermaid.cgz`) once per app session.
 *
 * Uses lazy `require` for Expo native modules and the static `.cgz` Metro asset so pure
 * Node unit tests can import `inflateMermaidRuntimeBytes` without React Native bindings.
 */
export async function loadMermaidWebViewRuntime(): Promise<MermaidWebViewRuntime> {
  if (cachedRuntime) return cachedRuntime;
  if (inflightLoad) return inflightLoad;

  inflightLoad = (async () => {
    const { Asset } = require('expo-asset') as typeof import('expo-asset');
    const FileSystem = require('expo-file-system') as typeof import('expo-file-system');
    const mermaidRuntimeModule = require('../../../assets/webview-runtimes/mermaid.cgz') as number;

    const asset = Asset.fromModule(mermaidRuntimeModule);
    if (!asset.localUri) {
      await asset.downloadAsync();
    }
    const localUri = asset.localUri ?? asset.uri;
    if (!localUri) {
      throw new Error('MERMAID_RUNTIME_ASSET_UNAVAILABLE');
    }
    const base64 = await FileSystem.readAsStringAsync(localUri, {
      encoding: FileSystem.EncodingType.Base64,
    });
    const inflated = inflateMermaidRuntimeBytes(decodeBase64ToBytes(base64));
    cachedRuntime = inflated;
    return inflated;
  })().finally(() => {
    inflightLoad = null;
  });

  return inflightLoad;
}

/**
 * Releases the in-memory inflated Mermaid runtime bundle under OS memory pressure.
 * Next Mermaid diagram render lazily re-inflates from the bundled `.cgz` asset.
 */
export function clearMermaidRuntimeCache(): void {
  cachedRuntime = null;
}

/**
 * Test-only override for deterministic unit tests without Metro/Expo asset resolution.
 */
export function setMermaidWebViewRuntimeForTest(override: MermaidWebViewRuntime | null): void {
  cachedRuntime = override;
  inflightLoad = null;
}
