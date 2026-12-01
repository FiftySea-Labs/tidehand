import { createHash } from 'node:crypto';
import { open, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { HostError } from '../../../shared/host';
import type { RuntimeAsset } from './assets';

export type RuntimeFetch = (url: string, init: RequestInit) => Promise<Response>;

const assetHosts = new Set([
  'github.com',
  'release-assets.githubusercontent.com',
  'objects.githubusercontent.com',
  'registry.npmjs.org',
]);
const redirects = [301, 302, 303, 307, 308];

async function responseFor(url: string, fetchAsset: RuntimeFetch, signal: AbortSignal) {
  let next = new URL(url);
  for (let hop = 0; hop < 5; hop++) {
    if (next.protocol !== 'https:' || next.port || next.username || next.password || !assetHosts.has(next.hostname)) {
      throw new HostError('MODEL_RUNTIME_DOWNLOAD_SOURCE');
    }
    const response = await fetchAsset(next.href, { redirect: 'manual', credentials: 'omit', signal });
    if (!redirects.includes(response.status)) return response;
    await response.body?.cancel();
    const location = response.headers.get('location');
    if (!location) break;
    next = new URL(location, next);
  }
  throw new HostError('MODEL_RUNTIME_DOWNLOAD_SOURCE');
}

export async function downloadRuntime(
  asset: RuntimeAsset,
  file: string,
  fetchAsset: RuntimeFetch,
  signal: AbortSignal,
  progress: (received: number) => void,
) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const transfer = AbortSignal.any([signal, AbortSignal.timeout(6 * 60_000)]);
    try {
      const response = await responseFor(asset.url, fetchAsset, transfer);
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new HostError(
          response.status >= 500 || response.status === 429
            ? 'MODEL_RUNTIME_DOWNLOAD_FAILED'
            : 'MODEL_RUNTIME_ASSET_UNAVAILABLE',
        );
      }
      const declared = response.headers.get('content-length');
      if (declared !== null && Number(declared) !== asset.downloadBytes) {
        await response.body.cancel();
        throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED');
      }
      const reader = response.body.getReader();
      const hash = createHash('sha256');
      let size = 0;
      try {
        const output = await open(file, 'wx', 0o600);
        try {
          progress(0);
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > asset.downloadBytes) throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED');
            hash.update(value);
            await output.writeFile(value);
            progress(size);
          }
        } finally {
          await output.close();
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      if (size !== asset.downloadBytes || hash.digest('hex') !== asset.sha256) {
        throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED');
      }
      return;
    } catch (error) {
      await rm(file, { force: true }).catch(() => {});
      signal.throwIfAborted();
      const disk = error instanceof Error && 'code' in error && ['ENOSPC', 'EDQUOT'].includes(String(error.code));
      if (disk) throw new HostError('MODEL_RUNTIME_DISK_FULL');
      if (error instanceof HostError && error.code !== 'MODEL_RUNTIME_DOWNLOAD_FAILED') throw error;
      if (attempt === 2) throw new HostError('MODEL_RUNTIME_DOWNLOAD_FAILED');
      await delay(500 * (attempt + 1), undefined, { signal });
    }
  }
}
