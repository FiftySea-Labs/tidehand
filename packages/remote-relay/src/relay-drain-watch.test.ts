import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { RELAY_CLOSE_CONGESTED } from '@tidehand/remote-protocol';
import WebSocket from 'ws';
import { RelayHub } from './hub';
import type { RelayPeerRecord, RelayPeerStore } from './store';

class FakeRelaySocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;
  sent: string[] = [];
  closed: Array<{ code?: number; reason?: string }> = [];

  send(payload: string): void {
    this.sent.push(payload);
  }

  close(code?: number, reason?: string): void {
    this.closed.push({ code, reason });
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }

  terminate(): void {
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }
}

function createFakeStore(): RelayPeerStore {
  return {
    touch: () => {},
  } as unknown as RelayPeerStore;
}

function makePeer(peerId: string, hostId: string, role: 'host' | 'device'): RelayPeerRecord {
  return {
    peerId,
    hostId,
    role,
    publicKey: 'pk',
    createdAt: 1,
    lastSeenAt: 1,
  } as unknown as RelayPeerRecord;
}

test('RelayHub drain-progress watch keeps actively draining sockets alive and closes stalled sockets after window', async () => {
  const hub = new RelayHub(createFakeStore(), Date.now, {
    idleTimeoutMs: 60_000,
    maxConnections: 16,
    maxBulkBufferedBytes: 512,
    maxHardBufferedBytes: 1_000,
  });

  try {
    const drainingWs = new FakeRelaySocket();
    hub.attach(drainingWs as unknown as WebSocket, makePeer('host-drain', 'host-drain', 'host'));

    // Spike bufferedAmount above maxHardBufferedBytes.
    drainingWs.bufferedAmount = 2_000;
    const sentWhileOver = hub.sendHostEnvelope('host-drain', { v: 1, kind: 'presence', payload: { seq: 1 } });
    assert.equal(sentWhileOver, false, 'Overflowing frame should be dropped rather than sent');
    // Must NOT immediately close on a transient spike.
    assert.equal(drainingWs.closed.length, 0, 'Draining client must not be closed immediately on spike');

    // Simulate active drain progress before first 100ms watch fires, then full recovery before second watch.
    setTimeout(() => {
      drainingWs.bufferedAmount = 1_400; // Still > 1000, but actively draining (1400 < 2000).
    }, 40);
    // real-wait: simulates buffer recovery during the second 100ms drain-watch tick.
    setTimeout(() => {
      drainingWs.bufferedAmount = 400; // Fully recovered below hard limit.
    }, 150);

    // real-wait: exercises the 100ms RelayHub drain-watch interval across two ticks.
    await new Promise((r) => setTimeout(r, 260));
    assert.equal(drainingWs.closed.length, 0, 'Actively draining socket should stay open across drain ticks');
    assert.equal(hub.isOnline('host-drain'), true);

    // Subsequent frame after drain recovery succeeds normally.
    const sentAfterDrain = hub.sendHostEnvelope('host-drain', { v: 1, kind: 'presence', payload: { seq: 2 } });
    assert.equal(sentAfterDrain, true);

    // Now test a genuinely stalled socket whose bufferedAmount does NOT decrease over the 100ms window.
    const stalledWs = new FakeRelaySocket();
    hub.attach(stalledWs as unknown as WebSocket, makePeer('host-stalled', 'host-stalled', 'host'));
    stalledWs.bufferedAmount = 2_500;
    const sentToStalled = hub.sendHostEnvelope('host-stalled', { v: 1, kind: 'presence', payload: { seq: 1 } });
    assert.equal(sentToStalled, false);
    assert.equal(stalledWs.closed.length, 0, 'Stalled socket should wait one drain-watch window before closing');

    // real-wait: allows the single 100ms drain-watch window to expire with zero drain progress.
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(stalledWs.closed.length, 1, 'Stalled socket must close after zero drain progress');
    assert.equal(stalledWs.closed[0]?.code, RELAY_CLOSE_CONGESTED);
    assert.equal(hub.isOnline('host-stalled'), false);
  } finally {
    hub.closeAll();
  }
});
