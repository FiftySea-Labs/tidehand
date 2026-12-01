import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computePairProof,
  createClientHandshake,
  createHostHandshake,
  deriveVerifyCode,
  encodeBase64Url,
  formatPairUri,
  parsePairUri,
  RemoteProtocolError,
  signDeviceCert,
  verifyDeviceCert,
  verifyPairProof,
  type RemoteMessage,
} from '../index';
import { nodeCryptoProvider } from './node';
import { nobleCryptoProvider } from './noble';

function setupPair(hostCrypto = nodeCryptoProvider, clientCrypto = nobleCryptoProvider) {
  const hostId = 'host-mac-001';
  const deviceId = 'device-ios-001';
  const hostSeed = hostCrypto.randomBytes(32);
  const hostPubKey = hostCrypto.ed25519PublicKey(hostSeed);
  const deviceSeed = clientCrypto.randomBytes(32);
  const devicePubKey = clientCrypto.ed25519PublicKey(deviceSeed);
  const devicePubKeyB64 = encodeBase64Url(devicePubKey);

  const cert = signDeviceCert(hostCrypto, hostSeed, {
    hostId,
    deviceId,
    devicePubKey: devicePubKeyB64,
    authEpoch: 1,
    issuedAt: 1_760_000_000_000,
  });

  return { hostId, deviceId, hostSeed, hostPubKey, deviceSeed, devicePubKey, devicePubKeyB64, cert };
}

test('AC-M05-1: cross-engine interop (node:crypto <-> @noble/*) handshake and 1000 bidirectional frames', () => {
  const pair = setupPair(nodeCryptoProvider, nobleCryptoProvider);

  // Verify the host-signed cert can be verified identically by @noble/*.
  const verifiedByMobile = verifyDeviceCert(nobleCryptoProvider, pair.hostPubKey, pair.hostId, pair.cert);
  assert.ok(verifiedByMobile);
  assert.equal(verifiedByMobile.deviceId, pair.deviceId);

  let now = 1_760_000_000_000;
  const clientHs = createClientHandshake({
    crypto: nobleCryptoProvider,
    hostId: pair.hostId,
    hostPubKey: pair.hostPubKey,
    deviceId: pair.deviceId,
    deviceSeed: pair.deviceSeed,
    cert: pair.cert,
    now: () => now,
  });

  const hostHs = createHostHandshake({
    crypto: nodeCryptoProvider,
    hostId: pair.hostId,
    hostSeed: pair.hostSeed,
    hostPubKey: pair.hostPubKey,
    lookupDevice: (id) => (id === pair.deviceId ? { status: 'active', authEpoch: 1 } : { status: 'not_found' }),
    now: () => now,
  });

  const { acceptMessage, verifyConfirm } = hostHs.accept(clientHs.initMessage);
  const { confirmMessage, session: clientSession } = clientHs.complete(acceptMessage);
  const hostSession = verifyConfirm(confirmMessage);

  // 1000 bidirectional frames across both control and bulk lanes.
  for (let i = 1; i <= 500; i++) {
    const lane = i % 5 === 0 ? 'bulk' : 'control';
    const c2hMsg: RemoteMessage =
      lane === 'bulk'
        ? { kind: 'bulk.chunk', transferId: 'tr-1', index: i - 1, total: 500, dataB64: 'YWJjZA' }
        : { kind: 'rpc.invoke', id: `req-${i}`, action: 'bots.list', input: { index: i } };

    const c2hFrame = clientSession.encrypt(lane, c2hMsg);
    const decodedOnHost = hostSession.decrypt(c2hFrame);
    assert.equal(decodedOnHost.lane, lane);
    assert.deepEqual(decodedOnHost.message, c2hMsg);

    const h2cMsg: RemoteMessage =
      lane === 'bulk'
        ? { kind: 'bulk.ack', transferId: 'tr-1', receivedIndex: i - 1, ok: true }
        : { kind: 'rpc.result', id: `req-${i}`, ok: true, value: { echoed: i } };

    const h2cFrame = hostSession.encrypt(lane, h2cMsg);
    const decodedOnClient = clientSession.decrypt(h2cFrame);
    assert.equal(decodedOnClient.lane, lane);
    assert.deepEqual(decodedOnClient.message, h2cMsg);
  }

  clientSession.close();
  hostSession.close();
  assert.equal(clientSession.isClosed(), true);
  assert.throws(
    () => clientSession.encrypt('control', { kind: 'rpc.invoke', id: 'after-close', action: 'bots.list' }),
    (err: unknown) => err instanceof RemoteProtocolError && err.code === 'E2EE_DECRYPT_FAILED',
  );
});

test('AC-M05-2: tampering with ciphertext, lane, seq, or replaying frames is 100% rejected', () => {
  const pair = setupPair(nodeCryptoProvider, nobleCryptoProvider);
  const now = 1_760_000_000_000;

  const clientHs = createClientHandshake({
    crypto: nobleCryptoProvider,
    hostId: pair.hostId,
    hostPubKey: pair.hostPubKey,
    deviceId: pair.deviceId,
    deviceSeed: pair.deviceSeed,
    cert: pair.cert,
    now: () => now,
  });
  const hostHs = createHostHandshake({
    crypto: nodeCryptoProvider,
    hostId: pair.hostId,
    hostSeed: pair.hostSeed,
    hostPubKey: pair.hostPubKey,
    lookupDevice: () => ({ status: 'active', authEpoch: 1 }),
    now: () => now,
  });
  const { acceptMessage, verifyConfirm } = hostHs.accept(clientHs.initMessage);
  const { confirmMessage, session: clientSession } = clientHs.complete(acceptMessage);
  const hostSession = verifyConfirm(confirmMessage);

  const frame1 = clientSession.encrypt('control', { kind: 'rpc.invoke', id: 'r1', action: 'bots.list' });
  const frame2 = clientSession.encrypt('control', { kind: 'rpc.invoke', id: 'r2', action: 'flows.list' });

  // Tamper ciphertext by flipping one character.
  const flipped = (frame1.ct[0] === 'A' ? 'B' : 'A') + frame1.ct.slice(1);
  assert.throws(
    () => hostSession.decrypt({ ...frame1, ct: flipped }),
    (err: unknown) => err instanceof RemoteProtocolError && err.code === 'E2EE_DECRYPT_FAILED',
  );

  // Tamper lane header (AAD mismatch).
  assert.throws(
    () => hostSession.decrypt({ ...frame1, lane: 'bulk' }),
    (err: unknown) => err instanceof RemoteProtocolError && err.code === 'E2EE_DECRYPT_FAILED',
  );

  // Tamper seq header (AAD + IV mismatch).
  assert.throws(
    () => hostSession.decrypt({ ...frame1, seq: 99 }),
    (err: unknown) => err instanceof RemoteProtocolError && err.code === 'E2EE_DECRYPT_FAILED',
  );

  // Legitimate frames decrypt cleanly; replaying frame1 is rejected.
  assert.equal(hostSession.decrypt(frame1).seq, 1);
  assert.equal(hostSession.decrypt(frame2).seq, 2);
  assert.throws(
    () => hostSession.decrypt(frame1),
    (err: unknown) => err instanceof RemoteProtocolError && err.code === 'E2EE_REPLAY_DETECTED',
  );
  assert.throws(
    () => hostSession.decrypt(frame2),
    (err: unknown) => err instanceof RemoteProtocolError && err.code === 'E2EE_REPLAY_DETECTED',
  );

  clientSession.close();
  hostSession.close();
});

test('AC-M05-3: revoked device, authEpoch mismatch, disabled device, and clock skew rejected at handshake', () => {
  const pair = setupPair(nodeCryptoProvider, nobleCryptoProvider);
  const now = 1_760_000_000_000;

  const clientHs = createClientHandshake({
    crypto: nobleCryptoProvider,
    hostId: pair.hostId,
    hostPubKey: pair.hostPubKey,
    deviceId: pair.deviceId,
    deviceSeed: pair.deviceSeed,
    cert: pair.cert,
    now: () => now,
  });

  // Revoked authEpoch mismatch.
  const hostEpochAdvanced = createHostHandshake({
    crypto: nodeCryptoProvider,
    hostId: pair.hostId,
    hostSeed: pair.hostSeed,
    hostPubKey: pair.hostPubKey,
    lookupDevice: () => ({ status: 'active', authEpoch: 2 }),
    now: () => now,
  });
  assert.throws(
    () => hostEpochAdvanced.accept(clientHs.initMessage),
    (err: unknown) => err instanceof RemoteProtocolError && err.code === 'DEVICE_REVOKED',
  );

  // Temporarily disabled device.
  const hostDisabled = createHostHandshake({
    crypto: nodeCryptoProvider,
    hostId: pair.hostId,
    hostSeed: pair.hostSeed,
    hostPubKey: pair.hostPubKey,
    lookupDevice: () => ({ status: 'disabled', authEpoch: 1 }),
    now: () => now,
  });
  assert.throws(
    () => hostDisabled.accept(clientHs.initMessage),
    (err: unknown) => err instanceof RemoteProtocolError && err.code === 'DEVICE_DISABLED',
  );

  // Clock skew > 5 minutes returns CLOCK_SKEW with serverTime.
  const hostSkewed = createHostHandshake({
    crypto: nodeCryptoProvider,
    hostId: pair.hostId,
    hostSeed: pair.hostSeed,
    hostPubKey: pair.hostPubKey,
    lookupDevice: () => ({ status: 'active', authEpoch: 1 }),
    now: () => now + 600_000,
  });
  assert.throws(
    () => hostSkewed.accept(clientHs.initMessage),
    (err: unknown) =>
      err instanceof RemoteProtocolError && err.code === 'CLOCK_SKEW' && err.details?.serverTime === now + 600_000,
  );
});

test('AC-M05-4: forward secrecy derives distinct session keys across consecutive handshakes', () => {
  const pair = setupPair(nodeCryptoProvider, nobleCryptoProvider);
  const now = 1_760_000_000_000;

  const establish = () => {
    const c = createClientHandshake({
      crypto: nobleCryptoProvider,
      hostId: pair.hostId,
      hostPubKey: pair.hostPubKey,
      deviceId: pair.deviceId,
      deviceSeed: pair.deviceSeed,
      cert: pair.cert,
      now: () => now,
    });
    const h = createHostHandshake({
      crypto: nodeCryptoProvider,
      hostId: pair.hostId,
      hostSeed: pair.hostSeed,
      hostPubKey: pair.hostPubKey,
      lookupDevice: () => ({ status: 'active', authEpoch: 1 }),
      now: () => now,
    });
    const { acceptMessage, verifyConfirm } = h.accept(c.initMessage);
    const { confirmMessage, session: cs } = c.complete(acceptMessage);
    const hs = verifyConfirm(confirmMessage);
    return { cs, hs };
  };

  const s1 = establish();
  const s2 = establish();
  const msg: RemoteMessage = { kind: 'rpc.invoke', id: 'same-id', action: 'bots.list' };
  const f1 = s1.cs.encrypt('control', msg);
  const f2 = s2.cs.encrypt('control', msg);

  assert.notEqual(f1.ct, f2.ct);
  assert.throws(
    () => s2.hs.decrypt({ ...f1, sessionId: s2.hs.sessionId }),
    (err: unknown) => err instanceof RemoteProtocolError && err.code === 'E2EE_DECRYPT_FAILED',
  );

  s1.cs.close();
  s1.hs.close();
  s2.cs.close();
  s2.hs.close();
});

test('Pairing proof, 6-digit verify code, and URI parsing interoperate across node and @noble', () => {
  const pair = setupPair(nodeCryptoProvider, nobleCryptoProvider);
  const pairSecret = nodeCryptoProvider.randomBytes(32);

  const proofFromMobile = computePairProof(
    nobleCryptoProvider,
    pairSecret,
    pair.hostId,
    pair.deviceId,
    pair.devicePubKeyB64,
  );
  assert.equal(
    verifyPairProof(nodeCryptoProvider, pairSecret, pair.hostId, pair.deviceId, pair.devicePubKeyB64, proofFromMobile),
    true,
  );

  // Tampered device public key fails HMAC proof verification.
  const tamperedKey = (pair.devicePubKeyB64[0] === 'A' ? 'B' : 'A') + pair.devicePubKeyB64.slice(1);
  assert.equal(
    verifyPairProof(nodeCryptoProvider, pairSecret, pair.hostId, pair.deviceId, tamperedKey, proofFromMobile),
    false,
  );

  const hostPubB64 = encodeBase64Url(pair.hostPubKey);
  const codeMac = deriveVerifyCode(nodeCryptoProvider, pairSecret, hostPubB64, pair.devicePubKeyB64);
  const codeMobile = deriveVerifyCode(nobleCryptoProvider, pairSecret, hostPubB64, pair.devicePubKeyB64);
  assert.equal(codeMac, codeMobile);
  assert.match(codeMac, /^\d{6}$/);

  const uri = formatPairUri({
    v: 1,
    hostId: pair.hostId,
    hostPubKey: hostPubB64,
    relayUrl: 'https://relay.tidehand.app',
    lanHint: '192.168.1.23:51822',
    joinCode: encodeBase64Url(nodeCryptoProvider.randomBytes(32)),
    pairSecret: encodeBase64Url(pairSecret),
  });
  const parsed = parsePairUri(uri);
  assert.ok(parsed);
  assert.equal(parsed.hostId, pair.hostId);
  assert.equal(parsed.lanHint, '192.168.1.23:51822');
});

test('AC-M05-5: nobleCryptoProvider reads globalThis.crypto.getRandomValues dynamically after module load', () => {
  const calls: number[] = [];
  const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');

  try {
    // Replace globalThis.crypto at runtime to simulate a late-installed Hermes polyfill.
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      writable: true,
      value: {
        getRandomValues<T extends ArrayBufferView>(arr: T): T {
          calls.push(arr.byteLength);
          const view = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
          for (let i = 0; i < view.byteLength; i++) view[i] = (i * 31 + 7) & 0xff;
          return arr;
        },
      },
    });

    const sample = nobleCryptoProvider.randomBytes(32);
    assert.equal(sample.byteLength, 32);
    assert.equal(sample[0], 7);
    assert.deepEqual(calls, [32]);

    // Requests exceeding WebCrypto's 65,536-byte limit must be chunked cleanly.
    calls.length = 0;
    const large = nobleCryptoProvider.randomBytes(70_000);
    assert.equal(large.byteLength, 70_000);
    assert.deepEqual(calls, [65_536, 4_464]);
    assert.deepEqual(Array.from(nobleCryptoProvider.randomBytes(0)), []);
    assert.throws(() => nobleCryptoProvider.randomBytes(-1), RangeError);
  } finally {
    if (originalDescriptor) {
      Object.defineProperty(globalThis, 'crypto', originalDescriptor);
    } else {
      delete (globalThis as { crypto?: unknown }).crypto;
    }
  }
});
