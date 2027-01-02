import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { encodeBase64Url } from './base64url';
import { nobleCryptoProvider } from './noble';
import { nodeCryptoProvider } from './node';
import {
  computeShortPairCommit,
  computeShortPairProof,
  deriveShortPairLookupHash,
  deriveShortPairOfferKey,
  deriveShortPairProofKey,
  deriveShortPairShardKey,
  deriveShortPairVerifyCode,
  formatPairCodeOrLinkInput,
  formatShortPairCode,
  formatShortPairInputProgress,
  generateShortPairCode,
  normalizeShortPairCode,
  openShortPairOffer,
  sealShortPairOffer,
  verifyShortPairCommit,
  verifyShortPairProof,
  type ShortPairOfferPayload,
} from './short-pair';

describe('short-pair cryptography & Commit-Reveal SAS', () => {
  it('generates and normalizes Crockford Base32 8-character short codes', () => {
    const code = generateShortPairCode(nodeCryptoProvider);
    assert.match(code, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    const normalized = normalizeShortPairCode(code.toLowerCase().replace('-', ' '));
    assert.equal(normalized, code.replace('-', ''));
    assert.equal(formatShortPairCode(normalized!), code);

    assert.equal(normalizeShortPairCode('oi l2-ab cd'), '0112ABCD');
    assert.equal(normalizeShortPairCode('SHORT'), null);
    assert.equal(normalizeShortPairCode('ABCD-EFGU'), null);
    assert.equal(formatShortPairInputProgress('k7m9p4x2'), 'K7M9-P4X2');

    // Simulate character-by-character typing of a full `tidehand://pair?v=1&h=abc` URI
    const typedUri = 'tidehand://pair?v=1&h=abc';
    let fieldValue = '';
    for (const ch of typedUri) {
      fieldValue = formatPairCodeOrLinkInput(fieldValue + ch);
    }
    assert.equal(fieldValue, typedUri);
    assert.equal(formatPairCodeOrLinkInput('k7m9p4x2'), 'K7M9-P4X2');
  });

  it('seals/opens offers and computes identical Commit-Reveal SAS across Node and Noble providers', () => {
    const code = generateShortPairCode(nodeCryptoProvider);
    const normalized = normalizeShortPairCode(code)!;
    assert.equal(deriveShortPairShardKey(normalized), normalized[0]);

    const lookupNode = deriveShortPairLookupHash(nodeCryptoProvider, normalized);
    const lookupNoble = deriveShortPairLookupHash(nobleCryptoProvider, normalized);
    assert.equal(lookupNode, lookupNoble);
    assert.match(lookupNode, /^[a-f0-9]{64}$/);

    const offerKeyNode = deriveShortPairOfferKey(nodeCryptoProvider, normalized, lookupNode);
    const offerKeyNoble = deriveShortPairOfferKey(nobleCryptoProvider, normalized, lookupNoble);
    assert.equal(Buffer.from(offerKeyNode).equals(Buffer.from(offerKeyNoble)), true);

    const hostPubKey = encodeBase64Url(nodeCryptoProvider.ed25519PublicKey(nodeCryptoProvider.randomBytes(32)));
    const devicePubKey = encodeBase64Url(nobleCryptoProvider.ed25519PublicKey(nobleCryptoProvider.randomBytes(32)));
    const hostNonce = encodeBase64Url(nodeCryptoProvider.randomBytes(32));
    const deviceNonce = encodeBase64Url(nobleCryptoProvider.randomBytes(32));
    const joinCode = encodeBase64Url(nodeCryptoProvider.randomBytes(32));

    const commitH = computeShortPairCommit(nodeCryptoProvider, 'host-demo-1234', hostPubKey, hostNonce);
    const offer: ShortPairOfferPayload = {
      v: 1,
      hostId: 'host-demo-1234',
      hostPubKey,
      relayUrl: 'https://relay.tidehand.app',
      lanHint: '192.168.1.23:51822',
      joinCode,
      commitH,
      expiresAt: Date.now() + 300_000,
    };

    const sealed = sealShortPairOffer(nodeCryptoProvider, offerKeyNode, offer);
    const opened = openShortPairOffer(nobleCryptoProvider, offerKeyNoble, sealed);
    assert.deepEqual(opened, offer);

    const wrongCode = normalizeShortPairCode(code === '2345-6789' ? '9876-5432' : '2345-6789')!;
    const wrongLookup = deriveShortPairLookupHash(nobleCryptoProvider, wrongCode);
    const wrongOfferKey = deriveShortPairOfferKey(nobleCryptoProvider, wrongCode, wrongLookup);
    assert.equal(openShortPairOffer(nobleCryptoProvider, wrongOfferKey, sealed), null);

    const proofKeyNode = deriveShortPairProofKey(nodeCryptoProvider, normalized, lookupNode);
    const proofKeyNoble = deriveShortPairProofKey(nobleCryptoProvider, normalized, lookupNoble);
    const proof = computeShortPairProof(
      nobleCryptoProvider,
      proofKeyNoble,
      offer.hostId,
      'mob-test-1234',
      devicePubKey,
      deviceNonce,
    );
    assert.equal(
      verifyShortPairProof(
        nodeCryptoProvider,
        proofKeyNode,
        offer.hostId,
        'mob-test-1234',
        devicePubKey,
        deviceNonce,
        proof,
      ),
      true,
    );
    assert.equal(
      verifyShortPairProof(
        nodeCryptoProvider,
        proofKeyNode,
        offer.hostId,
        'mob-test-1234',
        devicePubKey,
        encodeBase64Url(nobleCryptoProvider.randomBytes(32)),
        proof,
      ),
      false,
    );

    assert.equal(verifyShortPairCommit(nobleCryptoProvider, offer.hostId, hostPubKey, hostNonce, commitH), true);
    const sasHost = deriveShortPairVerifyCode(nodeCryptoProvider, hostPubKey, devicePubKey, hostNonce, deviceNonce);
    const sasPhone = deriveShortPairVerifyCode(nobleCryptoProvider, hostPubKey, devicePubKey, hostNonce, deviceNonce);
    assert.match(sasHost, /^\d{6}$/);
    assert.equal(sasPhone, sasHost);
  });

  it('rejects malicious relay MITM attempts that swap hostPubKey or hostNonce', () => {
    const hostPubKey = encodeBase64Url(nodeCryptoProvider.ed25519PublicKey(nodeCryptoProvider.randomBytes(32)));
    const attackerPubKey = encodeBase64Url(nodeCryptoProvider.ed25519PublicKey(nodeCryptoProvider.randomBytes(32)));
    const hostNonce = encodeBase64Url(nodeCryptoProvider.randomBytes(32));
    const fakeNonce = encodeBase64Url(nodeCryptoProvider.randomBytes(32));
    const commitH = computeShortPairCommit(nodeCryptoProvider, 'host-1234', hostPubKey, hostNonce);

    assert.equal(verifyShortPairCommit(nobleCryptoProvider, 'host-1234', attackerPubKey, hostNonce, commitH), false);
    assert.equal(verifyShortPairCommit(nobleCryptoProvider, 'host-1234', hostPubKey, fakeNonce, commitH), false);
  });

  it('rejects sealed offers with malformed lanHint values', () => {
    const normalized = normalizeShortPairCode('K7M9-P4X2')!;
    const lookup = deriveShortPairLookupHash(nodeCryptoProvider, normalized);
    const offerKey = deriveShortPairOfferKey(nodeCryptoProvider, normalized, lookup);
    const hostPubKey = encodeBase64Url(nodeCryptoProvider.ed25519PublicKey(nodeCryptoProvider.randomBytes(32)));
    const hostNonce = encodeBase64Url(nodeCryptoProvider.randomBytes(32));
    const commitH = computeShortPairCommit(nodeCryptoProvider, 'host-lan-check', hostPubKey, hostNonce);

    const badOffer: ShortPairOfferPayload = {
      v: 1,
      hostId: 'host-lan-check',
      hostPubKey,
      relayUrl: 'https://relay.tidehand.app',
      lanHint: 'http://user:pass@192.168.1.5:49218',
      joinCode: encodeBase64Url(nodeCryptoProvider.randomBytes(32)),
      commitH,
      expiresAt: Date.now() + 300_000,
    };
    const sealed = sealShortPairOffer(nodeCryptoProvider, offerKey, badOffer);
    assert.equal(openShortPairOffer(nobleCryptoProvider, offerKey, sealed), null);
  });
});
