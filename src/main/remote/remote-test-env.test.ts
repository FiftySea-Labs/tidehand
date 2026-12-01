import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { OFFICIAL_RELAY_URLS, remapOfficialRelayUrl } from '@tidehand/remote-protocol';
import { startRelayServer } from '@tidehand/remote-relay';
import { openWorkspace } from '../storage/sqlite';
import { createRemoteGateway } from './gateway';
import { createHostIdentityService, type SecretVault } from './identity';
import { createRemoteService } from './service';
import { isDesktopTestBuild } from './test-env';

function memorySecrets(): SecretVault & { keys(): string[] } {
  const map = new Map<string, string>();
  return {
    async get(id) {
      return map.get(id);
    },
    async set(id, value) {
      map.set(id, value);
    },
    keys() {
      return [...map.keys()];
    },
  };
}

test('AC-TEST-ENV-1: desktop test build gating hides entry in formal release builds and rejects IPC', async () => {
  assert.equal(isDesktopTestBuild({ isPackaged: true, appVersion: '0.1.0', env: {}, buildFlag: false }), false);
  assert.equal(isDesktopTestBuild({ isPackaged: false, appVersion: '0.1.0', env: {}, buildFlag: false }), true);
  assert.equal(isDesktopTestBuild({ isPackaged: true, appVersion: '0.1.0', env: {}, buildFlag: true }), true);
  assert.equal(
    isDesktopTestBuild({ isPackaged: true, appVersion: '0.1.0', env: { TIDEHAND_TEST_BUILD: '1' }, buildFlag: false }),
    true,
  );
  assert.equal(isDesktopTestBuild({ isPackaged: true, appVersion: '0.2.0-beta.1', env: {}, buildFlag: false }), true);

  const root = mkdtempSync(join(tmpdir(), 'tidehand-test-env-release-'));
  const ws = openWorkspace(root);
  const secrets = memorySecrets();
  const identity = createHostIdentityService(ws, secrets);
  const gateway = createRemoteGateway({
    store: ws,
    hostVersion: '0.1.0',
    stagingRoot: root,
    getHostIdentity: async () => {
      const id = await identity.ensure();
      return { hostId: id.hostId, hostName: id.hostName };
    },
    isEnabled: () => true,
    invokeHostAction: async () => ({ ok: true, value: null }),
  });
  const service = createRemoteService({
    store: ws,
    secrets,
    getIdentity: () => identity.ensure(),
    gateway,
    advertiseMdns: false,
    testEntryEnabled: false,
  });

  try {
    const state = await service.getState();
    assert.equal(state.relay.testEntryEnabled, false);
    assert.equal(state.relay.env, 'production');
    assert.equal(state.relay.url, OFFICIAL_RELAY_URLS.production);

    await assert.rejects(
      () => Promise.resolve(service.handlers['remote.setRelayEnv']!({ relayEnv: 'staging' })),
      (err: unknown) => (err as { code?: string })?.code === 'TEST_BUILD_ONLY',
    );
  } finally {
    await service.close();
    ws.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('AC-TEST-ENV-2: desktop test build switches between production and staging with isolated host tokens and QR URLs', async () => {
  const prodRelay = await startRelayServer({ host: '127.0.0.1', port: 0, requireRegisterSignature: true });
  const stagingRelay = await startRelayServer({ host: '127.0.0.1', port: 0 });
  const root = mkdtempSync(join(tmpdir(), 'tidehand-test-env-switch-'));
  const ws = openWorkspace(root);
  const secrets = memorySecrets();
  const identity = createHostIdentityService(ws, secrets);
  const gateway = createRemoteGateway({
    store: ws,
    hostVersion: '0.1.0-beta.1',
    stagingRoot: root,
    getHostIdentity: async () => {
      const id = await identity.ensure();
      return { hostId: id.hostId, hostName: id.hostName };
    },
    isEnabled: () => true,
    invokeHostAction: async () => ({ ok: true, value: null }),
  });

  const service = createRemoteService({
    store: ws,
    secrets,
    getIdentity: () => identity.ensure(),
    gateway,
    advertiseMdns: false,
    testEntryEnabled: true,
    officialRelayUrls: {
      production: prodRelay.httpUrl,
      staging: stagingRelay.httpUrl,
    },
  });

  try {
    await service.handlers['remote.setEnabled']!({ enabled: true });

    // Switch to staging and verify URL, live WS connection, and QR pairing URI.
    const stagingState = (await service.handlers['remote.setRelayEnv']!({ relayEnv: 'staging' })) as Awaited<
      ReturnType<typeof service.getState>
    >;
    assert.equal(stagingState.relay.testEntryEnabled, true);
    assert.equal(stagingState.relay.env, 'staging');
    assert.equal(stagingState.relay.url, stagingRelay.httpUrl);
    await service.relayClient?.waitOnline(3_000);

    const stagingQr = (await service.handlers['remote.startPairing']!({})) as { pairUri: string };
    assert.equal(new URL(stagingQr.pairUri).searchParams.get('r'), stagingRelay.httpUrl);

    // Switch to production (requires Ed25519 registration proof) and verify separate hostToken stored.
    const prodState = (await service.handlers['remote.setRelayEnv']!({ relayEnv: 'production' })) as Awaited<
      ReturnType<typeof service.getState>
    >;
    assert.equal(prodState.relay.env, 'production');
    assert.equal(prodState.relay.url, prodRelay.httpUrl);
    await service.relayClient?.waitOnline(3_000);

    const prodQr = (await service.handlers['remote.startPairing']!({})) as { pairUri: string };
    assert.equal(new URL(prodQr.pairUri).searchParams.get('r'), prodRelay.httpUrl);

    // Both environments must have distinct persisted host tokens in SecretVault.
    const relayTokenKeys = secrets.keys().filter((k) => k.startsWith('remote-relay-host-token-'));
    assert.equal(relayTokenKeys.length, 2);

    // Official URL remapping leaves custom self-hosted URLs untouched.
    assert.equal(remapOfficialRelayUrl('https://relay.tidehand.app', 'staging'), 'https://relay-staging.tidehand.app');
    assert.equal(
      remapOfficialRelayUrl('https://relay-staging.tidehand.app', 'production'),
      'https://relay.tidehand.app',
    );
    assert.equal(remapOfficialRelayUrl('https://relay.example.com', 'staging'), 'https://relay.example.com');
  } finally {
    await service.close();
    ws.close();
    await prodRelay.close();
    await stagingRelay.close();
    rmSync(root, { recursive: true, force: true });
  }
});
