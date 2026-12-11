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
  'downloads.claude.ai',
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

const SHA256_HEX_RE = /^[a-f0-9]{64}$/iu;
const SRI_DIGEST_RE = /^(sha512|sha256)-([A-Za-z0-9+/=]{43,128})$/u;

export function parseSriIntegrity(
  raw: string | undefined,
): { algorithm: 'sha512' | 'sha256'; digest: string } | undefined {
  if (!raw) return undefined;
  const match = raw.trim().match(SRI_DIGEST_RE);
  if (!match) return undefined;
  return { algorithm: match[1] as 'sha512' | 'sha256', digest: match[2] };
}

export async function downloadRuntime(
  asset: RuntimeAsset,
  file: string,
  fetchAsset: RuntimeFetch,
  signal: AbortSignal,
  progress: (received: number, total?: number) => void,
) {
  const hasSha256 = asset.sha256.length > 0;
  const expectedSha256 = hasSha256 && SHA256_HEX_RE.test(asset.sha256) ? asset.sha256.toLowerCase() : undefined;
  if (hasSha256 && !expectedSha256) {
    throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', { stage: 'download', reason: 'invalid_sha256_manifest' });
  }
  const hasIntegrity = asset.integrity !== undefined;
  const expectedSri = parseSriIntegrity(asset.integrity);
  if (hasIntegrity && !expectedSri) {
    throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', { stage: 'download', reason: 'invalid_sri_manifest' });
  }
  if (!expectedSha256 && !expectedSri) {
    throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', { stage: 'download', reason: 'missing_digest_manifest' });
  }
  const hasMaxDownloadBytes = asset.maxDownloadBytes !== undefined;
  const boundedMode = hasMaxDownloadBytes && Number.isFinite(asset.maxDownloadBytes) && asset.maxDownloadBytes! > 0;
  if (hasMaxDownloadBytes && !boundedMode) {
    throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', { stage: 'download', reason: 'invalid_size_limit' });
  }
  const sizeLimit = boundedMode ? asset.maxDownloadBytes! : asset.downloadBytes;
  if (!Number.isFinite(sizeLimit) || sizeLimit <= 0) {
    throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', { stage: 'download', reason: 'invalid_size_limit' });
  }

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
      const declaredRaw = response.headers.get('content-length');
      const declared = declaredRaw !== null && /^\d+$/u.test(declaredRaw.trim()) ? Number(declaredRaw.trim()) : null;
      if (declaredRaw !== null && declared === null) {
        await response.body.cancel();
        throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', {
          stage: 'download',
          reason: 'invalid_content_length',
        });
      }
      if (boundedMode) {
        if (declared !== null && (declared <= 0 || declared > sizeLimit)) {
          await response.body.cancel();
          throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', {
            stage: 'download',
            reason: 'content_length_exceeded',
            declaredBytes: declared,
            sizeLimit,
          });
        }
      } else if (declared !== null && declared !== asset.downloadBytes) {
        await response.body.cancel();
        throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', {
          stage: 'download',
          reason: 'content_length_mismatch',
          declaredBytes: declared,
          expectedBytes: asset.downloadBytes,
        });
      }
      const progressTotal = declared ?? asset.downloadBytes;
      const reader = response.body.getReader();
      const sha256Hash = expectedSha256 ? createHash('sha256') : undefined;
      const sriHash = expectedSri ? createHash(expectedSri.algorithm) : undefined;
      let size = 0;
      try {
        const output = await open(file, 'wx', 0o600);
        try {
          progress(0, progressTotal);
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > sizeLimit) {
              throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', {
                stage: 'download',
                reason: 'download_size_exceeded',
                receivedBytes: size,
                sizeLimit,
              });
            }
            sha256Hash?.update(value);
            sriHash?.update(value);
            await output.writeFile(value);
            progress(size, progressTotal);
          }
        } finally {
          await output.close();
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      if (boundedMode) {
        if (size <= 0 || (declared !== null && size !== declared)) {
          throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', {
            stage: 'download',
            reason: 'download_size_mismatch',
            receivedBytes: size,
            ...(declared !== null ? { declaredBytes: declared } : {}),
          });
        }
      } else if (size !== asset.downloadBytes) {
        throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', {
          stage: 'download',
          reason: 'download_size_mismatch',
          receivedBytes: size,
          expectedBytes: asset.downloadBytes,
        });
      }
      if (expectedSha256 && sha256Hash!.digest('hex') !== expectedSha256) {
        throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', { stage: 'download', reason: 'sha256_mismatch' });
      }
      if (expectedSri && sriHash!.digest('base64') !== expectedSri.digest) {
        throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED', { stage: 'download', reason: 'sri_mismatch' });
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
