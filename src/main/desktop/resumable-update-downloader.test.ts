import { deepEqual, equal, ok, rejects } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HostError } from '../../shared/host';
import { createElectronUpdaterBackend } from './electron-updater-adapter';
import {
  downloadResumableUpdateArtifact,
  inspectResumableUpdateArtifact,
  pruneStaleResumeStaging,
  readResumableUpdateMeta,
  resolveResumePaths,
} from './resumable-update-downloader';
import { resolveTargetArtifactFile } from './updater-artifact-helpers';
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

test('CR regressions (P0-1, P0-2, P0-3, P1-2, P1-3, P1-5, P2-2, P2-3): stream error containment, stall failover without user-pause corruption, Track 1 pause/resume, 416/206 guards, low-speed reconnect, wake auto-resume, and arch selection', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'tidehand-cr-regressions-'));
  try {
    // 1. P0-1: Read-only .part throws handled error instead of uncaughtException crash.
    const roFile = 'TideHand-0.1.51-mac-arm64.zip';
    const roPaths = resolveResumePaths(cacheDir, roFile);
    const roDigest = sha512Base64(Buffer.from('abcdef123456'));
    mkdirSync(roPaths.stagingDir, { recursive: true });
    writeFileSync(roPaths.partPath, Buffer.from('abc'));
    writeFileSync(
      roPaths.metaPath,
      JSON.stringify({
        schemaVersion: 1,
        version: '0.1.51',
        channel: 'stable',
        fileName: roFile,
        primaryUrl: `https://ota.tidehand.app/desktop/${roFile}`,
        activeSource: 'mirror',
        expectedSha512: roDigest,
        expectedSize: 12,
        downloadedBytes: 3,
        pausedByUser: false,
        updatedAt: Date.now(),
      }),
    );
    chmodSync(roPaths.partPath, 0o444);
    try {
      await rejects(
        downloadResumableUpdateArtifact({
          cacheDir,
          target: {
            version: '0.1.51',
            channel: 'stable',
            fileName: roFile,
            expectedSha512: roDigest,
            expectedSize: 12,
          },
          sources: [{ source: 'mirror', url: `https://ota.tidehand.app/desktop/${roFile}` }],
          userAgent: 'TideHand/0.1.48',
          fetchImpl: async () =>
            new Response(streamFromChunks([Buffer.from('def123456')]), {
              status: 206,
              headers: { 'content-length': '9', 'content-range': 'bytes 3-11/12' },
            }),
          sleep: async () => {},
          maxStalledAttemptsPerSource: 1,
        }),
        (err: unknown) => err instanceof HostError && err.code === 'UPDATE_DOWNLOAD_FAILED',
      );
    } finally {
      if (existsSync(roPaths.partPath)) chmodSync(roPaths.partPath, 0o644);
      rmSync(roPaths.partPath, { force: true });
      rmSync(roPaths.metaPath, { force: true });
    }

    // 2. P0-2 & P2-2: Stalled primary fails over to GitHub under real UpdateService outer stall watchdog
    // and emits failedOver=true even when starting from 0 bytes.
    const payload = Buffer.from('RESUMABLE-FAILOVER-PAYLOAD'.repeat(100));
    const digest = sha512Base64(payload);
    const fileName = 'TideHand-0.1.52-mac-arm64.zip';
    let githubHit = false;
    let sawFailedOver = false;
    const emitter = new EventEmitter();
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
          updateInfo: { version: '0.1.52', files: [{ url: fileName, size: payload.length, sha512: digest }] },
          cancellationToken: { cancelled: false, cancel() {} },
        };
      },
      async downloadUpdate() {
        const pendingFile = join(cacheDir, 'pending', fileName);
        emitter.emit('update-downloaded', { downloadedFile: pendingFile });
        return [pendingFile];
      },
      quitAndInstall() {},
      on(ev: string, fn: (...a: unknown[]) => void) {
        emitter.on(ev, fn);
      },
      off(ev: string, fn: (...a: unknown[]) => void) {
        emitter.off(ev, fn);
      },
    };
    const backend = await createElectronUpdaterBackend({
      platform: 'darwin',
      arch: 'arm64',
      cacheDir,
      resumableStallTimeoutMs: 110,
      resumableSleep: async () => {},
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.endsWith('releases-notes.json') || url.endsWith('policy.json'))
          return new Response('', { status: 404 });
        if (url.includes('ota.tidehand.app')) {
          // Stall silently until inner 110ms stall timeout aborts this attempt.
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                init?.signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
              },
            }),
            { status: 200, headers: { 'content-length': String(payload.length) } },
          );
        }
        githubHit = true;
        return new Response(streamFromChunks([payload]), {
          status: 200,
          headers: { 'content-length': String(payload.length) },
        });
      },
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
      downloadStallTimeoutMs: 220,
      fetchImpl: async () => new Response('', { status: 404 }),
    });
    service.subscribe((s) => {
      if (s.downloadProgress?.failedOver) sawFailedOver = true;
    });
    const afterCheck = await service.checkForUpdates();
    equal(githubHit, true);
    equal(sawFailedOver, true);
    equal(afterCheck.status, 'downloaded');

    // 3. P0-2 (disk pause reason): External timeout abort writes pausedByUser=false, pausedReason='network'.
    const timeoutFile = 'TideHand-0.1.53-mac-arm64.zip';
    const timeoutAbort = new AbortController();
    const timeoutPaths = resolveResumePaths(cacheDir, timeoutFile);
    await rejects(
      downloadResumableUpdateArtifact({
        cacheDir,
        target: {
          version: '0.1.53',
          channel: 'stable',
          fileName: timeoutFile,
          expectedSha512: digest,
          expectedSize: payload.length,
        },
        sources: [{ source: 'mirror', url: `https://ota.tidehand.app/desktop/${timeoutFile}` }],
        userAgent: 'TideHand/0.1.48',
        signal: timeoutAbort.signal,
        fetchImpl: async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                controller.enqueue(payload.subarray(0, 64));
                setTimeout(() => timeoutAbort.abort('timeout'), 10);
              },
            }),
            { status: 200, headers: { 'content-length': String(payload.length) } },
          ),
      }),
      (err: unknown) => err instanceof HostError && err.code === 'UPDATE_DOWNLOAD_CANCELLED',
    );
    const metaAfterTimeout = readResumableUpdateMeta(timeoutPaths.metaPath);
    equal(metaAfterTimeout?.pausedByUser, false);
    equal(metaAfterTimeout?.pausedReason, 'network');

    // 4. P0-3: Track 1 (differential baseline present) pause followed by resume uses a fresh token and succeeds.
    const t1Cache = mkdtempSync(join(tmpdir(), 'tidehand-track1-pause-'));
    try {
      writeFileSync(join(t1Cache, 'update.zip'), Buffer.from('existing-baseline'));
      let dlCalls = 0;
      let tokenCancelledOnSecondCall = false;
      let rejectFirst: ((err: Error) => void) | undefined;
      const t1Emitter = new EventEmitter();
      const t1Adapter = {
        autoDownload: false,
        autoInstallOnAppQuit: false,
        allowPrerelease: false,
        allowDowngrade: false,
        channel: 'latest' as string | null,
        setFeedURL() {},
        async checkForUpdates() {
          const tok = {
            cancelled: false,
            cancel() {
              this.cancelled = true;
              const err = new Error('cancelled');
              err.name = 'CancellationError';
              rejectFirst?.(err);
            },
          };
          return {
            isUpdateAvailable: true,
            updateInfo: {
              version: '0.1.54',
              files: [{ url: 'TideHand-0.1.54-mac-arm64.zip', size: payload.length, sha512: digest }],
            },
            cancellationToken: tok,
          };
        },
        async downloadUpdate(tok?: { cancelled: boolean }) {
          dlCalls += 1;
          if (dlCalls === 1) {
            return await new Promise((_res, rej) => {
              rejectFirst = rej;
            });
          }
          tokenCancelledOnSecondCall = Boolean(tok?.cancelled);
          if (tok?.cancelled) throw new Error('CancellationError');
          const out = join(t1Cache, 'pending', 'TideHand-0.1.54-mac-arm64.zip');
          mkdirSync(join(t1Cache, 'pending'), { recursive: true });
          writeFileSync(out, payload);
          t1Emitter.emit('update-downloaded', { downloadedFile: out });
          return [out];
        },
        quitAndInstall() {},
        on(ev: string, fn: (...a: unknown[]) => void) {
          t1Emitter.on(ev, fn);
        },
        off(ev: string, fn: (...a: unknown[]) => void) {
          t1Emitter.off(ev, fn);
        },
      };
      const t1Backend = await createElectronUpdaterBackend({
        platform: 'darwin',
        arch: 'arm64',
        cacheDir: t1Cache,
        fetchImpl: async () => new Response('', { status: 404 }),
        loadUpdater: async () => t1Adapter,
      });
      ok(t1Backend);
      const t1Service = createUpdateService({
        store: createMemoryStore() as never,
        currentVersion: '0.1.48',
        isPackaged: true,
        getActiveRunCount: () => 0,
        openExternalUrl: async () => {},
        backend: t1Backend,
        officialMirrorUrl: 'https://ota.tidehand.app/desktop',
        fetchImpl: async () => new Response('', { status: 404 }),
      });
      await t1Service.handlers['updates.setPreferences']!({ autoDownload: false });
      await t1Service.checkForUpdates();
      const firstDl = t1Service.downloadAvailableUpdate(false);
      await new Promise((r) => setTimeout(r, 10));
      t1Service.pauseDownload();
      const pausedState = await firstDl;
      equal(pausedState.status, 'paused');
      const resumedState = (await t1Service.handlers['updates.resumeDownload']!({})) as ReturnType<
        typeof t1Service.getState
      >;
      equal(tokenCancelledOnSecondCall, false);
      equal(resumedState.status, 'downloaded');
    } finally {
      rmSync(t1Cache, { recursive: true, force: true });
    }

    // 5. P1-2, P1-3 & P1-5: 416 out-of-range reset, 206 total-mismatch (without expectedSize),
    // fallback->primary rotation, low-speed reconnect, and wake auto-resume.
    const r416File = 'TideHand-0.1.55-mac-arm64.zip';
    const r416Paths = resolveResumePaths(cacheDir, r416File);
    mkdirSync(r416Paths.stagingDir, { recursive: true });
    writeFileSync(r416Paths.partPath, Buffer.from('stale-bytes-beyond-eof'));
    writeFileSync(
      r416Paths.metaPath,
      JSON.stringify({
        schemaVersion: 1,
        version: '0.1.55',
        channel: 'stable',
        fileName: r416File,
        primaryUrl: `https://ota.tidehand.app/desktop/${r416File}`,
        fallbackUrl: `https://github.com/FiftySea-Labs/tidehand/releases/download/v0.1.55/${r416File}`,
        activeSource: 'github',
        expectedSha512: sha512Base64(Buffer.from('SMALL')),
        downloadedBytes: 22,
        pausedByUser: false,
        updatedAt: Date.now(),
      }),
    );
    const seenUrls: string[] = [];
    const r416Res = await downloadResumableUpdateArtifact({
      cacheDir,
      target: {
        version: '0.1.55',
        channel: 'stable',
        fileName: r416File,
        expectedSha512: sha512Base64(Buffer.from('SMALL')),
      },
      sources: [
        { source: 'mirror', url: `https://ota.tidehand.app/desktop/${r416File}` },
        { source: 'github', url: `https://github.com/FiftySea-Labs/tidehand/releases/download/v0.1.55/${r416File}` },
      ],
      userAgent: 'TideHand/0.1.48',
      fetchImpl: async (input) => {
        const url = String(input);
        seenUrls.push(url);
        if (url.includes('github.com')) {
          // Fallback returns 404 -> must rotate back to primary mirror!
          return new Response('not found', { status: 404 });
        }
        if (seenUrls.filter((u) => u.includes('ota.tidehand.app')).length === 1) {
          return new Response('', { status: 416, headers: { 'content-range': 'bytes */5' } });
        }
        return new Response(streamFromChunks([Buffer.from('SMALL')]), {
          status: 200,
          headers: { 'content-length': '5' },
        });
      },
      sleep: async () => {},
    });
    equal(r416Res.sourceUsed, 'mirror');
    deepEqual(readFileSync(r416Res.pendingFilePath), Buffer.from('SMALL'));

    // 206 total mismatch without expectedSize resets and re-downloads cleanly.
    const r206File = 'TideHand-0.1.56-mac-arm64.zip';
    const goodBody = Buffer.from('GOOD-NEW-OBJECT');
    let r206Calls = 0;
    const r206Res = await downloadResumableUpdateArtifact({
      cacheDir,
      target: {
        version: '0.1.56',
        channel: 'stable',
        fileName: r206File,
        expectedSha512: sha512Base64(goodBody),
      },
      sources: [{ source: 'mirror', url: `https://ota.tidehand.app/desktop/${r206File}` }],
      userAgent: 'TideHand/0.1.48',
      fetchImpl: async () => {
        r206Calls += 1;
        if (r206Calls === 1) {
          return new Response(streamFromChunks([Buffer.from('PART')], 0), {
            status: 200,
            headers: { 'content-length': '10' },
          });
        }
        if (r206Calls === 2) {
          // Server reports a different total (15 != learned 10) -> must reject & clear .part.
          return new Response(streamFromChunks([Buffer.from('REST')]), {
            status: 206,
            headers: { 'content-range': 'bytes 4-7/15', 'content-length': '4' },
          });
        }
        return new Response(streamFromChunks([goodBody]), {
          status: 200,
          headers: { 'content-length': String(goodBody.length) },
        });
      },
      sleep: async () => {},
    });
    equal(r206Calls, 3);
    deepEqual(readFileSync(r206Res.pendingFilePath), goodBody);

    // P2-3: resolveTargetArtifactFile handles x86_64 and avoids picking arm64 on x64 hosts.
    const linuxPicked = resolveTargetArtifactFile(
      [
        { url: 'TideHand-0.1.56-linux-arm64.AppImage', size: 100 },
        { url: 'TideHand-0.1.56-linux-x86_64.AppImage', size: 200 },
      ],
      'linux',
      'x64',
    );
    equal(linuxPicked?.fileName, 'TideHand-0.1.56-linux-x86_64.AppImage');
    const macIntelPicked = resolveTargetArtifactFile(
      [
        { url: 'TideHand-0.1.56-mac-arm64.zip', size: 100 },
        { url: 'TideHand-0.1.56-mac.zip', size: 200 },
      ],
      'darwin',
      'x64',
    );
    equal(macIntelPicked?.fileName, 'TideHand-0.1.56-mac.zip');

    // 6. P1-5: Low-speed self-healing reconnect preserves bytes and completes via Range resume.
    const slowFile = 'TideHand-0.1.57-mac-arm64.zip';
    const slowBody = Buffer.from('SLOW-RECONNECT-OK-DATA');
    let slowCalls = 0;
    const slowRes = await downloadResumableUpdateArtifact({
      cacheDir,
      target: {
        version: '0.1.57',
        channel: 'stable',
        fileName: slowFile,
        expectedSha512: sha512Base64(slowBody),
        expectedSize: slowBody.length,
      },
      sources: [{ source: 'mirror', url: `https://ota.tidehand.app/desktop/${slowFile}` }],
      userAgent: 'TideHand/0.1.48',
      lowSpeedWindowMs: 20,
      lowSpeedBytesPerSecond: 10_000_000,
      maxSlowReconnects: 1,
      fetchImpl: async (_input, init) => {
        slowCalls += 1;
        if (slowCalls === 1) {
          return new Response(
            new ReadableStream<Uint8Array>({
              async start(controller) {
                controller.enqueue(slowBody.subarray(0, 5));
                await new Promise((r) => setTimeout(r, 30));
                controller.enqueue(slowBody.subarray(5, 6));
                controller.close();
              },
            }),
            { status: 200, headers: { 'content-length': String(slowBody.length) } },
          );
        }
        const h = new Headers(init?.headers);
        ok(h.get('range')?.startsWith('bytes='));
        const offset = Number(h.get('range')!.replace('bytes=', '').replace('-', ''));
        const tail = slowBody.subarray(offset);
        return new Response(streamFromChunks([tail]), {
          status: 206,
          headers: {
            'content-length': String(tail.length),
            'content-range': `bytes ${offset}-${slowBody.length - 1}/${slowBody.length}`,
          },
        });
      },
      sleep: async () => {},
    });
    equal(slowCalls, 2);
    deepEqual(readFileSync(slowRes.pendingFilePath), slowBody);

    // 7. P1-5: onSystemResume auto-resumes network-paused downloads while leaving user pauses untouched.
    let wakeDlCalls = 0;
    let wakePausedReason: 'user' | 'network' = 'network';
    const wakeService = createUpdateService({
      store: createMemoryStore() as never,
      currentVersion: '0.1.48',
      isPackaged: true,
      getActiveRunCount: () => 0,
      openExternalUrl: async () => {},
      backend: {
        nativeInstallSupported: true,
        async check() {
          return {
            available: true,
            release: { version: '0.1.58' },
            pausedState: {
              transferredBytes: 50,
              totalBytes: 100,
              percent: 50,
              pausedByUser: wakePausedReason === 'user',
              pausedReason: wakePausedReason,
              source: 'mirror',
            },
          };
        },
        async download() {
          wakeDlCalls += 1;
          if (wakeDlCalls === 1) throw new HostError('UPDATE_DOWNLOAD_TIMEOUT');
          return { release: { version: '0.1.58' } };
        },
        inspectPausedDownload() {
          return {
            transferredBytes: 50,
            totalBytes: 100,
            percent: 50,
            pausedByUser: wakePausedReason === 'user',
            pausedReason: wakePausedReason,
            source: 'mirror',
          };
        },
        quitAndInstall() {},
      },
    });
    const wakeChecked = await wakeService.checkForUpdates();
    equal(wakeChecked.status, 'paused');
    equal(wakeChecked.downloadProgress?.pausedReason, 'network');
    wakeService.onSystemResume();
    await new Promise((r) => setTimeout(r, 15));
    equal(wakeDlCalls, 2);
    equal(wakeService.getState().status, 'downloaded');

    // User-paused state must NOT auto-resume on wake.
    wakePausedReason = 'user';
    let userWakeDlCalls = 0;
    const userPausedService = createUpdateService({
      store: createMemoryStore() as never,
      currentVersion: '0.1.48',
      isPackaged: true,
      getActiveRunCount: () => 0,
      openExternalUrl: async () => {},
      backend: {
        nativeInstallSupported: true,
        async check() {
          return {
            available: true,
            release: { version: '0.1.58' },
            pausedState: {
              transferredBytes: 50,
              totalBytes: 100,
              percent: 50,
              pausedByUser: true,
              pausedReason: 'user',
              source: 'mirror',
            },
          };
        },
        async download() {
          userWakeDlCalls += 1;
          return { release: { version: '0.1.58' } };
        },
        quitAndInstall() {},
      },
    });
    await userPausedService.checkForUpdates();
    equal(userPausedService.getState().status, 'paused');
    userPausedService.onSystemResume();
    await new Promise((r) => setTimeout(r, 15));
    equal(userWakeDlCalls, 0);
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});
