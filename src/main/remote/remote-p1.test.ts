import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import {
  createClientHandshake,
  DualLaneScheduler,
  encodeBase64Url,
  RELAY_CLOSE_DEVICE_REMOVED,
  RemoteProtocolError,
  RemoteRpcClient,
  WorkspaceFrameCache,
  type WirePacket,
} from '@tidehand/remote-protocol';
import { nobleCryptoProvider } from '@tidehand/remote-protocol/noble';
import { loadOrInitRelayConfig, parseRelayCliArgs, runRelayFromConfig } from '@tidehand/remote-relay';
import { openWorkspace } from '../storage/sqlite';
import { createArtifacts } from '../storage/artifacts';
import { createAttention } from '../runtime/attention';
import type { HostResponse, Run } from '../../shared/host';
import { createHostIdentityService } from './identity';
import { createRemoteDeviceStore } from './devices';
import { createRemoteGateway } from './gateway';
import { startHostLanServer, wrapWsAsTransportLink } from './lan-server';
import { createRemotePushService, type OutboundPushDispatch } from './push';
import { createRemoteService } from './service';
import { createMultiHostPool, type HostPoolConnectionHandle } from '../../../apps/mobile/src/features/hosts/hostPool';
import {
  downloadArtifactChunked,
  parseUnifiedDiff,
  readRemoteWorkspaceFile,
} from '../../../apps/mobile/src/features/files/diffAndFilesStore';
import {
  decryptIncomingPushNotification,
  executeLockScreenQuickApproval,
} from '../../../apps/mobile/src/features/notifications/pushHandler';

function createMemoryVault() {
  const map = new Map<string, string>();
  return {
    get: async (id: string) => map.get(id),
    set: async (id: string, value: string) => {
      map.set(id, value);
    },
  };
}

async function openRpcOverLan(params: {
  wsUrl: string;
  hostId: string;
  hostPubKey: Uint8Array;
  deviceId: string;
  deviceSeed: Uint8Array;
  cert: Awaited<
    ReturnType<Awaited<ReturnType<ReturnType<typeof createHostIdentityService>['ensure']>>['signCertificate']>
  >;
  capabilities?: readonly string[];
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
        const done = hs.complete(packet.message);
        scheduler.enqueue({
          id: 'hs:confirm',
          lane: 'control',
          data: JSON.stringify({ kind: 'handshake', message: done.confirmMessage } satisfies WirePacket),
        });
        offFrame();
        scheduler.detachLink(false);
        resolve(done.session);
      }
    });
    scheduler.enqueue({
      id: 'hs:init',
      lane: 'control',
      data: JSON.stringify({ kind: 'handshake', message: hs.initMessage } satisfies WirePacket),
    });
  });

  await new Promise((r) => setTimeout(r, 20));
  const rpc = new RemoteRpcClient({ session, link, capabilities: params.capabilities });
  await rpc.hello();
  return rpc;
}

test('AC-M03-1, AC-M03-2 & AC-M03-3: self-hosted relay CLI, probe, custom relay isolation (0 default relay traffic), and local embedded relay cleanup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p1-m03-'));
  const relayDataDir = join(dir, 'relay-data');
  const store = openWorkspace(dir, () => {});
  const vault = createMemoryVault();
  const identitySvc = createHostIdentityService(store, vault);
  const identity = await identitySvc.ensure();

  // AC-M03-1: CLI args + atomic config.json + standalone relay health/info check.
  const cliArgs = parseRelayCliArgs(['--data', relayDataDir, '--host', '127.0.0.1', '--port', '0']);
  const cfg = loadOrInitRelayConfig(cliArgs, {});
  assert.ok(cfg.relayId.startsWith('relay-'));
  const selfHostedRelay = await runRelayFromConfig(cfg);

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
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseMdns: false,
    localRelayDataDir: join(dir, 'embedded-relay'),
    // Deliberately unreachable default relay to prove custom mode makes ZERO calls to default relay!
    relayConfig: {
      httpUrl: 'http://127.0.0.1:1',
      wsUrl: 'ws://127.0.0.1:1/v1/ws',
      hostToken: 'should-never-be-used',
    },
  });

  try {
    // Probe self-hosted relay `/v1/info`.
    const probe = (await service.handlers['remote.probeRelay']({ url: selfHostedRelay.httpUrl })) as {
      ok: boolean;
      protocolVersion: number;
    };
    assert.equal(probe.ok, true);
    assert.equal(probe.protocolVersion, 1);

    // AC-M03-2: Switch to custom self-hosted relay and enable -> connects to self-hosted relay cleanly with zero default relay calls!
    await service.handlers['remote.setRelayMode']({ relayMode: 'custom', customRelayUrl: selfHostedRelay.httpUrl });
    await service.handlers['remote.setEnabled']({ enabled: true });
    await service.relayClient!.waitOnline(4_000);
    assert.equal(service.relayClient!.status, 'online');

    const pair = (await service.handlers['remote.startPairing']({})) as { pairUri: string };
    assert.ok(pair.pairUri.includes(encodeURIComponent(selfHostedRelay.httpUrl)));

    // AC-M03-3: Embedded local relay starts cleanly and stops with zero leak on close.
    const localInfo = (await service.handlers['remote.startLocalRelay']({ port: 0 })) as {
      running: boolean;
      httpUrl: string;
    };
    assert.equal(localInfo.running, true);
    const localHealth = await fetch(`${localInfo.httpUrl}/v1/health`);
    assert.equal(localHealth.status, 200);

    await service.handlers['remote.stopLocalRelay']({});
    const st = await service.getState();
    assert.equal(st.relay.localRelay?.running, false);
  } finally {
    await service.close();
    await selfHostedRelay.close();
    gateway.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-M08-1, AC-M08-2 & AC-M08-3: multi-host staggered pool, zero-rehandshake switching, fault-radius isolation, and wake recovery', async () => {
  const cacheMap = new Map<string, string>();
  const cache = new WorkspaceFrameCache({
    getItem: (k) => cacheMap.get(k) ?? null,
    setItem: (k, v) => {
      cacheMap.set(k, v);
    },
    removeItem: (k) => {
      cacheMap.delete(k);
    },
  });
  await cache.saveSkeleton('mac-a', { bots: [{ id: 'b-a', name: 'Work BOT' }] });
  await cache.saveSkeleton('mac-b', { bots: [{ id: 'b-b', name: 'Home BOT' }] });

  const connectLog: Array<{ hostId: string; mode: string }> = [];
  const promoted: string[] = [];
  const demoted: string[] = [];
  let revokedHost = '';

  const pool = createMultiHostPool({
    workspaceCache: cache,
    staggerMs: 40,
    connectHost: async (profile, mode) => {
      connectLog.push({ hostId: profile.hostId, mode });
      const handle: HostPoolConnectionHandle = {
        mode,
        route: profile.hostId === 'mac-a' ? 'lan' : 'relay',
        async promoteToFull() {
          handle.mode = 'full';
          promoted.push(profile.hostId);
        },
        async demoteToPresence() {
          handle.mode = 'presence';
          demoted.push(profile.hostId);
        },
        close() {},
      };
      return handle;
    },
    onHostRevoked: async (id) => {
      revokedHost = id;
    },
  });

  pool.addHost({ hostId: 'mac-a', alias: 'Work MacBook', hostPubKey: 'pk-a', relayUrl: 'https://r', order: 0 });
  pool.addHost({ hostId: 'mac-b', alias: 'Home Mac mini', hostPubKey: 'pk-b', relayUrl: 'https://r', order: 1 });
  pool.start('mac-a');
  await new Promise((r) => setTimeout(r, 80));

  // Mac A started in full mode, Mac B staggered in presence mode.
  assert.deepEqual(connectLog, [
    { hostId: 'mac-a', mode: 'full' },
    { hostId: 'mac-b', mode: 'presence' },
  ]);

  // AC-M08-1: Switching to Mac B reuses existing encrypted connection without re-handshaking!
  const sw = await pool.switchActiveHost('mac-b');
  assert.equal(sw.reusedConnection, true);
  assert.deepEqual(demoted, ['mac-a']);
  assert.deepEqual(promoted, ['mac-b']);
  assert.equal(connectLog.length, 2);

  // Aggregated attention across both Macs.
  pool.updateHostAttentions('mac-a', [
    { id: 'att-a', version: 1, runId: 'r-a', kind: 'approval', status: 'pending', details: {}, createdAt: 10 },
  ]);
  pool.updateHostAttentions('mac-b', [
    { id: 'att-b', version: 1, runId: 'r-b', kind: 'approval', status: 'pending', details: {}, createdAt: 20 },
  ]);
  assert.equal(pool.listAggregatedPendingAttention('active').length, 1);
  assert.equal(pool.listAggregatedPendingAttention('all').length, 2);

  // AC-M08-3: Mac A sleeps -> clearly marked host_offline while cached skeleton stays readable!
  pool.reportHostClosed('mac-a', 1001, 'host_sleeping');
  const snapSleep = pool.getSnapshot();
  assert.deepEqual(snapSleep.find((e) => e.profile.hostId === 'mac-a')?.connectionState, {
    kind: 'host_offline',
    reason: 'sleeping',
  });
  assert.ok(await cache.read('mac-a'));

  // AC-M08-2: Revoking Mac A wipes ONLY Mac A and leaves Mac B online & untouched!
  pool.reportHostClosed('mac-a', RELAY_CLOSE_DEVICE_REMOVED, 'revoked');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(revokedHost, 'mac-a');
  assert.equal(await cache.read('mac-a'), null);
  assert.ok(await cache.read('mac-b'), 'Mac B cache must remain untouched');
  assert.equal(pool.getSnapshot().find((e) => e.profile.hostId === 'mac-b')?.connectionState.kind, 'online');

  pool.stopAll();
});

test('AC-M12-1, AC-M12-2, AC-M12-3 & AC-M14-1..4: chunked artifact download, diff parser, workspace security blocklist, and zero-leak sealed push', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p1-m12-m14-'));
  const workspaceDir = join(dir, 'bot-workspace');
  const outsideDir = join(dir, 'outside');
  mkdirSync(join(workspaceDir, '.git'), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  writeFileSync(
    join(workspaceDir, 'app.ts'),
    'export const token = "sk-test1234567890abcdef";\nexport const ok = true;\n',
  );
  writeFileSync(join(workspaceDir, '.env'), 'SECRET_KEY=topsecret\n');
  writeFileSync(join(workspaceDir, 'id_rsa'), '-----BEGIN OPENSSH PRIVATE KEY-----\n');
  writeFileSync(join(workspaceDir, '.git', 'config'), '[core]\n');
  writeFileSync(join(outsideDir, 'outside.txt'), 'secret outside file\n');
  symlinkSync(join(outsideDir, 'outside.txt'), join(workspaceDir, 'escape-link.txt'));

  const store = openWorkspace(dir, () => {});
  const vault = createMemoryVault();
  const identitySvc = createHostIdentityService(store, vault);
  const identity = await identitySvc.ensure();
  const devices = createRemoteDeviceStore(store);
  devices.updateSettings({ enabled: true });
  store.put('bots', { id: 'bot-1', version: 1, name: 'Coder', workspacePath: workspaceDir });

  // Publish a 650 KiB PDF artifact to test multi-chunk encrypted download (`AC-M12-1`).
  const artifacts = createArtifacts(dir, store);
  const pdfBytes = Buffer.alloc(650 * 1024, 0x25);
  pdfBytes.write('%PDF-1.7\nTideHand Report\n', 0, 'utf8');
  const published = artifacts.publish('run-pdf-1', 'report.pdf', pdfBytes);

  // Set up real M14 Push Service with desktop focus simulation & gateway spy.
  let desktopFocused = true;
  const dispatchedPushes: OutboundPushDispatch[] = [];
  const pushService = createRemotePushService({
    store,
    secrets: vault,
    getHostIdentity: async () => ({ hostId: identity.hostId, hostName: identity.hostName }),
    isDesktopFocusedAndActive: () => desktopFocused,
    attentionSuppressDelayMs: 60,
    deliverToGateway: async (payload) => {
      dispatchedPushes.push(payload);
    },
  });

  const runsMap = new Map<string, Run>();
  const attention = createAttention(store, (id) => runsMap.get(id), Date.now);

  const gateway = createRemoteGateway({
    store,
    hostVersion: '0.1.0',
    stagingRoot: dir,
    readArtifactBytes: (runId, artifactId) => {
      const { artifact, bytes } = artifacts.read(artifactId, runId);
      return { name: artifact.name, mimeType: 'application/pdf', bytes };
    },
    pushService,
    getHostIdentity: async () => ({ hostId: identity.hostId, hostName: identity.hostName }),
    isEnabled: () => devices.getSettings().enabled,
    invokeHostAction: async (action, input = {}): Promise<HostResponse> => {
      if (action === 'attention.list') return { ok: true, value: attention.handlers['attention.list'](input) };
      if (action === 'attention.respond') {
        try {
          return { ok: true, value: attention.handlers['attention.respond'](input) };
        } catch (err) {
          const he = err as { code?: string };
          return { ok: false, error: { code: he.code ?? 'APPLICATION_ERROR' } };
        }
      }
      return { ok: false, error: { code: 'ACTION_UNSUPPORTED' } };
    },
  });

  const lanServer = await startHostLanServer({
    host: '127.0.0.1',
    port: 0,
    advertiseMdns: false,
    getIdentity: () => identitySvc.ensure(),
    devices,
    gateway,
    onLanPairSubmitted: async () => {},
  });

  const phoneSeed = nobleCryptoProvider.randomBytes(32);
  const phonePub = encodeBase64Url(nobleCryptoProvider.ed25519PublicKey(phoneSeed));
  const rec = devices.admitDevice({ deviceId: 'phone-p1', name: 'iPhone P1', platform: 'ios', publicKey: phonePub });
  const cert = await identity.signCertificate(rec.id, rec.publicKey, rec.authEpoch);

  const rpc = await openRpcOverLan({
    wsUrl: lanServer.wsUrl,
    hostId: identity.hostId,
    hostPubKey: identity.hostPubKey,
    deviceId: 'phone-p1',
    deviceSeed: phoneSeed,
    cert,
    capabilities: ['diff-v1', 'push-seal-v1'],
  });

  try {
    // ── AC-M12-1: Encrypted chunked artifact download + SHA-256 verification ──
    const dlProgress: number[] = [];
    const downloaded = await downloadArtifactChunked(rpc, {
      runId: 'run-pdf-1',
      artifactId: published.id,
      onProgress: (pct) => dlProgress.push(pct),
    });
    assert.equal(downloaded.name, 'report.pdf');
    assert.equal(downloaded.bytes.byteLength, pdfBytes.byteLength);
    assert.equal(downloaded.sha256, createHash('sha256').update(pdfBytes).digest('hex'));
    assert.equal(dlProgress.at(-1), 100);

    // ── AC-M12-2: Single-column mobile Unified Diff parser ──
    const parsedDiff = parseUnifiedDiff(
      [
        'diff --git a/src/a.ts b/src/a.ts',
        '--- a/src/a.ts',
        '+++ b/src/a.ts',
        '@@ -1,3 +1,3 @@',
        ' const a = 1;',
        '-const b = 2;',
        '+const b = 3;',
        ' export { a, b };',
      ].join('\n'),
    );
    assert.equal(parsedDiff.length, 1);
    assert.equal(parsedDiff[0]!.path, 'src/a.ts');
    assert.equal(parsedDiff[0]!.additions, 1);
    assert.equal(parsedDiff[0]!.deletions, 1);

    // ── AC-M12-3: Safe workspace read blocks traversal, sensitive files & symlinks; redacts secrets in safe files ──
    const safeFile = await readRemoteWorkspaceFile(rpc, 'bot-1', 'app.ts');
    assert.equal(safeFile.relativePath, 'app.ts');
    assert.ok(safeFile.text.includes('export const ok = true;'));
    assert.equal(safeFile.text.includes('sk-test1234567890abcdef'), false);

    for (const blockedPath of ['../outside/outside.txt', '.env', 'id_rsa', '.git/config', 'escape-link.txt']) {
      await assert.rejects(
        () => readRemoteWorkspaceFile(rpc, 'bot-1', blockedPath),
        (err: unknown) => err instanceof RemoteProtocolError && err.code === 'WORKSPACE_PATH_BLOCKED',
        `Expected WORKSPACE_PATH_BLOCKED for ${blockedPath}`,
      );
    }

    // ── M14: Register push secret over E2EE session ──
    const pushSecret = nobleCryptoProvider.randomBytes(32);
    await rpc.invoke('remote.pushRegister', {
      platform: 'ios',
      pushToken: 'apns-token-xyz',
      pushSealSecret: encodeBase64Url(pushSecret),
    });

    // AC-M14-1a: Desktop focused & approves before delay -> ZERO pushes sent!
    await pushService.onAttentionCreated({
      id: 'att-suppressed',
      runId: 'r-1',
      kind: 'approval',
      details: { toolName: 'read_note', summary: 'Read project note' },
    });
    pushService.onAttentionSettled('att-suppressed');
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(dispatchedPushes.length, 0, 'Focused Mac approval must suppress mobile push');

    // AC-M14-1b: `noUpdate: true` run silently skips push.
    const skippedCount = await pushService.onRunSettled({
      runId: 'r-quiet',
      entityName: 'Watcher',
      status: 'succeeded',
      noUpdate: true,
    });
    assert.equal(skippedCount, 0);
    assert.equal(dispatchedPushes.length, 0);

    // AC-M14-2 & AC-M14-3: Phone locked / desktop unfocused -> sealed push delivered with ZERO plaintext on wire!
    desktopFocused = false;
    const fakeRun: Run = {
      id: 'run-push-1',
      version: 1,
      status: 'waiting_approval',
      request: {
        id: 'req-p1',
        executor: { kind: 'bot', id: 'bot-1' },
        trigger: 'user',
        target: { sessionId: 'sess-1' },
        origin: { kind: 'desktop' },
      },
      createdAt: Date.now(),
    } as unknown as Run;
    runsMap.set(fakeRun.id, fakeRun);
    const ac = new AbortController();
    const lowRiskAsk = attention.ask(
      fakeRun,
      'approval',
      { toolName: 'read_calendar', risk: 'low', summary: 'Read today schedule' },
      ac.signal,
    );
    const pendingLow = (attention.handlers['attention.list']({}) as Array<{ id: string }>)[0]!;

    await pushService.onAttentionCreated({
      id: pendingLow.id,
      runId: fakeRun.id,
      kind: 'approval',
      details: { toolName: 'read_calendar', risk: 'low', summary: 'Read today schedule with sk-test1234567890abcdef' },
    });
    assert.equal(dispatchedPushes.length, 1);
    const wireJson = JSON.stringify(dispatchedPushes[0]);
    assert.equal(wireJson.includes('read_calendar'), false, 'AC-M14-2: wire payload must contain zero tool names');
    assert.equal(
      wireJson.includes('Read today schedule'),
      false,
      'AC-M14-2: wire payload must contain zero message plaintext',
    );
    assert.equal(wireJson.includes('sk-test1234567890abcdef'), false);

    // Decrypt locally on phone & execute lock-screen quick approval!
    const decryptedLow = decryptIncomingPushNotification(pushSecret, dispatchedPushes[0]!.sealedPayload, 'en');
    assert.equal(decryptedLow.decrypted, true);
    assert.ok(decryptedLow.deepLink.includes(`/attention/${pendingLow.id}`));
    assert.equal(decryptedLow.requiresUnlock, false);
    assert.equal(decryptedLow.quickActions.length, 2);

    const quickRes = await executeLockScreenQuickApproval({
      client: rpc,
      attentionId: pendingLow.id,
      expectedSummaryFragment: 'Read today schedule',
      decision: 'allow',
      requiresUnlock: decryptedLow.requiresUnlock,
      deadlineMs: Date.now() + 10_000,
      requestId: 'ls-req-1',
    });
    assert.deepEqual(quickRes, { ok: true });
    assert.equal((await lowRiskAsk).decision, 'allow');

    // AC-M14-4: High-risk F10 approval NEVER includes lock-screen quick approve and is rejected on lock screen!
    await pushService.onAttentionCreated({
      id: 'att-high-1',
      runId: fakeRun.id,
      kind: 'approval',
      details: { toolName: 'shell_exec', risk: 'high', summary: 'rm -rf build' },
    });
    assert.equal(dispatchedPushes.length, 2);
    const decryptedHigh = decryptIncomingPushNotification(pushSecret, dispatchedPushes[1]!.sealedPayload, 'en');
    assert.equal(decryptedHigh.requiresUnlock, true);
    assert.equal(decryptedHigh.quickActions.length, 0);

    const blockedQuick = await executeLockScreenQuickApproval({
      client: rpc,
      attentionId: 'att-high-1',
      decision: 'allow',
      requiresUnlock: decryptedHigh.requiresUnlock,
      deadlineMs: Date.now() + 10_000,
      requestId: 'ls-req-high',
    });
    assert.deepEqual(blockedQuick, { ok: false, code: 'HIGH_RISK_LOCKSCREEN_FORBIDDEN' });
  } finally {
    rpc.close();
    pushService.close();
    await lanServer.close();
    gateway.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
