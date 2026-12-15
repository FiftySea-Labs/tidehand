import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ATTACHMENT_PREVIEW_CAPABILITY, VIDEO_PREVIEW_CAPABILITY } from '@tidehand/remote-protocol';
import type { Data, Item, Store } from '../../shared/host';
import {
  computeBoundedVideoDimensions,
  isIosIncompatibleVideoFormat,
  isMp4WithIosNativeVideoCodec,
  isVideoMimeOrExt,
  registerVideoTranscoder,
  replaceFileExtWithMp4,
  type VideoTranscoderAdapter,
} from '../platform/video-transcoder';
import { createAttachmentPreviewService } from './attachment-preview';
import { createRemoteGateway } from './gateway';
import { createVideoPreviewService } from './video-preview';

function makeFakeMemoryStore(): Store {
  const tables = new Map<string, Map<string, Item>>();
  const ensure = (table: string) => {
    let t = tables.get(table);
    if (!t) {
      t = new Map();
      tables.set(table, t);
    }
    return t;
  };
  return {
    get: <T extends Item>(table: string, id: string) => {
      const row = ensure(table).get(id);
      return row ? (structuredClone(row) as T) : undefined;
    },
    list: <T extends Item>(table: string) => [...ensure(table).values()].map((r) => structuredClone(r) as T),
    put: <T extends Item>(table: string, item: T) => {
      ensure(table).set(item.id, structuredClone(item));
      return structuredClone(item);
    },
    remove: (table: string, id: string) => {
      ensure(table).delete(id);
    },
    transaction: <T>(fn: () => T) => fn(),
  } as Store;
}

function makeFakeFtypMp4(codecFourCc: string, totalBytes: number, options?: { mdatPayload?: string }): Buffer {
  const ftyp = Buffer.alloc(16, 0);
  ftyp.writeUInt32BE(16, 0);
  ftyp.write('ftypmp42', 4, 'ascii');

  const moov = Buffer.alloc(32, 0);
  moov.writeUInt32BE(32, 0);
  moov.write('moov', 4, 'ascii');
  moov.write(codecFourCc, 12, 'ascii');

  const mdatLen = Math.max(16, totalBytes - ftyp.byteLength - moov.byteLength);
  const mdat = Buffer.alloc(mdatLen, 0x41);
  mdat.writeUInt32BE(mdatLen, 0);
  mdat.write('mdat', 4, 'ascii');
  if (options?.mdatPayload && mdatLen >= 8 + options.mdatPayload.length) {
    mdat.write(options.mdatPayload, 8, 'ascii');
  }

  return Buffer.concat([ftyp, moov, mdat]);
}

test('video-transcoder helpers classify containers, codec boxes, and even 720p bounds accurately', () => {
  assert.equal(isVideoMimeOrExt('video/webm', 'walk.webm'), true);
  assert.equal(isVideoMimeOrExt('application/octet-stream', 'clip.MOV'), true);
  assert.equal(isVideoMimeOrExt('image/png', 'frame.png'), false);

  assert.equal(isIosIncompatibleVideoFormat('video/webm', 'forest-maze-walk-v0.5.webm'), true);
  assert.equal(isIosIncompatibleVideoFormat('video/x-matroska', 'demo.mkv'), true);
  assert.equal(isIosIncompatibleVideoFormat('video/mp4', 'demo.mp4'), false);

  assert.equal(isMp4WithIosNativeVideoCodec(makeFakeFtypMp4('avc1', 128), 'video/mp4', 'demo.mp4'), true);
  assert.equal(isMp4WithIosNativeVideoCodec(makeFakeFtypMp4('hvc1', 128), 'video/quicktime', 'demo.mov'), true);
  assert.equal(isMp4WithIosNativeVideoCodec(makeFakeFtypMp4('vp09', 128), 'video/mp4', 'vp9.mp4'), false);
  assert.equal(isMp4WithIosNativeVideoCodec(makeFakeFtypMp4('av01', 128), 'video/mp4', 'av1.mp4'), false);
  // Opus inside moov is rejected, whereas random `vp09` bytes inside mdat are ignored (box-level scan).
  assert.equal(isMp4WithIosNativeVideoCodec(makeFakeFtypMp4('avc1Opus', 128), 'video/mp4', 'opus.mp4'), false);
  assert.equal(
    isMp4WithIosNativeVideoCodec(makeFakeFtypMp4('avc1', 128, { mdatPayload: 'vp09av01Opus' }), 'video/mp4', 'ok.mp4'),
    true,
  );
  assert.equal(isMp4WithIosNativeVideoCodec(Buffer.from('1a45dfa3webm', 'hex'), 'video/webm', 'a.webm'), false);

  // Landscape 1920x1080 -> 1280x720; Portrait 1080x1920 -> 720x1280; Small 640x480 -> never upscaled; Odd -> even.
  assert.deepEqual(computeBoundedVideoDimensions(1920, 1080), { width: 1280, height: 720 });
  assert.deepEqual(computeBoundedVideoDimensions(1080, 1920), { width: 720, height: 1280 });
  assert.deepEqual(computeBoundedVideoDimensions(640, 480), { width: 640, height: 480 });
  assert.deepEqual(computeBoundedVideoDimensions(721, 541), { width: 720, height: 540 });

  assert.equal(replaceFileExtWithMp4('forest-maze-walk-v0.5.webm'), 'forest-maze-walk-v0.5.mp4');
  assert.equal(replaceFileExtWithMp4('already.mp4'), 'already.mp4');
  assert.equal(replaceFileExtWithMp4('recording'), 'recording.mp4');
});

test('createVideoPreviewService transcodes WebM, enforces native MP4 passthrough & size-win, and caches on disk', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-vidprev-'));
  let transcodeCalls = 0;
  let nextOutputBytes = makeFakeFtypMp4('avc1', 200);

  const mockTranscoder: VideoTranscoderAdapter = {
    async extractPoster() {
      return null;
    },
    async transcodePlayableMp4() {
      transcodeCalls++;
      return { bytes: nextOutputBytes, mimeType: 'video/mp4', width: 1280, height: 720, durationMs: 4200 };
    },
  };

  try {
    const svc = createVideoPreviewService({
      cacheDir: dir,
      getTranscoder: () => mockTranscoder,
      nativePassthroughBytes: 1024,
    });

    // 1. WebM requires mandatory transcoding even if output bytes are not smaller.
    const webmBytes = Buffer.alloc(150, 0x1a);
    const webmRes1 = await svc.preparePlayableMp4({
      bytes: webmBytes,
      name: 'forest-maze-walk-v0.5.webm',
      mimeType: 'video/webm',
    });
    assert.equal(webmRes1.transcoded, true);
    assert.equal(webmRes1.mimeType, 'video/mp4');
    assert.equal(webmRes1.name, 'forest-maze-walk-v0.5.mp4');
    assert.equal(webmRes1.originalBytes, 150);
    assert.equal(transcodeCalls, 1);

    // 2. Repeated request hits disk cache without re-invoking transcoder.
    const webmRes2 = await svc.preparePlayableMp4({
      bytes: webmBytes,
      name: 'forest-maze-walk-v0.5.webm',
      mimeType: 'video/webm',
    });
    assert.equal(webmRes2.transcoded, true);
    assert.equal(transcodeCalls, 1);

    // 3. Small native H.264 MP4 <= passthrough threshold passes through untouched.
    const smallMp4 = makeFakeFtypMp4('avc1', 512);
    const smallRes = await svc.preparePlayableMp4({
      bytes: smallMp4,
      name: 'clip.mp4',
      mimeType: 'video/mp4',
    });
    assert.equal(smallRes.transcoded, false);
    assert.equal(smallRes.bytes.byteLength, 512);
    assert.equal(transcodeCalls, 1);

    // 4. Large native H.264 MP4 rejects transcode if it does not save >= 15%.
    const bigMp4 = makeFakeFtypMp4('avc1', 2000);
    nextOutputBytes = makeFakeFtypMp4('avc1', 1800); // only 10% smaller
    const bigReject = await svc.preparePlayableMp4({
      bytes: bigMp4,
      name: 'big.mp4',
      mimeType: 'video/mp4',
    });
    assert.equal(bigReject.transcoded, false);
    assert.equal(bigReject.bytes.byteLength, 2000);
    assert.equal(transcodeCalls, 2);

    // 5. Large native H.264 MP4 accepts transcode when savings >= 15%.
    const bigMp4Two = makeFakeFtypMp4('avc1', 2048);
    bigMp4Two[50] = 0x99;
    nextOutputBytes = makeFakeFtypMp4('avc1', 1000);
    const bigAccept = await svc.preparePlayableMp4({
      bytes: bigMp4Two,
      name: 'big2.mp4',
      mimeType: 'video/mp4',
    });
    assert.equal(bigAccept.transcoded, true);
    assert.equal(bigAccept.bytes.byteLength, 1000);
    assert.equal(transcodeCalls, 3);
    // 6. Concurrent single-flight for identical bytes with different names preserves each caller's filename.
    const sameWebm = Buffer.alloc(180, 0x3b);
    nextOutputBytes = makeFakeFtypMp4('avc1', 160);
    const [sfA, sfB] = await Promise.all([
      svc.preparePlayableMp4({ bytes: sameWebm, name: 'alpha.webm', mimeType: 'video/webm' }),
      svc.preparePlayableMp4({ bytes: sameWebm, name: 'beta.webm', mimeType: 'video/webm' }),
    ]);
    assert.equal(sfA.name, 'alpha.mp4');
    assert.equal(sfB.name, 'beta.mp4');
    assert.equal(transcodeCalls, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createAttachmentPreviewService extracts and caches video JPEG poster frames', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-vidposter-'));
  let posterCalls = 0;
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);

  try {
    const svc = createAttachmentPreviewService({
      dataRoot: dir,
      resolveVideoTranscoder: () => ({
        async extractPoster(input) {
          posterCalls++;
          return {
            bytes: fakeJpeg,
            mimeType: 'image/jpeg',
            width: Math.min(input.maxEdge, 512),
            height: 288,
            durationMs: 3100,
          };
        },
        async transcodePlayableMp4() {
          return null;
        },
      }),
    });

    const videoBytes = Buffer.alloc(4096, 0x22);
    const first = await svc.buildPreviewForSource(
      { name: 'forest-maze-walk-v0.5.webm', mimeType: 'video/webm', bytes: videoBytes },
      512,
    );
    assert.equal(first.preview, true);
    assert.equal(first.mediaKind, 'video');
    assert.equal(first.mimeType, 'image/jpeg');
    assert.equal(first.durationMs, 3100);
    assert.equal(first.base64, fakeJpeg.toString('base64'));
    assert.equal(posterCalls, 1);

    // Second request serves from cache without invoking extractor again, preserving durationMs and caller name.
    const second = await svc.buildPreviewForSource(
      { name: 'renamed-copy.webm', mimeType: 'video/webm', bytes: videoBytes },
      512,
    );
    assert.equal(second.preview, true);
    assert.equal(second.name, 'renamed-copy.webm');
    assert.equal(second.durationMs, 3100);
    assert.equal(second.base64, fakeJpeg.toString('base64'));
    assert.equal(posterCalls, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RemoteGateway wires video-preview-v1 capability, playable_mp4 transferInit variant, and M18 ACL isolation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-vidgw-'));
  const store = makeFakeMemoryStore();
  const webmBytes = Buffer.alloc(1024, 0x1a);
  const mp4Bytes = makeFakeFtypMp4('avc1', 384);
  const posterJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

  store.put('bots', { id: 'bot-game', name: 'Game Bot', createdAt: 1, updatedAt: 1 } as Item);
  store.put('attachments', {
    id: 'att-webm',
    owner: { kind: 'bot', id: 'bot-game' },
    name: 'forest-maze-walk-v0.5.webm',
    mimeType: 'video/webm',
    bytes: webmBytes.byteLength,
    createdAt: 1,
    updatedAt: 1,
  } as Item & Data);

  registerVideoTranscoder({
    async extractPoster() {
      return { bytes: posterJpeg, mimeType: 'image/jpeg', width: 512, height: 288, durationMs: 2500 };
    },
    async transcodePlayableMp4() {
      return { bytes: mp4Bytes, mimeType: 'video/mp4', width: 1280, height: 720, durationMs: 2500 };
    },
  });

  try {
    const gateway = createRemoteGateway({
      store,
      stagingRoot: dir,
      hostVersion: '0.1.17',
      isEnabled: () => true,
      getHostIdentity: async () => ({ hostId: 'host-1', hostName: 'Test Host' }),
      invokeHostAction: async () => ({ ok: true, value: {} }),
      readAttachmentBytes: (attachmentId) => {
        assert.equal(attachmentId, 'att-webm');
        return {
          name: 'forest-maze-walk-v0.5.webm',
          mimeType: 'video/webm',
          bytes: webmBytes,
          owner: { kind: 'bot', id: 'bot-game' },
        };
      },
    });

    const ownerDev = {
      deviceId: 'dev-owner',
      deviceName: 'Owner iPhone',
      platform: 'ios' as const,
      principalId: 'owner',
      capabilities: new Set(['attachment-download-v1', ATTACHMENT_PREVIEW_CAPABILITY, VIDEO_PREVIEW_CAPABILITY]),
    };
    const legacyDev = {
      deviceId: 'dev-legacy',
      deviceName: 'Legacy iPhone',
      platform: 'ios' as const,
      principalId: 'owner',
      capabilities: new Set(['attachment-download-v1']),
    };

    // Owner with video-preview-v1 gets transcoded playable MP4.
    const mp4Init = await gateway.dispatchInvoke(ownerDev, 'remote.transferInit', {
      direction: 'download',
      kind: 'attachment',
      attachmentId: 'att-webm',
      owner: { kind: 'bot', id: 'bot-game' },
      variant: 'playable_mp4',
    });
    assert.equal(mp4Init.ok, true);
    const val = (mp4Init as { ok: true; value: Record<string, unknown> }).value;
    assert.equal(val.transcoded, true);
    assert.equal(val.mimeType, 'video/mp4');
    assert.equal(val.name, 'forest-maze-walk-v0.5.mp4');
    assert.equal(val.bytes, mp4Bytes.byteLength);
    assert.equal(val.originalBytes, webmBytes.byteLength);

    // Owner requesting video poster via remote.attachmentPreview gets JPEG poster.
    const posterRes = await gateway.dispatchInvoke(ownerDev, 'remote.attachmentPreview', {
      kind: 'attachment',
      attachmentId: 'att-webm',
      owner: { kind: 'bot', id: 'bot-game' },
      maxEdge: 512,
    });
    assert.equal(posterRes.ok, true);
    assert.equal((posterRes as { ok: true; value: { mediaKind?: string } }).value.mediaKind, 'video');
    assert.equal((posterRes as { ok: true; value: { mimeType?: string } }).value.mimeType, 'image/jpeg');

    // Legacy device without video-preview-v1 receives original WebM bytes untouched.
    const legacyInit = await gateway.dispatchInvoke(legacyDev, 'remote.transferInit', {
      direction: 'download',
      kind: 'attachment',
      attachmentId: 'att-webm',
      owner: { kind: 'bot', id: 'bot-game' },
      variant: 'playable_mp4',
    });
    assert.equal(legacyInit.ok, true);
    const legacyVal = (legacyInit as { ok: true; value: Record<string, unknown> }).value;
    assert.equal(legacyVal.mimeType, 'video/webm');
    assert.equal(legacyVal.bytes, webmBytes.byteLength);

    // Unauthorized principal is rejected by M18 Default-Deny ACL before transcoding.
    const strangerPrincipal = gateway.aclStore.savePrincipal({
      displayName: 'Guest',
      preset: 'viewer',
      bots: { defaultMode: 'none', grants: {} },
      flows: { defaultMode: 'none', grants: {} },
      capabilities: {
        artifactDownload: true,
        approvalAuthority: 'none',
      },
    });
    const strangerDev = {
      deviceId: 'dev-stranger',
      deviceName: 'Guest Phone',
      platform: 'ios' as const,
      principalId: strangerPrincipal.id,
      capabilities: new Set(['attachment-download-v1', ATTACHMENT_PREVIEW_CAPABILITY, VIDEO_PREVIEW_CAPABILITY]),
    };
    const deniedInit = await gateway.dispatchInvoke(strangerDev, 'remote.transferInit', {
      direction: 'download',
      kind: 'attachment',
      attachmentId: 'att-webm',
      owner: { kind: 'bot', id: 'bot-game' },
      variant: 'playable_mp4',
    });
    assert.equal(deniedInit.ok, false);
    assert.equal((deniedInit as { ok: false; error: { code: string } }).error.code, 'ATTACHMENT_NOT_FOUND');
  } finally {
    registerVideoTranscoder(null);
    rmSync(dir, { recursive: true, force: true });
  }
});
