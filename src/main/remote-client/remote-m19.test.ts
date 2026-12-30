import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startRelayServer } from '@tidehand/remote-relay';
import { reconcileReconnectedHost } from '@tidehand/remote-client';
import { HostError, type Data, type HostResponse } from '../../shared/host';
import { createHostRouter } from '../desktop/host-router';
import { createDomains } from '../domains';
import { createRuntime } from '../runtime/runs';
import { createArtifacts } from '../storage/artifacts';
import { openWorkspace } from '../storage/sqlite';
import {
  createHostIdentityService,
  createRemoteAclStore,
  createRemoteEventBus,
  createRemoteGateway,
  createRemoteService,
  type SecretVault,
} from '../remote';
import {
  computeHostPubKeyFingerprint,
  createDesktopRemoteClientPool,
  createDesktopRemoteClientStorage,
  createMemoryRemoteClientSecretVault,
  isPrivateOrLoopbackHost,
  parseDnsSdBrowseLine,
  parseDnsSdLookupOutput,
  REMOTE_CLIENT_SECRET_PREFIX,
} from './index';

function makeHostVault(): SecretVault {
  const map = new Map<string, string>();
  return {
    async get(id) {
      return map.get(id);
    },
    async set(id, val) {
      map.set(id, val);
    },
  };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 5_000, intervalMs = 30): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  assert.ok(await predicate(), `waitFor timed out after ${timeoutMs}ms`);
}

async function createRealTestHost(options?: {
  relayConfig?: { httpUrl: string; wsUrl: string; hostToken: string };
  relayMode?: 'lan_only' | 'custom';
}) {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-m19-host-'));
  const store = openWorkspace(root);
  const runtime = createRuntime(store);
  const secrets = makeHostVault();
  const aclStore = createRemoteAclStore(store);
  const artifacts = createArtifacts(root, store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root, aclStore });

  const allHandlers: Record<string, (input: Data) => unknown> = {
    ...runtime.handlers,
    ...domains.handlers,
    'models.list': () => ({
      connections: [{ id: 'conn-1', name: 'Owner Key', kind: 'openai' }],
      models: [{ id: 'm1', modelId: 'gpt-4o', name: 'GPT-4o', connectionId: 'conn-1' }],
      routes: [],
    }),
  };

  async function invokeHostAction(action: string, input: Data = {}): Promise<HostResponse> {
    const fn = allHandlers[action];
    if (!fn) return { ok: false, error: { code: 'ACTION_UNSUPPORTED' } };
    try {
      const value = await fn(input);
      return { ok: true, value };
    } catch (error) {
      if (error instanceof HostError) {
        return { ok: false, error: { code: error.code, ...(error.details ? { details: error.details } : {}) } };
      }
      return { ok: false, error: { code: 'APPLICATION_ERROR' } };
    }
  }

  const identity = createHostIdentityService(store, secrets);
  const ensured = await identity.ensure();
  const eventBus = createRemoteEventBus({ store, aclStore });
  const gateway = createRemoteGateway({
    store,
    aclStore,
    eventBus,
    hostVersion: '0.2.0',
    stagingRoot: root,
    getHostIdentity: async () => ({ hostId: ensured.hostId, hostName: ensured.hostName }),
    isEnabled: () => true,
    invokeHostAction,
    readArtifactBytes: (runId, artifactId) => {
      const loaded = artifacts.read(artifactId, runId);
      return { name: loaded.artifact.name, bytes: loaded.bytes };
    },
  });

  const service = createRemoteService({
    store,
    secrets,
    aclStore,
    getIdentity: () => identity.ensure(),
    gateway,
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseMdns: false,
    relayConfig: options?.relayConfig,
  });

  const botA = domains.handlers['bots.save']!({
    name: 'Family Cooking Helper',
    role: 'Help with daily recipes.',
    permissionPolicy: 'ask',
  }) as { id: string; name: string };
  const botB = domains.handlers['bots.save']!({
    name: 'Owner Private Vault',
    role: 'Private finance notes.',
    permissionPolicy: 'trusted',
  }) as { id: string; name: string };

  if (options?.relayMode === 'lan_only') {
    await service.handlers['remote.setRelayMode']!({ relayMode: 'lan_only' });
  } else if (options?.relayConfig) {
    await service.handlers['remote.setRelayMode']!({
      relayMode: 'custom',
      customRelayUrl: options.relayConfig.httpUrl,
    });
  }
  await service.handlers['remote.setEnabled']!({ enabled: true });

  return {
    root,
    store,
    runtime,
    domains,
    artifacts,
    aclStore,
    identity: ensured,
    gateway,
    service,
    botA,
    botB,
    async close() {
      await service.close();
      gateway.close();
      store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('M19 unit: mDNS dns-sd parsers, fingerprint helper, and private LAN proxy bypass detection', () => {
  const addEv = parseDnsSdBrowseLine(
    '17:40:12.104  Add        2   4 local.               _tidehand._tcp.      th-aBcDeF123456',
  );
  assert.deepEqual(addEv, {
    action: 'add',
    domain: 'local',
    serviceType: '_tidehand._tcp',
    instanceName: 'th-aBcDeF123456',
  });

  const rmvEv = parseDnsSdBrowseLine(
    '17:41:00.000  Rmv        0   4 local.               _tidehand._tcp.      th-aBcDeF123456',
  );
  assert.equal(rmvEv?.action, 'remove');

  const lookup = parseDnsSdLookupOutput(
    [
      'Lookup th-aBcDeF123456._tidehand._tcp.local',
      '17:40:12.220  th-aBcDeF123456._tidehand._tcp.local. can be reached at Studio-Mac.local.:54321 (interface 4)',
      ' v=1 hid=aBcDeF123456 p=54321',
    ].join('\n'),
  );
  assert.deepEqual(lookup, {
    hostTarget: 'Studio-Mac.local',
    port: 54321,
    txt: { v: '1', hid: 'aBcDeF123456', p: '54321' },
  });

  assert.equal(isPrivateOrLoopbackHost('127.0.0.1'), true);
  assert.equal(isPrivateOrLoopbackHost('192.168.1.24'), true);
  assert.equal(isPrivateOrLoopbackHost('10.0.0.8'), true);
  assert.equal(isPrivateOrLoopbackHost('172.24.0.2'), true);
  assert.equal(isPrivateOrLoopbackHost('100.64.10.2'), true);
  assert.equal(isPrivateOrLoopbackHost('studio-mac.local'), true);
  assert.equal(isPrivateOrLoopbackHost('relay.tidehand.app'), false);
  assert.equal(isPrivateOrLoopbackHost('8.8.8.8'), false);
});

test('AC-M19-1: Desktop-to-Desktop LAN pairing, direct LAN RPC, and mDNS DHCP/port change self-healing', async () => {
  const host = await createRealTestHost({ relayMode: 'lan_only' });
  const clientUserData = mkdtempSync(join(tmpdir(), 'tidehand-m19-client-'));
  const clientVault = createMemoryRemoteClientSecretVault();
  const clientStorage = createDesktopRemoteClientStorage({ userDataDir: clientUserData, secrets: clientVault });
  const clientPool = createDesktopRemoteClientPool({
    storage: clientStorage,
    mdnsEnabled: false,
    deviceName: 'Bedroom MacBook Air',
    platform: 'macos',
  });
  const router = createHostRouter({
    localInvoke: async () => ({ ok: true, value: { local: true } }),
    remoteClients: clientPool,
  });

  try {
    const started = (await host.service.handlers['remote.startPairing']!({})) as { pairUri: string };
    const hostLanPort1 = host.service.lanServer!.port;
    assert.ok(hostLanPort1 > 0);
    // Point pairUri lanHint explicitly to 127.0.0.1:<port> for deterministic loopback LAN testing.
    const parsedUri = new URL(started.pairUri);
    parsedUri.searchParams.set('l', `127.0.0.1:${hostLanPort1}`);

    const pairPromise = router.invoke('remoteClients.pairWithUri', {
      pairUri: parsedUri.toString(),
      alias: 'Study Mac mini',
    });

    await waitFor(async () => {
      const st = await host.service.getState();
      return st.pendingPairings.length === 1;
    });

    const pending = (await host.service.getState()).pendingPairings[0]!;
    assert.equal(pending.platform, 'macos');
    assert.equal(pending.deviceName, 'Bedroom MacBook Air');

    await host.service.handlers['remote.decidePairing']!({
      requestId: pending.requestId,
      approve: true,
    });

    const pairRes = await pairPromise;
    assert.equal(pairRes.ok, true);

    await waitFor(() => {
      const st = clientPool.getPublicState();
      const h = st.hosts[0];
      return Boolean(h && h.connectionState.kind === 'online' && h.route === 'lan');
    });

    // Verify paired device recorded as desktop on Host.
    const hostDevices = (await host.service.getState()).devices;
    assert.equal(hostDevices.length, 1);
    assert.equal(hostDevices[0]!.clientKind, 'desktop');
    assert.equal(hostDevices[0]!.platform, 'macos');

    // Verify HostRouter proxies bots.list directly to remote Host over LAN.
    const botsRes = await router.invoke('bots.list');
    assert.equal(botsRes.ok, true);
    assert.equal((botsRes.value as Array<{ id: string }>).length, 2);

    // Simulate Host restart on a new random LAN port (DHCP/port change).
    await host.service.pause();
    await waitFor(() => clientPool.getPublicState().hosts[0]?.connectionState.kind !== 'online');
    await host.service.resume();
    const hostLanPort2 = host.service.lanServer!.port;
    assert.ok(hostLanPort2 > 0);

    // Report mDNS discovery with matching hostPubKey fingerprint and new port -> client auto-heals to LAN!
    const fp = computeHostPubKeyFingerprint(host.identity.hostPubKeyB64u)!;
    assert.equal(fp, host.identity.fingerprint);
    clientPool.mdns.reportDiscovered({
      instanceName: `th-${fp}`,
      fingerprint: fp,
      hostTarget: 'Study-Mac-mini.local',
      address: '127.0.0.1',
      port: hostLanPort2,
      lanHint: `127.0.0.1:${hostLanPort2}`,
      lastSeenAt: Date.now(),
    });

    await waitFor(() => {
      const h = clientPool.getPublicState().hosts[0];
      return Boolean(
        h &&
          h.connectionState.kind === 'online' &&
          h.route === 'lan' &&
          h.dynamicLanHint === `127.0.0.1:${hostLanPort2}`,
      );
    }, 6_000);

    const botsAfterHeal = await router.invoke('bots.list');
    assert.equal(botsAfterHeal.ok, true);
    assert.equal((botsAfterHeal.value as Array<{ id: string }>).length, 2);
  } finally {
    clientPool.stop();
    await host.close();
    rmSync(clientUserData, { recursive: true, force: true });
  }
});

test('AC-M19-2: Cross-network Relay fallback, afterSeq delta reconciliation, and silent Relay->LAN upgrade', async () => {
  const relay = await startRelayServer({ host: '127.0.0.1', port: 0 });
  const host = await createRealTestHost({
    relayConfig: {
      httpUrl: relay.httpUrl,
      wsUrl: relay.wsUrl,
      hostToken: '', // will register below
    },
  });
  // Re-configure via custom relay URL so Host registers a fresh hostToken with our local relay.
  await host.service.close();
  const host2 = await createRealTestHost();
  await host2.service.handlers['remote.setRelayMode']!({
    relayMode: 'custom',
    customRelayUrl: relay.httpUrl,
  });
  await host2.service.handlers['remote.setEnabled']!({ enabled: true });
  await waitFor(async () => (await host2.service.getState()).relay.status === 'online', 5_000);

  const clientUserData = mkdtempSync(join(tmpdir(), 'tidehand-m19-relay-client-'));
  const clientVault = createMemoryRemoteClientSecretVault();
  const clientStorage = createDesktopRemoteClientStorage({ userDataDir: clientUserData, secrets: clientVault });
  const clientPool = createDesktopRemoteClientPool({
    storage: clientStorage,
    mdnsEnabled: false,
    lanTimeoutMs: 250,
    deviceName: 'Travel Laptop',
    platform: 'macos',
  });
  const router = createHostRouter({
    localInvoke: async () => ({ ok: true, value: {} }),
    remoteClients: clientPool,
  });

  try {
    const started = (await host2.service.handlers['remote.startPairing']!({})) as { pairUri: string };
    // Force an unreachable LAN hint so pairing & initial connection MUST fall back to Relay.
    const relayOnlyUri = new URL(started.pairUri);
    relayOnlyUri.searchParams.set('l', '127.0.0.1:1');

    const pairPromise = router.invoke('remoteClients.pairWithUri', {
      pairUri: relayOnlyUri.toString(),
      alias: 'Home Studio Mac',
    });

    await waitFor(async () => (await host2.service.getState()).pendingPairings.length === 1, 5_000);
    const req = (await host2.service.getState()).pendingPairings[0]!;
    await host2.service.handlers['remote.decidePairing']!({ requestId: req.requestId, approve: true });

    const pairRes = await pairPromise;
    assert.equal(pairRes.ok, true);

    await waitFor(() => {
      const h = clientPool.getPublicState().hosts[0];
      return Boolean(h && h.connectionState.kind === 'online' && h.route === 'relay');
    }, 6_000);

    const pairedHostId = host2.identity.hostId;
    const botId = host2.botA.id;
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const result = await router.invoke('conversations.create', { botId, title: 'Relay conversation ' + i });
      assert.ok(result.ok);
      ids.push((result.value as { id: string }).id);
    }
    const targetId = ids[0]!;
    host2.store.put('messages', {
      id: 'fixture-message',
      botId,
      sessionId: targetId,
      seq: 1,
      role: 'assistant',
      text: 'Across the relay',
      createdAt: Date.now(),
    });
    const overview = await router.invoke('sessions.overview', { status: 'active', includeAutomation: false });
    assert.ok(overview.ok);
    const opened = await router.invoke('conversations.openBot', { botId, sessionId: targetId, limit: 50 });
    assert.ok(opened.ok);
    await clientPool.sessionDirectory(pairedHostId)?.flush();
    const snapshot = await router.invoke('remoteClients.sessionDirectory', { hostId: pairedHostId });
    assert.ok(snapshot.ok);
    const items = (snapshot.value as import('@tidehand/remote-protocol').CachedOverview)?.items;
    assert.equal(items?.filter((i) => ids.includes(i.sessionId)).length, 3);
    const request = { hostId: pairedHostId, target: { kind: 'bot', entityId: botId, sessionId: targetId } };
    const preview = await router.invoke('remoteClients.sessionDirectory', request);
    assert.ok(preview.ok);
    assert.equal(
      (preview.value as import('@tidehand/remote-protocol').SessionPreview)?.messages[0]?.text,
      'Across the relay',
    );
    const unrelated = await router.invoke('remoteClients.sessionDirectory', { ...request, hostId: 'other-host' });
    assert.ok(unrelated.ok);
    assert.equal(unrelated.value, null);

    // Seed a run with 3 sequential events on Host and verify reconcileReconnectedHost fetches delta afterSeq=1.
    const runId = 'run-m19-delta';
    host2.store.put('runs', {
      id: runId,
      version: 1,
      status: 'running',
      lastSeq: 3,
      createdAt: Date.now(),
      request: {
        kind: 'conversation',
        executor: { kind: 'bot', id: host2.botA.id },
        target: {},
        origin: { kind: 'remote_desktop', principalId: 'owner' },
      },
    });
    host2.store.append({ runId, seq: 1, type: 'delta', payload: { text: 'Hello ' } });
    host2.store.append({ runId, seq: 2, type: 'delta', payload: { text: 'from ' } });
    host2.store.append({ runId, seq: 3, type: 'delta', payload: { text: 'relay!' } });

    const session = clientPool.getSession(host2.identity.hostId)!;
    const receivedEvents: Array<{ seq: number; type: string; payload: Record<string, unknown> }> = [];
    await reconcileReconnectedHost({
      rpc: session.rpc,
      activeRunCursors: new Map([[runId, 1]]),
      onRunEvents(_runId, events) {
        receivedEvents.push(...events);
      },
    });
    assert.equal(receivedEvents.length, 2);
    assert.deepEqual(
      receivedEvents.map((e) => e.payload.text),
      ['from ', 'relay!'],
    );

    // Now simulate returning to the same Wi-Fi: mDNS discovers the Host's real LAN port -> silent Relay -> LAN upgrade!
    const fp = host2.identity.fingerprint;
    const realLanHint = `127.0.0.1:${host2.service.lanServer!.port}`;
    clientPool.mdns.reportDiscovered({
      instanceName: `th-${fp}`,
      fingerprint: fp,
      hostTarget: 'Home-Studio.local',
      address: '127.0.0.1',
      port: host2.service.lanServer!.port,
      lanHint: realLanHint,
      lastSeenAt: Date.now(),
    });

    await waitFor(() => {
      const h = clientPool.getPublicState().hosts[0];
      return Boolean(h && h.connectionState.kind === 'online' && h.route === 'lan');
    }, 6_000);
  } finally {
    clientPool.stop();
    await host2.close();
    await relay.close();
    rmSync(clientUserData, { recursive: true, force: true });
  }
});

test('AC-M19-3, AC-M19-4 & AC-M19-5: Family Light-Client ACL, multi-chunk bulk upload/export, zero SQLite bleed, and 4410 wipe', async () => {
  const host = await createRealTestHost({ relayMode: 'lan_only' });
  const clientUserData = mkdtempSync(join(tmpdir(), 'tidehand-m19-family-client-'));
  const clientWorkspaceRoot = join(clientUserData, 'workspace');
  const clientLocalStore = openWorkspace(clientWorkspaceRoot);
  const clientVault = createMemoryRemoteClientSecretVault();
  const clientStorage = createDesktopRemoteClientStorage({ userDataDir: clientUserData, secrets: clientVault });
  const clientPool = createDesktopRemoteClientPool({
    storage: clientStorage,
    mdnsEnabled: false,
    deviceName: "Mom's MacBook Air",
    platform: 'macos',
  });

  const exportTargetPath = join(clientUserData, 'exported-report.bin');
  const router = createHostRouter({
    localInvoke: async (action) => ({ ok: true, value: { handledLocally: action } }),
    remoteClients: clientPool,
    pickSaveFile: async () => exportTargetPath,
  });

  try {
    // 1. Create a `family` principal on Host authorized ONLY for botA (chat_isolated) + delegate_to_owner.
    const momPrincipal = (await host.service.handlers['remote.savePrincipal']!({
      displayName: 'Mom',
      preset: 'family',
      bots: { defaultMode: 'none', grants: { [host.botA.id]: 'chat_isolated' }, canCreateDedicatedBot: false },
      flows: { defaultMode: 'none', grants: {}, canToggleSchedules: false },
    })) as { id: string };

    const started = (await host.service.handlers['remote.startPairing']!({})) as { pairUri: string };
    const parsedUri = new URL(started.pairUri);
    parsedUri.searchParams.set('l', `127.0.0.1:${host.service.lanServer!.port}`);

    // Pair with `setAsStartupTarget: true` (Light-Client onboarding).
    const pairPromise = router.invoke('remoteClients.pairWithUri', {
      pairUri: parsedUri.toString(),
      alias: 'Study Mac mini',
      setAsStartupTarget: true,
    });

    await waitFor(async () => (await host.service.getState()).pendingPairings.length === 1);
    const req = (await host.service.getState()).pendingPairings[0]!;
    await host.service.handlers['remote.decidePairing']!({
      requestId: req.requestId,
      approve: true,
      principalId: momPrincipal.id,
    });

    const pairRes = await pairPromise;
    assert.equal(pairRes.ok, true);
    assert.deepEqual(clientPool.getPublicState().startupTarget, {
      mode: 'host',
      hostId: host.identity.hostId,
    });

    await waitFor(() => clientPool.getPublicState().hosts[0]?.connectionState.kind === 'online');

    // 2. AC-M19-3: Family ACL hides botB, exposes only botA, blocks Tier D actions via HostRouter.
    const botsRes = await router.invoke('bots.list');
    assert.equal(botsRes.ok, true);
    const visibleBots = botsRes.value as Array<{ id: string; name: string }>;
    assert.equal(visibleBots.length, 1);
    assert.equal(visibleBots[0]!.id, host.botA.id);

    const blockedSaveModel = await router.invoke('models.saveConnection', { name: 'Injected' });
    assert.equal(blockedSaveModel.ok, false);
    assert.equal(blockedSaveModel.error.code, 'REMOTE_HOST_ACTION_LOCAL_ONLY');

    // bots.save bridges to remote.botCreate (M19 §9) and is authoritatively rejected by Host M18 ACL for family members.
    const blockedSaveBot = await router.invoke('bots.save', { name: 'Unauthorized Bot' });
    assert.equal(blockedSaveBot.ok, false);
    assert.equal(blockedSaveBot.error.code, 'ACL_FORBIDDEN');

    // Local-only settings actions stay local even while remote host is active.
    const localSettingsRes = await router.invoke('settings.get');
    assert.equal(localSettingsRes.ok, true);
    assert.deepEqual(localSettingsRes.value, { handledLocally: 'settings.get' });

    // 3. AC-M19-4: Multi-chunk (>512 KiB) attachment upload via Client disk -> bulk lane -> Host staging.
    const uploadBytes = Buffer.alloc(600 * 1024);
    for (let i = 0; i < uploadBytes.length; i++) uploadBytes[i] = (i * 31) & 0xff;
    const expectedUploadSha = createHash('sha256').update(uploadBytes).digest('hex');
    const clientSourceFile = join(clientUserData, 'recipe-photo.png');
    writeFileSync(clientSourceFile, uploadBytes);

    const stagedRes = await router.invoke('attachments.stageFromPath', {
      owner: { kind: 'bot', id: host.botA.id },
      path: clientSourceFile,
    });
    assert.equal(stagedRes.ok, true);
    const stagedMeta = stagedRes.value as { id: string; bytes: number; sha256: string };
    assert.equal(stagedMeta.bytes, uploadBytes.byteLength);
    assert.equal(stagedMeta.sha256, expectedUploadSha);

    // 4. AC-M19-4: Multi-chunk run artifact read + export with full SHA-256 verification to Client disk.
    const momRunId = 'run-mom-artifact';
    host.store.put('runs', {
      id: momRunId,
      version: 1,
      status: 'succeeded',
      lastSeq: 1,
      createdAt: Date.now(),
      request: {
        kind: 'conversation',
        executor: { kind: 'bot', id: host.botA.id },
        target: {},
        origin: { kind: 'remote_desktop', principalId: momPrincipal.id },
      },
    });
    const artifactBytes = Buffer.alloc(550 * 1024, 0x4b);
    const expectedArtifactSha = createHash('sha256').update(artifactBytes).digest('hex');
    const published = host.artifacts.publish(momRunId, 'summary.txt', artifactBytes);

    const readRes = await router.invoke('artifacts.read', { runId: momRunId, artifactId: published.id });
    assert.equal(readRes.ok, true);
    const readVal = readRes.value as { meta: { sha256: string }; truncated: boolean };
    assert.equal(readVal.meta.sha256, expectedArtifactSha);
    assert.equal(readVal.truncated, true);

    const exportRes = await router.invoke('artifacts.export', { runId: momRunId, artifactId: published.id });
    assert.equal(exportRes.ok, true);
    assert.equal(exportRes.value, true);
    const writtenExport = readFileSync(exportTargetPath);
    assert.equal(createHash('sha256').update(writtenExport).digest('hex'), expectedArtifactSha);

    // 5. AC-M19-5: Verify zero data contamination in Client's local workspace.sqlite.
    assert.equal(clientLocalStore.list('bots').length, 0);
    assert.equal(clientLocalStore.list('flows').length, 0);
    assert.equal(clientLocalStore.list('sessions').length, 0);
    assert.equal(clientLocalStore.list('messages').length, 0);
    assert.equal(clientLocalStore.list('attachments').length, 0);
    assert.equal(clientLocalStore.list('secret_material').length, 0);

    // Verify offline skeleton cache & Keychain credential exist before revocation.
    const cacheFile = clientStorage.cacheFilePath(host.identity.hostId);
    await waitFor(() => existsSync(cacheFile), 3_000);
    assert.ok(await clientVault.get(`${REMOTE_CLIENT_SECRET_PREFIX}${host.identity.hostId}`));

    // 6. AC-M19-5: Host revokes device -> 4410 -> Client immediately disconnects, wipes Keychain + cache, resets to local!
    const deviceId = (await host.service.getState()).devices[0]!.id;
    await host.service.handlers['remote.revokeDevice']!({ deviceId });

    await waitFor(
      () =>
        clientPool.getPublicState().activeHostId === 'local' &&
        clientPool.getPublicState().hosts.length === 0 &&
        !existsSync(cacheFile),
      5_000,
    );
    assert.equal(await clientVault.get(`${REMOTE_CLIENT_SECRET_PREFIX}${host.identity.hostId}`), undefined);
    assert.deepEqual(clientPool.getPublicState().startupTarget, { mode: 'local' });
  } finally {
    clientPool.stop();
    clientLocalStore.close();
    await host.close();
    rmSync(clientUserData, { recursive: true, force: true });
  }
});
