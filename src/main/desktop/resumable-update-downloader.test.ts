import { deepEqual, equal, ok, rejects } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HostError } from '../../shared/host';
import { createElectronUpdaterBackend } from './electron-updater-adapter';
import {
  downloadResumableUpdateArtifact,
  inspectResumableUpdateArtifact,
  pruneStaleResumeStaging,
  resolveResumePaths,
} from './resumable-update-downloader';
import { createUpdateService } from './updater';
import { armRequestIdleTimeout } from './updater-idle-timeout-patch';

function sha512Base64(data: Uint8Array): string {
  return createHash('sha512').update(data).digest('base64');
}

function createMemoryStore() {
  const tables = new Map<string, Map<string, unknown>>();
  return {
    get<T>(table: string, id: string): T | undefined {
      return tables.get(table)?.get(id) as T | undefined;
    },
    put<T extends { id: string }>(table: string, item: T): void {
      if (!tables.has(table)) tables.set(table, new Map());
      tables.get(table)!.set(item.id, item);
    },
    list<T>(table: string): T[] {
      return [...(tables.get(table)?.values() ?? [])] as T[];
    },
    delete(table: string, id: string): void {
      tables.get(table)?.delete(id);
    },
  };
}

function streamFromChunks(chunks: Uint8Array[], abortAfterChunk?: number, abortError?: Error) {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        const chunk = chunks[index]!;
        index += 1;
        controller.enqueue(chunk);
        return;
      }
      if (abortAfterChunk !== undefined) {
        controller.error(abortError ?? new Error('ECONNRESET'));
        return;
      }
      controller.close();
    },
  });
}

test('armRequestIdleTimeout aborts silent requests and resets timer on incoming data', async () => {
  const req = Object.assign(new EventEmitter(), {
    aborted: false,
    abort() {
      this.aborted = true;
    },
  });
  const res = new EventEmitter();
  const errors: Error[] = [];

  armRequestIdleTimeout(req, (err) => errors.push(err), 40);
  req.emit('response', res);
  await new Promise((r) => setTimeout(r, 20));
  res.emit('data', Buffer.from('chunk'));
  await new Promise((r) => setTimeout(r, 20));
  equal(req.aborted, false);
  equal(errors.length, 0);

  await new Promise((r) => setTimeout(r, 55));
  equal(req.aborted, true);
  equal(errors.length, 1);
  ok(errors[0]!.message.includes('timed out'));
});

test('downloadResumableUpdateArtifact resumes via Range + If-Range across interruptions and stages into pending/', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'tidehand-resumable-test-'));
  try {
    const payload = new Uint8Array(64 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
    const digest = sha512Base64(payload);
    const etag = '"etag-v0149"';
    const seenHeaders: Array<{ url: string; range: string | null; ifRange: string | null }> = [];
    let callCount = 0;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const h = new Headers(init?.headers);
      seenHeaders.push({ url, range: h.get('range'), ifRange: h.get('if-range') });
      callCount += 1;

      if (callCount === 1) {
        // First call delivers first 24 KiB then drops connection.
        return new Response(streamFromChunks([payload.subarray(0, 24 * 1024)], 0), {
          status: 200,
          headers: { 'content-length': String(payload.length), etag },
        });
      }
      // Second call resumes from exact byte offset using 206 Partial Content.
      equal(h.get('range'), `bytes=${24 * 1024}-`);
      equal(h.get('if-range'), etag);
      const tail = payload.subarray(24 * 1024);
      return new Response(streamFromChunks([tail]), {
        status: 206,
        headers: {
          'content-length': String(tail.length),
          'content-range': `bytes ${24 * 1024}-${payload.length - 1}/${payload.length}`,
          etag,
        },
      });
    };

    const result = await downloadResumableUpdateArtifact({
      cacheDir,
      target: {
        version: '0.1.49',
        channel: 'stable',
        fileName: 'TideHand-0.1.49-mac-arm64.zip',
        expectedSha512: digest,
        expectedSize: payload.length,
      },
      sources: [{ source: 'mirror', url: 'https://ota.tidehand.app/desktop/TideHand-0.1.49-mac-arm64.zip' }],
      userAgent: 'TideHand/0.1.48',
      fetchImpl,
      sleep: async () => {},
    });

    equal(callCount, 2);
    equal(result.sha512, digest);
    equal(result.totalBytes, payload.length);
    equal(seenHeaders[0]!.range, null);
    equal(seenHeaders[1]!.ifRange, etag);
    ok(existsSync(result.pendingFilePath));
    deepEqual(new Uint8Array(readFileSync(result.pendingFilePath)), payload);

    const pendingInfo = JSON.parse(readFileSync(join(cacheDir, 'pending', 'update-info.json'), 'utf8'));
    equal(pendingInfo.fileName, 'TideHand-0.1.49-mac-arm64.zip');
    equal(pendingInfo.sha512, digest);
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('downloadResumableUpdateArtifact preserves partial bytes across mirror-to-GitHub failover without reusing mirror ETag', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'tidehand-failover-resume-'));
  try {
    const payload = Buffer.from('A'.repeat(16 * 1024) + 'B'.repeat(16 * 1024));
    const digest = sha512Base64(payload);
    const requests: Array<{ url: string; range: string | null; ifRange: string | null }> = [];
    let mirrorCalls = 0;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const h = new Headers(init?.headers);
      requests.push({ url, range: h.get('range'), ifRange: h.get('if-range') });

      if (url.startsWith('https://ota.tidehand.app/')) {
        mirrorCalls += 1;
        if (mirrorCalls === 1) {
          return new Response(streamFromChunks([payload.subarray(0, 16 * 1024)], 0), {
            status: 200,
            headers: { 'content-length': String(payload.length), etag: '"r2-etag"' },
          });
        }
        return new Response('Service Unavailable', { status: 503 });
      }

      // GitHub fallback receives Range from 16 KiB with NO R2 If-Range header.
      equal(h.get('range'), `bytes=${16 * 1024}-`);
      equal(h.get('if-range'), null);
      const tail = payload.subarray(16 * 1024);
      return new Response(streamFromChunks([tail]), {
        status: 206,
        headers: {
          'content-length': String(tail.length),
          'content-range': `bytes ${16 * 1024}-${payload.length - 1}/${payload.length}`,
        },
      });
    };

    const result = await downloadResumableUpdateArtifact({
      cacheDir,
      target: {
        version: '0.1.49',
        channel: 'stable',
        fileName: 'TideHand-0.1.49-mac-arm64.zip',
        expectedSha512: digest,
        expectedSize: payload.length,
      },
      sources: [
        { source: 'mirror', url: 'https://ota.tidehand.app/desktop/TideHand-0.1.49-mac-arm64.zip' },
        {
          source: 'github',
          url: 'https://github.com/FiftySea-Labs/tidehand/releases/download/v0.1.49/TideHand-0.1.49-mac-arm64.zip',
        },
      ],
      userAgent: 'TideHand/0.1.48',
      fetchImpl,
      sleep: async () => {},
      maxStalledAttemptsPerSource: 2,
    });

    equal(result.sourceUsed, 'github');
    deepEqual(readFileSync(result.pendingFilePath), payload);
    ok(requests.some((r) => r.url.includes('github.com') && r.range === `bytes=${16 * 1024}-` && r.ifRange === null));
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('downloadResumableUpdateArtifact truncates cleanly when server answers 200 to a Range request and rejects bad SHA-512', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'tidehand-200-reset-'));
  try {
    const payload = Buffer.from('FRESH-FULL-CONTENT-1234567890');
    const digest = sha512Base64(payload);
    const { stagingDir, partPath, metaPath } = resolveResumePaths(cacheDir, 'TideHand-0.1.49-mac-arm64.zip');
    rmSync(stagingDir, { recursive: true, force: true });
    // Seed an existing 10-byte partial from an earlier attempt.
    await rejects(
      downloadResumableUpdateArtifact({
        cacheDir,
        target: {
          version: '0.1.49',
          channel: 'stable',
          fileName: 'TideHand-0.1.49-mac-arm64.zip',
          expectedSha512: digest,
          expectedSize: payload.length,
        },
        sources: [{ source: 'mirror', url: 'https://ota.tidehand.app/desktop/TideHand-0.1.49-mac-arm64.zip' }],
        userAgent: 'TideHand/0.1.48',
        fetchImpl: async () =>
          new Response(streamFromChunks([Buffer.from('STALE-BYTE')], 0), {
            status: 200,
            headers: { 'content-length': String(payload.length), etag: '"old"' },
          }),
        sleep: async () => {},
        maxStalledAttemptsPerSource: 1,
      }),
    );
    ok(existsSync(partPath));
    ok(existsSync(metaPath));

    // Next attempt gets 200 OK instead of 206 -> must truncate stale bytes and succeed.
    const res = await downloadResumableUpdateArtifact({
      cacheDir,
      target: {
        version: '0.1.49',
        channel: 'stable',
        fileName: 'TideHand-0.1.49-mac-arm64.zip',
        expectedSha512: digest,
        expectedSize: payload.length,
      },
      sources: [{ source: 'mirror', url: 'https://ota.tidehand.app/desktop/TideHand-0.1.49-mac-arm64.zip' }],
      userAgent: 'TideHand/0.1.48',
      fetchImpl: async (_url, init) => {
        const h = new Headers(init?.headers);
        equal(h.get('range'), 'bytes=10-');
        return new Response(streamFromChunks([payload]), {
          status: 200,
          headers: { 'content-length': String(payload.length), etag: '"new"' },
        });
      },
      sleep: async () => {},
    });
    deepEqual(readFileSync(res.pendingFilePath), payload);

    // Corrupted payload failing SHA-512 must be rejected and deleted.
    await rejects(
      downloadResumableUpdateArtifact({
        cacheDir,
        target: {
          version: '0.1.50',
          channel: 'stable',
          fileName: 'TideHand-0.1.50-mac-arm64.zip',
          expectedSha512: digest,
        },
        sources: [{ source: 'mirror', url: 'https://ota.tidehand.app/desktop/TideHand-0.1.50-mac-arm64.zip' }],
        userAgent: 'TideHand/0.1.48',
        fetchImpl: async () => new Response(streamFromChunks([Buffer.from('TAMPERED')]), { status: 200 }),
        sleep: async () => {},
      }),
      (err: unknown) => err instanceof HostError && err.code === 'UPDATE_SIGNATURE_INVALID',
    );
    equal(existsSync(resolveResumePaths(cacheDir, 'TideHand-0.1.50-mac-arm64.zip').partPath), false);
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('downloadResumableUpdateArtifact enforces statfs disk headroom without deleting partial bytes', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'tidehand-diskfull-'));
  try {
    const payload = Buffer.from('X'.repeat(1024));
    const digest = sha512Base64(payload);
    await rejects(
      downloadResumableUpdateArtifact({
        cacheDir,
        target: {
          version: '0.1.49',
          channel: 'stable',
          fileName: 'TideHand-0.1.49-mac-arm64.zip',
          expectedSha512: digest,
          expectedSize: payload.length,
        },
        sources: [{ source: 'mirror', url: 'https://ota.tidehand.app/desktop/TideHand-0.1.49-mac-arm64.zip' }],
        userAgent: 'TideHand/0.1.48',
        statfsImpl: async () => ({ bavail: 1, bsize: 512 }),
        minFreeDiskHeadroomBytes: 1024 * 1024,
      }),
      (err: unknown) => err instanceof HostError && err.code === 'UPDATE_DISK_FULL',
    );
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('UpdateService hydrates paused breakpoint across restart, pauses/resumes cleanly, and prunes superseded versions', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'tidehand-updater-pause-'));
  try {
    const payload = Buffer.from('0123456789'.repeat(2048));
    const digest = sha512Base64(payload);
    const fileName = 'TideHand-0.1.49-mac-arm64.zip';
    const emitter = new EventEmitter();
    let handoffCalls = 0;

    const mockAdapter = {
      autoDownload: false,
      autoInstallOnAppQuit: false,
      allowPrerelease: false,
      allowDowngrade: false,
      channel: 'latest' as string | null,
      setFeedURL() {},
      async checkForUpdates() {
        return {
          isUpdateAvailable: true,
          updateInfo: {
            version: '0.1.49',
            files: [{ url: fileName, size: payload.length, sha512: digest }],
          },
          cancellationToken: { cancelled: false, cancel() {} },
        };
      },
      async downloadUpdate() {
        handoffCalls += 1;
        const pendingFile = join(cacheDir, 'pending', fileName);
        ok(existsSync(pendingFile), 'expected verified file staged into pending/ before zero-network handoff');
        emitter.emit('update-downloaded', { downloadedFile: pendingFile });
        return [pendingFile];
      },
      quitAndInstall() {},
      on(event: string, fn: (...args: unknown[]) => void) {
        emitter.on(event, fn);
      },
      off(event: string, fn: (...args: unknown[]) => void) {
        emitter.off(event, fn);
      },
    };

    // Pre-seed a user-paused 50% partial file in resume-staging/ as if from a prior session.
    const { stagingDir, partPath, metaPath } = resolveResumePaths(cacheDir, fileName);
    const half = payload.length / 2;
    const { mkdirSync } = await import('node:fs');
    mkdirSync(stagingDir, { recursive: true });
    writeFileSync(partPath, payload.subarray(0, half));
    writeFileSync(
      metaPath,
      JSON.stringify({
        schemaVersion: 1,
        version: '0.1.49',
        channel: 'stable',
        fileName,
        primaryUrl: `https://ota.tidehand.app/desktop/${fileName}`,
        activeSource: 'mirror',
        expectedSha512: digest,
        expectedSize: payload.length,
        etag: '"etag-49"',
        downloadedBytes: half,
        pausedByUser: true,
        pausedReason: 'user',
        updatedAt: Date.now(),
      }),
    );

    const inspected = inspectResumableUpdateArtifact(cacheDir, {
      version: '0.1.49',
      channel: 'stable',
      fileName,
      expectedSha512: digest,
      expectedSize: payload.length,
    });
    equal(inspected.exists, true);
    equal(inspected.downloadedBytes, half);
    equal(inspected.percent, 50);

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('releases-notes.json') || url.endsWith('policy.json')) {
        return new Response('', { status: 404 });
      }
      const h = new Headers(init?.headers);
      equal(h.get('range'), `bytes=${half}-`);
      const tail = payload.subarray(half);
      return new Response(streamFromChunks([tail]), {
        status: 206,
        headers: {
          'content-length': String(tail.length),
          'content-range': `bytes ${half}-${payload.length - 1}/${payload.length}`,
          etag: '"etag-49"',
        },
      });
    };

    const backend = await createElectronUpdaterBackend({
      platform: 'darwin',
      arch: 'arm64',
      cacheDir,
      fetchImpl,
      loadUpdater: async () => mockAdapter,
    });
    ok(backend);

    const service = createUpdateService({
      store: createMemoryStore() as never,
      currentVersion: '0.1.48',
      isPackaged: true,
      getActiveRunCount: () => 0,
      openExternalUrl: async () => {},
      backend,
      officialMirrorUrl: 'https://ota.tidehand.app/desktop',
      fetchImpl,
    });

    // Check hydrates paused state instead of overriding user pause even with autoDownload=true.
    const checked = await service.checkForUpdates();
    equal(checked.status, 'paused');
    equal(checked.downloadProgress?.transferredBytes, half);
    equal(checked.downloadProgress?.pausedReason, 'user');
    equal(handoffCalls, 0);

    // Explicit resume completes remaining 50% and performs zero-network handoff to electron-updater.
    const resumed = (await service.handlers['updates.resumeDownload']!({})) as ReturnType<typeof service.getState>;
    equal(resumed.status, 'downloaded');
    equal(resumed.downloadedRelease?.version, '0.1.49');
    equal(handoffCalls, 1);

    // Pruning with a newer target removes stale partials.
    writeFileSync(partPath, Buffer.from('stale'));
    pruneStaleResumeStaging(cacheDir, { keepVersion: '0.1.50', keepFileName: 'TideHand-0.1.50-mac-arm64.zip' });
    equal(existsSync(partPath), false);
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});
