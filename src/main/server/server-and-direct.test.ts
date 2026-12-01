import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildDirectHttpBaseUrl,
  encodeBase64Url,
  formatPairUri,
  isPairingSafeDirectUrl,
  parsePairUri,
} from '@tidehand/remote-protocol';
import { nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import { connectPairedHost, executePairingSubmission } from '@tidehand/remote-client';
import WebSocket from 'ws';
import {
  extractEffectiveClientIp,
  isTrustedProxyAddress,
} from '../remote/lan-server';
import { callControlSocket, startControlSocket } from './control-socket';
import { createFileSecretBackend, parseMasterKey } from './file-secrets';
import { startHeadlessServer } from './runtime';
import { parseArgs, runCli } from './cli';

function createNodeSocketFactory() {
  return (url: string) => {
    const ws = new WebSocket(url);
    const wrapper = {
      get readyState() {
        return ws.readyState;
      },
      get bufferedAmount() {
        return ws.bufferedAmount;
      },
      onopen: null as ((ev?: unknown) => void) | null,
      onmessage: null as ((ev: { data: unknown }) => void) | null,
      onerror: null as ((ev?: unknown) => void) | null,
      onclose: null as ((ev: { code?: number; reason?: string }) => void) | null,
      send(data: string) {
        ws.send(data);
      },
      close(code?: number, reason?: string) {
        ws.close(code, reason);
      },
    };
    ws.on('open', () => wrapper.onopen?.());
    ws.on('message', (data) => wrapper.onmessage?.({ data }));
    ws.on('error', () => wrapper.onerror?.());
    ws.on('close', (code, reason) => wrapper.onclose?.({ code, reason: reason.toString('utf8') }));
    return wrapper;
  };
}

test('AC-VPS-1: direct endpoint helpers and PairUri d= support TLS/loopback only and reject cleartext public URLs', () => {
  assert.equal(buildDirectHttpBaseUrl('https://vps.example.com'), 'https://vps.example.com');
  assert.equal(buildDirectHttpBaseUrl('wss://vps.example.com/v1/lan'), 'https://vps.example.com');
  assert.equal(buildDirectHttpBaseUrl('192.168.1.10:49218'), 'http://192.168.1.10:49218');
  assert.equal(buildDirectHttpBaseUrl('http://127.0.0.1:49218/v1/lan'), 'http://127.0.0.1:49218');

  assert.equal(isPairingSafeDirectUrl('https://vps.example.com'), true);
  assert.equal(isPairingSafeDirectUrl('wss://vps.example.com/v1/lan'), true);
  assert.equal(isPairingSafeDirectUrl('http://127.0.0.1:49218'), true);
  assert.equal(isPairingSafeDirectUrl('ws://localhost:49218/v1/lan'), true);
  assert.equal(isPairingSafeDirectUrl('http://203.0.113.7:49218'), false);
  assert.equal(isPairingSafeDirectUrl('ws://203.0.113.7:49218/v1/lan'), false);
  assert.equal(isPairingSafeDirectUrl('203.0.113.7:49218'), false);

  const hostSeed = nodeCryptoProvider.randomBytes(32);
  const hostPubKey = encodeBase64Url(nodeCryptoProvider.ed25519PublicKey(hostSeed));
  const joinCode = encodeBase64Url(nodeCryptoProvider.randomBytes(32));
  const pairSecret = encodeBase64Url(nodeCryptoProvider.randomBytes(32));

  // Pure direct-only URI (no r= relay, no l= lanHint, only d= directUrl) must parse cleanly.
  const directOnlyUri = formatPairUri({
    v: 1,
    hostId: 'host-vps-01',
    hostPubKey,
    relayUrl: '',
    directUrl: 'https://vps.example.com',
    joinCode,
    pairSecret,
    expiresAt: Date.now() + 60_000,
  });
  assert.ok(directOnlyUri.includes('d=wss%3A%2F%2Fvps.example.com%2Fv1%2Flan'));
  const parsed = parsePairUri(directOnlyUri);
  assert.ok(parsed);
  assert.equal(parsed.relayUrl, '');
  assert.equal(parsed.lanHint, undefined);
  assert.equal(parsed.directUrl, 'wss://vps.example.com/v1/lan');

  // Public cleartext d= must be rejected by parsePairUri.
  const cleartextPublic = `tidehand://pair?v=1&h=host-vps-01&o=${hostPubKey}&d=${encodeURIComponent('http://203.0.113.7:49218')}&c=${joinCode}&s=${pairSecret}`;
  assert.equal(parsePairUri(cleartextPublic), null);
});

test('AC-VPS-4a: file secret backend encrypts at rest, persists across restarts, and fails closed on tampering/symlinks/bad key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-file-secrets-'));
  try {
    const backendA = createFileSecretBackend({ dataDir: dir });
    assert.equal(await backendA.isAvailable(), true);
    const keyPath = join(dir, 'master.key');
    assert.equal(existsSync(keyPath), true);
    if (process.platform !== 'win32') {
      assert.equal(statSync(keyPath).mode & 0o077, 0, 'master.key must be 0600');
    }

    const cipher = await backendA.encrypt('sk-super-secret-value');
    assert.equal(cipher.toString('utf8').includes('sk-super-secret-value'), false);

    // Reload in a fresh backend instance (simulating server restart).
    const backendB = createFileSecretBackend({ dataDir: dir });
    const dec = await backendB.decrypt(cipher);
    assert.equal(dec.result, 'sk-super-secret-value');

    // Tampered ciphertext must throw.
    const tampered = Buffer.from(cipher);
    tampered[tampered.length - 1] ^= 0xff;
    await assert.rejects(() => backendB.decrypt(tampered));

    // Malformed TIDEHAND_MASTER_KEY fails closed (including garbage strings with 43+ base64 chars).
    assert.equal(parseMasterKey('not-a-valid-key'), null);
    assert.equal(parseMasterKey('!!! not a valid key @@@ 1234567890 abcdefghij klmnopqrstu'), null);
    assert.equal(parseMasterKey('A'.repeat(43) + '!'), null);
    const validKeyBytes = Buffer.from(nodeCryptoProvider.randomBytes(32));
    assert.equal(parseMasterKey(validKeyBytes.toString('hex'))?.byteLength, 32);
    assert.equal(parseMasterKey(validKeyBytes.toString('base64'))?.byteLength, 32);
    assert.equal(parseMasterKey(encodeBase64Url(validKeyBytes))?.byteLength, 32);
    const badEnvBackend = createFileSecretBackend({ dataDir: dir, masterKeyRaw: 'too-short' });
    assert.equal(await badEnvBackend.isAvailable(), false);
    await assert.rejects(() => badEnvBackend.encrypt('test'));

    // Explicit isolated `options.env: {}` must NOT leak host process.env.TIDEHAND_MASTER_KEY.
    const prevMasterEnv = process.env.TIDEHAND_MASTER_KEY;
    process.env.TIDEHAND_MASTER_KEY = 'invalid-host-env-key';
    try {
      const isolatedDir = mkdtempSync(join(tmpdir(), 'th-isolated-env-secrets-'));
      try {
        const isolatedBackend = createFileSecretBackend({ dataDir: isolatedDir, env: {} });
        assert.equal(await isolatedBackend.isAvailable(), true);
      } finally {
        rmSync(isolatedDir, { recursive: true, force: true });
      }
    } finally {
      if (prevMasterEnv === undefined) delete process.env.TIDEHAND_MASTER_KEY;
      else process.env.TIDEHAND_MASTER_KEY = prevMasterEnv;
    }

    // Symlinked master.key fails closed.
    const symlinkDir = mkdtempSync(join(tmpdir(), 'th-symlink-secrets-'));
    try {
      symlinkSync(keyPath, join(symlinkDir, 'master.key'));
      const symBackend = createFileSecretBackend({ dataDir: symlinkDir });
      assert.equal(await symBackend.isAvailable(), false);
    } finally {
      rmSync(symlinkDir, { recursive: true, force: true });
    }

    // Strict permission mode rejects group-readable master.key.
    if (process.platform !== 'win32') {
      chmodSync(keyPath, 0o644);
      const strictBackend = createFileSecretBackend({ dataDir: dir, strictPermissions: true });
      assert.equal(await strictBackend.isAvailable(), false);
      chmodSync(keyPath, 0o600);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-VPS-2/3/4b/5: headless server boots without Electron, pairs via direct URL with 0 relay, connects on cellular, supports opt-in blind push & CLI control socket', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'th-headless-e2e-'));
  const server = await startHeadlessServer({
    dataDir,
    host: '127.0.0.1',
    port: 0,
    hostName: 'Test VPS Host',
    relayMode: 'lan_only',
    pushMode: 'disabled',
    trustProxy: true,
    advertiseMdns: false,
  });

  try {
    const status = await server.getStatus();
    assert.equal(status.mode, 'headless');
    assert.equal(status.listen.listening, true);
    assert.ok(status.listen.port && status.listen.port > 0);
    assert.equal(status.relay.mode, 'lan_only');
    assert.equal(status.relay.status, 'stopped');
    assert.ok(server.controlSocketPath && existsSync(server.controlSocketPath));
    if (process.platform !== 'win32') {
      assert.equal(statSync(server.controlSocketPath).mode & 0o077, 0, 'control.sock must be 0600');
    }

    // GUI-only actions fail cleanly with ACTION_UNSUPPORTED instead of crashing.
    const guiRes = await server.host.invoke('files.select', {});
    assert.equal(guiRes.ok, false);
    if (!guiRes.ok) {
      assert.equal(guiRes.error.code, 'ACTION_UNSUPPORTED');
    }

    // Configure direct loopback URL via control socket (simulating public HTTPS URL behind reverse proxy).
    const directUrl = `http://127.0.0.1:${status.listen.port}`;
    const updatedStatus = await callControlSocket<Awaited<ReturnType<typeof server.getStatus>>>(
      server.controlSocketPath,
      'POST',
      '/v1/direct/configure',
      {
        allowOverlayDirect: true,
        customDirectEndpoints: [directUrl],
        relayMode: 'lan_only',
        pushDeliveryMode: 'auto',
      },
    );
    assert.ok(updatedStatus.direct.customEndpoints.includes(`ws://127.0.0.1:${status.listen.port}/v1/lan`));

    // AC-VPS-3: lan_only + auto keeps push disabled (M17 invariant); explicit official_blind_proxy enables blind push.
    assert.deepEqual(await server.host.remote.service.resolvePushDeliveryTarget(), { mode: 'disabled' });
    await callControlSocket(server.controlSocketPath, 'POST', '/v1/direct/configure', {
      pushDeliveryMode: 'official_blind_proxy',
    });
    const blindTarget = await server.host.remote.service.resolvePushDeliveryTarget();
    assert.equal(blindTarget.mode, 'blind_proxy');
    await callControlSocket(server.controlSocketPath, 'POST', '/v1/direct/configure', {
      pushDeliveryMode: 'disabled',
    });
    assert.deepEqual(await server.host.remote.service.resolvePushDeliveryTarget(), { mode: 'disabled' });

    // Start pairing via control socket and verify QR URI embeds d= and omits r=.
    const pairStarted = await callControlSocket<{ codeId: string; pairUri: string; expiresAt: number }>(
      server.controlSocketPath,
      'POST',
      '/v1/pair/start',
      {},
    );
    const parsedUri = parsePairUri(pairStarted.pairUri);
    assert.ok(parsedUri);
    assert.equal(parsedUri.relayUrl, '');
    assert.equal(parsedUri.directUrl, `ws://127.0.0.1:${status.listen.port}/v1/lan`);

    // Simulate mobile phone scanning a direct-only URI (strip lanHint to prove d= alone completes pairing & connect!).
    const directOnlyPayload = {
      ...parsedUri,
      lanHint: undefined,
    };

    const pairingPromise = executePairingSubmission({
      crypto: nodeCryptoProvider,
      payload: directOnlyPayload,
      deviceName: 'iPhone Direct Test',
      platform: 'ios',
      clientKind: 'mobile',
      pollWaitMs: 300,
      maxPollAttempts: 20,
    });

    // Wait for pending pairing request to appear on control socket, then approve via CLI.
    let pendingRequest: { requestId: string; verifyCode: string } | undefined;
    for (let i = 0; i < 40; i++) {
      const pending = await callControlSocket<Array<{ requestId: string; verifyCode: string }>>(
        server.controlSocketPath,
        'GET',
        '/v1/pair/pending',
      );
      if (pending.length > 0) {
        pendingRequest = pending[0];
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(pendingRequest, 'Pending pairing request should arrive via direct URL');

    const approveExit = await runCli(['approve', pendingRequest.requestId, '--data-dir', dataDir]);
    assert.equal(approveExit, 0);

    const paired = await pairingPromise;
    assert.equal(paired.pairedVia, 'direct');
    assert.equal(paired.verifyCode, pendingRequest.verifyCode);
    assert.equal(paired.credential.relayUrl, '');
    assert.deepEqual(paired.credential.overlayHints, [`ws://127.0.0.1:${status.listen.port}/v1/lan`]);

    // AC-VPS-2: Connect over 'cellular' with ZERO relay using the paired credential directly!
    const session = await connectPairedHost({
      crypto: nodeCryptoProvider,
      cred: paired.credential,
      networkKind: 'cellular',
      createSocket: createNodeSocketFactory(),
    });
    try {
      assert.equal(session.route, 'overlay');
      const botsRes = (await session.rpc.invoke('bots.list', {})) as unknown[];
      assert.ok(Array.isArray(botsRes));
    } finally {
      session.close();
    }

    // AC-VPS-5: Add API-key model via CLI env var (never argv) and verify secret persistence without leaking key.
    process.env.TIDEHAND_TEST_OPENAI_KEY = 'sk-test-headless-123456';
    try {
      const addModelExit = await runCli([
        'models',
        'add-key',
        '--data-dir',
        dataDir,
        '--provider',
        'openai',
        '--name',
        'VPS OpenAI',
        '--api-key-env',
        'TIDEHAND_TEST_OPENAI_KEY',
      ]);
      assert.equal(addModelExit, 0);
    } finally {
      delete process.env.TIDEHAND_TEST_OPENAI_KEY;
    }

    const modelsPayload = (await callControlSocket<{ connections?: Array<{ name?: string }> }>(
      server.controlSocketPath,
      'GET',
      '/v1/models',
    ));
    assert.ok(
      (modelsPayload.connections ?? []).some((c) => c.name === 'VPS OpenAI'),
      'API key connection should be saved',
    );
    assert.equal(JSON.stringify(modelsPayload).includes('sk-test-headless-123456'), false);

    // Revoke device via CLI.
    const revokeExit = await runCli([
      'devices',
      'revoke',
      paired.credential.deviceId,
      '--data-dir',
      dataDir,
    ]);
    assert.equal(revokeExit, 0);
    const devicesAfter = await callControlSocket<Array<{ id: string; status: string }>>(
      server.controlSocketPath,
      'GET',
      '/v1/devices',
    );
    assert.equal(
      devicesAfter.some((d) => d.id === paired.credential.deviceId && d.status !== 'revoked'),
      false,
      'Revoked device must not remain active in /v1/devices',
    );
    assert.equal(server.host.remote.service.devices.getDevice(paired.credential.deviceId)?.status, 'revoked');
  } finally {
    const sockPath = server.controlSocketPath;
    await server.close();
    if (sockPath) {
      assert.equal(existsSync(sockPath), false, 'control.sock must be removed on clean shutdown');
    }
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('AC-VPS-5b: control socket refuses pre-existing non-socket file and dangling symlink', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-ctrl-guard-'));
  const noopHandlers = {
    getStatus: async () => ({}),
    startPairing: async () => ({}),
    cancelPairing: async () => ({}),
    listPendingPairings: async () => [],
    decidePairing: async () => ({}),
    listDevices: async () => [],
    revokeDevice: async () => ({}),
    listModels: async () => ({}),
    addApiKeyModel: async () => ({}),
    configureDirect: async () => ({}),
  };
  try {
    const badPath = join(dir, 'control.sock');
    writeFileSync(badPath, 'not-a-socket', 'utf8');
    await assert.rejects(() => startControlSocket(badPath, noopHandlers), /CONTROL_SOCKET_PATH_NOT_SOCKET/);

    const danglingPath = join(dir, 'dangling.sock');
    symlinkSync(join(dir, 'does-not-exist'), danglingPath);
    await assert.rejects(() => startControlSocket(danglingPath, noopHandlers), /CONTROL_SOCKET_PATH_NOT_SOCKET/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-VPS-CR: trustProxy right-to-left XFF anti-spoofing, Docker CIDR support, CLI parsing, and restart persistence', async () => {
  // 1. Right-to-left XFF extraction blocks client-injected left-side spoofed IPs.
  assert.equal(
    extractEffectiveClientIp('127.0.0.1', '1.1.1.1, 203.0.113.9', { trustProxy: true }),
    '203.0.113.9',
  );
  assert.equal(
    extractEffectiveClientIp('203.0.113.40', '1.1.1.1, 198.51.100.2', { trustProxy: true }),
    '203.0.113.40',
  );
  assert.equal(isTrustedProxyAddress('172.18.0.2', ['127.0.0.0/8', '172.16.0.0/12']), true);
  assert.equal(isTrustedProxyAddress('203.0.113.2', ['127.0.0.0/8', '172.16.0.0/12']), false);
  assert.equal(
    extractEffectiveClientIp('172.18.0.2', '9.9.9.9, 198.51.100.7, 172.18.0.3', {
      trustProxy: true,
      trustedProxyCidrs: ['127.0.0.0/8', '172.16.0.0/12'],
    }),
    '198.51.100.7',
  );

  // 2. CLI boolean flags never swallow subcommands; raw --api-key is refused.
  const parsedBool1 = parseArgs(['--json', 'status']);
  assert.deepEqual(parsedBool1.positionals, ['status']);
  assert.equal(parsedBool1.flags.json, true);
  const parsedBool2 = parseArgs(['--trust-proxy', 'start', '--port', '49218']);
  assert.deepEqual(parsedBool2.positionals, ['start']);
  assert.equal(parsedBool2.flags['trust-proxy'], true);
  assert.equal(parsedBool2.flags.port, '49218');

  const rawKeyExit = await runCli(['models', 'add-key', '--api-key', 'sk-leaked-in-argv']);
  assert.equal(rawKeyExit, 1);

  // 3. Startup rejects cleartext public --public-url and --relay-mode custom without URL.
  const badDir = mkdtempSync(join(tmpdir(), 'th-bad-start-'));
  try {
    await assert.rejects(
      () =>
        startHeadlessServer({
          dataDir: badDir,
          host: '127.0.0.1',
          port: 0,
          publicUrl: 'http://203.0.113.7:49218',
          disableControlSocket: true,
        }),
      (err: unknown) => (err as { code?: string })?.code === 'INVALID_DIRECT_ENDPOINT',
    );
    await assert.rejects(
      () =>
        startHeadlessServer({
          dataDir: badDir,
          host: '127.0.0.1',
          port: 0,
          relayMode: 'custom',
          disableControlSocket: true,
        }),
      (err: unknown) => (err as { code?: string })?.code === 'INVALID_RELAY_URL',
    );
  } finally {
    rmSync(badDir, { recursive: true, force: true });
  }

  // 4. Persisted pushMode/relayMode survive restart AND XFF left-spoofing cannot bypass pairing rate limit.
  const persistDir = mkdtempSync(join(tmpdir(), 'th-persist-restart-'));
  try {
    const first = await startHeadlessServer({
      dataDir: persistDir,
      host: '127.0.0.1',
      port: 0,
      trustProxy: true,
      advertiseMdns: false,
    });
    const port = (await first.getStatus()).listen.port!;
    await callControlSocket(first.controlSocketPath!, 'POST', '/v1/direct/configure', {
      pushDeliveryMode: 'official_blind_proxy',
    });

    // Send 21 pairing submissions with rotating left-side fake IPs but same rightmost real client IP.
    let hitRateLimit = false;
    for (let i = 0; i < 22; i++) {
      const res = await fetch(`http://127.0.0.1:${port}/v1/pair/submit`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': `198.51.100.${i + 1}, 203.0.113.55`,
        },
        body: JSON.stringify({ hostId: 'invalid', joinCode: 'bad' }),
      });
      if (res.status === 429) {
        hitRateLimit = true;
        break;
      }
    }
    assert.equal(hitRateLimit, true, 'Rotating left-side XFF spoof must still trigger per-IP 429 rate limit');

    // Add model with --model to ensure saveManualModel goes through unwrapHostResponse cleanly.
    process.env.TIDEHAND_TEST_MODEL_KEY = 'sk-test-manual-model';
    try {
      const exit = await runCli([
        'models',
        'add-key',
        '--data-dir',
        persistDir,
        '--provider',
        'openai',
        '--name',
        'VPS OpenAI Manual',
        '--model',
        'gpt-5.5',
        '--api-key-env',
        'TIDEHAND_TEST_MODEL_KEY',
      ]);
      assert.equal(exit, 0);
    } finally {
      delete process.env.TIDEHAND_TEST_MODEL_KEY;
    }

    await first.close();

    // Restart without passing pushMode/relayMode -> persisted official_blind_proxy must remain intact!
    const second = await startHeadlessServer({
      dataDir: persistDir,
      host: '127.0.0.1',
      port: 0,
      trustProxy: true,
      advertiseMdns: false,
    });
    try {
      const restartedStatus = await second.getStatus();
      assert.equal(restartedStatus.pushDeliveryMode, 'official_blind_proxy');
      assert.equal(restartedStatus.relay.mode, 'lan_only');
      assert.equal(restartedStatus.modelConnectionCount, 1);
    } finally {
      await second.close();
    }
  } finally {
    rmSync(persistDir, { recursive: true, force: true });
  }
});
