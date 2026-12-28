import { equal, ok } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  BASE_VERSION_MARKER_FILE,
  parseManifestArtifactDigest,
  prewarmUpdateCacheBaseline,
  readUpdateCacheBaselineMarker,
  reconcileUpdateCacheBaseline,
  recordUpdateCacheBaseline,
  resolveBaselineArtifactTarget,
} from './update-cache-prewarm';

test('reconcileUpdateCacheBaseline evicts stale update.zip on version mismatch and keeps matching baseline', () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'tidehand-prewarm-reconcile-'));
  try {
    writeFileSync(join(cacheDir, 'update.zip'), 'old-zip-bytes');
    writeFileSync(join(cacheDir, 'current.blockmap'), 'old-bm');
    recordUpdateCacheBaseline(cacheDir, '0.1.35', 'update.zip');

    // Matching version keeps cached baseline intact.
    const same = reconcileUpdateCacheBaseline({ cacheDir, currentVersion: '0.1.35', platform: 'darwin' });
    equal(same.evicted, false);
    equal(existsSync(join(cacheDir, 'update.zip')), true);

    // Mismatched version (e.g. manual DMG upgrade to 0.1.38) evicts stale cache.
    const stale = reconcileUpdateCacheBaseline({ cacheDir, currentVersion: '0.1.38', platform: 'darwin' });
    equal(stale.evicted, true);
    equal(stale.previousVersion, '0.1.35');
    equal(existsSync(join(cacheDir, 'update.zip')), false);
    equal(existsSync(join(cacheDir, 'current.blockmap')), false);
    equal(existsSync(join(cacheDir, BASE_VERSION_MARKER_FILE)), false);
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('parseManifestArtifactDigest extracts version, sha512, and size for platform artifact', () => {
  const yaml = [
    'version: 0.1.38',
    'files:',
    '  - url: TideHand-0.1.38-mac-x64.zip',
    '    sha512: X64DIGEST==',
    '    size: 100',
    '  - url: TideHand-0.1.38-mac-arm64.zip',
    '    sha512: ARM64DIGEST==',
    '    size: 200',
    'releaseDate: 2026-12-27T00:00:00.000Z',
  ].join('\n');

  const hit = parseManifestArtifactDigest(yaml, 'TideHand-0.1.38-mac-arm64.zip');
  ok(hit);
  equal(hit.version, '0.1.38');
  equal(hit.sha512, 'ARM64DIGEST==');
  equal(hit.size, 200);
  equal(parseManifestArtifactDigest(yaml, 'TideHand-0.1.38-mac-universal.zip'), null);
});

test('prewarmUpdateCacheBaseline performs resumable Range download, verifies SHA-512, and commits baseline + blockmap', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'tidehand-prewarm-run-'));
  try {
    const payload = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz');
    const sha512 = createHash('sha512').update(payload).digest('base64');
    const target = resolveBaselineArtifactTarget('darwin', 'arm64', '0.1.38', 'stable');
    ok(target);

    // Seed partial `.prewarm` file to test HTTP Range resumption.
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, 'update.zip.prewarm'), payload.subarray(0, 10));

    let sawRangeHeader = '';
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/latest-mac.yml')) {
        return new Response(
          `version: 0.1.38\nfiles:\n  - url: ${target.artifactName}\n    sha512: ${sha512}\n    size: ${payload.byteLength}\n`,
          { status: 200 },
        );
      }
      if (url.endsWith(`/${target.artifactName}`)) {
        sawRangeHeader = String((init?.headers as Record<string, string>)?.range ?? '');
        const slice = payload.subarray(10);
        return new Response(slice, {
          status: 206,
          headers: { 'content-range': `bytes 10-${payload.byteLength - 1}/${payload.byteLength}` },
        });
      }
      if (url.endsWith(`/${target.blockmapName}`)) {
        return new Response(Buffer.from('mock-blockmap-gz'), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const res = await prewarmUpdateCacheBaseline({
      cacheDir,
      currentVersion: '0.1.38',
      channel: 'stable',
      mirrorUrl: 'https://ota.tidehand.app/desktop',
      platform: 'darwin',
      arch: 'arm64',
      fetchImpl,
    });

    equal(res.status, 'prewarmed');
    equal(sawRangeHeader, 'bytes=10-');
    equal(readFileSync(join(cacheDir, 'update.zip')).equals(payload), true);
    equal(readFileSync(join(cacheDir, 'current.blockmap'), 'utf8'), 'mock-blockmap-gz');
    equal(readUpdateCacheBaselineMarker(cacheDir)?.version, '0.1.38');

    // Second run short-circuits immediately as already_ready.
    const second = await prewarmUpdateCacheBaseline({
      cacheDir,
      currentVersion: '0.1.38',
      channel: 'stable',
      mirrorUrl: 'https://ota.tidehand.app/desktop',
      platform: 'darwin',
      arch: 'arm64',
      fetchImpl: async () => {
        throw new Error('should not fetch when already ready');
      },
    });
    equal(second.status, 'already_ready');
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('prewarmUpdateCacheBaseline rejects SHA-512 mismatch and skips when a real download is in flight', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'tidehand-prewarm-fail-'));
  try {
    const skipped = await prewarmUpdateCacheBaseline({
      cacheDir,
      currentVersion: '0.1.38',
      channel: 'stable',
      mirrorUrl: 'https://ota.tidehand.app/desktop',
      platform: 'darwin',
      arch: 'arm64',
      isDownloadInFlight: () => true,
      fetchImpl: async () => {
        throw new Error('should not fetch while download in flight');
      },
    });
    equal(skipped.status, 'skipped');
    equal(skipped.reason, 'download_in_flight');

    const badFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/latest-mac.yml')) {
        return new Response(
          'version: 0.1.38\nfiles:\n  - url: TideHand-0.1.38-mac-arm64.zip\n    sha512: BADHASH==\n    size: 5\n',
          { status: 200 },
        );
      }
      return new Response('hello', { status: 200 });
    };
    const badRes = await prewarmUpdateCacheBaseline({
      cacheDir,
      currentVersion: '0.1.38',
      channel: 'stable',
      mirrorUrl: 'https://ota.tidehand.app/desktop',
      platform: 'darwin',
      arch: 'arm64',
      fetchImpl: badFetch,
    });
    equal(badRes.status, 'skipped');
    equal(badRes.reason, 'sha512_mismatch');
    equal(existsSync(join(cacheDir, 'update.zip')), false);
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});
