import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  encodeRelaySpkiPin,
  formatPairUri,
  formatRelayConnectUri,
  formatRelayPinShortCode,
  isValidRelaySpkiPin,
  openShortPairOffer,
  parsePairUri,
  parseRelayConnectionInput,
  RemoteProtocolError,
  sealShortPairOffer,
} from './index';
import { nodeCryptoProvider } from './crypto/node';

describe('relay SPKI pin & connection input parsing', () => {
  const sampleDigest = createHash('sha256').update('sample-spki-der').digest();
  const samplePin = encodeRelaySpkiPin(sampleDigest);

  it('validates canonical 43-char SPKI pins and formats 16-char grouped short codes', () => {
    assert.equal(samplePin.length, 43);
    assert.equal(isValidRelaySpkiPin(samplePin), true);
    assert.equal(isValidRelaySpkiPin('short'), false);
    assert.equal(isValidRelaySpkiPin(`${samplePin}=`), false);

    const code = formatRelayPinShortCode(samplePin);
    assert.match(code, /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
  });

  it('parses domain URLs, bare IP:port, IPv6 literals, and th-relay:// connect URIs', () => {
    const domain = parseRelayConnectionInput('https://relay.example.com:8443/');
    assert.deepEqual(domain, { baseUrl: 'https://relay.example.com:8443', isIpLiteral: false });

    const bareV4 = parseRelayConnectionInput('203.0.113.10:8443');
    assert.deepEqual(bareV4, { baseUrl: 'https://203.0.113.10:8443', isIpLiteral: true });

    const bareV6 = parseRelayConnectionInput('[240e:1234::1]:18443');
    assert.deepEqual(bareV6, { baseUrl: 'https://[240e:1234::1]:18443', isIpLiteral: true });

    const uri = formatRelayConnectUri({
      baseUrl: 'https://203.0.113.10:8443',
      spkiPin: samplePin,
      registerSecret: 'team-secret-123',
    });
    assert.ok(uri.startsWith('th-relay://203.0.113.10:8443#'));

    const parsedUri = parseRelayConnectionInput(uri);
    assert.deepEqual(parsedUri, {
      baseUrl: 'https://203.0.113.10:8443',
      isIpLiteral: true,
      spkiPin: samplePin,
      registerSecret: 'team-secret-123',
    });
  });

  it('rejects public cleartext http/ws, bare IPs without port, credentials, and malformed pins', () => {
    assert.throws(() => parseRelayConnectionInput('http://203.0.113.10:8443'), /INVALID_RELAY_URL/);
    assert.throws(() => parseRelayConnectionInput('ws://203.0.113.10:8443'), /INVALID_RELAY_URL/);
    assert.throws(() => parseRelayConnectionInput('203.0.113.10'), /INVALID_RELAY_URL/);
    assert.throws(() => parseRelayConnectionInput('https://user:pass@203.0.113.10:8443'), /INVALID_RELAY_URL/);
    assert.throws(() => parseRelayConnectionInput('th-relay://203.0.113.10:8443#pin=bad'), /INVALID_RELAY_PIN/);
  });

  it('round-trips relayPin (`rp=`) in QR PairUriPayload and rejects malformed or orphan rp', () => {
    const seed = nodeCryptoProvider.randomBytes(32);
    const hostPubKey = encodeRelaySpkiPin(nodeCryptoProvider.ed25519PublicKey(seed));
    const pairSecret = encodeRelaySpkiPin(nodeCryptoProvider.randomBytes(32));
    const uri = formatPairUri({
      v: 1,
      hostId: 'host-test-1',
      hostPubKey,
      relayUrl: 'https://203.0.113.10:8443',
      relayPin: samplePin,
      joinCode: 'a'.repeat(40),
      pairSecret,
    });
    assert.ok(uri.includes(`rp=${samplePin}`));

    const parsed = parsePairUri(uri);
    assert.ok(parsed);
    assert.equal(parsed.relayPin, samplePin);

    // Malformed rp must be rejected.
    const badUri = uri.replace(`rp=${samplePin}`, 'rp=invalid');
    assert.equal(parsePairUri(badUri), null);

    // Orphan rp without r= must be rejected.
    const orphanUri =
      formatPairUri({
        v: 1,
        hostId: 'host-test-1',
        hostPubKey,
        relayUrl: '',
        lanHint: '192.168.1.5:49218',
        joinCode: 'a'.repeat(40),
        pairSecret,
      }) + `&rp=${samplePin}`;
    assert.equal(parsePairUri(orphanUri), null);
  });

  it('round-trips relayPin inside sealed ShortPairOfferPayload', () => {
    const offerKey = nodeCryptoProvider.randomBytes(32);
    const hostPubKey = encodeRelaySpkiPin(nodeCryptoProvider.randomBytes(32));
    const sealed = sealShortPairOffer(nodeCryptoProvider, offerKey, {
      v: 1,
      hostId: 'host-short-1',
      hostPubKey,
      relayUrl: 'https://203.0.113.10:8443',
      relayPin: samplePin,
      joinCode: 'b'.repeat(40),
      commitH: 'c'.repeat(64),
      expiresAt: Date.now() + 300_000,
    });
    const opened = openShortPairOffer(nodeCryptoProvider, offerKey, sealed);
    assert.ok(opened);
    assert.equal(opened.relayPin, samplePin);
  });

  it('rejects bare public IP literals without explicit ports even when scheme is present (CR P1-8)', () => {
    assert.throws(
      () => parseRelayConnectionInput('https://203.0.113.10'),
      (err: unknown) => err instanceof RemoteProtocolError && err.code === 'INVALID_RELAY_URL',
    );
    assert.throws(
      () => parseRelayConnectionInput(`th-relay://203.0.113.10#pin=${samplePin}`),
      (err: unknown) => err instanceof RemoteProtocolError && err.code === 'INVALID_RELAY_URL',
    );
    assert.throws(
      () => parseRelayConnectionInput('https://[240e::1]'),
      (err: unknown) => err instanceof RemoteProtocolError && err.code === 'INVALID_RELAY_URL',
    );
    // Explicit :443 and IPv6 :8443 remain accepted.
    const explicit443 = parseRelayConnectionInput('https://203.0.113.10:443');
    assert.equal(explicit443.baseUrl, 'https://203.0.113.10');
    assert.equal(explicit443.isIpLiteral, true);
    const explicitV6 = parseRelayConnectionInput(`th-relay://[240e::1]:8443#pin=${samplePin}`);
    assert.equal(explicitV6.baseUrl, 'https://[240e::1]:8443');
    assert.equal(explicitV6.spkiPin, samplePin);
  });
});
