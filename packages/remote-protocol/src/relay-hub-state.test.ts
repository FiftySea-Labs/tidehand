import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildPresenceEnvelope,
  buildRegisteredEnvelope,
  createWebhookReplyTracker,
  evaluateRelayBurstWindow,
  routeRelayInboundFrame,
  type RelayBurstBucket,
} from './relay-hub-state';
import { RELAY_CLOSE_CONGESTED, RELAY_CLOSE_VERSION_MISMATCH } from './transport';
import { MAX_FRAME_BYTES } from './types';

test('routeRelayInboundFrame enforces frame size, version, anti-spoofing, and congestion identically across relays', () => {
  const sender = { peerId: 'dev-1', hostId: 'host-1', role: 'device' as const };

  const oversized = routeRelayInboundFrame({
    sender,
    byteLength: MAX_FRAME_BYTES + 1,
    rawText: '',
    resolveTarget: () => ({ exists: true }),
  });
  assert.equal(oversized.action, 'reply');
  assert.equal((oversized.envelope.payload as { code: string }).code, 'PAYLOAD_TOO_LARGE');

  const badVersion = routeRelayInboundFrame({
    sender,
    byteLength: 32,
    rawText: JSON.stringify({ v: 99, kind: 'forward' }),
    resolveTarget: () => ({ exists: true }),
  });
  assert.equal(badVersion.action, 'close');
  assert.equal(badVersion.code, RELAY_CLOSE_VERSION_MISMATCH);

  const pong = routeRelayInboundFrame({
    sender,
    byteLength: 32,
    rawText: JSON.stringify({ v: 1, kind: 'ping', msgId: 'p1' }),
    resolveTarget: () => ({ exists: false }),
  });
  assert.equal(pong.action, 'reply');
  assert.equal(pong.envelope.kind, 'pong');
  assert.equal(pong.envelope.msgId, 'p1');

  // Authoritative `from` overwrite blocks sender spoofing.
  const fwd = routeRelayInboundFrame({
    sender,
    byteLength: 120,
    rawText: JSON.stringify({
      v: 1,
      kind: 'forward',
      from: 'spoofed-host',
      to: 'host-1',
      lane: 'control',
      ciphertext: 'abc123',
      msgId: 'm1',
    }),
    resolveTarget: (id) => ({ exists: id === 'host-1' }),
  });
  assert.equal(fwd.action, 'forward');
  assert.equal(fwd.targetId, 'host-1');
  assert.equal(fwd.envelope.from, 'dev-1');
  assert.equal(fwd.envelope.ciphertext, 'abc123');

  // Bulk congestion rejects bulk frames cleanly without closing socket.
  const bulkCongested = routeRelayInboundFrame({
    sender,
    byteLength: 120,
    rawText: JSON.stringify({ v: 1, kind: 'forward', to: 'host-1', lane: 'bulk', ciphertext: 'abc' }),
    resolveTarget: () => ({ exists: true, bulkCongested: true }),
  });
  assert.equal(bulkCongested.action, 'reply');
  assert.equal((bulkCongested.envelope.payload as { code: string }).code, 'BULK_CONGESTED');
});

test('evaluateRelayBurstWindow, envelope builders, and webhook reply tracker behave deterministically', async () => {
  const buckets = new Map<string, RelayBurstBucket>();
  const limits = { windowMs: 1000, maxBulkFramesPerWindow: 2, maxHardFramesPerWindow: 4 };
  assert.equal(evaluateRelayBurstWindow(buckets, 'c1', 'bulk', 100, limits), 'ok');
  assert.equal(evaluateRelayBurstWindow(buckets, 'c1', 'bulk', 200, limits), 'ok');
  assert.equal(evaluateRelayBurstWindow(buckets, 'c1', 'bulk', 300, limits), 'bulk_congested');
  assert.equal(evaluateRelayBurstWindow(buckets, 'c1', 'control', 400, limits), 'ok');
  assert.equal(evaluateRelayBurstWindow(buckets, 'c1', 'control', 500, limits), 'hard_congested');

  // Burst verdict triggers close on hard congestion.
  const hardDecision = routeRelayInboundFrame({
    sender: { peerId: 'dev-1', hostId: 'host-1', role: 'device' },
    byteLength: 80,
    rawText: JSON.stringify({ v: 1, kind: 'forward', to: 'host-1', ciphertext: 'x' }),
    checkBurst: () => 'hard_congested',
    resolveTarget: () => ({ exists: true }),
  });
  assert.equal(hardDecision.action, 'close');
  assert.equal(hardDecision.code, RELAY_CLOSE_CONGESTED);

  const reg = buildRegisteredEnvelope({
    peerId: 'host-1',
    hostId: 'host-1',
    role: 'host',
    hostOnline: true,
    pendingWebhookCount: 2,
  });
  assert.equal(reg.kind, 'registered');
  assert.equal((reg.payload as { pendingWebhookCount: number }).pendingWebhookCount, 2);

  const pres = buildPresenceEnvelope({ peerId: 'dev-1', online: false, reason: 'device_offline' });
  assert.equal(pres.kind, 'presence');

  const tracker = createWebhookReplyTracker();
  const pending = tracker.wait('whd_1', 500);
  assert.equal(tracker.resolve({ deliveryId: 'whd_1', status: 200, body: 'ok' }), true);
  const reply = await pending;
  assert.equal(reply?.status, 200);

  // Duplicate deliveryId cancels prior waiter cleanly without letting an old timer evict the new entry.
  const firstDup = tracker.wait('whd_dup', 10);
  const secondDup = tracker.wait('whd_dup', 500);
  assert.equal(await firstDup, null);
  assert.equal(tracker.resolve({ deliveryId: 'whd_dup', status: 202, body: 'second' }), true);
  const secondReply = await secondDup;
  assert.equal(secondReply?.status, 202);
  tracker.clear();
});
