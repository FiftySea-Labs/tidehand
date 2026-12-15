import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { RemoteProtocolError, type RemoteRpcClient } from '@tidehand/remote-protocol';
import { downloadAttachmentChunked, type ChunkedDownloadProgress } from '../files/diffAndFilesStore';
import { computeMobileSha256Hex, inferImageMimeFromName, isIosUnsupportedVideoFormat } from './nativeFileIo';
import { resolveMobileDownloadConcurrency, resolveMobileTransferConcurrency } from './transferClient';

test('computeMobileSha256Hex matches Node crypto SHA-256 and classifies iOS unsupported video formats', async () => {
  const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  const expected = createHash('sha256').update(payload).digest('hex');
  assert.equal(await computeMobileSha256Hex(payload), expected);

  assert.equal(isIosUnsupportedVideoFormat('forest-maze-walk-v0.5.webm', 'video/webm'), true);
  assert.equal(isIosUnsupportedVideoFormat('demo.mkv', 'video/x-matroska'), true);
  assert.equal(isIosUnsupportedVideoFormat('demo.mp4', 'video/mp4'), false);
  assert.equal(isIosUnsupportedVideoFormat('demo.mov', 'video/quicktime'), false);

  assert.equal(inferImageMimeFromName('diagram.png'), 'image/png');
  assert.equal(inferImageMimeFromName('logo.svg'), 'image/svg+xml');
  assert.equal(inferImageMimeFromName('photo.webp'), 'image/webp');
  assert.equal(inferImageMimeFromName('photo.jpg'), 'image/jpeg');

  assert.equal(resolveMobileDownloadConcurrency('relay'), 2);
  assert.equal(resolveMobileDownloadConcurrency('lan'), 4);
  assert.equal(resolveMobileTransferConcurrency('relay'), 2);
});

test('downloadAttachmentChunked forwards playable_mp4 variant, reports byte progress, and notifies Host on AbortSignal', async () => {
  const chunk0 = new Uint8Array([10, 20, 30, 40]);
  const chunk1 = new Uint8Array([50, 60, 70, 80]);
  const full = new Uint8Array([...chunk0, ...chunk1]);
  const hashOf = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
  const seenInits: Record<string, unknown>[] = [];
  const progressLog: ChunkedDownloadProgress[] = [];

  const mockClient = {
    async invoke(action: string, input?: Record<string, unknown>) {
      if (action === 'remote.transferInit') {
        seenInits.push(input ?? {});
        return {
          transferId: 'tr-1',
          name: 'forest-maze-walk-v0.5.mp4',
          mimeType: 'video/mp4',
          bytes: full.byteLength,
          originalBytes: 4_800_000,
          transcoded: true,
          sha256: hashOf(full),
          chunkSize: 4,
          totalChunks: 2,
        };
      }
      if (action === 'remote.transferPullChunk') {
        const idx = Number(input?.index ?? 0);
        const slice = idx === 0 ? chunk0 : chunk1;
        return {
          transferId: 'tr-1',
          index: idx,
          total: 2,
          dataB64: Buffer.from(slice).toString('base64'),
          sha256: hashOf(slice),
        };
      }
      throw new Error(`Unexpected action ${action}`);
    },
  } as unknown as RemoteRpcClient;

  const initEvents: Array<{ totalBytes: number; totalChunks: number; transcoded?: boolean }> = [];
  const res = await downloadAttachmentChunked(mockClient, {
    attachmentId: 'att-vid',
    owner: { kind: 'bot', id: 'bot-1' },
    variant: 'playable_mp4',
    transport: 'relay',
    onInit: (info) => initEvents.push(info),
    onProgress: (_pct, _r, _t, details) => {
      if (details) progressLog.push(details);
    },
  });

  assert.equal(seenInits[0]?.variant, 'playable_mp4');
  assert.equal(res.transcoded, true);
  assert.equal(res.originalBytes, 4_800_000);
  assert.equal(res.mimeType, 'video/mp4');
  assert.deepEqual(res.bytes, full);
  assert.equal(initEvents.length, 1);
  assert.equal(initEvents[0]?.totalBytes, full.byteLength);
  assert.equal(progressLog[0]?.percent, 50);
  assert.equal(progressLog[progressLog.length - 1]?.percent, 100);
  assert.equal(progressLog[progressLog.length - 1]?.downloadedBytes, full.byteLength);

  // AbortSignal pre-aborted cancels before pulling chunks.
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () =>
      downloadAttachmentChunked(mockClient, {
        attachmentId: 'att-vid',
        variant: 'playable_mp4',
        signal: controller.signal,
      }),
    (err: unknown) => err instanceof RemoteProtocolError && err.code === 'TRANSFER_CANCELLED',
  );

  // AbortSignal mid-transfer notifies Host via remote.transferCancel so buffers are released immediately.
  const cancelledTransferIds: string[] = [];
  const midController = new AbortController();
  const midCancelClient = {
    async invoke(action: string, input?: Record<string, unknown>) {
      if (action === 'remote.transferInit') {
        return {
          transferId: 'tr-cancel-1',
          name: 'clip.mp4',
          mimeType: 'video/mp4',
          bytes: full.byteLength,
          sha256: hashOf(full),
          chunkSize: 4,
          totalChunks: 2,
        };
      }
      if (action === 'remote.transferPullChunk') {
        midController.abort();
        return {
          transferId: 'tr-cancel-1',
          index: 0,
          total: 2,
          dataB64: Buffer.from(chunk0).toString('base64'),
          sha256: hashOf(chunk0),
        };
      }
      if (action === 'remote.transferCancel') {
        cancelledTransferIds.push(String(input?.transferId ?? ''));
        return { ok: true };
      }
      throw new Error(`Unexpected action ${action}`);
    },
  } as unknown as RemoteRpcClient;

  await assert.rejects(
    () =>
      downloadAttachmentChunked(midCancelClient, {
        attachmentId: 'att-vid',
        variant: 'playable_mp4',
        signal: midController.signal,
      }),
    (err: unknown) => err instanceof RemoteProtocolError && err.code === 'TRANSFER_CANCELLED',
  );
  assert.deepEqual(cancelledTransferIds, ['tr-cancel-1']);
});
