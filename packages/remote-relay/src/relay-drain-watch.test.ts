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
    this.bufferedAmount += Buffer.byteLength(payload, 'utf8');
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

function createDeterministicScheduler() {
  let nextId = 1;
  const tasks = new Map<number, { fn: () => void; ms: number }>();
  const cancelled: number[] = [];

  return {
    scheduleTimeout: (fn: () => void, ms: number) => {
      const id = nextId++;
      tasks.set(id, { fn, ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    cancelTimeout: (handle: ReturnType<typeof setTimeout>) => {
      const id = handle as unknown as number;
      if (tasks.delete(id)) {
        cancelled.push(id);
      }
    },
    pendingCount: () => tasks.size,
    cancelledCount: () => cancelled.length,
    flushOne: () => {
      const first = tasks.entries().next().value as [number, { fn: () => void; ms: number }] | undefined;
      if (!first) return false;
      tasks.delete(first[0]);
      first[1].fn();
      return true;
    },
  };
}

test('RelayHub drain-progress watch deducts newly queued control bytes, clears watch on recovery, and closes stalled sockets', () => {
  const clock = createDeterministicScheduler();
  const hub = new RelayHub(
    createFakeStore(),
    () => 10_000,
    {
      idleTimeoutMs: 60_000,
      maxConnections: 16,
      maxBulkBufferedBytes: 512,
      maxHardBufferedBytes: 1_000,
      maxControlOverflowBytes: 500,
      drainWatchMs: 100,
    },
    undefined,
    {
      scheduleTimeout: clock.scheduleTimeout,
      cancelTimeout: clock.cancelTimeout,
    },
  );

  try {
    const drainingWs = new FakeRelaySocket();
    hub.attach(drainingWs as unknown as WebSocket, makePeer('host-drain', 'host-drain', 'host'));

    // Spike bufferedAmount above maxHardBufferedBytes (1000) but inside control headroom (1000 + 500 = 1500).
    drainingWs.bufferedAmount = 1_100;
    const sentCountBefore = drainingWs.sent.length;
    const sentControl = hub.sendHostEnvelope('host-drain', { v: 1, kind: 'presence', payload: { seq: 1 } });
    assert.equal(sentControl, true, 'Control frame inside headroom must be delivered rather than silently dropped');
    assert.equal(drainingWs.sent.length, sentCountBefore + 1);
    assert.equal(clock.pendingCount(), 1, 'Drain watch must be armed when buffer exceeds hard limit');

    // Simulate active net drain even when bufferedAmount is still >= initial 1100 because we queued ~48 bytes of control traffic:
    // previousBuffered (1100) + queuedSinceWatch (~48) - currentBuffered (1120) = +28 > 0 -> socket IS draining!
    const queuedBytes = Buffer.byteLength(drainingWs.sent[drainingWs.sent.length - 1]!, 'utf8');
    drainingWs.bufferedAmount = 1_100 + queuedBytes - 20;
    assert.equal(clock.flushOne(), true);
    assert.equal(drainingWs.closed.length, 0, 'Actively draining socket must stay open when net drained bytes > 0');
    assert.equal(clock.pendingCount(), 1, 'Drain watch re-arms while buffer remains above hard limit');

    // Buffer recovers below maxHardBufferedBytes -> next send immediately cancels the watch timer!
    drainingWs.bufferedAmount = 400;
    const sentAfterRecovery = hub.sendHostEnvelope('host-drain', { v: 1, kind: 'presence', payload: { seq: 2 } });
    assert.equal(sentAfterRecovery, true);
    assert.equal(clock.pendingCount(), 0, 'Active drain watch timer must be cleared immediately once buffer recovers');
    assert.ok(clock.cancelledCount() >= 1);

    // Stalled socket with zero net drain progress closes after one watch window.
    const stalledWs = new FakeRelaySocket();
    hub.attach(stalledWs as unknown as WebSocket, makePeer('host-stalled', 'host-stalled', 'host'));
    stalledWs.bufferedAmount = 1_100;
    const sentToStalled = hub.sendHostEnvelope('host-stalled', { v: 1, kind: 'presence', payload: { seq: 1 } });
    assert.equal(sentToStalled, true);
    assert.equal(stalledWs.closed.length, 0);

    // Zero bytes drained before watch tick fires -> must close with RELAY_CLOSE_CONGESTED.
    assert.equal(clock.flushOne(), true);
    assert.equal(stalledWs.closed.length, 1);
    assert.equal(stalledWs.closed[0]?.code, RELAY_CLOSE_CONGESTED);
    assert.equal(hub.isOnline('host-stalled'), false);
  } finally {
    hub.closeAll();
  }
});

test('RelayHub never silently drops control frames above control headroom and rejects bulk frames with BULK_CONGESTED', () => {
  const clock = createDeterministicScheduler();
  const hub = new RelayHub(
    createFakeStore(),
    () => 20_000,
    {
      idleTimeoutMs: 60_000,
      maxConnections: 16,
      maxBulkBufferedBytes: 512,
      maxHardBufferedBytes: 1_000,
      maxControlOverflowBytes: 256,
      drainWatchMs: 100,
    },
    undefined,
    {
      scheduleTimeout: clock.scheduleTimeout,
      cancelTimeout: clock.cancelTimeout,
    },
  );

  try {
    const hostWs = new FakeRelaySocket();
    const devWs = new FakeRelaySocket();
    hub.attach(hostWs as unknown as WebSocket, makePeer('host-1', 'host-1', 'host'));
    hub.attach(devWs as unknown as WebSocket, makePeer('dev-1', 'host-1', 'device'));

    // When target exceeds hard watermark, bulk frames are rejected with BULK_CONGESTED (and watch armed) without dropping control frames.
    hostWs.bufferedAmount = 1_100;
    devWs.emit(
      'message',
      Buffer.from(
        JSON.stringify({
          v: 1,
          kind: 'forward',
          msgId: 'bulk-1',
          to: 'host-1',
          lane: 'bulk',
          ciphertext: 'AAAA',
        }),
      ),
    );
    assert.ok(
      devWs.sent.some((raw) => raw.includes('"BULK_CONGESTED"') && raw.includes('"bulk-1"')),
      'Bulk frame over watermark must reply BULK_CONGESTED to sender',
    );
    assert.equal(hostWs.closed.length, 0);

    // When target exceeds maxHardBufferedBytes + maxControlOverflowBytes (1256), a control frame CANNOT be silently dropped:
    // the relay must close the congested target socket with RELAY_CLOSE_CONGESTED so peers reconnect and catch up.
    hostWs.bufferedAmount = 1_500;
    const delivered = hub.sendHostEnvelope('host-1', {
      v: 1,
      kind: 'forward',
      from: 'dev-1',
      to: 'host-1',
      lane: 'control',
      ciphertext: 'BBBB',
    });
    assert.equal(delivered, false);
    assert.equal(
      hostWs.closed.length,
      1,
      'Undeliverable control frame must close target socket instead of silent drop',
    );
    assert.equal(hostWs.closed[0]?.code, RELAY_CLOSE_CONGESTED);
    assert.equal(hub.isOnline('host-1'), false);
  } finally {
    hub.closeAll();
  }
});
