import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import {
  createClientHandshake,
  DualLaneScheduler,
  encodeBase64Url,
  RELAY_CLOSE_DEVICE_REMOVED,
  type WirePacket,
} from '@tidehand/remote-protocol';
import { nobleCryptoProvider } from '@tidehand/remote-protocol/noble';
import { openWorkspace } from '../storage/sqlite';
import { createHostIdentityService } from './identity';
import { createRemoteGateway } from './gateway';
import { wrapWsAsTransportLink } from './lan-server';
import { createRemoteService, type PowerBlocker } from './service';

function createMemoryVault() {
  const map = new Map<string, string>();
  return {
    get: async (id: string) => map.get(id),
    set: async (id: string, value: string) => {
      map.set(id, value);
    },
  };
}

function createFakePowerBlocker(): PowerBlocker & { activeIds: Set<number>; startCount: number; stopCount: number } {
  let nextId = 1;
  const activeIds = new Set<number>();
  return {
    activeIds,
    startCount: 0,
    stopCount: 0,
    start() {
      const id = nextId++;
      activeIds.add(id);
      this.startCount++;
      return id;
    },
    stop(id: number) {
      if (activeIds.delete(id)) this.stopCount++;
    },
    isStarted(id: number) {
      return activeIds.has(id);
    },
  };
}

async function connectMobileLan(params: {
  wsUrl: string;
  hostId: string;
  hostPubKey: Uint8Array;
  deviceId: string;
  deviceSeed: Uint8Array;
  cert: Awaited<
    ReturnType<Awaited<ReturnType<ReturnType<typeof createHostIdentityService>['ensure']>>['signCertificate']>
  >;
}) {
  const ws = new WebSocket(params.wsUrl);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  const closedInfo: { closed: boolean; code?: number; reason?: string } = { closed: false };
  const closePromise = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.once('close', (code, reason) => {
      closedInfo.closed = true;
      closedInfo.code = code;
      closedInfo.reason = reason.toString('utf8');
      resolve({ code, reason: closedInfo.reason });
    });
  });

  const link = wrapWsAsTransportLink(ws, 'lan');
  const scheduler = new DualLaneScheduler();
  scheduler.attachLink(link);
  const hs = createClientHandshake({
    crypto: nobleCryptoProvider,
    hostId: params.hostId,
    hostPubKey: params.hostPubKey,
    deviceId: params.deviceId,
    deviceSeed: params.deviceSeed,
    cert: params.cert,
  });

  const established = await new Promise<void>((resolve, reject) => {
    const offFrame = link.onFrame((raw) => {
      const packet = JSON.parse(raw) as WirePacket;
      if (packet.kind === 'handshake' && packet.message.kind === 'e2ee.host.accept') {
        try {
          const { confirmMessage } = hs.complete(packet.message);
          scheduler.enqueue({
            id: 'hs:confirm',
            lane: 'control',
            data: JSON.stringify({ kind: 'handshake', message: confirmMessage } satisfies WirePacket),
          });
          offFrame();
          resolve();
        } catch (err) {
          offFrame();
          reject(err);
        }
      }
    });
    ws.once('close', (code, reason) => reject(new Error(`CLOSED_${code}_${reason.toString('utf8')}`)));
    scheduler.enqueue({
      id: 'hs:init',
      lane: 'control',
      data: JSON.stringify({ kind: 'handshake', message: hs.initMessage } satisfies WirePacket),
    });
  });
  void established;
  // Wait briefly for host to process client.confirm.
  await new Promise((r) => setTimeout(r, 30));

  return {
    ws,
    closedInfo,
    closePromise,
    close() {
      ws.close(1000, 'client_done');
    },
  };
}

test('AC-M06-1, AC-M06-2 & AC-M06-3: master switch kills 2 active phones, single-device disable/restore/revoke isolates peer B, and powerSaveBlocker leaks 0 handles', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-wave3-m06-'));
  const store = openWorkspace(dir, () => {});
  const vault = createMemoryVault();
  const identitySvc = createHostIdentityService(store, vault);
  const identity = await identitySvc.ensure();
  const blocker = createFakePowerBlocker();

  const gateway = createRemoteGateway({
    store,
    hostVersion: '0.1.0',
    getHostIdentity: async () => ({ hostId: identity.hostId, hostName: identity.hostName }),
    isEnabled: () => store.get<{ id: string; enabled?: boolean }>('remote_settings', 'remote-mobile')?.enabled === true,
    invokeHostAction: async () => ({ ok: true, value: { ok: true } }),
  });

  const service = createRemoteService({
    store,
    getIdentity: () => identitySvc.ensure(),
    gateway,
    powerBlocker: blocker,
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseMdns: false,
  });

  try {
    // Enable remote access & keep-awake.
    await service.handlers['remote.setEnabled']({ enabled: true });
    await service.handlers['remote.setKeepAwake']({ enabled: true });
    assert.equal(service.isKeepAwakeActive(), false, 'no active devices yet -> blocker stays idle');

    // Verify startPairing generates a valid scannable QR SVG & URI.
    const pairResult = (await service.handlers['remote.startPairing']({})) as {
      codeId: string;
      pairUri: string;
      qrSvg: string;
      expiresAt: number;
    };
    assert.ok(pairResult.pairUri.startsWith('tidehand://pair?v=1'));
    assert.ok(pairResult.qrSvg.includes('<svg'));
    service.handlers['remote.cancelPairing']({ codeId: pairResult.codeId });

    // Admit two devices A and B.
    const seedA = nobleCryptoProvider.randomBytes(32);
    const pubA = encodeBase64Url(nobleCryptoProvider.ed25519PublicKey(seedA));
    const recA = service.devices.admitDevice({
      deviceId: 'phone-a',
      name: 'iPhone A',
      platform: 'ios',
      publicKey: pubA,
    });
    const certA = await identity.signCertificate(recA.id, recA.publicKey, recA.authEpoch);

    const seedB = nobleCryptoProvider.randomBytes(32);
    const pubB = encodeBase64Url(nobleCryptoProvider.ed25519PublicKey(seedB));
    const recB = service.devices.admitDevice({
      deviceId: 'phone-b',
      name: 'Pixel B',
      platform: 'android',
      publicKey: pubB,
    });
    const certB = await identity.signCertificate(recB.id, recB.publicKey, recB.authEpoch);

    const wsUrl = service.lanServer!.wsUrl;

    // Connect both phones concurrently.
    const connA = await connectMobileLan({
      wsUrl,
      hostId: identity.hostId,
      hostPubKey: identity.hostPubKey,
      deviceId: 'phone-a',
      deviceSeed: seedA,
      cert: certA,
    });
    const connB = await connectMobileLan({
      wsUrl,
      hostId: identity.hostId,
      hostPubKey: identity.hostPubKey,
      deviceId: 'phone-b',
      deviceSeed: seedB,
      cert: certB,
    });

    // AC-M06-3: active connection engages powerSaveBlocker.
    assert.equal(service.isKeepAwakeActive(), true);
    assert.equal(blocker.activeIds.size, 1);

    const stateOnline = await service.getState();
    assert.equal(stateOnline.activeConnections.length, 2);
    assert.equal(stateOnline.keepAwakeActive, true);

    // AC-M06-2: Disable phone A -> A drops immediately while B stays connected; A cannot reconnect until re-enabled.
    service.handlers['remote.setDeviceEnabled']({ deviceId: 'phone-a', enabled: false });
    const dropA = await connA.closePromise;
    assert.equal(dropA.code, 4401);
    assert.equal(connB.closedInfo.closed, false, 'phone B must stay online undisturbed');

    await assert.rejects(
      () =>
        connectMobileLan({
          wsUrl,
          hostId: identity.hostId,
          hostPubKey: identity.hostPubKey,
          deviceId: 'phone-a',
          deviceSeed: seedA,
          cert: certA,
        }),
      /CLOSED_4401/,
    );

    // Re-enable A -> A can reconnect seamlessly.
    service.handlers['remote.setDeviceEnabled']({ deviceId: 'phone-a', enabled: true });
    const connA2 = await connectMobileLan({
      wsUrl,
      hostId: identity.hostId,
      hostPubKey: identity.hostPubKey,
      deviceId: 'phone-a',
      deviceSeed: seedA,
      cert: certA,
    });
    assert.equal(connA2.closedInfo.closed, false);

    // Revoke A -> A receives 4410 and cannot reconnect even with old cert.
    await service.handlers['remote.revokeDevice']({ deviceId: 'phone-a' });
    const revokeDropA = await connA2.closePromise;
    assert.equal(revokeDropA.code, RELAY_CLOSE_DEVICE_REMOVED);
    assert.equal(connB.closedInfo.closed, false, 'phone B still untouched after A revoked');

    // Re-admit A as a fresh device so we can test AC-M06-1 with 2 active phones simultaneously.
    const recA2 = service.devices.admitDevice({
      deviceId: 'phone-a2',
      name: 'iPhone A2',
      platform: 'ios',
      publicKey: pubA,
    });
    const certA2 = await identity.signCertificate(recA2.id, recA2.publicKey, recA2.authEpoch);
    const connA3 = await connectMobileLan({
      wsUrl,
      hostId: identity.hostId,
      hostPubKey: identity.hostPubKey,
      deviceId: 'phone-a2',
      deviceSeed: seedA,
      cert: certA2,
    });

    // AC-M06-1: Turning master switch OFF immediately disconnects BOTH active phones with REMOTE_DISABLED, stops LAN listener, and releases powerSaveBlocker.
    await service.handlers['remote.setEnabled']({ enabled: false });
    const [endA, endB] = await Promise.all([connA3.closePromise, connB.closePromise]);
    assert.equal(endA.reason, 'REMOTE_DISABLED');
    assert.equal(endB.reason, 'REMOTE_DISABLED');
    assert.equal(service.lanServer, undefined);

    // AC-M06-3: zero powerSaveBlocker leaks.
    assert.equal(service.isKeepAwakeActive(), false);
    assert.equal(blocker.activeIds.size, 0);
    assert.equal(blocker.startCount, blocker.stopCount);
  } finally {
    await service.close();
    gateway.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
