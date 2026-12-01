import assert from 'node:assert/strict';
import { randomBytes as nodeRandomBytes } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createClientHandshake,
  createHostHandshake,
  encodeBase64Url,
  signDeviceCert,
  verifyPairProof,
  type PairUriPayload,
  type RemoteMessage,
} from '@tidehand/remote-protocol';
import { createNobleCryptoProvider } from '@tidehand/remote-protocol/noble';
import { nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import { executePairingSubmission as executeSharedPairingSubmission } from '@tidehand/remote-client';
import { ensureHostPushSealSecret } from './features/notifications/pushRegistration';
import { createEncryptedKeyValueStorage } from './transport/encryptedStorage';
import { createMobileRandomBytes } from './transport/mobileCrypto';
import {
  installMobileCryptoPolyfills,
  type MobileExpoCryptoLike,
  type MobilePolyfillGlobalTarget,
} from './transport/polyfills';
import type { SecretStorageAdapter } from './transport/secureStore';

const __dirname = dirname(fileURLToPath(import.meta.url));
const mobileRoot = join(__dirname, '..');

function createMockExpoCrypto(): {
  expoCrypto: MobileExpoCryptoLike;
  calls: number[];
} {
  const calls: number[] = [];
  const expoCrypto: MobileExpoCryptoLike = {
    getRandomValues<T extends ArrayBufferView>(typedArray: T): T {
      calls.push(typedArray.byteLength);
      const bytes = nodeRandomBytes(typedArray.byteLength);
      new Uint8Array(typedArray.buffer, typedArray.byteOffset, typedArray.byteLength).set(bytes);
      return typedArray;
    },
    randomUUID(): string {
      return '11111111-2222-4333-8444-555555555555';
    },
  };
  return { expoCrypto, calls };
}

function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry) && !entry.endsWith('.test.ts') && !entry.endsWith('.test.tsx')) {
      results.push(full);
    }
  }
  return results;
}

test('AC-M07-6: mobile entry installs polyfills before expo-router and all mobile modules use mobileCryptoProvider', () => {
  const pkg = JSON.parse(readFileSync(join(mobileRoot, 'package.json'), 'utf8')) as { main?: string };
  assert.equal(pkg.main, 'index.js');

  const entrySource = readFileSync(join(mobileRoot, 'index.js'), 'utf8');
  const polyfillIdx = entrySource.indexOf("require('./src/transport/polyfills')");
  const routerIdx = entrySource.indexOf("require('expo-router/entry')");
  assert.ok(polyfillIdx >= 0, 'apps/mobile/index.js must require ./src/transport/polyfills');
  assert.ok(routerIdx >= 0, 'apps/mobile/index.js must require expo-router/entry');
  assert.ok(polyfillIdx < routerIdx, 'polyfills must execute strictly before expo-router/entry');

  // Ensure no non-test mobile source file imports the raw default nobleCryptoProvider directly.
  const sourceFiles = collectTsFiles(join(mobileRoot, 'src'));
  for (const file of sourceFiles) {
    const content = readFileSync(file, 'utf8');
    assert.ok(
      !content.includes('nobleCryptoProvider'),
      `${file} should import mobileCryptoProvider from transport/mobileCrypto instead of raw nobleCryptoProvider`,
    );
  }
});

test('AC-M05-5: installMobileCryptoPolyfills handles missing Hermes globals, arbitrary views, >64 KiB chunks, and UTF-8', () => {
  const { expoCrypto, calls } = createMockExpoCrypto();
  const target: MobilePolyfillGlobalTarget = {};

  installMobileCryptoPolyfills({ target, expoCrypto });

  assert.equal(typeof target.crypto?.getRandomValues, 'function');
  assert.equal(typeof target.crypto?.randomUUID, 'function');
  assert.equal(typeof target.TextEncoder, 'function');
  assert.equal(typeof target.TextDecoder, 'function');

  // 1. Standalone Uint8Array
  const u8 = new Uint8Array(32);
  assert.equal(target.crypto!.getRandomValues!(u8), u8);
  assert.ok(u8.some((b) => b !== 0));

  // 2. Non-zero offset subarray slice must not corrupt surrounding sentinel bytes.
  const backing = new Uint8Array(24).fill(0xaa);
  const sub = backing.subarray(4, 20);
  target.crypto!.getRandomValues!(sub);
  assert.deepEqual(Array.from(backing.subarray(0, 4)), [0xaa, 0xaa, 0xaa, 0xaa]);
  assert.deepEqual(Array.from(backing.subarray(20, 24)), [0xaa, 0xaa, 0xaa, 0xaa]);
  assert.ok(sub.some((b) => b !== 0xaa));

  // 3. Uint32Array and DataView
  const u32 = new Uint32Array(4);
  target.crypto!.getRandomValues!(u32);
  assert.ok(u32.some((v) => v !== 0));
  const dv = new DataView(new ArrayBuffer(16));
  target.crypto!.getRandomValues!(dv);
  assert.ok(new Uint8Array(dv.buffer).some((b) => b !== 0));

  // 4. Buffers > 65,536 bytes must be chunked cleanly.
  calls.length = 0;
  const large = new Uint8Array(70_000);
  target.crypto!.getRandomValues!(large);
  assert.deepEqual(calls, [65_536, 4_464]);

  // 5. randomUUID and UTF-8 round-trip
  assert.equal(target.crypto!.randomUUID!(), '11111111-2222-4333-8444-555555555555');
  const encoded = new target.TextEncoder!().encode('TideHand 搭把手');
  assert.equal(new target.TextDecoder!().decode(encoded), 'TideHand 搭把手');

  // 6. Existing native crypto.getRandomValues must be preserved without overwrite.
  const existingFn = <T extends ArrayBufferView>(arr: T): T => arr;
  const nativeTarget: MobilePolyfillGlobalTarget = {
    crypto: { getRandomValues: existingFn },
  };
  installMobileCryptoPolyfills({ target: nativeTarget, expoCrypto });
  assert.equal(nativeTarget.crypto?.getRandomValues, existingFn);
});

test('AC-M05-5: createMobileRandomBytes fails closed when neither expo-crypto nor WebCrypto exists', () => {
  const brokenRandom = createMobileRandomBytes({
    expoCrypto: null,
    getGlobalCrypto: () => undefined,
  });

  assert.throws(() => brokenRandom(32), /Secure random source unavailable/);
  assert.deepEqual(Array.from(brokenRandom(0)), []);
  assert.throws(() => brokenRandom(-1), RangeError);
});

test('AC-M05-5: complete pairing, 3-step E2EE handshake, AES-256-GCM framing, encrypted cache, and push seal work with globalThis.crypto absent', async () => {
  const { expoCrypto, calls } = createMockExpoCrypto();

  // Simulate Hermes where globalThis.crypto is completely missing, while ExpoCrypto is compiled into the binary.
  const hermesRandomBytes = createMobileRandomBytes({
    expoCrypto,
    getGlobalCrypto: () => undefined,
  });
  const hermesCrypto = createNobleCryptoProvider(hermesRandomBytes);

  // Host keys (Mac Desktop running node:crypto).
  const hostId = 'host-ios-regression';
  const hostSeed = nodeCryptoProvider.randomBytes(32);
  const hostPubKeyBytes = nodeCryptoProvider.ed25519PublicKey(hostSeed);
  const hostPubKey = encodeBase64Url(hostPubKeyBytes);
  const pairSecret = nodeCryptoProvider.randomBytes(32);
  const joinCode = encodeBase64Url(nodeCryptoProvider.randomBytes(32));

  const payload: PairUriPayload = {
    v: 1,
    hostId,
    hostPubKey,
    joinCode,
    pairSecret: encodeBase64Url(pairSecret),
    relayUrl: 'https://relay.tidehand.app',
    expiresAt: Date.now() + 300_000,
  };

  let submittedDeviceId = '';
  let submittedDevicePubKey = '';

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/v1/pair/submit')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        hostId: string;
        joinCode: string;
        deviceId: string;
        devicePubKey: string;
        proof: string;
      };
      assert.equal(body.hostId, hostId);
      assert.equal(body.joinCode, joinCode);
      assert.ok(
        verifyPairProof(nodeCryptoProvider, pairSecret, hostId, body.deviceId, body.devicePubKey, body.proof),
        'Host must verify mobile pairing proof generated without globalThis.crypto',
      );
      submittedDeviceId = body.deviceId;
      submittedDevicePubKey = body.devicePubKey;
      return new Response(JSON.stringify({ requestId: 'req-1', pollToken: 'tok-1' }), { status: 200 });
    }
    if (url.includes('/v1/pair/poll/req-1')) {
      const cert = signDeviceCert(nodeCryptoProvider, hostSeed, {
        hostId,
        deviceId: submittedDeviceId,
        devicePubKey: submittedDevicePubKey,
        authEpoch: 1,
        issuedAt: Date.now(),
      });
      return new Response(JSON.stringify({ status: 'approved', cert, relayToken: 'rt-1' }), { status: 200 });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  // 1. Full QR pairing submission on Hermes (no globalThis.crypto).
  const paired = await executeSharedPairingSubmission({
    crypto: hermesCrypto,
    payload,
    deviceName: 'iPhone 17 Pro',
    platform: 'ios',
    clientKind: 'mobile',
    fetchImpl: mockFetch,
    pollWaitMs: 10,
    maxPollAttempts: 2,
  });

  assert.equal(paired.pairedVia, 'relay');
  assert.match(paired.verifyCode, /^\d{6}$/);
  assert.equal(paired.credential.deviceId, submittedDeviceId);
  assert.ok(calls.length >= 2, 'Pairing must draw deviceSeed and deviceId entropy from expo-crypto');

  // 2. Full 3-step E2EE handshake + bidirectional AES-256-GCM frames (Hermes client <-> Node host).
  const now = Date.now();
  const deviceSeed = Uint8Array.from(Buffer.from(paired.credential.deviceSeedB64u, 'base64url'));
  const clientHs = createClientHandshake({
    crypto: hermesCrypto,
    hostId,
    hostPubKey: hostPubKeyBytes,
    deviceId: paired.credential.deviceId,
    deviceSeed,
    cert: paired.credential.cert,
    now: () => now,
  });
  const hostHs = createHostHandshake({
    crypto: nodeCryptoProvider,
    hostId,
    hostSeed,
    hostPubKey: hostPubKeyBytes,
    lookupDevice: (devId) =>
      devId === paired.credential.deviceId ? { status: 'active', authEpoch: 1 } : { status: 'not_found' },
    now: () => now,
  });

  const { acceptMessage, verifyConfirm } = hostHs.accept(clientHs.initMessage);
  const { confirmMessage, session: clientSession } = clientHs.complete(acceptMessage);
  const hostSession = verifyConfirm(confirmMessage);

  const c2hMsg: RemoteMessage = { kind: 'rpc.invoke', id: 'req-1', action: 'bots.list', input: {} };
  const c2hFrame = clientSession.encrypt('control', c2hMsg);
  const hostDecrypted = hostSession.decrypt(c2hFrame);
  assert.deepEqual(hostDecrypted.message, c2hMsg);

  const h2cMsg: RemoteMessage = { kind: 'rpc.result', id: 'req-1', ok: true, value: { bots: [] } };
  const h2cFrame = hostSession.encrypt('control', h2cMsg);
  const clientDecrypted = clientSession.decrypt(h2cFrame);
  assert.deepEqual(clientDecrypted.message, h2cMsg);

  clientSession.close();
  hostSession.close();

  // 3. Encrypted offline cache and push-seal secret generation under the same Hermes provider.
  const rawKv = new Map<string, string>();
  const rawSecrets = new Map<string, string>();
  const secrets: SecretStorageAdapter = {
    async getItemAsync(k) {
      return rawSecrets.get(k) ?? null;
    },
    async setItemAsync(k, v) {
      rawSecrets.set(k, v);
    },
    async deleteItemAsync(k) {
      rawSecrets.delete(k);
    },
  };

  const encStorage = createEncryptedKeyValueStorage({
    inner: {
      getItem: (k) => rawKv.get(k) ?? null,
      setItem: (k, v) => {
        rawKv.set(k, v);
      },
      removeItem: (k) => {
        rawKv.delete(k);
      },
    },
    secrets,
    crypto: hermesCrypto,
  });
  await encStorage.setItem('cache-key', JSON.stringify({ bots: ['alpha'] }));
  assert.ok(rawKv.get('cache-key')?.includes('"enc":"aes-256-gcm"'));
  assert.equal(await encStorage.getItem('cache-key'), JSON.stringify({ bots: ['alpha'] }));

  const pushSeal = await ensureHostPushSealSecret(secrets, hostId, undefined, hermesCrypto);
  assert.equal(pushSeal.secretBytes.byteLength, 32);
});
