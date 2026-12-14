import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  encodeRelaySpkiPin,
  isValidRelayEndpointDescriptor,
  type RelayEndpointDescriptor,
} from '@tidehand/remote-protocol';
import { evaluateIncomingRelayEndpoint, parseRelayEndpointTopicEvent } from './relay-migration';
import type { PairedHostCredential } from './types';

const PIN_B = encodeRelaySpkiPin(createHash('sha256').update('relay-b-spki').digest());

function makeCred(overrides: Partial<PairedHostCredential> = {}): PairedHostCredential {
  return {
    hostId: 'host-1',
    hostName: 'Mac Studio',
    hostPubKey: 'pk',
    relayUrl: 'https://relay.tidehand.app',
    deviceId: 'dev-1',
    deviceSeedB64u: 'seed',
    cert: {
      v: 1,
      hostId: 'host-1',
      deviceId: 'dev-1',
      devicePubKey: 'dpk',
      authEpoch: 1,
      issuedAt: 1,
      sig: 'sig',
    },
    relayToken: 'th_d1.host-1.secret',
    pairedAt: 1,
    ...overrides,
  };
}

describe('seamless relay migration evaluation (AC-RMIG-1/5/7/8)', () => {
  it('validates descriptor schema and rejects public cleartext URLs or malformed pins (AC-RMIG-1)', () => {
    assert.equal(
      isValidRelayEndpointDescriptor({
        mode: 'custom',
        url: 'https://203.0.113.10:8443',
        spkiPin: PIN_B,
        revision: 2,
        updatedAt: Date.now(),
      }),
      true,
    );
    assert.equal(
      isValidRelayEndpointDescriptor({
        mode: 'custom',
        url: 'http://203.0.113.10:8443',
        revision: 2,
        updatedAt: Date.now(),
      }),
      false,
    );
    assert.equal(
      isValidRelayEndpointDescriptor({
        mode: 'custom',
        url: 'https://203.0.113.10:8443',
        spkiPin: 'bad-pin',
        revision: 2,
        updatedAt: Date.now(),
      }),
      false,
    );
    assert.equal(
      isValidRelayEndpointDescriptor({
        mode: 'lan_only',
        url: 'https://relay.tidehand.app',
        revision: 2,
        updatedAt: Date.now(),
      }),
      false,
    );
  });

  it('parses host:status relay.endpointUpdated topic events safely', () => {
    const ev = parseRelayEndpointTopicEvent({
      topic: 'host:status',
      type: 'relay.endpointUpdated',
      payload: {
        migrationId: 'rmig-1',
        cutoverImminent: true,
        relayEndpoint: {
          mode: 'custom',
          url: 'https://203.0.113.10:8443',
          spkiPin: PIN_B,
          revision: 3,
          updatedAt: 1000,
        },
      },
    });
    assert.ok(ev);
    assert.equal(ev.cutoverImminent, true);
    assert.equal(ev.relayEndpoint.spkiPin, PIN_B);
    assert.equal(parseRelayEndpointTopicEvent({ topic: 'host:status', type: 'acl.updated', payload: {} }), null);
  });

  it('blocks self-signed SPKI pin migration without mutating credentials when native pinned transport is unavailable (AC-RMIG-8)', () => {
    const cred = makeCred({ relayConfigRevision: 1 });
    const incoming: RelayEndpointDescriptor = {
      mode: 'custom',
      url: 'https://203.0.113.10:8443',
      spkiPin: PIN_B,
      revision: 2,
      updatedAt: 2000,
    };
    const res = evaluateIncomingRelayEndpoint(cred, incoming, {
      supportsPinnedTransport: false,
      currentRoute: 'relay',
      cutoverImminent: true,
    });
    assert.equal(res.decision, 'blocked');
    if (res.decision === 'blocked') {
      assert.equal(res.reason, 'PINNED_TRANSPORT_UNAVAILABLE');
      assert.equal(res.ack.status, 'blocked');
      assert.equal(res.ack.reason, 'PINNED_TRANSPORT_UNAVAILABLE');
    }
    assert.equal(cred.relayUrl, 'https://relay.tidehand.app');
    assert.equal(cred.relayPin, undefined);
  });

  it('applies silently without reconnecting on LAN, triggers reconnect on relay cutover, ignores stale revisions, and clears relay on lan_only (AC-RMIG-5/7)', () => {
    const cred = makeCred({ relayConfigRevision: 2 });
    // Stale lower revision ignored.
    const stale = evaluateIncomingRelayEndpoint(
      cred,
      { mode: 'default', url: 'https://relay.tidehand.app', revision: 1, updatedAt: 500 },
      { supportsPinnedTransport: true, currentRoute: 'relay', cutoverImminent: true },
    );
    assert.equal(stale.decision, 'ignore_stale');

    // LAN route applies silently without dropping LAN.
    const lanApply = evaluateIncomingRelayEndpoint(
      cred,
      { mode: 'custom', url: 'https://203.0.113.10:8443', spkiPin: PIN_B, revision: 3, updatedAt: 3000 },
      { supportsPinnedTransport: true, currentRoute: 'lan', cutoverImminent: true },
    );
    assert.equal(lanApply.decision, 'apply');
    if (lanApply.decision === 'apply') {
      assert.equal(lanApply.shouldReconnectRelay, false);
      assert.equal(lanApply.nextCred.relayUrl, 'https://203.0.113.10:8443');
      assert.equal(lanApply.nextCred.relayPin, PIN_B);
      assert.equal(lanApply.nextCred.relayConfigRevision, 3);
    }

    // Relay route with cutoverImminent triggers reconnect.
    const relayApply = evaluateIncomingRelayEndpoint(
      cred,
      { mode: 'custom', url: 'https://203.0.113.10:8443', spkiPin: PIN_B, revision: 3, updatedAt: 3000 },
      { supportsPinnedTransport: true, currentRoute: 'relay', cutoverImminent: true },
    );
    assert.equal(relayApply.decision, 'apply');
    if (relayApply.decision === 'apply') {
      assert.equal(relayApply.shouldReconnectRelay, true);
    }

    // Switching to lan_only clears relayUrl and relayPin.
    const lanOnly = evaluateIncomingRelayEndpoint(
      makeCred({ relayUrl: 'https://203.0.113.10:8443', relayPin: PIN_B, relayConfigRevision: 3 }),
      { mode: 'lan_only', url: '', revision: 4, updatedAt: 4000 },
      { supportsPinnedTransport: true, currentRoute: 'relay', cutoverImminent: true },
    );
    assert.equal(lanOnly.decision, 'apply');
    if (lanOnly.decision === 'apply') {
      assert.equal(lanOnly.nextCred.relayUrl, '');
      assert.equal(lanOnly.nextCred.relayPin, undefined);
      assert.equal(lanOnly.nextCred.relayConfigRevision, 4);
    }
  });
});
