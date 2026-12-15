import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ATTACHMENT_PREVIEW_CAPABILITY } from '@tidehand/remote-protocol';
import { tryHandleDesktopRemoteBridgeAction } from '../desktop/remote-action-bridge';
import { createAttachments } from '../domains/attachments';
import { registerImageEncoder, type ImageEncoderAdapter } from '../platform/image-encoder';
import { openWorkspace } from '../storage/sqlite';
import { createRemoteAclStore, OWNER_PRINCIPAL_ID } from './acl';
import {
  bucketPreviewMaxEdge,
  createAttachmentPreviewService,
  isAnimatedWebp,
  PREVIEW_INLINE_MAX_BYTES,
} from './attachment-preview';
import { createRemoteGateway } from './gateway';

function makeFakePng(width: number, height: number, totalBytes: number): Buffer {
  const buf = Buffer.alloc(Math.max(33, totalBytes), 0x42);
  // PNG magic + IHDR length (13) + "IHDR" + width/height big-endian
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function makeFakeJpeg(totalBytes: number): Buffer {
  const buf = Buffer.alloc(Math.max(16, totalBytes), 0x33);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xe0;
  return buf;
}

function makeFakeWebp(animated: boolean, totalBytes = 64): Buffer {
  const buf = Buffer.alloc(Math.max(32, totalBytes), 0);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(buf.byteLength - 8, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8X', 12, 'ascii');
  buf.writeUInt32LE(10, 16);
  buf[20] = animated ? 0x02 : 0x00;
  return buf;
}

test('bucketPreviewMaxEdge quantizes requests to 512 / 1024 / 1440 tiers', () => {
  assert.equal(bucketPreviewMaxEdge(undefined), 1024);
  assert.equal(bucketPreviewMaxEdge(0), 1024);
  assert.equal(bucketPreviewMaxEdge(256), 512);
  assert.equal(bucketPreviewMaxEdge(512), 512);
  assert.equal(bucketPreviewMaxEdge(768), 1024);
  assert.equal(bucketPreviewMaxEdge(1024), 1024);
  assert.equal(bucketPreviewMaxEdge(1440), 1440);
  assert.equal(bucketPreviewMaxEdge(4096), 1440);
});

test('isAnimatedWebp distinguishes animated VP8X/ANIM WebP from static WebP', () => {
  assert.equal(isAnimatedWebp(makeFakeWebp(true)), true);
  assert.equal(isAnimatedWebp(makeFakeWebp(false)), false);
  assert.equal(isAnimatedWebp(makeFakePng(64, 64, 128)), false);
});

test('AttachmentPreviewService: passthrough small images, two-pass fit, alpha PNG preservation, format skips, single-flight & disk cache', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-att-preview-'));
  try {
    let encodeCalls = 0;
    const seenOpts: Array<{ maxLongEdgePx: number; quality: number; preserveAlphaPng?: boolean }> = [];
    const mockEncoder: ImageEncoderAdapter = {
      async resizeAndEncode() {
        return null;
      },
      async encodePreview(raw, opts) {
        encodeCalls += 1;
        seenOpts.push(opts);
        // Simulate Pass 1 > 450 KiB for oversized trigger buffer, Pass 2 fits cleanly.
        if (raw.byteLength === 900 * 1024 && opts.maxLongEdgePx > 768) {
          return { bytes: Buffer.alloc(PREVIEW_INLINE_MAX_BYTES + 1024, 0xaa), mimeType: 'image/jpeg' };
        }
        if (opts.preserveAlphaPng && raw[24] === 0x99) {
          return { bytes: makeFakePng(512, 512, 64 * 1024), mimeType: 'image/png', width: 512, height: 512 };
        }
        return { bytes: makeFakeJpeg(48 * 1024), mimeType: 'image/jpeg', width: 1024, height: 768 };
      },
    };

    const service = createAttachmentPreviewService({
      dataRoot: dir,
      resolveEncoder: () => mockEncoder,
    });

    // 1. Small image within tier passes through verbatim without calling encoder.
    const smallPng = makeFakePng(400, 300, 80 * 1024);
    const smallRes = await service.buildPreviewForSource({ name: 'small.png', mimeType: 'image/png', bytes: smallPng });
    assert.equal(smallRes.preview, false);
    assert.equal(smallRes.bytes, smallPng.byteLength);
    assert.equal(smallRes.base64, smallPng.toString('base64'));
    assert.equal(encodeCalls, 0);

    // 2. Large image requiring Pass 2 fallback fits <= 450 KiB and sets preview: true.
    const bigPng = makeFakePng(2400, 1800, 900 * 1024);
    const bigRes = await service.buildPreviewForSource({ name: 'big.png', mimeType: 'image/png', bytes: bigPng }, 1024);
    assert.equal(bigRes.preview, true);
    assert.equal(bigRes.mimeType, 'image/jpeg');
    assert.equal(bigRes.bytes, 48 * 1024);
    assert.equal(bigRes.originalBytes, 900 * 1024);
    assert.equal(bigRes.fullAvailable, true);
    assert.equal(seenOpts.length, 2);
    assert.equal(seenOpts[0]?.maxLongEdgePx, 1024);
    assert.equal(seenOpts[1]?.maxLongEdgePx, 768);
    assert.equal(seenOpts[1]?.quality, 70);

    // 3. Repeat fetch hits memory cache (zero additional encode calls).
    const beforeMemHit = encodeCalls;
    const memRes = await service.buildPreviewForSource({ name: 'big.png', mimeType: 'image/png', bytes: bigPng }, 1024);
    assert.equal(memRes.preview, true);
    assert.equal(memRes.base64, bigRes.base64);
    assert.equal(encodeCalls, beforeMemHit);

    // 4. Fresh service instance hits disk cache (zero additional encode calls).
    const service2 = createAttachmentPreviewService({
      dataRoot: dir,
      resolveEncoder: () => mockEncoder,
    });
    const diskRes = await service2.buildPreviewForSource(
      { name: 'big.png', mimeType: 'image/png', bytes: bigPng },
      1024,
    );
    assert.equal(diskRes.preview, true);
    assert.equal(diskRes.base64, bigRes.base64);
    assert.equal(encodeCalls, beforeMemHit);

    // 5. Transparent PNG preserves PNG mimeType when encoder reports alpha.
    const alphaPng = makeFakePng(1600, 1600, 600 * 1024);
    alphaPng[24] = 0x99;
    const alphaRes = await service.buildPreviewForSource({
      name: 'alpha.png',
      mimeType: 'image/png',
      bytes: alphaPng,
    });
    assert.equal(alphaRes.preview, true);
    assert.equal(alphaRes.mimeType, 'image/png');
    assert.equal(alphaRes.bytes, 64 * 1024);

    // 6. SVG / GIF / animated WebP never rasterize.
    const largeGif = Buffer.alloc(500 * 1024, 0x47);
    const gifRes = await service.buildPreviewForSource({ name: 'anim.gif', mimeType: 'image/gif', bytes: largeGif });
    assert.equal(gifRes.preview, false);
    assert.equal(gifRes.base64, undefined);
    assert.equal(gifRes.reason, 'TRANSFER_REQUIRED');
    assert.equal(gifRes.fullAvailable, true);

    const animWebp = makeFakeWebp(true, 500 * 1024);
    const webpRes = await service.buildPreviewForSource({
      name: 'anim.webp',
      mimeType: 'image/webp',
      bytes: animWebp,
    });
    assert.equal(webpRes.reason, 'TRANSFER_REQUIRED');

    // 7. Headless no-op encoder cleanly reports ENCODER_UNAVAILABLE with fullAvailable: true.
    const headlessService = createAttachmentPreviewService({
      resolveEncoder: () => ({
        async resizeAndEncode() {
          return null;
        },
      }),
    });
    const noEncRes = await headlessService.buildPreviewForSource({
      name: 'big.png',
      mimeType: 'image/png',
      bytes: makeFakePng(2000, 2000, 700 * 1024),
    });
    assert.equal(noEncRes.preview, false);
    assert.equal(noEncRes.base64, undefined);
    assert.equal(noEncRes.reason, 'ENCODER_UNAVAILABLE');
    assert.equal(noEncRes.fullAvailable, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RemoteGateway remote.attachmentPreview enforces capability gate, M18 Default-Deny ACL, and Desktop bridge fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-gw-preview-'));
  registerImageEncoder({
    async resizeAndEncode() {
      return null;
    },
    async encodePreview(_raw, _opts) {
      return { bytes: makeFakeJpeg(32 * 1024), mimeType: 'image/jpeg', width: 1024, height: 768 };
    },
  });
  try {
    const store = openWorkspace(dir);
    const aclStore = createRemoteAclStore(store);
    const attachments = createAttachments(store, dir);

    store.put('bots', { id: 'bot-public', name: 'Public Bot', role: 'assistant', createdAt: 1, updatedAt: 1 });
    store.put('bots', { id: 'bot-secret', name: 'Secret Bot', role: 'assistant', createdAt: 1, updatedAt: 1 });
    store.put('bot_sessions', {
      id: 'sess-shared',
      botId: 'bot-public',
      title: 'Shared',
      ownerPrincipalId: OWNER_PRINCIPAL_ID,
      visibility: 'shared',
      createdAt: 1,
      updatedAt: 1,
    });
    store.put('bot_sessions', {
      id: 'sess-private',
      botId: 'bot-public',
      title: 'Private',
      ownerPrincipalId: OWNER_PRINCIPAL_ID,
      visibility: 'private',
      createdAt: 1,
      updatedAt: 1,
    });

    const sharedBytes = makeFakePng(2048, 1536, 700 * 1024);
    const sharedAtt = attachments.stageBytes(
      { kind: 'bot', id: 'bot-public' },
      'shared.png',
      sharedBytes,
      'image/png',
      {
        sessionId: 'sess-shared',
      },
    );
    const privateAtt = attachments.stageBytes(
      { kind: 'bot', id: 'bot-public' },
      'private.png',
      makeFakePng(2048, 1536, 700 * 1024),
      'image/png',
      { sessionId: 'sess-private' },
    );
    const secretAtt = attachments.stageBytes(
      { kind: 'bot', id: 'bot-secret' },
      'secret.png',
      makeFakePng(2048, 1536, 700 * 1024),
      'image/png',
    );

    const memberPolicy = aclStore.savePrincipal({
      id: 'member-1',
      displayName: 'Member',
      preset: 'family',
      bots: { defaultMode: 'none', grants: { 'bot-public': 'chat_shared' } },
      flows: { defaultMode: 'none', grants: {} },
      capabilities: {
        approvalAuthority: 'none',
        workspaceBrowseAndDiff: false,
        workspaceApplyUndo: false,
        artifactDownload: true,
        attachmentUpload: true,
        canSelectBotModel: false,
      },
    });
    const noDownloadPolicy = aclStore.savePrincipal({
      id: 'member-no-dl',
      displayName: 'Viewer No Download',
      preset: 'viewer',
      bots: { defaultMode: 'none', grants: { 'bot-public': 'read_only' } },
      flows: { defaultMode: 'none', grants: {} },
      capabilities: {
        approvalAuthority: 'none',
        workspaceBrowseAndDiff: false,
        workspaceApplyUndo: false,
        artifactDownload: false,
        attachmentUpload: false,
        canSelectBotModel: false,
      },
    });

    const gateway = createRemoteGateway({
      store,
      aclStore,
      hostVersion: '0.1.18',
      minClientVersion: '0.1.0',
      stagingRoot: dir,
      getHostIdentity: async () => ({ hostId: 'host-1', hostName: 'Test Mac' }),
      isEnabled: () => true,
      invokeHostAction: async () => ({ ok: false, error: { code: 'ACTION_UNSUPPORTED' } }),
      readAttachmentBytes: (attachmentId, owner) => {
        const meta = store.get<import('../../shared/host').AttachmentMeta>('attachments', attachmentId);
        if (!meta) throw new Error('ATTACHMENT_NOT_FOUND');
        const resolvedOwner = meta.owner ?? { kind: 'bot', id: meta.botId };
        if (owner && (resolvedOwner.kind !== owner.kind || resolvedOwner.id !== owner.id)) {
          throw new Error('ATTACHMENT_NOT_FOUND');
        }
        return { name: meta.name, mimeType: meta.mimeType, bytes: attachments.readBlob(meta), owner: resolvedOwner };
      },
    });

    const ownerDev = {
      deviceId: 'dev-owner',
      deviceName: 'Owner iPhone',
      platform: 'ios',
      principalId: OWNER_PRINCIPAL_ID,
      capabilities: new Set(['attachment-download-v1', ATTACHMENT_PREVIEW_CAPABILITY]),
    };
    const legacyDev = {
      deviceId: 'dev-legacy',
      deviceName: 'Old iPhone',
      platform: 'ios',
      principalId: OWNER_PRINCIPAL_ID,
      capabilities: new Set(['attachment-download-v1']),
    };
    const memberDev = {
      deviceId: 'dev-member',
      deviceName: 'Family iPhone',
      platform: 'ios',
      principalId: memberPolicy.id,
      capabilities: new Set(['attachment-download-v1', ATTACHMENT_PREVIEW_CAPABILITY]),
    };
    const noDlDev = {
      deviceId: 'dev-nodl',
      deviceName: 'Restricted iPhone',
      platform: 'ios',
      principalId: noDownloadPolicy.id,
      capabilities: new Set(['attachment-download-v1', ATTACHMENT_PREVIEW_CAPABILITY]),
    };

    // Legacy device without attachment-preview-v1 is blocked cleanly.
    const legacyRes = await gateway.dispatchInvoke(legacyDev, 'remote.attachmentPreview', {
      kind: 'attachment',
      attachmentId: sharedAtt.id,
    });
    assert.equal(legacyRes.ok, false);
    assert.equal(legacyRes.error?.code, 'REMOTE_ACTION_NOT_ALLOWED');

    // Owner succeeds with compressed JPEG preview.
    const ownerRes = await gateway.dispatchInvoke(ownerDev, 'remote.attachmentPreview', {
      kind: 'attachment',
      attachmentId: sharedAtt.id,
      maxEdge: 1024,
    });
    assert.equal(ownerRes.ok, true);
    const ownerVal = ownerRes.value as { preview: boolean; mimeType: string; bytes: number; base64: string };
    assert.equal(ownerVal.preview, true);
    assert.equal(ownerVal.mimeType, 'image/jpeg');
    assert.equal(ownerVal.bytes, 32 * 1024);
    assert.ok(ownerVal.base64.length > 0);

    // Member on shared session is allowed.
    const memberShared = await gateway.dispatchInvoke(memberDev, 'remote.attachmentPreview', {
      kind: 'attachment',
      attachmentId: sharedAtt.id,
    });
    assert.equal(memberShared.ok, true);

    // Member on owner's private session or ungranted BOT is denied with ATTACHMENT_NOT_FOUND (no existence leak).
    const memberPrivate = await gateway.dispatchInvoke(memberDev, 'remote.attachmentPreview', {
      kind: 'attachment',
      attachmentId: privateAtt.id,
    });
    assert.equal(memberPrivate.ok, false);
    assert.equal(memberPrivate.error?.code, 'ATTACHMENT_NOT_FOUND');

    const memberSecret = await gateway.dispatchInvoke(memberDev, 'remote.attachmentPreview', {
      kind: 'attachment',
      attachmentId: secretAtt.id,
    });
    assert.equal(memberSecret.ok, false);
    assert.equal(memberSecret.error?.code, 'ATTACHMENT_NOT_FOUND');

    // CR P0-1 regression: non-owner carrying a readable shared runId with forged/empty `kind`
    // must be rejected strictly with INVALID_INPUT instead of bypassing attachment ACL.
    store.put('runs', {
      id: 'run-shared-cr',
      kind: 'bot_turn',
      status: 'succeeded',
      targetId: 'bot-public',
      sessionId: 'sess-shared',
      principalId: memberPolicy.id,
      createdAt: 1,
      updatedAt: 1,
    });
    const bypassKindRes = await gateway.dispatchInvoke(memberDev, 'remote.attachmentPreview', {
      kind: 'bypass',
      runId: 'run-shared-cr',
      attachmentId: secretAtt.id,
    });
    assert.equal(bypassKindRes.ok, false);
    assert.equal(bypassKindRes.error?.code, 'INVALID_INPUT');

    const emptyKindRes = await gateway.dispatchInvoke(memberDev, 'remote.attachmentPreview', {
      kind: '',
      runId: 'run-shared-cr',
      attachmentId: secretAtt.id,
    });
    assert.equal(emptyKindRes.ok, false);
    assert.equal(emptyKindRes.error?.code, 'INVALID_INPUT');

    // Member without artifactDownload capability is denied with ACL_FORBIDDEN.
    const noDlRes = await gateway.dispatchInvoke(noDlDev, 'remote.attachmentPreview', {
      kind: 'attachment',
      attachmentId: sharedAtt.id,
    });
    assert.equal(noDlRes.ok, false);
    assert.equal(noDlRes.error?.code, 'ACL_FORBIDDEN');

    // Desktop remote-action-bridge: attachments.read with variant='preview' uses remote.attachmentPreview.
    const rpcCalls: string[] = [];
    const fakeSession = {
      route: 'relay',
      rpc: {
        hasNegotiatedCapability: (cap: string) => cap === ATTACHMENT_PREVIEW_CAPABILITY,
        invoke: async (action: string, payload: Record<string, unknown>) => {
          rpcCalls.push(action);
          const res = await gateway.dispatchInvoke(ownerDev, action, payload);
          if (!res.ok) throw new Error(res.error?.code ?? 'RPC_FAILED');
          return res.value;
        },
      },
    };
    const bridgeRes = await tryHandleDesktopRemoteBridgeAction(
      'host-1',
      'attachments.read',
      { owner: { kind: 'bot', id: 'bot-public' }, attachmentId: sharedAtt.id, variant: 'preview', maxEdge: 512 },
      {
        remoteClients: {
          getSession: () => fakeSession as never,
          invokeHost: async () => undefined,
        } as never,
        mapError: (err) => ({ ok: false, error: { code: String(err) } }),
      },
    );
    assert.equal(bridgeRes?.ok, true);
    assert.deepEqual(rpcCalls, ['remote.attachmentPreview']);
    const bridgeVal = bridgeRes?.value as { dataUrl?: string; preview?: boolean };
    assert.equal(bridgeVal.preview, true);
    assert.ok(bridgeVal.dataUrl?.startsWith('data:image/jpeg;base64,'));
  } finally {
    registerImageEncoder(null);
    rmSync(dir, { recursive: true, force: true });
  }
});
