import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import {
  createClientHandshake,
  DualLaneScheduler,
  encodeBase64Url,
  RemoteRpcClient,
  type WirePacket,
} from '@tidehand/remote-protocol';
import { nobleCryptoProvider } from '@tidehand/remote-protocol/noble';
import { startRelayServer, type RelayPushDispatch } from '@tidehand/remote-relay';
import { openWorkspace } from '../storage/sqlite';
import { createWorkspaceFiles } from '../domains/workspace-files';
import { createHostIdentityService } from './identity';
import { createRemoteDeviceStore } from './devices';
import { createRemoteGateway } from './gateway';
import { startHostLanServer, wrapWsAsTransportLink } from './lan-server';
import { createRemotePushService } from './push';
import {
  applyRemoteTurnChangeAction,
  downloadArtifactChunked,
  getRemoteTurnChangeDetail,
  listRemoteRunArtifacts,
  listRemoteTurnChanges,
  listRemoteWorkspaceFiles,
  readRemoteWorkspaceFile,
} from '../../../apps/mobile/src/features/files/diffAndFilesStore';
import { decryptIncomingPushNotification } from '../../../apps/mobile/src/features/notifications/pushHandler';
import {
  getStoredPushSealSecret,
  registerHostSealedPush,
  unregisterHostSealedPush,
} from '../../../apps/mobile/src/features/notifications/pushRegistration';

function createMemoryVault() {
  const map = new Map<string, string>();
  return {
    get: async (id: string) => map.get(id),
    set: async (id: string, value: string) => {
      map.set(id, value);
    },
  };
}

function createMemorySecrets() {
  const map = new Map<string, string>();
  return {
    getItemAsync: async (k: string) => map.get(k) ?? null,
    setItemAsync: async (k: string, v: string) => {
      map.set(k, v);
    },
    deleteItemAsync: async (k: string) => {
      map.delete(k);
    },
  };
}

async function openRpc(params: {
  wsUrl: string;
  hostId: string;
  hostPubKey: Uint8Array;
  deviceId: string;
  deviceSeed: Uint8Array;
  cert: Awaited<
    ReturnType<Awaited<ReturnType<ReturnType<typeof createHostIdentityService>['ensure']>>['signCertificate']>
  >;
}): Promise<RemoteRpcClient> {
  const ws = new WebSocket(params.wsUrl);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  const link = wrapWsAsTransportLink(ws, 'lan');
  const hs = createClientHandshake({
    crypto: nobleCryptoProvider,
    hostId: params.hostId,
    hostPubKey: params.hostPubKey,
    deviceId: params.deviceId,
    deviceSeed: params.deviceSeed,
    cert: params.cert,
  });

  const session = await new Promise<ReturnType<typeof hs.complete>['session']>((resolve, reject) => {
    const scheduler = new DualLaneScheduler();
    scheduler.attachLink(link);
    const offFrame = link.onFrame((raw) => {
      const packet = JSON.parse(raw) as WirePacket;
      if (packet.kind === 'handshake' && packet.message.kind === 'e2ee.host.accept') {
        try {
          const done = hs.complete(packet.message);
          scheduler.enqueue({
            id: 'hs:confirm',
            lane: 'control',
            data: JSON.stringify({ kind: 'handshake', message: done.confirmMessage } satisfies WirePacket),
          });
          offFrame();
          scheduler.detachLink(false);
          resolve(done.session);
        } catch (err) {
          offFrame();
          reject(err);
        }
      }
    });
    scheduler.enqueue({
      id: 'hs:init',
      lane: 'control',
      data: JSON.stringify({ kind: 'handshake', message: hs.initMessage } satisfies WirePacket),
    });
  });

  await new Promise((r) => setTimeout(r, 20));
  const rpc = new RemoteRpcClient({ session, link, capabilities: ['diff-v1', 'push-seal-v1'] });
  await rpc.hello();
  return rpc;
}

test('P1 E2E (M12 + M14): relay zero-knowledge /v1/push/dispatch, sealed push round-trip, workspace files, turnChanges diff/undo, and chunked artifacts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p1-closure-'));
  const wsRoot = join(dir, 'project');
  mkdirSync(join(wsRoot, 'src'), { recursive: true });
  writeFileSync(join(wsRoot, 'src', 'index.ts'), 'export const hello = "world";\n', 'utf8');
  writeFileSync(join(wsRoot, '.env'), 'SECRET_KEY=super-secret\n', 'utf8');

  const store = openWorkspace(dir, () => {});
  const vault = createMemoryVault();
  const identitySvc = createHostIdentityService(store, vault);
  const identity = await identitySvc.ensure();
  const devices = createRemoteDeviceStore(store);
  devices.updateSettings({ enabled: true });

  store.put('bots', { id: 'bot-1', version: 1, name: 'Coder', role: 'Dev', workspacePath: wsRoot });

  const receivedPushDispatches: RelayPushDispatch[] = [];
  const relay = await startRelayServer({
    host: '127.0.0.1',
    port: 0,
    onPushDispatch: (dispatch) => {
      receivedPushDispatches.push(dispatch);
    },
  });
  const { hostToken } = relay.registerHost(identity.hostId);

  const deviceId = 'dev-p1-1';
  const relayDeviceTokenHash = createHash('sha256').update('tok-1', 'utf8').digest('hex');
  relay.store.upsertPeer({
    peerId: deviceId,
    hostId: identity.hostId,
    role: 'device',
    tokenHash: relayDeviceTokenHash,
    revoked: false,
    createdAt: Date.now(),
  });

  // 1. Relay /v1/push/dispatch must reject unauthenticated and plaintext payloads.
  const unauthRes = await fetch(`${relay.httpUrl}/v1/push/dispatch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(unauthRes.status, 401);

  const plaintextRes = await fetch(`${relay.httpUrl}/v1/push/dispatch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${hostToken}` },
    body: JSON.stringify({
      deviceId,
      platform: 'ios',
      pushToken: 'apns-tok-1',
      collapseId: 'th:1',
      title: 'Leaked plaintext!',
      sealedPayload: { v: 1, salt: 'aa', iv: 'bb', ct: 'cc' },
    }),
  });
  assert.equal(plaintextRes.status, 400);

  const pushService = createRemotePushService({
    store,
    secrets: vault,
    getHostIdentity: async () => ({ hostId: identity.hostId, hostName: 'Studio Mac' }),
    deliverToGateway: async (payload) => {
      const res = await fetch(`${relay.httpUrl}/v1/push/dispatch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${hostToken}` },
        body: JSON.stringify(payload),
      });
      assert.equal(res.status, 202);
    },
  });

  const wsFiles = createWorkspaceFiles(store, (botId) => {
    const bot = store.get<{ id: string; workspacePath?: string }>('bots', botId);
    if (!bot) throw new Error('BOT_NOT_FOUND');
    return bot;
  });

  const artifactContent = Buffer.from('# Weekly Report\n\nAll checks passed.\n', 'utf8');
  let undoConfirmed = false;

  const gateway = createRemoteGateway({
    store,
    hostVersion: '0.1.0',
    stagingRoot: dir,
    pushService,
    readArtifactBytes: (runId, artifactId) => {
      assert.equal(runId, 'run-art-1');
      assert.equal(artifactId, 'art-1');
      return { name: 'report.md', mimeType: 'text/markdown', bytes: artifactContent };
    },
    getHostIdentity: async () => ({ hostId: identity.hostId, hostName: 'Studio Mac' }),
    isEnabled: () => true,
    invokeHostAction: async (action, input = {}) => {
      if (action === 'workspace.listFiles') {
        return { ok: true, value: await wsFiles.handlers['workspace.listFiles'](input) };
      }
      if (action === 'turnChanges.list') {
        return {
          ok: true,
          value: [
            {
              id: 'cs-1',
              botId: 'bot-1',
              sessionId: 'sess-1',
              runId: 'run-1',
              anchorMessageId: 'msg-1',
              createdAt: 1000,
              status: 'applied',
              isReversible: true,
              files: [{ path: 'src/index.ts', status: 'modified', additions: 1, deletions: 1 }],
            },
          ],
        };
      }
      if (action === 'turnChanges.get') {
        return {
          ok: true,
          value: {
            id: 'cs-1',
            botId: 'bot-1',
            sessionId: 'sess-1',
            runId: 'run-1',
            createdAt: 1000,
            status: 'applied',
            isReversible: true,
            files: [{ path: 'src/index.ts', status: 'modified', additions: 1, deletions: 1 }],
            unifiedDiff: '--- a/src/index.ts\n+++ b/src/index.ts\n@@ -1,1 +1,1 @@\n-old\n+new\n',
          },
        };
      }
      if (action === 'turnChanges.applyAction') {
        undoConfirmed = input.confirmedHighRisk === true;
        return { ok: true, value: { ok: true, status: 'reverted' } };
      }
      if (action === 'artifacts.list') {
        return {
          ok: true,
          value: [{ id: 'art-1', runId: 'run-art-1', name: 'report.md', bytes: artifactContent.byteLength }],
        };
      }
      return { ok: true, value: { ok: true } };
    },
  });

  const lan = await startHostLanServer({
    host: '127.0.0.1',
    port: 0,
    advertiseMdns: false,
    getIdentity: () => identitySvc.ensure(),
    devices,
    gateway,
    onLanPairSubmitted: async () => {},
  });

  const deviceSeed = nobleCryptoProvider.randomBytes(32);
  const devicePubB64 = encodeBase64Url(nobleCryptoProvider.ed25519PublicKey(deviceSeed));
  const rec = devices.admitDevice({
    deviceId,
    name: 'iPhone P1',
    platform: 'ios',
    publicKey: devicePubB64,
  });
  const cert = await identity.signCertificate(rec.id, rec.publicKey, rec.authEpoch);

  const rpc = await openRpc({
    wsUrl: lan.wsUrl,
    hostId: identity.hostId,
    hostPubKey: identity.hostPubKey,
    deviceId,
    deviceSeed,
    cert,
  });

  const mobileSecrets = createMemorySecrets();

  try {
    // 2. M14 sealed push registration -> host dispatch through relay -> mobile decrypt.
    const reg = await registerHostSealedPush({
      hostId: identity.hostId,
      platform: 'ios',
      rpc,
      secrets: mobileSecrets,
      pushTokenOverride: 'apns-device-token-123',
    });
    assert.equal(reg.registered, true);

    await pushService.onAttentionCreated({
      id: 'att-77',
      runId: 'run-77',
      kind: 'approval',
      details: { toolName: 'read_file', summary: 'Inspect README.md' },
    });

    assert.equal(receivedPushDispatches.length, 1);
    const wire = receivedPushDispatches[0]!;
    assert.equal(JSON.stringify(wire).includes('Inspect README.md'), false, 'relay must never see plaintext');

    const storedSecret = await getStoredPushSealSecret(mobileSecrets, identity.hostId);
    assert.ok(storedSecret);
    const decrypted = decryptIncomingPushNotification(storedSecret, wire.sealedPayload, 'en');
    assert.equal(decrypted.decrypted, true);
    assert.equal(decrypted.body, 'Inspect README.md');
    assert.equal(decrypted.deepLink, `tidehand://host/${identity.hostId}/attention/att-77`);

    await unregisterHostSealedPush({ hostId: identity.hostId, rpc, secrets: mobileSecrets });
    assert.equal(await getStoredPushSealSecret(mobileSecrets, identity.hostId), null);

    // 3. M12 workspace list + safe read + blocked .env read.
    const files = await listRemoteWorkspaceFiles(rpc, 'bot-1');
    assert.equal(files.items.length, 1);
    assert.equal(files.items[0]!.displayPath, 'src/index.ts');

    const readOk = await readRemoteWorkspaceFile(rpc, 'bot-1', 'src/index.ts');
    assert.ok(readOk.text.includes('hello'));
    await assert.rejects(() => readRemoteWorkspaceFile(rpc, 'bot-1', '.env'), /WORKSPACE_PATH_BLOCKED/);

    // 4. M12 turnChanges list + get + high-risk confirmed undo.
    const changes = await listRemoteTurnChanges(rpc, { botId: 'bot-1', sessionId: 'sess-1' });
    assert.equal(changes.length, 1);
    const detail = await getRemoteTurnChangeDetail(rpc, { botId: 'bot-1', sessionId: 'sess-1', changeSetId: 'cs-1' });
    assert.ok(detail.unifiedDiff.includes('+new'));
    const undoRes = await applyRemoteTurnChangeAction(rpc, {
      botId: 'bot-1',
      sessionId: 'sess-1',
      changeSetId: 'cs-1',
      action: 'undo',
      confirmedHighRisk: true,
    });
    assert.equal(undoRes.status, 'reverted');
    assert.equal(undoConfirmed, true);

    // 5. M12 run artifacts list + chunked E2EE download.
    const arts = await listRemoteRunArtifacts(rpc, 'run-art-1');
    assert.equal(arts.length, 1);
    const downloaded = await downloadArtifactChunked(rpc, { runId: 'run-art-1', artifactId: 'art-1' });
    assert.equal(new TextDecoder().decode(downloaded.bytes), '# Weekly Report\n\nAll checks passed.\n');
  } finally {
    rpc.close();
    pushService.close();
    await lan.close();
    gateway.close();
    await relay.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
